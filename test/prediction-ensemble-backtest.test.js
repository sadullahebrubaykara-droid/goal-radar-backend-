'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildFeatureVector,
  evaluateChronologicalEnsemble,
  evaluateXglessShadow,
  evaluateLiveDecisionPoints,
  scoreProbabilities
} = require('../prediction-ensemble-backtest');

function trainingRow(index, overrides = {}) {
  const strong = index % 4 < 2;
  const xg = strong ? 1.7 : 0.15;
  const createdAt = new Date(Date.UTC(2026, 0, 1) + index * 86400000).toISOString();
  const resolvedAt = new Date(Date.parse(createdAt) + 3600000).toISOString();
  return {
    id: 'row-' + index,
    matchId: 'match-' + index,
    predictionType: 'first_half_home',
    half: 1,
    minute: 32,
    addedMinute: 0,
    score: '0-0',
    probability: 50,
    outcome: strong,
    resolved: true,
    createdAt,
    resolvedAt,
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: xg,
        shotsOnTargetHome: strong ? 5 : 0,
        shotsHome: strong ? 9 : 1,
        dangerousAttacksHome: strong ? 35 : 5,
        attacksHome: strong ? 60 : 15,
        possessionHome: strong ? 65 : 35,
        bigChancesHome: strong ? 2 : 0,
        cornersHome: strong ? 6 : 0,
        redCardsAway: 0,
        yellowCardsAway: 1
      },
      liveModelProbability: 50,
      historicalProbability: null
    },
    ...overrides
  };
}

test('xG-less shadow model excludes the xG-derived team-pressure feature', () => {
  const makeRows = pressureFor => Array.from({ length: 60 }, (_, index) => {
    const base = trainingRow(index);
    return {
      ...base,
      modelFeatures: {
        ...base.modelFeatures,
        shadow: {
          teamPressureShadow: {
            home: { perFiveMinutes: { xg: pressureFor(index) } },
            away: { perFiveMinutes: { xg: 0 } }
          }
        }
      }
    };
  });
  const positivePressure = evaluateXglessShadow(
    makeRows(index => index % 4 < 2 ? 8 : 0.1),
    { marketTypes: ['first_half_home'], minimumTrainMatches: 30, minimumTestMatches: 15 }
  );
  const reversedPressure = evaluateXglessShadow(
    makeRows(index => index % 4 < 2 ? 0.1 : 8),
    { marketTypes: ['first_half_home'], minimumTrainMatches: 30, minimumTestMatches: 15 }
  );
  assert.ok(positivePressure.excludedFeatures.includes('teamPressureXgRate'));
  assert.ok(positivePressure.excludedFeatures.includes('teamPressureXgRateMissing'));
  assert.deepEqual(
    positivePressure.byMarket.first_half_home.xglessCandidate,
    reversedPressure.byMarket.first_half_home.xglessCandidate
  );
});


