'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFeatureObservation, buildFeatureProvenance, buildForecastTrace, buildObservationEnvelope, latestValidProviderTimestamp, BASE_FEATURES } = require('../research/feature-observation');

const validInput = () => ({
  match: {
    id: 'fixture-1', minute: 63, addedMinute: 1,
    homeScore: 1, awayScore: 0, league: 'Test League'
  },
  period: 2,
  capturedAt: '2026-12-20T10:00:00.000Z',
  providerUpdatedAt: '2026-12-20T09:59:30.000Z',
  features: {
    xg: 1.25, shotsOnTarget: 4, shots: 9,
    dangerousAttacks: 31, attacks: 52, possession: 57,
    xgHome: 0.9, xgAway: 0.35, corners: 6
  },
  sources: [{ provider: 'pitchapi', updatedAt: '2026-12-20T09:59:30.000Z', stale: false }]
});

test('captures the exact supplied live feature vector and provenance', () => {
  const result = buildFeatureObservation(validInput());
  assert.equal(result.available, true);
  assert.equal(result.observation.matchId, 'fixture-1');
  assert.equal(result.observation.period, 2);
  assert.equal(result.observation.features.xg, 1.25);
  assert.equal(result.observation.features.corners, 6);
  assert.equal(result.observation.forecastInputs, null);
  assert.equal(result.observation.sources[0].provider, 'pitchapi');
  assert.equal(result.observation.providerUpdatedAt, '2026-12-20T09:59:30.000Z');
  assert.equal(result.observation.metricCoverage, 1);
});

test('preserves period-specific forecast inputs and all forecast trace stages', () => {
  const input = validInput();
  input.forecastInputs = {
    firstHalf: { xg: 0.4, shotsOnTarget: 2, shots: 5 },
    secondHalf: { xg: 0.85, shotsOnTarget: 3, shots: 7 }
  };
  input.forecastTrace = {
    second_half_total: {
      rawProbability: 31.7,
      calibratedProbability: 42.4,
      displayedProbability: 42.4
    }
  };

  const result = buildFeatureObservation(input);
  assert.equal(result.available, true);
  assert.equal(result.observation.forecastInputs.firstHalf.xg, 0.4);
  assert.equal(result.observation.forecastInputs.secondHalf.xg, 0.85);
  assert.deepEqual(result.observation.forecastTrace.second_half_total, {
    rawProbability: 31.7,
    calibratedProbability: 42.4,
    displayedProbability: 42.4
  });
});

test('normalizes invalid provider timestamps to null before SQL timestamptz persistence', () => {
  const input = validInput();
  input.providerUpdatedAt = 'invalid';
  const result = buildFeatureObservation(input);
  assert.equal(result.available, true);
  assert.equal(result.observation.providerUpdatedAt, null);

  input.providerUpdatedAt = '2026-12-20T09:59:30.000Z';
  const valid = buildFeatureObservation(input);
  assert.equal(valid.observation.providerUpdatedAt, '2026-12-20T09:59:30.000Z');
});

test('keeps missing metrics null instead of manufacturing zero', () => {
  const input = validInput();
  delete input.features.xg;
  input.features.possession = undefined;
  const result = buildFeatureObservation(input);
  assert.equal(result.observation.features.xg, null);
  assert.equal(result.observation.features.possession, null);
  assert.equal(result.observation.metricCoverage, 4 / 6);
});

test('rejects invalid clock, period, score, and timestamp', () => {
  for (const mutate of [
    input => { input.match.minute = 63.5; },
    input => { input.match.minute = null; },
    input => { input.match.minute = true; },
    input => { input.match.minute = '   '; },
    input => { input.period = 3; },
    input => { input.period = true; },
    input => { input.period = 1.5; },
    input => { input.period = '1.5'; },
    input => { input.match.homeScore = -1; },
    input => { input.match.homeScore = null; },
    input => { input.match.homeScore = false; },
    input => { input.match.homeScore = ' '; },
    input => { input.match.awayScore = ''; },
    input => { input.match.awayScore = {}; },
    input => { input.capturedAt = 'not-a-date'; }
  ]) {
    const input = validInput();
    mutate(input);
    assert.equal(buildFeatureObservation(input).available, false);
  }
});

