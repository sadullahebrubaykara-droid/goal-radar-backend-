'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGracefulShutdown } = require('../graceful-shutdown');

test('graceful shutdown stops scheduling, closes the server, waits for work, then drains writes', async () => {
  const events = [];
  let pending = 2;
  const controller = createGracefulShutdown({
    stopScheduling: () => events.push('stop'),
    closeServer: async () => { events.push('close'); },
    waitForActiveTasks: async () => { events.push('wait'); },
    flushPendingWrites: async () => {
      events.push('flush');
      pending -= 1;
    },
    getPendingCount: () => pending,
    timeoutMs: 100
  });

  const result = await controller.shutdown();
  assert.deepEqual(events, ['stop', 'close', 'wait', 'flush', 'flush']);
  assert.deepEqual(result, {
    completed: true,
    timedOut: false,
    pending: 0,
    error: null
  });
});

test('concurrent shutdown requests share one shutdown operation', async () => {
  let stopCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const controller = createGracefulShutdown({
    stopScheduling: () => { stopCalls += 1; },
    closeServer: () => gate,
    timeoutMs: 100
  });

  const first = controller.shutdown();
  const second = controller.shutdown();
  assert.equal(first, second);
  release();
  await Promise.all([first, second]);
  assert.equal(stopCalls, 1);
});

test('shutdown reports pending writes when the bounded queue cannot make progress', async () => {
  const controller = createGracefulShutdown({
    flushPendingWrites: async () => {},
    getPendingCount: () => 3,
    timeoutMs: 100
  });

  const result = await controller.shutdown();
  assert.equal(result.completed, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.pending, 3);
});

test('shutdown is bounded when an active task does not finish', async () => {
  const controller = createGracefulShutdown({
    waitForActiveTasks: () => new Promise(() => {}),
    getPendingCount: () => 0,
    timeoutMs: 10
  });

  const result = await controller.shutdown();
  assert.equal(result.completed, false);
  assert.equal(result.timedOut, true);
});

test('shutdown reports server close failures without claiming completion', async () => {
  const controller = createGracefulShutdown({
    closeServer: async () => { throw new Error('server close failed'); },
    timeoutMs: 100
  });

  const result = await controller.shutdown();
  assert.equal(result.completed, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.error, 'server close failed');
});
