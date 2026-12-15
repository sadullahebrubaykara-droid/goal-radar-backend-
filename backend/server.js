
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);
const TZ = process.env.APP_TIMEZONE || 'Europe/Istanbul';

const PITCH_KEY = process.env.PITCHAPI_API_KEY || '';
const GOAL_KEY = process.env.GOAL_API_KEY || '';
const SPORT_KEY = process.env.SPORTAPI_KEY || '';

const PITCH_BASE = 'https://api.pitchapi.dev/v1';

const REFRESH_MS = Math.max(
  120000,
  Number(process.env.REFRESH_MS || 120000)
);

const LIVE_POLL_MS = Math.max(
  10000,
  Number(process.env.LIVE_POLL_MS || 15000)
);

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

const state = {
  matches: [],
  liveSnapshots: new Map(),
  sourceStatus: {
    pitchApi: 'not_checked',
    goalApi: GOAL_KEY ? 'configured' : 'not_configured',
    sportApi: SPORT_KEY ? 'configured' : 'not_configured'
  },
  lastRefreshAt: null,
  lastRefreshError: null,
  refreshing: false,
  lastRefreshDuration: 0,
  lastLivePollAt: null
};

const cache = new Map();

function nowIso() {
  return new Date().toISOString();
}

function utcDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestJson(url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...headers
      },
      signal: controller.signal
    });

    const retryAfter = response.headers.get('retry-after');

    if (response.status === 429) {
      const error = new Error('API_RATE_LIMITED');
      error.status = 429;
      error.retryAfter = retryAfter;
      throw error;
    }

    const body = await response.json().catch(() => null);

    if (!response.ok) {
      const error = new Error(
        body?.error?.message || `HTTP_${response.status}`
      );
      error.status = response.status;
      error.body = body;
      throw error;
    }

    return body;
  } finally {
    clearTimeout(timeout);
  }
}

async function pitchGet(path) {
  if (!PITCH_KEY) {
    throw new Error('PITCHAPI_API_KEY_MISSING');
  }

  const result = await requestJson(
    `${PITCH_BASE}${path}`,
    { 'X-API-KEY': PITCH_KEY }
  );

  if (result?.error) {
    throw new Error(
      result.error.message || result.error.code || 'PITCHAPI_ERROR'
    );
  }

  return result?.data ?? result;
}

function extractArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.matches)) return data.matches;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.fixtures)) return data.fixtures;
  return [];
}

function teamName(team) {
  if (typeof team === 'string') return team;

  return (
    team?.name ||
    team?.display_name ||
    team?.short_name ||
    'Bilinmeyen takım'
  );
}

function normalizePitchMatch(raw) {
  const home = raw.home_team || raw.home || {};
  const away = raw.away_team || raw.away || {};

  const status = String(raw.status || 'unknown').toLowerCase();

  return {
    id: String(raw.id || ''),
    source: 'pitch-api',
    sourceId: String(raw.id || ''),
    homeTeam: teamName(home),
    awayTeam: teamName(away),
    league: raw.league?.name || raw.competition?.name || '',
    country: raw.league?.country || raw.country || '',
    status,
    minute: Number(
      raw.minute ?? raw.clock?.minute ?? raw.elapsed ?? 0
    ),
    extraMinute: Number(
      raw.extra_minute ?? raw.clock?.added ?? 0
    ),
    homeScore: raw.score_home ?? raw.home_score ?? null,
    awayScore: raw.score_away ?? raw.away_score ?? null,
    kickoff: raw.time_utc || raw.kickoff || raw.date || null,
    raw
  };
}

function isLive(match) {
  const status = String(match.status || '').toLowerCase();

  return [
    'started',
    'live',
    'in_play',
    'inplay',
    'first_half',
    'second_half',
    'half_time',
    'extra_time',
    'penalties',
    '1st_half',
    '2nd_half',
    'in_progress'
  ].includes(status);
}

function isFinished(match) {
  const status = String(match.status || '').toLowerCase();

  return [
    'finished',
    'ft',
    'full_time',
    'after_extra_time',
    'after_penalties'
  ].includes(status);
}

function unwrapMatches(data) {
  return extractArray(data)
    .map(normalizePitchMatch)
    .filter(match => match.id);
}

async function fetchPitchDate(date) {
  return pitchGet(
    `/date/${encodeURIComponent(date)}?status=all`
  );
}

