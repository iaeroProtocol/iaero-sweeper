-- Shared Cloudflare D1 primary schema for the guarded /api/rpc/[chainId] proxy.
-- Isolated from provider_usage so read RPC volume can never starve /api/0x/quote,
-- /api/coingecko/prices, /api/tokens/discover or /api/solana/*.

CREATE TABLE IF NOT EXISTS rpc_usage (
  id INTEGER PRIMARY KEY,
  client_hash TEXT NOT NULL CHECK (length(client_hash) = 64 AND client_hash NOT GLOB '*[^0-9a-f]*'),
  chain_id INTEGER NOT NULL CHECK (chain_id IN (1, 8453, 42161, 10, 137, 56, 43114, 534352, 59144)),
  units INTEGER NOT NULL CHECK (units BETWEEN 1 AND 8),
  admitted_at INTEGER NOT NULL CHECK (admitted_at > 0)
) STRICT;

CREATE INDEX IF NOT EXISTS rpc_usage_client_time
  ON rpc_usage (client_hash, admitted_at, units);

CREATE INDEX IF NOT EXISTS rpc_usage_time
  ON rpc_usage (admitted_at, units);
