import {admitRpcUsage} from './rpc-budget.mjs';

const CHAINS = new Set(['1', '8453', '42161', '10', '137', '56', '43114', '534352', '59144']);
const MAX_BODY_BYTES = 524_288;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class BodyTooLargeError extends Error {}

function response(status, data, state, extra = {}) {
  return Response.json(data, {
    status,
    headers: {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-provider-budget': 'd1-rpc-v1',
      'x-provider-budget-state': state,
      ...extra,
    },
  });
}

function failure(status, code, error, headers = {}) {
  return response(status, {code, error}, 'invalid', headers);
}

function unavailable() {
  return response(
    503,
    {code: 'RPC_UPSTREAM_UNAVAILABLE', error: 'RPC read service is temporarily unavailable. Retry shortly.'},
    'unavailable',
    {'retry-after': '60'}
  );
}

// Actual body bytes and elapsed time are bounded regardless of Content-Length.
// This is validation only; no D1 admission or provider binding is inspected before it succeeds.
async function rpcBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return {error: failure(415, 'INVALID_RPC_CONTENT_TYPE', 'RPC requests require application/json.')};
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d{1,10}$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return {error: failure(413, 'RPC_BODY_TOO_LARGE', 'RPC requests are limited to 524288 bytes.')};
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return {error: failure(400, 'INVALID_RPC_REQUEST', 'A JSON-RPC request body is required.')};
  }
  let timer, cancel, size = 0, finished = false;
  try {
    const stopped = new Promise((_, reject) => {
      cancel = () => reject(new Error('Body deadline or cancellation'));
      timer = setTimeout(cancel, 1000);
      request.signal?.addEventListener('abort', cancel, {once: true});
      if (request.signal?.aborted) cancel();
    });
    const operation = (async () => {
      const chunks = [];
      for (;;) {
        const {value, done} = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) throw new BodyTooLargeError('Body byte limit');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    })();
    return {body: await Promise.race([operation, stopped])};
  } catch (error) {
    return {
      error: error instanceof BodyTooLargeError
        ? failure(413, 'RPC_BODY_TOO_LARGE', 'RPC requests are limited to 524288 bytes.')
        : failure(400, 'INVALID_RPC_REQUEST', 'A valid bounded JSON-RPC request is required.'),
    };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
    if (!finished) void reader.cancel().catch(() => {});
  }
}

function lazyBindings(env, names) {
  const projected = Object.create(null);
  for (const name of names) {
    Object.defineProperty(projected, name, {
      enumerable: true,
      get() {
        const value = env?.[name];
        if (value !== undefined && typeof value !== 'string') {
          throw new Error('Invalid provider binding');
        }
        return value;
      },
    });
  }
  return projected;
}

export function createRpcApiGateway(helpers) {
  return async function rpcApiGateway(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/rpc' && !url.pathname.startsWith('/api/rpc/')) return null;
    const chainId = url.pathname.startsWith('/api/rpc/') ? url.pathname.slice('/api/rpc/'.length) : '';
    if (!CHAINS.has(chainId)) {
      return failure(404, 'RPC_CHAIN_UNSUPPORTED', 'Unsupported RPC chain.');
    }
    if (request.method !== 'POST') {
      return failure(405, 'INVALID_RPC_METHOD', 'RPC requests require POST.', {allow: 'POST'});
    }
    if (url.search) {
      return failure(400, 'INVALID_RPC_REQUEST', 'RPC parameters belong in the JSON body.');
    }
    if (typeof helpers?.parseRpcRequest !== 'function' || typeof helpers?.handleRpcRequest !== 'function') {
      return unavailable();
    }
    const loaded = await rpcBody(request);
    if (loaded.error) return loaded.error;
    let parsed;
    try {
      parsed = helpers.parseRpcRequest(chainId, loaded.body);
    } catch {
      return failure(400, 'INVALID_RPC_REQUEST', 'Invalid read-only JSON-RPC request.');
    }
    if (!parsed || !parsed.ok) {
      const status = parsed && (parsed.status === 400 || parsed.status === 403 || parsed.status === 404)
        ? parsed.status
        : 400;
      return failure(
        status,
        typeof parsed?.code === 'string' ? parsed.code : 'INVALID_RPC_REQUEST',
        typeof parsed?.error === 'string' ? parsed.error : 'Invalid read-only JSON-RPC request.'
      );
    }
    const units = parsed.value?.units;
    if (!Number.isSafeInteger(units) || units < 1 || units > 8) return unavailable();
    try {
      // Dedicated weighted D1 rpc_usage ledger (isolated from provider_usage).
      const denied = await admitRpcUsage(request, env, ctx, {chainId: Number(chainId), units});
      if (denied) return denied;
      if (request.signal?.aborted) return unavailable();
      const reply = await helpers.handleRpcRequest(
        parsed.value,
        lazyBindings(env, ['ALCHEMY_API_KEY', 'ALCHEMY_KEY', 'NEXT_PUBLIC_ALCHEMY_KEY']),
        {signal: request.signal}
      );
      if (!object(reply) || !Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 || !object(reply.data)) {
        return unavailable();
      }
      const retry = reply.headers?.['retry-after'];
      const extra = typeof retry === 'string' && /^\d{1,5}$/.test(retry)
        ? {'retry-after': retry}
        : reply.status === 429
          ? {'retry-after': '60'}
          : {};
      return response(reply.status, reply.data, 'admitted', extra);
    } catch {
      return unavailable();
    }
  };
}
