'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { persistLiveObservation, createLiveObservationWriter } = require('../research/live-observation-store');

const observation = () => ({
  matchId: 'fixture-42',
  period: 2,
  minute: 67,
  addedMinute: 0,
  homeScore: 1,
  awayScore: 0,
  featureSchemaVersion: 'live-features-v1',
  capturedAt: '2026-12-20T16:00:00.000Z',
  providerUpdatedAt: '2026-12-20T15:59:50.000Z',
  isStale: false,
  metricCoverage: 1,
  features: { xg: 1.2, shotsOnTarget: 4 },
  forecastInputs: null,
  featureProvenance: {},
  forecastTrace: {},
  sources: [{ provider: 'pitchapi', stale: false }]
});

test('persists one deterministic envelope through the append-only RPC', async () => {
  const calls = [];
  const result = await persistLiveObservation({
    observationKey: 'fixture-42:2:13:1-0:live-features-v1',
    observation: observation(),
    rpc: async (name, args) => {
      calls.push({ name, args });
      return [{
        observation_id: 'observation-uuid',
        revision: 1,
        payload_hash: args.p_payload_hash,
        inserted: true
      }];
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'insert_goal_radar_live_observation');
  assert.equal(calls[0].args.p_observation.capturedAt, '2026-12-20T16:00:00.000Z');
  assert.equal(calls[0].args.p_observation.features.xg, 1.2);
  assert.equal(result.persisted, true);
  assert.equal(result.observationId, 'observation-uuid');
  assert.equal(result.revision, 1);
  assert.equal(result.inserted, true);
});

test('returns the existing revision acknowledgement for an idempotent retry', async () => {
  const first = observation();
  const second = { ...first, capturedAt: '2026-12-20T16:01:00.000Z' };
  const hashes = [];
  const rpc = async (_name, args) => {
    hashes.push(args.p_payload_hash);
    return {
      observation_id: 'existing-observation',
      revision: 3,
      payload_hash: args.p_payload_hash,
      inserted: false
    };
  };

  const a = await persistLiveObservation({
    observationKey: 'same-key', observation: first, rpc
  });
  const b = await persistLiveObservation({
    observationKey: 'same-key', observation: second, rpc
  });

  assert.equal(hashes[0], hashes[1]);
  assert.equal(a.revision, 3);
  assert.equal(b.revision, 3);
  assert.equal(b.inserted, false);
});

test('does not call the RPC for an invalid observation envelope', async () => {
  let called = false;
  const result = await persistLiveObservation({
    observationKey: '',
    observation: observation(),
    rpc: async () => { called = true; }
  });
  assert.equal(result.available, false);
  assert.equal(called, false);
});

test('requires an authenticated RPC transport', async () => {
  await assert.rejects(
    persistLiveObservation({ observationKey: 'key', observation: observation() }),
    /RPC transport/
  );
});

test('propagates RPC failures so the caller can retain and retry the observation', async () => {
  await assert.rejects(
    persistLiveObservation({
      observationKey: 'key',
      observation: observation(),
      rpc: async () => { throw new Error('temporary database timeout'); }
    }),
    /temporary database timeout/
  );
});

test('rejects malformed RPC acknowledgements', async () => {
  await assert.rejects(
    persistLiveObservation({
      observationKey: 'key',
      observation: observation(),
      rpc: async () => ({ observation_id: '', revision: 0, payload_hash: 'wrong' })
    }),
    /invalid live observation acknowledgement/
  );
});

test('writer suppresses unchanged observations after a successful persistence', async () => {
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      return {
        observation_id: 'cached-observation',
        revision: 1,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });
  const first = await writer.persist({
    observationKey: 'same-key', observation: observation()
  });
  const retry = await writer.persist({
    observationKey: 'same-key',
    observation: { ...observation(), capturedAt: '2026-12-20T16:01:00.000Z' }
  });

  assert.equal(first.persisted, true);
  assert.equal(retry.persisted, false);
  assert.equal(retry.skipped, true);
  assert.equal(retry.reason, 'unchanged_payload');
  assert.equal(calls, 1);
  assert.equal(writer.cachedKeyCount, 1);
});

test('writer retries failed observations and caches only after acknowledgement', async () => {
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary timeout');
      return {
        observation_id: 'retry-observation',
        revision: 1,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });
  const input = { observationKey: 'retry-key', observation: observation() };
  await assert.rejects(writer.persist(input), /temporary timeout/);
  assert.equal(writer.cachedKeyCount, 0);
  const result = await writer.persist(input);
  assert.equal(result.persisted, true);
  assert.equal(calls, 2);
  assert.equal(writer.cachedKeyCount, 1);
});

