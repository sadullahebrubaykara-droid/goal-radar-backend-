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
  'ownSavesRate', 'opponentSavesRate', 'ownFoulsRate', 'opponentFoulsRate',
  'teamPressureShotsRate', 'teamPressureShotsOnTargetRate',
  'teamPressureDangerousAttacksRate', 'teamPressureCornersRate',
  'teamPressureXgRate', 'teamPressureBigChanceRate'
];
const FEATURE_NAMES = [
  ...CORE_SIGNALS,
  ...CORE_SIGNALS.map(name => name + 'Missing'),
  ...CONTEXT_SIGNALS,
  ...CONTEXT_SIGNALS.map(name => name + 'Missing')
];

function numberOrNull(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const valueNumber = Number(value);
  return Number.isFinite(valueNumber) ? valueNumber : null;
}

function liveModelProbabilityForRow(row) {
  const stored = row?.modelFeatures?.liveModelProbability;
  return stored == null
    ? numberOrNull(row?.probability)
    : numberOrNull(stored);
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
  // Possession is a percentage, not an additive count. The provider's
  // match-level value may be 100 (home + away), so total-market edge must
  // be derived from the home share rather than that synthetic total.
  const possession = side === 'total'
    ? numberOrNull(metrics.possessionHome)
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
  const teamPressure = model?.shadow?.teamPressureShadow;
  const pressureMetric = key => {
    if (side === 'total') {
      const homeValue = numberOrNull(teamPressure?.home?.perFiveMinutes?.[key]);
      const awayValue = numberOrNull(teamPressure?.away?.perFiveMinutes?.[key]);
      return homeValue == null || awayValue == null ? null : homeValue + awayValue;
    }
    return numberOrNull(teamPressure?.[side]?.perFiveMinutes?.[key]);
  };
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
    rate(side === 'total' ? null : opponent('fouls'), elapsed),
    pressureMetric('shots'),
    pressureMetric('shotsOnTarget'),
    pressureMetric('dangerousAttacks'),
    pressureMetric('corners'),
    pressureMetric('xg'),
    pressureMetric('bigChances')
  ];
  const values = raw.slice(0, CORE_SIGNALS.length);
  const missing = values.map(value => value == null ? 1 : 0);
  const context = raw.slice(CORE_SIGNALS.length);
  const contextMissing = context.map(value => value == null ? 1 : 0);
  return [
    ...values.map(value => value == null ? 0 : value),
    ...missing,
    ...context.map(value => value == null ? 0 : value),
    ...contextMissing
  ].map(value => Number.isFinite(value) ? value : 0);
}

function uniqueFirstRows(history, marketType) {
  const byMatch = new Map();
  for (const row of Array.isArray(history) ? history : []) {
    const displayedProbability = numberOrNull(row?.probability);
    if (row?.predictionType !== marketType || row.resolved !== true ||
        typeof row.outcome !== 'boolean' || row.matchId == null ||
        displayedProbability == null || displayedProbability < 0 ||
        displayedProbability > 100 ||
        !row.modelFeatures || !buildFeatureVector(row)) continue;
    const createdAt = Date.parse(row.createdAt || '');
    const resolvedAt = Date.parse(row.resolvedAt || '');
    if (!Number.isFinite(createdAt) || !Number.isFinite(resolvedAt) ||
        resolvedAt < createdAt) continue;
    const key = String(row.matchId);
    const previous = byMatch.get(key);
    const rowId = String(row.id || '');
    const previousId = String(previous?.row?.id || '');
    if (!previous || createdAt < previous.createdAtMs ||
        (createdAt === previous.createdAtMs && rowId && (!previousId || rowId < previousId))) {
      byMatch.set(key, { row, createdAtMs: createdAt });
    }
  }
  return [...byMatch.values()].sort((a, b) =>
    a.createdAtMs - b.createdAtMs || String(a.row.matchId).localeCompare(String(b.row.matchId))
  );
}

