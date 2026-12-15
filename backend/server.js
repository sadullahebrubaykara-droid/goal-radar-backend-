
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);

const CONFIG = {
  pitchBase: (process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev').replace(/\/$/, ''),
  pitchKey: process.env.PITCHAPI_API_KEY || '',
  goalBase: (process.env.GOAL_API_BASE_URL || '').replace(/\/$/, ''),
  goalKey: process.env.GOAL_API_KEY || '',
  sportBase: (process.env.SPORTAPI_BASE_URL || '').replace(/\/$/, ''),
  sportKey: process.env.SPORTAPI_KEY || '',
  refreshMs: Math.max(120000, Number(process.env.REFRESH_INTERVAL_MS || 120000)),
  livePollMs: Math.max(10000, Number(process.env.LIVE_POLL_MS || 30000)),
  timeoutMs: 12000
};

const state = {
  matches: [],
  lastRefresh: null,
  lastError: null,
  sources: {},
  apiHealth: {},
  polling: false,
  lastLivePoll: 0
};

const liveCache = new Map();
const predictionHistory = new Map();

function safeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(',', '.').replace('%', ''));
  return Number.isFinite(n) ? n : null;
}

function firstValue(object, paths) {
  for (const path of paths) {
    let value = object;
    for (const key of path.split('.')) {
      value = value?.[key];
    }
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function parseMinute(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'object') {
    const elapsed = safeNumber(value.elapsed ?? value.minute);
    const extra = safeNumber(value.extra ?? value.added);
    if (elapsed !== null) return elapsed + (extra || 0);
    return null;
  }

  const text = String(value);
  const match = text.match(/(\d+)\s*(?:\+\s*(\d+))?/);

  if (!match) return safeNumber(value);

  return Number(match[1]) + Number(match[2] || 0);
}

function normalizeStatus(raw, kickoff, minute) {
  const status = typeof raw === 'object'
    ? [
        raw.short, raw.code, raw.name, raw.type,
        raw.description, raw.state
      ].filter(Boolean).join(' ').toLowerCase()
    : String(raw || '').toLowerCase();

  if (/cancel|postpon|abandon|suspend|void/.test(status)) {
    return 'postponed';
  }

  if (/finished|full.?time|\bft\b|ended|complete/.test(status)) {
    return 'finished';
  }

  if (/half.?time|\bht\b|break/.test(status)) {
    return 'halftime';
  }

  if (/live|in.?play|playing|1h|2h|extra.?time|penalty/.test(status)) {
    return 'live';
  }

  if (minute !== null && minute > 0) return 'live';

  if (kickoff) {
    const date = new Date(kickoff);
    if (!Number.isNaN(date.getTime()) && date.getTime() <= Date.now()) {
      return 'scheduled';
    }
  }

  return 'scheduled';
}

function unwrapData(payload) {
  let data = payload;

  for (let i = 0; i < 5; i++) {
    if (!data || typeof data !== 'object') break;

    if (Array.isArray(data)) return data;

    if (data.data !== undefined) {
      data = data.data;
      continue;
    }

    if (data.matches !== undefined) {
      data = data.matches;
      continue;
    }

    if (data.fixtures !== undefined) {
      data = data.fixtures;
      continue;
    }

    if (data.results !== undefined) {
      data = data.results;
      continue;
    }

    break;
  }

  return Array.isArray(data) ? data : [];
}

function extractMatch(raw, source) {
  const home = firstValue(raw, [
    'home.name', 'teams.home.name', 'homeTeam.name',
    'home_team.name', 'localteam.name'
  ]);

  const away = firstValue(raw, [
    'away.name', 'teams.away.name', 'awayTeam.name',
    'away_team.name', 'visitorteam.name'
  ]);

  const kickoff = firstValue(raw, [
    'kickoff', 'starting_at', 'date', 'fixture.date',
    'fixture.timestamp', 'match_date'
  ]);

  const rawMinute = firstValue(raw, [
    'clock', 'minute', 'time.elapsed', 'fixture.status.elapsed',
    'status.elapsed'
  ]);

  const minute = parseMinute(rawMinute);

  const rawStatus = firstValue(raw, [
    'status', 'fixture.status', 'match_status'
  ]);

  const homeScore = safeNumber(firstValue(raw, [
    'score.home', 'scores.home', 'goals.home',
    'home.score', 'scores.home_score'
  ]));

  const awayScore = safeNumber(firstValue(raw, [
    'score.away', 'scores.away', 'goals.away',
    'away.score', 'scores.away_score'
  ]));

  const id = firstValue(raw, [
    'id', 'match_id', 'fixture.id', 'event_id'
  ]);

  if (!id || !home || !away) return null;

  return {
    id: String(id),
    sourceId: String(id),
    source,
    home,
    away,
    league: firstValue(raw, [
      'league.name', 'competition.name', 'tournament.name'
    ]) || 'Bilinmeyen Lig',
    country: firstValue(raw, [
      'league.country', 'competition.country'
    ]) || '',
    kickoff: kickoff ? new Date(kickoff).toISOString() : null,
    status: normalizeStatus(rawStatus, kickoff, minute),
    minute,
    homeScore,
    awayScore,
    stats: null,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    updatedAt: new Date().toISOString()
  };
}

function requestTimeout() {
  return AbortSignal.timeout(CONFIG.timeoutMs);
}

async function requestJson(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: requestTimeout()
  });

  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    error.retryAfter = response.headers.get('retry-after');
    throw error;
  }

  return response.json();
}

