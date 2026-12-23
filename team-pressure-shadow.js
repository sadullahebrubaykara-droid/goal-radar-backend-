'use strict';

// Shadow-only team pressure tracker. It records timestamped cumulative
// provider counters and reports interval deltas; it never changes forecasts.
function createTeamPressureShadowTracker(options = {}) {
  const history = new Map();
  const maxSamples = Math.max(4, Number(options.maxSamples) || 12);
  const minWindowMs = Math.max(1, Number(options.minWindowMs) || 4 * 60000);
  const maxWindowMs = Math.max(minWindowMs, Number(options.maxWindowMs) || 10 * 60000);
  const sampleGapMs = Math.max(1000, Number(options.sampleGapMs) || 60000);
  const metrics = ['xg', 'shotsOnTarget', 'shots', 'dangerousAttacks', 'corners', 'bigChances'];

  function finite(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  function readSide(stats, metric, side) {
    return finite(stats?.[metric + (side === 'home' ? 'Home' : 'Away')]);
  }

  function record(matchId, half, stats, match = {}, now = Date.now()) {
    if (matchId == null || !stats || typeof stats !== 'object' ||
        !Number.isFinite(Number(now))) {
      return { enabled: true, available: false, reason: 'missing_match_or_stats' };
    }
    const key = String(matchId) + ':' + String(half);
    const rows = history.get(key) || [];
    const sample = {
      at: Number(now),
      minute: Math.max(0, Number(match.minute || 0) + Number(match.addedMinute || 0)),
      home: Object.fromEntries(metrics.map(metric => [metric, readSide(stats, metric, 'home')])),
      away: Object.fromEntries(metrics.map(metric => [metric, readSide(stats, metric, 'away')]))
    };
    const latest = rows[rows.length - 1];
    if (latest && sample.at - latest.at < sampleGapMs) {
      return { enabled: true, available: false, reason: 'sample_interval_not_reached' };
    }

    const previous = rows.slice().reverse().find(row => {
      const age = sample.at - row.at;
      return age >= minWindowMs && age <= maxWindowMs;
    });
    rows.push(sample);
    while (rows.length > maxSamples) rows.shift();
    // Expire old fixtures so the in-memory tracker remains bounded.
    for (const [otherKey, otherRows] of history) {
      if (otherRows.length && sample.at - otherRows[otherRows.length - 1].at > 30 * 60000) {
        history.delete(otherKey);
      }
    }
    history.set(key, rows);

    if (!previous) {
      return { enabled: true, available: false, reason: 'waiting_for_4_to_10_minute_baseline' };
    }
    const minutes = (sample.at - previous.at) / 60000;
    const sideDelta = side => {
      const values = {};
      const resets = [];
      for (const metric of metrics) {
        const current = sample[side][metric];
        const before = previous[side][metric];
        if (current == null || before == null) {
          values[metric] = null;
          continue;
        }
        const delta = current - before;
        if (delta < (metric === 'xg' ? -0.02 : 0)) {
          resets.push(metric);
          values[metric] = null;
        } else {
          values[metric] = Math.round((Math.max(0, delta) * 5 / minutes) * 1000) / 1000;
        }
      }
      return { perFiveMinutes: values, resetMetrics: resets };
    };
    const home = sideDelta('home');
    const away = sideDelta('away');
    const validMetrics = metrics.filter(metric =>
      home.perFiveMinutes[metric] != null && away.perFiveMinutes[metric] != null
    );
    const resetMetrics = [...new Set([...home.resetMetrics, ...away.resetMetrics])];
    return {
      enabled: true,
      available: validMetrics.length >= 2,
      mode: 'shadow_only_team_interval_deltas',
      windowMinutes: Math.round(minutes * 10) / 10,
      home,
      away,
      comparableMetrics: validMetrics,
      resetMetrics,
      reason: validMetrics.length >= 2 ? null : 'insufficient_side_split_interval_metrics',
      livePredictionChanged: false
    };
  }

  function clear(matchId) {
    if (matchId == null) history.clear();
    else {
      for (const key of history.keys()) {
        if (key.startsWith(String(matchId) + ':')) history.delete(key);
      }
    }
  }

  return { record, clear, size: () => history.size };
}

module.exports = { createTeamPressureShadowTracker };
