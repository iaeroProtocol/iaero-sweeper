// Narrow retry helpers for transient Base 200ms canonical-block load-balancer skew
// (e.g. mainnet.base.org returning JSON-RPC "block not found: 0x..." or null
// headers -> viem BlockNotFoundError when a pinned read hits a lagging backend node).

export const DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS = Object.freeze([250, 500, 1000]);

export const RETRYABLE_READ_METHODS = new Set([
  'eth_call',
  'eth_estimateGas',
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

const BLOCK_NOT_FOUND_PATTERN =
  /\b(?:block|header)\s+not\s+found\b|\bunknown\s+block\b|\bblock\b[^.\n]{0,80}\bcould\s+not\s+be\s+found\b/i;

const TX_NOT_FOUND_PATTERN =
  /\btransaction\b[^.\n]{0,80}\bcould\s+not\s+be\s+found\b|\btransaction\s+not\s+found\b/i;

const TRANSIENT_RPC_NAMES = new Set([
  'BlockNotFoundError',
  'HttpRequestError',
  'TimeoutError',
  'RpcRequestError',
  'InternalRpcError',
  'LimitExceededRpcError',
  'ResourceUnavailableRpcError',
  'ResourceNotFoundRpcError',
  'WebSocketRequestError',
]);

const TRANSIENT_RPC_PATTERN =
  /\bHTTP request failed\b|\b429\b|\brate.?limit|\btimed?\s*out\b|\bfailed to fetch\b|\bnetwork error\b|\bECONN|\bENOTFOUND\b|\bETIMEDOUT\b|\binternal\s+(?:json-rpc\s+|server\s+)?error\b|\bmissing trie node\b|\bservice unavailable\b/i;

const exhaustedErrors = new WeakSet();

function walkErrorChain(error, visit) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current != null && depth < 12; depth++) {
    if (visit(current)) return true;
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

function isContractRevertError(error) {
  return walkErrorChain(error, current => {
    if (typeof current !== 'object') return false;
    if (current.code === 3 || current.name === 'ExecutionRevertedError') return true;
    if (current.name === 'ContractFunctionRevertedError' && current.data !== undefined) return true;
    return false;
  });
}

export function isBlockNotFoundError(error) {
  if (isContractRevertError(error)) return false;
  return walkErrorChain(error, current => {
    if (typeof current === 'string') return BLOCK_NOT_FOUND_PATTERN.test(current);
    if (typeof current !== 'object') return false;
    if (current.name === 'BlockNotFoundError') return true;
    for (const field of ['details', 'shortMessage', 'message', 'reason', 'data']) {
      const value = current[field];
      if (typeof value === 'string' && BLOCK_NOT_FOUND_PATTERN.test(value)) return true;
    }
    return false;
  });
}

export function isTransactionNotFoundError(error) {
  if (isContractRevertError(error)) return false;
  return walkErrorChain(error, current => {
    if (typeof current === 'string') return TX_NOT_FOUND_PATTERN.test(current);
    if (typeof current !== 'object') return false;
    if (current.name === 'TransactionNotFoundError') return true;
    for (const field of ['details', 'shortMessage', 'message', 'reason']) {
      const value = current[field];
      if (typeof value === 'string' && TX_NOT_FOUND_PATTERN.test(value)) return true;
    }
    return false;
  });
}

export function isTransientRpcError(error) {
  if (isContractRevertError(error)) return false;
  if (isBlockNotFoundError(error)) return true;
  return walkErrorChain(error, current => {
    if (typeof current === 'string') return TRANSIENT_RPC_PATTERN.test(current);
    if (typeof current !== 'object') return false;
    if (typeof current.name === 'string' && TRANSIENT_RPC_NAMES.has(current.name)) return true;
    // Viem's getContractError converts JSON-RPC -32603 (InternalRpcError) into a
    // ContractFunctionRevertedError with cause/data/raw/signature all undefined.
    if (
      current.name === 'ContractFunctionRevertedError' &&
      current.data === undefined &&
      current.raw === undefined &&
      current.signature === undefined &&
      typeof current.reason === 'string' &&
      !/execution reverted/i.test(current.reason)
    ) {
      return true;
    }
    for (const field of ['details', 'shortMessage', 'message', 'reason']) {
      const value = current[field];
      if (typeof value === 'string' && TRANSIENT_RPC_PATTERN.test(value)) return true;
    }
    return false;
  });
}

export function wasBlockNotFoundExhausted(error) {
  return walkErrorChain(error, current => typeof current === 'object' && exhaustedErrors.has(current));
}

function normalizeDelays(delaysMs) {
  if (!Array.isArray(delaysMs)) return DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS;
  return delaysMs.map(d => (typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : 0));
}

async function retryMatching(fn, matches, delaysMs, markExhausted) {
  const delays = normalizeDelays(delaysMs);
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= delays.length || !matches(error) || wasBlockNotFoundExhausted(error)) {
        if (markExhausted && error && typeof error === 'object' && delays.length > 0 && attempt >= delays.length && matches(error)) {
          exhaustedErrors.add(error);
        }
        throw error;
      }
      const delay = delays[attempt];
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function withBlockNotFoundRetry(fn, delaysMs = DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS) {
  return retryMatching(fn, isBlockNotFoundError, delaysMs, true);
}

export function withPostReceiptRetry(fn, delaysMs = DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS) {
  return retryMatching(
    fn,
    error => isBlockNotFoundError(error) || isTransactionNotFoundError(error),
    delaysMs,
    false
  );
}

export function withBlockNotFoundTransport(transport, delaysMs = DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS) {
  return params => {
    const instance = transport(params);
    const originalRequest = instance.request;
    return {
      ...instance,
      request(args, options) {
        const method = typeof args?.method === 'string' ? args.method : '';
        if (!RETRYABLE_READ_METHODS.has(method)) return originalRequest.call(instance, args, options);
        return withBlockNotFoundRetry(() => originalRequest.call(instance, args, options), delaysMs);
      },
    };
  };
}
