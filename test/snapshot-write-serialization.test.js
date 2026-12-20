'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runSerializedBatch } = require('../snapshot-write-serialization');

test('batch write waits for earlier writes and blocks later writes for the same row', async () => {
  const chains = new Map();
  const events = [];
  let releaseBatch;
  const earlier = new Promise(resolve => { releaseBatch = resolve; });
  chains.set('match-a', earlier);

  const batch = runSerializedBatch(
    [{ id: 'match-a' }],
    chains,
    async () => { events.push('batch'); }
  );

  const later = chains.get('match-a').then(() => {
    events.push('later-single');
  });

  await Promise.resolve();
  assert.deepEqual(events, []);
  releaseBatch();
  await Promise.all([batch, later]);
  assert.deepEqual(events, ['batch', 'later-single']);
  assert.equal(chains.has('match-a'), false);
});

test('batch write serializes shared ids but does not block unrelated rows', async () => {
  const chains = new Map();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  chains.set('match-a', gate);
  let completed = false;

  const batch = runSerializedBatch(
    [{ id: 'match-a' }, { id: 'match-b' }],
    chains,
    async () => { completed = true; }
  );

  await Promise.resolve();
  assert.equal(completed, false);
  release();
  await batch;
  assert.equal(completed, true);
  assert.equal(chains.size, 0);
});
