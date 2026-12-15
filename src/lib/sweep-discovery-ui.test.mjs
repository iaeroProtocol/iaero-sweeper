import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {discoveryFailureMessage,discoveredTokenAddresses,parseTokenInfoMulticallResults,TOKEN_BALANCE_READ_ERROR} from './sweep-discovery-ui.ts';
test('discovery HTTP failures expose only fixed safe retry information',()=>{
  assert.equal(discoveryFailureMessage(429,'30'),'Token discovery is rate limited. Retry in 30 seconds.');
  const now=Date.parse('2026-11-16T12:00:00Z');
  assert.match(discoveryFailureMessage(503,'Mon, 16 Nov 2026 12:01:00 GMT',now),/Retry in 60 seconds/);
  for(const value of [null,'https://secret.invalid/key','-1','0','9999999999','token=SECRET','Mon, 16 Nov 2026 11:59:00 GMT']){
    assert.equal(discoveryFailureMessage(503,value,now),'Token discovery is temporarily unavailable. Retry the scan shortly.');
  }
});
test('only a valid successful token list can represent an empty wallet',()=>{
  assert.deepEqual(discoveredTokenAddresses({tokens:[]}),[]);
  const token='0x'+'a'.repeat(40);
  assert.deepEqual(discoveredTokenAddresses({tokens:[token,token.toUpperCase().replace('0X','0x')]}),[token]);
  for(const value of [null,{},[],{error:'secret provider payload'},{tokens:[null]},{tokens:['0x123']},{tokens:['https://secret.invalid/key']}])assert.throws(()=>discoveredTokenAddresses(value),/^Error: Token discovery returned an invalid response\. Retry the scan\.$/);
});
test('page preserves displayed rows until discovery succeeds and propagates safe failures',()=>{
  const page=readFileSync(new URL('../app/sweeper/page.tsx',import.meta.url),'utf8');
  const scan=page.slice(page.indexOf('const scanWalletTokens ='),page.indexOf('// Reset scan state'));
  assert.doesNotMatch(scan.slice(0,scan.indexOf('try {')),/setTokens\(\[\]\)/);
  assert.match(page,/if\(!res\.ok\)throw new Error\(discoveryFailureMessage\(res\.status,res\.headers\.get\('Retry-After'\)\)\)/);
  assert.match(page,/const addresses=discoveredTokenAddresses\(data\)/);
  assert.match(page,/return addresses;/);
  assert.match(page,/Token discovery could not be reached\. Retry the scan\./);
});
test('multicall parser surfaces RPC/transport failures instead of returning zero balances',()=>{
  const a1='0x'+'1'.repeat(40), a2='0x'+'2'.repeat(40);
  // Healthy mixed batch: one valid ERC-20 + one reverting/non-ERC20 spam token.
  const revertErr=Object.assign(new Error('reverted'),{name:'ContractFunctionExecutionError',cause:Object.assign(new Error('HTTP request failed'),{name:'ContractFunctionRevertedError',data:{errorName:'Error',args:['HTTP request failed']}})});
  const ok=parseTokenInfoMulticallResults([a1,a2],[
    {status:'success',result:'USDC'},
    {status:'success',result:'USD Coin'},
    {status:'success',result:6},
    {status:'success',result:1_500_000n},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:revertErr},
  ]);
  assert.equal(ok.length,2);
  assert.equal(ok[0].balance,1_500_000n);
  assert.equal(ok[0].unitsVerified,true);
  assert.equal(ok[1].balance,0n);
  assert.equal(ok[1].symbol,'UNKNOWN');

  // Single non-ERC20 manual address whose contract returns empty data does not falsely throw RPC error.
  const nonErc20=parseTokenInfoMulticallResults([a1],[
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
    {status:'failure',error:Object.assign(new Error('zero'),{name:'ContractFunctionZeroDataError'})},
  ]);
  assert.equal(nonErc20[0].balance,0n);

  // Viem multicall chunk rejection shares the exact same rejection object across calls (e.g. HTTP 525 / 401).
  const sharedHttpErr=Object.assign(new Error('HTTP request failed. Status: 401'),{name:'HttpRequestError'});
  assert.throws(()=>parseTokenInfoMulticallResults([a1],[
    {status:'failure',error:sharedHttpErr},
    {status:'failure',error:sharedHttpErr},
    {status:'failure',error:sharedHttpErr},
    {status:'failure',error:sharedHttpErr},
  ]),new RegExp(TOKEN_BALANCE_READ_ERROR.replace('.','\\.')));

  // Partial chunk failure (first token succeeds, second page rejects with RPC failure) also throws.
  const sharedNetworkErr=new TypeError('Failed to fetch');
  assert.throws(()=>parseTokenInfoMulticallResults([a1,a2],[
    {status:'success',result:'USDC'},
    {status:'success',result:'USD Coin'},
    {status:'success',result:6},
    {status:'success',result:100n},
    {status:'failure',error:sharedNetworkErr},
    {status:'failure',error:sharedNetworkErr},
    {status:'failure',error:sharedNetworkErr},
    {status:'failure',error:sharedNetworkErr},
  ]),new RegExp(TOKEN_BALANCE_READ_ERROR.replace('.','\\.')));

  // All balanceOf calls failing with non-contract unknown errors throws.
  assert.throws(()=>parseTokenInfoMulticallResults([a1],[
    {status:'failure',error:new Error('boom-1')},
    {status:'failure',error:new Error('boom-2')},
    {status:'failure',error:new Error('boom-3')},
    {status:'failure',error:new Error('boom-4')},
  ]),new RegExp(TOKEN_BALANCE_READ_ERROR.replace('.','\\.')));

  // Metadata-only chunk rejection (mid-token split where balanceOf succeeded but metadata chunk failed) also throws.
  const metaErr=new Error('chunk rejected');
  assert.throws(()=>parseTokenInfoMulticallResults([a1],[
    {status:'failure',error:metaErr},
    {status:'failure',error:metaErr},
    {status:'failure',error:metaErr},
    {status:'success',result:100n},
  ]),new RegExp(TOKEN_BALANCE_READ_ERROR.replace('.','\\.')));

  // Non-numeric decimals (null / empty string) never coerce to verified 0 decimals.
  const badDecimals=parseTokenInfoMulticallResults([a1],[
    {status:'success',result:'TOK'},
    {status:'success',result:'Token'},
    {status:'success',result:null},
    {status:'success',result:50n},
  ]);
  assert.equal(badDecimals[0].unitsVerified,false);
  assert.equal(badDecimals[0].decimals,0);
});
