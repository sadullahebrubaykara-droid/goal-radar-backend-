'use strict';

// Conservative labels for a fixed future-goal horizon.
// Event clocks are minute-resolution only, so a goal in the exact snapshot
// minute is ambiguous and the sample is excluded rather than guessed.

function finiteNonNegative(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function clockValue(minute, addedMinute) {
  const base = finiteNonNegative(minute);
  const added = addedMinute == null || addedMinute === ''
    ? 0 : finiteNonNegative(addedMinute);
  if (base == null || added == null) return null;
  return base + added;
}

function normalizeHalf(value) {
  if (value == null || value === '') return null;
  const raw = String(
    typeof value === 'object'
      ? value.name ?? value.label ?? value.type ?? value.key ?? ''
      : value
  ).trim().toLowerCase().replace(/[\s-]+/g, '_');

  if (['1', '1h', 'first', 'first_half', 'firsthalf', 'period_1'].includes(raw)) return 1;
  if (['2', '2h', 'second', 'second_half', 'secondhalf', 'period_2'].includes(raw)) return 2;
  return null;
}

function eventHalf(event) {
  return normalizeHalf(
    event.half ?? event.half_number ?? event.halfNumber ??
    event.period ?? event.periodName ?? event.period_name ?? event.phase
  );
}

function isGoalEvent(event) {
  const raw = event?.type && typeof event.type === 'object'
    ? event.type.name ?? event.type.label ?? event.type.key ?? ''
    : event?.type ?? event?.event_type ?? event?.eventType ?? event?.kind ?? '';
  const type = String(raw).trim().toLowerCase().replace(/[\s_-]+/g, '');
  return type === 'goal' || type === 'owngoal' || type === 'penaltygoal';
}

function labelFutureGoalWindow(snapshot, events, horizonMinutes = 5) {
  const horizon = finiteNonNegative(horizonMinutes);
  if (!snapshot || typeof snapshot !== 'object') {
    return { eligible: false, reason: 'snapshot_missing', outcome: null };
  }
  if (!Array.isArray(events)) {
    return { eligible: false, reason: 'events_missing', outcome: null };
  }
  if (horizon == null || horizon <= 0) {
    return { eligible: false, reason: 'invalid_horizon', outcome: null };
  }

  const half = normalizeHalf(snapshot.half);
  const start = clockValue(snapshot.minute, snapshot.addedMinute);
  if (!half || start == null) {
    return { eligible: false, reason: 'snapshot_clock_or_half_missing', outcome: null };
  }

  const goals = events.filter(isGoalEvent);
  const comparable = [];
  for (const event of goals) {
    const minute = clockValue(
      event.minute ?? event.elapsed ?? event.elapsed_time ?? event.elapsedTime,
      event.addedMinute ?? event.added ?? event.minute_added ??
        event.minuteAdded ?? event.added_time ?? event.addedTime
    );
    const eventPeriod = eventHalf(event);
    if (minute == null || !eventPeriod) {
      return { eligible: false, reason: 'goal_event_clock_or_half_ambiguous', outcome: null };
    }
    if (eventPeriod === half) comparable.push(minute);
  }

  // A minute-only event at the snapshot minute cannot be ordered reliably.
  if (comparable.some(minute => minute === start)) {
    return { eligible: false, reason: 'goal_in_snapshot_minute_ambiguous', outcome: null };
  }

  const goalWithinWindow = comparable.some(minute => minute > start && minute <= start + horizon);
  return {
    eligible: true,
    reason: null,
    outcome: goalWithinWindow,
    horizonMinutes: horizon,
    half,
    snapshotClockMinute: start
  };
}

module.exports = { labelFutureGoalWindow, isGoalEvent, normalizeHalf };
