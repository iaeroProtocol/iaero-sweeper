import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldThrowRpcError,
  withProxyCooldownTransport,
} from './rpc-fallback-transport.mjs';

test('shouldThrowRpcError short-circuits deterministic EVM reverts and user rejections but allows transport failovers', () => {
  assert.equal(shouldThrowRpcError(Object.assign(new Error('Reverted'), { code: 3 })), true);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('Execution Reverted: foo'), { code: -32000 })), true);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('gas required exceeds allowance'), {})), true);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('rejected'), { code: 4001 })), true);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('rejected'), { code: 5000 })), true);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('tx rejected'), { code: -32003 })), true);

  assert.equal(shouldThrowRpcError(Object.assign(new Error('HTTP 429'), { status: 429, name: 'HttpRequestError' })), false);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('HTTP 503'), { status: 503, name: 'HttpRequestError' })), false);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('block not found'), { code: -32000 })), false);
  assert.equal(shouldThrowRpcError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), false);
});

test('withProxyCooldownTransport skips failing proxy during cooldown and resumes afterwards without cooling down on reverts', async () => {
  let clock = 1_000_000;
  let calls = 0;
  let mode = 'ok';
  const baseTransport = () => ({
    config: { key: 'proxy', name: 'proxy', type: 'http' },
    async request() {
      calls++;
      if (mode === '429') {
        throw Object.assign(new Error('HTTP 429'), {
          name: 'HttpRequestError',
          status: 429,
          headers: new Headers({ 'retry-after': '45' }),
        });
      }
      if (mode === 'revert') {
        throw Object.assign(new Error('execution reverted'), { code: 3 });
      }
      if (mode === 'timeout') {
        throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      }
      return '0x1';
    },
  });

  const wrapped = withProxyCooldownTransport(baseTransport, { cooldownMs: 30_000, now: () => clock })({});

  // Reverting eth_call does NOT trigger cooldown.
  mode = 'revert';
  await assert.rejects(() => wrapped.request({ method: 'eth_call' }), /execution reverted/);
  mode = 'ok';
  assert.equal(await wrapped.request({ method: 'eth_blockNumber' }), '0x1');
  assert.equal(calls, 2);

  // HTTP 429 with Retry-After: 45 cools down for 45s without issuing further requests.
  mode = '429';
  await assert.rejects(() => wrapped.request({ method: 'eth_blockNumber' }), /HTTP 429/);
  assert.equal(calls, 3);
  mode = 'ok';
  clock += 44_999;
  await assert.rejects(() => wrapped.request({ method: 'eth_blockNumber' }), /cooling down/);
  assert.equal(calls, 3);
  clock += 1;
  assert.equal(await wrapped.request({ method: 'eth_blockNumber' }), '0x1');
  assert.equal(calls, 4);

  // Timeout cools down for default 30s.
  mode = 'timeout';
  await assert.rejects(() => wrapped.request({ method: 'eth_call' }), /timeout/);
  assert.equal(calls, 5);
  mode = 'ok';
  clock += 29_999;
  await assert.rejects(() => wrapped.request({ method: 'eth_call' }), /cooling down/);
  assert.equal(calls, 5);
  clock += 1;
  assert.equal(await wrapped.request({ method: 'eth_call' }), '0x1');
  assert.equal(calls, 6);
});
