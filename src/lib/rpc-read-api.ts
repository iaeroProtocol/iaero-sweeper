// Fixed-origin, strictly read-only JSON-RPC proxy helper for Alchemy.
// Credentials arrive only from the guarded Pages Worker after dedicated D1 RPC admission.
export type RpcReadEnv = {
  ALCHEMY_API_KEY?: string;
  ALCHEMY_KEY?: string;
  NEXT_PUBLIC_ALCHEMY_KEY?: string;
};

export type RpcApiResult = {
  status: number;
  data: Record<string, unknown>;
  headers?: Record<string, string>;
};

export type RpcReadOptions = {
  fetchImpl?: typeof fetch;
  budgetMs?: number;
  signal?: AbortSignal;
};

export const RPC_MAX_BODY_BYTES = 524_288;
export const RPC_MAX_RESPONSE_BYTES = 2_000_000;
export const RPC_TIMEOUT_MS = 8_000;

const MAX_CALL_GAS = 30_000_000n;
const MAX_SIMULATE_CALL_GAS = 20_000_000n;
const MAX_SIMULATE_CALLS = 24;

export const RPC_ALCHEMY_CHAINS: Readonly<Record<string, string>> = Object.freeze({
  '1': 'eth-mainnet',
  '8453': 'base-mainnet',
  '42161': 'arb-mainnet',
  '10': 'opt-mainnet',
  '137': 'polygon-mainnet',
  '56': 'bnb-mainnet',
  '43114': 'avax-mainnet',
  '534352': 'scroll-mainnet',
  '59144': 'linea-mainnet',
});

export const ALLOWED_RPC_METHODS: ReadonlySet<string> = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_call',
  'eth_getCode',
  'eth_getBalance',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_simulateV1',
  'net_version',
]);

const ZERO_ARG_METHODS = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'net_version',
]);

const BLOCK_TAGS = new Set(['latest', 'earliest', 'pending', 'safe', 'finalized']);
const TOP_LEVEL_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);
const CALL_OBJECT_KEYS = new Set([
  'from',
  'to',
  'gas',
  'gasPrice',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'maxFeePerBlobGas',
  'value',
  'data',
  'input',
  'nonce',
  'type',
  'chainId',
  'accessList',
]);
const SIMULATE_KEYS = new Set([
  'blockStateCalls',
  'validation',
  'traceTransfers',
  'returnFullTransactions',
]);
const SIMULATE_BLOCK_KEYS = new Set(['calls', 'blockOverrides', 'stateOverrides']);

export type ParsedRpcRequest = {
  chainId: string;
  alchemyHost: string;
  id: number | string | null;
  method: string;
  params: unknown[];
  units: number;
};

export type ParseRpcResult =
  | { ok: true; value: ParsedRpcRequest }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string };

const hasOwn = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isHexAddress = (v: unknown): v is string =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
const isHexHash = (v: unknown): v is string =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const isHexQuantity = (v: unknown, maxDigits = 64): v is string =>
  typeof v === 'string' && v.length <= 2 + maxDigits && /^0x[0-9a-fA-F]{1,64}$/.test(v);
const isHexData = (v: unknown, maxChars = 512_000): v is string =>
  typeof v === 'string' && v.length <= maxChars && /^0x(?:[0-9a-fA-F]{2})*$/.test(v);
const isBlockTagOrHex = (v: unknown): v is string =>
  typeof v === 'string' && (BLOCK_TAGS.has(v) || isHexQuantity(v, 16));

function sanitizeBlockId(v: unknown): string | Record<string, unknown> | null {
  if (isBlockTagOrHex(v)) return v;
  if (!isPlainObject(v)) return null;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === 'blockNumber' && isHexQuantity(v.blockNumber, 16)) {
    return { blockNumber: v.blockNumber };
  }
  if (
    (keys.length === 1 || keys.length === 2) &&
    keys.every(k => k === 'blockHash' || k === 'requireCanonical') &&
    isHexHash(v.blockHash) &&
    (v.requireCanonical === undefined || typeof v.requireCanonical === 'boolean')
  ) {
    return v.requireCanonical === undefined
      ? { blockHash: v.blockHash }
      : { blockHash: v.blockHash, requireCanonical: v.requireCanonical };
  }
  return null;
}

