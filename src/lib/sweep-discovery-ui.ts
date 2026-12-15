import { isTransientRpcError } from './base-rpc-retry.mjs';

// Fixed user-facing messages only: provider bodies, URLs and raw errors never
// become scan errors. Retry-After is advisory; retries remain user initiated.
export function discoveryFailureMessage(status: number, retryAfter: string | null, now = Date.now()): string {
  let seconds: number | undefined;
  if (retryAfter && /^\d{1,10}$/.test(retryAfter.trim())) seconds = Number(retryAfter.trim());
  else if (retryAfter) {
    const time = Date.parse(retryAfter);
    if (Number.isFinite(time)) seconds = Math.ceil((time - now) / 1000);
  }
  const retry = seconds !== undefined && seconds > 0 && seconds <= 86400 ? ` Retry in ${seconds} second${seconds === 1 ? '' : 's'}.` : ' Retry the scan shortly.';
  return (status === 429 ? 'Token discovery is rate limited.' : 'Token discovery is temporarily unavailable.') + retry;
}

export function discoveredTokenAddresses(data: unknown): `0x${string}`[] {
  if (!data || typeof data !== 'object' || !Array.isArray((data as {tokens?: unknown}).tokens)) throw new Error('Token discovery returned an invalid response. Retry the scan.');
  const tokens = (data as {tokens: unknown[]}).tokens;
  if (tokens.some(token => typeof token !== 'string' || !/^0x[0-9a-f]{40}$/i.test(token))) throw new Error('Token discovery returned an invalid response. Retry the scan.');
  return [...new Set(tokens.map(token => (token as string).toLowerCase() as `0x${string}`))];
}

export const TOKEN_BALANCE_READ_ERROR =
  'Unable to read token balances from the network. Retry the scan.';

export type MulticallResultEntry =
  | { status: 'success'; result: unknown; error?: undefined }
  | { status: 'failure'; error?: unknown; result?: undefined };

export interface ParsedTokenMulticallInfo {
  address: `0x${string}`;
  symbol: string;
  name: string;
  decimals: number;
  unitsVerified: boolean;
  balance: bigint;
}

const PER_TOKEN_CONTRACT_ERROR_NAMES = new Set([
  'ContractFunctionRevertedError',
  'ContractFunctionZeroDataError',
  'AbiDecodingZeroDataError',
  'AbiDecodingDataSizeTooSmallError',
  'AbiDecodingDataSizeInvalidError',
  'RawContractError',
]);

function isPerTokenContractError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 12; depth++) {
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    const obj = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (obj.code === 3) return true;
    if (typeof obj.name === 'string' && PER_TOKEN_CONTRACT_ERROR_NAMES.has(obj.name)) return true;
    current = obj.cause;
  }
  return false;
}

/**
 * Decodes ERC-20 metadata and balanceOf multicall results while refusing to
 * mask RPC/transport failures as zero balances ("No swappable tokens found").
 */
export function parseTokenInfoMulticallResults(
  addresses: readonly `0x${string}`[],
  results: readonly MulticallResultEntry[]
): ParsedTokenMulticallInfo[] {
  if (results.length !== addresses.length * 4) {
    throw new Error(TOKEN_BALANCE_READ_ERROR);
  }

  // When viem's multicall aggregate3 RPC rejects (HTTP 401/429/5xx/timeout/CORS),
  // viem assigns the exact same rejection error object reference to every entry in that chunk.
  // Checking across all entries catches both full-token and mid-token/metadata chunk rejections.
  const seenErrorObjects = new Set<object>();
  for (const entry of results) {
    if (entry?.status !== 'failure') continue;
    const err = entry.error;
    if (err !== null && typeof err === 'object') {
      if (seenErrorObjects.has(err)) {
        throw new Error(TOKEN_BALANCE_READ_ERROR);
      }
      seenErrorObjects.add(err);
    }
    if (isTransientRpcError(err)) {
      throw new Error(TOKEN_BALANCE_READ_ERROR);
    }
  }

  const parsed: ParsedTokenMulticallInfo[] = [];
  let balanceSuccessCount = 0;
  let nonContractBalanceFailure = false;

  for (let i = 0; i < addresses.length; i++) {
    const symbolRes = results[i * 4];
    const nameRes = results[i * 4 + 1];
    const decimalsRes = results[i * 4 + 2];
    const balanceRes = results[i * 4 + 3];

    if (balanceRes?.status === 'success' && typeof balanceRes.result === 'bigint') {
      balanceSuccessCount++;
    } else if (balanceRes?.status === 'failure' && !isPerTokenContractError(balanceRes.error)) {
      nonContractBalanceFailure = true;
    }

    const rawDecimals = decimalsRes?.status === 'success' ? decimalsRes.result : undefined;
    const decimalsValue =
      typeof rawDecimals === 'number' || typeof rawDecimals === 'bigint'
        ? Number(rawDecimals)
        : NaN;
    const unitsVerified =
      Number.isInteger(decimalsValue) && decimalsValue >= 0 && decimalsValue <= 36;

    parsed.push({
      address: addresses[i],
      symbol: symbolRes?.status === 'success' ? String(symbolRes.result) : 'UNKNOWN',
      name: nameRes?.status === 'success' ? String(nameRes.result) : 'Unknown Token',
      decimals: unitsVerified ? decimalsValue : 0,
      unitsVerified,
      balance:
        balanceRes?.status === 'success' && typeof balanceRes.result === 'bigint'
          ? balanceRes.result
          : 0n,
    });
  }

  if (addresses.length > 0 && balanceSuccessCount === 0 && nonContractBalanceFailure) {
    throw new Error(TOKEN_BALANCE_READ_ERROR);
  }

  return parsed;
}
