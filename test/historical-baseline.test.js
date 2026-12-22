'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  estimateHistoricalGoalProbability,
  estimateHistoricalIntervalGoalProbability,
  buildExcludedMatchIds,
  minuteBucket,
  parseScoreDiff
} = require('../historical-baseline');

const AS_OF = '2026-12-20T15:00:00.000Z';

function observation(matchId, outcome, overrides = {}) {
  return {
    matchId,
    predictionType: 'first_half_total',
    minute: 30,
    addedMinute: 0,
    score: '1-0',
    goalsSoFar: 0,
    league: 'Test League',
    outcome,
    resolved: true,
    createdAt: '2026-12-20T10:00:00.000Z',
    resolvedAt: '2026-12-20T12:00:00.000Z',
    ...overrides
  };
}

test('historical baseline uses independent matches and returns a shrunken probability', () => {
  const rows = [
    observation('m1', true),
    observation('m2', true),
    observation('m3', false),
    observation('m4', true),
    observation('m4', false, { minute: 31, createdAt: '2026-12-20T10:01:00.000Z' })
  ];

  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 32,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 4,
    priorStrength: 0
  });

  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 4);
  assert.equal(result.distinctMatchCount, 4);
  assert.equal(result.successes, 2);
  assert.equal(result.probability, 50);
  assert.equal(result.specificity, 'league_minute_score');
});

test('future outcomes and the target match are excluded to prevent leakage', () => {
  const rows = [
    observation('m1', true),
    observation('m2', true, { resolvedAt: '2026-12-20T16:00:00.000Z' }),
    observation('m3', true, { resolvedAt: AS_OF }),
    observation('target', false)
  ];

  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 2,
    priorStrength: 20
  });

  assert.equal(result.available, false);
  assert.equal(result.probability, null);
  assert.equal(result.sampleCount, 1);
});

test('unreconciled stale resolution flags are excluded until verified', () => {
  const rows = [
    observation('m1', true, { resolved: false }),
    observation('m2', false, { resolved: false })
  ];

  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 2,
    priorStrength: 0
  });

  assert.equal(result.available, false);
  assert.equal(result.probability, null);
});

test('canceled matches are excluded even when their snapshots already say resolved', () => {
  const result = estimateHistoricalGoalProbability({
    observations: [
      observation('canceled-match', true),
      observation('finished-match', false)
    ],
    results: [{ matchId: 'canceled-match', status: 'canceled' }],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 1);
  assert.equal(result.successes, 0);
});

test('sparse history never publishes a percentage', () => {
  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: [observation('m1', true), observation('m2', false)],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 25,
    priorStrength: 20
  });

  assert.equal(result.available, false);
  assert.equal(result.probability, null);
  assert.match(result.reason, /örneklemi yetersiz/);
});

test('asOf is mandatory and utility parsers preserve score and stoppage buckets', () => {
  const missingTime = estimateHistoricalGoalProbability({
    results: [],
    observations: [observation('m1', true)],
    query: { predictionType: 'first_half_total', minute: 30, score: '1-0' }
  });
  assert.equal(missingTime.available, false);
  assert.match(missingTime.reason, /asOf/);
  assert.equal(minuteBucket(45, 2), 9);
  assert.equal(minuteBucket(45, 5), 10);
  assert.equal(minuteBucket(44, 17), 12);
  assert.equal(parseScoreDiff('2-1'), 1);
  assert.equal(parseScoreDiff({ homeScore: 0, awayScore: 2 }), -2);
});

test('historical score parser rejects integers outside the safe range', () => {
  assert.equal(parseScoreDiff('9007199254740992-0'), null);
  assert.equal(parseScoreDiff({ homeScore: Number.MAX_SAFE_INTEGER + 1, awayScore: 0 }), null);
  assert.equal(parseScoreDiff('9007199254740991-0'), 9007199254740991);
});

