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
  const effectiveWeights = {};
  const availableMetrics = [];
  const missingMetrics = [];
  let value = 0;
  let coverage = 0;

  for (const metric of MODEL_METRICS) {
    const effectiveWeight = metric.key === 'xg'
      ? (hasRealXg ? metric.weight : 0)
      : (hasRealXg
          ? metric.weight
          : metric.weight + XG_WEIGHT * (metric.weight / NON_XG_WEIGHT));
    effectiveWeights[metric.key] = effectiveWeight;

    if (!validMetric(values[metric.key])) {
      missingMetrics.push(metric.key);
      continue;
    }

    const numeric = Number(values[metric.key]);
    value += numeric * metric.conversion * effectiveWeight;
    coverage += effectiveWeight;
    availableMetrics.push(metric.key);
  }

  return {
    value: availableMetrics.length ? value : null,
    coverage: Math.min(1, coverage / TOTAL_WEIGHT),
    hasRealXg,
    redistributedForMissingXg: !hasRealXg,
    effectiveWeights,
    availableMetrics,
    missingMetrics
  };
}

module.exports = {
  MODEL_METRICS,
  buildWeightedSignal
};