function evaluateLiveDecisionPoints(history, options = {}) {
  const points = options.points || [15, 30, 40, 55, 70, 80];
  // Away scoring is a known false-positive risk area. Inspect it at each
  // five-minute decision point while leaving all live thresholds unchanged.
  const awayPoints = options.awayPoints ||
    Array.from({ length: 18 }, (_, index) => (index + 1) * 5);
  const marketTypes = options.marketTypes || MARKET_TYPES;
  // Graduated evidence policy: begin exploratory evaluation at 10 independent matches.
  // Confidence is reported by sample size; 100 is not a hard availability gate.
  const minimumMatches = Math.max(1, Number(options.minimumMatches) || 10);
  const confidenceFor = count => count >= 100 ? 'stronger_sample' :
    count >= 50 ? 'moderate_sample' : count >= 20 ? 'low_sample' :
      count >= 10 ? 'exploratory_sample' : 'insufficient_sample';
  const byMarket = {};
  for (const marketType of marketTypes) {
    const selectedPoints = marketType.endsWith('_away') ? awayPoints : points;
    const marketPoints = marketType.startsWith('first_half_')
      ? selectedPoints.filter(minute => minute <= 45)
      : marketType.startsWith('second_half_')
        ? selectedPoints.filter(minute => minute > 45)
        : selectedPoints;
    byMarket[marketType] = {};
    for (const targetMinute of marketPoints) {
      const selected = new Map();
      for (const row of Array.isArray(history) ? history : []) {
        const liveProbability = liveModelProbabilityForRow(row);
        if (row?.predictionType !== marketType || row.resolved !== true ||
            typeof row.outcome !== 'boolean' || row.matchId == null ||
            liveProbability == null || liveProbability < 0 ||
            liveProbability > 100) continue;
        const minute = numberOrNull(row.minute);
        const addedMinute = numberOrNull(row.addedMinute ?? 0);
        const effectiveMinute = minute == null || addedMinute == null
          ? null : minute + addedMinute;
        const createdAt = Date.parse(row.createdAt || '');
        const resolvedAt = Date.parse(row.resolvedAt || '');
        if (!Number.isFinite(minute) || minute < 0 ||
            !Number.isFinite(addedMinute) || addedMinute < 0 ||
            !Number.isFinite(effectiveMinute) || effectiveMinute < 0 ||
            !Number.isFinite(createdAt) || !Number.isFinite(resolvedAt) ||
            resolvedAt < createdAt || effectiveMinute > targetMinute ||
            targetMinute - effectiveMinute > 5) continue;
        const key = String(row.matchId);
        const previous = selected.get(key);
        const rowId = String(row.id || '');
        const previousId = String(previous?.row?.id || '');
        if (!previous || effectiveMinute > previous.effectiveMinute ||
            (effectiveMinute === previous.effectiveMinute && createdAt > previous.createdAt) ||
            (effectiveMinute === previous.effectiveMinute && createdAt === previous.createdAt &&
              rowId && (!previousId || rowId < previousId))) {
          selected.set(key, { row, effectiveMinute, createdAt });
        }
      }
      const rows = [...selected.values()];
      const validLiveRows = rows.filter(item =>
        liveModelProbabilityForRow(item.row) != null
      );
      const metrics = validLiveRows.length >= minimumMatches
        ? scoreProbabilities(
          validLiveRows.map(item => liveModelProbabilityForRow(item.row) / 100),
          validLiveRows.map(item => item.row.outcome ? 1 : 0)
        )
        : null;
      const byPhase = {};
      if (marketType.endsWith('_away')) {
        for (const phase of ['pre_goal', 'post_goal']) {
          const phaseRows = new Map();
          for (const row of Array.isArray(history) ? history : []) {
            const liveProbability = liveModelProbabilityForRow(row);
            if (row?.predictionType !== marketType ||
                (row.predictionPhase || (Number(row.goalsSoFar || 0) > 0 ? 'post_goal' : 'pre_goal')) !== phase ||
                row.resolved !== true || typeof row.outcome !== 'boolean' ||
                row.matchId == null || liveProbability == null ||
                liveProbability < 0 || liveProbability > 100) continue;
            const minute = numberOrNull(row.minute);
            const addedMinute = numberOrNull(row.addedMinute ?? 0);
            const effectiveMinute = minute == null || addedMinute == null
              ? null : minute + addedMinute;
            const createdAt = Date.parse(row.createdAt || '');
            const resolvedAt = Date.parse(row.resolvedAt || '');
            if (!Number.isFinite(minute) || minute < 0 ||
                !Number.isFinite(addedMinute) || addedMinute < 0 ||
                !Number.isFinite(effectiveMinute) || effectiveMinute < 0 ||
                !Number.isFinite(createdAt) || !Number.isFinite(resolvedAt) ||
                resolvedAt < createdAt || effectiveMinute > targetMinute ||
                targetMinute - effectiveMinute > 5) continue;
            const key = String(row.matchId);
            const previous = phaseRows.get(key);
            const rowId = String(row.id || '');
            const previousId = String(previous?.row?.id || '');
            if (!previous || effectiveMinute > previous.effectiveMinute ||
                (effectiveMinute === previous.effectiveMinute && createdAt > previous.createdAt) ||
                (effectiveMinute === previous.effectiveMinute && createdAt === previous.createdAt &&
                  rowId && (!previousId || rowId < previousId))) {
              phaseRows.set(key, { row, effectiveMinute, createdAt });
            }
          }
          const phaseSelected = [...phaseRows.values()];
          const phaseValid = phaseSelected.filter(item =>
            liveModelProbabilityForRow(item.row) != null
          );
          const phaseMetrics = phaseValid.length >= minimumMatches
            ? scoreProbabilities(
              phaseValid.map(item => liveModelProbabilityForRow(item.row) / 100),
              phaseValid.map(item => item.row.outcome ? 1 : 0)
            )
            : null;
          byPhase[phase] = {
            sampleMatches: phaseSelected.length,
            confidence: confidenceFor(phaseSelected.length),
            available: Boolean(phaseMetrics),
            liveModel: phaseMetrics,
            reason: phaseMetrics ? null : 'Bu evrede yeterli bağımsız maç örneği yok.'
          };
        }
      }
      byMarket[marketType][String(targetMinute)] = {
        targetMinute,
        sampleMatches: rows.length,
        confidence: confidenceFor(rows.length),
        available: Boolean(metrics),
        liveModel: metrics,
        ...(marketType.endsWith('_away') ? { byPhase } : {}),
        reason: metrics ? null : 'Bu karar dakikasında yeterli bağımsız maç örneği yok.'
      };
    }
  }
  return {
    enabled: true,
    mode: 'one_forecast_per_match_fixed_decision_point',
    selection: 'Hedef dakikadan önceki en yakın tahmin; en fazla 5 dakika eski.',
    minimumMatches,
    byMarket
  };
}

function sigmoid(value) {
  if (value >= 0) {
    const z = Math.exp(-Math.min(value, 35));
    return 1 / (1 + z);
  }
  const z = Math.exp(Math.max(value, -35));
  return z / (1 + z);
}

function fitStandardizer(vectors, featureNames = FEATURE_NAMES) {
  const means = featureNames.map((_, index) =>
    vectors.reduce((sum, vector) => sum + vector[index], 0) / vectors.length
  );
  const scales = featureNames.map((_, index) => {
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
  const featureIndexes = Array.isArray(options.featureIndexes)
    ? options.featureIndexes.filter(index =>
      Number.isInteger(index) && index >= 0 && index < FEATURE_NAMES.length)
    : FEATURE_NAMES.map((_, index) => index);
  const selectedNames = featureIndexes.map(index => FEATURE_NAMES[index]);
  const selectedVectors = vectors.map(vector =>
    featureIndexes.map(index => vector[index])
  );
  const standardizer = fitStandardizer(selectedVectors, selectedNames);
  const x = selectedVectors.map(standardizer.transform);
  const weights = Array(selectedNames.length).fill(0);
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
      const selected = featureIndexes.map(index => vector[index]);
      const normalized = standardizer.transform(selected);
      return sigmoid(bias + normalized.reduce((sum, value, index) =>
        sum + value * weights[index], 0));
    },
    coefficients: selectedNames.map((name, index) => ({
      signal: name, coefficient: weights[index]
    })).sort((a, b) => Math.abs(b.coefficient) - Math.abs(a.coefficient))
  };
}

function featureGroup(name) {
  if (name.endsWith('Missing')) return 'data_coverage';
  if (CORE_SIGNALS.includes(name)) return 'six_live_factors';
  if (['historicalProbability', 'historicalAvailable', 'historicalSampleStrength'].includes(name)) {
    return 'historical_next_goal';
  }
  if (name === 'momentumAdjustment') return 'recent_momentum';
  if (['bigChanceRate', 'cornerRate', 'ownRedCards', 'opponentRedCards',
    'ownYellowCards', 'opponentYellowCards', 'ownSavesRate', 'opponentSavesRate',
    'ownFoulsRate', 'opponentFoulsRate'].includes(name)) return 'goal_threat_conditions';
  return 'match_state_and_time';
}

