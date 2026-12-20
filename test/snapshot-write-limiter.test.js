'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConcurrencyLimiter } = require('../snapshot-write-limiter');

test('snapshot write limiter caps simultaneous operations and drains queued work', async () => {
  const limit = createConcurrencyLimiter(3);
  let active = 0;
  let maximumActive = 0;
  const completed = [];

  await Promise.all(Array.from({ length: 17 }, (_, index) => limit(async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise(resolve => setTimeout(resolve, 3));
    completed.push(index);
    active -= 1;
    return index;
  })));

  assert.equal(maximumActive, 3);
  assert.equal(completed.length, 17);
  assert.equal(new Set(completed).size, 17);
});

test('snapshot write limiter releases a slot after a rejected operation', async () => {
  const limit = createConcurrencyLimiter(1);
  await assert.rejects(limit(async () => {
    throw new Error('temporary write failure');
  }), /temporary write failure/);

  assert.equal(await limit(async () => 'next-write-succeeded'), 'next-write-succeeded');
});

test('snapshot write limiter rejects non-function operations without blocking the queue', async () => {
  const limit = createConcurrencyLimiter(1);
  await assert.rejects(limit(null), /operation must be a function/);
  assert.equal(await limit(async () => 42), 42);
});

test('snapshot write limiter bounds pending work and rejects overflow explicitly', async () => {
  const limit = createConcurrencyLimiter(1, { maxQueued: 2 });
  let releaseFirst;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const first = limit(() => new Promise(resolve => {
    releaseFirst = resolve;
    signalStarted();
  }));
  const second = limit(async () => 'second');
  const third = limit(async () => 'third');
  await started;

  await assert.rejects(limit(async () => 'overflow'), error => {
    assert.equal(error.name, 'ConcurrencyQueueFullError');
    assert.equal(error.code, 'SNAPSHOT_WRITE_QUEUE_FULL');
    return true;
  });

  releaseFirst('first');
  assert.deepEqual(await Promise.all([first, second, third]), ['first', 'second', 'third']);
});
