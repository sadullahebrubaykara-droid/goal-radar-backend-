'use strict';

// PitchAPI shot payloads may be wrapped in data/result/period containers.
// Aggregate only explicit per-shot expected_goals values; never coerce
// missing xG to zero and never substitute expected_goals_on_target.
function aggregatePitchShotXg(payload, homeTeamId, awayTeamId, fetchedAt = null) {
  const homeId = homeTeamId == null ? '' : String(homeTeamId);
  const awayId = awayTeamId == null ? '' : String(awayTeamId);
  if (!homeId || !awayId || homeId === awayId) return null;

  const totals = {
    homeXg: 0, awayXg: 0,
    firstHalfHomeXg: 0, firstHalfAwayXg: 0,
    secondHalfHomeXg: 0, secondHalfAwayXg: 0,
    homeShotsWithXg: 0, awayShotsWithXg: 0
  };
  const seen = new Set();
  const seenShotIds = new Map();
  const queue = [{ value: payload, period: null }];
  let usable = 0;

  while (queue.length) {
    const current = queue.shift();
    const value = current?.value;
    if (!value || typeof value !== 'object') continue;

    if (Array.isArray(value)) {
      for (const item of value) queue.push({ value: item, period: current.period });
      continue;
    }

    const rawPeriod = value.period ?? value.half ?? value.name ??
      value.type ?? current.period ?? '';
    const periodLabel = String(rawPeriod).toLowerCase().trim();
    const period = periodLabel === '2' || /second|2nd|2h|half.?2/.test(periodLabel) ? 2
      : periodLabel === '1' || /first|1st|1h|half.?1/.test(periodLabel) ? 1
        : current.period;

    const rawXg = value.expected_goals ?? value.expectedGoals;
    const teamId = value.team_id ?? value.teamId ??
      value.team?.id ?? value.participant?.id;
    if (rawXg != null && teamId != null) {
      const xg = typeof rawXg === 'number' ? rawXg
        : (typeof rawXg === 'string' && rawXg.trim() ? Number(rawXg) : NaN);
      const id = String(teamId);
      const shotId = value.id ?? value.shot_id ?? value.shotId;
      const shotKey = shotId == null ? null : id + ':' + String(shotId);
      if (Number.isFinite(xg) && xg >= 0 && xg <= 1 &&
          (id === homeId || id === awayId) && !seen.has(value)) {
        seen.add(value);
        const side = id === homeId ? 'home' : 'away';
        const previous = shotKey == null ? null : seenShotIds.get(shotKey);
        if (previous) {
          // A duplicate may first appear in a flat list without period context.
          // Upgrade its period attribution when the nested period copy is seen.
          if (previous.period == null && (period === 1 || period === 2)) {
            const key = (period === 1 ? 'firstHalf' : 'secondHalf') +
              (side === 'home' ? 'HomeXg' : 'AwayXg');
            totals[key] += previous.xg;
            previous.period = period;
          }
        } else {
          if (shotKey != null) seenShotIds.set(shotKey, { xg, period });
          usable += 1;
          totals[side + 'Xg'] += xg;
          totals[side + 'ShotsWithXg'] += 1;
          if (period === 1 || period === 2) {
            const key = (period === 1 ? 'firstHalf' : 'secondHalf') +
              (side === 'home' ? 'HomeXg' : 'AwayXg');
            totals[key] += xg;
          }
        }
      }
    }

    for (const key of ['periods', 'halves', 'first_half', 'firstHalf',
      'second_half', 'secondHalf', 'shots', 'data', 'result',
      'response', 'payload', 'match']) {
      if (value[key] && typeof value[key] === 'object') {
        queue.push({ value: value[key], period });
      }
    }
  }

  if (!usable) return null;
  for (const key of Object.keys(totals)) {
    if (key.endsWith('Xg')) totals[key] = Number(totals[key].toFixed(4));
  }
  return {
    schemaVersion: 1,
    source: 'pitchapi_shots',
    ...(fetchedAt ? { fetchedAt } : {}),
    ...totals,
    totalXg: Number((totals.homeXg + totals.awayXg).toFixed(4)),
    totalShotsWithXg: totals.homeShotsWithXg + totals.awayShotsWithXg
  };
}

module.exports = { aggregatePitchShotXg };
