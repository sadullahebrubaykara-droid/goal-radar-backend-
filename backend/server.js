
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// ============================================
// GOAL RADAR - BACKEND
// Tek dosya: backend/server.js
// ============================================

const PORT = Number(process.env.PORT || 10000);

const REFRESH_INTERVAL_MS = Math.max(
  45000,
  Number(process.env.REFRESH_INTERVAL_MS || 45000)
);

const LIVE_POLL_MS = Math.max(
  15000,
  Number(process.env.LIVE_POLL_MS || 15000)
);

const REQUEST_TIMEOUT_MS = 15000;

const PITCH_BASE = 'https://api.pitchapi.dev/v1';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';

const KEYS = {
  pitch: process.env.PITCHAPI_API_KEY || '',
  goal: process.env.GOAL_API_KEY || '',
  sport: process.env.SPORTAPI_KEY || ''
};

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('localhost')
        ? false
        : { rejectUnauthorized: false }
    })
  : null;

const state = {
  matches: [],
  sourceStatus: {
    pitchApi: 'configured',
    goalApi: 'configured',
    sportApi: 'configured'
  },
  sourceErrors: {},
  sourceBlockedUntil: {},
  lastRefreshAt: null,
  lastLivePollAt: null,
  lastRefreshError: null,
  refreshing: false,
  database: false,
  refreshDurationMs: 0
};

const liveCache = new Map();
const savedPredictionKeys = new Set();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function normalizeName(value) {
  return cleanText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function firstValue(obj, keys, fallback = null) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return fallback;
}

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;

  const candidates = [
    payload?.data,
    payload?.matches,
    payload?.fixtures,
    payload?.results,
    payload?.response,
    payload?.items,
    payload?.data?.data,
    payload?.data?.matches,
    payload?.data?.fixtures,
    payload?.data?.results
  ];

  return candidates.find(Array.isArray) || [];
}

function parseMinute(value) {
  if (typeof value === 'number') return value;

  const str = cleanText(value);
  const match = str.match(/(\d+)(?:\s*\+\s*(\d+))?/);

  if (!match) return 0;

  return Number(match[1]) + Number(match[2] || 0);
}

function normalizeStatus(value) {
  const s = cleanText(value).toLowerCase();

  if (/postponed|cancelled|canceled|ertelendi|iptal/.test(s)) {
    return 'postponed';
  }

  if (/finished|full.?time|^ft$|after.?extra|aet|pens|maç bitti/.test(s)) {
    return 'finished';
  }

  if (/half.?time|halftime|^ht$|devre/.test(s)) {
    return 'halftime';
  }

  if (
    /live|started|in.?play|first.?half|second.?half|1st.?half|2nd.?half|extra.?time|in.?progress/.test(s)
  ) {
    return 'live';
  }

  if (/suspended|interrupted/.test(s)) return 'suspended';

  return 'scheduled';
}

function normalizeMatch(raw, source) {
  const home = firstValue(raw, [
    'homeTeam', 'home_team', 'home', 'localteam',
    'team_home', 'homeName'
  ]);

  const away = firstValue(raw, [
    'awayTeam', 'away_team', 'away', 'visitorteam',
    'team_away', 'awayName'
  ]);

  const homeName = typeof home === 'object'
    ? firstValue(home, ['name', 'display_name'], '')
    : home;

  const awayName = typeof away === 'object'
    ? firstValue(away, ['name', 'display_name'], '')
    : away;

  if (!homeName || !awayName) return null;

  const id = firstValue(raw, [
    'id', 'fixture_id', 'match_id', 'fixtureId'
  ]);

  const kickoff = firstValue(raw, [
    'kickoff', 'kickoffUtc', 'kickoff_utc',
    'time_utc', 'date', 'datetime', 'matchDate'
  ]);

  const status = normalizeStatus(firstValue(raw, [
    'status', 'match_status', 'state', 'short_status'
  ], ''));

  const homeScore = firstValue(raw, [
    'homeScore', 'home_score', 'score_home',
    'match_hometeam_score'
  ]);

  const awayScore = firstValue(raw, [
    'awayScore', 'away_score', 'score_away',
    'match_awayteam_score'
  ]);

  const minute = parseMinute(firstValue(raw, [
    'minute', 'matchMinute', 'elapsed',
    'matchElapsed', 'clock'
  ], 0));

  const leagueObj = raw.league || raw.competition || {};

  return {
    id: String(id || `${source}-${normalizeName(homeName)}-${normalizeName(awayName)}`),
    source,
    homeTeam: cleanText(homeName),
    awayTeam: cleanText(awayName),
    league: cleanText(firstValue(raw, [
      'league_name', 'leagueName', 'league',
      'competition_name', 'competition'
    ], typeof leagueObj === 'object' ? leagueObj.name : leagueObj)),
    country: cleanText(firstValue(raw, [
      'country', 'league_geo', 'league_zone'
    ], '')),
    status,
    minute,
    homeScore: homeScore === null ? null : Number(homeScore),
    awayScore: awayScore === null ? null : Number(awayScore),
    kickoff: kickoff ? new Date(kickoff).toISOString() : null,
    live: status === 'live' || status === 'halftime',
    stats: null,
    events: [],
    analysis: null,
    sources: [source],
    updatedAt: new Date().toISOString()
  };
}

