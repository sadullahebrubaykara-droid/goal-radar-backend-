'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTeamPressureShadowTracker } = require('./team-pressure-shadow');

test('team pressure shadow reports side-specific five-minute deltas without xG', () => {
  const tracker = createTeamPressureShadowTracker();
  const first = {
    shotsHome: 1, shotsAway: 2,
    shotsOnTargetHome: 0, shotsOnTargetAway: 1,
    dangerousAttacksHome: 10, dangerousAttacksAway: 12,
    cornersHome: 0, cornersAway: 1
  };
  const second = {
    shotsHome: 2, shotsAway: 5,
    shotsOnTargetHome: 1, shotsOnTargetAway: 2,
    dangerousAttacksHome: 14, dangerousAttacksAway: 22,
    cornersHome: 1, cornersAway: 2
  };
  assert.equal(tracker.record('m1', 2, first, { minute: 60 }, 0).available, false);
  const result = tracker.record('m1', 2, second, { minute: 65 }, 5 * 60000);
  assert.equal(result.available, true);
  assert.equal(result.home.perFiveMinutes.shots, 1);
  assert.equal(result.away.perFiveMinutes.shots, 3);
  assert.equal(result.home.perFiveMinutes.dangerousAttacks, 4);
  assert.equal(result.away.perFiveMinutes.dangerousAttacks, 10);
  assert.equal(result.livePredictionChanged, false);
});

test('counter resets are not interpreted as negative pressure', () => {
  const tracker = createTeamPressureShadowTracker();
  tracker.record('m2', 1, {
    shotsHome: 5, shotsAway: 4, shotsOnTargetHome: 2, shotsOnTargetAway: 1,
    dangerousAttacksHome: 20, dangerousAttacksAway: 18
  }, { minute: 30 }, 0);
  const result = tracker.record('m2', 1, {
    shotsHome: 1, shotsAway: 5, shotsOnTargetHome: 0, shotsOnTargetAway: 2,
    dangerousAttacksHome: 2, dangerousAttacksAway: 21
  }, { minute: 35 }, 5 * 60000);
  assert.equal(result.home.perFiveMinutes.shots, null);
  assert.ok(result.home.resetMetrics.includes('shots'));
  assert.ok(result.home.resetMetrics.includes('dangerousAttacks'));
});

test('repeated polls inside one minute do not create a sample', () => {
  const tracker = createTeamPressureShadowTracker();
  tracker.record('m3', 1, { shotsHome: 1, shotsAway: 1 }, { minute: 10 }, 0);
  const result = tracker.record('m3', 1, { shotsHome: 2, shotsAway: 1 }, { minute: 10 }, 30000);
  assert.equal(result.reason, 'sample_interval_not_reached');
});