test('marks stale observations and rejects out-of-range metrics', () => {
  const input = validInput();
  input.isStale = true;
  input.features.possession = 157;
  input.features.xg = -0.2;
  const result = buildFeatureObservation(input).observation;
  assert.equal(result.isStale, true);
  assert.equal(result.features.possession, null);
  assert.equal(result.features.xg, null);
});

test('source-level staleness is retained without mutating the supplied feature vector', () => {
  const input = validInput();
  const originalFeatures = structuredClone(input.features);
  input.featureSources = [{
    provider: 'sportapi',
    updatedAt: '2026-12-20T09:58:00.000Z',
    stale: true,
    statsAgeMs: 120000,
    features: { xg: input.features.xg }
  }];
  input.sources = [{
    provider: 'sportapi',
    updatedAt: '2026-12-20T09:58:00.000Z',
    stale: true
  }];

  const result = buildFeatureObservation(input);
  assert.equal(result.available, true);
  assert.equal(result.observation.isStale, true);
  assert.equal(result.observation.featureProvenance.xg.provider, 'sportapi');
  assert.equal(result.observation.featureProvenance.xg.stale, true);
  assert.deepEqual(input.features, originalFeatures);
});

test('deduplication key is stable within the same five-minute score bucket', () => {
  const first = buildFeatureObservation(validInput());
  const secondInput = validInput();
  secondInput.match.minute = 64;
  secondInput.match.addedMinute = 0;
  secondInput.capturedAt = '2026-12-20T10:01:00.000Z';
  const second = buildFeatureObservation(secondInput);
  assert.equal(first.observationKey, second.observationKey);
});

test('base feature coverage denominator remains the six original inputs', () => {
  assert.deepEqual(BASE_FEATURES, [
    'xg', 'shotsOnTarget', 'shots', 'dangerousAttacks', 'attacks', 'possession'
  ]);
});

test('attributes merged values to the first matching source in priority order', () => {
  const provenance = buildFeatureProvenance(
    { xg: 1.25, shots: 9, possession: 58 },
    [
      { provider: 'pitchapi', updatedAt: '2026-12-20T10:00:00Z', features: { xg: 1.25, possession: 57 } },
      { provider: 'sportapi', updatedAt: '2026-12-20T09:59:00Z', features: { xg: 1.25, shots: 9, possession: 58 } }
    ]
  );
  assert.equal(provenance.xg.provider, 'pitchapi');
  assert.equal(provenance.shots.provider, 'sportapi');
  assert.equal(provenance.possession.provider, 'sportapi');
});

test('prefers a fresh exact-value source over an older stale provider copy', () => {
  const provenance = buildFeatureProvenance(
    { xg: 1.25 },
    [
      { provider: 'pitchapi', stale: true, statsAgeMs: 180000, updatedAt: '2026-12-20T09:57:00Z', features: { xg: 1.25 } },
      { provider: 'sportapi', stale: false, statsAgeMs: 12000, updatedAt: '2026-12-20T09:59:48Z', features: { xg: 1.25 } }
    ]
  );
  assert.deepEqual(provenance.xg, {
    provider: 'sportapi', updatedAt: '2026-12-20T09:59:48.000Z',
    stale: false, statsAgeMs: 12000
  });
});

test('ignores invalid timestamps and negative source ages in provenance', () => {
  const provenance = buildFeatureProvenance(
    { xg: 0.8 },
    [{ provider: 'pitchapi', updatedAt: 'not-a-date', statsAgeMs: -1, features: { xg: 0.8 } }]
  );
  assert.deepEqual(provenance.xg, {
    provider: 'pitchapi', updatedAt: null, stale: false, statsAgeMs: null
  });
});

test('keeps an unknown null stats age unknown instead of reporting zero milliseconds', () => {
  const provenance = buildFeatureProvenance(
    { xg: 0.65 },
    [{ provider: 'pitchapi', statsAgeMs: null, features: { xg: 0.65 } }]
  );
  assert.equal(provenance.xg.statsAgeMs, null);
});