function scoreProbabilities(probabilities, labels) {
  if (!Array.isArray(probabilities) || !Array.isArray(labels) ||
      probabilities.length === 0 || probabilities.length !== labels.length ||
      probabilities.some(value => typeof value !== 'number' ||
        !Number.isFinite(value) || value < 0 || value > 1) ||
      labels.some(value => value !== 0 && value !== 1)) return null;
  let brier = 0;
  let logLoss = 0;
  let correct = 0;
  let truePositive = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  let trueNegative = 0;
  let predictedTotal = 0;
  let observedTotal = 0;
  const bins = Array.from({ length: 10 }, (_, index) => ({
    lower: index / 10,
    upper: (index + 1) / 10,
    count: 0,
    predictedTotal: 0,
    observedTotal: 0
  }));
  for (let index = 0; index < probabilities.length; index += 1) {
    const p = Math.max(1e-7, Math.min(1 - 1e-7, probabilities[index]));
    const y = labels[index];
    brier += (p - y) ** 2;
    logLoss -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
    const predictedPositive = p >= 0.5;
    if (predictedPositive === Boolean(y)) correct += 1;
    if (predictedPositive && y === 1) truePositive += 1;
    else if (predictedPositive && y === 0) falsePositive += 1;
    else if (!predictedPositive && y === 1) falseNegative += 1;
    else trueNegative += 1;
    predictedTotal += p;
    observedTotal += y;
    const binIndex = Math.min(9, Math.floor(p * 10));
    bins[binIndex].count += 1;
    bins[binIndex].predictedTotal += p;
    bins[binIndex].observedTotal += y;
  }
  const count = probabilities.length;
  const actualPositiveCount = truePositive + falseNegative;
  const actualNegativeCount = trueNegative + falsePositive;
  const majorityClassBaselineAccuracy = Math.max(actualPositiveCount, actualNegativeCount) / count;
  const sensitivity = actualPositiveCount ? truePositive / actualPositiveCount : null;
  const specificity = actualNegativeCount ? trueNegative / actualNegativeCount : null;
  const balancedAccuracy = sensitivity == null || specificity == null
    ? null : (sensitivity + specificity) / 2;
  // Include conservative thresholds so away-market false positives can be
  // inspected without changing the live model's fixed 50% decision threshold.
  const thresholdDiagnostics = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95].map(threshold => {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (let index = 0; index < probabilities.length; index += 1) {
      const predicted = probabilities[index] >= threshold;
      const actual = labels[index] === 1;
      if (predicted && actual) tp += 1;
      else if (predicted && !actual) fp += 1;
      else if (!predicted && actual) fn += 1;
      else tn += 1;
    }
    const positive = tp + fn;
    const negative = fp + tn;
    const predictedPositive = tp + fp;
    const sensitivityAtThreshold = positive ? tp / positive : null;
    const specificityAtThreshold = negative ? tn / negative : null;
    return {
      threshold,
      truePositiveCount: tp,
      falsePositiveCount: fp,
      falseNegativeCount: fn,
      trueNegativeCount: tn,
      precision: predictedPositive ? Math.round(tp / predictedPositive * 1000) / 1000 : null,
      recall: sensitivityAtThreshold == null ? null : Math.round(sensitivityAtThreshold * 1000) / 1000,
      falsePositiveRate: negative ? Math.round(fp / negative * 1000) / 1000 : null,
      falseDiscoveryRate: predictedPositive ? Math.round(fp / predictedPositive * 1000) / 1000 : null,
      balancedAccuracy: sensitivityAtThreshold == null || specificityAtThreshold == null
        ? null : Math.round((sensitivityAtThreshold + specificityAtThreshold) / 2 * 1000) / 1000
    };
  });
  const calibrationBins = bins.filter(bin => bin.count > 0).map(bin => ({
    range: [bin.lower, bin.upper],
    count: bin.count,
    meanPredicted: Math.round(bin.predictedTotal / bin.count * 1000) / 1000,
    observedRate: Math.round(bin.observedTotal / bin.count * 1000) / 1000
  }));
  const expectedCalibrationError = bins.reduce((sum, bin) => sum +
    bin.count / count * (bin.count
      ? Math.abs(bin.predictedTotal / bin.count - bin.observedTotal / bin.count)
      : 0), 0);
  return {
    count,
    accuracy: Math.round(correct / count * 1000) / 10,
    threshold: 0.5,
    predictedPositiveCount: truePositive + falsePositive,
    actualPositiveCount,
    actualNegativeCount,
    positiveClassRate: Math.round(actualPositiveCount / count * 1000) / 1000,
    majorityClassBaselineAccuracy: Math.round(majorityClassBaselineAccuracy * 1000) / 1000,
    accuracyLiftVsMajorityBaseline: Math.round((correct / count - majorityClassBaselineAccuracy) * 1000) / 1000,
    balancedAccuracy: balancedAccuracy == null ? null : Math.round(balancedAccuracy * 1000) / 1000,
    classImbalanceWarning: actualPositiveCount === 0 || actualNegativeCount === 0,
    truePositiveCount: truePositive,
    falsePositiveCount: falsePositive,
    falseNegativeCount: falseNegative,
    trueNegativeCount: trueNegative,
    precision: truePositive + falsePositive
      ? Math.round(truePositive / (truePositive + falsePositive) * 1000) / 1000
      : null,
    falseDiscoveryRate: truePositive + falsePositive
      ? Math.round(falsePositive / (truePositive + falsePositive) * 1000) / 1000
      : null,
    falsePositiveRate: falsePositive + trueNegative
      ? Math.round(falsePositive / (falsePositive + trueNegative) * 1000) / 1000
      : null,
    recall: truePositive + falseNegative
      ? Math.round(truePositive / (truePositive + falseNegative) * 1000) / 1000
      : null,
    brier: Math.round(brier / count * 10000) / 10000,
    logLoss: Math.round(logLoss / count * 10000) / 10000,
    meanPredictedProbability: Math.round(predictedTotal / count * 1000) / 1000,
    observedRate: Math.round(observedTotal / count * 1000) / 1000,
    expectedCalibrationError: Math.round(expectedCalibrationError * 10000) / 10000,
    thresholdDiagnostics,
    calibrationBins
  };
}

/**
 * Out-of-time, one-row-per-match evaluation. The learned model is never
 * returned as a live forecast: this function only reports held-out metrics.
 */
