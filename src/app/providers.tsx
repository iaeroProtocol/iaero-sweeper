'use client';

import { WagmiProvider, fallback, http } from 'wagmi';
import { mainnet, base, arbitrum, optimism, polygon, bsc, avalanche, scroll, linea } from 'wagmi/chains';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RainbowKitProvider, getDefaultConfig, darkTheme, lightTheme } from '@rainbow-me/rainbowkit';
import { BrandThemeProvider, useBrandTheme } from '@/components/brand';
import { withBlockNotFoundTransport } from '@/lib/base-rpc-retry.mjs';
import { shouldThrowRpcError, withProxyCooldownTransport } from '@/lib/rpc-fallback-transport.mjs';

function chainTransport(chainId: number, publicFallbacks: readonly string[]) {
  const fallbacks = publicFallbacks.map(url => http(url, { timeout: 10_000 }));
  // Use the guarded same-origin Alchemy read proxy first in browsers, falling back
  // automatically to verified healthy public RPCs on 429/503/timeout/network failure
  // with a per-chain cooldown so transient outages do not stall every subsequent call.
  // During SSR (no window), use public URLs directly so relative URLs are never fetched.
  const transports =
    typeof window === 'undefined'
      ? fallbacks
      : [
          withProxyCooldownTransport(http(`/api/rpc/${chainId}`, { timeout: 8_500 })),
          ...fallbacks,
        ];
  return fallback(transports, { retryCount: 0, shouldThrow: shouldThrowRpcError });
}

const config = getDefaultConfig({
  appName: 'iAERO Token Sweeper',
  projectId: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || 'demo',
  chains: [base, mainnet, arbitrum, optimism, polygon, bsc, avalanche, scroll, linea],
  transports: {
    [base.id]: withBlockNotFoundTransport(
      chainTransport(base.id, [
        'https://mainnet.base.org',
        'https://base-rpc.publicnode.com',
        'https://base.drpc.org',
      ])
    ),
    [mainnet.id]: chainTransport(mainnet.id, [
      'https://ethereum-rpc.publicnode.com',
      'https://eth.drpc.org',
      'https://1rpc.io/eth',
    ]),
    [arbitrum.id]: chainTransport(arbitrum.id, [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum-one-rpc.publicnode.com',
      'https://arbitrum.drpc.org',
    ]),
    [optimism.id]: chainTransport(optimism.id, [
      'https://mainnet.optimism.io',
      'https://optimism-rpc.publicnode.com',
      'https://optimism.drpc.org',
    ]),
    [polygon.id]: chainTransport(polygon.id, [
      'https://polygon.drpc.org',
      'https://1rpc.io/matic',
    ]),
    [bsc.id]: chainTransport(bsc.id, [
      'https://bsc-dataseed.binance.org',
      'https://bsc-rpc.publicnode.com',
      'https://bsc.drpc.org',
      'https://1rpc.io/bnb',
    ]),
    [avalanche.id]: chainTransport(avalanche.id, [
      'https://api.avax.network/ext/bc/C/rpc',
      'https://avalanche-c-chain-rpc.publicnode.com',
      'https://avalanche.drpc.org',
    ]),
    [scroll.id]: chainTransport(scroll.id, [
      'https://rpc.scroll.io',
      'https://scroll.drpc.org',
      'https://1rpc.io/scroll',
    ]),
    [linea.id]: chainTransport(linea.id, [
      'https://rpc.linea.build',
      'https://linea.drpc.org',
      'https://1rpc.io/linea',
    ]),
  },
  ssr: true,
});

const queryClient = new QueryClient();

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <BrandThemeProvider>
      <WagmiProvider config={config}>
        <QueryClientProvider client={queryClient}>
          <BrandedWalletTheme>{children}</BrandedWalletTheme>
        </QueryClientProvider>
      </WagmiProvider>
    </BrandThemeProvider>
  );
}

function BrandedWalletTheme({children}: {children: React.ReactNode}) {
  const {theme} = useBrandTheme();
  const walletTheme = (theme === 'dark' ? darkTheme : lightTheme)({
    accentColor: '#2464df', accentColorForeground: 'white', borderRadius: 'large', fontStack: 'system', overlayBlur: 'none',
  });
  walletTheme.fonts.body = 'Manrope, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  return <RainbowKitProvider theme={walletTheme} modalSize="compact">{children}</RainbowKitProvider>;
}
