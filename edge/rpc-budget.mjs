/**
 * Dedicated weighted D1 admission ledger for /api/rpc/[chainId].
 *
 * Kept isolated from provider_usage (0x/CoinGecko/discovery/Solana) so read RPC
 * volume can never starve quote/discovery endpoints that have no public fallback.
 * Per-client limits are strictly well below global limits, and IPv6 addresses are
 * canonicalized to /64 prefixes so rotating /128s within one allocation shares
 * the same client bucket.
 */

export const RPC_BUDGET_LIMITS = Object.freeze({
  clientMinute: 180,
  clientHour: 1200,
  clientDay: 4000,
  globalHour: 12000,
  globalDay: 60000,
  gateTimeoutMs: 1000,
  retentionSeconds: 172800,
  cleanupRows: 64,
});

const VALID_CHAIN_IDS = new Set([1, 8453, 42161, 10, 137, 56, 43114, 534352, 59144]);

const ADMIT_SQL = `
INSERT INTO rpc_usage (client_hash, chain_id, units, admitted_at)
SELECT ?1, ?2, ?3, unixepoch()
WHERE
  coalesce((SELECT sum(units) FROM rpc_usage INDEXED BY rpc_usage_client_time
    WHERE client_hash = ?1 AND admitted_at >= unixepoch() - 60), 0) + ?3 <= 180
  AND coalesce((SELECT sum(units) FROM rpc_usage INDEXED BY rpc_usage_client_time
    WHERE client_hash = ?1 AND admitted_at >= unixepoch() - 3600), 0) + ?3 <= 1200
  AND coalesce((SELECT sum(units) FROM rpc_usage INDEXED BY rpc_usage_client_time
    WHERE client_hash = ?1 AND admitted_at >= unixepoch() - 86400), 0) + ?3 <= 4000
  AND coalesce((SELECT sum(units) FROM rpc_usage INDEXED BY rpc_usage_time
    WHERE admitted_at >= unixepoch() - 3600), 0) + ?3 <= 12000
  AND coalesce((SELECT sum(units) FROM rpc_usage INDEXED BY rpc_usage_time
    WHERE admitted_at >= unixepoch() - 86400), 0) + ?3 <= 60000
RETURNING id`;

const CLEANUP_SQL = `
DELETE FROM rpc_usage WHERE id IN (
  SELECT id FROM rpc_usage INDEXED BY rpc_usage_time
  WHERE admitted_at < unixepoch() - 172800 ORDER BY admitted_at, id LIMIT 64
)`;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function failure(status) {
  const denied = status === 429;
  return new Response(JSON.stringify({
    code: denied ? 'RPC_RATE_LIMITED' : 'RPC_BUDGET_UNAVAILABLE',
    error: denied
      ? 'RPC rate limit reached. Retry shortly.'
      : 'RPC request admission is temporarily unavailable. Retry shortly.',
  }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-provider-budget': 'd1-rpc-v1',
      'x-provider-budget-state': denied ? 'denied' : 'unavailable',
      'retry-after': '60',
    },
  });
}

function expandIpv6Prefix64(host) {
  const hasGap = host.includes('::');
  const [left = '', right = ''] = host.split('::');
  if (hasGap && host.indexOf('::') !== host.lastIndexOf('::')) return null;
  const leftParts = left ? left.split(':') : [];
  const rightParts = hasGap ? (right ? right.split(':') : []) : [];
  const missing = 8 - leftParts.length - rightParts.length;
  if (missing < 0 || (!hasGap && missing !== 0)) return null;
  const full = [...leftParts, ...Array(missing).fill('0'), ...rightParts];
  if (full.length !== 8 || !full.every(p => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return full.slice(0, 4).map(p => p.padStart(4, '0')).join(':') + '::/64';
}

export function canonicalRpcClient(value) {
  if (typeof value !== 'string' || value.length > 45) return null;
  if (/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value)) {
    return value.split('.').every(part => Number(part) <= 255) ? value : null;
  }
  if (!value.includes(':') || !/^[0-9a-fA-F:.]+$/.test(value)) return null;
  try {
    const host = new URL(`https://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const a = parseInt(mapped[1], 16);
      const b = parseInt(mapped[2], 16);
      return [a >> 8, a & 255, b >> 8, b & 255].join('.');
    }
    return expandIpv6Prefix64(host);
  } catch {
    return null;
  }
}

async function clientHash(canonicalClient) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('iaero-rpc-budget-client-v1\0' + canonicalClient)
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function deadline(work, externalSignal) {
  const controller = new AbortController();
  let timer, cancel;
  try {
    const stopped = new Promise((_, reject) => {
      cancel = () => {
        controller.abort();
        reject(new Error('RPC admission stopped'));
      };
      timer = setTimeout(cancel, RPC_BUDGET_LIMITS.gateTimeoutMs);
      externalSignal?.addEventListener('abort', cancel, {once: true});
      if (externalSignal?.aborted) cancel();
    });
    const operation = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error('RPC admission cancelled');
      return work(controller.signal);
    });
    return await Promise.race([operation, stopped]);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}

function cleanup(db, ctx) {
  try {
    if (typeof ctx?.waitUntil !== 'function') return;
    const work = deadline(() => db.prepare(CLEANUP_SQL).run()).catch(() => {});
    ctx.waitUntil(work);
  } catch {
    /* Best effort only; never remove a valid reservation. */
  }
}

export async function admitRpcUsage(request, env, ctx, usage) {
  try {
    const {chainId, units} = usage ?? {};
    if (!Number.isSafeInteger(chainId) || !VALID_CHAIN_IDS.has(chainId)) return failure(503);
    if (!Number.isSafeInteger(units) || units < 1 || units > 8) return failure(503);
    const db = env?.DISCOVERY_DB;
    if (!db || typeof db.prepare !== 'function' || !object(request.cf) || request.signal?.aborted) {
      return failure(503);
    }
    const client = canonicalRpcClient(request.headers.get('CF-Connecting-IP'));
    if (!client) return failure(503);
    const admitted = await deadline(async signal => {
      const hash = await clientHash(client);
      if (signal.aborted) throw new Error('RPC admission cancelled');
      return db.prepare(ADMIT_SQL).bind(hash, chainId, units).first();
    }, request.signal);
    if (request.signal?.aborted) return failure(503);
    if (admitted === null) return failure(429);
    if (!object(admitted) || !Number.isSafeInteger(admitted.id) || admitted.id <= 0) return failure(503);
    cleanup(db, ctx);
    return null;
  } catch {
    return failure(503);
  }
}