function sanitizeAccessList(v: unknown): Array<{ address: string; storageKeys: string[] }> | null {
  if (!Array.isArray(v) || v.length > 64) return null;
  const out: Array<{ address: string; storageKeys: string[] }> = [];
  for (const item of v) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item);
    if (keys.length !== 2 || !keys.every(k => k === 'address' || k === 'storageKeys')) return null;
    if (!isHexAddress(item.address) || !Array.isArray(item.storageKeys) || item.storageKeys.length > 64) {
      return null;
    }
    if (!item.storageKeys.every(isHexHash)) return null;
    out.push({ address: item.address, storageKeys: [...item.storageKeys] });
  }
  return out;
}

function sanitizeCallObject(v: unknown, maxGas = MAX_CALL_GAS): Record<string, unknown> | null {
  if (!isPlainObject(v)) return null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v)) {
    if (!CALL_OBJECT_KEYS.has(key)) return null;
    const val = v[key];
    if (val === undefined) continue;
    if (key === 'from' || key === 'to') {
      if (!isHexAddress(val)) return null;
      out[key] = val;
    } else if (key === 'data' || key === 'input') {
      if (!isHexData(val)) return null;
      out[key] = val;
    } else if (key === 'gas') {
      if (!isHexQuantity(val, 16) || BigInt(val) > maxGas) return null;
      out.gas = val;
    } else if (key === 'nonce' || key === 'type' || key === 'chainId') {
      if (!isHexQuantity(val, 16)) return null;
      out[key] = val;
    } else if (
      key === 'gasPrice' ||
      key === 'maxFeePerGas' ||
      key === 'maxPriorityFeePerGas' ||
      key === 'maxFeePerBlobGas' ||
      key === 'value'
    ) {
      if (!isHexQuantity(val, 64)) return null;
      out[key] = val;
    } else if (key === 'accessList') {
      const list = sanitizeAccessList(val);
      if (!list) return null;
      out.accessList = list;
    }
  }
  // Reject deployless / to-less EVM bytecode execution on the read proxy.
  if (!hasOwn(out, 'to')) return null;
  return out;
}

