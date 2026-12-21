'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPitchApiPostMatchContext,
  mergePostMatchShotXg,
  mergeRetrospectiveShotXgIntoModelFeatures,
  isValidShotXg,
  getPostMatchShotRetryPlan,
  schedulePostMatchShotRetry
} = require('../postmatch-pitchapi-shots');

function result(overrides = {}) {
  return {
    matchId: 'internal-match-1',
    home: 'Home FC',
    away: 'Away FC',
    homeScore: 2,
    awayScore: 1,
    status: 'finished',
    finishedAt: '2026-12-21T14:00:00.000Z',
    statistics: {
      existingMetric: 17,
      _fixtureIdentity: {
        provider: 'pitchapi',
        providerMatchId: 'pitch-match-1',
        providerMatchIds: { pitchapi: 'pitch-match-1' },
        providerTeamIds: { pitchapi: { home: 'home-id', away: 'away-id' } }
      }
    },
    events: [{ type: 'goal', minute: 20 }],
    ...overrides
  };
}

const shotXg = {
  schemaVersion: 1,
  source: 'pitchapi_shots',
  homeXg: 1.2,
  awayXg: 0.4,
  totalXg: 1.6,
  homeShotsWithXg: 5,
  awayShotsWithXg: 2
};

test('builds a context only from a final result with verified PitchAPI IDs', () => {
  const context = buildPitchApiPostMatchContext(result());
  assert.equal(context.providerMatchId, 'pitch-match-1');
  assert.deepEqual(context.providerTeamIds.pitchapi, {
    home: 'home-id', away: 'away-id'
  });
  assert.equal(context.homeScore, 2);
});

test('accepts documented final statuses but rejects canceled and postponed matches', () => {
  for (const status of ['FT', 'full_time', 'AET', 'after penalties']) {
    assert.ok(buildPitchApiPostMatchContext(result({ status })), status);
  }
  for (const status of ['canceled', 'postponed', 'abandoned', 'live', 'scheduled']) {
    assert.equal(buildPitchApiPostMatchContext(result({ status })), null, status);
  }
});

test('rejects absent identity, missing team IDs, and identical team IDs', () => {
  assert.equal(buildPitchApiPostMatchContext(result({ statistics: {} })), null);
  assert.equal(buildPitchApiPostMatchContext(result({
    statistics: { _fixtureIdentity: { provider: 'pitchapi', providerMatchId: 'p1' } }
  })), null);
  assert.equal(buildPitchApiPostMatchContext(result({
    statistics: { _fixtureIdentity: {
      provider: 'pitchapi', providerMatchId: 'p1',
      providerTeamIds: { pitchapi: { home: 'same', away: 'same' } }
    } }
  })), null);
});

test('never treats a non-PitchAPI provider match ID as a PitchAPI ID', () => {
  const row = result({
    statistics: { _fixtureIdentity: {
      provider: 'sportapi',
      providerMatchId: 'sport-id',
      providerMatchIds: { sportapi: 'sport-id' },
      providerTeamIds: { pitchapi: { home: 'h', away: 'a' } }
    } }
  });
  assert.equal(buildPitchApiPostMatchContext(row), null);
});

test('rejects an internal ID as a fallback PitchAPI ID', () => {
  const row = result({
    statistics: { _fixtureIdentity: {
      provider: 'pitchapi',
      providerMatchId: 'internal-match-1',
      providerTeamIds: { pitchapi: { home: 'h', away: 'a' } }
    } }
  });
  assert.equal(buildPitchApiPostMatchContext(row), null);
});

test('accepts explicit PitchAPI identity when another provider is primary', () => {
  const row = result({
    statistics: { _fixtureIdentity: {
      provider: 'sportapi',
      providerMatchId: 'sport-id',
      providerMatchIds: { sportapi: 'sport-id', pitchapi: 'pitch-id' },
      providerTeamIds: { pitchapi: { home: 'pitch-home', away: 'pitch-away' } }
    } }
  });
  assert.equal(buildPitchApiPostMatchContext(row).providerMatchId, 'pitch-id');
});

test('rejects invalid or missing final scores', () => {
  for (const score of [null, -1, 1.5, '1x', '']) {
    assert.equal(buildPitchApiPostMatchContext(result({ homeScore: score })), null);
  }
});