function evaluateChronologicalEnsemble(history, options = {}) {
  const requestedMinimumTrain = Number(options.minimumTrainMatches);
  // Use at least ten training matches per feature by default to reduce
  // coefficient variance; explicit lower values remain available for tests.
  const minimumTrain = Number.isFinite(requestedMinimumTrain) && requestedMinimumTrain > 0
    ? Math.max(30, Math.floor(requestedMinimumTrain))
    : Math.max(100, FEATURE_NAMES.length * 10);
  const minimumTest = Math.max(15, Number(options.minimumTestMatches) || 30);
  const marketTypes = options.marketTypes || MARKET_TYPES;
  const byMarket = {};
  for (const marketType of marketTypes) {
    const marketRows = (Array.isArray(history) ? history : []).filter(row =>
      row?.predictionType === marketType
    );
    const resolvedRows = marketRows.filter(row => row.resolved === true &&
      typeof row.outcome === 'boolean' && row.matchId != null
    );
    const featureRows = resolvedRows.filter(row =>
      Boolean(row.modelFeatures) && Boolean(buildFeatureVector(row))
    );
    const featureCoverage = {
      historyRows: marketRows.length,
      resolvedRows: resolvedRows.length,
      featureRows: featureRows.length,
      excludedMissingFeatures: resolvedRows.length - featureRows.length
    };
    const selected = uniqueFirstRows(history, marketType)
      .map(item => ({ ...item, vector: buildFeatureVector(item.row) }))
      .filter(item => item.vector);
    const splitAt = Math.floor(selected.length * 0.7);
    const initialTrain = selected.slice(0, splitAt);
    const test = selected.slice(splitAt);
    // A forecast is not eligible for training until its outcome was known.
    // Purge fixtures whose resolution happened at/after the first test forecast.
    const testStartMs = test.length ? Date.parse(test[0].row.createdAt) : Infinity;
    const train = initialTrain.filter(item => {
      const resolvedAtMs = Date.parse(item.row.resolvedAt || '');
      return Number.isFinite(resolvedAtMs) && resolvedAtMs < testStartMs;
    });
    const purgedTrainMatches = initialTrain.length - train.length;
    if (train.length < minimumTrain || test.length < minimumTest) {
      byMarket[marketType] = {
        ...featureCoverage,
        available: false,
        sampleMatches: selected.length,
        trainMatches: train.length,
        testMatches: test.length,
        purgedTrainMatches,
        reason: 'Kronolojik doğrulama için bağımsız ve test başlangıcından önce sonuçlanmış eğitim maçları yetersiz.'
      };
      continue;
    }
    const labels = train.map(item => item.row.outcome ? 1 : 0);
    if (new Set(labels).size < 2) {
      byMarket[marketType] = {
        ...featureCoverage,
        available: false, sampleMatches: selected.length,
        trainMatches: train.length, testMatches: test.length, purgedTrainMatches,
        reason: 'Eğitim kümesinde iki sonuç sınıfı da bulunmalı.'
      };
      continue;
    }
    const model = fitLogisticRegression(train.map(item => item.vector), labels, options);
    const testVectors = test.map(item => item.vector);
    const testLabels = test.map(item => item.row.outcome ? 1 : 0);
    const learned = scoreProbabilities(testVectors.map(vector => model.predict(vector)), testLabels);
    const liveRows = test.filter(item =>
      liveModelProbabilityForRow(item.row) != null
    );
    const live = scoreProbabilities(
      liveRows.map(item => liveModelProbabilityForRow(item.row) / 100),
      liveRows.map(item => item.row.outcome ? 1 : 0)
    );
    const learnedOnLiveSample = scoreProbabilities(
      liveRows.map(item => model.predict(item.vector)),
      liveRows.map(item => item.row.outcome ? 1 : 0)
    );
    const historicalRows = test.filter(item =>
      numberOrNull(item.row.modelFeatures.historicalProbability) != null
    );
    // Keep broad historical coverage as a diagnostic, but compare models
    // only on the exact same held-out matches where all compared forecasts exist.
    const historical = scoreProbabilities(historicalRows.map(item =>
      Number(item.row.modelFeatures.historicalProbability) / 100
    ), historicalRows.map(item => item.row.outcome ? 1 : 0));
    const liveHistoricalRows = historicalRows.filter(item =>
      liveModelProbabilityForRow(item.row) != null
    );
    const historicalOnLiveSample = scoreProbabilities(
      liveHistoricalRows.map(item => Number(item.row.modelFeatures.historicalProbability) / 100),
      liveHistoricalRows.map(item => item.row.outcome ? 1 : 0)
    );
    const liveOnHistoricalSample = scoreProbabilities(
      liveHistoricalRows.map(item => liveModelProbabilityForRow(item.row) / 100),
      liveHistoricalRows.map(item => item.row.outcome ? 1 : 0)
    );
    const learnedOnHistoricalSample = scoreProbabilities(
      liveHistoricalRows.map(item => model.predict(item.vector)),
      liveHistoricalRows.map(item => item.row.outcome ? 1 : 0)
    );
    const groups = [...new Set(FEATURE_NAMES.map(featureGroup))];
    const ablationImpact = groups.map(group => {
      const retainedIndexes = FEATURE_NAMES.map((name, index) => ({ name, index }))
        .filter(item => featureGroup(item.name) !== group)
        .map(item => item.index);
      const ablatedModel = fitLogisticRegression(
        train.map(item => item.vector), labels,
        { ...options, featureIndexes: retainedIndexes }
      );
      const ablatedMetrics = scoreProbabilities(
        testVectors.map(vector => ablatedModel.predict(vector)), testLabels
      );
      return {
        group,
        brierDeltaWhenRemoved: Math.round((ablatedMetrics.brier - learned.brier) * 10000) / 10000,
        logLossDeltaWhenRemoved: Math.round((ablatedMetrics.logLoss - learned.logLoss) * 10000) / 10000
      };
    });
    const positiveImpact = ablationImpact.reduce((sum, item) =>
      sum + Math.max(0, item.brierDeltaWhenRemoved), 0);
    const relativeSignalShares = ablationImpact.map(item => ({
      group: item.group,
      positiveBrierImpactSharePercent: positiveImpact
        ? Math.round(Math.max(0, item.brierDeltaWhenRemoved) / positiveImpact * 1000) / 10
        : 0
    })).sort((a, b) => b.positiveBrierImpactSharePercent - a.positiveBrierImpactSharePercent);
    byMarket[marketType] = {
      ...featureCoverage,
      available: true,
      sampleMatches: selected.length,
      trainMatches: train.length,
      testMatches: test.length,
      purgedTrainMatches,
      trainThrough: train[train.length - 1].row.createdAt,
      trainingOutcomeKnownThrough: train.reduce((latest, item) =>
        Date.parse(item.row.resolvedAt) > Date.parse(latest)
          ? item.row.resolvedAt : latest, train[0].row.resolvedAt),
      testFrom: test[0].row.createdAt,
      liveModel: live,
      learnedOnLiveSample,
      liveComparisonMatches: liveRows.length,
      historicalReference: historical,
      historicalOnLiveSample,
      liveOnHistoricalSample,
      learnedOnHistoricalSample,
      historicalCoverageMatches: historicalRows.length,
      historicalLiveComparisonMatches: liveHistoricalRows.length,
      historicalBeatsLiveBrierOnSameMatches: Boolean(
        historicalOnLiveSample && liveOnHistoricalSample &&
        historicalOnLiveSample.brier < liveOnHistoricalSample.brier
      ),
      historicalBeatsLiveLogLossOnSameMatches: Boolean(
        historicalOnLiveSample && liveOnHistoricalSample &&
        historicalOnLiveSample.logLoss < liveOnHistoricalSample.logLoss
      ),
      learnedBeatsLiveBrierOnHistoricalMatches: Boolean(
        learnedOnHistoricalSample && liveOnHistoricalSample &&
        learnedOnHistoricalSample.brier < liveOnHistoricalSample.brier
      ),
      learnedBeatsHistoricalBrierOnSameMatches: Boolean(
        learnedOnHistoricalSample && historicalOnLiveSample &&
        learnedOnHistoricalSample.brier < historicalOnLiveSample.brier
      ),
      learnedBeatsHistoricalLogLossOnSameMatches: Boolean(
        learnedOnHistoricalSample && historicalOnLiveSample &&
        learnedOnHistoricalSample.logLoss < historicalOnLiveSample.logLoss
      ),
      learnedSignals: learned,
      learnedBeatsLiveBrier: Boolean(
        live && learnedOnLiveSample && learnedOnLiveSample.brier < live.brier
      ),
      learnedBeatsLiveLogLoss: Boolean(
        live && learnedOnLiveSample && learnedOnLiveSample.logLoss < live.logLoss
      ),
      relativeSignalShares,
      ablationImpact,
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


/**
 * Evaluate a candidate model with xG deliberately removed.
 * This is a shadow-only, chronological test: it masks xG on historical
 * snapshots that originally contained it, then compares the candidate with
 * the existing live model on the exact same held-out matches.
 * It does not produce or enable live predictions.
 */
function evaluateXglessShadow(history, options = {}) {
  const requestedTrain = Number(options.minimumTrainMatches);
  const minimumTrain = Number.isFinite(requestedTrain) && requestedTrain > 0
    ? Math.max(30, Math.floor(requestedTrain)) : 100;
  const minimumTest = Math.max(15, Number(options.minimumTestMatches) || 30);
  const marketTypes = options.marketTypes || MARKET_TYPES;
  // The pressure xG delta is also derived from xG. Excluding only the
  // direct metric would let xG leak into the supposedly xG-less candidate.
  const excluded = new Set([
    'xgRate', 'xgRateMissing', 'xgPerShot', 'xgPerShotMissing',
    'teamPressureXgRate', 'teamPressureXgRateMissing'
  ]);
  const featureIndexes = FEATURE_NAMES
    .map((name, index) => ({ name, index }))
    .filter(item => !excluded.has(item.name))
    .map(item => item.index);
  const byMarket = {};

  for (const marketType of marketTypes) {
    const selected = uniqueFirstRows(history, marketType)
      .filter(item => metricFor(item.row.modelFeatures?.metrics || {}, 'xg', 'total') != null)
      .map(item => {
        const metrics = { ...(item.row.modelFeatures?.metrics || {}) };
        delete metrics.xg;
        delete metrics.xgHome;
        delete metrics.xgAway;
        const maskedRow = {
          ...item.row,
          modelFeatures: { ...item.row.modelFeatures, metrics }
        };
        return {
          ...item,
          maskedRow,
          vector: buildFeatureVector(maskedRow)
        };
      })
      .filter(item => item.vector);

    // Separately evaluate fixtures whose real provider xG was absent.
    // This is not the masked-xG comparison above: it measures actual missing-xG
    // coverage and never mixes xG-present fixtures into this cohort.
    const xgMissingSelected = uniqueFirstRows(history, marketType)
      .filter(item => metricFor(item.row.modelFeatures?.metrics || {}, 'xg', 'total') == null)
      .map(item => ({ ...item, vector: buildFeatureVector(item.row) }))
      .filter(item => item.vector);
    const missingSplitAt = Math.floor(xgMissingSelected.length * 0.7);
    const missingInitialTrain = xgMissingSelected.slice(0, missingSplitAt);
    const missingTest = xgMissingSelected.slice(missingSplitAt);
    const missingTestStartMs = missingTest.length
      ? Date.parse(missingTest[0].row.createdAt) : Infinity;
    const missingTrain = missingInitialTrain.filter(item => {
      const resolvedAtMs = Date.parse(item.row.resolvedAt || '');
      return Number.isFinite(resolvedAtMs) && resolvedAtMs < missingTestStartMs;
    });
    const missingBase = {
      available: false,
      sampleMatches: xgMissingSelected.length,
      trainMatches: missingTrain.length,
      testMatches: missingTest.length,
      purgedTrainMatches: missingInitialTrain.length - missingTrain.length,
      mode: 'actual_xg_missing_cohort'
    };
    let xgMissingCohort;
    if (missingTrain.length < minimumTrain || missingTest.length < minimumTest) {
      xgMissingCohort = {
        ...missingBase,
        reason: 'Gerçek xG eksik maçlarda kronolojik test için yeterli bağımsız maç yok.'
      };
    } else {
      const missingLabels = missingTrain.map(item => item.row.outcome ? 1 : 0);
      if (new Set(missingLabels).size < 2) {
        xgMissingCohort = {
          ...missingBase,
          reason: 'xG eksik eğitim kümesinde hem gol oldu hem gol olmadı sonucu bulunmalı.'
        };
      } else {
        const missingModel = fitLogisticRegression(
          missingTrain.map(item => item.vector),
          missingLabels,
          { ...options, featureIndexes }
        );
        const missingTestLabels = missingTest.map(item => item.row.outcome ? 1 : 0);
        const missingCandidate = scoreProbabilities(
          missingTest.map(item => missingModel.predict(item.vector)),
          missingTestLabels
        );
        const missingBaseRate = missingLabels.reduce((sum, value) => sum + value, 0) /
          missingLabels.length;
        const missingBaseline = scoreProbabilities(
          missingTest.map(() => missingBaseRate),
          missingTestLabels
        );
        xgMissingCohort = {
          ...missingBase,
          available: Boolean(missingCandidate),
          xglessCandidate: missingCandidate,
          trainingPositiveRateBaseline: missingBaseline,
          brierDeltaVsBaseRate: missingCandidate && missingBaseline
            ? Math.round((missingCandidate.brier - missingBaseline.brier) * 10000) / 10000
            : null,
          note: 'Yalnızca gerçek sağlayıcı xG verisi bulunmayan bağımsız maçlar; xG ve xG türevleri modele alınmaz.'
        };
      }
    }

    const splitAt = Math.floor(selected.length * 0.7);
    const initialTrain = selected.slice(0, splitAt);
    const test = selected.slice(splitAt);
    const testStartMs = test.length ? Date.parse(test[0].row.createdAt) : Infinity;
    const train = initialTrain.filter(item => {
      const resolvedAtMs = Date.parse(item.row.resolvedAt || '');
      return Number.isFinite(resolvedAtMs) && resolvedAtMs < testStartMs;
    });
    const base = {
      available: false,
      sampleMatches: selected.length,
      trainMatches: train.length,
      testMatches: test.length,
      purgedTrainMatches: initialTrain.length - train.length,
      mode: 'shadow_only_xg_masked'
    };
    if (train.length < minimumTrain || test.length < minimumTest) {
      byMarket[marketType] = {
        ...base,
        xgMissingCohort,
        reason: 'xG çıkarılmış kronolojik gölge testi için yeterli bağımsız maç yok.'
      };
      continue;
    }
    const labels = train.map(item => item.row.outcome ? 1 : 0);
    if (new Set(labels).size < 2) {
      byMarket[marketType] = {
        ...base,
        xgMissingCohort,
        reason: 'Eğitim kümesinde hem gol oldu hem gol olmadı sonucu bulunmalı.'
      };
      continue;
    }

    const model = fitLogisticRegression(
      train.map(item => item.vector),
      labels,
      { ...options, featureIndexes }
    );
    const testLabels = test.map(item => item.row.outcome ? 1 : 0);
    const candidate = scoreProbabilities(
      test.map(item => model.predict(item.vector)),
      testLabels
    );

    // Remove one signal family at a time, refit on training data only,
    // and measure the change on the exact same held-out matches.
    const signalFamilies = [
      { name: 'isabetli_sut', signals: ['shotsOnTargetRate', 'shotAccuracy'] },
      { name: 'toplam_sut', signals: ['shotsRate', 'shotAccuracy'] },
      { name: 'tehlikeli_atak', signals: ['dangerousAttacksRate'] },
      { name: 'atak', signals: ['attacksRate'] },
      { name: 'topa_sahip_olma', signals: ['possessionEdge'] },
      { name: 'korner', signals: ['cornerRate'] },
      { name: 'kart', signals: ['ownRedCards', 'opponentRedCards', 'ownYellowCards', 'opponentYellowCards'] },
      { name: 'faul', signals: ['ownFoulsRate', 'opponentFoulsRate'] },
      { name: 'buyuk_firsat', signals: ['bigChanceRate'] },
      { name: 'sut_isabet_orani', signals: ['shotAccuracy'] },
      { name: 'kurtaris', signals: ['ownSavesRate', 'opponentSavesRate'] },
      { name: 'momentum', signals: ['momentumAdjustment'] },
      { name: 'takim_canli_baskisi', signals: [
        'teamPressureShotsRate', 'teamPressureShotsOnTargetRate',
        'teamPressureDangerousAttacksRate', 'teamPressureCornersRate',
        'teamPressureXgRate', 'teamPressureBigChanceRate'
      ] },
      { name: 'gecmis_olasilik', signals: ['historicalProbability', 'historicalAvailable', 'historicalSampleStrength'] }
    ];
    const fullFeatureModel = fitLogisticRegression(
      train.map(item => item.vector),
      labels,
      { ...options, featureIndexes: FEATURE_NAMES.map((_, index) => index) }
    );
    const fullFeatureScore = scoreProbabilities(
      test.map(item => fullFeatureModel.predict(item.vector)),
      testLabels
    );
    const noXgIndexes = FEATURE_NAMES
      .map((name, index) => ({ name, index }))
      .filter(item => !excluded.has(item.name))
      .map(item => item.index);
    const noXgModel = fitLogisticRegression(
      train.map(item => item.vector),
      labels,
      { ...options, featureIndexes: noXgIndexes }
    );
    const noXgScoreOnSameMatches = scoreProbabilities(
      test.map(item => noXgModel.predict(item.vector)),
      testLabels
    );
    const xgContribution = fullFeatureScore && noXgScoreOnSameMatches ? {
      fullFeatureModel: fullFeatureScore,
      withoutXgSameMatches: noXgScoreOnSameMatches,
      brierDeltaWhenXgRemoved: Math.round((noXgScoreOnSameMatches.brier - fullFeatureScore.brier) * 10000) / 10000,
      logLossDeltaWhenXgRemoved: Math.round((noXgScoreOnSameMatches.logLoss - fullFeatureScore.logLoss) * 10000) / 10000,
      accuracyDeltaWhenXgRemoved: Math.round((noXgScoreOnSameMatches.accuracy - fullFeatureScore.accuracy) * 10) / 10
    } : null;

    const ablationImpact = signalFamilies.map(family => {
      const removed = new Set(family.signals);
      const retainedIndexes = FEATURE_NAMES
        .map((name, index) => ({ name, index }))
        .filter(item => !removed.has(item.name) &&
          !removed.has(item.name.replace(/Missing$/, '')))
        .map(item => item.index);
      const ablatedModel = fitLogisticRegression(
        train.map(item => item.vector),
        labels,
        { ...options, featureIndexes: retainedIndexes }
      );
      const ablated = scoreProbabilities(
        test.map(item => ablatedModel.predict(item.vector)),
        testLabels
      );
      return {
        signal: family.name,
        brierDeltaWhenRemoved: ablated && candidate
          ? Math.round((ablated.brier - candidate.brier) * 10000) / 10000 : null,
        logLossDeltaWhenRemoved: ablated && candidate
          ? Math.round((ablated.logLoss - candidate.logLoss) * 10000) / 10000 : null,
        accuracyDeltaWhenRemoved: ablated && candidate
          ? Math.round((ablated.accuracy - candidate.accuracy) * 10) / 10 : null
      };
    }).sort((a, b) =>
      (b.brierDeltaWhenRemoved ?? -Infinity) - (a.brierDeltaWhenRemoved ?? -Infinity)
    );

    const liveRows = test.filter(item =>
      liveModelProbabilityForRow(item.row) != null
    );
    const sameMatchCandidate = scoreProbabilities(
      liveRows.map(item => model.predict(item.vector)),
      liveRows.map(item => item.row.outcome ? 1 : 0)
    );
    const currentModel = scoreProbabilities(
      liveRows.map(item => liveModelProbabilityForRow(item.row) / 100),
      liveRows.map(item => item.row.outcome ? 1 : 0)
    );
    byMarket[marketType] = {
      ...base,
      xgMissingCohort,
      available: Boolean(candidate),
      xglessCandidate: candidate,
      xglessCandidateSameMatches: sameMatchCandidate,
      signalAblationImpact: ablationImpact,
      xgContribution,
      currentModelSameMatches: currentModel,
      comparisonMatches: liveRows.length,
      brierDeltaVsCurrent: sameMatchCandidate && currentModel
        ? Math.round((sameMatchCandidate.brier - currentModel.brier) * 10000) / 10000
        : null,
      logLossDeltaVsCurrent: sameMatchCandidate && currentModel
        ? Math.round((sameMatchCandidate.logLoss - currentModel.logLoss) * 10000) / 10000
        : null,
      accuracyDeltaVsCurrent: sameMatchCandidate && currentModel
        ? Math.round((sameMatchCandidate.accuracy - currentModel.accuracy) * 10) / 10
        : null,
      note: 'Genel aday ölçümü tüm test maçlarını; mevcut model karşılaştırması ise yalnızca iki modelin de tahmini bulunan aynı maçları kullanır. xG, xG/şut ve bunların eksik-veri işaretleri modelden çıkarılmıştır. Test xG verisi bulunan geçmiş maçlarda xG maskelenerek yapılır; gerçek xG eksik maçlara genelleme garantisi değildir.'
    };
  }

  return {
    enabled: true,
    mode: 'shadow_only_no_live_predictions',
    trainingPolicy: 'Kronolojik %70 eğitim / %30 test; test başlangıcından sonra sonuçlanan eğitim maçları dışarıda bırakılır.',
    minimumTrainMatches: minimumTrain,
    minimumTestMatches: minimumTest,
    excludedFeatures: [...excluded],
    byMarket,
    note: 'Bu rapor yalnızca xG olmadan çalışan adayın geçmiş testidir. Canlı OLUR/OLMAZ motorunu veya tahminleri değiştirmez.'
  };
}


/**
 * Train and evaluate a five-minute goal-window model from verified event labels.
 * Match IDs, not snapshots, define the chronological train/test split so a
 * fixture can never leak snapshots into both sets. This is diagnostics only.
 */
function evaluateGoalWindowShadow(observations, results, options = {}) {
  const { labelFutureGoalWindow, labelFromScoreSnapshots } = require('./goal-window-labels');
  const horizonMinutes = Math.max(1, Math.min(15, Number(options.horizonMinutes) || 5));
  const minimumTrainMatches = Math.max(30, Math.floor(Number(options.minimumTrainMatches) || 100));
  const minimumTestMatches = Math.max(15, Math.floor(Number(options.minimumTestMatches) || 30));
  const resultsById = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    const id = String(result?.matchId ?? result?.id ?? '');
    if (id && Array.isArray(result.events)) resultsById.set(id, result);
  }

  const byMarket = {};
  const eligible = [];
  const excluded = {};
  const seen = new Set();
  for (const row of Array.isArray(observations) ? observations : []) {
    const market = String(row?.predictionType || '');
    if (market !== 'first_half_total' && market !== 'second_half_total') continue;
    const matchId = String(row?.matchId ?? '');
    const snapshotId = String(row?.id ?? '');
    if (!matchId || !snapshotId || seen.has(snapshotId)) continue;
    seen.add(snapshotId);
    const result = resultsById.get(matchId);
    if (!result) {
      excluded.result_or_events_missing = (excluded.result_or_events_missing || 0) + 1;
      continue;
    }
    const createdAtMs = Date.parse(row.createdAt || '');
    const resolvedAtMs = Date.parse(result.finishedAt || '');
    if (!Number.isFinite(createdAtMs) || !Number.isFinite(resolvedAtMs) ||
        resolvedAtMs <= createdAtMs) {
      excluded.snapshot_or_result_time_missing = (excluded.snapshot_or_result_time_missing || 0) + 1;
      continue;
    }
    let label = labelFutureGoalWindow({
      ...row, half: row.half, minute: row.minute, addedMinute: row.addedMinute
    }, result.events, horizonMinutes);
    if ((!label.eligible || !label.outcome) && result.eventsComplete !== true) {
      const scoreLabel = labelFromScoreSnapshots(row, observations, horizonMinutes);
      if (scoreLabel.eligible) label = scoreLabel;
    }
    if (!label.eligible) {
      const reason = label.reason || 'label_ineligible';
      excluded[reason] = (excluded[reason] || 0) + 1;
      continue;
    }
    if (!label.outcome && result.eventsComplete !== true &&
        label.source !== 'observed_score_snapshots') {
      excluded.event_timeline_not_verified_complete =
        (excluded.event_timeline_not_verified_complete || 0) + 1;
      continue;
    }
    const vector = buildFeatureVector(row);
    if (!vector) {
      excluded.features_missing = (excluded.features_missing || 0) + 1;
      continue;
    }
    eligible.push({
      row, matchId, market, vector, label: label.outcome ? 1 : 0,
      createdAtMs, resolvedAtMs
    });
  }

  for (const market of ['first_half_total', 'second_half_total']) {
    const allMarketRows = eligible.filter(item => item.market === market);
    // Repeated snapshots from one fixture are correlated, not independent
    // training examples. Select one representative snapshot per match: the
    // one closest to minute 30 (first half) or 70 (second half).
    const targetMinute = market === 'first_half_total' ? 30 : 70;
    const selectedByMatch = new Map();
    for (const item of allMarketRows) {
      const clock = numberOrNull(item.row.minute);
      const added = numberOrNull(item.row.addedMinute ?? 0) || 0;
      const distance = clock == null ? Infinity : Math.abs(clock + added - targetMinute);
      const previous = selectedByMatch.get(item.matchId);
      if (!previous || distance < previous.distance ||
          (distance === previous.distance && item.createdAtMs < previous.item.createdAtMs)) {
        selectedByMatch.set(item.matchId, { item, distance });
      }
    }
    const marketRows = [...selectedByMatch.values()].map(entry => entry.item);
    const byMatch = new Map();
    for (const item of marketRows) {
      byMatch.set(item.matchId, {
        matchId: item.matchId,
        firstSnapshotAt: item.createdAtMs,
        resolvedAtMs: item.resolvedAtMs
      });
    }
    const orderedMatches = [...byMatch.values()].sort((a, b) =>
      a.firstSnapshotAt - b.firstSnapshotAt || a.matchId.localeCompare(b.matchId)
    );
    const splitAt = Math.floor(orderedMatches.length * 0.7);
    const initialTrainIds = new Set(orderedMatches.slice(0, splitAt).map(item => item.matchId));
    const testMatches = orderedMatches.slice(splitAt);
    const testStartAt = testMatches.length ? testMatches[0].firstSnapshotAt : Infinity;
    const trainIds = new Set(orderedMatches
      .filter(item => initialTrainIds.has(item.matchId) && item.resolvedAtMs < testStartAt)
      .map(item => item.matchId));
    const train = marketRows.filter(item => trainIds.has(item.matchId));
    const testRows = marketRows.filter(item => testMatches.some(match => match.matchId === item.matchId));
    const distinctTrainMatches = trainIds.size;
    const distinctTestMatches = testMatches.length;
    const base = {
      available: false,
      horizonMinutes,
      eligibleSnapshots: allMarketRows.length,
      selectedIndependentSnapshots: marketRows.length,
      repeatedSnapshotsExcluded: allMarketRows.length - marketRows.length,
      trainSnapshots: train.length,
      testSnapshots: testRows.length,
      trainMatches: distinctTrainMatches,
      testMatches: distinctTestMatches,
      purgedTrainMatches: initialTrainIds.size - distinctTrainMatches,
      positiveRate: marketRows.length
        ? Math.round(marketRows.reduce((sum, item) => sum + item.label, 0) / marketRows.length * 1000) / 1000
        : null
    };
    if (distinctTrainMatches < minimumTrainMatches || distinctTestMatches < minimumTestMatches) {
      byMarket[market] = {
        ...base,
        reason: 'Beş dakikalık gol penceresi için bağımsız ve kronolojik olarak doğrulanabilir maç sayısı yetersiz.'
      };
      continue;
    }
    const labels = train.map(item => item.label);
    if (new Set(labels).size < 2) {
      byMarket[market] = {
        ...base,
        reason: 'Eğitim kümesinde hem gol oldu hem gol olmadı örneği bulunmalı.'
      };
      continue;
    }
    // A remaining-half historical probability is not a five-minute feature.
    const excludedNames = new Set([
      'historicalProbability', 'historicalAvailable',
      'historicalSampleStrength', 'historicalProbabilityMissing',
      'historicalAvailableMissing', 'historicalSampleStrengthMissing'
    ]);
    const fullIndexes = FEATURE_NAMES
      .map((name, index) => ({ name, index }))
      .filter(item => !excludedNames.has(item.name))
      .map(item => item.index);
    // Remove every direct and derived xG input. In particular,
    // teamPressureXgRate is an xG-derived delta and must not leak into
    // the nominally xG-less comparison.
    const noXgNames = new Set([
      'xgRate', 'xgRateMissing',
      'xgPerShot', 'xgPerShotMissing',
      'teamPressureXgRate', 'teamPressureXgRateMissing'
    ]);
    const noXgIndexes = fullIndexes.filter(index => !noXgNames.has(FEATURE_NAMES[index]));
    const fullModel = fitLogisticRegression(train.map(item => item.vector), labels, {
      ...options, featureIndexes: fullIndexes
    });
    const noXgModel = fitLogisticRegression(train.map(item => item.vector), labels, {
      ...options, featureIndexes: noXgIndexes
    });
    const testLabels = testRows.map(item => item.label);
    const fullMetrics = scoreProbabilities(
      testRows.map(item => fullModel.predict(item.vector)), testLabels
    );
    const noXgMetrics = scoreProbabilities(
      testRows.map(item => noXgModel.predict(item.vector)), testLabels
    );
    const trainingPositiveRate = labels.reduce((sum, value) => sum + value, 0) / labels.length;
    const baseRateBaseline = scoreProbabilities(
      testRows.map(() => trainingPositiveRate), testLabels
    );
    const xgRows = testRows.filter(item =>
      metricFor(item.row.modelFeatures?.metrics || {}, 'xg', 'total') != null
    );
    const missingXgRows = testRows.filter(item =>
      metricFor(item.row.modelFeatures?.metrics || {}, 'xg', 'total') == null
    );
    byMarket[market] = {
      ...base,
      available: Boolean(fullMetrics && noXgMetrics),
      fullFeatureModel: fullMetrics,
      xglessModel: noXgMetrics,
      xglessExcludedFeatures: [...noXgNames],
      xglessIncludedFeatures: noXgIndexes.map(index => FEATURE_NAMES[index]),
      trainingPositiveRate: Math.round(trainingPositiveRate * 1000) / 1000,
      testPositiveRate: Math.round(testLabels.reduce((sum, value) => sum + value, 0) / testLabels.length * 1000) / 1000,
      baseRateBaseline,
      brierDeltaVsBaseRate: fullMetrics && baseRateBaseline
        ? Math.round((fullMetrics.brier - baseRateBaseline.brier) * 10000) / 10000
        : null,
      xgPresentTestSnapshots: xgRows.length,
      xgMissingTestSnapshots: missingXgRows.length,
      xgPresentMatches: new Set(xgRows.map(item => item.matchId)).size,
      xgMissingMatches: new Set(missingXgRows.map(item => item.matchId)).size,
      note: 'Test metrikleri maç bazında ayrılmış kronolojik örneklerden hesaplanır. Bu gölge değerlendirme canlı tahmin üretmez.'
    };
  }
  return {
    enabled: true,
    mode: 'five_minute_goal_window_chronological_shadow',
    livePredictionChanged: false,
    deploymentEligible: false,
    horizonMinutes,
    minimumTrainMatches,
    minimumTestMatches,
    eligibleSnapshots: eligible.length,
    distinctMatches: new Set(eligible.map(item => item.matchId)).size,
    excluded,
    byMarket,
    note: 'Yalnızca doğrulanmış olay zaman çizelgeleriyle etiketlenen geçmiş örnekler kullanılır. Kalan-maç olasılığı kısa pencere olasılığı yerine kullanılmaz; model canlı tahmine bağlanmaz.'
  };
}


module.exports = {
  MARKET_TYPES,
  FEATURE_NAMES,
  buildFeatureVector,
  evaluateChronologicalEnsemble,
  evaluateXglessShadow,
  evaluateLiveDecisionPoints,
  evaluateGoalWindowShadow,
  scoreProbabilities
};
