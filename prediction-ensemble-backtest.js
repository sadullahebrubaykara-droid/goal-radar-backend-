'use strict';

const MARKET_TYPES = [
  'first_half_total', 'first_half_home', 'first_half_away',
  'second_half_total', 'second_half_home', 'second_half_away',
  'remaining_match'
];
const CORE_SIGNALS = [
  'xgRate', 'shotsOnTargetRate', 'shotsRate',
  'dangerousAttacksRate', 'attacksRate', 'possessionEdge'
];
const CONTEXT_SIGNALS = [
  'bigChanceRate', 'cornerRate', 'shotAccuracy', 'xgPerShot', 'ownRedCards', 'opponentRedCards',
  'ownYellowCards', 'opponentYellowCards', 'scoreDiff', 'scoreTotal',
  'elapsedRatio', 'remainingMinutes', 'historicalProbability',
  'historicalAvailable', 'historicalSampleStrength', 'momentumAdjustment',
  'ownSavesRate', 'opponentSavesRate', 'ownFoulsRate', 'opponentFoulsRate'
];
const FEATURE_NAMES = [
  ...CORE_SIGNALS,
  ...CORE_SIGNALS.map(name => name + 'Missing'),
  ...CONTEXT_SIGNALS
];

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const valueNumber = Number(value);
  return Number.isFinite(valueNumber) ? valueNumber : null;
}

function marketSide(type) {
  return type.endsWith('_home') ? 'home'
    : type.endsWith('_away') ? 'away' : 'total';
}

function metricFor(metrics, name, side) {
  if (side === 'total') {
    const direct = numberOrNull(metrics[name]);
    if (direct != null) return direct;
    const home = numberOrNull(metrics[name + 'Home']);
    const away = numberOrNull(metrics[name + 'Away']);
    return home != null && away != null ? home + away : null;
  }
  return numberOrNull(metrics[name + (side === 'home' ? 'Home' : 'Away')]);
}

function rate(value, elapsed) {
  return value == null ? null : value * 45 / Math.max(5, elapsed);
}

