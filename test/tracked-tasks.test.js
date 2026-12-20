'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTrackedTaskSet } = require('../tracked-tasks');

test('shutdown can wait for fire-and-forget persistence tasks', async () => {
  const tracked = createTrackedTaskSet();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const task = tracked.track(gate);

  assert.equal(tracked.size, 1);
  let idle = false;
  const waiting = tracked.waitForIdle().then(() => { idle = true; });
  await Promise.resolve();
  assert.equal(idle, false);

  release();
  await Promise.all([task, waiting]);
  assert.equal(idle, true);
  assert.equal(tracked.size, 0);
});

test('tracked task set drains tasks added while an earlier task is finishing', async () => {
  const tracked = createTrackedTaskSet();
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const first = tracked.track(firstGate);

  const waiting = tracked.waitForIdle();
  releaseFirst();
  await first;
  tracked.track(Promise.resolve().then(() => {}));
  await waiting;
  assert.equal(tracked.size, 0);
});

test('rejected tracked tasks are removed without causing an unhandled rejection', async () => {
  const tracked = createTrackedTaskSet();
  const task = tracked.track(Promise.reject(new Error('write failed')));
  await tracked.waitForIdle();
  await assert.rejects(task, /write failed/);
  assert.equal(tracked.size, 0);
});
