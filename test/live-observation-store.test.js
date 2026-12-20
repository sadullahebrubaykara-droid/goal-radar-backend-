'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { persistLiveObservation } = require('../research/live-observation-store');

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