function buildFeatureVector(row) {
  const model = row?.modelFeatures;
  const metrics = model?.metrics;
  if (!model || model.schemaVersion !== 1 || !metrics ||
      typeof metrics !== 'object') return null;
  const type = String(row.predictionType || '');
  if (!MARKET_TYPES.includes(type)) return null;
  const side = marketSide(type);
  const minute = numberOrNull(row.minute);
  const added = numberOrNull(row.addedMinute ?? 0);
  if (minute == null || added == null) return null;
  const isFirstHalf = type.startsWith('first_half_');
  const isSecondHalf = type.startsWith('second_half_');
  const elapsed = isSecondHalf
    ? Math.max(0, minute > 45 ? minute - 45 + added : added)
    : Math.max(0, minute + added);
  const periodEnd = isFirstHalf || isSecondHalf ? 47 : 92;
  const remaining = Math.max(0, periodEnd - elapsed);
  const scoreParts = String(row.score || '').match(/^(\d+)\s*[-:]\s*(\d+)$/);
  const homeScore = scoreParts ? Number(scoreParts[1]) : null;
  const awayScore = scoreParts ? Number(scoreParts[2]) : null;
  const elapsedDenominator = isFirstHalf || isSecondHalf ? 47 : 92;
  const own = key => numberOrNull(metrics[key + (side === 'away' ? 'Away' : 'Home')]);
  const opponent = key => numberOrNull(metrics[key + (side === 'home' ? 'Away' : 'Home')]);
  const total = key => metricFor(metrics, key, 'total');
  const pick = key => side === 'total' ? total(key) : own(key);
  const possession = side === 'total'
    ? numberOrNull(metrics.possession) ??
      (numberOrNull(metrics.possessionHome) != null
        ? Math.abs(numberOrNull(metrics.possessionHome) - 50) : null)
    : own('possession');
  const selectedShots = pick('shots');
  const selectedShotsOnTarget = pick('shotsOnTarget');
  const selectedXg = pick('xg');
  const shotAccuracy = selectedShots != null && selectedShots > 0 && selectedShotsOnTarget != null
    ? selectedShotsOnTarget / selectedShots : null;
  const xgPerShot = selectedShots != null && selectedShots > 0 && selectedXg != null
    ? selectedXg / selectedShots : null;
  const ownRed = side === 'total'
    ? total('redCards') : own('redCards');
  const oppRed = side === 'total' ? null : opponent('redCards');
  const ownYellow = side === 'total'
    ? total('yellowCards') : own('yellowCards');
  const oppYellow = side === 'total' ? null : opponent('yellowCards');
  const home = homeScore == null ? null : homeScore;
  const away = awayScore == null ? null : awayScore;
  const scoreDiff = home == null || away == null ? null
    : side === 'home' ? home - away
      : side === 'away' ? away - home : Math.abs(home - away);
  const historical = numberOrNull(model.historicalProbability);
  const historicalSamples = numberOrNull(model.historicalSampleCount);
  const historicalSampleStrength = historicalSamples == null ? 0
    : Math.min(1, Math.log1p(Math.max(0, historicalSamples)) / Math.log(1001));
  const momentum = numberOrNull(model.momentumAdjustment);
  const raw = [
    rate(pick('xg'), elapsed),
    rate(pick('shotsOnTarget'), elapsed),
    rate(pick('shots'), elapsed),
    rate(pick('dangerousAttacks'), elapsed),
    rate(pick('attacks'), elapsed),
    possession == null ? null : (side === 'total'
      ? Math.abs(possession - 50) / 50 : possession / 100),
    rate(pick('bigChances'), elapsed),
    rate(pick('corners'), elapsed),
    shotAccuracy,
    xgPerShot,
    ownRed, oppRed, ownYellow, oppYellow,
    scoreDiff,
    home == null || away == null ? null : home + away,
    Math.min(1, elapsed / elapsedDenominator),
    remaining,
    historical == null ? null : historical / 100,
    historical == null ? 0 : 1,
    historicalSampleStrength,
    momentum,
    rate(pick('saves'), elapsed),
    rate(side === 'total' ? null : opponent('saves'), elapsed),
    rate(pick('fouls'), elapsed),
    rate(side === 'total' ? null : opponent('fouls'), elapsed)
  ];
  const values = raw.slice(0, CORE_SIGNALS.length);
  const missing = values.map(value => value == null ? 1 : 0);
  const context = raw.slice(CORE_SIGNALS.length);
  return [...values.map(value => value == null ? 0 : value), ...missing, ...context]
    .map(value => Number.isFinite(value) ? value : 0);
}

function uniqueLatestRows(history, marketType) {
  const byMatch = new Map();
  for (const row of Array.isArray(history) ? history : []) {
    if (row?.predictionType !== marketType || row.resolved !== true ||
        typeof row.outcome !== 'boolean' || row.matchId == null ||
        !Number.isFinite(Number(row.probability)) ||
        Number(row.probability) < 0 || Number(row.probability) > 100 ||
        !row.modelFeatures) continue;
    const createdAt = Date.parse(row.createdAt || '');
    const resolvedAt = Date.parse(row.resolvedAt || '');
    if (!Number.isFinite(createdAt) || !Number.isFinite(resolvedAt) ||
        resolvedAt < createdAt) continue;
    const previous = byMatch.get(String(row.matchId));
    if (!previous || createdAt > previous.createdAtMs) {
      byMatch.set(String(row.matchId), { row, createdAtMs: createdAt });
    }
  }
  return [...byMatch.values()].sort((a, b) =>
    a.createdAtMs - b.createdAtMs || String(a.row.matchId).localeCompare(String(b.row.matchId))
  );
}

function sigmoid(value) {
  if (value >= 0) {
    const z = Math.exp(-Math.min(value, 35));
    return 1 / (1 + z);
  }
  const z = Math.exp(Math.max(value, -35));
  return z / (1 + z);
}

