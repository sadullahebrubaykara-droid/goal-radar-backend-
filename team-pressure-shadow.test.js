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


test('missing split-side counters are unavailable, not zero pressure', () => {
  const tracker = createTeamPressureShadowTracker();
  tracker.record('m4', 2, {
    shotsHome: 1, shotsAway: 1,
    shotsOnTargetHome: 0, shotsOnTargetAway: 0,
    dangerousAttacksHome: 4
  }, { minute: 60 }, 0);
  const result = tracker.record('m4', 2, {
    shotsHome: 3, shotsAway: 2,
    shotsOnTargetHome: 1, shotsOnTargetAway: 0,
    dangerousAttacksHome: 8
  }, { minute: 65 }, 5 * 60000);
  assert.equal(result.home.perFiveMinutes.shots, 2);
  assert.equal(result.away.perFiveMinutes.shots, 1);
  assert.equal(result.home.perFiveMinutes.dangerousAttacks, null);
  assert.equal(result.away.perFiveMinutes.dangerousAttacks, null);
  assert.ok(!result.comparableMetrics.includes('dangerousAttacks'));
});

test('a baseline older than ten minutes is not used for current pressure', () => {
  const tracker = createTeamPressureShadowTracker();
  const stats = {
    shotsHome: 1, shotsAway: 1,
    shotsOnTargetHome: 0, shotsOnTargetAway: 0
  };
  tracker.record('m5', 2, stats, { minute: 60 }, 0);
  const result = tracker.record('m5', 2, {
    ...stats, shotsHome: 4, shotsAway: 3
  }, { minute: 72 }, 12 * 60000);
  assert.equal(result.available, false);
  assert.equal(result.reason, 'waiting_for_4_to_10_minute_baseline');
});
