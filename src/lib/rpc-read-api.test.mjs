import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_RPC_METHODS,
  RPC_ALCHEMY_CHAINS,
  RPC_MAX_RESPONSE_BYTES,
  parseRpcRequest,
  handleRpcRequest,
} from './rpc-read-api.ts';

const addr = n => '0x' + BigInt(n).toString(16).padStart(40, '0');
const hash = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const key = 'sentinel-alchemy-secret-key-999';
const jsonRes = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

test('all nine chains route to exact fixed Alchemy mainnet hosts without leaking keys', async () => {
  for (const [chainId, slug] of Object.entries(RPC_ALCHEMY_CHAINS)) {
    const parsed = parseRpcRequest(chainId, {
      jsonrpc: '2.0',
      id: 42,
      method: 'eth_blockNumber',
      params: [],
    });
    assert.equal(parsed.ok, true, chainId);
    assert.equal(parsed.value.units, 1);
    let seenUrl, seenInit;
    const reply = await handleRpcRequest(
      parsed.value,
      { ALCHEMY_API_KEY: key },
      {
        fetchImpl: async (url, init) => {
          seenUrl = new URL(url);
          seenInit = init;
          return jsonRes({ jsonrpc: '2.0', id: 1, result: '0x1234', vendorExtra: key });
        },
      }
    );
    assert.equal(reply.status, 200);
    assert.equal(seenUrl.origin, `https://${slug}.g.alchemy.com`);
    assert.equal(seenUrl.pathname, `/v2/${key}`);
    assert.equal(seenInit.redirect, 'manual');
    assert.equal(seenInit.method, 'POST');
    assert.deepEqual(JSON.parse(seenInit.body), {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_blockNumber',
      params: [],
    });
    assert.deepEqual(reply.data, { jsonrpc: '2.0', id: 42, result: '0x1234' });
    assert(!JSON.stringify(reply).includes(key));
  }
});

test('every allowlisted read-only RPC method validates cleanly with standard viem params and weights', () => {
  const validCases = [
    ['1', 'eth_chainId', undefined, 1],
    ['1', 'eth_blockNumber', [], 1],
    ['1', 'eth_gasPrice', [], 1],
    ['1', 'eth_maxPriorityFeePerGas', [], 1],
    ['1', 'net_version', [], 1],
    ['1', 'eth_getBlockByNumber', ['latest', false], 1],
    ['1', 'eth_getBlockByNumber', ['0x10', true], 2],
    ['1', 'eth_getBlockByHash', [hash(1), false], 1],
    ['1', 'eth_getBlockByHash', [hash(2), true], 2],
    ['1', 'eth_call', [{ to: addr(1), data: '0x70a08231' }, 'latest'], 1],
    ['1', 'eth_call', [{ from: addr(2), to: addr(1), data: '0x', gas: '0x5208', value: '0x0' }, { blockHash: hash(3), requireCanonical: true }], 1],
    ['1', 'eth_estimateGas', [{ from: addr(2), to: addr(1), data: '0xabcd' }, '0x100'], 2],
    ['1', 'eth_getCode', [addr(1), '0x4089f63'], 1],
    ['1', 'eth_getBalance', [addr(1), 'latest'], 1],
    ['1', 'eth_getTransactionCount', [addr(1), 'pending'], 1],
    ['1', 'eth_getStorageAt', [addr(1), '0x0', 'latest'], 1],
    ['1', 'eth_getTransactionByHash', [hash(4)], 1],
    ['1', 'eth_getTransactionReceipt', [hash(5)], 1],
    ['1', 'eth_feeHistory', ['0x4', 'latest', [25, 50, 75]], 1],
    ['1', 'eth_feeHistory', ['0x4', 'latest', null], 1],
    ['1', 'eth_feeHistory', [4, 'finalized'], 1],
    [
      '8453',
      'eth_simulateV1',
      [
        {
          blockStateCalls: [
            {
              blockOverrides: undefined,
              stateOverrides: undefined,
              calls: [
                { from: addr(1), to: addr(2), data: '0x095ea7b3', gas: '0x30d40' },
                { from: addr(1), to: addr(3), data: '0x3593564c', value: '0x0', gas: '0xf42400' },
              ],
            },
          ],
          validation: false,
        },
        '0x4089f63',
      ],
      4,
    ],
  ];
  const covered = new Set();
  for (const [chainId, method, params, expectedUnits] of validCases) {
    covered.add(method);
    const body = params === undefined
      ? { jsonrpc: '2.0', id: 'req-1', method }
      : { jsonrpc: '2.0', id: null, method, params };
    const parsed = parseRpcRequest(chainId, body);
    assert.equal(parsed.ok, true, `${chainId}:${method}`);
    assert.equal(parsed.value.units, expectedUnits, `${chainId}:${method}:units`);
    if (method === 'eth_feeHistory' && Array.isArray(params) && params[2] === null) {
      assert.deepEqual(parsed.value.params, ['0x4', 'latest']);
    }
  }
  assert.deepEqual([...covered].sort(), [...ALLOWED_RPC_METHODS].sort());
});