test('does not guess provenance when source values do not match the merged value', () => {
  const provenance = buildFeatureProvenance(
    { xg: 1.3 },
    [{ provider: 'pitchapi', features: { xg: 1.25 } }]
  );
  assert.equal(provenance.xg, null);
});

test('records freshness metadata for the source that supplied a feature', () => {
  const provenance = buildFeatureProvenance(
    { xg: 0.8 },
    [{ provider: 'goal', updatedAt: '2026-12-20T10:00:00.000Z', stale: true, statsAgeMs: 90000, features: { xg: 0.8 } }]
  );
  assert.deepEqual(provenance.xg, {
    provider: 'goal', updatedAt: '2026-12-20T10:00:00.000Z',
    stale: true, statsAgeMs: 90000
  });
});

test('keeps raw, calibrated, and displayed forecast probabilities separate', () => {
  const trace = buildForecastTrace({
    second_half_total: {
      rawProbability: 31.7,
      calibratedProbability: 42.4,
      displayedProbability: 42.4
    },
    second_half_home: {
      rawProbability: null,
      calibratedProbability: 29.1,
      displayedProbability: 25.8
    }
  });
  assert.deepEqual(trace.second_half_total, {
    rawProbability: 31.7,
    calibratedProbability: 42.4,
    displayedProbability: 42.4
  });
  assert.equal(trace.second_half_home.rawProbability, null);
  assert.equal(trace.second_half_home.displayedProbability, 25.8);
});

test('rejects out-of-range probability values without clamping them', () => {
  const trace = buildForecastTrace({
    market: { rawProbability: 140, calibratedProbability: -2, displayedProbability: 'NaN' }
  });
  assert.deepEqual(trace.market, {
    rawProbability: null, calibratedProbability: null, displayedProbability: null
  });
});

test('includes feature provenance and forecast stages in the observation payload', () => {
  const input = validInput();
  input.features.xg = 1.25;
  input.featureSources = [{
    provider: 'pitchapi',
    updatedAt: '2026-12-20T09:59:30.000Z',
    stale: false,
    statsAgeMs: 12000,
    features: { xg: 1.25 }
  }];
  input.forecastTrace = {
    first_half_total: {
      rawProbability: 34.2,
      calibratedProbability: 35.1,
      displayedProbability: 35.1
    }
  };
  const result = buildFeatureObservation(input);
  assert.equal(result.observation.featureProvenance.xg.provider, 'pitchapi');
  assert.equal(result.observation.featureProvenance.xg.statsAgeMs, 12000);
  assert.deepEqual(result.observation.forecastTrace.first_half_total, {
    rawProbability: 34.2,
    calibratedProbability: 35.1,
    displayedProbability: 35.1
  });
});

test('records separate first- and second-half feature vectors used by the live model', () => {
  const input = validInput();
  input.forecastInputs = {
    firstHalf: { xg: 0.7, shotsOnTarget: 3, possession: 54 },
    secondHalf: { xg: 0.55, shotsOnTarget: 2, possession: null }
  };
  const result = buildFeatureObservation(input);
  assert.equal(result.observation.forecastInputs.firstHalf.xg, 0.7);
  assert.equal(result.observation.forecastInputs.secondHalf.xg, 0.55);
  assert.equal(result.observation.forecastInputs.secondHalf.possession, null);
  assert.equal(result.observation.features.xg, 1.25);
});

test('preserves derived league adjustments alongside each half feature vector', () => {
  const input = validInput();
  input.forecastInputs = {
    firstHalf: {
      xg: 0.7,
      leagueStrengthShareAdjustment: 0.025,
      leagueStrengthTotalAdjustment: -0.015
    },
    secondHalf: {
      xg: 0.55,
      leagueStrengthShareAdjustment: -0.01,
      leagueStrengthTotalAdjustment: 0.02
    }
  };

  const result = buildFeatureObservation(input);
  assert.equal(result.observation.forecastInputs.firstHalf.leagueStrengthShareAdjustment, 0.025);
  assert.equal(result.observation.forecastInputs.firstHalf.leagueStrengthTotalAdjustment, -0.015);
  assert.equal(result.observation.forecastInputs.secondHalf.leagueStrengthShareAdjustment, -0.01);
  assert.equal(result.observation.forecastInputs.secondHalf.leagueStrengthTotalAdjustment, 0.02);
  assert.equal(result.observation.forecastInputs.firstHalf.xg, 0.7);
});

