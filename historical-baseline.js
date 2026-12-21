'use strict';

const MODEL_VERSION = 'historical-minute-exact-score-v2';

function buildExcludedMatchIds(results = []) {
  const nonScorableStatuses = new Set(['canceled', 'cancelled', 'abandoned', 'postponed']);
  const excluded = new Set();
  for (const result of Array.isArray(results) ? results : []) {
    const status = String(result?.status || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (result?.matchId != null && nonScorableStatuses.has(status)) {
      excluded.add(String(result.matchId));
    }
  }
  return excluded;
}

function finiteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (!normalized) return null;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

function parseScoreState(value) {
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
    if (!match) return null;
    const home = Number(match[1]);
    const away = Number(match[2]);
    if (!Number.isSafeInteger(home) || !Number.isSafeInteger(away)) return null;
    return { home, away };
  }
  if (value && typeof value === 'object') {
    const home = finiteNumber(value.homeScore ?? value.home);
    const away = finiteNumber(value.awayScore ?? value.away);
    if (home == null || away == null || home < 0 || away < 0 ||
        !Number.isSafeInteger(home) || !Number.isSafeInteger(away)) return null;
    return { home, away };
  }
  return null;
}


function isGoalCountConsistent(predictionType, goals, score) {
  const type = String(predictionType || '');
  const total = score.home + score.away;
  if (type === 'first_half_total' || type === 'remaining_match') {
    return goals === total;
  }
  if (type === 'first_half_home') return goals === score.home;
  if (type === 'first_half_away') return goals === score.away;
  if (type === 'second_half_total') return goals <= total;
  if (type === 'second_half_home') return goals <= score.home;
  if (type === 'second_half_away') return goals <= score.away;
  return goals <= total;
}

function parseScoreDiff(value) {
  const score = parseScoreState(value);
  return score ? score.home - score.away : null;
}

function minuteBucket(minute, addedMinute = 0) {
  const base = finiteNumber(minute);
  const added = finiteNumber(addedMinute);
  if (base == null || added == null || base < 0 || added < 0) return null;
  return Math.floor((base + added) / 5);
}

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function confidenceForSample(count) {
  if (count >= 100) return 'stronger_sample';
  if (count >= 50) return 'moderate_sample';
  if (count >= 20) return 'low_sample';
  if (count >= 10) return 'exploratory_sample';
  return 'insufficient_sample';
}