function matchKey(match) {
  return [
    normalizeName(match.homeTeam),
    normalizeName(match.awayTeam),
    match.kickoff ? match.kickoff.slice(0, 10) : ''
  ].join('|');
}

function mergeMatches(allMatches) {
  const merged = new Map();

  for (const match of allMatches) {
    if (!match) continue;

    const key = matchKey(match);
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, match);
      continue;
    }

    existing.sources = [
      ...new Set([...existing.sources, ...match.sources])
    ];

    // Canlı ve skor bilgisi bulunan kaynağı tercih et.
    if (match.live || (
      match.homeScore !== null && match.awayScore !== null
    )) {
      Object.assign(existing, {
        status: match.status,
        minute: match.minute,
        homeScore: match.homeScore,
        awayScore: match.awayScore,
        live: match.live
      });
    }

    if (!existing.league && match.league) {
      existing.league = match.league;
    }

    if (!existing.country && match.country) {
      existing.country = match.country;
    }
  }

  return [...merged.values()];
}

async function requestJson(url, headers = {}, source = 'unknown') {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...headers
      },
      signal: controller.signal
    });

    if (response.status === 304) return null;

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') || 3600);

      state.sourceBlockedUntil[source] =
        Date.now() + Math.max(60, retryAfter) * 1000;

      throw new Error(`429_RATE_LIMIT_${source}`);
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error(`AUTH_${response.status}_${source}`);
    }

    if (!response.ok) {
      throw new Error(`HTTP_${response.status}_${source}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function sourceGet(source, path) {
  if (state.sourceBlockedUntil[source] > Date.now()) {
    throw new Error(`SOURCE_COOLDOWN_${source}`);
  }

  let url;
  let headers = {};

  if (source === 'pitchApi') {
    if (!KEYS.pitch) throw new Error('PITCH_KEY_MISSING');
    url = `${PITCH_BASE}${path}`;
    headers['X-API-KEY'] = KEYS.pitch;
  }

  if (source === 'goalApi') {
    if (!KEYS.goal) throw new Error('GOAL_KEY_MISSING');
    url = `${GOAL_BASE}${path}`;
    headers.Authorization = `Bearer ${KEYS.goal}`;
  }

  if (source === 'sportApi') {
    if (!KEYS.sport) throw new Error('SPORT_KEY_MISSING');
    url = `${SPORT_BASE}${path}`;
    headers['X-Api-Key'] = KEYS.sport;
  }

  const result = await requestJson(url, headers, source);

  state.sourceStatus[source] = 'ok';
  state.sourceErrors[source] = null;

  return result;
}


async function loadPitchFixtures() {
  const results = [];

  for (const offset of [-1, 0, 1]) {
    const date = utcDate(offset);

    const payload = await sourceGet(
      'pitchApi',
      `/date/${date}?status=all`
    );

    for (const raw of extractArray(payload)) {
      const match = normalizeMatch(raw, 'pitch-api');
      if (match) results.push(match);
    }
  }

  return results;
}

async function loadGoalFixtures() {
  const results = [];

  for (const offset of [-1, 0, 1]) {
    const date = utcDate(offset);

    const payload = await sourceGet(
      'goalApi',
      `/fixtures/date/${date}`
    );

    for (const raw of extractArray(payload)) {
      const match = normalizeMatch(raw, 'goal-api');
      if (match) results.push(match);
    }
  }

  return results;
}

async function loadSportFixtures() {
  const results = [];

  const payload = await sourceGet(
    'sportApi',
    '/fixtures'
  );

  for (const raw of extractArray(payload)) {
    const match = normalizeMatch(raw, 'sport-api');
    if (match) results.push(match);
  }

  return results;
}

async function safeSourceLoad(name, loader) {
  try {
    const matches = await loader();

    state.sourceStatus[name] = 'ok';
    state.sourceErrors[name] = null;

    return matches;
  } catch (error) {
    const message = String(error.message || error);

    state.sourceErrors[name] = message;

    if (message.includes('429')) {
      state.sourceStatus[name] = 'quota';
    } else if (message.includes('401') || message.includes('403')) {
      state.sourceStatus[name] = 'unauthorized';
    } else if (message.includes('COOLDOWN')) {
      state.sourceStatus[name] = 'cooldown';
    } else {
      state.sourceStatus[name] = 'error';
    }

    console.error(`[${name}]`, message);

    return [];
  }
}

async function refreshMatches() {
  if (state.refreshing) return;

  state.refreshing = true;
  const started = Date.now();

  try {
    // Üç kaynağı bağımsız dene.
    // Birinin hatası diğerlerini durdurmaz.
    const [pitch, goal, sport] = await Promise.all([
      safeSourceLoad('pitchApi', loadPitchFixtures),
      safeSourceLoad('goalApi', loadGoalFixtures),
      safeSourceLoad('sportApi', loadSportFixtures)
    ]);

    const incoming = [...pitch, ...goal, ...sport];

    // Bütün kaynaklar başarısızsa eski listeyi koru.
    if (incoming.length === 0) {
      state.lastRefreshError = 'Hiçbir kaynaktan maç alınamadı.';
      return;
    }

    state.matches = mergeMatches(incoming)
      .filter(match => match.status !== 'postponed')
      .filter(match => match.status !== 'finished')
      .sort((a, b) => {
        if (a.live !== b.live) return a.live ? -1 : 1;
        return new Date(a.kickoff || 0) - new Date(b.kickoff || 0);
      });

    state.lastRefreshAt = new Date().toISOString();
    state.lastRefreshError = null;

    console.log(
      `Goal Radar yenilendi: ${state.matches.length} maç, ` +
      `${state.matches.filter(m => m.live).length} canlı`
    );
  } catch (error) {
    state.lastRefreshError = error.message;
    console.error('Yenileme hatası:', error);
  } finally {
    state.refreshDurationMs = Date.now() - started;
    state.refreshing = false;
  }
}

// ============================================
// CANLI VERİ VE İSTATİSTİKLER
// ============================================

function findDeepValue(obj, aliases, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) {
    return null;
  }

  for (const [key, value] of Object.entries(obj)) {
    const normalizedKey = normalizeName(key);

    if (
      aliases.some(alias => normalizedKey === normalizeName(alias))
    ) {
      const numeric = Number(
        typeof value === 'object'
          ? firstValue(value, ['value', 'total', 'count'], NaN)
          : value
      );

      if (Number.isFinite(numeric)) return numeric;
    }
  }

  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      const found = findDeepValue(value, aliases, depth + 1);
      if (found !== null) return found;
    }
  }

  return null;
}

function extractLiveStats(payload) {
  const data = payload?.data || payload;

  const aliases = {
    homeShots: ['home_shots', 'shots_home', 'total_shots_home'],
    awayShots: ['away_shots', 'shots_away', 'total_shots_away'],
    homeOnTarget: [
      'home_shots_on_target',
      'shots_on_target_home',
      'home_sot'
    ],
    awayOnTarget: [
      'away_shots_on_target',
      'shots_on_target_away',
      'away_sot'
    ],
    homeCorners: ['home_corners', 'corners_home'],
    awayCorners: ['away_corners', 'corners_away'],
    homeXg: ['home_xg', 'expected_goals_home'],
    awayXg: ['away_xg', 'expected_goals_away']
  };

  const result = {};

  for (const [name, keys] of Object.entries(aliases)) {
    result[name] = findDeepValue(data, keys);
  }

  result.available = Object.values(result).some(
    value => typeof value === 'number'
  );

  return result;
}

async function fetchPitchLive(match) {
  return sourceGet(
    'pitchApi',
    `/matches/${encodeURIComponent(match.id)}/live`
  );
}

async function fetchGoalLive(match) {
  return sourceGet(
    'goalApi',
    `/fixtures/${encodeURIComponent(match.id)}/statistics`
  );
}

async function fetchSportLive(match) {
  return sourceGet(
    'sportApi',
    `/fixtures/${encodeURIComponent(match.id)}/statistics`
  );
}

async function getLiveStats(match) {
  const cached = liveCache.get(match.id);

  if (
    cached &&
    Date.now() - cached.timestamp < LIVE_POLL_MS
  ) {
    return cached.stats;
  }

  const sources = [
    {
      name: 'pitchApi',
      fn: () => fetchPitchLive(match)
    },
    {
      name: 'goalApi',
      fn: () => fetchGoalLive(match)
    },
    {
      name: 'sportApi',
      fn: () => fetchSportLive(match)
    }
  ];

  for (const source of sources) {
    if (state.sourceStatus[source.name] === 'unauthorized') {
      continue;
    }

    try {
      const payload = await source.fn();
      const stats = extractLiveStats(payload);

      if (stats.available) {
        liveCache.set(match.id, {
          timestamp: Date.now(),
          stats,
          source: source.name
        });

        return stats;
      }
    } catch (error) {
      console.error(
        `Canlı istatistik ${source.name}:`,
        error.message
      );
    }
  }

  return null;
}

// ============================================
// TAHMİN HESAPLAMA
// ============================================

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function calculateGoalProbability(stats, elapsed, remaining) {
  if (!stats || !stats.available || remaining <= 0) {
    return null;
  }

  const values = [
    stats.homeShots,
    stats.awayShots,
    stats.homeOnTarget,
    stats.awayOnTarget,
    stats.homeCorners,
    stats.awayCorners,
    stats.homeXg,
    stats.awayXg
  ];

  const hasUsefulData = values.some(
    value => typeof value === 'number'
  );

  if (!hasUsefulData || elapsed <= 0) return null;

  const shots =
    (stats.homeShots || 0) +
    (stats.awayShots || 0);

  const onTarget =
    (stats.homeOnTarget || 0) +
    (stats.awayOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) +
    (stats.awayCorners || 0);

  const xg =
    (stats.homeXg || 0) +
    (stats.awayXg || 0);

  // Canlı veriden yaklaşık gol yoğunluğu.
  // Bu katsayılar henüz geçmiş verilerle kalibre edilmemiştir.
  const intensity = clamp(
    0.012 +
    (shots / elapsed) * 0.055 +
    (onTarget / elapsed) * 0.22 +
    (corners / elapsed) * 0.025 +
    (xg / elapsed) * 0.30,
    0.002,
    0.12
  );

  const probability = 1 - Math.exp(
    -intensity * remaining
  );

  const olur = clamp(
    Math.round(probability * 100),
    0,
    100
  );

  return {
    olur,
    olmaz: 100 - olur
  };
}

function makePrediction(match, stats) {
  if (!match.live || !stats) {
    return {
      status: 'insufficient_data',
      firstHalf: null,
      remainingMatch: null
    };
  }

  const minute = Math.max(0, match.minute || 0);

  const firstHalfLimit = 45;
  const matchLimit = 90;

  const firstHalfRemaining = Math.max(
    0,
    firstHalfLimit - minute
  );

  const matchRemaining = Math.max(
    0,
    matchLimit - minute
  );

  const firstHalf =
    minute < 45
      ? calculateGoalProbability(
          stats,
          Math.max(1, minute),
          firstHalfRemaining
        )
      : null;

  const remainingMatch = calculateGoalProbability(
    stats,
    Math.max(1, minute),
    matchRemaining
  );

  return {
    status: firstHalf || remainingMatch
      ? 'calculated'
      : 'insufficient_data',

    firstHalf,
    remainingMatch,

    minute,
    calculatedAt: new Date().toISOString(),

    model: 'live-statistics-heuristic',
    calibrated: false
  };
}

async function processLiveMatches() {
  const liveMatches = state.matches.filter(
    match => match.live
  );

  for (const match of liveMatches) {
    try {
      const stats = await getLiveStats(match);

      match.stats = stats;

      match.analysis = makePrediction(
        match,
        stats
      );

      await saveLivePrediction(match);
    } catch (error) {
      console.error(
        'Canlı analiz hatası:',
        match.id,
        error.message
      );
    }
  }

  state.lastLivePollAt = new Date().toISOString();
}

const recentPredictions = [];

async function initDatabase() {
  if (!pool) {
    state.database = false;
    console.log('Veritabanı bağlantısı yok.');
    return;
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS goal_radar_prediction_snapshots_v1 (
        id BIGSERIAL PRIMARY KEY,
        match_id TEXT NOT NULL,
        home_team TEXT,
        away_team TEXT,
        match_minute INTEGER NOT NULL,
        home_score INTEGER,
        away_score INTEGER,
        first_half_olur INTEGER,
        first_half_olmaz INTEGER,
        remaining_olur INTEGER,
        remaining_olmaz INTEGER,
        stats JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(match_id, match_minute, home_score, away_score)
      )
    `);

    state.database = true;
    console.log('Goal Radar veritabanı hazır.');
  } catch (error) {
    state.database = false;
    console.error('Veritabanı hatası:', error.message);
  }
}

