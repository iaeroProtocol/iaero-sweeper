import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import {createRpcApiGateway} from './rpc-api-gateway.mjs';
import {canonicalRpcClient} from './rpc-budget.mjs';
import {withDiscoveryGuard} from './pages-dispatch.mjs';
import {parseRpcRequest} from '../src/lib/rpc-read-api.ts';

const rpcSchema = await readFile(new URL('./rpc-budget-schema.sql', import.meta.url), 'utf8');
const providerSchema = await readFile(new URL('./provider-budget-schema.sql', import.meta.url), 'utf8');
const discoverySchema = await readFile(new URL('./discovery-schema.sql', import.meta.url), 'utf8');
const chains = ['1', '8453', '42161', '10', '137', '56', '43114', '534352', '59144'];
const addr = n => '0x' + BigInt(n).toString(16).padStart(40, '0');

globalThis.fetch = async () => {
  throw new Error('No network in RPC gateway tests');
};

function setup({withSchema = true} = {}) {
  const db = new DatabaseSync(':memory:');
  if (withSchema) {
    db.exec(rpcSchema);
    db.exec(providerSchema);
    db.exec(discoverySchema);
  }
  const state = {keyReads: [], calls: [], statements: 0};
  const binding = {
    prepare(sql) {
      state.statements++;
      const stmt = db.prepare(sql);
      let values = [];
      return {
        bind(...input) {
          values = input;
          return this;
        },
        async first() {
          return stmt.get(...values) ?? null;
        },
        async run() {
          stmt.run(...values);
          return {success: true};
        },
      };
    },
  };
  const env = {DISCOVERY_DB: binding};
  for (const name of ['ALCHEMY_API_KEY', 'ALCHEMY_KEY', 'NEXT_PUBLIC_ALCHEMY_KEY']) {
    Object.defineProperty(env, name, {
      get() {
        state.keyReads.push(name);
        return 'mock-' + name;
      },
    });
  }
  for (const forbidden of ['ZERO_EX_API_KEY', 'COINGECKO_API_KEY', 'HELIUS_API_KEY']) {
    Object.defineProperty(env, forbidden, {
      get() {
        throw new Error('Unrelated key must never be read: ' + forbidden);
      },
    });
  }
  const helpers = {
    parseRpcRequest,
    async handleRpcRequest(parsed, projected) {
      assert.equal(projected.ALCHEMY_API_KEY, 'mock-ALCHEMY_API_KEY');
      state.calls.push({chainId: parsed.chainId, method: parsed.method, id: parsed.id, units: parsed.units});
      return {
        status: 200,
        data: {jsonrpc: '2.0', id: parsed.id, result: '0x1234'},
        headers: {'x-secret-provider': 'never-escape', 'access-control-allow-origin': '*'},
      };
    },
  };
  return {db, state, env, helpers, gateway: createRpcApiGateway(helpers), close: () => db.close()};
}

function rpcRequest(
  chainId = '1',
  {
    body = {jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: []},
    ip = '192.0.2.10',
    method = 'POST',
    path,
    query = '',
    cf = true,
    headers = {},
    stream,
    signal,
  } = {}
) {
  const target = path ?? `/api/rpc/${chainId}`;
  const req = new Request('https://sweeper.invalid' + target + (query ? '?' + query : ''), {
    method,
    headers: {
      ...(ip === null ? {} : {'CF-Connecting-IP': ip}),
      ...(method === 'POST' ? {'Content-Type': 'application/json'} : {}),
      ...headers,
    },
    ...(stream
      ? {body: stream, duplex: 'half'}
      : method === 'POST' && body !== undefined
        ? {body: typeof body === 'string' ? body : JSON.stringify(body)}
        : {}),
    signal,
  });
  if (cf) Object.defineProperty(req, 'cf', {value: {colo: 'LHR'}});
  return req;
}

function seedRpcBudget(s, totalUnits, {hash = 'a'.repeat(64), age = 120} = {}) {
  const stmt = s.db.prepare(
    'INSERT INTO rpc_usage(client_hash,chain_id,units,admitted_at) VALUES(?,1,?,unixepoch()-?)'
  );
  let remaining = totalUnits;
  while (remaining > 0) {
    const chunk = Math.min(8, remaining);
    stmt.run(hash, chunk, age);
    remaining -= chunk;
  }
}

