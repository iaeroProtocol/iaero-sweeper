// Public runtime bytes are real; pool/getter/balance/AMM responses below are synthetic.
// This is offline control-flow/ABI coverage, not a live liquidity or execution claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {decodeAbiParameters,decodeFunctionData,encodeAbiParameters,encodeEventTopics,encodeFunctionResult,keccak256,parseAbi,stringToHex} from 'viem';
import {BASE_NATIVE,NATIVE_ABI,NATIVE_SWAP_PARAMS,NATIVE_FEE_PARAMS,createBaseNativeSweepSession,buildBaseNativeBatch,simulateBaseNativeBatch,recheckBaseNativeBatch} from './base-native-sweep.ts';
const fixtureBytes=await readFile(new URL('./base-native-runtime.fixture.json',import.meta.url));
assert.equal(createHash('sha256').update(fixtureBytes).digest('hex'),'091faf69b0ac17987fe511a6e320241d4f4c8a969212bf720355db3834ce0c5a');
const fixture=JSON.parse(fixtureBytes),user='0x1111111111111111111111111111111111111111',token='0xb20000000000000000000078ee7ce2fe4908108c',pool='0x2222222222222222222222222222222222222222',out=BASE_NATIVE.usdc,factory=Object.keys(fixture.config.factoryRuntimePins)[0],zero='0x'+'0'.repeat(40);
const MC_ABI=parseAbi(['struct Call3 {address target;bool allowFailure;bytes callData;}','struct Result {bool success;bytes returnData;}','function aggregate3(Call3[] calls) payable returns(Result[] returnData)']);
const EVENT=parseAbi(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const same=(a,b)=>a.toLowerCase()===b.toLowerCase(),key=(t,a)=>t.toLowerCase()+':'+a.toLowerCase();
const transfer=(address,from,to,value)=>({address,topics:encodeEventTopics({abi:EVENT,eventName:'Transfer',args:{from,to}}),data:encodeAbiParameters([{type:'uint256'}],[value])});
function environment(){
 const mode={routerBalance:0n,badRuntime:false,wrongPoolLinks:false,badPostBalance:false,corruptFee:false,wrongHeader:false},timestamp=BigInt(Math.floor(Date.now()/1000)),block={number:12345n,hash:'0x'+'99'.repeat(32),timestamp},balances=new Map([[key(token,user),200000000n],[key(out,user),1000000n],[key(out,BASE_NATIVE.feeRecipient),123n]]),recorded=[];
 const balance=(t,a,map=balances)=>same(a,BASE_NATIVE.router)?mode.routerBalance:map.get(key(t,a))??0n;
 const read=r=>{
  if(r.functionName==='FACTORY_REGISTRY')return BASE_NATIVE.registry;
  if(r.functionName==='isMetaRouterApproved')return true;
  if(r.functionName==='targetFactories')return[factory];
  if(r.functionName==='tickSpacings')throw Error('V2 factory has no CL spacings');
  if(r.functionName==='getPool')return r.args.map(x=>String(x).toLowerCase()).sort().join()===[token,out].sort().join()?pool:zero;
  if(r.functionName==='factory')return factory;
  if(r.functionName==='POOL_TYPE')return stringToHex('V2_VOLATILE',{size:32});
  if(r.functionName==='token0')return token;
  if(r.functionName==='token1')return mode.wrongPoolLinks?BASE_NATIVE.weth:out;
  if(r.functionName==='metadata')return[100000000n,1000000n,1000000000000n,10000000000n,token,mode.wrongPoolLinks?BASE_NATIVE.weth:out];
  if(r.functionName==='quoteExactInput')return[1000000n,[],[]];
  if(r.functionName==='balanceOf')return balance(r.address,r.args[0]);
  if(r.functionName==='allowance')return 0n;
  throw Error('Unsupported fixture getter '+r.functionName);
 };
 const client={getChainId:async()=>8453,getBlock:async request=>mode.wrongHeader&&request?.blockNumber?{...block,hash:'0x'+'00'.repeat(32)}:block,getCode:async request=>{recorded.push({kind:'code',...request});if(mode.badRuntime&&same(request.address,BASE_NATIVE.paymentsLibrary))return'0x6000';if(same(request.address,token))return'0x60006001';if(same(request.address,pool))return'0x60006000';return fixture.raw[request.address.toLowerCase()];},readContract:async request=>{recorded.push({kind:'read',...request});return read(request);},multicall:async request=>{recorded.push({kind:'multicall',...request});return request.contracts.map(r=>{try{return{status:'success',result:read(r)};}catch{return{status:'failure'};}});},simulateBlocks:async request=>{
  recorded.push({kind:'simulate',request});assert.equal(request.validation,false);assert.equal(request.blockNumber,block.number);assert.equal(request.blocks.length,1);assert(!('stateOverride'in request)&&!('stateOverrides'in request.blocks[0]));
  const simulated=new Map(balances),calls=[],allowance=new Map();let logs=[];
  for(const c of request.blocks[0].calls){
   if(same(c.to,BASE_NATIVE.multicall)){
    const decoded=decodeFunctionData({abi:MC_ABI,data:c.data});const result=decoded.args[0].map(r=>{const d=decodeFunctionData({abi:NATIVE_ABI,data:r.callData});let v=balance(r.target,d.args[0],simulated);if(mode.badPostBalance&&same(r.target,out)&&same(d.args[0],user))v-=1n;return{success:true,returnData:encodeFunctionResult({abi:NATIVE_ABI,functionName:'balanceOf',result:v})};});calls.push({status:'success',data:encodeFunctionResult({abi:MC_ABI,functionName:'aggregate3',result}),logs:[]});continue;
   }
   const decoded=decodeFunctionData({abi:NATIVE_ABI,data:c.data});
   if(decoded.functionName==='approve'){assert.equal(decoded.args[0].toLowerCase(),BASE_NATIVE.router);allowance.set(c.to.toLowerCase(),decoded.args[1]);calls.push({status:'success',data:encodeFunctionResult({abi:NATIVE_ABI,functionName:'approve',result:true}),logs:[]});continue;}
   assert.equal(decoded.functionName,'execute');assert.equal(c.account,user);assert.equal(c.value,0n);assert.equal(decoded.args[0],'0x080504');const [swap]=decodeAbiParameters(NATIVE_SWAP_PARAMS,decoded.args[1][0]),[feeToken,feeRecipient,portion]=decodeAbiParameters(NATIVE_FEE_PARAMS,decoded.args[1][1]),[sweepToken,recipient,netFloor]=decodeAbiParameters([{type:'address'},{type:'address'},{type:'uint256'}],decoded.args[1][2]);assert.equal(swap.amountIn.value,100000000n);assert.equal(swap.recipient.toLowerCase(),BASE_NATIVE.router);assert(allowance.get(token)>=swap.amountIn.value);const gross=1000000n,fee=gross*portion.value/1000000n,net=gross-fee;assert(gross>=swap.minAmountOut&&net>=netFloor);assert(same(feeToken,out)&&same(sweepToken,out));
   simulated.set(key(token,user),simulated.get(key(token,user))-swap.amountIn.value);simulated.set(key(out,recipient),simulated.get(key(out,recipient))+net);simulated.set(key(out,feeRecipient),simulated.get(key(out,feeRecipient))+fee);
   logs=[transfer(out,pool,BASE_NATIVE.router,gross),transfer(token,user,pool,swap.amountIn.value),transfer(out,BASE_NATIVE.router,mode.corruptFee?user:feeRecipient,fee),transfer(out,BASE_NATIVE.router,recipient,net)];calls.push({status:'success',data:'0x',logs});
  }
  return[{calls}];
 }};
 return{client,mode,recorded,balances};
}
const request={account:user,tokenIn:token,tokenOut:out,amountIn:100000000n,decimals:8,slippageBps:100};
test('real pinned runtime fixtures authenticate successful B20 discovery and complete exact-approval/fee/net simulation',async()=>{
 for(const[address,code]of Object.entries(fixture.raw))assert.equal(keccak256(code),fixture.hashes[address]);const e=environment(),session=createBaseNativeSweepSession(e.client,fixture.config),q=await session.quote(request);assert(q);assert.equal(q.amountIn,100000000n);assert.equal(q.decimals,8);assert.equal(q.grossAmountOut,1000000n);assert.equal(q.protocolFee,500n);assert.equal(q.netAmountOut,999500n);assert.equal(q.route.pools[0].factory,factory);const b=buildBaseNativeBatch([q],{account:user,deadline:BigInt(Math.floor(Date.now()/1000)+250)}),result=await simulateBaseNativeBatch(e.client,b,{account:user,withApprovals:true});assert.equal(result.netOutput,999500n);assert.equal(result.protocolFee,500n);assert.equal(result.syntheticStateOverrides,false);assert.equal(e.balances.get(key(token,user)),200000000n,'Simulation did not mutate real baseline');assert(e.recorded.filter(r=>r.kind==='code').every(r=>r.blockNumber===12345n));
});
test('fresh zero-custody, immutable runtime and actual post-state failures hold rather than submit',async()=>{
 const e=environment(),q=await createBaseNativeSweepSession(e.client,fixture.config).quote(request),b=buildBaseNativeBatch([q],{account:user,deadline:BigInt(Math.floor(Date.now()/1000)+250)});e.mode.routerBalance=1n;await assert.rejects(recheckBaseNativeBatch(e.client,b,user),/Pre-existing router custody/);e.mode.routerBalance=0n;e.mode.badRuntime=true;await assert.rejects(recheckBaseNativeBatch(e.client,b,user),/runtime changed/);e.mode.badRuntime=false;e.mode.badPostBalance=true;await assert.rejects(simulateBaseNativeBatch(e.client,b,{account:user,withApprovals:true}),/actual wallet\/fee balance/);e.mode.badPostBalance=false;e.mode.corruptFee=true;await assert.rejects(simulateBaseNativeBatch(e.client,b,{account:user,withApprovals:true}),/protocol fee mismatch/);
});
test('pool pair corruption and canonical header changes never produce an eligible quote',async()=>{
 const e=environment();e.mode.wrongPoolLinks=true;await assert.rejects(createBaseNativeSweepSession(e.client,fixture.config).quote(request),/No verified native route/);e.mode.wrongPoolLinks=false;e.mode.wrongHeader=true;await assert.rejects(createBaseNativeSweepSession(e.client,fixture.config).quote(request),/snapshot changed/);
});
test('quoting pins a propagated lagged block, retries transient block-not-found, and never poisons session on failure',async()=>{
 const e=environment(),now=BigInt(Math.floor(Date.now()/1000)),tipNum=67674010n,lagNum=67674000n;
 const tipBlock={number:tipNum,hash:'0x'+'aa'.repeat(32),timestamp:now},lagBlock={number:lagNum,hash:'0x'+'bb'.repeat(32),timestamp:now-2n};
 let failCodeCalls=2,blockNotFoundAlways=false,recheckTipRead=false;
 const flakyClient={
  ...e.client,
  getBlock:async req=>{
   if(!req?.blockNumber)return tipBlock;
   if(req.blockNumber===lagNum)return lagBlock;
   if(req.blockNumber===tipNum)return tipBlock;
   throw Object.assign(new Error('Requested resource not found.'),{details:'block not found: 0x'+req.blockNumber.toString(16)});
  },
  getCode:async req=>{
   if(blockNotFoundAlways||failCodeCalls>0){
    if(!blockNotFoundAlways)failCodeCalls--;
    throw Object.assign(new Error('Requested resource not found.'),{details:'block not found: 0x'+req.blockNumber.toString(16)});
   }
   return e.client.getCode(req);
  },
  multicall:async req=>{
   if(req.blockNumber===tipNum)recheckTipRead=true;
   return e.client.multicall(req);
  },
  simulateBlocks:async req=>e.client.simulateBlocks({...req,blockNumber:12345n}),
 };
 // 1. Persistent failure must NOT poison pending/pairCache on the same session.
 const session=createBaseNativeSweepSession(flakyClient,fixture.config,{retryDelaysMs:[0,0]});
 blockNotFoundAlways=true;
 await assert.rejects(session.quote(request),/Requested resource not found/);
 // 2. Once transient lag clears (still failing twice before succeeding), same session recovers cleanly at lagNum!
 blockNotFoundAlways=false;
 const q=await session.quote(request);
 assert(q);
 assert.equal(q.proof.blockNumber,lagNum);
 assert.equal(q.proof.blockHash,lagBlock.hash);
 assert(e.recorded.filter(r=>r.kind==='code').every(r=>r.blockNumber===lagNum));
 // 3. Recheck must stay at tipNum (never step back behind a just-mined approval) and retry transient lag.
 failCodeCalls=2;
 const b=buildBaseNativeBatch([q],{account:user,deadline:now+250n});
 const checked=await recheckBaseNativeBatch(flakyClient,b,user,{retryDelaysMs:[0,0]});
 assert.equal(checked.block.number,tipNum);
 assert.equal(recheckTipRead,true);
});
test('viem BlockNotFoundError, lagged header reorg, allowFailure multicall retries, post-approval minBlockNumber, and pairCache eviction',async()=>{
 const e=environment(),now=BigInt(Math.floor(Date.now()/1000)),tipNum=67674010n,lagNum=67674000n,approvalBlockNum=67674015n;
 const tipBlock={number:tipNum,hash:'0x'+'aa'.repeat(32),timestamp:now};
 const lagBlock={number:lagNum,hash:'0x'+'bb'.repeat(32),timestamp:now-2n};
 const approvalBlock={number:approvalBlockNum,hash:'0x'+'cc'.repeat(32),timestamp:now};
 const makeBlockNotFound=n=>Object.assign(new Error(`Block at number "${n}" could not be found.`),{name:'BlockNotFoundError',shortMessage:`Block at number "${n}" could not be found.`});

 // A. Invalid snapshotLagBlocks rejects up front.
 assert.throws(()=>createBaseNativeSweepSession(e.client,fixture.config,{snapshotLagBlocks:-1n}),/Invalid snapshot lag/);
 assert.throws(()=>createBaseNativeSweepSession(e.client,fixture.config,{snapshotLagBlocks:10}),/Invalid snapshot lag/);

 // B. Lagged block reorg between load() and end-of-quote getBlock() must reject with /snapshot changed/.
 let lagBlockReads=0;
 const reorgClient={
  ...e.client,
  getBlock:async req=>{
   if(!req?.blockNumber)return tipBlock;
   if(req.blockNumber===lagNum){lagBlockReads++;return lagBlockReads===1?lagBlock:{...lagBlock,hash:'0x'+'dd'.repeat(32)};}
   return tipBlock;
  },
 };
 await assert.rejects(createBaseNativeSweepSession(reorgClient,fixture.config,{retryDelaysMs:[0,0]}).quote(request),/snapshot changed/);

 // C. Real viem BlockNotFoundError on getBlock() + allowFailure:true multicall failure entries retry cleanly,
 //    and transient RPC error inside pair() evicts pairCache so the next quote on the same session recovers!
 let failLagHeader=1,lagHeaderCalls=0,failMulticallEntry=1,multicallCalls=0,failPairRead=true,failApprovalHeader=2;
 const hardenedClient={
  ...e.client,
  getBlock:async req=>{
   if(!req?.blockNumber)return tipBlock;
   if(req.blockNumber===lagNum){lagHeaderCalls++;if(failLagHeader>0){failLagHeader--;throw makeBlockNotFound(lagNum);}return lagBlock;}
   if(req.blockNumber===approvalBlockNum){if(failApprovalHeader>0){failApprovalHeader--;throw makeBlockNotFound(approvalBlockNum);}return approvalBlock;}
   return tipBlock;
  },
  readContract:async req=>{
   if(failPairRead&&req.functionName==='getPool')throw Object.assign(new Error('HTTP request failed. Status: 429'),{name:'HttpRequestError'});
   return e.client.readContract(req);
  },
  multicall:async req=>{
   multicallCalls++;
   if(failMulticallEntry>0){
    failMulticallEntry--;
    return req.contracts.map(()=>({status:'failure',error:Object.assign(new Error('ContractFunctionExecutionError'),{cause:{details:'block not found: 0x4089f63'}})}));
   }
   return e.client.multicall(req);
  },
 };
 const session=createBaseNativeSweepSession(hardenedClient,fixture.config,{retryDelaysMs:[0,0]});
 // First quote hits 429 in pair() -> must throw (NOT cache [] in pairCache).
 await assert.rejects(session.quote(request),/429/);
 // Recover RPC: same session re-discovers pools, retries allowFailure multicall lag, and succeeds at lagNum!
 failPairRead=false;
 const q=await session.quote(request);
 assert(q);
 assert.equal(q.proof.blockNumber,lagNum);
 assert.equal(failLagHeader,0);
 assert.equal(lagHeaderCalls,3);
 assert.equal(failMulticallEntry,0);
 assert.equal(multicallCalls,3);

 // D. Post-approval recheckBaseNativeBatch with minBlockNumber > lagging tip resolves approvalBlock via retry on BlockNotFoundError,
 //    and rejects stale recheck headers (>120s old).
 const b=buildBaseNativeBatch([q],{account:user,deadline:now+250n});
 const checked=await recheckBaseNativeBatch(hardenedClient,b,user,{retryDelaysMs:[0,0],minBlockNumber:approvalBlockNum});
 assert.equal(checked.block.number,approvalBlockNum);
 assert.equal(checked.block.hash,approvalBlock.hash);

 const staleClient={...e.client,getBlock:async()=>({...tipBlock,timestamp:now-300n})};
 await assert.rejects(recheckBaseNativeBatch(staleClient,b,user,{retryDelaysMs:[0,0]}),/header is stale/);
});
