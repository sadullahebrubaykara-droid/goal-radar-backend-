'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFeatureVector, FEATURE_NAMES } = require('./prediction-ensemble-backtest');

function feature(vector, name) {
  const index = FEATURE_NAMES.indexOf(name);
  assert.notEqual(index, -1, 'missing feature ' + name);
  return vector[index];
}

test('team pressure shadow features are side-aware and included in backtest vectors', () => {
  const row = {
    predictionType: 'second_half_home',
    minute: 72,
    addedMinute: 0,
    score: '1-1',
    modelFeatures: {
      schemaVersion: 1,
      metrics: {
        xgHome: 0.8, xgAway: 0.4,
        shotsHome: 6, shotsAway: 4,
        shotsOnTargetHome: 2, shotsOnTargetAway: 1
      },
      shadow: {
        teamPressureShadow: {
          home: { perFiveMinutes: {
            shots: 3, shotsOnTarget: 2, dangerousAttacks: 8,
            corners: 1, xg: 0.2, bigChances: 1
          } },
          away: { perFiveMinutes: {
            shots: 1, shotsOnTarget: 0, dangerousAttacks: 2,
            corners: 0, xg: 0.05, bigChances: 0
          } }
        }
      }
    }
  };
  const vector = buildFeatureVector(row);
  assert.ok(vector);
  assert.equal(feature(vector, 'teamPressureShotsRate'), 3);
  assert.equal(feature(vector, 'teamPressureShotsOnTargetRate'), 2);
  assert.equal(feature(vector, 'teamPressureDangerousAttacksRate'), 8);
  assert.equal(feature(vector, 'teamPressureCornersRate'), 1);
  assert.equal(feature(vector, 'teamPressureXgRate'), 0.2);
  assert.equal(feature(vector, 'teamPressureBigChanceRate'), 1);
});

test('missing pressure history remains missing instead of becoming zero evidence', () => {
  const row = {
    predictionType: 'remaining_match',
    minute: 60,
    addedMinute: 0,
    score: '0-0',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { xg: 0.4, shots: 5, shotsOnTarget: 2 }
    }
  };
  const vector = buildFeatureVector(row);
  assert.ok(vector);
  assert.equal(feature(vector, 'teamPressureShotsRate'), 0);
  assert.equal(feature(vector, 'teamPressureShotsRateMissing'), 1);
});


test('away pressure features use only away-team interval deltas', () => {
  const row = {
    predictionType: 'second_half_away',
    minute: 72,
    addedMinute: 0,
    score: '1-1',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { xgHome: 0.8, xgAway: 0.4, shotsHome: 6, shotsAway: 4 },
      shadow: {
        teamPressureShadow: {
          home: { perFiveMinutes: {
            shots: 9, shotsOnTarget: 4, dangerousAttacks: 20,
            corners: 3, xg: 0.5, bigChances: 2
          } },
          away: { perFiveMinutes: {
            shots: 2, shotsOnTarget: 1, dangerousAttacks: 6,
            corners: 1, xg: 0.1, bigChances: 1
          } }
        }
      }
    }
  };
  const vector = buildFeatureVector(row);
  assert.ok(vector);
  assert.equal(feature(vector, 'teamPressureShotsRate'), 2);
  assert.equal(feature(vector, 'teamPressureShotsOnTargetRate'), 1);
  assert.equal(feature(vector, 'teamPressureDangerousAttacksRate'), 6);
  assert.equal(feature(vector, 'teamPressureCornersRate'), 1);
  assert.equal(feature(vector, 'teamPressureXgRate'), 0.1);
  assert.equal(feature(vector, 'teamPressureBigChanceRate'), 1);
});

test('total-goal pressure features sum both teams only when both sides are known', () => {
  const row = {
    predictionType: 'remaining_match',
    minute: 60,
    addedMinute: 0,
    score: '0-0',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { xg: 0.4, shots: 5, shotsOnTarget: 2 },
      shadow: {
        teamPressureShadow: {
          home: { perFiveMinutes: {
            shots: 3, shotsOnTarget: 2, dangerousAttacks: 8,
            corners: 1, xg: 0.2, bigChances: 1
          } },
          away: { perFiveMinutes: {
            shots: 2, shotsOnTarget: 1, dangerousAttacks: 4,
            corners: 1, xg: 0.1, bigChances: 0
          } }
        }
      }
    }
  };
  const vector = buildFeatureVector(row);
  assert.ok(vector);
  assert.equal(feature(vector, 'teamPressureShotsRate'), 5);
  assert.equal(feature(vector, 'teamPressureShotsOnTargetRate'), 3);
  assert.equal(feature(vector, 'teamPressureDangerousAttacksRate'), 12);
  assert.equal(feature(vector, 'teamPressureCornersRate'), 2);
  assert.ok(Math.abs(feature(vector, 'teamPressureXgRate') - 0.3) < 1e-12);
  assert.equal(feature(vector, 'teamPressureBigChanceRate'), 1);

  row.modelFeatures.shadow.teamPressureShadow.away.perFiveMinutes.shots = null;
  const incomplete = buildFeatureVector(row);
  assert.ok(incomplete);
  assert.equal(feature(incomplete, 'teamPressureShotsRate'), 0);
  assert.equal(feature(incomplete, 'teamPressureShotsRateMissing'), 1);
});
