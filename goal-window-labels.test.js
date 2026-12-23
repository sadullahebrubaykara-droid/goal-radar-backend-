'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { labelFutureGoalWindow, labelFromScoreSnapshots, buildGoalWindowShadowReport } = require('./goal-window-labels');

const snapshot = { half: 2, minute: 70, addedMinute: 0 };

test('labels a goal inside the next five minutes in the same half', () => {
  const result = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', half: 2, minute: 74, addedMinute: 0, side: 'away' }
  ]);
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, true);
});

test('labels no goal when the next same-half goal is outside the horizon', () => {
  const result = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', half: 2, minute: 76, addedMinute: 0 }
  ]);
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, false);
});

test('does not mistake a first-half goal for a second-half future goal', () => {
  const result = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', half: 1, minute: 45, addedMinute: 2 }
  ]);
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, false);
});

test('handles stoppage-time clocks within the same half', () => {
  const result = labelFutureGoalWindow(
    { half: 1, minute: 45, addedMinute: 1 },
    [{ type: 'Goal', half: 1, minute: 45, addedMinute: 4 }]
  );
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, true);
});

test('excludes a goal in the exact snapshot minute because ordering is unknown', () => {
  const result = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', half: 2, minute: 70, addedMinute: 0 }
  ]);
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'goal_in_snapshot_minute_ambiguous');
});

test('excludes goal events with missing period or clock instead of guessing', () => {
  const missingPeriod = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', minute: 72 }
  ]);
  const missingClock = labelFutureGoalWindow(snapshot, [
    { type: 'Goal', half: 2 }
  ]);
  assert.equal(missingPeriod.eligible, false);
  assert.equal(missingClock.eligible, false);
});

test('ignores non-goal events and accepts normalized first/second-half labels', () => {
  const result = labelFutureGoalWindow(
    { half: '2H', minute: 70, addedMinute: 0 },
    [
      { type: 'YellowCard', minute: 71 },
      { event_type: 'Goal', period: { name: 'Second Half' }, minute: 73 }
    ]
  );
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, true);
});

test('accepts raw provider aliases for half and added-minute clocks', () => {
  const result = labelFutureGoalWindow(
    { half: 2, minute: 70, addedMinute: 0 },
    [{
      event_type: 'Goal',
      half_number: 2,
      minute: 73,
      minute_added: 2
    }]
  );
  assert.equal(result.eligible, true);
  assert.equal(result.outcome, true);
});


test('retrospective report uses only completed results with explicit event clocks and halves', () => {
  const report = buildGoalWindowShadowReport([
    { id: 'snap-a', matchId: 'match-a', predictionType: 'second_half_total', half: 2, minute: 70, addedMinute: 0 },
    { id: 'snap-b', matchId: 'match-a', predictionType: 'second_half_total', half: 2, minute: 80, addedMinute: 0 },
    { id: 'snap-c', matchId: 'match-b', predictionType: 'second_half_total', half: 2, minute: 70, addedMinute: 0 },
    { id: 'snap-d', matchId: 'match-c', predictionType: 'remaining_match', half: 3, minute: 70, addedMinute: 0 }
  ], [
    { matchId: 'match-a', eventsComplete: true, events: [{ type: 'Goal', half: 2, minute: 74, addedMinute: 0 }] },
    { matchId: 'match-b', eventsComplete: true, events: [{ type: 'Goal', minute: 72 }] }
  ]);

  assert.equal(report.mode, 'retrospective_events_and_score_snapshots_shadow');
  assert.equal(report.totalSnapshots, 3);
  assert.equal(report.eligibleSnapshots, 2);
  assert.equal(report.goalWithinWindow, 1);
  assert.equal(report.noGoalWithinWindow, 1);
  assert.equal(report.distinctMatches, 1);
  assert.equal(report.excluded.goal_event_clock_or_half_ambiguous, 1);
  assert.equal(report.byMarket.second_half_total.eligible, 2);
});


test('does not label a no-goal outcome from an unverified or empty event timeline', () => {
  const report = buildGoalWindowShadowReport([
    { id: 'snap-empty', matchId: 'empty', predictionType: 'second_half_total', half: 2, minute: 70 },
    { id: 'snap-partial', matchId: 'partial', predictionType: 'second_half_total', half: 2, minute: 70 }
  ], [
    { matchId: 'empty', events: [] },
    { matchId: 'partial', events: [{ type: 'YellowCard', half: 2, minute: 72 }] }
  ]);
  assert.equal(report.eligibleSnapshots, 0);
  assert.equal(report.noGoalWithinWindow, 0);
  assert.equal(report.excluded.event_timeline_not_verified_complete, 2);
});