function compareStableRows(a, b) {
  const timeA = Number.isFinite(a?.createdAtMs) ? a.createdAtMs : 0;
  const timeB = Number.isFinite(b?.createdAtMs) ? b.createdAtMs : 0;
  if (timeA !== timeB) return timeA - timeB;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function chooseOnePerMatch(rows, targetMinute) {
  const byMatch = new Map();
  for (const row of rows) {
    const previous = byMatch.get(row.matchId);
    if (!previous) {
      byMatch.set(row.matchId, row);
      continue;
    }
    const rowElapsed = row.minute + finiteNumber(row.addedMinute ?? 0);
    const previousElapsed = previous.minute + finiteNumber(previous.addedMinute ?? 0);
    const rowDistance = Math.abs(rowElapsed - targetMinute);
    const previousDistance = Math.abs(previousElapsed - targetMinute);
    if (rowDistance < previousDistance ||
        (rowDistance === previousDistance && compareStableRows(row, previous) < 0)) {
      byMatch.set(row.matchId, row);
    }
  }
  return [...byMatch.values()];
}

/**
 * Estimate a historical goal rate from resolved, time-eligible forecasts.
 * The function is deliberately shadow-only and requires an asOf timestamp:
 * both the forecast and its resolved outcome must have been known before it.
 */
function estimateHistoricalGoalProbability({
  observations,
  query,
  minDistinctMatches,
  priorStrength,
  results
} = {}) {
  if (!Array.isArray(observations) || !query || typeof query !== 'object') {
    return { available: false, probability: null, reason: 'Geçerli geçmiş gözlem ve sorgu gerekli.', modelVersion: MODEL_VERSION };
  }

  const asOfMs = timestamp(query.asOf);
  if (asOfMs == null) {
    return { available: false, probability: null, reason: 'Gelecek veri sızıntısını önlemek için asOf zamanı gerekli.', modelVersion: MODEL_VERSION };
  }
  if (!Array.isArray(results)) {
    return { available: false, probability: null, reason: 'İptal/ertelenen maçları dışlamak için sonuç durumu listesi gerekli.', modelVersion: MODEL_VERSION };
  }
  const excluded = buildExcludedMatchIds(results);

  const targetMinute = finiteNumber(query.minute);
  const targetAddedMinute = finiteNumber(query.addedMinute ?? 0);
  const targetElapsedMinute = targetMinute == null || targetAddedMinute == null
    ? null
    : targetMinute + targetAddedMinute;
  const targetBucket = minuteBucket(targetMinute, query.addedMinute ?? 0);
  const targetScore = parseScoreState(query.score ?? query);
  const predictionType = String(query.predictionType || '');
  const targetMatchId = query.matchId == null ? null : String(query.matchId);
  const targetLeague = String(query.league || '').trim().toLowerCase();

  if (targetMinute == null || targetMinute < 0 || targetAddedMinute == null ||
      targetAddedMinute < 0 || targetBucket == null ||
      targetScore == null || !predictionType ||
      minDistinctMatches == null || !Number.isFinite(Number(minDistinctMatches)) ||
      Number(minDistinctMatches) < 1 || priorStrength == null ||
      !Number.isFinite(Number(priorStrength)) || Number(priorStrength) < 0) {
    return { available: false, probability: null, reason: 'Dakika, skor, pazar veya örneklem ayarı geçersiz.', modelVersion: MODEL_VERSION };
  }

  const eligible = [];
  for (const row of observations) {
    if (!row || row.predictionType !== predictionType ||
        typeof row.outcome !== 'boolean' ||
        row.matchId == null ||
        excluded.has(String(row.matchId)) ||
        (targetMatchId != null && String(row.matchId) === targetMatchId)) continue;

    const createdAtMs = timestamp(row.createdAt);
    const resolvedAtMs = timestamp(row.resolvedAt);
    // Legacy outcome + timestamp is not enough by itself: startup
    // reconciliation must first verify the match was scoreable (not canceled).
    const hasResolvedEvidence = row.resolved === true;
    const minute = finiteNumber(row.minute);
    const bucket = minuteBucket(row.minute, row.addedMinute ?? 0);
    const scoreState = parseScoreState(row.score);
    if (!hasResolvedEvidence || createdAtMs == null || resolvedAtMs == null ||
        resolvedAtMs < createdAtMs || createdAtMs >= asOfMs || resolvedAtMs >= asOfMs ||
        minute == null || bucket == null || scoreState == null) continue;

    eligible.push({
      ...row,
      matchId: String(row.matchId),
      minute,
      bucket,
      scoreState,
      leagueKey: String(row.league || '').trim().toLowerCase(),
      createdAtMs
    });
  }

  const periodRows = chooseOnePerMatch(eligible, targetElapsedMinute);
  if (!periodRows.length) {
    return { available: false, probability: null, sampleCount: 0, distinctMatchCount: 0, confidence: confidenceForSample(0), reason: 'Bu pazar için geçmişte doğrulanmış örnek yok.', modelVersion: MODEL_VERSION };
  }

  const priorSuccesses = periodRows.filter(row => row.outcome).length;
  const priorMean = (priorSuccesses + 1) / (periodRows.length + 2);

  const levels = [
    {
      specificity: 'league_minute_score',
      rows: eligible.filter(row => targetLeague && row.leagueKey === targetLeague &&
        row.bucket === targetBucket && row.scoreState.home === targetScore.home &&
        row.scoreState.away === targetScore.away)
    },
    {
      specificity: 'minute_score',
      rows: eligible.filter(row => row.bucket === targetBucket &&
        row.scoreState.home === targetScore.home &&
        row.scoreState.away === targetScore.away)
    },
    {
      specificity: 'minute',
      rows: eligible.filter(row => row.bucket === targetBucket)
    },
    { specificity: 'market_period', rows: eligible }
  ];

  let selected = null;
  const minimum = Math.floor(Number(minDistinctMatches));
  for (const level of levels) {
    const unique = chooseOnePerMatch(level.rows, targetElapsedMinute);
    if (!selected || unique.length > selected.rows.length) {
      selected = { specificity: level.specificity, rows: unique };
    }
    if (unique.length >= minimum) {
      selected = { specificity: level.specificity, rows: unique };
      break;
    }
  }

  const sampleCount = selected.rows.length;
  const successes = selected.rows.filter(row => row.outcome).length;
  const available = sampleCount >= minimum;
  const posterior = (successes + Number(priorStrength) * priorMean) /
    (sampleCount + Number(priorStrength));

  return {
    available,
    probability: available ? Math.round(posterior * 1000) / 10 : null,
    sampleCount,
    distinctMatchCount: sampleCount,
    confidence: confidenceForSample(sampleCount),
    successes,
    specificity: selected.specificity,
    priorProbability: Math.round(priorMean * 1000) / 10,
    modelVersion: MODEL_VERSION,
    reason: available ? null : 'Bağımsız maç örneklemi yetersiz; tarihsel tahmin yayınlanmadı.'
  };
}


/**
 * Estimate whether a goal occurred inside a fixed future interval by pairing
 * resolved start/end snapshots from the same completed historical match.
 * The endpoint must be close to the requested interval; long gaps are abstentions.
 */
function estimateHistoricalIntervalGoalProbability({
  observations,
  results,
  query,
  intervalMinutes,
  minDistinctMatches,
  priorStrength
} = {}) {
  if (!Array.isArray(observations) || !Array.isArray(results) ||
      !query || typeof query !== 'object') {
    return { available: false, probability: null, reason: 'Geçmiş gözlem, sonuç ve sorgu gerekli.', modelVersion: MODEL_VERSION };
  }
  const asOfMs = timestamp(query.asOf);
  const targetMinute = finiteNumber(query.minute);
  const targetAdded = finiteNumber(query.addedMinute ?? 0);
  const targetElapsed = targetMinute == null || targetAdded == null
    ? null : targetMinute + targetAdded;
  const targetBucket = minuteBucket(query.minute, query.addedMinute ?? 0);
  const targetScore = parseScoreState(query.score ?? query);
  const interval = finiteNumber(intervalMinutes);
  const minimum = Math.floor(Number(minDistinctMatches));
  const prior = Number(priorStrength);
  const predictionType = String(query.predictionType || '');
  const targetMatchId = query.matchId == null ? null : String(query.matchId);
  const targetLeague = String(query.league || '').trim().toLowerCase();

  if (asOfMs == null || targetElapsed == null || targetElapsed < 0 ||
      targetBucket == null || !targetScore || !predictionType ||
      interval == null || interval <= 0 || !Number.isFinite(minimum) || minimum < 1 ||
      !Number.isFinite(prior) || prior < 0) {
    return { available: false, probability: null, reason: 'asOf, dakika, skor, pazar veya aralık geçersiz.', modelVersion: MODEL_VERSION };
  }

  const excluded = buildExcludedMatchIds(results);
  const finished = new Set(
    results.filter(result => {
      const status = String(result?.status || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return result?.matchId != null &&
        !excluded.has(String(result.matchId)) &&
        ['finished', 'ft', 'fulltime', 'afterextratime', 'afterpenalties'].includes(status);
    }).map(result => String(result.matchId))
  );
  const byMatch = new Map();
  for (const row of observations) {
    if (!row || row.predictionType !== predictionType || row.matchId == null ||
        String(row.matchId) === targetMatchId ||
        !finished.has(String(row.matchId)) || row.resolved !== true ||
        typeof row.outcome !== 'boolean') continue;
    const createdAtMs = timestamp(row.createdAt);
    const resolvedAtMs = timestamp(row.resolvedAt);
    const minute = finiteNumber(row.minute);
    const added = finiteNumber(row.addedMinute ?? 0);
    const goals = finiteNumber(row.goalsSoFar);
    const score = parseScoreState(row.score);
    if (createdAtMs == null || resolvedAtMs == null ||
        createdAtMs >= asOfMs || resolvedAtMs >= asOfMs ||
        resolvedAtMs < createdAtMs || minute == null || added == null ||
        minute < 0 || added < 0 || goals == null || !Number.isSafeInteger(goals) ||
        goals < 0 || !score || !isGoalCountConsistent(row.predictionType, goals, score)) continue;
    const item = {
      ...row,
      matchId: String(row.matchId),
      minute,
      addedMinute: added,
      elapsed: minute + added,
      bucket: minuteBucket(minute, added),
      goalsSoFar: goals,
      scoreState: score,
      leagueKey: String(row.league || '').trim().toLowerCase(),
      createdAtMs
    };
    const rows = byMatch.get(item.matchId) || [];
    rows.push(item);
    byMatch.set(item.matchId, rows);
  }

  const tolerance = Math.min(3, Math.max(1, interval / 4));
  const pairs = [];
  for (const rows of byMatch.values()) {
    rows.sort((a, b) => a.elapsed - b.elapsed || a.createdAtMs - b.createdAtMs);
    const starts = rows.filter(row => row.elapsed <= targetElapsed &&
      row.bucket === targetBucket &&
      row.scoreState.home === targetScore.home &&
      row.scoreState.away === targetScore.away);
    if (!starts.length) continue;
    const start = starts.reduce((best, row) => {
      const distance = Math.abs(row.elapsed - targetElapsed);
      const bestDistance = Math.abs(best.elapsed - targetElapsed);
      return distance < bestDistance ||
        (distance === bestDistance && compareStableRows(row, best) < 0)
        ? row : best;
    });
    const expectedEnd = start.elapsed + interval;
    const endpoints = rows.filter(row =>
      row.elapsed > start.elapsed &&
      row.createdAtMs > start.createdAtMs &&
      row.scoreState.home >= start.scoreState.home &&
      row.scoreState.away >= start.scoreState.away &&
      Math.abs(row.elapsed - expectedEnd) <= tolerance
    );
    if (!endpoints.length) continue;
    const end = endpoints.reduce((best, row) => {
      const distance = Math.abs(row.elapsed - expectedEnd);
      const bestDistance = Math.abs(best.elapsed - expectedEnd);
      return distance < bestDistance ||
        (distance === bestDistance && compareStableRows(row, best) < 0)
        ? row : best;
    });
    pairs.push({
      matchId: start.matchId,
      leagueKey: start.leagueKey,
      bucket: start.bucket,
      scoreState: start.scoreState,
      outcome: predictionType.endsWith('_home')
        ? end.scoreState.home > start.scoreState.home
        : predictionType.endsWith('_away')
          ? end.scoreState.away > start.scoreState.away
          : end.goalsSoFar > start.goalsSoFar,
      distance: Math.abs(start.elapsed - targetElapsed)
    });
  }

  if (!pairs.length) {
    return { available: false, probability: null, sampleCount: 0, distinctMatchCount: 0, confidence: confidenceForSample(0), reason: 'Bu zaman aralığı için doğrulanmış geçmiş örnek yok.', modelVersion: MODEL_VERSION };
  }
  const levels = [
    { specificity: 'league_minute_score', rows: pairs.filter(row =>
      targetLeague && row.leagueKey === targetLeague && row.bucket === targetBucket &&
      row.scoreState.home === targetScore.home && row.scoreState.away === targetScore.away) },
    { specificity: 'minute_score', rows: pairs.filter(row =>
      row.bucket === targetBucket && row.scoreState.home === targetScore.home &&
      row.scoreState.away === targetScore.away) },
    { specificity: 'minute', rows: pairs.filter(row => row.bucket === targetBucket) },
    { specificity: 'market_period', rows: pairs }
  ];
  let selected = null;
  for (const level of levels) {
    const unique = new Map();
    for (const row of level.rows) {
      const previous = unique.get(row.matchId);
      if (!previous || row.distance < previous.distance) unique.set(row.matchId, row);
    }
    const rows = [...unique.values()];
    if (!selected || rows.length > selected.rows.length) {
      selected = { specificity: level.specificity, rows };
    }
    if (rows.length >= minimum) {
      selected = { specificity: level.specificity, rows };
      break;
    }
  }
  const sampleCount = selected.rows.length;
  const successes = selected.rows.filter(row => row.outcome).length;
  // Shrink a narrow league/minute/score estimate toward the broader market-period
  // rate, not toward its own rate (which would make the prior a no-op).
  const priorSuccesses = pairs.filter(row => row.outcome).length;
  const priorMean = (priorSuccesses + 1) / (pairs.length + 2);
  const posterior = (successes + prior * priorMean) / (sampleCount + prior);
  const available = sampleCount >= minimum;
  return {
    available,
    probability: available ? Math.round(posterior * 1000) / 10 : null,
    intervalMinutes: interval,
    sampleCount,
    distinctMatchCount: sampleCount,
    confidence: confidenceForSample(sampleCount),
    successes,
    specificity: selected.specificity,
    modelVersion: MODEL_VERSION,
    reason: available ? null : 'Bağımsız maç örneklemi yetersiz; aralık tahmini yayınlanmadı.'
  };
}

module.exports = {
  MODEL_VERSION,
  buildExcludedMatchIds,
  estimateHistoricalGoalProbability,
  estimateHistoricalIntervalGoalProbability,
  minuteBucket,
  parseScoreDiff,
  parseScoreState
};
