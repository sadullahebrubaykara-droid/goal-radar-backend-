'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_CLOCK_EXTRAPOLATION_MS,
  unwrapLiveSnapshot,
  extractClock,
  resolveClockTimestamp,
  applyEstimatedClock,
  hasScoreClockContradiction
} = require('../live-clock');

test('anchors the clock to fetched_at rather than receipt time', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  const fetchedAt = '2026-12-20T11:58:00.000Z';
  assert.equal(resolveClockTimestamp({ fetched_at: fetchedAt }, receivedAt), Date.parse(fetchedAt));
});

test('honours age_seconds when it reports older data than fetched_at', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  assert.equal(resolveClockTimestamp({
    fetched_at: '2026-12-20T11:59:50.000Z',
    age_seconds: 120
  }, receivedAt), receivedAt - 120000);
});

test('uses age_seconds when fetched_at is absent', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  assert.equal(resolveClockTimestamp({ age_seconds: 75 }, receivedAt), receivedAt - 75000);
});

test('falls back safely for invalid provider freshness fields', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  assert.equal(resolveClockTimestamp({ fetched_at: 'invalid', age_seconds: -1 }, receivedAt), receivedAt);
});

test('rejects a future provider timestamp', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  assert.equal(resolveClockTimestamp({ fetched_at: '2026-12-20T12:05:00.000Z' }, receivedAt), receivedAt);
});

test('bounds local clock extrapolation to three minutes', () => {
  assert.equal(MAX_CLOCK_EXTRAPOLATION_MS, 180000);
});

test('uses the same extrapolated live minute for notification analysis as the match list', () => {
  const currentTime = Date.parse('2026-12-20T12:00:00.000Z');
  const match = {
    live: true,
    status: '2h',
    minute: 79,
    addedMinute: 0,
    clockAnchorMinute: 79,
    clockAnchorAddedMinute: 0,
    clockUpdatedAt: '2026-12-20T11:58:00.000Z'
  };
  const view = applyEstimatedClock(match, currentTime);
  assert.equal(view.minute, 81);
  assert.equal(view.clockEstimated, true);
});

test('does not extrapolate a halftime clock', () => {
  const currentTime = Date.parse('2026-12-20T12:02:00.000Z');
  const match = {
    live: true,
    status: 'HT',
    minute: 45,
    clockAnchorMinute: 45,
    clockUpdatedAt: '2026-12-20T12:00:00.000Z'
  };
  assert.equal(applyEstimatedClock(match, currentTime).minute, 45);
});

test('preserves freshness metadata stored outside the live data envelope', () => {
  const receivedAt = Date.parse('2026-12-20T12:00:00.000Z');
  const snapshot = unwrapLiveSnapshot({
    fetched_at: '2026-12-20T11:58:00.000Z',
    age_seconds: 120,
    data: { minute: 63, status: '2h', live: true }
  });
  assert.equal(snapshot.minute, 63);
  assert.equal(snapshot.fetched_at, '2026-12-20T11:58:00.000Z');
  assert.equal(snapshot.age_seconds, 120);
  assert.equal(resolveClockTimestamp(snapshot, receivedAt), receivedAt - 120000);
});

test('preserves metadata nested in the response meta object', () => {
  const snapshot = unwrapLiveSnapshot({
    meta: { fetched_at: '2026-12-20T11:59:00.000Z', age_seconds: 60 },
    data: { minute: 64, status: '2h' }
  });
  assert.equal(snapshot.minute, 64);
  assert.equal(snapshot.fetched_at, '2026-12-20T11:59:00.000Z');
  assert.equal(snapshot.age_seconds, 60);
});

test('extracts live minutes from nested PitchAPI clock shapes', () => {
  assert.deepEqual(extractClock({
    clock: { elapsed: { minute: 63 }, injury_time: 4 }
  }), { minute: { minute: 63 }, added: 4 });
  assert.deepEqual(extractClock({
    time: { elapsed: 72, added: 3 }
  }), { minute: 72, added: 3 });
  assert.deepEqual(extractClock({
    match_time: { minute: 81 },
    status: { elapsed: 81, added_minute: 5 }
  }), { minute: 81, added: 5 });
});

test('falls back to fixture-summary clock when live snapshot omits it', () => {
  assert.deepEqual(extractClock(
    { status: '2h' },
    { clock: { elapsed: 67, added: 2 } }
  ), { minute: 67, added: 2 });
});

test('does not treat a plain kickoff time string as an elapsed match clock', () => {
  assert.deepEqual(extractClock({ time: '20:45', status: '2h' }), {
    minute: null,
    added: null
  });
});


test('rejects a scored live match with an unadvanced zero-minute clock', () => {
  assert.equal(hasScoreClockContradiction({
    live: true, minute: 0, addedMinute: 0, homeScore: 3, awayScore: 0
  }), true);
});

test('accepts a zero-minute scoreless kickoff', () => {
  assert.equal(hasScoreClockContradiction({
    live: true, minute: 0, addedMinute: 0, homeScore: 0, awayScore: 0
  }), false);
});

test('accepts a scored match when its clock has advanced', () => {
  assert.equal(hasScoreClockContradiction({
    live: true, minute: 12, addedMinute: 0, homeScore: 1, awayScore: 0
  }), false);
});

test('does not infer a clock contradiction from missing or invalid clock data', () => {
  assert.equal(hasScoreClockContradiction({ homeScore: 2, awayScore: 0 }), false);
  assert.equal(hasScoreClockContradiction({
    minute: 'unknown', homeScore: 2, awayScore: 0
  }), false);
});
