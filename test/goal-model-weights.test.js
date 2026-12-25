'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MODEL_METRICS, buildWeightedSignal } = require('../goal-model-weights');

test('approved nine model weights total exactly 100 percent', () => {
  const total = MODEL_METRICS.reduce((sum, metric) => sum + metric.weight, 0);
  assert.ok(Math.abs(total - 1) < 1e-12);
  assert.deepEqual(MODEL_METRICS.map(metric => metric.weight), [
    0.40, 0.25, 0.15, 0.07, 0.02, 0.01, 0.04, 0.03, 0.03
  ]);
});

test('real xG keeps its approved 40 percent weight', () => {
  const result = buildWeightedSignal({
    xg: 1.2, shotsOnTarget: 4, shots: 10, dangerousAttacks: 40,
    attacks: 80, possession: 55, corners: 5, cardEffect: 0.2, foulPressure: 0.5
  });
  assert.equal(result.hasRealXg, true);
  assert.equal(result.redistributedForMissingXg, false);
  assert.ok(Math.abs(result.effectiveWeights.xg - 0.40) < 1e-12);
  assert.equal(result.coverage, 1);
});

test('missing xG redistributes its 40 percent proportionally across the other eight factors', () => {
  const result = buildWeightedSignal({
    shotsOnTarget: 4, shots: 10, dangerousAttacks: 40,
    attacks: 80, possession: 55, corners: 5, cardEffect: 0.2, foulPressure: 0.5
  });
  assert.equal(result.hasRealXg, false);
  assert.equal(result.redistributedForMissingXg, true);
  assert.equal(result.effectiveWeights.xg, 0);
  assert.ok(Math.abs(result.effectiveWeights.shotsOnTarget - (0.25 + 0.40 * 0.25 / 0.60)) < 1e-12);
  assert.ok(Math.abs(result.coverage - 1) < 1e-12);
  assert.ok(result.value > 0);
});

test('missing non-xG metrics redistribute only across available metrics without inflating coverage', () => {
  const result = buildWeightedSignal({
    shotsOnTarget: 4, shots: 10, dangerousAttacks: 40
  });
  assert.equal(result.hasRealXg, false);
  assert.deepEqual(result.availableMetrics, ['shotsOnTarget', 'shots', 'dangerousAttacks']);
  assert.ok(Math.abs(result.coverage - (0.25 + 0.40 * 0.25 / 0.60 + 0.15 + 0.40 * 0.15 / 0.60 + 0.07 + 0.40 * 0.07 / 0.60)) < 1e-12);
  assert.equal(result.missingMetrics.includes('foulPressure'), true);
  assert.equal(result.effectiveWeights.foulPressure, 0);
  const effectiveTotal = result.availableMetrics.reduce(
    (sum, key) => sum + result.effectiveWeights[key], 0
  );
  assert.ok(Math.abs(effectiveTotal - 1) < 1e-12);
  assert.ok(result.value > 0);
});

test('a partial feed with real xG redistributes absent metrics but retains original coverage', () => {
  const result = buildWeightedSignal({ xg: 0.8, shotsOnTarget: 3 });
  assert.ok(Math.abs(result.coverage - 0.65) < 1e-12);
  assert.equal(result.effectiveWeights.xg, 0.40 / 0.65);
  assert.equal(result.effectiveWeights.shotsOnTarget, 0.25 / 0.65);
  assert.equal(result.effectiveWeights.shots, 0);
});

test('no usable statistics yields no weighted signal', () => {
  const result = buildWeightedSignal({});
  assert.equal(result.value, null);
  assert.equal(result.coverage, 0);
});