function sanitizeParams(chainId: string, method: string, rawParams: unknown[]): unknown[] | null {
  if (ZERO_ARG_METHODS.has(method)) {
    return rawParams.length === 0 ? [] : null;
  }
  if (method === 'eth_getBlockByNumber') {
    if (rawParams.length !== 2 || !isBlockTagOrHex(rawParams[0]) || typeof rawParams[1] !== 'boolean') {
      return null;
    }
    return [rawParams[0], rawParams[1]];
  }
  if (method === 'eth_getBlockByHash') {
    if (rawParams.length !== 2 || !isHexHash(rawParams[0]) || typeof rawParams[1] !== 'boolean') {
      return null;
    }
    return [rawParams[0], rawParams[1]];
  }
  if (method === 'eth_call' || method === 'eth_estimateGas') {
    if (rawParams.length !== 1 && rawParams.length !== 2) return null;
    const call = sanitizeCallObject(rawParams[0]);
    if (!call) return null;
    if (rawParams.length === 1) return [call];
    const block = sanitizeBlockId(rawParams[1]);
    return block !== null ? [call, block] : null;
  }
  if (method === 'eth_getCode' || method === 'eth_getBalance' || method === 'eth_getTransactionCount') {
    if (rawParams.length !== 1 && rawParams.length !== 2) return null;
    if (!isHexAddress(rawParams[0])) return null;
    if (rawParams.length === 1) return [rawParams[0]];
    const block = sanitizeBlockId(rawParams[1]);
    return block !== null ? [rawParams[0], block] : null;
  }
  if (method === 'eth_getStorageAt') {
    if (rawParams.length !== 2 && rawParams.length !== 3) return null;
    if (!isHexAddress(rawParams[0]) || !isHexQuantity(rawParams[1], 64)) return null;
    if (rawParams.length === 2) return [rawParams[0], rawParams[1]];
    const block = sanitizeBlockId(rawParams[2]);
    return block !== null ? [rawParams[0], rawParams[1], block] : null;
  }
  if (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt') {
    if (rawParams.length !== 1 || !isHexHash(rawParams[0])) return null;
    return [rawParams[0]];
  }
  if (method === 'eth_feeHistory') {
    if (rawParams.length !== 2 && rawParams.length !== 3) return null;
    let blockCount: string | number;
    if (typeof rawParams[0] === 'number') {
      if (!Number.isSafeInteger(rawParams[0]) || rawParams[0] < 1 || rawParams[0] > 1024) return null;
      blockCount = rawParams[0];
    } else if (typeof rawParams[0] === 'string' && /^0x[0-9a-fA-F]{1,4}$/.test(rawParams[0])) {
      const n = parseInt(rawParams[0], 16);
      if (n < 1 || n > 1024) return null;
      blockCount = rawParams[0];
    } else {
      return null;
    }
    if (!isBlockTagOrHex(rawParams[1])) return null;
    // Viem's getFeeHistory sends [blockCount, block, null] when rewardPercentiles is omitted.
    if (rawParams.length === 2 || rawParams[2] === null || rawParams[2] === undefined) {
      return [blockCount, rawParams[1]];
    }
    if (
      !Array.isArray(rawParams[2]) ||
      rawParams[2].length > 16 ||
      !rawParams[2].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100)
    ) {
      return null;
    }
    return [blockCount, rawParams[1], [...rawParams[2]]];
  }
  if (method === 'eth_simulateV1') {
    if (chainId !== '8453' || rawParams.length !== 2) return null;
    const payload = rawParams[0];
    if (!isPlainObject(payload)) return null;
    for (const key of Object.keys(payload)) {
      if (!SIMULATE_KEYS.has(key)) return null;
    }
    if (payload.traceTransfers !== undefined && payload.traceTransfers !== false) return null;
    if (payload.returnFullTransactions !== undefined && payload.returnFullTransactions !== false) {
      return null;
    }
    if (payload.validation !== undefined && typeof payload.validation !== 'boolean') return null;
    if (!Array.isArray(payload.blockStateCalls) || payload.blockStateCalls.length !== 1) return null;
    const blockCall = payload.blockStateCalls[0];
    if (!isPlainObject(blockCall)) return null;
    for (const key of Object.keys(blockCall)) {
      if (!SIMULATE_BLOCK_KEYS.has(key)) return null;
      if ((key === 'blockOverrides' || key === 'stateOverrides') && blockCall[key] !== undefined) {
        return null;
      }
    }
    if (!Array.isArray(blockCall.calls) || blockCall.calls.length < 1 || blockCall.calls.length > MAX_SIMULATE_CALLS) {
      return null;
    }
    const calls: Record<string, unknown>[] = [];
    for (const call of blockCall.calls) {
      const clean = sanitizeCallObject(call, MAX_SIMULATE_CALL_GAS);
      if (!clean) return null;
      calls.push(clean);
    }
    if (!isBlockTagOrHex(rawParams[1])) return null;
    const sanitizedPayload: Record<string, unknown> = { blockStateCalls: [{ calls }] };
    if (payload.validation !== undefined) sanitizedPayload.validation = payload.validation;
    if (payload.traceTransfers === false) sanitizedPayload.traceTransfers = false;
    if (payload.returnFullTransactions === false) sanitizedPayload.returnFullTransactions = false;
    return [sanitizedPayload, rawParams[1]];
  }
  return null;
}

function rpcUnitsFor(method: string, params: unknown[]): number {
  if (method === 'eth_simulateV1') return 4;
  if (method === 'eth_estimateGas') return 2;
  if ((method === 'eth_getBlockByNumber' || method === 'eth_getBlockByHash') && params[1] === true) {
    return 2;
  }
  return 1;
}

