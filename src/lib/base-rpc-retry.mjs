// Narrow retry helper for transient Base 200ms Flashblock load-balancer skew
// (e.g. mainnet.base.org returning JSON-RPC "block not found: 0x..." when a
// pinned read hits a backend node 1-5 blocks behind the node that served tip).

export const DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS = Object.freeze([250, 500, 1000]);

export const RETRYABLE_READ_METHODS = new Set([
  'eth_call',
  'eth_getBalance',
  'eth_getBlockByHash',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getLogs',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_simulateV1',
]);

const BLOCK_NOT_FOUND_PATTERN = /\b(?:block|header)\s+not\s+found\b|\bunknown\s+block\b/i;
const exhaustedErrors = new WeakSet();

function walkErrorChain(error, visit) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current != null && depth < 6; depth++) {
    if (visit(current)) return true;
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

export function isBlockNotFoundError(error) {
  return walkErrorChain(error, current => {
    if (typeof current === 'string') return BLOCK_NOT_FOUND_PATTERN.test(current);
    if (typeof current !== 'object') return false;
    for (const field of ['details', 'shortMessage', 'message', 'reason', 'data']) {
      const value = current[field];
      if (typeof value === 'string' && BLOCK_NOT_FOUND_PATTERN.test(value)) return true;
    }
    return false;
  });
}

function alreadyExhausted(error) {
  return walkErrorChain(error, current => typeof current === 'object' && exhaustedErrors.has(current));
}

export async function withBlockNotFoundRetry(fn, delaysMs = DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= delaysMs.length || !isBlockNotFoundError(error) || alreadyExhausted(error)) {
        if (error && typeof error === 'object' && delaysMs.length > 0 && isBlockNotFoundError(error)) {
          exhaustedErrors.add(error);
        }
        throw error;
      }
      const delay = delaysMs[attempt];
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function withBlockNotFoundTransport(transport, delaysMs = DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS) {
  return params => {
    const instance = transport(params);
    const originalRequest = instance.request;
    return {
      ...instance,
      request(args, options) {
        const method = typeof args?.method === 'string' ? args.method : '';
        if (!RETRYABLE_READ_METHODS.has(method)) return originalRequest(args, options);
        return withBlockNotFoundRetry(() => originalRequest(args, options), delaysMs);
      },
    };
  };
}
