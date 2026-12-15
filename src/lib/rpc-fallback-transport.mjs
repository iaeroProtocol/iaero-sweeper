// Client-side failover policy & circuit breaker for the guarded /api/rpc/[chainId] proxy.
// Prevents repeated 8s stalls or 429/503 hammering when the proxy is temporarily cooling down,
// and short-circuits deterministic EVM reverts (code 3) instead of replaying across fallbacks.

const DEFAULT_COOLDOWN_MS = 30_000;
const MIN_RETRY_AFTER_MS = 15_000;
const MAX_RETRY_AFTER_MS = 60_000;

export function shouldThrowRpcError(error) {
  if (!error || typeof error !== 'object') return false;
  const code = error.code;
  if (typeof code === 'number') {
    if (code === 3 || code === -32003 || code === 4001 || code === 5000) return true;
  }
  const message = typeof error.message === 'string' ? error.message : '';
  return /execution reverted|gas required exceeds allowance/i.test(message);
}

function cooldownDurationMs(error, defaultCooldownMs) {
  if (!error || typeof error !== 'object') return 0;
  const status = error.status;
  if (status === 429) {
    const raw = typeof error.headers?.get === 'function' ? error.headers.get('retry-after') : null;
    if (raw && /^\d{1,5}$/.test(raw.trim())) {
      const ms = Number(raw.trim()) * 1000;
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms));
    }
    return defaultCooldownMs;
  }
  if (status === 503 || status === 502 || status === 504) return defaultCooldownMs;
  if (error.name === 'TimeoutError') return defaultCooldownMs;
  if (error.name === 'HttpRequestError' && status === undefined) return defaultCooldownMs;
  return 0;
}

export function withProxyCooldownTransport(
  transport,
  { cooldownMs = DEFAULT_COOLDOWN_MS, now = () => Date.now() } = {}
) {
  let cooledUntil = 0;
  return params => {
    const instance = transport(params);
    const originalRequest = instance.request;
    return {
      ...instance,
      async request(args, options) {
        if (now() < cooledUntil) {
          throw new Error('RPC proxy temporarily cooling down; using fallback RPC.');
        }
        try {
          const result = await originalRequest.call(instance, args, options);
          cooledUntil = 0;
          return result;
        } catch (error) {
          if (!shouldThrowRpcError(error)) {
            const duration = cooldownDurationMs(error, cooldownMs);
            if (duration > 0) cooledUntil = now() + duration;
          }
          throw error;
        }
      },
    };
  };
}