/** Pure request validation, executed by the gateway BEFORE D1 admission or key reads. */
export function parseRpcRequest(chainId: string, body: unknown): ParseRpcResult {
  if (typeof chainId !== 'string' || !hasOwn(RPC_ALCHEMY_CHAINS, chainId)) {
    return {
      ok: false,
      status: 404,
      code: 'RPC_CHAIN_UNSUPPORTED',
      error: 'Unsupported RPC chain.',
    };
  }
  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'A single JSON-RPC 2.0 object is required.',
    };
  }
  for (const key of Object.keys(body)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_RPC_REQUEST',
        error: 'Unexpected JSON-RPC request field.',
      };
    }
  }
  if (body.jsonrpc !== '2.0') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'JSON-RPC 2.0 is required.',
    };
  }
  if (!hasOwn(body, 'id')) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'A valid JSON-RPC request id is required.',
    };
  }
  const id = body.id;
  const validId =
    id === null ||
    (typeof id === 'number' && Number.isSafeInteger(id)) ||
    (typeof id === 'string' && id.length <= 64);
  if (!validId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'Invalid JSON-RPC request id.',
    };
  }
  if (typeof body.method !== 'string' || body.method.length === 0 || body.method.length > 64) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'A valid JSON-RPC method name is required.',
    };
  }
  if (!ALLOWED_RPC_METHODS.has(body.method) || (body.method === 'eth_simulateV1' && chainId !== '8453')) {
    return {
      ok: false,
      status: 403,
      code: 'RPC_METHOD_NOT_ALLOWED',
      error: 'This JSON-RPC method is not permitted on the read proxy.',
    };
  }
  const rawParams = body.params === undefined ? [] : body.params;
  if (!Array.isArray(rawParams)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'JSON-RPC params must be an array.',
    };
  }
  const params = sanitizeParams(chainId, body.method, rawParams);
  if (params === null) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RPC_REQUEST',
      error: 'Invalid parameters for this read-only JSON-RPC method.',
    };
  }
  return {
    ok: true,
    value: {
      chainId,
      alchemyHost: RPC_ALCHEMY_CHAINS[chainId],
      id: id as number | string | null,
      method: body.method,
      params,
      units: rpcUnitsFor(body.method, params),
    },
  };
}

class RpcReadFailure extends Error {
  reason: 'HTTP' | 'TRANSPORT' | 'TIMEOUT' | 'INVALID_RESPONSE' | 'LIMIT';
  status?: number;
  constructor(reason: RpcReadFailure['reason'], status?: number) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

function withBudget(options: RpcReadOptions, maximum: number) {
  const requested = options.budgetMs;
  const ms =
    typeof requested === 'number' && Number.isFinite(requested)
      ? Math.min(maximum, Math.max(1, requested))
      : maximum;
  const controller = new AbortController();
  let ended = false;
  let resolveEnd!: () => void;
  const end = new Promise<void>(r => {
    resolveEnd = r;
  });
  const finish = () => {
    if (!ended) {
      ended = true;
      controller.abort();
      resolveEnd();
    }
  };
  const timer = setTimeout(finish, ms);
  const external = () => finish();
  options.signal?.addEventListener('abort', external, { once: true });
  if (options.signal?.aborted) finish();
  return {
    signal: controller.signal,
    run: async <T>(work: Promise<T>): Promise<T> => {
      const done = work.then(value => ({ value }));
      const out = await Promise.race([
        done,
        end.then(() => {
          throw new RpcReadFailure('TIMEOUT');
        }),
      ]);
      return out.value;
    },
    close: () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', external);
      controller.abort();
    },
  };
}

async function readBoundedJson(
  fetcher: typeof fetch,
  url: string,
  signal: AbortSignal,
  init: RequestInit,
  maxBytes: number
) {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, signal, redirect: 'manual', cache: 'no-store' });
  } catch {
    throw new RpcReadFailure(signal.aborted ? 'TIMEOUT' : 'TRANSPORT');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new RpcReadFailure('HTTP', response.status);
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, ok: false, data: null };
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d{1,12}$/.test(declared) && Number(declared) > maxBytes) {
    await response.body?.cancel();
    throw new RpcReadFailure('LIMIT');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new RpcReadFailure('INVALID_RESPONSE');
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new RpcReadFailure('LIMIT');
      }
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (error instanceof RpcReadFailure) throw error;
    throw new RpcReadFailure(signal.aborted ? 'TIMEOUT' : 'INVALID_RESPONSE');
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* Already released. */
    }
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new RpcReadFailure('INVALID_RESPONSE');
  }
  return { status: response.status, ok: response.ok, data };
}

function sanitizeRpcErrorMessage(raw: unknown, secretKey: string): string {
  let text = typeof raw === 'string' ? raw : 'RPC request failed';
  if (secretKey) {
    text = text.split(secretKey).join('[redacted]');
    const encoded = encodeURIComponent(secretKey);
    if (encoded !== secretKey) text = text.split(encoded).join('[redacted]');
  }
  text = text.replace(/https?:\/\/\S+/gi, '[upstream]');
  text = text.replace(/\/v2\/[A-Za-z0-9_-]{6,}/g, '/v2/[redacted]');
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  return (text || 'RPC request failed').slice(0, 240);
}