test('actual xG-missing fixtures receive a separate chronological xG-less evaluation', () => {
  const rows = Array.from({ length: 60 }, (_, index) => {
    const base = trainingRow(index);
    const metrics = { ...base.modelFeatures.metrics };
    delete metrics.xgHome;
    delete metrics.xgAway;
    delete metrics.xg;
    return {
      ...base,
      modelFeatures: { ...base.modelFeatures, metrics }
    };
  });
  const report = evaluateXglessShadow(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const cohort = report.byMarket.first_half_home.xgMissingCohort;
  assert.equal(cohort.mode, 'actual_xg_missing_cohort');
  assert.equal(cohort.sampleMatches, 60);
  assert.equal(cohort.trainMatches, 42);
  assert.equal(cohort.testMatches, 18);
  assert.equal(cohort.available, true);
  assert.ok(Number.isFinite(cohort.xglessCandidate.brier));
  assert.ok(Number.isFinite(cohort.trainingPositiveRateBaseline.brier));
});


test('total-market possession edge uses home share, not additive possession total', () => {
  const row = trainingRow(0, {
    predictionType: 'first_half_total',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { possession: 100, possessionHome: 60, possessionAway: 40 },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  assert.equal(vector[5], 0.2);
});

test('total-market possession remains missing when only a synthetic 100 percent total exists', () => {
  const row = trainingRow(0, {
    predictionType: 'first_half_total',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { possession: 100 },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  assert.equal(vector[names.indexOf('possessionEdge')], 0);
  assert.equal(vector[names.indexOf('possessionEdgeMissing')], 1);
});

test('feature vector keeps the home team attack signals separate', () => {
  const vector = buildFeatureVector(trainingRow(0));
  assert.ok(vector);
  assert.ok(vector[0] > 0);
  assert.equal(vector[0], 1.7 * 45 / 32);
});

test('group ablation reports held-out impact without treating coefficients as fixed weights', () => {
  const rows = Array.from({ length: 180 }, (_, index) => trainingRow(index));
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.ok(Array.isArray(market.ablationImpact));
  assert.ok(market.ablationImpact.some(item => item.group === 'six_live_factors'));
  assert.ok(market.ablationImpact.some(item => item.group === 'goal_threat_conditions'));
  for (const item of market.ablationImpact) {
    assert.ok(Number.isFinite(item.brierDeltaWhenRemoved));
    assert.ok(Number.isFinite(item.logLossDeltaWhenRemoved));
  }
  const shares = market.relativeSignalShares;
  assert.ok(shares.every(item => item.positiveBrierImpactSharePercent >= 0));
  assert.ok(shares.reduce((sum, item) => sum + item.positiveBrierImpactSharePercent, 0) <= 100.1);
});

test('backtest reports probability calibration bins and aggregate calibration error', () => {
  const metrics = scoreProbabilities(
    [0.1, 0.2, 0.8, 0.9],
    [0, 0, 1, 0]
  );
  assert.equal(metrics.count, 4);
  assert.equal(metrics.meanPredictedProbability, 0.5);
  assert.equal(metrics.observedRate, 0.25);
  assert.ok(metrics.expectedCalibrationError > 0);
  assert.equal(metrics.calibrationBins.length, 4);
  assert.equal(metrics.falsePositiveCount, 1);
  assert.equal(metrics.falseDiscoveryRate, 0.5);
  assert.equal(metrics.precision, 0.5);
  assert.equal(metrics.actualPositiveCount, 1);
  assert.ok(metrics.calibrationBins.every(bin =>
    bin.count > 0 && bin.meanPredicted >= 0 && bin.meanPredicted <= 1 &&
    bin.observedRate >= 0 && bin.observedRate <= 1
  ));
});

test('away-market diagnostics keep false positives and missed goals separate', () => {
  const metrics = scoreProbabilities(
    [0.7, 0.8, 0.2, 0.3],
    [0, 1, 1, 0]
  );

  assert.equal(metrics.count, 4);
  assert.equal(metrics.truePositiveCount, 1);
  assert.equal(metrics.falsePositiveCount, 1);
  assert.equal(metrics.falseNegativeCount, 1);
  assert.equal(metrics.trueNegativeCount, 1);
  assert.equal(metrics.precision, 0.5);
  assert.equal(metrics.recall, 0.5);
  assert.equal(metrics.falseDiscoveryRate, 0.5);
  assert.equal(metrics.falsePositiveRate, 0.5);
  assert.deepEqual(metrics.thresholdDiagnostics.map(item => item.threshold),
    [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95]);
  const atHalf = metrics.thresholdDiagnostics.find(item => item.threshold === 0.5);
  assert.equal(atHalf.truePositiveCount, 1);
  assert.equal(atHalf.falsePositiveCount, 1);
  assert.equal(atHalf.falseNegativeCount, 1);
  assert.equal(atHalf.trueNegativeCount, 1);
  assert.equal(atHalf.recall, 0.5);
  assert.equal(atHalf.falseDiscoveryRate, 0.5);
  const conservative = metrics.thresholdDiagnostics.find(item => item.threshold === 0.8);
  assert.equal(conservative.truePositiveCount, 1);
  assert.equal(conservative.falsePositiveCount, 0);
  assert.equal(conservative.recall, 0.5);
});

test('all-negative predictions expose class imbalance instead of implying strong accuracy', () => {
  const metrics = scoreProbabilities(
    [0.02, 0.03, 0.08, 0.12],
    [0, 0, 0, 0]
  );
  assert.equal(metrics.accuracy, 100);
  assert.equal(metrics.actualPositiveCount, 0);
  assert.equal(metrics.actualNegativeCount, 4);
  assert.equal(metrics.predictedPositiveCount, 0);
  assert.equal(metrics.balancedAccuracy, null);
  assert.equal(metrics.majorityClassBaselineAccuracy, 1);
  assert.equal(metrics.accuracyLiftVsMajorityBaseline, 0);
  assert.equal(metrics.classImbalanceWarning, true);
  assert.equal(metrics.positiveClassRate, 0);
});

test('missing contextual statistics are distinguished from genuine zero values', () => {
  const row = trainingRow(4, {
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: 0, shotsOnTargetHome: 0, shotsHome: 0,
        dangerousAttacksHome: 0, attacksHome: 0, possessionHome: 50,
        bigChancesHome: null, cornersHome: 0,
        savesHome: null, savesAway: 0, foulsHome: null, foulsAway: 0
      },
      liveModelProbability: 50,
      historicalProbability: null,
      momentumAdjustment: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('cornerRate'), 0);
  assert.equal(value('cornerRateMissing'), 0);
  assert.equal(value('bigChanceRate'), 0);
  assert.equal(value('bigChanceRateMissing'), 1);
  assert.equal(value('ownSavesRateMissing'), 1);
  assert.equal(value('opponentSavesRateMissing'), 0);
  assert.equal(value('ownFoulsRateMissing'), 1);
  assert.equal(value('opponentFoulsRateMissing'), 0);
  assert.equal(value('historicalProbabilityMissing'), 1);
  assert.equal(value('momentumAdjustmentMissing'), 1);
});

test('opponent saves and fouls are retained as separate defensive-context features', () => {
  const row = trainingRow(0, {
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: 0.8, shotsOnTargetHome: 4, shotsHome: 8,
        dangerousAttacksHome: 24, attacksHome: 50, possessionHome: 55,
        savesHome: 1, savesAway: 5, foulsHome: 7, foulsAway: 14
      },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  assert.ok(vector);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('ownSavesRate'), 1 * 45 / 32);
  assert.equal(value('opponentSavesRate'), 5 * 45 / 32);
  assert.equal(value('ownFoulsRate'), 7 * 45 / 32);
  assert.equal(value('opponentFoulsRate'), 14 * 45 / 32);
});

test('away-team feature vector uses away attack and home defensive signals', () => {
  const row = trainingRow(0, {
    predictionType: 'first_half_away',
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: 1.4, xgAway: 0.6,
        shotsOnTargetHome: 6, shotsOnTargetAway: 2,
        shotsHome: 10, shotsAway: 4,
        dangerousAttacksHome: 40, dangerousAttacksAway: 18,
        attacksHome: 70, attacksAway: 30,
        possessionHome: 60, possessionAway: 40,
        bigChancesHome: 3, bigChancesAway: 1,
        cornersHome: 7, cornersAway: 2,
        savesHome: 1, savesAway: 4,
        foulsHome: 12, foulsAway: 8
      },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('xgRate'), 0.6 * 45 / 32);
  assert.equal(value('shotsOnTargetRate'), 2 * 45 / 32);
  assert.equal(value('shotsRate'), 4 * 45 / 32);
  assert.equal(value('dangerousAttacksRate'), 18 * 45 / 32);
  assert.equal(value('attacksRate'), 30 * 45 / 32);
  assert.equal(value('possessionEdge'), 0.4);
  assert.equal(value('bigChanceRate'), 1 * 45 / 32);
  assert.equal(value('cornerRate'), 2 * 45 / 32);
  assert.equal(value('ownSavesRate'), 4 * 45 / 32);
  assert.equal(value('opponentSavesRate'), 1 * 45 / 32);
  assert.equal(value('ownFoulsRate'), 8 * 45 / 32);
  assert.equal(value('opponentFoulsRate'), 12 * 45 / 32);
});

test('period clock treats stoppage time as full minutes and second half separately', () => {
  const firstHalf = buildFeatureVector(trainingRow(1, {
    minute: 45, addedMinute: 2
  }));
  const secondHalf = buildFeatureVector(trainingRow(2, {
    predictionType: 'second_half_home',
    half: 2,
    minute: 60,
    addedMinute: 0
  }));
  const secondHalfStoppage = buildFeatureVector(trainingRow(4, {
    predictionType: 'second_half_home',
    half: 2,
    minute: 90,
    addedMinute: 4
  }));
  const remainingMatch = buildFeatureVector(trainingRow(3, {
    predictionType: 'remaining_match',
    half: 2,
    minute: 60,
    addedMinute: 0
  }));
  // Six live factors + six missing flags precede the elapsed-ratio feature.
  assert.ok(Math.abs(firstHalf[22] - 1) < 1e-9);
  assert.ok(Math.abs(secondHalf[22] - (15 / 47)) < 1e-9);
  assert.ok(Math.abs(secondHalfStoppage[22] - 1) < 1e-9);
  assert.ok(Math.abs(remainingMatch[22] - (60 / 92)) < 1e-9);
});

test('chronological backtest separates matches and never changes live output', () => {
  const history = [];
  for (let index = 0; index < 240; index += 1) {
    const row = trainingRow(index);
    history.push(row);
    // A duplicate snapshot from the same fixture must not count as a second match.
    if (index === 0) {
      history.push({
        ...row,
        id: 'duplicate-older',
        probability: 99,
        createdAt: new Date(Date.parse(row.createdAt) - 1000).toISOString()
      });
    }
  }
  const result = evaluateChronologicalEnsemble(history, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 100,
    minimumTestMatches: 30
  });
  const market = result.byMarket.first_half_home;
  assert.equal(result.liveModelChanged, false);
  assert.equal(result.deploymentEligible, false);
  assert.equal(market.available, true);
  assert.equal(market.sampleMatches, 240);
  assert.equal(market.historyRows, 241);
  assert.equal(market.resolvedRows, 241);
  assert.equal(market.featureRows, 241);
  assert.equal(market.excludedMissingFeatures, 0);
  assert.equal(market.trainMatches + market.testMatches + market.purgedTrainMatches, 240);
  assert.ok(Date.parse(market.testFrom) > Date.parse(market.trainThrough));
  assert.ok(Date.parse(market.testFrom) > Date.parse(market.trainingOutcomeKnownThrough));
  assert.equal(market.learnedSignals.count, market.testMatches);
  assert.ok(market.leadingSignals.some(item => item.signal === 'xgRate'));
  assert.ok(market.relativeSignalShares.some(item => item.group === 'six_live_factors'));
  assert.ok(Array.isArray(market.ablationImpact));
  assert.ok(market.ablationImpact.some(item => item.group === 'six_live_factors'));
  assert.ok(market.ablationImpact.every(item =>
    Number.isFinite(item.brierDeltaWhenRemoved) &&
    Number.isFinite(item.logLossDeltaWhenRemoved)
  ));
  const shareTotal = market.relativeSignalShares.reduce((sum, item) =>
    sum + item.positiveBrierImpactSharePercent, 0);
  assert.ok(shareTotal >= 0 && shareTotal <= 100.1);
});

test('backtest selects the first available decision snapshot, not the terminal-minute snapshot', () => {
  const rows = Array.from({ length: 180 }, (_, index) => trainingRow(index));
  const targetIndex = 150;
  rows[targetIndex] = {
    ...rows[targetIndex],
    modelFeatures: {
      ...rows[targetIndex].modelFeatures,
      liveModelProbability: 10
    }
  };
  rows.push({
    ...rows[targetIndex],
    id: 'later-terminal-snapshot',
    createdAt: new Date(Date.parse(rows[targetIndex].createdAt) + 60000).toISOString(),
    modelFeatures: {
      ...rows[targetIndex].modelFeatures,
      liveModelProbability: 90
    }
  });
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  assert.equal(result.byMarket.first_half_home.available, true);
  assert.equal(result.byMarket.first_half_home.testMatches, 55);
  // Match 150 is a negative outcome. The first 10% forecast is retained;
  // the later 90% terminal snapshot must not replace it.
  assert.equal(result.byMarket.first_half_home.liveModel.brier, 0.2456);
});

test('training rows are purged when their outcomes were not known at test start', () => {
  const rows = Array.from({ length: 180 }, (_, index) => trainingRow(index));
  const cutoffIndex = Math.floor(rows.length * 0.7);
  const testStart = Date.parse(rows[cutoffIndex].createdAt);
  // This early forecast resolves after the first held-out forecast exists.
  rows[0] = {
    ...rows[0],
    resolvedAt: new Date(testStart + 3600000).toISOString()
  };
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.equal(market.purgedTrainMatches, 1);
  assert.ok(Date.parse(market.trainingOutcomeKnownThrough) < Date.parse(market.testFrom));
});

test('live, learned and historical methods are compared on identical historical-coverage matches', () => {
  const rows = Array.from({ length: 180 }, (_, index) => {
    const row = trainingRow(index);
    const hasHistorical = index % 3 !== 0;
    return {
      ...row,
      modelFeatures: {
        ...row.modelFeatures,
        liveModelProbability: 50,
        historicalProbability: hasHistorical ? (row.outcome ? 70 : 30) : null,
        historicalSampleCount: hasHistorical ? 40 : 0
      }
    };
  });
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.ok(market.historicalCoverageMatches > 0);
  assert.equal(market.historicalReference.count, market.historicalCoverageMatches);
  assert.equal(market.liveOnHistoricalSample.count, market.historicalCoverageMatches);
  assert.equal(market.learnedOnHistoricalSample.count, market.historicalCoverageMatches);
  assert.equal(typeof market.historicalBeatsLiveBrierOnSameMatches, 'boolean');
  assert.equal(typeof market.learnedBeatsLiveBrierOnHistoricalMatches, 'boolean');
});

test('fixed-minute diagnostics select one latest eligible forecast per match without future snapshots', () => {
  const base = trainingRow(0, {
    predictionType: 'first_half_home',
    minute: 15,
    probability: 70,
    outcome: true
  });
  const rows = [
    { ...base, id: 'early', minute: 14, probability: 20,
      createdAt: '2026-01-01T00:14:00.000Z' },
    { ...base, id: 'near', minute: 15, probability: 40,
      modelFeatures: { liveModelProbability: 70 },
      createdAt: '2026-01-01T00:15:00.000Z' },
    { ...base, id: 'future', minute: 16, probability: 99,
      createdAt: '2026-01-01T00:16:00.000Z' }
  ];
  const result = evaluateLiveDecisionPoints(rows, {
    marketTypes: ['first_half_home'],
    points: [15],
    minimumMatches: 1
  });
  const point = result.byMarket.first_half_home['15'];
  assert.equal(point.sampleMatches, 1);
  assert.equal(point.liveModel.count, 1);
  assert.equal(point.liveModel.meanPredictedProbability, 0.7);
});

test('threshold diagnostics stay finite when a sample contains only one outcome class', () => {
  const metrics = scoreProbabilities([0.2, 0.8, 0.6], [1, 1, 1]);
  assert.equal(metrics.classImbalanceWarning, true);
  assert.equal(metrics.balancedAccuracy, null);
  assert.equal(metrics.falsePositiveRate, null);
  for (const item of metrics.thresholdDiagnostics) {
    assert.equal(item.truePositiveCount + item.falseNegativeCount, 3);
    assert.equal(item.falsePositiveCount + item.trueNegativeCount, 0);
    assert.equal(item.balancedAccuracy, null);
    assert.equal(item.falsePositiveRate, null);
    assert.ok(Number.isFinite(item.recall));
    assert.ok(item.precision == null || Number.isFinite(item.precision));
  }
});

test('fixed-minute away diagnostics expose the full probability-threshold sweep', () => {
  const rows = [
    trainingRow(0, {
      id: 'away-threshold-a', matchId: 'away-threshold-a',
      predictionType: 'first_half_away', minute: 15,
      probability: 80, outcome: true,
      modelFeatures: { liveModelProbability: 80 }
    }),
    trainingRow(1, {
      id: 'away-threshold-b', matchId: 'away-threshold-b',
      predictionType: 'first_half_away', minute: 15,
      probability: 40, outcome: false,
      modelFeatures: { liveModelProbability: 40 }
    }),
    trainingRow(2, {
      id: 'away-threshold-c', matchId: 'away-threshold-c',
      predictionType: 'first_half_away', minute: 15,
      probability: 20, outcome: true,
      modelFeatures: { liveModelProbability: 20 }
    })
  ];
  const result = evaluateLiveDecisionPoints(rows, {
    marketTypes: ['first_half_away'],
    points: [15],
    minimumMatches: 1
  });
  const metrics = result.byMarket.first_half_away['15'].liveModel;
  assert.deepEqual(metrics.thresholdDiagnostics.map(item => item.threshold),
    [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95]);
  const low = metrics.thresholdDiagnostics.find(item => item.threshold === 0.3);
  const high = metrics.thresholdDiagnostics.find(item => item.threshold === 0.7);
  assert.ok(low.truePositiveCount + low.falsePositiveCount >=
    high.truePositiveCount + high.falsePositiveCount);
  for (const item of metrics.thresholdDiagnostics) {
    assert.equal(item.truePositiveCount + item.falseNegativeCount, 2);
    assert.equal(item.falsePositiveCount + item.trueNegativeCount, 1);
  }
});

test('fixed-minute diagnostics exclude stoppage time that falls after the target minute', () => {
  const row = trainingRow(0, {
    predictionType: 'first_half_home',
    minute: 39,
    addedMinute: 4,
    probability: 70
  });
  const result = evaluateLiveDecisionPoints([row], {
    marketTypes: ['first_half_home'],
    points: [40],
    minimumMatches: 1
  });
  assert.equal(result.byMarket.first_half_home['40'].sampleMatches, 0);
  assert.equal(result.byMarket.first_half_home['40'].available, false);
});

test('fixed-minute diagnostics abstain when the nearest prior snapshot is stale', () => {
  const row = trainingRow(0, {
    predictionType: 'second_half_away',
    minute: 60,
    probability: 50
  });
  const result = evaluateLiveDecisionPoints([row], {
    marketTypes: ['second_half_away'],
    points: [70],
    minimumMatches: 1
  });
  assert.equal(result.byMarket.second_half_away['70'].available, false);
  assert.equal(result.byMarket.second_half_away['70'].sampleMatches, 0);
});

test('insufficient historical matches abstain instead of publishing coefficients', () => {
  const result = evaluateChronologicalEnsemble(
    Array.from({ length: 50 }, (_, index) => trainingRow(index)),
    { marketTypes: ['first_half_home'] }
  );
  assert.equal(result.byMarket.first_half_home.available, false);
  assert.match(result.byMarket.first_half_home.reason, /yetersiz/);
});


test('fixed-minute diagnostics reject negative elapsed match minutes', () => {
  const valid = trainingRow(0, {
    predictionType: 'first_half_home',
    minute: 15,
    probability: 65,
    outcome: true,
    modelFeatures: { liveModelProbability: 65 }
  });
  const invalid = {
    ...valid,
    id: 'negative-minute',
    matchId: 'negative-minute-match',
    minute: -1,
    addedMinute: 0
  };
  const result = evaluateLiveDecisionPoints([valid, invalid], {
    marketTypes: ['first_half_home'],
    points: [15],
    minimumMatches: 1
  });
  const point = result.byMarket.first_half_home['15'];
  assert.equal(point.sampleMatches, 1);
  assert.equal(point.liveModel.count, 1);
});


test('fixed-minute diagnostics reject missing or blank minute values', () => {
  const valid = trainingRow(0, {
    predictionType: 'first_half_home',
    minute: 15,
    probability: 65,
    outcome: true,
    modelFeatures: { liveModelProbability: 65 }
  });
  const missing = { ...valid, id: 'missing-minute', matchId: 'missing-minute', minute: null };
  const blank = { ...valid, id: 'blank-minute', matchId: 'blank-minute', minute: '' };
  const result = evaluateLiveDecisionPoints([valid, missing, blank], {
    marketTypes: ['first_half_home'],
    points: [15],
    minimumMatches: 1
  });
  const point = result.byMarket.first_half_home['15'];
  assert.equal(point.sampleMatches, 1);
  assert.equal(point.liveModel.count, 1);
});


test('fixed-minute diagnostics deduplicate snapshots and score home and away markets independently', () => {
  const homeEarly = trainingRow(0, {
    id: 'home-early',
    matchId: 'home-match-a',
    predictionType: 'first_half_home',
    minute: 14,
    probability: 20,
    outcome: false,
    modelFeatures: { liveModelProbability: 20 }
  });
  const homeLatest = {
    ...homeEarly,
    id: 'home-latest',
    minute: 15,
    probability: 80,
    outcome: true,
    createdAt: '2026-01-01T00:15:00.000Z',
    modelFeatures: { liveModelProbability: 80 }
  };
  const homeOther = trainingRow(1, {
    id: 'home-other',
    matchId: 'home-match-b',
    predictionType: 'first_half_home',
    minute: 15,
    probability: 60,
    outcome: false,
    modelFeatures: { liveModelProbability: 60 }
  });
  const awayA = trainingRow(2, {
    id: 'away-a',
    matchId: 'away-match-a',
    predictionType: 'first_half_away',
    minute: 15,
    probability: 40,
    outcome: true,
    modelFeatures: { liveModelProbability: 40 }
  });
  const awayB = trainingRow(3, {
    id: 'away-b',
    matchId: 'away-match-b',
    predictionType: 'first_half_away',
    minute: 15,
    probability: 20,
    outcome: false,
    modelFeatures: { liveModelProbability: 20 }
  });

  const result = evaluateLiveDecisionPoints(
    [homeEarly, homeLatest, homeOther, awayA, awayB],
    {
      marketTypes: ['first_half_home', 'first_half_away'],
      points: [15],
      minimumMatches: 1
    }
  );

  const home = result.byMarket.first_half_home['15'];
  const away = result.byMarket.first_half_away['15'];
  assert.equal(home.sampleMatches, 2);
  assert.equal(home.liveModel.count, 2);
  assert.equal(home.liveModel.meanPredictedProbability, 0.7);
  assert.equal(away.sampleMatches, 2);
  assert.equal(away.liveModel.count, 2);
  assert.equal(away.liveModel.meanPredictedProbability, 0.3);
});


test('fixed-minute diagnostics resolve equal-time duplicate snapshots deterministically', () => {
  const common = {
    matchId: 'fixed-minute-tie',
    predictionType: 'first_half_home',
    minute: 15,
    addedMinute: 0,
    createdAt: '2026-01-01T00:15:00.000Z',
    resolvedAt: '2026-01-01T01:00:00.000Z'
  };
  const laterId = trainingRow(0, {
    ...common, id: 'z-fixed-row', probability: 80, outcome: true,
    modelFeatures: { liveModelProbability: 80 }
  });
  const earlierId = trainingRow(1, {
    ...common, id: 'a-fixed-row', probability: 20, outcome: false,
    modelFeatures: { liveModelProbability: 20 }
  });
  const result = evaluateLiveDecisionPoints([laterId, earlierId], {
    marketTypes: ['first_half_home'],
    points: [15],
    minimumMatches: 1
  });
  const point = result.byMarket.first_half_home['15'];
  assert.equal(point.sampleMatches, 1);
  assert.equal(point.liveModel.meanPredictedProbability, 0.2);
});

test('chronological selection skips unusable early snapshots and keeps the first valid feature row', () => {
  const rows = Array.from({ length: 180 }, (_, index) => trainingRow(index));
  const first = rows[0];
  rows[0] = {
    ...first,
    modelFeatures: { schemaVersion: 0, metrics: {}, liveModelProbability: 50 }
  };
  rows.push({
    ...first,
    id: 'first-valid-feature-snapshot',
    createdAt: new Date(Date.parse(first.createdAt) + 60000).toISOString()
  });

  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.equal(market.sampleMatches, 180);
  assert.equal(market.trainMatches + market.testMatches + market.purgedTrainMatches, 180);
});


test('default chronological training threshold scales with the feature count', () => {
  const result = evaluateChronologicalEnsemble(
    Array.from({ length: 180 }, (_, index) => trainingRow(index)),
    { marketTypes: ['first_half_home'] }
  );
  assert.equal(result.minimumTrainMatches, 640);
  assert.equal(result.byMarket.first_half_home.available, false);
  assert.match(result.byMarket.first_half_home.reason, /yetersiz/);
});



test('chronological shadow report abstains safely when all live benchmark probabilities are invalid', () => {
  const rows = Array.from({ length: 180 }, (_, index) => trainingRow(index, {
    modelFeatures: {
      ...trainingRow(index).modelFeatures,
      liveModelProbability: ' '
    }
  }));
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.equal(market.liveModel, null);
  assert.equal(market.learnedBeatsLiveBrier, false);
  assert.equal(market.learnedBeatsLiveLogLoss, false);
});


test('live and learned comparison uses the same held-out matches', () => {
  const rows = Array.from({ length: 180 }, (_, index) => {
    const row = trainingRow(index);
    return index % 5 === 0
      ? { ...row, modelFeatures: { ...row.modelFeatures, liveModelProbability: ' ' } }
      : row;
  });
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.equal(market.liveComparisonMatches, market.liveModel.count);
  assert.equal(market.learnedOnLiveSample.count, market.liveModel.count);
  assert.equal(
    market.learnedBeatsLiveBrier,
    market.learnedOnLiveSample.brier < market.liveModel.brier
  );
  assert.equal(
    market.learnedBeatsLiveLogLoss,
    market.learnedOnLiveSample.logLoss < market.liveModel.logLoss
  );
});

test('historical, live and learned benchmark comparisons use identical held-out matches', () => {
  const rows = Array.from({ length: 180 }, (_, index) => {
    const row = trainingRow(index, {
      modelFeatures: {
        ...trainingRow(index).modelFeatures,
        historicalProbability: 35 + (index % 4) * 10
      }
    });
    // Some historical forecasts exist without a comparable live probability.
    return index % 5 === 0
      ? { ...row, modelFeatures: { ...row.modelFeatures, liveModelProbability: ' ' } }
      : row;
  });
  const result = evaluateChronologicalEnsemble(rows, {
    marketTypes: ['first_half_home'],
    minimumTrainMatches: 30,
    minimumTestMatches: 15
  });
  const market = result.byMarket.first_half_home;
  assert.equal(market.available, true);
  assert.ok(market.historicalCoverageMatches > market.historicalLiveComparisonMatches);
  assert.equal(market.historicalOnLiveSample.count, market.liveOnHistoricalSample.count);
  assert.equal(market.historicalOnLiveSample.count, market.learnedOnHistoricalSample.count);
  assert.equal(
    market.historicalBeatsLiveBrierOnSameMatches,
    market.historicalOnLiveSample.brier < market.liveOnHistoricalSample.brier
  );
  assert.equal(
    market.learnedBeatsHistoricalBrierOnSameMatches,
    market.learnedOnHistoricalSample.brier < market.historicalOnLiveSample.brier
  );
  assert.equal(
    market.learnedBeatsHistoricalLogLossOnSameMatches,
    market.learnedOnHistoricalSample.logLoss < market.historicalOnLiveSample.logLoss
  );
});

test('second-half away feature vector keeps away attack and home defensive context', () => {
  const row = trainingRow(99, {
    predictionType: 'second_half_away',
    half: 2,
    minute: 60,
    addedMinute: 0,
    score: '1-2',
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: 1.1, xgAway: 0.7,
        shotsOnTargetHome: 5, shotsOnTargetAway: 3,
        shotsHome: 9, shotsAway: 5,
        dangerousAttacksHome: 30, dangerousAttacksAway: 22,
        attacksHome: 55, attacksAway: 41,
        possessionHome: 54, possessionAway: 46,
        bigChancesHome: 2, bigChancesAway: 1,
        cornersHome: 4, cornersAway: 3,
        savesHome: 6, savesAway: 2,
        foulsHome: 9, foulsAway: 11
      },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('xgRate'), 0.7 * 45 / 15);
  assert.equal(value('shotsOnTargetRate'), 3 * 45 / 15);
  assert.equal(value('possessionEdge'), 0.46);
  assert.equal(value('scoreDiff'), 1);
  assert.equal(value('remainingMinutes'), 32);
  assert.equal(value('ownSavesRate'), 2 * 45 / 15);
  assert.equal(value('opponentSavesRate'), 6 * 45 / 15);
  assert.equal(value('ownFoulsRate'), 11 * 45 / 15);
  assert.equal(value('opponentFoulsRate'), 9 * 45 / 15);
});


test('away defensive context stays missing instead of becoming a false zero', () => {
  const row = trainingRow(100, {
    predictionType: 'second_half_away',
    half: 2,
    minute: 65,
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgAway: 0.4,
        shotsOnTargetAway: 2,
        shotsAway: 4,
        dangerousAttacksAway: 12,
        attacksAway: 25,
        possessionAway: 43,
        savesAway: 1,
        foulsAway: 5
      },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('xgRateMissing'), 0);
  assert.equal(value('opponentSavesRate'), 0);
  assert.equal(value('opponentSavesRateMissing'), 1);
  assert.equal(value('opponentFoulsRate'), 0);
  assert.equal(value('opponentFoulsRateMissing'), 1);
});


test('feature parser rejects blank strings and booleans instead of coercing them to numbers', () => {
  const row = trainingRow(101, {
    predictionType: 'first_half_away',
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgAway: 0.5,
        shotsOnTargetAway: 2,
        shotsAway: 4,
        dangerousAttacksAway: 10,
        attacksAway: 20,
        possessionAway: 42,
        savesHome: ' ',
        foulsHome: true
      },
      liveModelProbability: 50,
      historicalProbability: null
    }
  });
  const vector = buildFeatureVector(row);
  const names = require('../prediction-ensemble-backtest').FEATURE_NAMES;
  const value = name => vector[names.indexOf(name)];
  assert.equal(value('opponentSavesRate'), 0);
  assert.equal(value('opponentSavesRateMissing'), 1);
  assert.equal(value('opponentFoulsRate'), 0);
  assert.equal(value('opponentFoulsRateMissing'), 1);
});


test('chronological and fixed-minute diagnostics reject null probabilities instead of treating them as zero', () => {
  const nullProbability = trainingRow(102, { probability: null });
  const validRows = Array.from({ length: 50 }, (_, index) => trainingRow(200 + index));
  const result = evaluateChronologicalEnsemble(
    [nullProbability, ...validRows],
    { minimumTrainMatches: 30, minimumTestMatches: 15 }
  );
  assert.equal(result.byMarket.first_half_home.sampleMatches, 50);

  const decisionRows = [
    trainingRow(104, {
      predictionType: 'first_half_home',
      minute: 15,
      probability: null,
      modelFeatures: {
        ...trainingRow(104).modelFeatures,
        liveModelProbability: null
      }
    }),
    trainingRow(105, {
      predictionType: 'first_half_home',
      minute: 15
    })
  ];
  const decision = evaluateLiveDecisionPoints(decisionRows, {
    points: [15],
    marketTypes: ['first_half_home'],
    minimumMatches: 1
  });
  assert.equal(decision.byMarket.first_half_home[15].sampleMatches, 1);
});


test('fixed-minute diagnostics reject malformed stored live probabilities', () => {
  const malformed = trainingRow(106, {
    predictionType: 'first_half_home',
    minute: 15,
    modelFeatures: {
      ...trainingRow(106).modelFeatures,
      liveModelProbability: ' '
    }
  });
  const valid = trainingRow(107, {
    predictionType: 'first_half_home',
    minute: 15
  });
  const decision = evaluateLiveDecisionPoints([malformed, valid], {
    points: [15],
    marketTypes: ['first_half_home'],
    minimumMatches: 1
  });
  assert.equal(decision.byMarket.first_half_home[15].sampleMatches, 1);
  assert.equal(decision.byMarket.first_half_home[15].liveModel.count, 1);
});


test('scoreProbabilities rejects mismatched, missing, and out-of-range inputs', () => {
  const { scoreProbabilities } = require('../prediction-ensemble-backtest');
  assert.equal(scoreProbabilities([0.2], []), null);
  assert.equal(scoreProbabilities([null], [0]), null);
  assert.equal(scoreProbabilities([1.2], [1]), null);
  assert.equal(scoreProbabilities([0.2], [true]), null);
  assert.equal(scoreProbabilities([0.2, 0.8], [0, 1]).count, 2);
});


test('away-market shadow diagnostics inspect every five-minute decision point by half', () => {
  const result = evaluateLiveDecisionPoints([], {
    marketTypes: ['first_half_away', 'second_half_away', 'first_half_home'],
    minimumMatches: 1
  });

  assert.deepEqual(Object.keys(result.byMarket.first_half_away),
    ['5', '10', '15', '20', '25', '30', '35', '40', '45']);
  assert.deepEqual(Object.keys(result.byMarket.second_half_away),
    ['50', '55', '60', '65', '70', '75', '80', '85', '90']);
  // Non-away markets retain the established fixed decision points.
  assert.deepEqual(Object.keys(result.byMarket.first_half_home),
    ['15', '30', '40']);
  assert.ok(Object.values(result.byMarket.first_half_away).every(point =>
    point.available === false && point.sampleMatches === 0
  ));
});


test('away-market decision points keep pre-goal and post-goal samples separate', () => {
  const preA = trainingRow(0, {
    id: 'away-pre-a', matchId: 'away-pre-a',
    predictionType: 'second_half_away', predictionPhase: 'pre_goal',
    minute: 55, probability: 20, outcome: true,
    modelFeatures: { liveModelProbability: 20 }
  });
  const preB = trainingRow(1, {
    id: 'away-pre-b', matchId: 'away-pre-b',
    predictionType: 'second_half_away', predictionPhase: 'pre_goal',
    minute: 55, probability: 30, outcome: false,
    modelFeatures: { liveModelProbability: 30 }
  });
  const postA = trainingRow(2, {
    id: 'away-post-a', matchId: 'away-post-a',
    predictionType: 'second_half_away', predictionPhase: 'post_goal',
    minute: 55, probability: 70, outcome: true,
    modelFeatures: { liveModelProbability: 70 }
  });

  const result = evaluateLiveDecisionPoints([preA, preB, postA], {
    marketTypes: ['second_half_away'],
    awayPoints: [55],
    minimumMatches: 1
  });
  const point = result.byMarket.second_half_away['55'];
  assert.equal(point.byPhase.pre_goal.sampleMatches, 2);
  assert.equal(point.byPhase.post_goal.sampleMatches, 1);
  assert.equal(point.byPhase.pre_goal.liveModel.meanPredictedProbability, 0.25);
  assert.equal(point.byPhase.pre_goal.liveModel.falseNegativeCount, 1);
  assert.equal(point.byPhase.pre_goal.liveModel.falsePositiveCount, 0);
  assert.equal(point.byPhase.post_goal.liveModel.meanPredictedProbability, 0.7);
  assert.equal(point.byPhase.post_goal.liveModel.falseNegativeCount, 0);
  assert.equal(point.byPhase.post_goal.liveModel.falsePositiveCount, 0);

  // Legacy snapshots may predate the explicit prediction_phase field.
  const legacyPre = trainingRow(3, {
    id: 'away-legacy-pre', matchId: 'away-legacy-pre',
    predictionType: 'second_half_away', minute: 55, goalsSoFar: 0,
    probability: 25, outcome: false,
    modelFeatures: { liveModelProbability: 25 }
  });
  const legacyPost = trainingRow(4, {
    id: 'away-legacy-post', matchId: 'away-legacy-post',
    predictionType: 'second_half_away', minute: 55, goalsSoFar: 1,
    probability: 65, outcome: true,
    modelFeatures: { liveModelProbability: 65 }
  });
  const legacy = evaluateLiveDecisionPoints([legacyPre, legacyPost], {
    marketTypes: ['second_half_away'], awayPoints: [55], minimumMatches: 1
  }).byMarket.second_half_away['55'];
  assert.equal(legacy.byPhase.pre_goal.sampleMatches, 1);
  assert.equal(legacy.byPhase.post_goal.sampleMatches, 1);
});