async function loadPitchFixtures() {
  const dates = [
    utcDate(new Date(Date.now() - 86400000)),
    utcDate(),
    utcDate(new Date(Date.now() + 86400000))
  ];

  const all = new Map();

  for (const date of dates) {
    try {
      const response = await fetchPitchDate(date);

      for (const match of unwrapMatches(response)) {
        all.set(match.id, match);
      }
    } catch (error) {
      if (error.status === 429) {
        state.sourceStatus.pitchApi = 'rate_limited';
      } else {
        state.sourceStatus.pitchApi = 'error';
      }

      console.error(
        `PitchAPI ${date}:`,
        error.message
      );
    }
  }

  if (all.size > 0) {
    state.matches = Array.from(all.values());
    state.sourceStatus.pitchApi = 'ok';
  }

  return state.matches;
}

async function fetchPitchLive(matchId) {
  return pitchGet(
    `/matches/${encodeURIComponent(matchId)}/live`
  );
}

async function fetchPitchStats(matchId) {
  return pitchGet(
    `/matches/${encodeURIComponent(matchId)}/stats`
  );
}

async function fetchPitchEvents(matchId) {
  return pitchGet(
    `/matches/${encodeURIComponent(matchId)}/events`
  );
}


function findStatDeep(value, aliases, depth = 0) {
  if (depth > 7 || value == null) return null;

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStatDeep(item, aliases, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }

  if (typeof value !== 'object') return null;

  for (const [key, val] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');

    if (aliases.includes(normalized)) {
      const number = Number(
        typeof val === 'object'
          ? val.value ?? val.total ?? val.count
          : val
      );

      if (Number.isFinite(number)) return number;
    }
  }

  for (const val of Object.values(value)) {
    const found = findStatDeep(val, aliases, depth + 1);
    if (found !== null) return found;
  }

  return null;
}

