'use strict';

// Approved Gol Radarı live model weights. The nine percentages total 100%.
const MODEL_METRICS = Object.freeze([
  Object.freeze({ key: 'xg', weight: 0.40, conversion: 1.00 }),
  Object.freeze({ key: 'shotsOnTarget', weight: 0.25, conversion: 0.30 }),
  Object.freeze({ key: 'shots', weight: 0.15, conversion: 0.10 }),
  Object.freeze({ key: 'dangerousAttacks', weight: 0.07, conversion: 0.03 }),
  Object.freeze({ key: 'attacks', weight: 0.02, conversion: 0.013 }),
  Object.freeze({ key: 'possession', weight: 0.01, conversion: 0.013 }),
  Object.freeze({ key: 'corners', weight: 0.04, conversion: 0.04 }),
  Object.freeze({ key: 'cardEffect', weight: 0.03, conversion: 0.25 }),
  Object.freeze({ key: 'foulPressure', weight: 0.03, conversion: 0.20 })
]);

const TOTAL_WEIGHT = MODEL_METRICS.reduce((sum, metric) => sum + metric.weight, 0);
const XG_WEIGHT = MODEL_METRICS.find(metric => metric.key === 'xg').weight;
const NON_XG_WEIGHT = TOTAL_WEIGHT - XG_WEIGHT;

function validMetric(value) {
  if (value == null || value === '') return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0;
}

function buildWeightedSignal(values = {}) {
  const hasRealXg = validMetric(values.xg);
  const candidateWeights = {};
  const effectiveWeights = {};
  const availableMetrics = [];
  const missingMetrics = [];
  let availableWeight = 0;

  // Preserve the approved xG fallback: when xG is absent, distribute its
  // 40% proportionally across the other eight approved metrics.
  for (const metric of MODEL_METRICS) {
    candidateWeights[metric.key] = metric.key === 'xg'
      ? (hasRealXg ? metric.weight : 0)
      : (hasRealXg
          ? metric.weight
          : metric.weight + XG_WEIGHT * (metric.weight / NON_XG_WEIGHT));

    if (validMetric(values[metric.key])) {
      availableMetrics.push(metric.key);
      availableWeight += candidateWeights[metric.key];
    } else {
      missingMetrics.push(metric.key);
    }
  }

  // Missing metrics are not treated as zero. Their share is redistributed
  // proportionally across metrics that actually arrived. Coverage remains
  // pre-normalized so the existing data-quality gate is not bypassed.
  for (const metric of MODEL_METRICS) {
    effectiveWeights[metric.key] = availableWeight > 0 && validMetric(values[metric.key])
      ? candidateWeights[metric.key] / availableWeight
      : 0;
  }

  const value = availableMetrics.length
    ? MODEL_METRICS.reduce((sum, metric) => {
        if (!validMetric(values[metric.key])) return sum;
        return sum + Number(values[metric.key]) * metric.conversion * effectiveWeights[metric.key];
      }, 0)
    : null;

  return {
    value,
    coverage: Math.min(1, availableWeight / TOTAL_WEIGHT),
    hasRealXg,
    redistributedForMissingXg: !hasRealXg,
    redistributedForMissingMetrics: missingMetrics.length > (hasRealXg ? 0 : 1),
    effectiveWeights,
    candidateWeights,
    availableMetrics,
    missingMetrics
  };
}

module.exports = {
  MODEL_METRICS,
  buildWeightedSignal
};