test('write, log-scan, debug, trace, vendor alchemy_* and non-Base eth_simulateV1 methods fail with 403', () => {
  const blocked = [
    ['1', 'eth_sendRawTransaction'],
    ['1', 'eth_sendTransaction'],
    ['1', 'eth_sign'],
    ['1', 'personal_sign'],
    ['1', 'eth_getLogs'],
    ['1', 'eth_newFilter'],
    ['1', 'eth_subscribe'],
    ['1', 'alchemy_getTokenBalances'],
    ['1', 'alchemy_getAssetTransfers'],
    ['1', 'debug_traceTransaction'],
    ['1', 'trace_transaction'],
    ['1', 'txpool_content'],
    ['1', 'admin_nodeInfo'],
    ['1', 'eth_simulateV1'],
    ['137', 'eth_simulateV1'],
    ['56', 'eth_simulateV1'],
  ];
  for (const [chainId, method] of blocked) {
    const parsed = parseRpcRequest(chainId, { jsonrpc: '2.0', id: 1, method, params: [] });
    assert.equal(parsed.ok, false, `${chainId}:${method}`);
    assert.equal(parsed.status, 403, `${chainId}:${method}`);
    assert.equal(parsed.code, 'RPC_METHOD_NOT_ALLOWED');
  }
});

test('unsupported chains, batch arrays, deployless calls, excessive gas, overrides and malformed params fail before upstream', () => {
  for (const badChain of ['', '999', '01', '8453/', '__proto__', 'toString', 'constructor']) {
    const parsed = parseRpcRequest(badChain, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 404);
  }
  const badBodies = [
    null,
    'string',
    [{ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }],
    { jsonrpc: '1.0', id: 1, method: 'eth_blockNumber', params: [] },
    { jsonrpc: '2.0', method: 'eth_blockNumber', params: [] },
    { jsonrpc: '2.0', id: {}, method: 'eth_blockNumber', params: [] },
    { jsonrpc: '2.0', id: 'x'.repeat(65), method: 'eth_blockNumber', params: [] },
    { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [], extra: true },
    { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: ['latest'] },
    // Deployless (to-less) eth_call and excessive gas are blocked.
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ data: '0x60006000' }, 'latest'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: addr(1), gas: '0x1c9c381' }, 'latest'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: addr(1), data: '0x' }, 'latest', { [addr(1)]: { balance: '0x1' } }] },
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: addr(1), code: '0x6000' }, 'latest'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: 'not-an-address' }] },
    { jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [addr(1), 'invalid-tag'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_feeHistory', params: [1025, 'latest'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_feeHistory', params: [0, 'latest'] },
    { jsonrpc: '2.0', id: 1, method: 'eth_feeHistory', params: [4, 'latest', [101]] },
    { jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: ['0x1234'] },
  ];
  for (const body of badBodies) {
    const parsed = parseRpcRequest('1', body);
    assert.equal(parsed.ok, false, JSON.stringify(body));
    assert.equal(parsed.status, 400, JSON.stringify(body));
  }
  const badSimulate = [
    { blockStateCalls: [{ calls: [{ to: addr(1) }], stateOverrides: {} }], validation: false },
    { blockStateCalls: [{ calls: [{ to: addr(1) }], stateOverrides: null }], validation: false },
    { blockStateCalls: [{ calls: [{ to: addr(1) }], blockOverrides: {} }], validation: false },
    { blockStateCalls: [{ calls: [{ data: '0x6000' }] }], validation: false },
    { blockStateCalls: [{ calls: [{ to: addr(1), gas: '0x1312d01' }] }], validation: false },
    { blockStateCalls: [{ calls: [{ to: addr(1) }] }], traceTransfers: true },
    { blockStateCalls: [{ calls: [{ to: addr(1) }] }], returnFullTransactions: true },
    { blockStateCalls: [{ calls: [{ to: addr(1) }] }, { calls: [{ to: addr(1) }] }] },
    { blockStateCalls: [{ calls: [] }] },
    { blockStateCalls: [{ calls: Array.from({ length: 25 }, () => ({ to: addr(1) })) }] },
  ];
  for (const payload of badSimulate) {
    const parsed = parseRpcRequest('8453', {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_simulateV1',
      params: [payload, 'latest'],
    });
    assert.equal(parsed.ok, false, JSON.stringify(payload));
    assert.equal(parsed.status, 400);
  }
});