test('historical baseline rejects boolean and whitespace numeric coercion', () => {
  assert.equal(minuteBucket(true, 0), null);
  assert.equal(minuteBucket('   ', 0), null);
  assert.equal(parseScoreDiff({ homeScore: true, awayScore: 0 }), null);
  assert.equal(parseScoreDiff({ homeScore: ' ', awayScore: 0 }), null);

  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: [observation('m1', true)],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: true,
      score: '1-0',
      asOf: AS_OF
    },
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.probability, null);
});


test('historical nearest observation selection compares full stoppage-time minute', () => {
  const rows = [
    observation('m1', true, { minute: 30 }),
    observation('m2', true, { minute: 30 }),
    observation('m3', true, { minute: 30 }),
    observation('m4', false, { minute: 45, addedMinute: 0 }),
    observation('m4', true, { minute: 44, addedMinute: 4, createdAt: '2026-12-20T10:01:00.000Z' })
  ];
  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 45,
      addedMinute: 4,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 4,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 4);
  assert.equal(result.successes, 4);
  assert.equal(result.probability, 100);
});


test('result status adapter identifies canceled, postponed, and abandoned matches', () => {
  const excluded = buildExcludedMatchIds([
    { matchId: 'canceled', status: 'canceled' },
    { matchId: 'postponed', status: 'postponed' },
    { matchId: 'abandoned', status: 'abandoned' },
    { matchId: 'finished', status: 'finished' }
  ]);
  assert.deepEqual([...excluded].sort(), ['abandoned', 'canceled', 'postponed']);
});

test('minute-level fallback preserves exact score before using mixed-score samples', () => {
  const rows = [
    observation('exact-a', true, { league: 'Other League', score: '0-0' }),
    observation('exact-b', false, { league: 'Other League', score: '0-0' }),
    observation('mixed-a', true, { league: 'Other League', score: '1-1' }),
    observation('mixed-b', true, { league: 'Other League', score: '2-1' }),
    observation('mixed-c', false, { league: 'Other League', score: '1-0' })
  ];

  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      league: 'Target League',
      asOf: AS_OF
    },
    minDistinctMatches: 2,
    priorStrength: 0
  });

  assert.equal(result.available, true);
  assert.equal(result.specificity, 'minute_score');
  assert.equal(result.sampleCount, 2);
  assert.equal(result.successes, 1);
  assert.equal(result.probability, 50);
});

