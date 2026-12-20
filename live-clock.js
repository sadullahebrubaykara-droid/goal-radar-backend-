'use strict';

// PitchAPI live snapshots expose fetched_at and age_seconds. Use the older
// valid timestamp so the visible clock never advances beyond reported age.
const MAX_CLOCK_EXTRAPOLATION_MS = 180000;

// Preserve provider freshness metadata when a live response wraps its match
// payload in "data" and keeps fetched_at/age_seconds in the outer envelope.
function unwrapLiveSnapshot(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const nested = payload.data ?? payload.result ?? payload.response ?? payload.payload;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return payload;

  const metadata = {};
  const sources = [payload, payload.meta, payload.metadata];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const key of [
      'fetched_at', 'fetchedAt', 'age_seconds', 'ageSeconds',
      'stale', 'updated_at', 'updatedAt'
    ]) {
      if (source[key] !== undefined && metadata[key] === undefined) {
        metadata[key] = source[key];
      }
    }
  }
  return { ...metadata, ...nested };
}

function extractClock(snapshot, fallback = null) {
  const sources = [snapshot, fallback];
  const minuteCandidates = [];
  const addedCandidates = [];

  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const clock = source.clock && typeof source.clock === 'object' ? source.clock : {};
    const time = source.time && typeof source.time === 'object' ? source.time : {};
    const matchTime = source.match_time && typeof source.match_time === 'object'
      ? source.match_time
      : source.matchTime && typeof source.matchTime === 'object'
        ? source.matchTime
        : {};
    const status = source.status && typeof source.status === 'object' ? source.status : {};
    const period = source.period && typeof source.period === 'object' ? source.period : {};

    minuteCandidates.push(
      clock.minute, clock.elapsed, clock.value, clock.current,
      source.minute, source.elapsed, source.elapsed_time, source.elapsedTime,
      source.matchElapsed,
      time.minute, time.elapsed, time.value,
      matchTime.minute, matchTime.elapsed, matchTime.value,
      status.minute, status.elapsed, status.elapsed_time,
      period.minute, period.elapsed
    );
    addedCandidates.push(
      clock.added, clock.added_minute, clock.addedMinute,
      clock.injury_time, clock.extra,
      source.added, source.added_minute, source.addedMinute,
      source.matchExtra,
      time.added, time.added_minute, time.injury_time,
      matchTime.added, matchTime.added_minute,
      status.added, status.added_minute,
      period.added, period.added_minute
    );
  }

  const firstValue = values => values.find(value =>
    value !== undefined && value !== null && value !== ''
  );
  return {
    minute: firstValue(minuteCandidates) ?? null,
    added: firstValue(addedCandidates) ?? null
  };
}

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

function applyEstimatedClock(match, currentTime = Date.now()) {
  const view = { ...match };
  const clockAt = Date.parse(match?.clockUpdatedAt || '');
  const clockAge = Number.isFinite(clockAt)
    ? Math.max(0, currentTime - clockAt)
    : Infinity;
  const status = String(match.status || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  const atHalfTime = ['ht', 'half_time', 'halftime', 'break'].includes(status);
  const anchorMinute = Number(match.clockAnchorMinute ?? match.minute);
  const anchorAdded = Number(match.clockAnchorAddedMinute ?? match.addedMinute ?? 0);
  const hasClockAnchor = Number.isFinite(Number(match.clockAnchorMinute));
  const canUseClock = !Number.isFinite(clockAt) || clockAge <= MAX_CLOCK_EXTRAPOLATION_MS;
  const carriedPastHalf = anchorMinute < 46 &&
    anchorMinute + Math.max(0, anchorAdded) >= 60;
  const explicitFirstHalf = (status.includes('first') || status === '1h' ||
    status === '1sthalf') && !carriedPastHalf;
  const carriedClockBeyondFirstHalf = isLiveClockMatch(match) && canUseClock &&
    !atHalfTime && !explicitFirstHalf && !status.includes('extra') &&
    !status.includes('penalt') && carriedPastHalf;

  if (carriedClockBeyondFirstHalf) {
    const elapsedMinutes = Number.isFinite(clockAge) ? Math.floor(clockAge / 60000) : 0;
    // A generic "started/live" status plus 44+17 is a malformed
    // carried clock, not 17 minutes of first-half stoppage. Flatten
    // immediately, even when no clock anchor was supplied.
    view.minute = Math.min(90, anchorMinute + Math.max(0, anchorAdded) + elapsedMinutes);
    view.addedMinute = 0;
    view.clockEstimated = true;
    if (Number.isFinite(clockAge)) view.clockAgeMs = clockAge;
  }

  if (isLiveClockMatch(match) && clockAge <= MAX_CLOCK_EXTRAPOLATION_MS &&
      hasClockAnchor && !carriedClockBeyondFirstHalf) {
    const elapsedMinutes = Math.floor(clockAge / 60000);
    if (elapsedMinutes > 0) {
      if (!atHalfTime) {
        const secondHalf = status.includes('second') || status === '2h' ||
          status === '2ndhalf' || anchorMinute >= 46;
        if (secondHalf) {
          const toStoppage = Math.max(0, 90 - anchorMinute);
          if (anchorMinute >= 90 || elapsedMinutes >= toStoppage) {
            view.minute = 90;
            view.addedMinute = anchorAdded + Math.max(0, elapsedMinutes - toStoppage);
          } else {
            view.minute = anchorMinute + elapsedMinutes;
            view.addedMinute = 0;
          }
        } else {
          const toStoppage = Math.max(0, 45 - anchorMinute);
          if (anchorMinute >= 45 || elapsedMinutes >= toStoppage) {
            view.minute = 45;
            view.addedMinute = anchorAdded + Math.max(0, elapsedMinutes - toStoppage);
          } else {
            view.minute = anchorMinute + elapsedMinutes;
            view.addedMinute = 0;
          }
        }
        view.clockEstimated = true;
        view.clockAgeMs = clockAge;
      }
    }
  }
  return view;
}

function isLiveClockMatch(match) {
  const status = String(match?.status || '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  return match?.live === true || [
    'live', 'started', 'in_play', 'inplay', 'in_progress', 'inprogress',
    '1h', '2h', 'first_half', 'second_half', 'firsthalf', 'secondhalf',
    'first_half_in_progress', 'second_half_in_progress', 'halftime',
    'half_time', 'ht', 'break', 'extra_time', 'extra_time_first_half',
    'extra_time_second_half', 'et', 'penalties', 'penalty', 'penalty_shootout'
  ].includes(status);
}

module.exports = {
  MAX_CLOCK_EXTRAPOLATION_MS,
  unwrapLiveSnapshot,
  extractClock,
  resolveClockTimestamp,
  applyEstimatedClock
};