function recordApiResult(source, error) {
  const item = state.apiHealth[source] || {
    successes: 0,
    errors: 0,
    rateLimitedUntil: 0,
    lastError: null
  };

  if (!error) {
    item.successes++;
    item.lastError = null;
  } else {
    item.errors++;
    item.lastError = error.message;

    if (error.status === 429) {
      const seconds = Math.max(10, Number(error.retryAfter || 60));
      item.rateLimitedUntil = Date.now() + seconds * 1000;
    }
  }

  state.apiHealth[source] = item;
}

async function pitchGet(path) {
  if (!CONFIG.pitchKey) {
    throw new Error('PITCHAPI_API_KEY tanımlı değil');
  }

  const health = state.apiHealth.pitchapi;

  if (health?.rateLimitedUntil > Date.now()) {
    throw new Error('PitchAPI kota bekleme süresinde');
  }

  try {
    const result = await requestJson(
      `${CONFIG.pitchBase}${path}`,
      { 'X-API-KEY': CONFIG.pitchKey }
    );

    recordApiResult('pitchapi', null);
    return result;
  } catch (error) {
    recordApiResult('pitchapi', error);
    throw error;
  }
}

function dateString(date) {
  return date.toISOString().slice(0, 10);
}

async function loadPitchMatches() {
  const all = [];
  const today = new Date();

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date(today);
    date.setUTCDate(date.getUTCDate() + offset);

    try {
      const payload = await pitchGet(
        `/v1/date/${dateString(date)}?status=all`
      );

      for (const raw of unwrapData(payload)) {
        const match = extractMatch(raw, 'pitchapi');
        if (match) all.push(match);
      }
    } catch (error) {
      console.error('PitchAPI fikstür:', error.message);
    }
  }

  return all;
}

async function loadOptionalSource(source) {
  const config = source === 'goalapi'
    ? { base: CONFIG.goalBase, key: CONFIG.goalKey }
    : { base: CONFIG.sportBase, key: CONFIG.sportKey };

  if (!config.base || !config.key) {
    state.sources[source] = 'not_configured';
    return [];
  }

  try {
    const payload = await requestJson(config.base, {
      Authorization: `Bearer ${config.key}`,
      'X-API-KEY': config.key
    });

    recordApiResult(source, null);
    state.sources[source] = 'ok';

    return unwrapData(payload)
      .map(raw => extractMatch(raw, source))
      .filter(Boolean);
  } catch (error) {
    recordApiResult(source, error);
    state.sources[source] = 'error';
    console.error(`${source}:`, error.message);
    return [];
  }
}

function mergeMatches(primary, secondary) {
  const map = new Map();

  for (const match of [...primary, ...secondary]) {
    const key = `${match.home.toLowerCase()}_${match.away.toLowerCase()}_${match.kickoff || ''}`;

    const existing = map.get(key);

    if (!existing) {
      map.set(key, match);
    } else if (
      match.source === 'pitchapi' ||
      (existing.minute === null && match.minute !== null)
    ) {
      map.set(key, {
        ...existing,
        ...match,
        stats: existing.stats || match.stats
      });
    }
  }

  return [...map.values()];
}

async function refreshMatches() {
  if (state.polling) return;

  state.polling = true;

  try {
    const pitch = await loadPitchMatches();
    const goal = await loadOptionalSource('goalapi');
    const sport = await loadOptionalSource('sportapi');

    state.sources.pitchapi = pitch.length ? 'ok' : 'error';

    const merged = mergeMatches(pitch, [...goal, ...sport]);

    state.matches = merged.filter(match =>
      !['finished', 'postponed'].includes(match.status)
    );

    state.lastRefresh = new Date().toISOString();
    state.lastError = null;

    console.log(`Maç listesi güncellendi: ${state.matches.length}`);
  } catch (error) {
    state.lastError = error.message;
    console.error('Maç yenileme hatası:', error.message);
  } finally {
    state.polling = false;
  }
}

