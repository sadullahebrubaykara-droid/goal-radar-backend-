'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBoundedRetryQueue } = require('../snapshot-write-recovery');

test('retry queue coalesces newer snapshot state by id', () => {
  const queue = createBoundedRetryQueue({ maxItems: 2 });
  assert.equal(queue.enqueue('match-a:market-1', { resolved: false }), 'queued');
  assert.equal(queue.enqueue('match-b:market-2', { resolved: false }), 'queued');
  assert.equal(queue.enqueue('match-a:market-1', { resolved: true }), 'updated');

  const batch = queue.takeBatch(2);
  assert.deepEqual(batch, [
    { key: 'match-a:market-1', value: { resolved: true } },
    { key: 'match-b:market-2', value: { resolved: false } }
  ]);
  assert.equal(queue.stats().pending, 0);
});

test('retry queue rejects new unique rows at its configured bound', () => {
  const queue = createBoundedRetryQueue({ maxItems: 1 });
  assert.equal(queue.enqueue('a', 1), 'queued');
  assert.equal(queue.enqueue('b', 2), 'full');
  assert.equal(queue.stats().rejected, 1);
  assert.deepEqual(queue.takeBatch(10), [{ key: 'a', value: 1 }]);
});

test('retry queue restores failed batches without exceeding capacity', () => {
  const queue = createBoundedRetryQueue({ maxItems: 2 });
  queue.enqueue('a', 1);
  queue.enqueue('b', 2);
  const batch = queue.takeBatch(2);
  queue.enqueue('c', 3);

  assert.equal(queue.restore(batch), 1);
  assert.deepEqual(queue.takeBatch(2), [
    { key: 'c', value: 3 },
    { key: 'a', value: 1 }
  ]);
  assert.equal(queue.stats().pending, 0);
});

test('retry queue requires a stable non-empty key', () => {
  const queue = createBoundedRetryQueue();
  assert.throws(() => queue.enqueue('', 1), /key is required/);
});

test('failed older batch does not replace a newer pending snapshot state', () => {
  const queue = createBoundedRetryQueue({ maxItems: 2 });
  queue.enqueue('match-a', { resolved: false });
  const failedBatch = queue.takeBatch(1);

  assert.equal(queue.enqueue('match-a', { resolved: true }), 'queued');
  assert.equal(
    queue.enqueueIfAbsent(failedBatch[0].key, failedBatch[0].value),
    'existing'
  );
  assert.deepEqual(queue.takeBatch(1), [
    { key: 'match-a', value: { resolved: true } }
  ]);
});


test('restore never replaces a newer pending value for the same key', () => {
  const queue = createBoundedRetryQueue({ maxItems: 2 });
  queue.enqueue('match-a', { resolved: false, score: '1-0' });
  const failedBatch = queue.takeBatch(1);

  queue.enqueue('match-a', { resolved: true, score: '2-1' });
  assert.equal(queue.restore(failedBatch), 1);

  assert.deepEqual(queue.takeBatch(1), [
    { key: 'match-a', value: { resolved: true, score: '2-1' } }
  ]);
});