test('writer serializes changed payloads for the same key behind an in-flight write', async () => {
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const hashes = [];
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      hashes.push(args.p_payload_hash);
      if (calls === 1) await firstGate;
      return {
        observation_id: 'serialized-' + calls,
        revision: calls,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });

  const firstInput = {
    observationKey: 'serial-key',
    observation: observation()
  };
  const secondInput = {
    observationKey: 'serial-key',
    observation: {
      ...observation(),
      features: { ...observation().features, xg: 1.4 }
    }
  };
  const firstPromise = writer.persist(firstInput);
  const secondPromise = writer.persist(secondInput);
  await Promise.resolve();
  assert.equal(calls, 1);
  releaseFirst();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.persisted, true);
  assert.equal(second.persisted, true);
  assert.equal(calls, 2);
  assert.notEqual(hashes[0], hashes[1]);
  assert.equal(writer.cachedKeyCount, 1);
});

test('writer bounds its successful-key cache', async () => {
  const writer = createLiveObservationWriter({
    maxKeys: 1,
    rpc: async (_name, args) => ({
      observation_id: 'bounded-' + args.p_observation_key,
      revision: 1,
      payload_hash: args.p_payload_hash,
      inserted: true
    })
  });
  await writer.persist({ observationKey: 'key-one', observation: observation() });
  await writer.persist({ observationKey: 'key-two', observation: observation() });
  assert.equal(writer.cachedKeyCount, 1);
});


test('waitForIdle drains changed observations queued behind an in-flight write', async () => {
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      if (calls === 1) await firstGate;
      if (calls === 2) await secondGate;
      return {
        observation_id: 'shutdown-observation-' + calls,
        revision: calls,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });
  const firstInput = {
    observationKey: 'shutdown-key',
    observation: observation()
  };
  const secondInput = {
    observationKey: 'shutdown-key',
    observation: {
      ...observation(),
      features: { ...observation().features, xg: 1.5 }
    }
  };
  const first = writer.persist(firstInput);
  const second = writer.persist(secondInput);
  await new Promise(resolve => setImmediate(resolve));

  let drained = false;
  const drain = writer.waitForIdle().then(() => { drained = true; });
  releaseFirst();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(drained, false);
  assert.equal(writer.inFlightCount, 1);

  releaseSecond();
  await Promise.all([first, second, drain]);
  assert.equal(drained, true);
  assert.equal(writer.inFlightCount, 0);
});

test('writer rejects an invalid cache bound', () => {
  assert.throws(
    () => createLiveObservationWriter({ rpc: async () => [], maxKeys: 0 }),
    /maxKeys/
  );
});


test('writer retains failed observations in a bounded queue and recovers them later', async () => {
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary timeout');
      return {
        observation_id: 'recovered-observation',
        revision: 1,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });
  const input = { observationKey: 'recover-key', observation: observation() };

  await assert.rejects(writer.persist(input), /temporary timeout/);
  assert.equal(writer.pendingCount, 1);
  assert.equal(writer.rejectedPendingCount, 0);

  const result = await writer.flushPending(10);
  assert.deepEqual(result, { attempted: 1, persisted: 1, failed: 0, skipped: 0, pending: 0 });
  assert.equal(writer.pendingCount, 0);
  assert.equal(writer.recoveredCount, 1);
  assert.equal(calls, 2);
});

test('writer coalesces failed observations by key and reports bounded overflow', async () => {
  const writer = createLiveObservationWriter({
    maxPending: 1,
    rpc: async () => { throw new Error('temporary timeout'); }
  });
  const first = { observationKey: 'pending-one', observation: observation() };
  const second = { observationKey: 'pending-two', observation: observation() };
  await assert.rejects(writer.persist(first), /temporary timeout/);
  await assert.rejects(writer.persist(second), /temporary timeout/);

  assert.equal(writer.pendingCount, 1);
  assert.equal(writer.rejectedPendingCount, 1);
  assert.equal(writer.pendingCapacity, 1);
  assert.equal(writer.cachedKeyCount, 0);
});

test('successful newer observation clears an older failed payload for the same key', async () => {
  let calls = 0;
  const writer = createLiveObservationWriter({
    rpc: async (_name, args) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary timeout');
      return {
        observation_id: 'newer-observation',
        revision: 1,
        payload_hash: args.p_payload_hash,
        inserted: true
      };
    }
  });
  await assert.rejects(writer.persist({
    observationKey: 'coalesce-key',
    observation: observation()
  }), /temporary timeout/);
  assert.equal(writer.pendingCount, 1);

  await writer.persist({
    observationKey: 'coalesce-key',
    observation: {
      ...observation(),
      features: { ...observation().features, xg: 1.8 }
    }
  });
  assert.equal(writer.pendingCount, 0);
});
