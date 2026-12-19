'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_CLOCK_EXTRAPOLATION_MS,
  resolveClockTimestamp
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