function fitStandardizer(vectors) {
  const means = FEATURE_NAMES.map((_, index) =>
    vectors.reduce((sum, vector) => sum + vector[index], 0) / vectors.length
  );
  const scales = FEATURE_NAMES.map((_, index) => {
    const variance = vectors.reduce((sum, vector) =>
      sum + (vector[index] - means[index]) ** 2, 0) / vectors.length;
    return Math.sqrt(variance) || 1;
  });
  return {
    means, scales,
    transform: vector => vector.map((value, index) =>
      (value - means[index]) / scales[index]
    )
  };
}

function fitLogisticRegression(vectors, labels, options = {}) {
  const standardizer = fitStandardizer(vectors);
  const x = vectors.map(standardizer.transform);
  const weights = Array(FEATURE_NAMES.length).fill(0);
  let bias = Math.log((labels.reduce((sum, value) => sum + value, 0) + 1) /
    (labels.length - labels.reduce((sum, value) => sum + value, 0) + 1));
  const iterations = Math.max(100, Math.min(3000, Number(options.iterations) || 1200));
  const learningRate = 0.04;
  const regularization = 0.02;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const gradient = Array(weights.length).fill(0);
    let biasGradient = 0;
    for (let index = 0; index < x.length; index += 1) {
      const probability = sigmoid(bias + x[index].reduce((sum, value, j) =>
        sum + value * weights[j], 0));
      const error = probability - labels[index];
      biasGradient += error;
      for (let j = 0; j < weights.length; j += 1) {
        gradient[j] += error * x[index][j];
      }
    }
    const rate = learningRate / x.length;
    bias -= rate * biasGradient;
    for (let j = 0; j < weights.length; j += 1) {
      weights[j] -= rate * (gradient[j] + regularization * weights[j]);
    }
  }
  return {
    predict(vector) {
      const normalized = standardizer.transform(vector);
      return sigmoid(bias + normalized.reduce((sum, value, index) =>
        sum + value * weights[index], 0));
    },
    coefficients: FEATURE_NAMES.map((name, index) => ({
      signal: name, coefficient: weights[index]
    })).sort((a, b) => Math.abs(b.coefficient) - Math.abs(a.coefficient))
  };
}

function scoreProbabilities(probabilities, labels) {
  if (!probabilities.length) return null;
  let brier = 0;
  let logLoss = 0;
  let correct = 0;
  for (let index = 0; index < probabilities.length; index += 1) {
    const p = Math.max(1e-7, Math.min(1 - 1e-7, probabilities[index]));
    const y = labels[index];
    brier += (p - y) ** 2;
    logLoss -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
    if ((p >= 0.5) === Boolean(y)) correct += 1;
  }
  const count = probabilities.length;
  return {
    count,
    accuracy: Math.round(correct / count * 1000) / 10,
    brier: Math.round(brier / count * 10000) / 10000,
    logLoss: Math.round(logLoss / count * 10000) / 10000
  };
}

/**
 * Out-of-time, one-row-per-match evaluation. The learned model is never
 * returned as a live forecast: this function only reports held-out metrics.
 */