test('counts an observed goal on a partial timeline but never infers a negative', () => {
  const report = buildGoalWindowShadowReport([
    { id: 'snap-goal', matchId: 'partial-goal', predictionType: 'second_half_total', half: 2, minute: 70 },
    { id: 'snap-no-goal', matchId: 'partial-no-goal', predictionType: 'second_half_total', half: 2, minute: 70 }
  ], [
    { matchId: 'partial-goal', eventsComplete: false, events: [{ type: 'Goal', half: 2, minute: 73 }] },
    { matchId: 'partial-no-goal', eventsComplete: false, events: [{ type: 'YellowCard', half: 2, minute: 72 }] }
  ]);
  assert.equal(report.eligibleSnapshots, 1);
  assert.equal(report.goalWithinWindow, 1);
  assert.equal(report.noGoalWithinWindow, 0);
  assert.equal(report.excluded.event_timeline_not_verified_complete, 1);
});

test('uses unchanged later live score snapshots to verify a no-goal five-minute window', () => {
  const start = {
    id: 'score-start', matchId: 'score-match', half: 2, minute: 70,
    addedMinute: 0, score: '1-0', createdAt: '2026-01-01T12:00:00.000Z'
  };
  const followup = {
    id: 'score-followup', matchId: 'score-match', half: 2, minute: 75,
    addedMinute: 0, score: '1-0', createdAt: '2026-01-01T12:05:00.000Z'
  };
  const label = labelFromScoreSnapshots(start, [start, followup], 5);
  assert.equal(label.eligible, true);
  assert.equal(label.outcome, false);
  assert.equal(label.source, 'observed_score_snapshots');
});

test('uses a score increase observed inside the horizon as a positive label', () => {
  const start = {
    id: 'score-start', matchId: 'score-match', half: 2, minute: 70,
    score: '0-0', createdAt: '2026-01-01T12:00:00.000Z'
  };
  const followup = {
    id: 'score-followup', matchId: 'score-match', half: 2, minute: 74,
    score: '0-1', createdAt: '2026-01-01T12:04:00.000Z'
  };
  const label = labelFromScoreSnapshots(start, [start, followup], 5);
  assert.equal(label.eligible, true);
  assert.equal(label.outcome, true);
});

test('does not infer a five-minute goal when score first changes after the horizon', () => {
  const start = {
    id: 'score-start', matchId: 'score-match', half: 2, minute: 70,
    score: '0-0', createdAt: '2026-01-01T12:00:00.000Z'
  };
  const followup = {
    id: 'score-followup', matchId: 'score-match', half: 2, minute: 76,
    score: '1-0', createdAt: '2026-01-01T12:06:00.000Z'
  };
  const label = labelFromScoreSnapshots(start, [start, followup], 5);
  assert.equal(label.eligible, false);
  assert.equal(label.reason, 'score_change_after_horizon_ambiguous');
});

test('rejects conflicting same-minute score snapshots and score corrections', () => {
  const start = {
    id: 'score-start', matchId: 'score-match', half: 2, minute: 70,
    score: '0-0', createdAt: '2026-01-01T12:00:00.000Z'
  };
  const first = {
    id: 'score-a', matchId: 'score-match', half: 2, minute: 75,
    score: '0-0', createdAt: '2026-01-01T12:05:00.000Z'
  };
  const conflict = {
    id: 'score-b', matchId: 'score-match', half: 2, minute: 75,
    score: '1-0', createdAt: '2026-01-01T12:05:01.000Z'
  };
  assert.equal(
    labelFromScoreSnapshots(start, [start, first, conflict], 5).reason,
    'conflicting_score_snapshots'
  );
  const correction = { ...conflict, id: 'score-correction', minute: 74, score: '0-0' };
  assert.equal(
    labelFromScoreSnapshots({ ...start, score: '1-0' }, [start, correction], 5).reason,
    'score_correction_ambiguous'
  );
});

test('retrospective report uses live score snapshots when event completeness is unknown', () => {
  const start = {
    id: 'score-report-start', matchId: 'score-report', predictionType: 'second_half_total',
    half: 2, minute: 70, score: '0-0', createdAt: '2026-01-01T12:00:00.000Z'
  };
  const followup = {
    id: 'score-report-followup', matchId: 'score-report', predictionType: 'second_half_total',
    half: 2, minute: 75, score: '0-0', createdAt: '2026-01-01T12:05:00.000Z'
  };
  const report = buildGoalWindowShadowReport([start, followup], [
    { matchId: 'score-report', finishedAt: '2026-01-01T12:10:00.000Z', events: [], eventsComplete: false }
  ]);
  assert.equal(report.eligibleSnapshots, 1);
  assert.equal(report.noGoalWithinWindow, 1);
  assert.equal(report.excluded.event_timeline_not_verified_complete || 0, 0);
});