// Never classify EVM execution reverts (code 3) as upstream HTTP 429 rate limits,
// even if a contract revert string contains phrases like "rate limit" or "too many requests".
const isRateLimitJsonRpcError = (code: number, rawMessage: unknown): boolean =>
  code !== 3 &&
  (code === 429 ||
    code === -32005 ||
    (typeof rawMessage === 'string' &&
      /compute units per second|rate.?limit|too many requests|throughput limit/i.test(rawMessage)));

/** Executes one validated read-only JSON-RPC call against fixed Alchemy origin. */
export async function handleRpcRequest(
  parsed: ParsedRpcRequest,
  env: RpcReadEnv,
  options: RpcReadOptions = {}
): Promise<RpcApiResult> {
  if (!parsed || !hasOwn(RPC_ALCHEMY_CHAINS, parsed.chainId) || RPC_ALCHEMY_CHAINS[parsed.chainId] !== parsed.alchemyHost) {
    return {
      status: 400,
      data: { code: 'INVALID_RPC_REQUEST', error: 'Invalid RPC request.' },
    };
  }
  const alchemyKey = env.ALCHEMY_API_KEY || env.ALCHEMY_KEY || env.NEXT_PUBLIC_ALCHEMY_KEY;
  if (!alchemyKey || !/^[\x21-\x7e]{1,512}$/.test(alchemyKey)) {
    return {
      status: 503,
      data: { code: 'RPC_UPSTREAM_UNAVAILABLE', error: 'RPC read service is unavailable.' },
    };
  }
  const url = `https://${parsed.alchemyHost}.g.alchemy.com/v2/${encodeURIComponent(alchemyKey)}`;
  const fetcher = options.fetchImpl ?? fetch;
  const life = withBudget(options, RPC_TIMEOUT_MS);
  try {
    const response = await life.run(
      readBoundedJson(
        fetcher,
        url,
        life.signal,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: parsed.method,
            params: parsed.params,
          }),
        },
        RPC_MAX_RESPONSE_BYTES
      )
    );
    if (response.status === 429) {
      return {
        status: 429,
        data: { code: 'RPC_RATE_LIMITED', error: 'RPC rate limit reached. Retry shortly.' },
        headers: { 'retry-after': '60' },
      };
    }
    if (!response.ok || !isPlainObject(response.data)) {
      return {
        status: 503,
        data: {
          code: 'RPC_UPSTREAM_UNAVAILABLE',
          error: 'RPC read service is temporarily unavailable.',
        },
      };
    }
    const payload = response.data;
    if (isPlainObject(payload.error)) {
      const code =
        typeof payload.error.code === 'number' && Number.isSafeInteger(payload.error.code)
          ? payload.error.code
          : -32603;
      if (isRateLimitJsonRpcError(code, payload.error.message)) {
        return {
          status: 429,
          data: { code: 'RPC_RATE_LIMITED', error: 'RPC rate limit reached. Retry shortly.' },
          headers: { 'retry-after': '60' },
        };
      }
      const safeError: Record<string, unknown> = {
        code,
        message: sanitizeRpcErrorMessage(payload.error.message, alchemyKey),
      };
      if (
        typeof payload.error.data === 'string' &&
        /^0x(?:[0-9a-fA-F]{2}){0,4096}$/.test(payload.error.data)
      ) {
        safeError.data = payload.error.data;
      }
      return {
        status: 200,
        data: { jsonrpc: '2.0', id: parsed.id, error: safeError },
      };
    }
    if (hasOwn(payload, 'result') && payload.result !== undefined) {
      return {
        status: 200,
        data: { jsonrpc: '2.0', id: parsed.id, result: payload.result },
      };
    }
    return {
      status: 503,
      data: {
        code: 'RPC_UPSTREAM_UNAVAILABLE',
        error: 'RPC read service returned an invalid response.',
      },
    };
  } catch (error) {
    return {
      status: 503,
      data: {
        code: error instanceof RpcReadFailure && error.reason === 'TIMEOUT'
          ? 'RPC_TIMEOUT'
          : 'RPC_UPSTREAM_UNAVAILABLE',
        error: 'RPC read service is temporarily unavailable.',
      },
    };
  } finally {
    life.close();
  }
}
