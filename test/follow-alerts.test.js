'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  THRESHOLDS, normalizeFollowAlertPreferences, marketProbability, crossedThresholds
} = require('../follow-alerts');

test('accepts only the agreed 65-to-95 five-point thresholds and supported markets', () => {
  const result = normalizeFollowAlertPreferences({
    matchId: 'match-1',
    markets: ['first_half_total_yes', 'first_half_total_no'],
    thresholds: [95, 65, 75, 65]
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.value.thresholds, [65, 75, 95]);
  assert.deepEqual(THRESHOLDS, [65, 70, 75, 80, 85, 90, 95]);
});

test('rejects unsupported market keys, thresholds, and malformed match IDs', () => {
  assert.equal(normalizeFollowAlertPreferences({ matchId: 'm', markets: ['any_goal'], thresholds: [65] }).valid, false);
  assert.equal(normalizeFollowAlertPreferences({ matchId: 'm', markets: ['first_half_total_yes'], thresholds: [66] }).valid, false);
  assert.equal(normalizeFollowAlertPreferences({ matchId: '', markets: [], thresholds: [] }).valid, false);
});

test('returns the complementary probability for the no-goal market', () => {
  const analysis = { firstHalf: { total: { available: true, olur: 68.5 } }, dataFreshness: 'current' };
  assert.equal(marketProbability(analysis, 'first_half_total_no'), 31.5);
});

test('withholds unavailable and stale probabilities', () => {
  assert.equal(marketProbability({ firstHalf: { total: { available: false } } }, 'first_half_total_yes'), null);
  assert.equal(marketProbability({ firstHalf: { total: { available: true, olur: 80 } }, dataFreshness: 'provider_stale' }, 'first_half_total_yes'), null);
});

test('emits only newly crossed thresholds and never on a falling probability', () => {
  assert.deepEqual(crossedThresholds(64, 76, [65, 70, 75, 80]), [65, 70, 75]);
  assert.deepEqual(crossedThresholds(76, 74, [65, 70, 75]), []);
});