function extractStats(payload) {
  const data = payload?.data?.match ||
    payload?.data?.fixture ||
    payload?.data ||
    payload?.match ||
    payload;

  const stats = {};

  const aliases = {
    homeShots: ['home.shots', 'statistics.home.shots', 'home_stats.shots'],
    awayShots: ['away.shots', 'statistics.away.shots', 'away_stats.shots'],
    homeShotsOnTarget: [
      'home.shots_on_target',
      'statistics.home.shots_on_target',
      'home_stats.shots_on_target'
    ],
    awayShotsOnTarget: [
      'away.shots_on_target',
      'statistics.away.shots_on_target',
      'away_stats.shots_on_target'
    ],
    homeCorners: ['home.corners', 'statistics.home.corners'],
    awayCorners: ['away.corners', 'statistics.away.corners'],
    homeDangerousAttacks: [
      'home.dangerous_attacks',
      'statistics.home.dangerous_attacks'
    ],
    awayDangerousAttacks: [
      'away.dangerous_attacks',
      'statistics.away.dangerous_attacks'
    ],
    homePossession: ['home.possession', 'statistics.home.possession'],
    awayPossession: ['away.possession', 'statistics.away.possession']
  };

  for (const [key, paths] of Object.entries(aliases)) {
    stats[key] = safeNumber(firstValue(data, paths));
  }

  const useful = Object.values(stats).some(value => value !== null);

  return useful ? stats : null;
}

