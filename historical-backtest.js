'use strict';

const {
  MODEL_VERSION,
  estimateHistoricalGoalProbability,
  buildExcludedMatchIds,
  minuteBucket,
  parseScoreState
} = require('./historical-baseline');

function validTimestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function dedupeEvaluationTargets(rows) {
  const chosen = new Map();
  for (const row of rows) {
    const bucket = minuteBucket(row.minute, row.addedMinute ?? 0);
    const score = parseScoreState(row.score);
    if (bucket == null || score == null) continue;
    const key = [row.matchId, row.predictionType, bucket, score.home, score.away].join('|');
    const center = bucket * 5 + 2.5;
    const elapsedMinute = Number(row.minute) + Number(row.addedMinute ?? 0);
    const distance = Math.abs(elapsedMinute - center);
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
  const byMatch = new Map();
  for (const item of forecasts) {
    const key = String(item.matchId);
    const group = byMatch.get(key) || {
      probability: 0, outcome: 0, brier: 0, logLoss: 0, count: 0
    };
    const p = Math.max(1e-6, Math.min(1 - 1e-6, item.probability / 100));
    const outcome = item.outcome ? 1 : 0;
    group.probability += p;
    group.outcome += outcome;
    group.brier += (p - outcome) ** 2;
    group.logLoss -= outcome * Math.log(p) + (1 - outcome) * Math.log(1 - p);
    group.count += 1;
    byMatch.set(key, group);
  }
  const matchAverages = [...byMatch.values()].map(group => ({
    probability: group.probability / group.count,
    outcome: group.outcome / group.count,
    brier: group.brier / group.count,
    logLoss: group.logLoss / group.count
  }));
  const distinctMatches = matchAverages.length;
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

  // Average each metric within a match first, then across matches.
  // This preserves proper per-snapshot Brier/log-loss while ensuring that
  // a match with many snapshots cannot dominate the headline score.
  let brier = 0;
  let logLoss = 0;
  let successes = 0;
  let predicted = 0;
  for (const item of matchAverages) {
    brier += item.brier;
    logLoss += item.logLoss;
    successes += item.outcome;
    predicted += item.probability;
  }
  const observedRate = successes / distinctMatches;
  const meanPredictedProbability = predicted / distinctMatches;
  return {
    forecastCount: count,
    distinctMatches,
    abstentions: items.length - count,
    coverage: items.length ? count / items.length : 0,
    brierScore: brier / distinctMatches,
    logLoss: logLoss / distinctMatches,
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
  priorStrength,
  results
} = {}) {
  if (!Array.isArray(observations) || minDistinctMatches == null || priorStrength == null ||
      !Array.isArray(results)) {
    return { available: false, reason: 'Gözlem listesi, sonuç durumları ve doğrulama parametreleri gerekli.', markets: [] };
  }
  const excluded = buildExcludedMatchIds(results);

  const targets = dedupeEvaluationTargets(observations.filter(row =>
    row && row.resolved === true && !excluded.has(String(row.matchId)) &&
    typeof row.outcome === 'boolean' && row.matchId != null &&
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
      results,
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
    modelVersion: MODEL_VERSION,
    evaluationMode: 'strict_chronological_walk_forward',
    targetObservationCount: targets.length,
    distinctTargetMatches: new Set(targets.map(row => String(row.matchId))).size,
    markets,
    notes: [
      'Her hedef tahmin yalnızca kendisinden önce sonucu kesinleşmiş maçları kullanır.',
      'Hedef maç kendi eğitim örnekleminden çıkarılır.',
      'Aynı maçın aynı pazar/dakika dilimi/tam skor durumundaki tekrarları tek değerlendirme gözlemine indirilir.',
      'Farklı dakika dilimlerindeki aynı maç gözlemleri ilişkili olabilir; güven aralıkları maç kümeli bootstrap ile ayrıca hesaplanmalıdır.'
    ]
  };
}

module.exports = { walkForwardHistoricalBacktest };