test('upstream reverts preserve code 3 even with rate-limit strings while redacting URLs/keys; 429/5xx/limits/timeouts fail cleanly', async () => {
  const parsed = parseRpcRequest('1', {
    jsonrpc: '2.0',
    id: 7,
    method: 'eth_call',
    params: [{ to: addr(1), data: '0x70a08231' }, 'latest'],
  });
  assert.equal(parsed.ok, true);

  // Revert error (code 3) with "Rate limit exceeded" in message MUST stay HTTP 200 with code 3 + hex data.
  const revertRateLimitText = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    {
      fetchImpl: async () =>
        jsonRes({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: 3,
            message: `execution reverted: Rate limit exceeded at https://eth-mainnet.g.alchemy.com/v2/${key}`,
            data: '0x08c379a000000000',
          },
        }),
    }
  );
  assert.equal(revertRateLimitText.status, 200);
  assert.equal(revertRateLimitText.data.id, 7);
  assert.equal(revertRateLimitText.data.error.code, 3);
  assert.equal(revertRateLimitText.data.error.data, '0x08c379a000000000');
  assert(!JSON.stringify(revertRateLimitText).includes(key));
  assert(!JSON.stringify(revertRateLimitText).includes('https://'));

  // Non-hex error.data is dropped so arbitrary provider strings cannot escape.
  const nonHexDataReply = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    {
      fetchImpl: async () =>
        jsonRes({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: 'block not found', data: `secret:${key}` },
        }),
    }
  );
  assert.equal(nonHexDataReply.status, 200);
  assert.equal(nonHexDataReply.data.error.data, undefined);
  assert(!JSON.stringify(nonHexDataReply).includes(key));

  // Plain-text HTTP 429 and JSON-RPC embedded rate limit both become HTTP 429 + Retry-After: 60.
  const text429 = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    { fetchImpl: async () => new Response('Too Many Requests', { status: 429 }) }
  );
  assert.equal(text429.status, 429);
  assert.equal(text429.headers['retry-after'], '60');

  const embedded429 = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    {
      fetchImpl: async () =>
        jsonRes({
          jsonrpc: '2.0',
          id: 1,
          error: { code: 429, message: 'Your app has exceeded its compute units per second capacity.' },
        }),
    }
  );
  assert.equal(embedded429.status, 429);
  assert.equal(embedded429.headers['retry-after'], '60');

  // Oversized declared response Content-Length cancels stream immediately without reading.
  let cancelled = false;
  let pulled = 0;
  const oversizedRes = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    {
      fetchImpl: async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                pulled++;
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 }
          ),
          { status: 200, headers: { 'content-length': String(RPC_MAX_RESPONSE_BYTES + 1) } }
        ),
    }
  );
  assert.equal(oversizedRes.status, 503);
  assert.equal(cancelled, true);
  assert.equal(pulled, 0);

  // Missing or whitespace/invalid key returns 503 without calling fetch.
  let calls = 0;
  for (const env of [{}, { ALCHEMY_API_KEY: '   ' }, { ALCHEMY_API_KEY: 'bad\nkey' }]) {
    const r = await handleRpcRequest(parsed.value, env, {
      fetchImpl: async () => {
        calls++;
        return jsonRes({});
      },
    });
    assert.equal(r.status, 503);
  }
  assert.equal(calls, 0);

  // Non-finite budgetMs falls back to default budget instead of timing out immediately.
  const nanBudget = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    {
      budgetMs: Number.NaN,
      fetchImpl: async () => jsonRes({ jsonrpc: '2.0', id: 1, result: '0x1' }),
    }
  );
  assert.equal(nanBudget.status, 200);

  for (const fetchImpl of [
    async () => new Response(`https://secret/${key}`, { status: 500 }),
    async () => new Response('', { status: 302, headers: { location: 'https://evil.invalid' } }),
    async () => { throw new Error(`https://eth-mainnet.g.alchemy.com/v2/${key}`); },
    async () => new Response('not-json', { status: 200 }),
    async () => jsonRes({ jsonrpc: '2.0', id: 1 }),
  ]) {
    const r = await handleRpcRequest(parsed.value, { ALCHEMY_API_KEY: key }, { fetchImpl });
    assert.equal(r.status, 503);
    assert(!JSON.stringify(r).includes(key));
    assert(!JSON.stringify(r).includes('https://'));
  }

  const start = performance.now();
  const timedOut = await handleRpcRequest(
    parsed.value,
    { ALCHEMY_API_KEY: key },
    { budgetMs: 25, fetchImpl: () => new Promise(() => {}) }
  );
  assert.equal(timedOut.status, 503);
  assert.equal(timedOut.data.code, 'RPC_TIMEOUT');
  assert(performance.now() - start < 300);
});
