'use strict';

const {
  estimateHistoricalGoalProbability,
  minuteBucket,
  parseScoreDiff
} = require('./historical-baseline');

function validTimestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function dedupeEvaluationTargets(rows) {
  const chosen = new Map();
  for (const row of rows) {
    const bucket = minuteBucket(row.minute, row.addedMinute ?? 0);
    const scoreDiff = parseScoreDiff(row.score);
    if (bucket == null || scoreDiff == null) continue;
    const key = [row.matchId, row.predictionType, bucket, scoreDiff].join('|');
    const center = bucket * 5 + 2.5;
    const distance = Math.abs(Number(row.minute) - center);
    const createdAt = validTimestamp(row.createdAt) ?? Infinity;
    const previous = chosen.get(key);
    if (!previous || distance < previous.distance ||
        (distance === previous.distance && createdAt < previous.createdAt)) {
      chosen.set(key, { row, distance, createdAt });
    }
  }
  return [...chosen.values()].map(item => item.row);
}

function summarize(items) {
  const forecasts = items.filter(item => item.probability != null);
  const count = forecasts.length;
  const distinctMatches = new Set(forecasts.map(item => String(item.matchId))).size;
  if (!count) {
    return {
      forecastCount: 0,
      distinctMatches: 0,
      abstentions: items.length,
      coverage: 0,
      brierScore: null,
      logLoss: null,
      observedRate: null,
      meanPredictedProbability: null,
      calibrationGap: null
    };
  }

  let brier = 0;
  let logLoss = 0;
  let successes = 0;
  let predicted = 0;
  for (const item of forecasts) {
    const p = Math.max(1e-6, Math.min(1 - 1e-6, item.probability / 100));
    const outcome = item.outcome ? 1 : 0;
    brier += (p - outcome) ** 2;
    logLoss -= outcome * Math.log(p) + (1 - outcome) * Math.log(1 - p);
    successes += outcome;
    predicted += p;
  }
  const observedRate = successes / count;
  const meanPredictedProbability = predicted / count;
  return {
    forecastCount: count,
    distinctMatches,
    abstentions: items.length - count,
    coverage: items.length ? count / items.length : 0,
    brierScore: brier / count,
    logLoss: logLoss / count,
    observedRate,
    meanPredictedProbability,
    calibrationGap: Math.abs(observedRate - meanPredictedProbability)
  };
}

/**
 * Strict chronological walk-forward evaluation. A target forecast can only
 * use outcomes resolved before that forecast was created. All snapshots from
 * the target match are excluded from its training sample.
 */
function walkForwardHistoricalBacktest({
  observations,
  minDistinctMatches,
  priorStrength
} = {}) {
  if (!Array.isArray(observations) || minDistinctMatches == null || priorStrength == null) {
    return { available: false, reason: 'Gözlem listesi ve doğrulama parametreleri gerekli.', markets: [] };
  }

  const targets = dedupeEvaluationTargets(observations.filter(row =>
    row && typeof row.outcome === 'boolean' &&
    row.matchId != null &&
    validTimestamp(row.createdAt) != null &&
    validTimestamp(row.resolvedAt) != null &&
    validTimestamp(row.resolvedAt) >= validTimestamp(row.createdAt)
  )).sort((a, b) => validTimestamp(a.createdAt) - validTimestamp(b.createdAt));

  if (!targets.length) {
    return { available: false, reason: 'Sonucu doğrulanmış değerlendirme gözlemi yok.', markets: [] };
  }

  const evaluated = [];
  for (const target of targets) {
    const estimate = estimateHistoricalGoalProbability({
      observations,
      query: {
        matchId: target.matchId,
        predictionType: target.predictionType,
        minute: target.minute,
        addedMinute: target.addedMinute ?? 0,
        score: target.score,
        league: target.league,
        asOf: target.createdAt
      },
      minDistinctMatches,
      priorStrength
    });

    evaluated.push({
      matchId: target.matchId,
      predictionType: target.predictionType,
      minuteBucket: minuteBucket(target.minute, target.addedMinute ?? 0),
      score: target.score,
      outcome: target.outcome,
      probability: estimate.available ? estimate.probability : null,
      specificity: estimate.specificity || null,
      trainingMatches: estimate.distinctMatchCount || 0
    });
  }

  const marketTypes = [...new Set(evaluated.map(row => row.predictionType))].sort();
  const markets = marketTypes.map(predictionType => {
    const rows = evaluated.filter(row => row.predictionType === predictionType);
    const byMinuteBucket = [...new Set(rows.map(row => row.minuteBucket))]
      .sort((a, b) => a - b)
      .map(bucket => ({
        minuteBucket: bucket,
        ...summarize(rows.filter(row => row.minuteBucket === bucket))
      }));
    return {
      predictionType,
      ...summarize(rows),
      byMinuteBucket
    };
  });

  return {
    available: true,
    modelVersion: 'historical-minute-score-v1',
    evaluationMode: 'strict_chronological_walk_forward',
    targetObservationCount: targets.length,
    distinctTargetMatches: new Set(targets.map(row => String(row.matchId))).size,
    markets,
    notes: [
      'Her hedef tahmin yalnızca kendisinden önce sonucu kesinleşmiş maçları kullanır.',
      'Hedef maç kendi eğitim örnekleminden çıkarılır.',
      'Aynı maçın aynı pazar/dakika dilimi/skor farkındaki tekrarları tek değerlendirme gözlemine indirilir.',
      'Farklı dakika dilimlerindeki aynı maç gözlemleri ilişkili olabilir; güven aralıkları maç kümeli bootstrap ile ayrıca hesaplanmalıdır.'
    ]
  };
}

module.exports = { walkForwardHistoricalBacktest };