test('historical score context distinguishes 0-0 from 1-1 despite equal goal difference', () => {
  const rows = [
    observation('zero-a', true, { score: '0-0' }),
    observation('zero-b', false, { score: '0-0' }),
    observation('one-one-a', true, { score: '1-1' }),
    observation('one-one-b', true, { score: '1-1' })
  ];
  const result = estimateHistoricalGoalProbability({
    results: [],
    observations: rows,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 2,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 2);
  assert.equal(result.successes, 1);
  assert.equal(result.probability, 50);
});



test('interval baseline excludes snapshots resolved exactly at the asOf cutoff', () => {
  const observations = [
    observation('cutoff-match', false, {
      predictionType: 'remaining_match',
      minute: 30, score: '0-0', goalsSoFar: 0,
      createdAt: '2026-12-20T10:00:00.000Z',
      resolvedAt: AS_OF
    }),
    observation('cutoff-match', true, {
      predictionType: 'remaining_match',
      minute: 40, score: '1-0', goalsSoFar: 1,
      createdAt: '2026-12-20T10:05:00.000Z',
      resolvedAt: AS_OF
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations,
    results: [{ matchId: 'cutoff-match', status: 'finished' }],
    query: {
      matchId: 'target',
      predictionType: 'remaining_match',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});



test('interval baseline never starts from a future snapshot inside the same minute bucket', () => {
  const observations = [
    observation('future-start', false, {
      predictionType: 'first_half_total',
      minute: 31, score: '0-0', goalsSoFar: 0,
      createdAt: '2026-12-20T10:01:00.000Z'
    }),
    observation('future-start', true, {
      predictionType: 'first_half_total',
      minute: 41, score: '1-0', goalsSoFar: 1,
      createdAt: '2026-12-20T10:11:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations,
    results: [{ matchId: 'future-start', status: 'finished' }],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});


test('interval baseline resolves equal-time duplicate snapshots deterministically', () => {
  const common = {
    predictionType: 'first_half_total',
    addedMinute: 0,
    league: 'Tie Break League',
    resolved: true,
    resolvedAt: '2026-12-20T12:00:00.000Z'
  };
  const rows = [
    { ...observation('stable-tie', true), ...common, id: 'z-start', minute: 30,
      score: '0-0', goalsSoFar: 0, createdAt: '2026-12-20T10:00:00.000Z' },
    { ...observation('stable-tie', true), ...common, id: 'a-start', minute: 30,
      score: '0-0', goalsSoFar: 0, createdAt: '2026-12-20T10:00:00.000Z' },
    { ...observation('stable-tie', true), ...common, id: 'z-end', minute: 40,
      score: '0-0', goalsSoFar: 0, createdAt: '2026-12-20T10:10:00.000Z' },
    { ...observation('stable-tie', true), ...common, id: 'a-end', minute: 40,
      score: '1-0', goalsSoFar: 1, createdAt: '2026-12-20T10:10:00.000Z' }
  ];
  const estimate = input => estimateHistoricalIntervalGoalProbability({
    observations: input,
    results: [{ matchId: 'stable-tie', status: 'finished' }],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  for (const input of [rows, [...rows].reverse()]) {
    const result = estimate(input);
    assert.equal(result.available, true);
    assert.equal(result.sampleCount, 1);
    assert.equal(result.successes, 1);
    assert.equal(result.probability, 100);
  }
});

test('interval NextGoal baseline measures goals only between paired time snapshots', () => {
  const rows = [];
  const results = [];
  for (let index = 1; index <= 4; index += 1) {
    const matchId = 'interval-' + index;
    const scored = index <= 2;
    results.push({ matchId, status: 'finished' });
    rows.push(
      observation(matchId, true, {
        predictionType: 'remaining_match',
        minute: 30, addedMinute: 0, score: '0-0', goalsSoFar: 0
      }),
      observation(matchId, true, {
        predictionType: 'remaining_match',
        minute: 40, addedMinute: 0, score: scored ? '1-0' : '0-0',
        goalsSoFar: scored ? 1 : 0,
        createdAt: '2026-12-20T10:05:00.000Z'
      })
    );
  }

  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'remaining_match',
      minute: 30,
      addedMinute: 0,
      score: '0-0',
      league: 'Test League',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 4,
    priorStrength: 0
  });

  assert.equal(result.available, true);
  assert.equal(result.intervalMinutes, 10);
  assert.equal(result.sampleCount, 4);
  assert.equal(result.successes, 2);
  assert.equal(result.probability, 50);
});

test('interval NextGoal baseline excludes target, canceled, future, and unpaired samples', () => {
  const rows = [
    observation('target', true, { minute: 30, score: '0-0', goalsSoFar: 0 }),
    observation('target', true, { minute: 40, score: '1-0', goalsSoFar: 1 }),
    observation('canceled', true, { minute: 30, score: '0-0', goalsSoFar: 0 }),
    observation('canceled', true, { minute: 40, score: '1-0', goalsSoFar: 1 }),
    observation('future', true, { minute: 30, score: '0-0', goalsSoFar: 0 }),
    observation('future', true, {
      minute: 40, score: '1-0', goalsSoFar: 1,
      resolvedAt: '2026-12-20T16:00:00.000Z'
    }),
    observation('unpaired', true, { minute: 30, score: '0-0', goalsSoFar: 0 })
  ];

  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results: [
      { matchId: 'target', status: 'finished' },
      { matchId: 'canceled', status: 'canceled' },
      { matchId: 'future', status: 'finished' },
      { matchId: 'unpaired', status: 'finished' }
    ],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      league: 'Test League',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });

  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});


test('interval NextGoal baseline measures the selected team rather than any goal', () => {
  const results = [
    { matchId: 'home-scores', status: 'finished' },
    { matchId: 'away-scores', status: 'finished' },
    { matchId: 'no-goal', status: 'finished' }
  ];
  const rows = [];
  for (const matchId of ['home-scores', 'away-scores', 'no-goal']) {
    rows.push(
      observation(matchId, true, {
        predictionType: 'first_half_home',
        minute: 30, score: '0-0', goalsSoFar: 0
      }),
      observation(matchId, true, {
        predictionType: 'first_half_home',
        minute: 40,
        score: matchId === 'home-scores' ? '1-0'
          : matchId === 'away-scores' ? '0-1' : '0-0',
        goalsSoFar: matchId === 'home-scores' ? 1 : 0,
        createdAt: '2026-12-20T10:05:00.000Z'
      })
    );
  }
  const estimate = predictionType => estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType,
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 3,
    priorStrength: 0
  });
  const home = estimate('first_half_home');
  assert.equal(home.available, true);
  assert.equal(home.sampleCount, 3);
  assert.equal(home.successes, 1);
  assert.equal(home.probability, 33.3);
});

test('interval NextGoal baseline measures away goals only, not home goals', () => {
  const results = [
    { matchId: 'home-scores', status: 'finished' },
    { matchId: 'away-scores', status: 'finished' },
    { matchId: 'no-goal', status: 'finished' }
  ];
  const rows = [];
  for (const matchId of ['home-scores', 'away-scores', 'no-goal']) {
    rows.push(
      observation(matchId, true, {
        predictionType: 'first_half_away',
        minute: 30, score: '0-0', goalsSoFar: 0
      }),
      observation(matchId, true, {
        predictionType: 'first_half_away',
        minute: 40,
        score: matchId === 'home-scores' ? '1-0'
          : matchId === 'away-scores' ? '0-1' : '0-0',
        goalsSoFar: matchId === 'away-scores' ? 1 : 0,
        createdAt: '2026-12-20T10:05:00.000Z'
      })
    );
  }
  const estimate = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'first_half_away',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 3,
    priorStrength: 0
  });
  assert.equal(estimate.available, true);
  assert.equal(estimate.sampleCount, 3);
  assert.equal(estimate.successes, 1);
  assert.equal(estimate.probability, 33.3);
});

test('historical NextGoal baseline keeps home and away team markets independent', () => {
  const rows = [
    observation('home-1', true, { predictionType: 'first_half_home' }),
    observation('home-2', true, { predictionType: 'first_half_home' }),
    observation('home-3', false, { predictionType: 'first_half_home' }),
    observation('away-1', false, { predictionType: 'first_half_away' }),
    observation('away-2', false, { predictionType: 'first_half_away' }),
    observation('away-3', true, { predictionType: 'first_half_away' })
  ];
  const estimate = predictionType => estimateHistoricalGoalProbability({
    observations: rows,
    results: [],
    query: {
      matchId: 'target',
      predictionType,
      minute: 30,
      addedMinute: 0,
      score: '0-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 3,
    priorStrength: 0
  });

  const home = estimate('first_half_home');
  const away = estimate('first_half_away');

  assert.equal(home.available, true);
  assert.equal(away.available, true);
  assert.equal(home.sampleCount, 3);
  assert.equal(away.sampleCount, 3);
  assert.equal(home.probability, 66.7);
  assert.equal(away.probability, 33.3);
});


test('interval baseline rejects endpoints created before their start snapshot', () => {
  const results = [{ matchId: 'out-of-order', status: 'finished' }];
  const rows = [
    observation('out-of-order', true, {
      predictionType: 'remaining_match',
      minute: 30,
      score: '0-0',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:10:00.000Z'
    }),
    observation('out-of-order', true, {
      predictionType: 'remaining_match',
      minute: 40,
      score: '1-0',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:05:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'remaining_match',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});

test('interval baseline rejects score-regression endpoints instead of counting them as no-goal', () => {
  const results = [{ matchId: 'regression', status: 'finished' }];
  const rows = [
    observation('regression', true, {
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:00:00.000Z'
    }),
    observation('regression', false, {
      predictionType: 'first_half_total',
      minute: 40,
      score: '0-0',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:05:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});


test('interval baseline rejects snapshots whose goal total disagrees with score', () => {
  const results = [{ matchId: 'bad-total', status: 'finished' }];
  const rows = [
    observation('bad-total', false, {
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:00:00.000Z'
    }),
    observation('bad-total', true, {
      predictionType: 'first_half_total',
      minute: 40,
      score: '1-0',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:10:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, false);
  assert.equal(result.sampleCount, 0);
});


test('interval baseline validates team-specific goal counts against that team score', () => {
  const results = [{ matchId: 'away-goal-only', status: 'finished' }];
  const rows = [
    observation('away-goal-only', false, {
      predictionType: 'first_half_home',
      minute: 30,
      score: '0-0',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:00:00.000Z'
    }),
    observation('away-goal-only', false, {
      predictionType: 'first_half_home',
      minute: 40,
      score: '0-1',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:10:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'first_half_home',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 1);
  assert.equal(result.successes, 0);
  assert.equal(result.probability, 0);
});


test('second-half away interval accepts half-specific goals below the full-time score total', () => {
  const results = [{ matchId: 'second-half-away', status: 'finished' }];
  const rows = [
    observation('second-half-away', true, {
      predictionType: 'second_half_away',
      minute: 60,
      score: '1-0',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:00:00.000Z'
    }),
    observation('second-half-away', true, {
      predictionType: 'second_half_away',
      minute: 70,
      score: '1-1',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:10:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'second_half_away',
      minute: 60,
      score: '1-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 1);
  assert.equal(result.successes, 1);
  assert.equal(result.probability, 100);
});


test('second-half total interval counts second-half goals, not the full-time score', () => {
  const results = [{ matchId: 'second-half-total', status: 'finished' }];
  const rows = [
    observation('second-half-total', true, {
      predictionType: 'second_half_total',
      minute: 60,
      score: '1-0',
      goalsSoFar: 0,
      createdAt: '2026-12-20T10:00:00.000Z'
    }),
    observation('second-half-total', true, {
      predictionType: 'second_half_total',
      minute: 70,
      score: '2-0',
      goalsSoFar: 1,
      createdAt: '2026-12-20T10:10:00.000Z'
    })
  ];
  const result = estimateHistoricalIntervalGoalProbability({
    observations: rows,
    results,
    query: {
      matchId: 'target',
      predictionType: 'second_half_total',
      minute: 60,
      score: '1-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 1,
    priorStrength: 0
  });
  assert.equal(result.available, true);
  assert.equal(result.sampleCount, 1);
  assert.equal(result.successes, 1);
  assert.equal(result.probability, 100);
});

test('second-half interval rejects team and total goal counts above the matching score', () => {
  const cases = [
    { predictionType: 'second_half_total', score: '1-0', goalsSoFar: 2 },
    { predictionType: 'second_half_home', score: '1-0', goalsSoFar: 2 },
    { predictionType: 'second_half_away', score: '1-0', goalsSoFar: 1 }
  ];

  for (const item of cases) {
    const result = estimateHistoricalIntervalGoalProbability({
      observations: [
        observation(`invalid-${item.predictionType}`, true, {
          ...item,
          minute: 60,
          createdAt: '2026-12-20T10:00:00.000Z'
        }),
        observation(`invalid-${item.predictionType}`, true, {
          ...item,
          minute: 70,
          createdAt: '2026-12-20T10:10:00.000Z'
        })
      ],
      results: [{ matchId: `invalid-${item.predictionType}`, status: 'finished' }],
      query: {
        matchId: 'target',
        predictionType: item.predictionType,
        minute: 60,
        score: '1-0',
        asOf: AS_OF
      },
      intervalMinutes: 10,
      minDistinctMatches: 1,
      priorStrength: 0
    });

    assert.equal(result.available, false, item.predictionType);
    assert.equal(result.sampleCount, 0, item.predictionType);
  }
});


test('interval baseline shrinks narrow score samples toward the broader market prior', () => {
  const observations = [];
  const results = [];
  for (const [matchId, league, scored] of [
    ['league-home-1', 'Target League', true],
    ['league-home-2', 'Target League', true],
    ['other-league-1', 'Other League', false],
    ['other-league-2', 'Other League', false]
  ]) {
    results.push({ matchId, status: 'finished' });
    observations.push(
      observation(matchId, true, {
        predictionType: 'first_half_total',
        league,
        minute: 30,
        score: '0-0',
        goalsSoFar: 0,
        createdAt: '2026-12-20T10:00:00.000Z'
      }),
      observation(matchId, true, {
        predictionType: 'first_half_total',
        league,
        minute: 40,
        score: scored ? '1-0' : '0-0',
        goalsSoFar: scored ? 1 : 0,
        createdAt: '2026-12-20T10:10:00.000Z'
      })
    );
  }

  const result = estimateHistoricalIntervalGoalProbability({
    observations,
    results,
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '0-0',
      league: 'Target League',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 2,
    priorStrength: 2
  });

  assert.equal(result.available, true);
  assert.equal(result.specificity, 'league_minute_score');
  assert.equal(result.sampleCount, 2);
  assert.equal(result.successes, 2);
  assert.equal(result.probability, 75);
});


test('interval baseline excludes a match when provider statuses conflict with canceled or postponed', () => {
  for (const invalidStatus of ['canceled', 'postponed', 'abandoned']) {
    const matchId = 'conflicting-' + invalidStatus;
    const result = estimateHistoricalIntervalGoalProbability({
      observations: [
        observation(matchId, true, {
          predictionType: 'remaining_match',
          minute: 30,
          score: '0-0',
          goalsSoFar: 0,
          createdAt: '2026-12-20T10:00:00.000Z'
        }),
        observation(matchId, true, {
          predictionType: 'remaining_match',
          minute: 40,
          score: '1-0',
          goalsSoFar: 1,
          createdAt: '2026-12-20T10:10:00.000Z'
        })
      ],
      results: [
        { matchId, status: 'finished' },
        { matchId, status: invalidStatus }
      ],
      query: {
        matchId: 'target',
        predictionType: 'remaining_match',
        minute: 30,
        score: '0-0',
        asOf: AS_OF
      },
      intervalMinutes: 10,
      minDistinctMatches: 1,
      priorStrength: 0
    });
    assert.equal(result.available, false, invalidStatus);
    assert.equal(result.sampleCount, 0, invalidStatus);
  }
});


test('historical baseline abstains below 100 independent finished matches', () => {
  const rows = Array.from({ length: 99 }, (_, index) =>
    observation('sample-' + index, index % 2 === 0)
  );
  const result = estimateHistoricalGoalProbability({
    observations: rows,
    results: [],
    query: {
      matchId: 'target',
      predictionType: 'first_half_total',
      minute: 30,
      score: '1-0',
      league: 'Test League',
      asOf: AS_OF
    },
    minDistinctMatches: 100,
    priorStrength: 20
  });

  assert.equal(result.available, false);
  assert.equal(result.probability, null);
  assert.equal(result.sampleCount, 99);
  assert.equal(result.distinctMatchCount, 99);
});

test('historical interval baseline abstains below 100 independent finished matches', () => {
  const observations = [];
  const results = [];
  for (let index = 0; index < 99; index += 1) {
    const matchId = 'interval-sample-' + index;
    results.push({ matchId, status: 'finished' });
    observations.push(
      observation(matchId, false, {
        predictionType: 'remaining_match',
        minute: 30,
        score: '0-0',
        goalsSoFar: 0,
        createdAt: '2026-12-20T10:00:00.000Z'
      }),
      observation(matchId, false, {
        predictionType: 'remaining_match',
        minute: 40,
        score: '0-0',
        goalsSoFar: 0,
        createdAt: '2026-12-20T10:10:00.000Z'
      })
    );
  }

  const result = estimateHistoricalIntervalGoalProbability({
    observations,
    results,
    query: {
      matchId: 'target',
      predictionType: 'remaining_match',
      minute: 30,
      score: '0-0',
      asOf: AS_OF
    },
    intervalMinutes: 10,
    minDistinctMatches: 100,
    priorStrength: 20
  });

  assert.equal(result.available, false);
  assert.equal(result.probability, null);
  assert.equal(result.sampleCount, 99);
  assert.equal(result.distinctMatchCount, 99);
});
