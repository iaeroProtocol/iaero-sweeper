import type { Transport } from 'viem';

export declare const DEFAULT_BLOCK_NOT_FOUND_DELAYS_MS: readonly number[];
export declare const RETRYABLE_READ_METHODS: ReadonlySet<string>;
export declare function isBlockNotFoundError(error: unknown): boolean;
export declare function isTransactionNotFoundError(error: unknown): boolean;
export declare function isTransientRpcError(error: unknown): boolean;
export declare function wasBlockNotFoundExhausted(error: unknown): boolean;
export declare function withBlockNotFoundRetry<T>(
  fn: () => Promise<T>,
  delaysMs?: readonly number[]
): Promise<T>;
export declare function withPostReceiptRetry<T>(
  fn: () => Promise<T>,
  delaysMs?: readonly number[]
): Promise<T>;
export declare function withBlockNotFoundTransport<T extends Transport>(
  transport: T,
  delaysMs?: readonly number[]
): T;