test('archives applied momentum and team-share forecast context by half', () => {
  const input = validInput();
  input.forecastContext = {
    firstHalf: {
      total: {
        momentumAdjustment: 0.025,
        momentumWindowMinutes: 6.5,
        remainingMinutes: 18,
        metricCoverage: 83
      },
      home: { eventAdjustment: 0.01, leagueShareAdjustment: -0.02, metricCoverage: 75 },
      away: { eventAdjustment: 0.01, leagueShareAdjustment: -0.02, metricCoverage: 75 }
    },
    secondHalf: {
      total: { momentumAdjustment: 0, momentumWindowMinutes: null, remainingMinutes: 12, metricCoverage: 100 },
      home: { eventAdjustment: -0.04, leagueShareAdjustment: 0.015, metricCoverage: 90 },
      away: { eventAdjustment: -0.04, leagueShareAdjustment: 0.015, metricCoverage: 90 }
    }
  };

  const result = buildFeatureObservation(input);
  assert.equal(result.observation.forecastContext.firstHalf.total.momentumAdjustment, 0.025);
  assert.equal(result.observation.forecastContext.firstHalf.total.momentumWindowMinutes, 6.5);
  assert.equal(result.observation.forecastContext.firstHalf.home.eventAdjustment, 0.01);
  assert.equal(result.observation.forecastContext.firstHalf.away.leagueShareAdjustment, -0.02);
  assert.equal(result.observation.forecastContext.secondHalf.total.momentumWindowMinutes, null);
  assert.equal(result.observation.forecastContext.secondHalf.home.eventAdjustment, -0.04);
  assert.equal(result.observation.forecastContext.secondHalf.away.metricCoverage, 90);
});

test('rejects non-finite values in archived forecast context', () => {
  const input = validInput();
  input.forecastContext = {
    firstHalf: { total: { momentumAdjustment: 'NaN', remainingMinutes: Infinity } }
  };
  const result = buildFeatureObservation(input);
  assert.equal(result.observation.forecastContext.firstHalf.total.momentumAdjustment, null);
  assert.equal(result.observation.forecastContext.firstHalf.total.remainingMinutes, null);
});

test('accepts numeric strings but rejects boolean feature metrics', () => {
  const input = validInput();
  input.match.minute = '63';
  input.match.homeScore = '1';
  input.features.xg = true;
  input.features.shotsOnTarget = '4';
  const result = buildFeatureObservation(input);
  assert.equal(result.available, true);
  assert.equal(result.observation.minute, 63);
  assert.equal(result.observation.homeScore, 1);
  assert.equal(result.observation.features.xg, null);
  assert.equal(result.observation.features.shotsOnTarget, 4);
});


test('observation key minute bucket includes the full stoppage-time minute', () => {
  const firstHalfAdded = validInput();
  firstHalfAdded.match.minute = 45;
  firstHalfAdded.match.addedMinute = 5;
  const firstHalfResult = buildFeatureObservation(firstHalfAdded);
  assert.match(firstHalfResult.observationKey, /:10:1-0:live-features-v1$/);

  const carriedClock = validInput();
  carriedClock.match.minute = 44;
  carriedClock.match.addedMinute = 17;
  const carriedResult = buildFeatureObservation(carriedClock);
  assert.match(carriedResult.observationKey, /:12:1-0:live-features-v1$/);
});