async function saveLivePrediction(match) {
  if (
    !match ||
    !match.live ||
    !match.analysis ||
    match.analysis.status !== 'calculated'
  ) {
    return;
  }

  const prediction = {
    matchId: match.id,
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    minute: match.minute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    firstHalf: match.analysis.firstHalf,
    remainingMatch: match.analysis.remainingMatch,
    stats: match.stats,
    createdAt: new Date().toISOString()
  };

  const key = [
    match.id,
    match.minute,
    match.homeScore,
    match.awayScore
  ].join('|');

  if (!savedPredictionKeys.has(key)) {
    savedPredictionKeys.add(key);
    recentPredictions.unshift(prediction);

    if (recentPredictions.length > 2000) {
      recentPredictions.length = 2000;
    }
  }

  if (!pool || !state.database) return;

  try {
    await pool.query(
      `INSERT INTO goal_radar_prediction_snapshots_v1
      (
        match_id, home_team, away_team,
        match_minute, home_score, away_score,
        first_half_olur, first_half_olmaz,
        remaining_olur, remaining_olmaz, stats
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (match_id, match_minute, home_score, away_score)
      DO NOTHING`,
      [
        String(match.id),
        match.homeTeam,
        match.awayTeam,
        match.minute,
        match.homeScore,
        match.awayScore,
        match.analysis.firstHalf?.olur ?? null,
        match.analysis.firstHalf?.olmaz ?? null,
        match.analysis.remainingMatch?.olur ?? null,
        match.analysis.remainingMatch?.olmaz ?? null,
        JSON.stringify(match.stats)
      ]
    );
  } catch (error) {
    console.error('Tahmin kayıt hatası:', error.message);
  }
}