async function fetchLiveStats(match) {
  if (!match.sourceId || match.source !== 'pitchapi') {
    return null;
  }

  const cached = liveCache.get(match.id);

  if (cached && Date.now() - cached.time < CONFIG.livePollMs) {
    return cached.value;
  }

  const payload = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.sourceId)}/live`
  );

  const data = payload?.data?.match ||
    payload?.data ||
    payload?.match ||
    payload;

  const minute = parseMinute(firstValue(data, [
    'clock', 'minute', 'time.elapsed', 'status.elapsed'
  ]));

  const status = firstValue(data, ['status', 'fixture.status']);

  const homeScore = safeNumber(firstValue(data, [
    'score.home', 'scores.home', 'goals.home'
  ]));

  const awayScore = safeNumber(firstValue(data, [
    'score.away', 'scores.away', 'goals.away'
  ]));

  if (minute !== null) match.minute = minute;
  if (homeScore !== null) match.homeScore = homeScore;
  if (awayScore !== null) match.awayScore = awayScore;

  match.status = normalizeStatus(status, match.kickoff, match.minute);

  let stats = extractStats(payload);

  if (!stats) {
    try {
      const statsPayload = await pitchGet(
        `/v1/matches/${encodeURIComponent(match.sourceId)}/stats`
      );
      stats = extractStats(statsPayload);
    } catch (error) {
      console.error('Maç istatistikleri:', error.message);
    }
  }

  liveCache.set(match.id, { time: Date.now(), value: stats });
  return stats;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function probabilityPair(probability, reason) {
  if (probability === null || !Number.isFinite(probability)) {
    return {
      status: 'insufficient_data',
      olur: null,
      olmaz: null,
      confidence: 0,
      reason
    };
  }

  const olur = Math.round(clamp(probability, 1, 99));

  return {
    status: 'calculated',
    olur,
    olmaz: 100 - olur,
    confidence: 60,
    reason
  };
}

function calculateGoalProbability(match, stats, horizon) {
  const minute = match.minute;

  if (minute === null || !stats) return null;

  const homeShots = stats.homeShots || 0;
  const awayShots = stats.awayShots || 0;
  const shots = homeShots + awayShots;

  const homeTarget = stats.homeShotsOnTarget || 0;
  const awayTarget = stats.awayShotsOnTarget || 0;
  const onTarget = homeTarget + awayTarget;

  const corners = (stats.homeCorners || 0) + (stats.awayCorners || 0);

  const dangerous =
    (stats.homeDangerousAttacks || 0) +
    (stats.awayDangerousAttacks || 0);

  const hasData = [
    stats.homeShots, stats.awayShots,
    stats.homeShotsOnTarget, stats.awayShotsOnTarget,
    stats.homeCorners, stats.awayCorners,
    stats.homeDangerousAttacks, stats.awayDangerousAttacks
  ].some(value => value !== null);

  if (!hasData) return null;

  let remaining;

  if (horizon === 'firstHalf') {
    if (minute >= 50) return 0;
    remaining = Math.max(0, 45 - minute);
  } else {
    if (minute >= 120) return 0;
    remaining = Math.max(0, 95 - minute);
  }

  if (remaining <= 0) return 0;

  const pressure =
    shots * 0.055 +
    onTarget * 0.16 +
    corners * 0.075 +
    dangerous * 0.004;

  const timeFactor = remaining / 45;
  const intensity = clamp(pressure, 0.05, 3.5);

  const probability = 1 - Math.exp(
    -0.12 * timeFactor * (1 + intensity)
  );

  return clamp(probability * 100, 1, 95);
}

function makePrediction(match, stats) {
  const first = calculateGoalProbability(match, stats, 'firstHalf');
  const remaining = calculateGoalProbability(match, stats, 'remaining');

  return {
    firstHalf: probabilityPair(
      first,
      first === null ? 'Yeterli canlı istatistik yok' :
      match.minute >= 50 ? 'İlk yarı tamamlandı' : 'Canlı istatistik tahmini'
    ),
    remainingMatch: probabilityPair(
      remaining,
      remaining === null ? 'Yeterli canlı istatistik yok' :
      'Maçın kalan süresi için tahmin'
    ),
    updatedAt: new Date().toISOString()
  };
}

function savePredictionHistory(match) {
  const key = match.id;

  const record = {
    minute: match.minute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    firstHalf: match.firstHalfPrediction,
    remainingMatch: match.remainingMatchPrediction,
    createdAt: new Date().toISOString()
  };

  const history = predictionHistory.get(key) || [];
  history.push(record);

  if (history.length > 100) history.shift();

  predictionHistory.set(key, history);
}

async function processLiveMatches() {
  if (Date.now() - state.lastLivePoll < CONFIG.livePollMs) return;

  state.lastLivePoll = Date.now();

  const candidates = state.matches.filter(match =>
    match.source === 'pitchapi' &&
    ['live', 'halftime', 'scheduled'].includes(match.status)
  );

  for (const match of candidates.slice(0, 20)) {
    try {
      if (match.status === 'scheduled') {
        const kickoff = match.kickoff ? new Date(match.kickoff).getTime() : 0;

        if (!kickoff || Date.now() < kickoff - 10 * 60 * 1000) {
          continue;
        }
      }

      const stats = await fetchLiveStats(match);

      if (stats) match.stats = stats;

      if (match.status === 'finished' || match.status === 'postponed') {
        continue;
      }

      const prediction = makePrediction(match, match.stats);

      match.firstHalfPrediction = prediction.firstHalf;
      match.remainingMatchPrediction = prediction.remainingMatch;
      match.updatedAt = prediction.updatedAt;

      savePredictionHistory(match);
    } catch (error) {
      console.error(`Canlı maç ${match.id}:`, error.message);
    }
  }

  state.matches = state.matches.filter(match =>
    !['finished', 'postponed'].includes(match.status)
  );
}

function publicMatch(match) {
  return {
    ...match,
    firstHalf: match.firstHalfPrediction,
    remainingMatch: match.remainingMatchPrediction
  };
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar',
    version: '1.0.0',
    status: 'active'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    lastRefresh: state.lastRefresh,
    matches: state.matches.length
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    service: 'Goal Radar',
    status: 'active'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: state.sources,
    configured: {
      pitchapi: Boolean(CONFIG.pitchKey),
      goalapi: Boolean(CONFIG.goalKey && CONFIG.goalBase),
      sportapi: Boolean(CONFIG.sportKey && CONFIG.sportBase)
    },
    apiHealth: state.apiHealth
  });
});

app.get('/api/system/status', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    matches: state.matches.length,
    lastRefresh: state.lastRefresh,
    lastError: state.lastError,
    polling: state.polling
  });
});

app.get('/api/matches', (req, res) => {
  const matches = state.matches.map(publicMatch);

  res.json({
    success: true,
    total: matches.length,
    total_matches: matches.length,
    live: matches.filter(m => m.status === 'live').length,
    matches
  });
});

app.get('/api/matches/today', (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  const matches = state.matches
    .filter(match => match.kickoff?.slice(0, 10) === today)
    .map(publicMatch);

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get('/api/analysis', (req, res) => {
  const matches = state.matches.map(match => ({
    ...publicMatch(match),
    firstHalfPrediction: match.firstHalfPrediction,
    remainingMatchPrediction: match.remainingMatchPrediction
  }));

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get('/api/matches/:id/history', (req, res) => {
  res.json({
    success: true,
    history: predictionHistory.get(String(req.params.id)) || []
  });
});

app.post('/api/refresh', async (req, res) => {
  await refreshMatches();
  await processLiveMatches();

  res.json({
    success: true,
    total: state.matches.length,
    lastRefresh: state.lastRefresh
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint bulunamadı',
    path: req.path
  });
});

async function start() {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
  });

  await refreshMatches();
  await processLiveMatches();

  setInterval(refreshMatches, CONFIG.refreshMs);
  setInterval(processLiveMatches, CONFIG.livePollMs);
}

start().catch(error => {
  console.error('Başlatma hatası:', error);
  process.exit(1);
});
