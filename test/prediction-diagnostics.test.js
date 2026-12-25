'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { predictHalfMarkets } = require('../server');

test('second-half diagnostics allow the other factors to replace missing xG', () => {
  const result = predictHalfMarkets({
    shotsOnTarget: 5,
    shots: 10,
    dangerousAttacks: 24,
    attacks: 40,
    possession: 55
  }, { id: 'diagnostic-missing-xg', minute: 60, addedMinute: 0 }, 2);

  assert.equal(result.total.available, true);
  assert.equal(result.diagnostics.reasonCode, 'prediction_created_without_xg');
  assert.equal(result.diagnostics.hasRealXg, false);
  assert.equal(result.diagnostics.missingMetrics.includes('xg'), true);
});

test('second-half diagnostics report low coverage when xG exists but supporting metrics do not', () => {
  const result = predictHalfMarkets({
    xg: 0.8
  }, { id: 'diagnostic-low-coverage', minute: 60, addedMinute: 0 }, 2);

  assert.equal(result.total.available, false);
  assert.equal(result.diagnostics.reasonCode, 'low_coverage');
  assert.equal(result.diagnostics.hasRealXg, true);
  assert.equal(result.diagnostics.metricCoveragePercent, 40);
  assert.deepEqual(result.diagnostics.missingMetrics, [
    'shotsOnTarget', 'shots', 'dangerousAttacks', 'attacks', 'possession',
    'corners', 'cardEffect', 'foulPressure'
  ]);
});

test('second-half diagnostics report successful creation when existing coverage threshold is met', () => {
  const result = predictHalfMarkets({
    xg: 0.8,
    shotsOnTarget: 4,
    shots: 9,
    dangerousAttacks: 20,
    attacks: 35,
    possession: 54
  }, { id: 'diagnostic-created', minute: 60, addedMinute: 0 }, 2);

  assert.equal(result.total.available, true);
  assert.equal(result.diagnostics.reasonCode, 'prediction_created');
  assert.equal(result.diagnostics.metricCoveragePercent, 90);
  assert.equal(result.diagnostics.remainingMinutes, 32);
});

test('diagnostics identify a completed period without inventing live statistics', () => {
  const result = predictHalfMarkets({}, {
    id: 'diagnostic-period-complete',
    minute: 92,
    addedMinute: 3
  }, 2);

  assert.equal(result.total.available, false);
  assert.equal(result.diagnostics.reasonCode, 'period_complete');
  assert.equal(result.diagnostics.remainingMinutes, 0);
});
