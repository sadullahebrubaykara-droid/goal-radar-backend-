'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  liveMomentumAdjustment,
  resetLiveMomentumHistory
} = require('../server');

function stats(xg, shotsOnTarget, dangerousAttacks) {
  return {
    xgHome: xg * 0.65,
    xgAway: xg * 0.35,
    shotsOnTargetHome: shotsOnTarget,
    shotsOnTargetAway: 0,
    dangerousAttacksHome: dangerousAttacks,
    dangerousAttacksAway: 0
  };
}

test('recent xG and shot pressure increase the hazard only after a real 4-10 minute window', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-positive', minute: 55 };
  assert.equal(liveMomentumAdjustment(stats(0.8, 3, 18), match, 2, 1000).adjustment, 0);
  const result = liveMomentumAdjustment(stats(1.1, 5, 27), match, 2, 7 * 60000 + 1000);
  assert.equal(result.adjustment, 0.04);
  assert.equal(result.windowMinutes, 7);
});

test('flat recent attack data applies only a small bounded downward context', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-flat', minute: 55 };
  liveMomentumAdjustment(stats(0.8, 3, 18), match, 2, 1000);
  const result = liveMomentumAdjustment(stats(0.8, 3, 18), match, 2, 7 * 60000 + 1000);
  assert.equal(result.adjustment, -0.015);
});

test('missing xG or shot-pressure support produces no momentum adjustment', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-missing', minute: 55 };
  assert.equal(liveMomentumAdjustment({ shotsOnTarget: 4 }, match, 2, 1000).adjustment, 0);
  assert.equal(liveMomentumAdjustment({ xg: 0.7 }, match, 2, 7 * 60000).adjustment, 0);
});

test('provider counter resets discard the comparison instead of fabricating momentum', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-reset', minute: 55 };
  liveMomentumAdjustment(stats(0.8, 3, 18), match, 2, 1000);
  const result = liveMomentumAdjustment(stats(0.4, 1, 8), match, 2, 7 * 60000 + 1000);
  assert.equal(result.adjustment, 0);
  assert.equal(result.windowMinutes, null);
});

test('momentum samples are isolated by match and half', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-isolation', minute: 55 };
  liveMomentumAdjustment(stats(0.8, 3, 18), match, 1, 1000);
  const result = liveMomentumAdjustment(stats(1.1, 5, 27), match, 2, 7 * 60000 + 1000);
  assert.equal(result.adjustment, 0);
});


test('a new big chance corroborates rising xG without becoming a standalone weighted factor', () => {
  resetLiveMomentumHistory();
  const match = { id: 'momentum-big-chance', minute: 55 };
  liveMomentumAdjustment({
    xg: 0.7, bigChances: 0
  }, match, 2, 1000);
  const result = liveMomentumAdjustment({
    xg: 0.95, bigChances: 1
  }, match, 2, 7 * 60000 + 1000);
  assert.equal(result.adjustment, 0.025);
});