test('rejects invalid snapshot clocks and invalid horizons', () => {
  assert.equal(
    labelFutureGoalWindow({ half: 2, minute: 'unknown' }, []).eligible,
    false
  );
  assert.equal(labelFutureGoalWindow(snapshot, [], 0).reason, 'invalid_horizon');
});


test('retrospective report separates real xG-present and xG-missing samples', () => {
  const report = buildGoalWindowShadowReport([
    {
      id: 'snap-xg-present', matchId: 'xg-present',
      predictionType: 'second_half_total', half: 2, minute: 70,
      modelFeatures: { metrics: { xg: 0.84 }, shadow: { shotXg: { total: 1.2 } } }
    },
    {
      id: 'snap-xg-missing', matchId: 'xg-missing',
      predictionType: 'second_half_total', half: 2, minute: 70,
      modelFeatures: { metrics: { shots: 8 }, shadow: { shotXg: { total: 0.7 } } }
    }
  ], [
    { matchId: 'xg-present', eventsComplete: true, events: [{ type: 'Goal', half: 2, minute: 73 }] },
    { matchId: 'xg-missing', eventsComplete: true, events: [{ type: 'YellowCard', half: 2, minute: 72 }] }
  ]);

  assert.equal(report.byXgAvailability.xg_present.eligible, 1);
  assert.equal(report.byXgAvailability.xg_present.goalWithinWindow, 1);
  assert.equal(report.byXgAvailability.xg_missing.eligible, 1);
  assert.equal(report.byXgAvailability.xg_missing.noGoalWithinWindow, 1);
});


test('treats an explicit zero xG metric as available rather than missing', () => {
  const report = buildGoalWindowShadowReport([
    {
      id: 'snap-zero-xg', matchId: 'zero-xg',
      predictionType: 'second_half_total', half: 2, minute: 70,
      modelFeatures: { metrics: { xg: 0 }, shadow: { shotXg: { total: 0.6 } } }
    }
  ], [
    { matchId: 'zero-xg', eventsComplete: true, events: [{ type: 'Goal', half: 2, minute: 73 }] }
  ]);

  assert.equal(report.byXgAvailability.xg_present.eligible, 1);
  assert.equal(report.byXgAvailability.xg_missing.eligible, 0);
});



test('does not score remaining-half probability as a five-minute forecast', () => {
  const report = buildGoalWindowShadowReport([
    {
      id: 'snap-wrong-horizon', matchId: 'wrong-horizon',
      predictionType: 'second_half_total', half: 2, minute: 70,
      probability: 99,
      goalWindowForecast: { horizonMinutes: 10, probability: 99 }
    }
  ], [
    { matchId: 'wrong-horizon', events: [{ type: 'Goal', half: 2, minute: 73 }] }
  ]);

  assert.equal(report.eligibleSnapshots, 1);
  assert.equal(report.probabilityScoring.eligibleSnapshots, 1);
  assert.equal(report.probabilityScoring.scoredSnapshots, 0);
  assert.equal(report.probabilityScoring.mismatchedHorizonSnapshots, 1);
  assert.equal(report.probabilityScoring.missingForecastSnapshots, 0);
  assert.equal(report.probabilityScoring.brierScore, null);
});


test('reports eligible outcomes without an explicit short-window forecast', () => {
  const report = buildGoalWindowShadowReport([
    {
      id: 'snap-no-window-forecast', matchId: 'no-window-forecast',
      predictionType: 'second_half_total', half: 2, minute: 70,
      probability: 92
    }
  ], [
    { matchId: 'no-window-forecast', eventsComplete: true, events: [{ type: 'Goal', half: 2, minute: 73 }] }
  ]);

  assert.equal(report.eligibleSnapshots, 1);
  assert.equal(report.probabilityScoring.eligibleSnapshots, 1);
  assert.equal(report.probabilityScoring.missingForecastSnapshots, 1);
  assert.equal(report.probabilityScoring.scoredSnapshots, 0);
  assert.equal(report.probabilityScoring.brierScore, null);
});

