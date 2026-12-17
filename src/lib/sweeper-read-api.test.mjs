import test from 'node:test';
import assert from 'node:assert/strict';
import {parseQuoteRequest,handleQuoteRequest,discoverTokens,READ_API_CHAINS} from './sweeper-read-api.ts';
const addr=n=>'0x'+BigInt(n).toString(16).padStart(40,'0'),wallet=addr(100),sell=addr(101),buy=addr(102),key='sentinel-private-test-key',AH='0x0000000000001ff3684f28c67538d4d072c22734',treasury='0xe6e7d3c6379ad80de02f26ccc72605d0f70d5201';
const response=(d,status=200)=>new Response(JSON.stringify(d),{status,headers:{'content-type':'application/json'}});
const quoteParams=(chainId='8453')=>new URLSearchParams({chainId,sellToken:sell,buyToken:buy,sellAmount:'123456',taker:READ_API_CHAINS[chainId].swapper,slippageBps:'50',txOrigin:wallet});
const quoteBody=url=>{const p=new URL(url).searchParams;return{sellToken:p.get('sellToken'),buyToken:p.get('buyToken'),sellAmount:p.get('sellAmount'),buyAmount:'10000',minBuyAmount:'9950',transaction:{to:AH,data:'0x2213bc0b00000000',value:'0'},liquidityAvailable:true};};
test('all nine chains retain exact RewardSwapper binding and existing5bps treasury policy',async()=>{
 for(const chainId of Object.keys(READ_API_CHAINS)){let seen;const r=await handleQuoteRequest(quoteParams(chainId),{ZERO_EX_API_KEY:key},{fetchImpl:async(url,init)=>{seen=new URL(url);assert.equal(init.redirect,'manual');assert.equal(init.headers['0x-api-key'],key);assert(init.signal);const d=quoteBody(url);d.extraSecret='https://provider.invalid/'+key;return response(d);}});assert.equal(r.status,200);assert.equal(seen.origin,'https://api.0x.org');assert.equal(seen.searchParams.get('taker'),READ_API_CHAINS[chainId].swapper);assert.equal(seen.searchParams.get('recipient'),READ_API_CHAINS[chainId].swapper);assert.equal(seen.searchParams.get('swapFeeBps'),'5');assert.equal(seen.searchParams.get('swapFeeRecipient'),treasury);assert.equal(seen.searchParams.get('swapFeeToken'),buy);assert.equal(r.data.transaction.value,'0');assert.equal(r.data.minBuyAmount,'9950');assert(!JSON.stringify(r.data).includes(key));}
 assert.equal(READ_API_CHAINS['59144'].swapper,'0x679e6e600e480d99f8aed8555953ad2cf43bab96');
});
test('unknown/duplicate parameters, bad chain/address/uint/taker/slippage and recipient/value/fee overrides reject before fetch',async()=>{
 let calls=0,keyReads=0;const fetchImpl=async()=>{calls++;throw Error('must not fetch');},guardedEnv={get ZERO_EX_API_KEY(){keyReads++;return key;}};
 for(const mutate of [p=>p.set('recipient',wallet),p=>p.set('value','1'),p=>p.set('swapFeeBps','0'),p=>p.append('sellAmount','999'),p=>p.set('chainId','8453junk'),p=>p.set('wallet',wallet),p=>p.set('taker',wallet),p=>p.set('sellAmount','0'),p=>p.set('sellAmount',(2n**256n).toString()),p=>p.set('sellAmount','001'),p=>p.set('sellToken',addr(0)),p=>p.set('slippageBps','501')]){const p=quoteParams();mutate(p);assert.throws(()=>parseQuoteRequest(p),/^Error: Invalid quote request\.$/);assert.equal((await handleQuoteRequest(p,guardedEnv,{fetchImpl})).status,400);}
 assert.equal(keyReads,0);
 assert.equal(calls,0);assert.equal((await handleQuoteRequest(quoteParams(),{ZERO_EX_API_KEY:key,SWAP_FEE_BPS:'6'},{fetchImpl})).status,503);assert.equal(calls,0);
});
test('quote identity/router/value corruption fails closed and safe errors never reflect provider URL/key',async()=>{
 for(const edit of [d=>d.sellToken=wallet,d=>d.buyToken=wallet,d=>d.sellAmount='2',d=>d.buyAmount='0',d=>delete d.minBuyAmount,d=>d.minBuyAmount='0',d=>d.minBuyAmount='10001',d=>d.minBuyAmount='9949',d=>d.minBuyAmount='1.5',d=>d.transaction.to=wallet,d=>d.transaction.value='1',d=>d.taker=wallet,d=>d.recipient=wallet]){const r=await handleQuoteRequest(quoteParams(),{ZERO_EX_API_KEY:key},{fetchImpl:async url=>{const d=quoteBody(url);edit(d);return response(d);}});assert.equal(r.status,422);assert.equal(r.data.code,'INVALID_EXECUTABLE_QUOTE');}
 const noRoute=await handleQuoteRequest(quoteParams(),{ZERO_EX_API_KEY:key},{fetchImpl:async()=>response({liquidityAvailable:false})});assert.equal(noRoute.data.code,'NO_ROUTE_FOR_AMOUNT');
 for(const status of [401,403,429,500]){const r=await handleQuoteRequest(quoteParams(),{ZERO_EX_API_KEY:key},{fetchImpl:async()=>response({reason:'https://secret.example/'+key,validationErrors:[key]},status)});assert(!JSON.stringify(r).includes(key));assert(!JSON.stringify(r).includes('https://'));assert(r.status>=400);}
});
test('hung quote transport has one bounded deadline even when fetch ignores abort',async()=>{
 const start=performance.now(),r=await handleQuoteRequest(quoteParams(),{ZERO_EX_API_KEY:key},{budgetMs:20,fetchImpl:()=>new Promise(()=>{})});assert.equal(r.status,503);assert.equal(r.data.code,'QUOTE_TIMEOUT');assert(performance.now()-start<300);
});
test('configured discovery sources start concurrently, skip retired/unkeyed providers, combine all candidates and retain Alchemy pagination',async()=>{
 let release;const gate=new Promise(r=>release=r),starts=[],serverKey='server-only-test-key';const candidates=Array.from({length:4},(_,i)=>addr(201+i));
 const fetchImpl=async(url,init)=>{const u=new URL(url);starts.push(u.hostname);await gate;assert.equal(init.redirect,'manual');assert(init.signal);if(u.hostname.includes('alchemy')){assert(u.pathname.includes(serverKey));assert(!u.pathname.includes('legacy-key'));const d=JSON.parse(init.body);return response({result:{tokenBalances:[{contractAddress:candidates[d.id-1],tokenBalance:'0x1'}],...(d.id===1?{pageKey:'next-page'}:{})}});}if(u.hostname==='api.etherscan.io'){assert.equal(u.searchParams.get('chainid'),'8453');assert.equal(u.searchParams.get('apikey'),key);return response({status:'1',result:[{contractAddress:candidates[2]}]});}if(u.hostname==='deep-index.moralis.io')return response([{token_address:candidates[3],balance:'100'}]);throw Error('unexpected host: '+u.hostname);};
 const promise=discoverTokens(new URLSearchParams({chainId:'8453',wallet}),{ALCHEMY_API_KEY:serverKey,NEXT_PUBLIC_ALCHEMY_KEY:'legacy-key',BASESCAN_API_KEY:key,MORALIS_API_KEY:key},{fetchImpl});await new Promise(r=>setImmediate(r));assert.equal(starts.length,3,'All three configured providers started before any response resolved');release();const r=await promise;assert.equal(r.status,200);assert.deepEqual(r.data.tokens,candidates.sort());assert.equal(r.data.partial,false);assert.equal(r.data.complete,true);assert.equal(r.data.providers.find(p=>p.provider==='alchemy').pages,2);assert.equal(r.data.providers.find(p=>p.provider==='1inch').status,'not-configured');assert.equal(r.data.providers.find(p=>p.provider==='ankr').status,'not-configured');assert.equal(starts.length,4);assert(!JSON.stringify(r).includes(key));
});
test('audit M1: Polygon/EVM scans with only Alchemy skip dead 1inch/Ankr/unkeyed Etherscan V2 and complete cleanly',async()=>{
 const hosts=[];
 const r=await discoverTokens(new URLSearchParams({chainId:'137',wallet}),{ALCHEMY_API_KEY:key},{
  fetchImpl:async(url)=>{const u=new URL(url);hosts.push(u.hostname);if(u.hostname==='polygon-mainnet.g.alchemy.com')return response({result:{tokenBalances:[{contractAddress:addr(701),tokenBalance:'0x2'}]}});throw Error('unexpected provider call: '+u.hostname);}
 });
 assert.equal(r.status,200);assert.deepEqual(hosts,['polygon-mainnet.g.alchemy.com']);assert.deepEqual(r.data.tokens,[addr(701)]);assert.equal(r.data.partial,false);assert.equal(r.data.complete,true);
 for(const p of ['1inch','ankr','explorer','moralis'])assert.equal(r.data.providers.find(x=>x.provider===p).status,'not-configured');
});
test('audit M1: hanging secondary provider is bounded by secondaryBudgetMs without stalling Alchemy',async()=>{
 const start=performance.now();
 const r=await discoverTokens(new URLSearchParams({chainId:'137',wallet}),{ALCHEMY_API_KEY:key,MORALIS_API_KEY:key},{
  budgetMs:500,secondaryBudgetMs:30,
  fetchImpl:async(url)=>{const u=new URL(url);if(u.hostname==='polygon-mainnet.g.alchemy.com')return response({result:{tokenBalances:[{contractAddress:addr(702),tokenBalance:'0x1'}]}});return new Promise(()=>{});}
 });
 const elapsed=performance.now()-start;
 assert.equal(r.status,200);assert(elapsed<250,`expected fast secondary timeout, got ${elapsed}ms`);assert.deepEqual(r.data.tokens,[addr(702)]);assert.equal(r.data.providers.find(p=>p.provider==='alchemy').status,'complete');assert.equal(r.data.providers.find(p=>p.provider==='moralis').reason,'TIMEOUT');assert.equal(r.data.partial,true);
});
test('BSC and Avalanche enable Alchemy discovery plus keyed Etherscan V2 (preferring ETHERSCAN_API_KEY) and keyless Routescan explorers',async()=>{
 const bscSeen=[];
 const bsc=await discoverTokens(new URLSearchParams({chainId:'56',wallet}),{ALCHEMY_API_KEY:key,ETHERSCAN_API_KEY:'eth-v2-key',BSCSCAN_API_KEY:'legacy-v1-key'},{
  fetchImpl:async(url)=>{const u=new URL(url);bscSeen.push(u);if(u.hostname==='bnb-mainnet.g.alchemy.com')return response({result:{tokenBalances:[{contractAddress:addr(501),tokenBalance:'0x5'}]}});if(u.hostname==='api.etherscan.io'){assert.equal(u.searchParams.get('chainid'),'56');assert.equal(u.searchParams.get('apikey'),'eth-v2-key');return response({status:'1',result:[{contractAddress:addr(502)}]});}return new Response('blocked',{status:403});}
 });
 assert.equal(bsc.status,200);assert(bsc.data.tokens.includes(addr(501)));assert(bsc.data.tokens.includes(addr(502)));
 assert.equal(bsc.data.providers.find(p=>p.provider==='alchemy').status,'complete');
 assert.equal(bsc.data.providers.find(p=>p.provider==='explorer').status,'complete');
 assert.equal(bsc.data.complete,true);

 const avax=await discoverTokens(new URLSearchParams({chainId:'43114',wallet}),{ALCHEMY_API_KEY:key},{
  fetchImpl:async(url)=>{const u=new URL(url);if(u.hostname==='avax-mainnet.g.alchemy.com')return response({result:{tokenBalances:[{contractAddress:addr(601),tokenBalance:'0x7'}]}});if(u.hostname==='api.routescan.io'){assert.equal(u.pathname,'/v2/network/mainnet/evm/43114/etherscan/api');assert.equal(u.searchParams.get('chainid'),null);return response({status:'1',result:[{contractAddress:addr(602)}]});}return new Response('blocked',{status:403});}
 });
 assert.equal(avax.status,200);assert(avax.data.tokens.includes(addr(601)));assert(avax.data.tokens.includes(addr(602)));
 assert.equal(avax.data.providers.find(p=>p.provider==='alchemy').status,'complete');
 assert.equal(avax.data.providers.find(p=>p.provider==='explorer').status,'complete');
 assert.equal(avax.data.complete,true);
});
test('provider deadline/error/limit preserve other discoveries and report partial without credential leakage',async()=>{
 const fetchImpl=async(url,init)=>{const u=new URL(url);if(u.hostname.includes('alchemy')){const id=JSON.parse(init.body).id;return response({result:{tokenBalances:[{contractAddress:addr(300+id),tokenBalance:'1'}],pageKey:'page'+id}});}if(u.hostname==='deep-index.moralis.io')return new Promise(()=>{});if(u.hostname==='api.etherscan.io')throw Error('https://private.example/'+key);return response([]);};
 const start=performance.now(),r=await discoverTokens(new URLSearchParams({chainId:'8453',wallet}),{NEXT_PUBLIC_ALCHEMY_KEY:key,MORALIS_API_KEY:key,BASESCAN_API_KEY:key},{budgetMs:50,fetchImpl});assert(performance.now()-start<400);assert.equal(r.data.partial,true);assert(r.data.tokens.includes(addr(301)));const alchemy=r.data.providers.find(p=>p.provider==='alchemy');assert.equal(alchemy.pages,10);assert.equal(alchemy.reason,'PAGE_LIMIT');assert.equal(r.data.providers.find(p=>p.provider==='moralis').reason,'TIMEOUT');assert.equal(r.data.providers.find(p=>p.provider==='explorer').reason,'TRANSPORT');assert(!JSON.stringify(r).includes(key));assert(!JSON.stringify(r).includes('https://private'));
});
test('audit R1 S-1/S-3: late secondary fetch cannot mutate tokens/state after secondary timeout, and NaN budgets fall back safely',async()=>{
 let releaseMoralis,releaseAlchemy;const moralisGate=new Promise(r=>releaseMoralis=r),alchemyGate=new Promise(r=>releaseAlchemy=r);
 const p=discoverTokens(new URLSearchParams({chainId:'137',wallet}),{ALCHEMY_API_KEY:key,MORALIS_API_KEY:key},{
  budgetMs:500,secondaryBudgetMs:20,
  fetchImpl:async(url)=>{const u=new URL(url);if(u.hostname.includes('alchemy')){await alchemyGate;return response({result:{tokenBalances:[{contractAddress:addr(801),tokenBalance:'0x1'}]}}); }await moralisGate;return response({result:[{token_address:addr(802),balance:'1'}],cursor:'next'});}
 });
 await new Promise(r=>setTimeout(r,45));
 releaseMoralis();
 await new Promise(r=>setTimeout(r,20));
 releaseAlchemy();
 const r=await p;
 assert.equal(r.status,200);
 assert.deepEqual(r.data.tokens,[addr(801)],'late timed-out secondary must not inject tokens after its sub-budget expired');
 const moralis=r.data.providers.find(x=>x.provider==='moralis');
 assert.equal(moralis.status,'partial');assert.equal(moralis.reason,'TIMEOUT');assert.equal(moralis.count,0);
 const nanRes=await discoverTokens(new URLSearchParams({chainId:'137',wallet}),{ALCHEMY_API_KEY:key},{budgetMs:Number.NaN,secondaryBudgetMs:Number.NaN,fetchImpl:async()=>response({result:{tokenBalances:[{contractAddress:addr(803),tokenBalance:'0x1'}]}}),});
 assert.equal(nanRes.status,200);assert.equal(nanRes.data.budgetMs,7800);assert.deepEqual(nanRes.data.tokens,[addr(803)]);
 let listeners=0;const fakeSignal={aborted:false,addEventListener(){listeners++;},removeEventListener(){listeners--;}};
 await assert.rejects(()=>discoverTokens(new URLSearchParams({chainId:'137',wallet}),{get ALCHEMY_API_KEY(){throw Error('boom');}},{budgetMs:60000,signal:fakeSignal}));
 assert.equal(listeners,0,'life.close() must run in finally even when env getter throws');
});
test('discovery rejects malformed inputs before network and never turns unconfigured/invalid responses into zero-wallet completeness',async()=>{
 let calls=0;const fetchImpl=async()=>{calls++;return new Response('<html>'+key,{status:200});};for(const p of [new URLSearchParams({chainId:'8453oops',wallet}),new URLSearchParams({chainId:'8453',wallet:'not-wallet'}),new URLSearchParams({chainId:'8453',wallet,provider:'https://attacker'})])assert.equal((await discoverTokens(p,{},{fetchImpl})).status,400);assert.equal(calls,0);const r=await discoverTokens(new URLSearchParams({chainId:'8453',wallet}),{},{fetchImpl});assert.equal(r.data.partial,true);assert.equal(r.data.complete,false);assert.equal(r.data.count,0);assert.equal(calls,0);assert(!JSON.stringify(r).includes(key));const badAvax=await discoverTokens(new URLSearchParams({chainId:'43114',wallet}),{},{fetchImpl});assert.equal(badAvax.data.partial,true);assert.equal(badAvax.data.complete,false);assert.equal(badAvax.data.count,0);assert(!JSON.stringify(badAvax).includes(key));
});