test('observation payload fingerprint is stable across key ordering and capture retries', () => {
  const first = buildObservationEnvelope('fixture-1:2:12:1-0:live-features-v1', {
    capturedAt: '2026-12-20T10:00:00.000Z',
    matchId: 'fixture-1',
    features: { xg: 1.2, shots: 8 },
    forecastTrace: { second_half_total: { rawProbability: 31.2 } }
  });
  const retry = buildObservationEnvelope('fixture-1:2:12:1-0:live-features-v1', {
    forecastTrace: { second_half_total: { rawProbability: 31.2 } },
    features: { shots: 8, xg: 1.2 },
    matchId: 'fixture-1',
    capturedAt: '2026-12-20T10:01:00.000Z'
  });
  assert.equal(first.available, true);
  assert.equal(first.payloadHash, retry.payloadHash);
  assert.notEqual(first.capturedAt, retry.capturedAt);
});

test('observation payload fingerprint changes when a real feature or trace changes', () => {
  const base = {
    matchId: 'fixture-1',
    features: { xg: 1.2, shots: 8 },
    forecastTrace: { second_half_total: { rawProbability: 31.2 } }
  };
  const original = buildObservationEnvelope('key', base);
  const changedFeature = buildObservationEnvelope('key', {
    ...base, features: { ...base.features, xg: 1.3 }
  });
  const changedTrace = buildObservationEnvelope('key', {
    ...base, forecastTrace: { second_half_total: { rawProbability: 32.2 } }
  });
  assert.notEqual(original.payloadHash, changedFeature.payloadHash);
  assert.notEqual(original.payloadHash, changedTrace.payloadHash);
});

test('observation payload fingerprint distinguishes missing, null, and zero', () => {
  const missing = buildObservationEnvelope('key', { features: {} });
  const nil = buildObservationEnvelope('key', { features: { xg: null } });
  const zero = buildObservationEnvelope('key', { features: { xg: 0 } });
  assert.notEqual(missing.payloadHash, nil.payloadHash);
  assert.notEqual(nil.payloadHash, zero.payloadHash);
});

test('observation envelope rejects missing keys and non-object payloads', () => {
  assert.equal(buildObservationEnvelope('', {}).available, false);
  assert.equal(buildObservationEnvelope('key', null).available, false);
  assert.equal(buildObservationEnvelope('key', []).available, false);
});

test('canonical fingerprint rejects undefined, non-finite, and non-JSON values', () => {
  assert.throws(() => buildObservationEnvelope('key', { feature: undefined }), /unsupported value/);
  assert.throws(() => buildObservationEnvelope('key', { feature: Number.NaN }), /non-finite/);
  assert.throws(() => buildObservationEnvelope('key', { feature: Infinity }), /non-finite/);
  assert.throws(() => buildObservationEnvelope('key', { feature: 1n }), /unsupported value/);
  assert.throws(() => buildObservationEnvelope('key', { feature: () => 1 }), /unsupported value/);
});

test('canonical fingerprint rejects circular references instead of recursing indefinitely', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => buildObservationEnvelope('key', cyclic), /circular references/);
});

test('canonical fingerprint preserves array order and supports nested plain objects', () => {
  const first = buildObservationEnvelope('key', {
    values: [1, { b: 2, a: 1 }]
  });
  const reorderedObject = buildObservationEnvelope('key', {
    values: [1, { a: 1, b: 2 }]
  });
  const reorderedArray = buildObservationEnvelope('key', {
    values: [{ a: 1, b: 2 }, 1]
  });
  assert.equal(first.payloadHash, reorderedObject.payloadHash);
  assert.notEqual(first.payloadHash, reorderedArray.payloadHash);
});

test('selects the newest valid provider timestamp and ignores invalid values', () => {
  assert.equal(latestValidProviderTimestamp([
    { provider: 'pitchapi', updatedAt: '2026-12-20T09:58:00.000Z' },
    { provider: 'sportapi', updatedAt: 'invalid' },
    { provider: 'goal', updatedAt: '2026-12-20T10:01:00.000Z' }
  ]), '2026-12-20T10:01:00.000Z');
  assert.equal(latestValidProviderTimestamp([
    { updatedAt: 'invalid' },
    { updatedAt: null }
  ]), null);
});
