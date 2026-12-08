import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isBlockNotFoundError,
  withBlockNotFoundRetry,
  withBlockNotFoundTransport,
} from './base-rpc-retry.mjs';

test('isBlockNotFoundError matches viem block-not-found shapes and rejects non-transient errors', () => {
  const exactViem = Object.assign(
    new Error('Requested resource not found.\nURL: https://mainnet.base.org\nDetails: block not found: 0x4089f63\nVersion: viem@2.44.4'),
    { details: 'block not found: 0x4089f63', shortMessage: 'Requested resource not found.' }
  );
  assert.equal(isBlockNotFoundError(exactViem), true);
  assert.equal(isBlockNotFoundError({ message: 'outer', cause: { details: 'header not found' } }), true);
  assert.equal(isBlockNotFoundError({ message: 'RPC failed', cause: { cause: { reason: 'unknown block 0x123' } } }), true);

  // Cyclic cause chains must terminate cleanly.
  const cyclic = { message: 'not a block error' };
  cyclic.cause = cyclic;
  assert.equal(isBlockNotFoundError(cyclic), false);

  // Non-transient/security errors must NEVER be retried.
  for (const err of [
    new Error('Native route runtime changed or unavailable: 0x0fef'),
    new Error('Native quote snapshot changed'),
    new Error('execution reverted'),
    new Error('HTTP request failed. Status: 429'),
    new Error('insufficient funds for gas'),
    null,
    undefined,
  ]) {
    assert.equal(isBlockNotFoundError(err), false);
  }
});

test('withBlockNotFoundRetry retries transient block lag, fails fast on other errors, and prevents nested retry amplification', async () => {
  let calls = 0;
  const result = await withBlockNotFoundRetry(async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('Requested resource not found.'), { details: 'block not found: 0x4089f63' });
    return '0x6000';
  }, [0, 0, 0]);
  assert.equal(result, '0x6000');
  assert.equal(calls, 3);

  // Non-matching errors must not be retried.
  let nonRetryCalls = 0;
  await assert.rejects(
    withBlockNotFoundRetry(async () => {
      nonRetryCalls++;
      throw new Error('execution reverted');
    }, [0, 0, 0]),
    /execution reverted/
  );
  assert.equal(nonRetryCalls, 1);

  // Exhausted inner errors wrapped in a viem outer error must NOT trigger nested outer retries.
  let innerCalls = 0;
  let outerCalls = 0;
  await assert.rejects(
    withBlockNotFoundRetry(async () => {
      outerCalls++;
      try {
        await withBlockNotFoundRetry(async () => {
          innerCalls++;
          throw Object.assign(new Error('Requested resource not found.'), { details: 'block not found: 0x4089f63' });
        }, [0, 0]);
      } catch (inner) {
        throw Object.assign(new Error('ContractFunctionExecutionError'), { cause: inner });
      }
    }, [0, 0]),
    /ContractFunctionExecutionError/
  );
  assert.equal(innerCalls, 3);
  assert.equal(outerCalls, 1);
});

test('withBlockNotFoundTransport retries allowlisted read methods and never retries write methods', async () => {
  const counts = new Map();
  const baseTransport = () => ({
    config: { key: 'http', name: 'HTTP', type: 'http' },
    value: { url: 'https://mainnet.base.org' },
    async request(args) {
      const n = (counts.get(args.method) ?? 0) + 1;
      counts.set(args.method, n);
      if (n <= 2) throw Object.assign(new Error('Requested resource not found.'), { details: 'block not found: 0x4089f63' });
      return '0x1234';
    },
  });
  const wrapped = withBlockNotFoundTransport(baseTransport, [0, 0, 0])({});

  assert.equal(await wrapped.request({ method: 'eth_getCode', params: ['0x0fef', '0x4089f63'] }), '0x1234');
  assert.equal(counts.get('eth_getCode'), 3);

  assert.equal(await wrapped.request({ method: 'eth_simulateV1', params: [{}, '0x4089f63'] }), '0x1234');
  assert.equal(counts.get('eth_simulateV1'), 3);

  // Write methods must NEVER be retried even on a matching error string.
  await assert.rejects(
    wrapped.request({ method: 'eth_sendRawTransaction', params: ['0xdeadbeef'] }),
    /Requested resource not found/
  );
  assert.equal(counts.get('eth_sendRawTransaction'), 1);
});