test('all nine chains admit through isolated rpc_usage ledger with method weights and never touch provider_usage', async () => {
  const s = setup();
  try {
    for (const chainId of chains) {
      const r = await s.gateway(rpcRequest(chainId), s.env);
      assert.equal(r.status, 200, chainId);
      assert.equal(r.headers.get('x-provider-budget'), 'd1-rpc-v1');
      assert.equal(r.headers.get('x-provider-budget-state'), 'admitted');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('x-secret-provider'), null);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
      assert.deepEqual(await r.json(), {jsonrpc: '2.0', id: 1, result: '0x1234'});
    }
    // Weighted calls: eth_estimateGas = 2 units, Base eth_simulateV1 = 4 units.
    assert.equal(
      (await s.gateway(
        rpcRequest('1', {body: {jsonrpc: '2.0', id: 2, method: 'eth_estimateGas', params: [{to: addr(1), data: '0x'}]}}),
        s.env
      )).status,
      200
    );
    assert.equal(
      (await s.gateway(
        rpcRequest('8453', {
          body: {
            jsonrpc: '2.0',
            id: 3,
            method: 'eth_simulateV1',
            params: [{blockStateCalls: [{calls: [{to: addr(1), data: '0x'}]}], validation: false}, 'latest'],
          },
        }),
        s.env
      )).status,
      200
    );
    assert.equal(s.db.prepare('SELECT count(*) n FROM provider_usage').get().n, 0);
    assert.equal(s.db.prepare('SELECT sum(units) n FROM rpc_usage').get().n, 9 + 2 + 4);
  } finally {
    s.close();
  }
});

test('IPv6 /64 prefix canonicalization and per-client caps prevent single-client starvation of global RPC or provider_usage', async () => {
  assert.equal(canonicalRpcClient('2001:db8:abcd:1::1'), '2001:0db8:abcd:0001::/64');
  assert.equal(canonicalRpcClient('2001:DB8:ABCD:0001:ffff:1234:5678:9abc'), '2001:0db8:abcd:0001::/64');
  assert.equal(canonicalRpcClient('::ffff:192.0.2.5'), '192.0.2.5');
  assert.equal(canonicalRpcClient('192.0.2.5'), '192.0.2.5');

  const s = setup();
  try {
    // One request from IPv6 /64 lets us read its stored hash cleanly.
    assert.equal((await s.gateway(rpcRequest('1', {ip: '2001:db8:abcd:1::1'}), s.env)).status, 200);
    const hash = s.db.prepare('SELECT client_hash FROM rpc_usage LIMIT 1').get().client_hash;
    // Fill that /64 client up to its 180/minute ceiling (1 already inserted + 179 seeded = 180).
    seedRpcBudget(s, 179, {hash, age: 10});
    const keyReadsBefore = s.state.keyReads.length;
    // Rotating to a different /128 inside the same /64 is denied 429 before key access!
    const denied = await s.gateway(rpcRequest('1', {ip: '2001:db8:abcd:1::9999'}), s.env);
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get('retry-after'), '60');
    assert.equal(s.state.keyReads.length, keyReadsBefore);
    // An unrelated client IP still succeeds cleanly (global budget untouched by 1 client cap!).
    assert.equal((await s.gateway(rpcRequest('1', {ip: '198.51.100.7'}), s.env)).status, 200);
  } finally {
    s.close();
  }
});

