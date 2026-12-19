'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldPruneMissingFixture, DEFAULT_FIXTURE_GRACE_MS } = require('./fixture-retention');

const nowMs = 1_800_000_000_000;

test('retains a future scheduled fixture omitted by a provider snapshot', () => {
  assert.equal(shouldPruneMissingFixture({ live: false, kickoffMs: nowMs + 60_000, nowMs }), false);
});

test('retains a recently kicked-off fixture during the grace window', () => {
  assert.equal(shouldPruneMissingFixture({ live: false, kickoffMs: nowMs - 2 * 60 * 60 * 1000, nowMs }), false);
});

test('prunes a missing non-live fixture only after the five-hour grace window', () => {
  assert.equal(shouldPruneMissingFixture({ live: false, kickoffMs: nowMs - DEFAULT_FIXTURE_GRACE_MS - 1, nowMs }), true);
});

test('never prunes a live fixture through the missing-fixture policy', () => {
  assert.equal(shouldPruneMissingFixture({ live: true, kickoffMs: nowMs - 24 * 60 * 60 * 1000, nowMs }), false);
});

test('keeps fixtures when kickoff or current time is unknown', () => {
  assert.equal(shouldPruneMissingFixture({ live: false, kickoffMs: null, nowMs }), false);
  assert.equal(shouldPruneMissingFixture({ live: false, kickoffMs: nowMs, nowMs: NaN }), false);
});