function publicMatch(match) {
  return {
    id: match.id,
    source: match.source,
    sources: match.sources,
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    league: match.league,
    country: match.country,
    status: match.status,
    minute: match.minute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    kickoff: match.kickoff,
    live: match.live,
    stats: match.stats,
    analysis: match.analysis,
    updatedAt: match.updatedAt
  };
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'active',
    version: '3.0.0',
    endpoints: [
      '/health',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/sources',
      '/api/performance',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    lastRefreshAt: state.lastRefreshAt,
    lastLivePollAt: state.lastLivePollAt,
    refreshing: state.refreshing,
    refreshIntervalMs: REFRESH_INTERVAL_MS,
    livePollIntervalMs: LIVE_POLL_MS,
    refreshDurationMs: state.refreshDurationMs,
    matches: state.matches.length,
    live: state.matches.filter(m => m.live).length,
    database: state.database,
    sources: {
      pitchApi: Boolean(KEYS.pitch),
      goalApi: Boolean(KEYS.goal),
      sportApi: Boolean(KEYS.sport)
    },
    sourceStatus: state.sourceStatus,
    sourceErrors: state.sourceErrors,
    lastRefreshError: state.lastRefreshError
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: {
      pitchApi: {
        configured: Boolean(KEYS.pitch),
        status: state.sourceStatus.pitchApi,
        error: state.sourceErrors.pitchApi || null
      },
      goalApi: {
        configured: Boolean(KEYS.goal),
        status: state.sourceStatus.goalApi,
        error: state.sourceErrors.goalApi || null
      },
      sportApi: {
        configured: Boolean(KEYS.sport),
        status: state.sourceStatus.sportApi,
        error: state.sourceErrors.sportApi || null
      }
    }
  });
});

