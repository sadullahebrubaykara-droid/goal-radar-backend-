'use strict';

const DEFAULT_FIXTURE_GRACE_MS = 5 * 60 * 60 * 1000;

function shouldPruneMissingFixture({ live, kickoffMs, nowMs, graceMs = DEFAULT_FIXTURE_GRACE_MS }) {
  if (live) return false;
  if (!Number.isFinite(kickoffMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - kickoffMs > graceMs;
}

module.exports = { shouldPruneMissingFixture, DEFAULT_FIXTURE_GRACE_MS };