test('scores stored forecast probabilities with Brier score for verified outcomes', () => {
  const report = buildGoalWindowShadowReport([
    {
      id: 'snap-positive-score', matchId: 'score-positive',
      predictionType: 'second_half_total', half: 2, minute: 70,
      probability: 99,
      goalWindowForecast: { horizonMinutes: 5, probability: 80 },
      modelFeatures: { metrics: { xg: 0.7 } }
    },
    {
      id: 'snap-negative-score', matchId: 'score-negative',
      predictionType: 'second_half_total', half: 2, minute: 70,
      probability: 1,
      goalWindowForecast: { horizonMinutes: 5, probability: 20 },
      modelFeatures: { metrics: {} }
    }
  ], [
    { matchId: 'score-positive', events: [{ type: 'Goal', half: 2, minute: 73 }] },
    { matchId: 'score-negative', eventsComplete: true, events: [{ type: 'YellowCard', half: 2, minute: 72 }] }
  ]);

  assert.equal(report.probabilityScoring.scoredSnapshots, 2);
  assert.ok(Math.abs(report.probabilityScoring.brierScore - 0.04) < 1e-9);
  assert.ok(Math.abs(report.byXgAvailability.xg_present.brierScore - 0.04) < 1e-9);
  assert.ok(Math.abs(report.byXgAvailability.xg_missing.brierScore - 0.04) < 1e-9);
});


test('five-minute shadow evaluator splits by match and keeps remaining-match probability out', () => {
  const { evaluateGoalWindowShadow } = require('./prediction-ensemble-backtest');
  const observations = [];
  const results = [];
  for (let index = 0; index < 60; index += 1) {
    const matchId = 'window-match-' + index;
    const createdAt = new Date(Date.UTC(2026, 0, 1 + index, 12)).toISOString();
    const finishedAt = new Date(Date.UTC(2026, 0, 1 + index, 14)).toISOString();
    const outcome = index % 2 === 0;
    observations.push({
      id: matchId + ':snapshot',
      matchId,
      predictionType: 'second_half_total',
      half: 2,
      minute: 60,
      addedMinute: 0,
      score: '0-0',
      createdAt,
      modelFeatures: {
        schemaVersion: 1,
        metrics: {
          xg: index % 3 === 0 ? 0.7 : 0.2,
          xgHome: index % 3 === 0 ? 0.4 : 0.1,
          xgAway: index % 3 === 0 ? 0.3 : 0.1,
          shots: 8 + (index % 4),
          shotsOnTarget: 3 + (index % 2),
          dangerousAttacks: 20 + index,
          attacks: 40 + index,
          possessionHome: 55
        }
      }
    });
    // A second same-match snapshot must not double-weight this fixture.
    observations.push({
      ...observations[observations.length - 1],
      id: matchId + ':snapshot-copy',
      createdAt: new Date(Date.parse(createdAt) + 1000).toISOString()
    });
    results.push({
      matchId,
      finishedAt,
      eventsComplete: true,
      events: outcome
        ? [{ type: 'Goal', half: 2, minute: 63, addedMinute: 0 }]
        : []
    });
  }

  const report = evaluateGoalWindowShadow(observations, results, {
    minimumTrainMatches: 30,
    minimumTestMatches: 15,
    iterations: 200
  });
  const market = report.byMarket.second_half_total;
  assert.equal(report.livePredictionChanged, false);
  assert.equal(report.mode, 'five_minute_goal_window_chronological_shadow');
  assert.equal(market.available, true);
  assert.equal(market.eligibleSnapshots, 120);
  assert.equal(market.selectedIndependentSnapshots, 60);
  assert.equal(market.repeatedSnapshotsExcluded, 60);
  assert.equal(market.trainMatches, 42);
  assert.equal(market.testMatches, 18);
  assert.equal(market.fullFeatureModel.count, 18);
  assert.equal(market.xglessModel.count, 18);
  assert.ok(!market.xglessIncludedFeatures.includes('xgRate'));
  assert.ok(!market.xglessIncludedFeatures.includes('xgRateMissing'));
  assert.ok(!market.xglessIncludedFeatures.includes('xgPerShot'));
  assert.ok(!market.xglessIncludedFeatures.includes('teamPressureXgRate'));
  assert.ok(!market.xglessIncludedFeatures.includes('teamPressureXgRateMissing'));
  assert.ok(market.xglessIncludedFeatures.includes('teamPressureShotsRate'));
});

test('five-minute shadow evaluator refuses to train without enough independent matches', () => {
  const { evaluateGoalWindowShadow } = require('./prediction-ensemble-backtest');
  const observations = [{
    id: 'one-snapshot',
    matchId: 'one-match',
    predictionType: 'second_half_total',
    half: 2,
    minute: 60,
    addedMinute: 0,
    score: '0-0',
    createdAt: '2026-01-01T12:00:00.000Z',
    modelFeatures: { schemaVersion: 1, metrics: { shots: 4, shotsOnTarget: 1 } }
  }];
  const results = [{
    matchId: 'one-match',
    finishedAt: '2026-01-01T14:00:00.000Z',
    eventsComplete: true,
    events: []
  }];
  const report = evaluateGoalWindowShadow(observations, results);
  assert.equal(report.byMarket.second_half_total.available, false);
  assert.equal(report.byMarket.second_half_total.trainMatches, 0);
});