app.get('/api/matches', (req, res) => {
  const matches = state.matches.map(publicMatch);

  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(m => m.live).length,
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
    live: matches.filter(m => m.live).length,
    matches
  });
});

app.get('/api/analysis', (req, res) => {
  const matches = state.matches
    .filter(match => match.live)
    .map(publicMatch);

  res.json({
    success: true,
    total: matches.length,
    calculated: matches.filter(
      match => match.analysis?.status === 'calculated'
    ).length,
    insufficientData: matches.filter(
      match => match.analysis?.status !== 'calculated'
    ).length,
    matches
  });
});

app.get('/api/performance', async (req, res) => {
  let savedCount = recentPredictions.length;
  let databaseCount = 0;

  if (pool && state.database) {
    try {
      const result = await pool.query(
        `SELECT COUNT(*)::int AS total
         FROM goal_radar_prediction_snapshots_v1`
      );

      databaseCount = result.rows[0]?.total || 0;
      savedCount = databaseCount;
    } catch (error) {
      console.error('Performans sorgusu:', error.message);
    }
  }

  res.json({
    success: true,
    savedPredictions: savedCount,
    databasePredictions: databaseCount,
    evaluatedPredictions: 0,
    accuracy: null,
    brierScore: null,
    calibrationStatus: 'Sonuçlar henüz değerlendirilmedi.',
    recent: recentPredictions.slice(0, 50)
  });
});

