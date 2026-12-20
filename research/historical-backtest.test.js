'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { walkForwardHistoricalBacktest } = require('../historical-backtest');
const { MODEL_VERSION } = require('../historical-baseline');

function row(matchId, outcome, createdAt, resolvedAt, overrides = {}) {
  return {
    matchId,
    predictionType: 'first_half_total',
    minute: 30,
    addedMinute: 0,
    score: '1-0',
    league: 'Test League',
    outcome,
    resolved: true,
    createdAt,
    resolvedAt,
    ...overrides
  };
}

test('walk-forward backtest only uses earlier resolved matches and excludes target match', () => {
  const observations = [
    row('m1', true, '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z'),
    row('m2', false, '2026-12-01T12:00:00Z', '2026-12-01T13:00:00Z'),
    row('m3', true, '2026-12-01T14:00:00Z', '2026-12-01T15:00:00Z')
  ];

  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 2,
    priorStrength: 0
  });

  assert.equal(result.available, true);
  assert.equal(result.modelVersion, MODEL_VERSION);
  assert.equal(result.evaluationMode, 'strict_chronological_walk_forward');
  assert.equal(result.targetObservationCount, 3);
  assert.equal(result.distinctTargetMatches, 3);
  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.forecastCount, 1);
  assert.equal(market.abstentions, 2);
  assert.equal(market.distinctMatches, 1);
  assert.equal(market.meanPredictedProbability, 0.5);
  assert.equal(market.observedRate, 1);
  assert.equal(market.brierScore, 0.25);
  assert.equal(market.byMinuteBucket[0].forecastCount, 1);
});

test('walk-forward excludes forecasts whose outcomes resolve at or after the target timestamp', () => {
  const observations = [
    row('already-resolved', true, '2026-12-01T07:00:00Z', '2026-12-01T08:00:00Z'),
    row('resolved-too-late', false, '2026-12-01T08:30:00Z', '2026-12-01T10:00:00Z'),
    row('target', true, '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z')
  ];

  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 2,
    priorStrength: 0
  });

  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.forecastCount, 0);
  assert.equal(market.abstentions, 3);
});

test('same match repeated in one minute and score context is one evaluation target', () => {
  const observations = [
    row('m1', true, '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z'),
    row('m1', false, '2026-12-01T10:01:00Z', '2026-12-01T11:00:00Z', { minute: 31 }),
    row('m2', false, '2026-12-01T12:00:00Z', '2026-12-01T13:00:00Z')
  ];

  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 5,
    priorStrength: 10
  });

  assert.equal(result.targetObservationCount, 2);
  assert.equal(result.distinctTargetMatches, 2);
});

test('unreconciled outcome rows are excluded from evaluation targets', () => {
  const observations = [
    row('legacy-unresolved', true, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z', {
      resolved: false
    }),
    row('verified-finished', false, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z', {
      resolved: true
    })
  ];
  const result = walkForwardHistoricalBacktest({
    observations,
    results: [],
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.targetObservationCount, 1);
  assert.equal(result.distinctTargetMatches, 1);
});

test('backtest refuses to run without explicit validation parameters', () => {
  const result = walkForwardHistoricalBacktest({ observations: [], results: [] });
  assert.equal(result.available, false);
  assert.match(result.reason, /parametreleri gerekli/);
});

test('headline metrics give each distinct match equal weight across minute buckets', () => {
  const training = Array.from({ length: 10 }, (_, index) =>
    row(`train-${index}`, index < 5, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
  );
  const targetCreated = '2026-12-01T10:00:00Z';
  const observations = [
    ...training,
    row('target-a', true, targetCreated, '2026-12-01T12:00:00Z', { minute: 30 }),
    row('target-a', true, targetCreated, '2026-12-01T12:00:00Z', { minute: 35 }),
    row('target-b', false, targetCreated, '2026-12-01T12:00:00Z', { minute: 30 })
  ];

  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.forecastCount, 3);
  assert.equal(market.distinctMatches, 2);
  assert.equal(market.observedRate, 0.5);
  assert.equal(market.meanPredictedProbability, 0.5);
});

test('clustered proper scores average snapshot losses within each match before matches', () => {
  const training = [
    ...Array.from({ length: 4 }, (_, index) =>
      row(`win-${index}`, true, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
    ),
    ...Array.from({ length: 4 }, (_, index) =>
      row(`loss-${index}`, false, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
    )
  ];
  const observations = [
    ...training,
    row('target-a', true, '2026-12-01T10:00:00Z', '2026-12-01T12:00:00Z', { minute: 30 }),
    row('target-a', true, '2026-12-01T10:01:00Z', '2026-12-01T12:00:00Z', { minute: 35 }),
    row('target-b', false, '2026-12-01T10:00:00Z', '2026-12-01T12:00:00Z', { minute: 30 })
  ];
  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.distinctMatches, 2);
  assert.equal(market.forecastCount, 3);
  assert.equal(market.observedRate, 0.5);
  assert.equal(market.meanPredictedProbability, 0.5);
  assert.equal(market.brierScore, 0.25);
});


test('backtest deduplication ranks observations using full stoppage-time minute', () => {
  const observations = [
    ...Array.from({ length: 4 }, (_, index) =>
      row(`train-${index}`, true, '2026-12-01T08:00:00Z', '2026-12-01T10:00:00Z', {
        minute: 45, addedMinute: 0
      })
    ),
    row('target-a', false, '2026-12-01T10:10:00Z', '2026-12-01T12:00:00Z', {
      minute: 45, addedMinute: 0
    }),
    row('target-a', true, '2026-12-01T10:20:00Z', '2026-12-01T12:00:00Z', {
      minute: 44, addedMinute: 4
    })
  ];
  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.targetObservationCount, 5);
  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.forecastCount, 1);
  assert.equal(market.distinctMatches, 1);
  assert.equal(market.observedRate, 1);
});


test('walk-forward excludes canceled matches even when snapshots are marked resolved', () => {
  const observations = [
    row('canceled-match', true, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z'),
    row('finished-match', false, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
  ];
  const result = walkForwardHistoricalBacktest({
    observations,
    results: [{ matchId: 'canceled-match', status: 'canceled' }],
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.targetObservationCount, 1);
  assert.equal(result.distinctTargetMatches, 1);
});

test('backtest keeps distinct exact scores in the same minute bucket as separate targets', () => {
  const training = Array.from({ length: 4 }, (_, index) =>
    row(`train-score-${index}`, index < 2, '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z')
  );
  const observations = [
    ...training,
    row('target-score', false, '2026-12-01T10:00:00Z', '2026-12-01T12:00:00Z', {
      minute: 30, score: '0-0'
    }),
    row('target-score', true, '2026-12-01T10:01:00Z', '2026-12-01T12:00:00Z', {
      minute: 31, score: '1-1'
    })
  ];
  const result = walkForwardHistoricalBacktest({
    results: [],
    observations,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.targetObservationCount, 6);
  const market = result.markets.find(item => item.predictionType === 'first_half_total');
  assert.equal(market.forecastCount, 2);
  assert.equal(market.distinctMatches, 1);
});