function extractLiveStats(data) {
  const aliases = {
    homeShots: ['homeshots', 'hometeamshots', 'shots_home'],
    awayShots: ['awayshots', 'awayteamshots', 'shots_away'],
    homeOnTarget: [
      'homeshotsontarget',
      'homeontarget',
      'shotsontargethome'
    ],
    awayOnTarget: [
      'awayshotsontarget',
      'awayontarget',
      'shotsontargetaway'
    ],
    homeCorners: ['homecorners', 'cornershome'],
    awayCorners: ['awaycorners', 'cornersaway'],
    homeXg: ['homexg', 'expectedgoalshome'],
    awayXg: ['awayxg', 'expectedgoalsaway']
  };

  const result = {};

  for (const [name, keys] of Object.entries(aliases)) {
    result[name] = findStatDeep(data, keys);
  }

  const available = Object.values(result).some(
    value => value !== null
  );

  return { available, ...result };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function probabilityFromStats(stats, minute, remainingMinutes) {
  if (!stats.available || remainingMinutes <= 0) return null;

  const elapsed = Math.max(1, minute);

  const shots =
    (stats.homeShots || 0) + (stats.awayShots || 0);

  const onTarget =
    (stats.homeOnTarget || 0) +
    (stats.awayOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) +
    (stats.awayCorners || 0);

  const xg =
    (stats.homeXg || 0) + (stats.awayXg || 0);

  const hasUsefulData =
    shots > 0 || onTarget > 0 || corners > 0 || xg > 0;

  if (!hasUsefulData) return null;

  const intensity = clamp(
    0.012 +
    (shots / elapsed) * 0.055 +
    (onTarget / elapsed) * 0.22 +
    (corners / elapsed) * 0.025 +
    (xg / elapsed) * 0.30,
    0.002,
    0.12
  );

  return clamp(
    1 - Math.exp(-intensity * remainingMinutes),
    0,
    0.99
  );
}

function makePrediction(probability) {
  if (probability === null) {
    return {
      available: false,
      status: 'insufficient_data',
      olur: null,
      olmaz: null
    };
  }

  const olur = Math.round(probability * 100);

  return {
    available: true,
    status: 'calculated',
    olur,
    olmaz: 100 - olur
  };
}

function getMinute(match, snapshot) {
  const raw =
    snapshot?.minute ??
    snapshot?.elapsed ??
    match.minute ??
    0;

  return Math.max(0, Number(raw) || 0);
}

function buildLiveAnalysis(match, liveData, statsData) {
  const stats = extractLiveStats(statsData);

  const minute = getMinute(match, liveData);

  const status = String(
    liveData?.status || match.status || ''
  ).toLowerCase();

  const halftime =
    status === 'half_time' ||
    status === 'halftime' ||
    status === 'ht';

  const finished = isFinished({
    status: liveData?.status || match.status
  });

  const firstHalfMinutes = halftime || finished
    ? 0
    : clamp(45 - minute, 0, 45);

  const remainingMinutes = finished
    ? 0
    : clamp(90 - minute, 0, 90);

  const firstHalfProbability = firstHalfMinutes > 0
    ? probabilityFromStats(
        stats,
        minute,
        firstHalfMinutes
      )
    : null;

  const remainingProbability = remainingMinutes > 0
    ? probabilityFromStats(
        stats,
        minute,
        remainingMinutes
      )
    : null;

  return {
    minute,
    score: {
      home: liveData?.score_home ??
        liveData?.home_score ??
        match.homeScore,
      away: liveData?.score_away ??
        liveData?.away_score ??
        match.awayScore
    },
    statistics: stats,
    firstHalf: halftime || finished
      ? {
          available: false,
          status: 'closed',
          olur: null,
          olmaz: null
        }
      : makePrediction(firstHalfProbability),
    remainingMatch: makePrediction(remainingProbability),
    updatedAt: nowIso()
  };
}

async function getCachedLiveData(matchId) {
  const key = String(matchId);
  const previous = cache.get(key);

  if (
    previous &&
    Date.now() - previous.time < LIVE_POLL_MS
  ) {
    return previous.data;
  }

  const [live, stats] = await Promise.all([
    fetchPitchLive(key),
    fetchPitchStats(key)
  ]);

  const result = { live, stats };

  cache.set(key, {
    time: Date.now(),
    data: result
  });

  return result;
}

async function saveLivePrediction(match, analysis) {
  if (!pool || !analysis) return;

  await pool.query(
    `INSERT INTO prediction_snapshots
      (match_id, minute, home_score, away_score,
       first_half_probability, remaining_probability,
       statistics, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
    [
      match.id,
      analysis.minute,
      analysis.score.home,
      analysis.score.away,
      analysis.firstHalf.available
        ? analysis.firstHalf.olur / 100
        : null,
      analysis.remainingMatch.available
        ? analysis.remainingMatch.olur / 100
        : null,
      JSON.stringify(analysis.statistics)
    ]
  );
}

async function processLiveMatches() {
  const liveMatches = state.matches.filter(isLive);

  for (const match of liveMatches) {
    try {
      const data = await getCachedLiveData(match.sourceId);

      const analysis = buildLiveAnalysis(
        match,
        data.live,
        data.stats
      );

      state.liveSnapshots.set(match.id, analysis);

      await saveLivePrediction(match, analysis);

    } catch (error) {
      console.error(
        'Canlı analiz hatası:',
        match.homeTeam,
        error.message
      );
    }

    await delay(1000);
  }

  state.lastLivePollAt = nowIso();
}


async function initDatabase() {
  if (!pool) {
    console.warn('PostgreSQL bağlantısı yok.');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS prediction_snapshots (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      minute INTEGER,
      home_score INTEGER,
      away_score INTEGER,
      first_half_probability NUMERIC,
      remaining_probability NUMERIC,
      statistics JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS
    prediction_snapshots_match_idx
    ON prediction_snapshots(match_id, created_at)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS prediction_outcomes (
      id BIGSERIAL PRIMARY KEY,
      snapshot_id BIGINT REFERENCES prediction_snapshots(id),
      match_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      probability NUMERIC,
      predicted BOOLEAN,
      actual BOOLEAN,
      evaluated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

function publicMatch(match) {
  const analysis = state.liveSnapshots.get(match.id);

  return {
    id: match.id,
    source: match.source,
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    league: match.league,
    country: match.country,
    status: match.status,
    minute: analysis?.minute ?? match.minute,
    homeScore: analysis?.score.home ?? match.homeScore,
    awayScore: analysis?.score.away ?? match.awayScore,
    kickoff: match.kickoff,
    live: isLive(match),
    analysis: analysis || null
  };
}

function getVisibleMatches() {
  return state.matches
    .filter(match => !isFinished(match))
    .map(publicMatch);
}

app.get('/', (_req, res) => {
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

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    status: 'active',
    lastRefreshAt: state.lastRefreshAt,
    refreshing: state.refreshing,
    refreshIntervalMs: REFRESH_MS,
    livePollIntervalMs: LIVE_POLL_MS,
    lastLivePollAt: state.lastLivePollAt,
    refreshDurationMs: state.lastRefreshDuration,
    matches: state.matches.length,
    live: state.matches.filter(isLive).length,
    database: Boolean(pool),
    sources: {
      pitchApi: Boolean(PITCH_KEY),
      goalApi: Boolean(GOAL_KEY),
      sportApi: Boolean(SPORT_KEY)
    },
    sourceStatus: state.sourceStatus,
    lastRefreshError: state.lastRefreshError
  });
});

app.get('/api/sources', (_req, res) => {
  res.json({
    success: true,
    sources: state.sourceStatus
  });
});

app.get('/api/matches', (_req, res) => {
  const matches = getVisibleMatches();

  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(match => match.live).length,
    matches
  });
});

app.get('/api/matches/today', (_req, res) => {
  const matches = getVisibleMatches();

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get('/api/analysis', (_req, res) => {
  const matches = getVisibleMatches()
    .filter(match => match.live);

  res.json({
    success: true,
    total: matches.length,
    matches: matches.map(match => ({
      id: match.id,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      minute: match.minute,
      score: {
        home: match.homeScore,
        away: match.awayScore
      },
      analysis: match.analysis
    }))
  });
});

app.get('/api/performance', async (_req, res) => {
  if (!pool) {
    return res.json({
      success: true,
      database: false,
      firstHalf: { evaluated: 0, correct: 0, accuracyPercent: null },
      remainingMatch: { evaluated: 0, correct: 0, accuracyPercent: null }
    });
  }

  try {
    const result = await pool.query(`
      SELECT kind,
             COUNT(*)::int AS evaluated,
             COUNT(*) FILTER (
               WHERE predicted = actual
             )::int AS correct
      FROM prediction_outcomes
      WHERE actual IS NOT NULL
      GROUP BY kind
    `);

    const summary = {};

    for (const row of result.rows) {
      summary[row.kind] = {
        evaluated: row.evaluated,
        correct: row.correct,
        accuracyPercent: row.evaluated
          ? Math.round(row.correct / row.evaluated * 100)
          : null
      };
    }

    res.json({
      success: true,
      firstHalf: summary.firstHalf || {
        evaluated: 0,
        correct: 0,
        accuracyPercent: null
      },
      remainingMatch: summary.remainingMatch || {
        evaluated: 0,
        correct: 0,
        accuracyPercent: null
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/dashboard', (_req, res) => {
  res.type('html').send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #101827;
          color: white;
          padding: 20px;
        }
        pre {
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          background: #1d293b;
          padding: 15px;
          border-radius: 10px;
        }
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <p>Canlı maç ve tahmin kontrol paneli</p>
      <pre id="data">Yükleniyor...</pre>
      <script>
        async function refresh() {
          try {
            const response = await fetch('/api/matches');
            const data = await response.json();
            document.getElementById('data').textContent =
              JSON.stringify(data, null, 2);
          } catch (error) {
            document.getElementById('data').textContent =
              error.message;
          }
        }
        refresh();
        setInterval(refresh, 15000);
      </script>
    </body>
    </html>
  `);
});

app.use((err, _req, res, _next) => {
  console.error('Sunucu hatası:', err.message);

  res.status(500).json({
    success: false,
    error: 'Sunucu hatası'
  });
});

async function refreshMatches() {
  if (state.refreshing) return;

  state.refreshing = true;
  const started = Date.now();

  try {
    await loadPitchFixtures();

    state.lastRefreshAt = nowIso();
    state.lastRefreshError = null;

    console.log(
      `Goal Radar: ${state.matches.length} maç, ` +
      `${state.matches.filter(isLive).length} canlı`
    );
  } catch (error) {
    state.lastRefreshError = error.message;
    console.error('Maç yenileme hatası:', error.message);
  } finally {
    state.lastRefreshDuration = Date.now() - started;
    state.refreshing = false;
  }
}

async function start() {
  try {
    await initDatabase();

    app.listen(PORT, () => {
      console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
    });

    await refreshMatches();

    setInterval(refreshMatches, REFRESH_MS);
    setInterval(processLiveMatches, LIVE_POLL_MS);

    console.log('Goal Radar PitchAPI sistemi başlatıldı.');
  } catch (error) {
    console.error('Başlatma hatası:', error);
    process.exit(1);
  }
}

start();

      