test('disallowed methods, batches, bad routes/content-type/oversized streams and deeply nested JSON fail before D1 or key reads', async () => {
  const s = setup();
  try {
    assert.equal(await s.gateway(rpcRequest('1', {path: '/api/0x/quote', method: 'GET'}), s.env), null);
    assert.equal(await s.gateway(rpcRequest('1', {path: '/'}), s.env), null);

    const cases = [
      [{path: '/api/rpc'}, 404],
      [{path: '/api/rpc/'}, 404],
      [{path: '/api/rpc/999'}, 404],
      [{path: '/api/rpc/1/extra'}, 404],
      [{method: 'GET'}, 405],
      [{query: 'chainId=1'}, 400],
      [{headers: {'Content-Type': 'text/plain'}}, 415],
      [{headers: {'Content-Length': '524289'}}, 413],
      [{body: ' '.repeat(524_289)}, 413],
      [
        {
          stream: new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(' '.repeat(524_350)));
              c.close();
            },
          }),
          headers: {'Content-Length': '1'},
        },
        413,
      ],
      [{body: '{'}, 400],
      [{body: '['.repeat(4000) + ']'.repeat(4000)}, 400],
      [{body: [{jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: []}]}, 400],
      [{body: {jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: ['0x01']}}, 403],
      [{body: {jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: []}}, 403],
      [{body: {jsonrpc: '2.0', id: 1, method: 'alchemy_getTokenBalances', params: []}}, 403],
      [{body: {jsonrpc: '2.0', id: 1, method: 'eth_simulateV1', params: []}}, 403],
    ];
    for (const [opts, expectedStatus] of cases) {
      const r = await s.gateway(rpcRequest('1', opts), s.env);
      assert.equal(r.status, expectedStatus, JSON.stringify(opts));
      assert.equal(r.headers.get('x-provider-budget-state'), 'invalid');
    }
    assert.equal(s.state.statements, 0);
    assert.deepEqual(s.state.keyReads, []);
    assert.deepEqual(s.state.calls, []);
  } finally {
    s.close();
  }
});

test('missing D1/schema/cf/IP fails closed 503 and exhausted global RPC budget returns 429 before key reads', async () => {
  const noSchema = setup({withSchema: false});
  try {
    assert.equal((await noSchema.gateway(rpcRequest('1'), noSchema.env)).status, 503);
    assert.deepEqual(noSchema.state.keyReads, []);
    assert.deepEqual(noSchema.state.calls, []);
  } finally {
    noSchema.close();
  }

  const s = setup();
  try {
    assert.equal((await s.gateway(rpcRequest('1', {cf: false}), s.env)).status, 503);
    assert.equal((await s.gateway(rpcRequest('1', {ip: null}), s.env)).status, 503);
    assert.equal((await s.gateway(rpcRequest('1'), {})).status, 503);
    assert.deepEqual(s.state.keyReads, []);

    seedRpcBudget(s, 11_999);
    assert.equal((await s.gateway(rpcRequest('1'), s.env)).status, 200);
    const keyReadsBefore = s.state.keyReads.length;
    const denied = await s.gateway(rpcRequest('8453', {ip: '198.51.100.8'}), s.env);
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get('retry-after'), '60');
    assert.equal(denied.headers.get('x-provider-budget-state'), 'denied');
    assert.equal(s.state.keyReads.length, keyReadsBefore);
    assert.equal(s.state.calls.length, 1);
  } finally {
    s.close();
  }
});

test('body read has a hard deadline even if the client stream stalls', async () => {
  const s = setup();
  try {
    const start = performance.now();
    const r = await s.gateway(
      rpcRequest('1', {
        stream: new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
        }),
      }),
      s.env
    );
    assert.equal(r.status, 400);
    assert(performance.now() - start < 1600);
    assert.equal(s.state.statements, 0);
    assert.deepEqual(s.state.calls, []);
  } finally {
    s.close();
  }
});

test('withDiscoveryGuard intercepts /api/rpc/* before nextWorker and passes unrelated routes through', async () => {
  const s = setup();
  let nextCalls = 0;
  try {
    const worker = withDiscoveryGuard(
      {
        async fetch() {
          nextCalls++;
          return new Response('next-ok');
        },
      },
      {
        discoverTokens: async () => ({status: 200, data: {}}),
        parseQuoteRequest: () => ({}),
        handleQuoteRequest: async () => ({status: 200, data: {}}),
        parsePriceRequest: () => ({}),
        handlePriceRequest: async () => ({status: 200, data: {}}),
        parseSolanaRequest: () => null,
        handleSolanaRequest: async () => ({status: 200, data: {}}),
        ...s.helpers,
      }
    );
    const rpcRes = await worker.fetch(rpcRequest('137'), s.env);
    assert.equal(rpcRes.status, 200);
    assert.equal(nextCalls, 0);
    assert.equal(s.state.calls.length, 1);
    assert.equal(s.state.calls[0].chainId, '137');

    const pass = await worker.fetch(new Request('https://sweeper.invalid/sweeper'), s.env);
    assert.equal(pass.status, 200);
    assert.equal(await pass.text(), 'next-ok');
    assert.equal(nextCalls, 1);
  } finally {
    s.close();
  }
});
