'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateVakyrThreat, buildShadowComparison } = require('../vakyr-shadow');

test('VAKYR rejects missing clock and insufficient data', () => {
  assert.equal(calculateVakyrThreat({ xg: 1, shots: 4 }, {}).available, false);
  assert.equal(calculateVakyrThreat({ xg: 1, shots: 4 }, { minute: 30 }).available, false);
});

test('VAKYR returns bounded independent threat index with adequate coverage', () => {
  const result = calculateVakyrThreat({
    xg: 1.2, shotsOnTarget: 5, shots: 10,
    dangerousAttacks: 30, bigChances: 2, corners: 4
  }, { minute: 60 });
  assert.equal(result.available, true);
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.equal(result.model, 'VAKYR-shadow-v1');
  assert.match(result.interpretation, /gol olasılığı veya başarı yüzdesi değildir/);
});

test('VAKYR does not invent missing metrics or renormalize their weights', () => {
  const one = calculateVakyrThreat({
    xg: 1.2, shotsOnTarget: 5, shots: 10,
    dangerousAttacks: 30, bigChances: 2, corners: 4
  }, { minute: 60 });
  const partial = calculateVakyrThreat({
    xg: 1.2, shotsOnTarget: 5, shots: 10,
    dangerousAttacks: 30
  }, { minute: 60 });
  assert.equal(partial.available, true);
  assert.ok(partial.score < one.score);
  assert.equal(Object.hasOwn(partial.components, 'corners'), false);
});

test('VAKYR second-half rate uses only second-half statistics', () => {
  const match = { minute: 60, addedMinute: 0 };
  const secondHalf = {
    xg: 0.3, shotsOnTarget: 2, shots: 4,
    dangerousAttacks: 12, bigChances: 1, corners: 2
  };
  const fullMatch = {
    xg: 1.4, shotsOnTarget: 7, shots: 16,
    dangerousAttacks: 45, bigChances: 3, corners: 7
  };
  const periodResult = calculateVakyrThreat(secondHalf, match);
  const cumulativeResult = calculateVakyrThreat(fullMatch, match);
  assert.equal(periodResult.available, true);
  assert.equal(cumulativeResult.available, true);
  assert.ok(periodResult.score < cumulativeResult.score);
  assert.equal(periodResult.minute, 60);
  assert.equal(periodResult.half, 2);
});

test('shadow comparison keeps models separate and never changes live probability', () => {
  const live = { olur: 63.4 };
  const before = structuredClone(live);
  const comparison = buildShadowComparison({
    vakyr: { available: true, score: 55 },
    betpractice: { available: false, probability: null },
    liveModel: live
  });
  assert.equal(comparison.mode, 'shadow_only');
  assert.equal(comparison.liveModelReference, 63.4);
  assert.deepEqual(live, before);
  assert.equal(comparison.productionModelChanged, false);
});
