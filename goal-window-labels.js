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

function parseScore(value) {
  const match = String(value ?? '').trim().match(/^(\\d+)\\s*[-:]\\s*(\\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

// Uses observed score snapshots only when they bracket the complete horizon.
// A changed score after the horizon is not enough to claim a goal inside it.
function labelFromScoreSnapshots(snapshot, observations, horizonMinutes = 5) {
  const horizon = finiteNonNegative(horizonMinutes);
  const half = normalizeHalf(snapshot?.half);
  const start = clockValue(snapshot?.minute, snapshot?.addedMinute);
  const startAt = Date.parse(snapshot?.createdAt || '');
  const startScore = parseScore(snapshot?.score);
  if (horizon == null || horizon <= 0 || !half || start == null ||
      !Number.isFinite(startAt) || !startScore || !Array.isArray(observations)) {
    return { eligible: false, reason: 'score_snapshot_context_missing', outcome: null };
  }

  const rawCandidates = observations
    .filter(row => String(row?.matchId ?? '') === String(snapshot.matchId ?? '') &&
      normalizeHalf(row?.half) === half &&
      Date.parse(row?.createdAt || '') > startAt)
    .map(row => ({
      at: Date.parse(row.createdAt),
      clock: clockValue(row.minute, row.addedMinute),
      score: parseScore(row.score)
    }))
    .filter(item => Number.isFinite(item.at) && item.clock != null && item.score)
    .filter(item => item.clock > start)
    .sort((a, b) => a.clock - b.clock || a.at - b.at);

  if (!rawCandidates.length) {
    return { eligible: false, reason: 'score_followup_missing', outcome: null };
  }

  // Several market snapshots may be recorded for one fixture at the same
  // match clock. Conflicting scores at that clock make the label ambiguous.
  const byClock = new Map();
  for (const item of rawCandidates) {
    const key = String(item.clock);
    const existing = byClock.get(key);
    if (existing && (existing.score[0] !== item.score[0] ||
        existing.score[1] !== item.score[1])) {
      return { eligible: false, reason: 'conflicting_score_snapshots', outcome: null };
    }
    if (!existing) byClock.set(key, item);
  }
  const candidates = [...byClock.values()].sort((a, b) => a.clock - b.clock);

  let previousScore = startScore;
  for (const item of candidates) {
    const [home, away] = item.score;
    const [previousHome, previousAway] = previousScore;
    if (home < previousHome || away < previousAway) {
      return { eligible: false, reason: 'score_correction_ambiguous', outcome: null };
    }
    const changed = home > previousHome || away > previousAway;
    if (item.clock <= start + horizon) {
      if (changed) {
        return {
          eligible: true, reason: null, outcome: true,
          source: 'observed_score_snapshots', horizonMinutes: horizon,
          half, snapshotClockMinute: start, confirmationClockMinute: item.clock
        };
      }
      previousScore = item.score;
      if (item.clock >= start + horizon) {
        return {
          eligible: true, reason: null, outcome: false,
          source: 'observed_score_snapshots', horizonMinutes: horizon,
          half, snapshotClockMinute: start, confirmationClockMinute: item.clock
        };
      }
      continue;
    }

    // The first post-horizon observation may confirm a negative only if
    // the score is still unchanged. A score increase after the horizon
    // cannot identify when the goal occurred, so it is deliberately excluded.
    if (changed) {
      return { eligible: false, reason: 'score_change_after_horizon_ambiguous', outcome: null };
    }
    return {
      eligible: true, reason: null, outcome: false,
      source: 'observed_score_snapshots', horizonMinutes: horizon,
      half, snapshotClockMinute: start, confirmationClockMinute: item.clock
    };
  }
  return { eligible: false, reason: 'score_horizon_not_reached', outcome: null };
}


function buildGoalWindowShadowReport(observations, results, horizonMinutes = 5) {
  const report = {
    mode: 'retrospective_events_and_score_snapshots_shadow',
    horizonMinutes,
    totalSnapshots: 0,
    eligibleSnapshots: 0,
    goalWithinWindow: 0,
    noGoalWithinWindow: 0,
    distinctMatches: 0,
    excluded: {},
    labelSources: { provider_events: 0, observed_score_snapshots: 0 },
    byMarket: {},
    byXgAvailability: {
      xg_present: { eligible: 0, goalWithinWindow: 0, noGoalWithinWindow: 0, scoredSnapshots: 0, brierScoreSum: 0, brierScore: null, meanForecastProbability: null },
      xg_missing: { eligible: 0, goalWithinWindow: 0, noGoalWithinWindow: 0, scoredSnapshots: 0, brierScoreSum: 0, brierScore: null, meanForecastProbability: null }
    },
    probabilityScoring: {
      eligibleSnapshots: 0,
      scoredSnapshots: 0,
      missingForecastSnapshots: 0,
      mismatchedHorizonSnapshots: 0,
      invalidForecastSnapshots: 0,
      brierScoreSum: 0,
      brierScore: null,
      meanForecastProbability: null
    }
  };
  if (!Array.isArray(observations) || !Array.isArray(results)) {
    report.error = 'observations_or_results_missing';
    return report;
  }

  const resultsById = new Map();
  for (const result of results) {
    const id = String(result?.matchId ?? result?.id ?? '');
    if (id && Array.isArray(result.events)) resultsById.set(id, result);
  }
  const usedMatches = new Set();
  const seenSnapshots = new Set();
  let probabilitySum = 0;
  let brierSum = 0;

  for (const row of observations) {
    const market = String(row?.predictionType || '');
    if (!market.startsWith('first_half_') && !market.startsWith('second_half_')) continue;
    const id = String(row?.matchId ?? '');
    const snapshotId = String(row?.id ?? '');
    if (!id || !snapshotId || seenSnapshots.has(snapshotId)) continue;
    seenSnapshots.add(snapshotId);
    report.totalSnapshots += 1;

    const result = resultsById.get(id);
    if (!result) {
      report.excluded.result_or_events_missing = (report.excluded.result_or_events_missing || 0) + 1;
      continue;
    }
    // A positively observed goal is valid even if the timeline may be partial.
    // A negative label requires an independently verified complete timeline.
    let label = labelFutureGoalWindow({
      ...row,
      half: row.half,
      minute: row.minute,
      addedMinute: row.addedMinute
    }, result.events, horizonMinutes);
    if ((!label.eligible || !label.outcome) && result.eventsComplete !== true) {
      const scoreLabel = labelFromScoreSnapshots(row, observations, horizonMinutes);
      if (scoreLabel.eligible) label = scoreLabel;
    }
    if (!label.eligible) {
      const reason = label.reason || 'unknown';
      report.excluded[reason] = (report.excluded[reason] || 0) + 1;
      continue;
    }
    if (!label.outcome && result.eventsComplete !== true &&
        label.source !== 'observed_score_snapshots') {
      report.excluded.event_timeline_not_verified_complete =
        (report.excluded.event_timeline_not_verified_complete || 0) + 1;
      continue;
    }

    report.eligibleSnapshots += 1;
    const labelSource = label.source === 'observed_score_snapshots' ? 'observed_score_snapshots' : 'provider_events';
    report.labelSources[labelSource] = (report.labelSources[labelSource] || 0) + 1;
    usedMatches.add(id);
    // Only provider/model xG metrics count here. Shadow shot-derived xG is
    // deliberately excluded so it cannot disguise a missing real xG feed.
    const metrics = row?.modelFeatures?.metrics || {};
    const xgValues = [metrics.xg, metrics.xgHome, metrics.xgAway]
      .map(value => finiteNonNegative(value))
      .filter(value => value != null);
    const xgBucket = xgValues.length > 0 ? 'xg_present' : 'xg_missing';
    const xgSummary = report.byXgAvailability[xgBucket];
    xgSummary.eligible += 1;
    // Score only an explicitly stored forecast for this exact horizon.
    // The regular liveModelProbability predicts the remaining half/market,
    // not this short goal window, so it must never be reused here.
    const windowForecast = row?.goalWindowForecast;
    report.probabilityScoring.eligibleSnapshots += 1;
    let probability = null;
    if (!windowForecast || typeof windowForecast !== 'object') {
      report.probabilityScoring.missingForecastSnapshots += 1;
    } else if (Number(windowForecast.horizonMinutes) !== Number(horizonMinutes)) {
      report.probabilityScoring.mismatchedHorizonSnapshots += 1;
    } else {
      probability = finiteNonNegative(windowForecast.probability);
      if (probability == null || probability > 100) {
        report.probabilityScoring.invalidForecastSnapshots += 1;
        probability = null;
      }
    }
    if (probability != null) {
      const forecast = probability / 100;
      const actual = label.outcome ? 1 : 0;
      const brier = (forecast - actual) ** 2;
      report.probabilityScoring.scoredSnapshots += 1;
      report.probabilityScoring.brierScoreSum += brier;
      probabilitySum += forecast;
      brierSum += brier;
      xgSummary.scoredSnapshots += 1;
      xgSummary.brierScoreSum += brier;
      xgSummary.meanForecastProbability =
        ((xgSummary.meanForecastProbability || 0) * (xgSummary.scoredSnapshots - 1) + forecast) /
        xgSummary.scoredSnapshots;
      xgSummary.brierScore = xgSummary.brierScoreSum / xgSummary.scoredSnapshots;
    }
    if (label.outcome) xgSummary.goalWithinWindow += 1;
    else xgSummary.noGoalWithinWindow += 1;
    const bucket = report.byMarket[market] || {
      eligible: 0, goalWithinWindow: 0, noGoalWithinWindow: 0
    };
    bucket.eligible += 1;
    if (label.outcome) {
      report.goalWithinWindow += 1;
      bucket.goalWithinWindow += 1;
    } else {
      report.noGoalWithinWindow += 1;
      bucket.noGoalWithinWindow += 1;
    }
    report.byMarket[market] = bucket;
  }
  report.distinctMatches = usedMatches.size;
  if (report.probabilityScoring.scoredSnapshots > 0) {
    report.probabilityScoring.brierScore = brierSum / report.probabilityScoring.scoredSnapshots;
    report.probabilityScoring.meanForecastProbability =
      probabilitySum / report.probabilityScoring.scoredSnapshots;
  }
  return report;
}

module.exports = { labelFutureGoalWindow, labelFromScoreSnapshots, isGoalEvent, normalizeHalf, buildGoalWindowShadowReport };