function evaluateChronologicalEnsemble(history, options = {}) {
  const minimumTrain = Math.max(30, Number(options.minimumTrainMatches) || 100);
  const minimumTest = Math.max(15, Number(options.minimumTestMatches) || 30);
  const marketTypes = options.marketTypes || MARKET_TYPES;
  const byMarket = {};
  for (const marketType of marketTypes) {
    const selected = uniqueLatestRows(history, marketType)
      .map(item => ({ ...item, vector: buildFeatureVector(item.row) }))
      .filter(item => item.vector);
    const splitAt = Math.floor(selected.length * 0.7);
    const train = selected.slice(0, splitAt);
    const test = selected.slice(splitAt);
    if (train.length < minimumTrain || test.length < minimumTest) {
      byMarket[marketType] = {
        available: false,
        sampleMatches: selected.length,
        trainMatches: train.length,
        testMatches: test.length,
        reason: 'Kronolojik doğrulama için bağımsız eğitim/test maçı henüz yetersiz.'
      };
      continue;
    }
    const labels = train.map(item => item.row.outcome ? 1 : 0);
    if (new Set(labels).size < 2) {
      byMarket[marketType] = {
        available: false, sampleMatches: selected.length,
        trainMatches: train.length, testMatches: test.length,
        reason: 'Eğitim kümesinde iki sonuç sınıfı da bulunmalı.'
      };
      continue;
    }
    const model = fitLogisticRegression(train.map(item => item.vector), labels, options);
    const testVectors = test.map(item => item.vector);
    const testLabels = test.map(item => item.row.outcome ? 1 : 0);
    const learned = scoreProbabilities(testVectors.map(vector => model.predict(vector)), testLabels);
    const live = scoreProbabilities(test.map(item =>
      Number(item.row.modelFeatures.liveModelProbability ?? item.row.probability) / 100
    ), testLabels);
    const historicalRows = test.filter(item =>
      numberOrNull(item.row.modelFeatures.historicalProbability) != null
    );
    const historical = scoreProbabilities(historicalRows.map(item =>
      Number(item.row.modelFeatures.historicalProbability) / 100
    ), historicalRows.map(item => item.row.outcome ? 1 : 0));
    const groupFor = name => {
      if (name.endsWith('Missing')) return 'data_coverage';
      const key = name;
      if (CORE_SIGNALS.includes(key)) return 'six_live_factors';
      if (['historicalProbability', 'historicalAvailable', 'historicalSampleStrength'].includes(key)) return 'historical_next_goal';
      if (key === 'momentumAdjustment') return 'recent_momentum';
      if (['bigChanceRate', 'cornerRate', 'ownRedCards', 'opponentRedCards',
        'ownYellowCards', 'opponentYellowCards', 'ownSavesRate', 'opponentSavesRate',
        'ownFoulsRate', 'opponentFoulsRate'].includes(key)) return 'goal_threat_conditions';
      return 'match_state_and_time';
    };
    const groupMagnitudes = new Map();
    for (const item of model.coefficients) {
      const group = groupFor(item.signal);
      groupMagnitudes.set(group, (groupMagnitudes.get(group) || 0) + Math.abs(item.coefficient));
    }
    const magnitudeTotal = [...groupMagnitudes.values()].reduce((sum, value) => sum + value, 0);
    const relativeSignalShares = [...groupMagnitudes.entries()].map(([group, magnitude]) => ({
      group,
      relativeCoefficientSharePercent: magnitudeTotal
        ? Math.round(magnitude / magnitudeTotal * 1000) / 10 : 0
    })).sort((a, b) => b.relativeCoefficientSharePercent - a.relativeCoefficientSharePercent);
    byMarket[marketType] = {
      available: true,
      sampleMatches: selected.length,
      trainMatches: train.length,
      testMatches: test.length,
      trainThrough: train[train.length - 1].row.createdAt,
      testFrom: test[0].row.createdAt,
      liveModel: live,
      historicalReference: historical,
      learnedSignals: learned,
      learnedBeatsLiveBrier: learned.brier < live.brier,
      learnedBeatsLiveLogLoss: learned.logLoss < live.logLoss,
      relativeSignalShares,
      leadingSignals: model.coefficients.slice(0, 8)
    };
  }
  const evaluated = Object.values(byMarket).filter(item => item.available);
  return {
    enabled: true,
    mode: 'chronological_shadow_backtest',
    liveModelChanged: false,
    deploymentEligible: false,
    minimumTrainMatches: minimumTrain,
    minimumTestMatches: minimumTest,
    marketsEvaluated: evaluated.length,
    byMarket,
    note: 'Bu sonuçlar yalnızca daha önce görülmemiş maçlardaki gölge testidir. Katsayılar canlı tahminlerde kullanılmaz.'
  };
}

module.exports = {
  MARKET_TYPES,
  FEATURE_NAMES,
  buildFeatureVector,
  evaluateChronologicalEnsemble,
  scoreProbabilities
};
