import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isBlockNotFoundError,
  isTransactionNotFoundError,
  isTransientRpcError,
  withBlockNotFoundRetry,
  withPostReceiptRetry,
  withBlockNotFoundTransport,
} from './base-rpc-retry.mjs';

test('isBlockNotFoundError matches viem BlockNotFoundError, JSON-RPC lag errors, deep causes, and rejects contract reverts', () => {
  const exactViem = Object.assign(
    new Error('Requested resource not found.\nURL: https://mainnet.base.org\nDetails: block not found: 0x4089f63\nVersion: viem@2.44.4'),
    { details: 'block not found: 0x4089f63', shortMessage: 'Requested resource not found.' }
  );
  assert.equal(isBlockNotFoundError(exactViem), true);

  // Viem getBlock() when eth_getBlockByNumber returns { result: null } on a lagging node:
  const viemBlockNotFound = Object.assign(
    new Error('Block at number "67674010" could not be found.\nVersion: viem@2.44.4'),
    { name: 'BlockNotFoundError', shortMessage: 'Block at number "67674010" could not be found.', details: undefined }
  );
  assert.equal(isBlockNotFoundError(viemBlockNotFound), true);
  assert.equal(isBlockNotFoundError({ message: 'Block with id 0x4089f63 could not be found.' }), true);
  assert.equal(isBlockNotFoundError({ message: 'outer', cause: { details: 'header not found' } }), true);
  assert.equal(isBlockNotFoundError({ message: 'RPC failed', cause: { cause: { reason: 'unknown block 0x123' } } }), true);

  // Deep cause chain (>6 levels, matching viem reader + transport wrappers).
  let deep = { details: 'block not found: 0x4089f63' };
  for (let i = 0; i < 8; i++) deep = { message: `layer-${i}`, cause: deep };
  assert.equal(isBlockNotFoundError(deep), true);

  // Cyclic cause chains must terminate cleanly.
  const cyclic = { message: 'not a block error' };
  cyclic.cause = cyclic;
  assert.equal(isBlockNotFoundError(cyclic), false);

  // Crafted contract revert("block not found") must NOT be retried.
  assert.equal(isBlockNotFoundError({ code: 3, details: 'execution reverted: block not found' }), false);
  assert.equal(
    isBlockNotFoundError({
      name: 'ContractFunctionRevertedError',
      data: '0x08c379a0',
      message: 'execution reverted: block not found',
    }),
    false
  );
  assert.equal(
    isBlockNotFoundError({ name: 'ExecutionRevertedError', details: 'block not found' }),
    false
  );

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

test('isTransactionNotFoundError and isTransientRpcError classify RPC lag vs contract reverts accurately', () => {
  const txNotFound = Object.assign(
    new Error('Transaction with hash "0xabc" could not be found.'),
    { name: 'TransactionNotFoundError' }
  );
  assert.equal(isTransactionNotFoundError(txNotFound), true);
  assert.equal(isTransactionNotFoundError(new Error('execution reverted')), false);

  assert.equal(isTransientRpcError(Object.assign(new Error('rate limit'), { name: 'HttpRequestError' })), true);
  assert.equal(isTransientRpcError(new Error('HTTP request failed. Status: 429')), true);
  assert.equal(isTransientRpcError(new Error('missing trie node')), true);
  // Viem -32603 stripped ContractFunctionRevertedError (no raw/data/signature, non-revert reason):
  assert.equal(
    isTransientRpcError({ name: 'ContractFunctionRevertedError', reason: 'upstream node unavailable' }),
    true
  );
  // Genuine EVM reverts (bare revert with raw:'0x' or execution reverted reason) stay non-transient:
  assert.equal(
    isTransientRpcError({ name: 'ContractFunctionRevertedError', raw: '0x', reason: 'revert' }),
    false
  );
  assert.equal(
    isTransientRpcError({ name: 'ContractFunctionRevertedError', reason: 'execution reverted: V2 factory' }),
    false
  );
  assert.equal(isTransientRpcError(new Error('V2 factory has no CL spacings')), false);
  assert.equal(isTransientRpcError({ code: 3, message: 'execution reverted: HTTP request failed' }), false);
});

test('withBlockNotFoundRetry handles transient lag, invalid delaysMs safely, and prevents nested retry amplification', async () => {
  let calls = 0;
  const result = await withBlockNotFoundRetry(async () => {
    calls++;
    if (calls < 3) {
      throw Object.assign(new Error('Block at number "67674010" could not be found.'), {
        name: 'BlockNotFoundError',
        shortMessage: 'Block at number "67674010" could not be found.',
      });
    }
    return '0x6000';
  }, [0, 0, 0]);
  assert.equal(result, '0x6000');
  assert.equal(calls, 3);

  // Non-array delaysMs must fall back cleanly instead of infinite-looping.
  let badDelayCalls = 0;
  const fallbackResult = await withBlockNotFoundRetry(async () => {
    badDelayCalls++;
    if (badDelayCalls === 1) throw Object.assign(new Error('block not found: 0x1'), { details: 'block not found: 0x1' });
    return 'ok';
  }, /** @type {any} */ ({ notAnArray: true }));
  assert.equal(fallbackResult, 'ok');
  assert.equal(badDelayCalls, 2);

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

test('withPostReceiptRetry retries TransactionNotFoundError and BlockNotFoundError', async () => {
  let calls = 0;
  const tx = await withPostReceiptRetry(async () => {
    calls++;
    if (calls < 3) {
      throw Object.assign(new Error('Transaction with hash "0x123" could not be found.'), {
        name: 'TransactionNotFoundError',
      });
    }
    return { hash: '0x123' };
  }, [0, 0, 0]);
  assert.deepEqual(tx, { hash: '0x123' });
  assert.equal(calls, 3);
});

test('withBlockNotFoundTransport preserves this binding, retries allowlisted read methods (incl. eth_estimateGas), and never retries writes', async () => {
  const counts = new Map();
  const baseTransport = () => ({
    config: { key: 'http', name: 'HTTP', type: 'http' },
    value: { url: 'https://mainnet.base.org' },
    tag: 'bound-instance',
    async request(args) {
      assert.equal(this.tag, 'bound-instance');
      const n = (counts.get(args.method) ?? 0) + 1;
      counts.set(args.method, n);
      if (n <= 2) throw Object.assign(new Error('Requested resource not found.'), { details: 'block not found: 0x4089f63' });
      return '0x1234';
    },
  });
  const wrapped = withBlockNotFoundTransport(baseTransport, [0, 0, 0])({});

  for (const method of ['eth_getCode', 'eth_simulateV1', 'eth_estimateGas']) {
    assert.equal(await wrapped.request({ method, params: [] }), '0x1234');
    assert.equal(counts.get(method), 3);
  }

  // Write methods must NEVER be retried even on a matching error string.
  await assert.rejects(
    wrapped.request({ method: 'eth_sendRawTransaction', params: ['0xdeadbeef'] }),
    /Requested resource not found/
  );
  assert.equal(counts.get('eth_sendRawTransaction'), 1);
});
