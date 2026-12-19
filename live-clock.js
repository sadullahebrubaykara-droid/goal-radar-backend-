'use strict';

// PitchAPI live snapshots expose fetched_at and age_seconds. Use the older
// valid timestamp so the visible clock never advances beyond reported age.
const MAX_CLOCK_EXTRAPOLATION_MS = 180000;

function resolveClockTimestamp(snapshot, receivedAt = Date.now()) {
  const safeReceivedAt = Number.isFinite(Number(receivedAt))
    ? Number(receivedAt)
    : Date.now();
  const fetchedRaw = snapshot?.fetched_at ?? snapshot?.fetchedAt;
  const fetchedAt = typeof fetchedRaw === 'number'
    ? (fetchedRaw < 1e12 ? fetchedRaw * 1000 : fetchedRaw)
    : Date.parse(String(fetchedRaw ?? ''));
  const ageSeconds = Number(snapshot?.age_seconds ?? snapshot?.ageSeconds);
  const ageAt = Number.isFinite(ageSeconds) && ageSeconds >= 0 && ageSeconds <= 3600
    ? safeReceivedAt - ageSeconds * 1000
    : NaN;
  const candidates = [fetchedAt, ageAt]
    .filter(value => Number.isFinite(value) && value <= safeReceivedAt + 1000);
  return candidates.length ? Math.min(...candidates) : safeReceivedAt;
}

module.exports = { MAX_CLOCK_EXTRAPOLATION_MS, resolveClockTimestamp };