test('merges shot xG into shadow while preserving canonical result fields', () => {
  const original = result({
    statistics: {
      existingMetric: 17,
      shadow: { anotherExperiment: { value: 1 } },
      _fixtureIdentity: {
        provider: 'pitchapi',
        providerMatchId: 'pitch-match-1',
        providerMatchIds: { pitchapi: 'pitch-match-1' },
        providerTeamIds: { pitchapi: { home: 'home-id', away: 'away-id' } }
      }
    }
  });
  const updated = mergePostMatchShotXg(original, shotXg, '2026-12-21T15:00:00.000Z');
  assert.equal(updated.homeScore, original.homeScore);
  assert.deepEqual(updated.events, original.events);
  assert.equal(updated.statistics.existingMetric, 17);
  assert.deepEqual(updated.statistics.shadow.anotherExperiment, { value: 1 });
  assert.equal(updated.statistics.shadow.shotXg.totalXg, 1.6);
  assert.equal(updated.statistics.shadow.shotXg.fetchedAt, '2026-12-21T15:00:00.000Z');
  assert.equal(original.statistics.shadow.shotXg, undefined);
});

test('does not merge empty, malformed, or non-PitchAPI shot payloads', () => {
  assert.equal(isValidShotXg(null), false);
  assert.equal(mergePostMatchShotXg(result(), null), null);
  assert.equal(mergePostMatchShotXg(result({ status: 'live' }), shotXg), null);
  assert.equal(mergePostMatchShotXg(result(), {
    ...shotXg, source: 'other_provider'
  }), null);
  assert.equal(mergePostMatchShotXg(result(), {
    ...shotXg, totalXg: NaN
  }), null);
});

test('waits at least 30 minutes after final whistle and honors persisted backoff', () => {
  const finishedAt = '2026-12-21T14:00:00.000Z';
  const row = result({ finishedAt });
  const beforeWindow = Date.parse(finishedAt) + 29 * 60 * 1000;
  assert.equal(getPostMatchShotRetryPlan(row, beforeWindow).due, false);
  const eligible = getPostMatchShotRetryPlan(row, Date.parse(finishedAt) + 30 * 60 * 1000);
  assert.equal(eligible.due, true);
  assert.equal(eligible.reason, 'eligible');

  const backedOff = result({
    finishedAt,
    statistics: {
      _fixtureIdentity: result().statistics._fixtureIdentity,
      _postMatchShotIngestion: { status: 'retry', nextAttemptAt: '2026-12-21T15:00:00.000Z' }
    }
  });
  const duringBackoff = getPostMatchShotRetryPlan(backedOff, Date.parse('2026-12-21T14:59:00.000Z'));
  assert.equal(duringBackoff.due, false);
  assert.equal(duringBackoff.reason, 'retry_backoff');
});

test('never retries a completed ingestion and uses bounded retry delays', () => {
  const row = result({
    statistics: {
      _fixtureIdentity: result().statistics._fixtureIdentity,
      _postMatchShotIngestion: { status: 'complete' }
    }
  });
  assert.deepEqual(getPostMatchShotRetryPlan(row, Date.now()), {
    due: false, reason: 'complete', nextAttemptAt: null
  });
  const now = Date.parse('2026-12-21T15:00:00.000Z');
  const emptyRetry = schedulePostMatchShotRetry({
    finishedAt: '2026-12-21T14:00:00.000Z', attempts: 0, outcome: 'empty', nowMs: now
  });
  assert.equal(Date.parse(emptyRetry) - now, 30 * 60 * 1000);
  const rateLimitRetry = schedulePostMatchShotRetry({
    finishedAt: '2026-12-21T14:00:00.000Z', attempts: 0, outcome: 'rate_limit', nowMs: now
  });
  assert.equal(Date.parse(rateLimitRetry) - now, 30 * 60 * 1000);
  const capped = schedulePostMatchShotRetry({
    finishedAt: '2026-12-21T14:00:00.000Z', attempts: 99, outcome: 'error', nowMs: now
  });
  assert.equal(Date.parse(capped) - now, 160 * 60 * 1000);
});

test('marks backfilled shot xG as retrospective and preserves existing model features', () => {
  const features = {
    schemaVersion: 1,
    metrics: { xg: 1.2, shots: 8 },
    context: { elapsedMinute: 72 },
    shadow: { anotherExperiment: { value: 9 } }
  };
  const merged = mergeRetrospectiveShotXgIntoModelFeatures(features, shotXg);
  assert.deepEqual(merged.metrics, features.metrics);
  assert.deepEqual(merged.context, features.context);
  assert.deepEqual(merged.shadow.anotherExperiment, { value: 9 });
  assert.equal(merged.shadow.shotXg.totalXg, shotXg.totalXg);
  assert.equal(merged.shadow.shotXg.retrospectiveOnly, true);
  assert.equal(merged.shadow.shotXg.availableAtPredictionTime, false);
  assert.equal(features.shadow.shotXg, undefined);
});

test('rejects invalid shot xG when attaching retrospective snapshot evidence', () => {
  assert.equal(mergeRetrospectiveShotXgIntoModelFeatures({}, null), null);
  assert.equal(mergeRetrospectiveShotXgIntoModelFeatures({}, {
    ...shotXg, totalXg: NaN
  }), null);
});