app.post('/api/refresh', async (req, res) => {
  if (state.refreshing) {
    return res.json({
      success: true,
      message: 'Yenileme zaten devam ediyor.'
    });
  }

  await refreshMatches();
  await processLiveMatches();

  res.json({
    success: true,
    matches: state.matches.length,
    live: state.matches.filter(m => m.live).length,
    lastRefreshAt: state.lastRefreshAt
  });
});

app.get('/dashboard', (req, res) => {
  res.type('html').send(`
    <!DOCTYPE html>
    <html lang="tr">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #101820;
          color: white;
          padding: 20px;
        }
        h1 { color: #42d392; }
        .card {
          background: #1c2a35;
          padding: 15px;
          margin: 12px 0;
          border-radius: 10px;
        }
        .green { color: #42d392; }
        .red { color: #ff6262; }
        a { color: #8dc8ff; }
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <div class="card" id="health">Sunucu kontrol ediliyor...</div>
      <div class="card">
        <a href="/api/matches">Maçlar</a> |
        <a href="/api/analysis">Canlı analiz</a> |
        <a href="/api/sources">Veri kaynakları</a> |
        <a href="/api/performance">Performans</a>
      </div>
      <div id="matches"></div>
      <script>
        async function load() {
          try {
            const [h, m] = await Promise.all([
              fetch('/health').then(r => r.json()),
              fetch('/api/matches').then(r => r.json())
            ]);

            document.getElementById('health').innerHTML =
              'Durum: ' + h.status +
              '<br>Toplam maç: ' + h.matches +
              '<br>Canlı maç: ' + h.live +
              '<br>Veritabanı: ' + h.database +
              '<br>Son yenileme: ' + (h.lastRefreshAt || '-');

            document.getElementById('matches').innerHTML =
              (m.matches || []).map(x => {
                const p = x.analysis || {};
                const first = p.firstHalf;
                const remaining = p.remainingMatch;

                return '<div class="card">' +
                  '<b>' + x.homeTeam + ' - ' + x.awayTeam + '</b>' +
                  '<br>' + (x.league || '') +
                  '<br>Dakika: ' + x.minute +
                  ' | Skor: ' + x.homeScore + '-' + x.awayScore +
                  '<br>İlk yarı: ' +
                  (first
                    ? '<span class="green">OLUR %' + first.olur +
                      '</span> / <span class="red">OLMAZ %' +
                      first.olmaz + '</span>'
                    : 'Yeterli veri yok') +
                  '<br>Kalan maç: ' +
                  (remaining
                    ? '<span class="green">OLUR %' + remaining.olur +
                      '</span> / <span class="red">OLMAZ %' +
                      remaining.olmaz + '</span>'
                    : 'Yeterli veri yok') +
                  '</div>';
              }).join('');
          } catch (e) {
            document.getElementById('health').textContent =
              'Veriler yüklenemedi: ' + e.message;
          }
        }

        load();
        setInterval(load, 15000);
      </script>
    </body>
    </html>
  `);
});

async function startServer() {
  await initDatabase();
  await refreshMatches();
  await processLiveMatches();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
  });

  setInterval(async () => {
    await refreshMatches();
  }, REFRESH_INTERVAL_MS);

  setInterval(async () => {
    await processLiveMatches();
  }, LIVE_POLL_MS);
}

startServer().catch(error => {
  console.error('Sunucu başlatılamadı:', error);
  process.exit(1);
});
