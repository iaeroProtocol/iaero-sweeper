import type { Transport } from 'viem';

export declare function shouldThrowRpcError(error: Error): boolean;
export declare function withProxyCooldownTransport<T extends Transport>(
  transport: T,
  options?: { cooldownMs?: number; now?: () => number }
): T;
