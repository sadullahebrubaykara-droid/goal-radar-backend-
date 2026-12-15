'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const PORT = Number(process.env.PORT || 10000);
const REFRESH_INTERVAL_MS = Math.max(
  45000,
  Number(process.env.REFRESH_INTERVAL_MS || 120000)
);
const LIVE_POLL_MS = Math.max(
  15000,
  Number(process.env.LIVE_POLL_MS || 45000)
);

const PITCHAPI_API_KEY = process.env.PITCHAPI_API_KEY || '';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';

const PITCHAPI_BASE = (
  process.env.PITCHAPI_BASE_URL || 'https://v1.football.api-sports.io'
).replace(/\/+$/, '');

const GOALAPI_BASE = (
  process.env.GOALAPI_BASE_URL || ''
).replace(/\/+$/, '');

const SPORTAPI_BASE = (
  process.env.SPORTAPI_BASE_URL || ''
).replace(/\/+$/, '');

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('localhost')
        ? false
        : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

const state = {
  matches: [],
  lastRefresh: null,
  lastLivePoll: null,
  refreshing: false,
  errors: {},
  sourceStatus: {
    pitchapi: 'not_configured',
    goalapi: 'not_configured',
    sportapi: 'not_configured'
  }
};

const liveStatsCache = new Map();
const savedPredictionKeys = new Set();
let liveCursor = 0;

function nowIso() {
  return new Date().toISOString();
}

function toNumber(value, fallback = null) {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }
  return null;
}

function safeString(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);

  if (value && typeof value === 'object') {
    return String(
      firstValue(value.name, value.title, value.short_name, fallback)
    );
  }

  return fallback;
}

function getNested(object, paths) {
  for (const path of paths) {
    const result = path.split('.').reduce(
      (value, key) => value && value[key] !== undefined
        ? value[key]
        : undefined,
      object
    );

    if (result !== undefined && result !== null && result !== '') {
      return result;
    }
  }

  return null;
}

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];

  const candidates = [
    payload.data,
    payload.matches,
    payload.fixtures,
    payload.response,
    payload.results,
    payload.events
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;

    if (candidate && typeof candidate === 'object') {
      const nested = extractArray(candidate);
      if (nested.length) return nested;
    }
  }

  return [];
}

function parseKickoff(match) {
  const raw = firstValue(
    getNested(match, [
      'time_utc',
      'kickoff',
      'start_time',
      'starting_at',
      'fixture.date',
      'fixture.timestamp',
      'date'
    ])
  );

  if (!raw) return null;

  if (typeof raw === 'number') {
    const milliseconds = raw < 10000000000 ? raw * 1000 : raw;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeStatus(rawStatus, kickoff) {
  const raw = safeString(
    rawStatus && typeof rawStatus === 'object'
      ? firstValue(rawStatus.short, rawStatus.code, rawStatus.name)
      : rawStatus,
    ''
  ).toLowerCase();

  if (
    /cancel|postpon|abandon|suspend|void|canc|pst|abd/.test(raw)
  ) {
    return 'postponed';
  }

  if (
    /finished|full.?time|ft|ended|complete|after.?penalty|aet/.test(raw)
  ) {
    return 'finished';
  }

  if (
    /half.?time|halftime|break|ht/.test(raw)
  ) {
    return 'halftime';
  }

  const liveWords =
    /live|first.?half|second.?half|in.?play|playing|1h|2h|extra.?time/.test(raw);

  if (liveWords) {
    if (kickoff && new Date(kickoff).getTime() > Date.now() + 3 * 60 * 1000) {
      return 'scheduled';
    }
    return 'live';
  }

  return 'scheduled';
}

function getTeamName(match, side) {
  const paths = side === 'home'
    ? [
        'home_team.name',
        'homeTeam.name',
        'teams.home.name',
        'home.name',
        'home_team',
        'homeTeam'
      ]
    : [
        'away_team.name',
        'awayTeam.name',
        'teams.away.name',
        'away.name',
        'away_team',
        'awayTeam'
      ];

  return safeString(getNested(match, paths), 'Bilinmiyor');
}

function getTeamId(match, side) {
  const paths = side === 'home'
    ? [
        'home_team.id',
        'homeTeam.id',
        'teams.home.id',
        'home.id'
      ]
    : [
        'away_team.id',
        'awayTeam.id',
        'teams.away.id',
        'away.id'
      ];

  return firstValue(getNested(match, paths));
}

function getScore(match, side) {
  const paths = side === 'home'
    ? [
        'score_home',
        'home_score',
        'scores.home',
        'goals.home',
        'score.fulltime.home',
        'scores.fulltime.home',
        'home.score'
      ]
    : [
        'score_away',
        'away_score',
        'scores.away',
        'goals.away',
        'score.fulltime.away',
        'scores.fulltime.away',
        'away.score'
      ];

  const value = getNested(match, paths);
  return toNumber(
    value && typeof value === 'object'
      ? firstValue(value.total, value.current, value.score)
      : value
  );
}

function getLeagueName(match) {
  return safeString(
    getNested(match, [
      'league.name',
      'competition.name',
      'tournament.name',
      'league',
      'competition'
    ]),
    'Bilinmeyen Lig'
  );
}

function getCountry(match) {
  return safeString(
    getNested(match, [
      'league.country',
      'competition.country',
      'country.name',
      'country'
    ]),
    ''
  );
}

function getMinute(match) {
  const raw = firstValue(
    getNested(match, [
      'minute',
      'time.elapsed',
      'fixture.status.elapsed',
      'status.elapsed',
      'elapsed',
      'match_time'
    ])
  );

  if (raw && typeof raw === 'object') {
    return toNumber(firstValue(raw.elapsed, raw.minute));
  }

  return toNumber(raw, 0);
}

function normalizeMatch(raw, source) {
  const kickoff = parseKickoff(raw);
  const rawStatus = firstValue(
    raw.status,
    raw.fixture && raw.fixture.status,
    raw.match_status,
    raw.state
  );

  let status = normalizeStatus(rawStatus, kickoff);

  if (
    status === 'scheduled' &&
    kickoff &&
    new Date(kickoff).getTime() <= Date.now() &&
    Date.now() - new Date(kickoff).getTime() < 6 * 60 * 60 * 1000
  ) {
    const statusText = safeString(
      rawStatus && typeof rawStatus === 'object'
        ? firstValue(rawStatus.short, rawStatus.name)
        : rawStatus,
      ''
    ).toLowerCase();

    if (/live|1h|2h|playing|in.?play/.test(statusText)) {
      status = 'live';
    }
  }

  const id = firstValue(
    raw.id,
    raw.match_id,
    raw.fixture_id,
    raw.fixture && raw.fixture.id
  );

  if (id === null || id === undefined) return null;

  return {
    id: `${source}_${String(id)}`,
    source,
    sourceIds: { [source]: String(id) },
    homeTeam: getTeamName(raw, 'home'),
    awayTeam: getTeamName(raw, 'away'),
    homeTeamId: getTeamId(raw, 'home'),
    awayTeamId: getTeamId(raw, 'away'),
    league: getLeagueName(raw),
    country: getCountry(raw),
    status,
    minute: getMinute(raw),
    homeScore: getScore(raw, 'home'),
    awayScore: getScore(raw, 'away'),
    kickoff,
    stats: null,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    updatedAt: nowIso()
  };
}

function mergeMatches(allMatches) {
  const merged = new Map();

  for (const match of allMatches) {
    if (!match) continue;

    const identity = [
      match.homeTeam.toLowerCase().trim(),
      match.awayTeam.toLowerCase().trim(),
      match.kickoff ? match.kickoff.slice(0, 16) : ''
    ].join('|');

    const existing = merged.get(identity);

    if (!existing) {
      merged.set(identity, { ...match });
      continue;
    }

    existing.sourceIds = {
      ...existing.sourceIds,
      ...match.sourceIds
    };

    if (match.source === 'pitchapi') {
      Object.assign(existing, {
        id: match.id,
        source: match.source,
        minute: match.minute,
        status: match.status,
        homeScore: match.homeScore,
        awayScore: match.awayScore,
        stats: match.stats
      });
    } else {
      if (existing.homeScore === null) {
        existing.homeScore = match.homeScore;
      }
      if (existing.awayScore === null) {
        existing.awayScore = match.awayScore;
      }
      if (!existing.kickoff) existing.kickoff = match.kickoff;
      if (existing.league === 'Bilinmeyen Lig') {
        existing.league = match.league;
      }
    }
  }

  return Array.from(merged.values());
}

async function requestJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const text = await response.text();
    let data = {};

    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Geçersiz JSON yanıtı: HTTP ${response.status}`);
    }

    if (!response.ok) {
      const error = new Error(
        `HTTP ${response.status}: ${safeString(data.message, response.statusText)}`
      );
      error.status = response.status;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function pitchGet(path) {
  if (!PITCHAPI_API_KEY) {
    throw new Error('PITCHAPI_API_KEY tanımlı değil');
  }

  return requestJson(`${PITCHAPI_BASE}${path}`, {
    headers: {
      'X-API-KEY': PITCHAPI_API_KEY,
      'Accept': 'application/json'
    }
  });
}


async function loadPitchMatches() {
  const dates = new Set();
  const today = new Date();

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date(today);
    date.setUTCDate(date.getUTCDate() + offset);
    dates.add(date.toISOString().slice(0, 10));
  }

  const results = await Promise.all(
    Array.from(dates).map(async date => {
      const payload = await pitchGet(
        `/v1/date/${date}?status=all`
      );

      const matches =
        payload?.data?.matches ??
        payload?.matches ??
        payload?.data;

      if (!Array.isArray(matches)) {
        throw new Error(
          `PitchAPI beklenmeyen yanıt formatı: ${date}`
        );
      }

      return matches;
    })
  );

  return results
    .flat()
    .map(item => normalizeMatch(item, 'pitchapi'))
    .filter(Boolean);
}


async function loadGoalMatches() {
  if (!GOAL_API_KEY || !GOALAPI_BASE) {
    throw new Error('GoalAPI anahtarı veya URL tanımlı değil');
  }

  const payload = await requestJson(`${GOALAPI_BASE}/matches`, {
    headers: {
      'Authorization': `Bearer ${GOAL_API_KEY}`,
      'X-API-KEY': GOAL_API_KEY,
      'Accept': 'application/json'
    }
  });

  return extractArray(payload)
    .map(item => normalizeMatch(item, 'goalapi'))
    .filter(Boolean);
}

async function loadSportMatches() {
  if (!SPORTAPI_KEY || !SPORTAPI_BASE) {
    throw new Error('SportAPI anahtarı veya URL tanımlı değil');
  }

  const payload = await requestJson(`${SPORTAPI_BASE}/matches`, {
    headers: {
      'Authorization': `Bearer ${SPORTAPI_KEY}`,
      'X-API-KEY': SPORTAPI_KEY,
      'Accept': 'application/json'
    }
  });

  return extractArray(payload)
    .map(item => normalizeMatch(item, 'sportapi'))
    .filter(Boolean);
}

async function safeSourceLoad(name, loader) {
  try {
    const matches = await loader();
    state.sourceStatus[name] = 'ok';
    delete state.errors[name];
    return matches;
  } catch (error) {
    state.sourceStatus[name] =
      error.status === 429 ? 'cooldown' : 'error';
    state.errors[name] = error.message;
    return [];
  }
}
async function refreshMatches() {
  if (state.refreshing) return state.matches;

  state.refreshing = true;

  try {
    const [pitch, goal, sport] = await Promise.all([
      safeSourceLoad('pitchapi', loadPitchMatches),
      safeSourceLoad('goalapi', loadGoalMatches),
      safeSourceLoad('sportapi', loadSportMatches)
    ]);

    const incoming = mergeMatches([...pitch, ...goal, ...sport]);
    const now = Date.now();

    state.matches = incoming
      .filter(match => {
        if (match.status === 'postponed' || match.status === 'finished') {
          return false;
        }

        if (!match.kickoff) return match.status === 'live';

        const kickoffTime = new Date(match.kickoff).getTime();

        if (match.status === 'live' || match.status === 'halftime') {
          return true;
        }

        return kickoffTime >= now - 6 * 60 * 60 * 1000 &&
          kickoffTime <= now + 72 * 60 * 60 * 1000;
      })
      .sort((a, b) => {
        const priority = { live: 0, halftime: 1, scheduled: 2 };
        const difference =
          (priority[a.status] ?? 3) - (priority[b.status] ?? 3);

        if (difference !== 0) return difference;

        return new Date(a.kickoff || 0) - new Date(b.kickoff || 0);
      });

    state.lastRefresh = nowIso();
    return state.matches;
  } finally {
    state.refreshing = false;
  }
}

function numericValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value.replace('%', '').trim());
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (value && typeof value === 'object') {
    return toNumber(firstValue(value.total, value.value, value.count));
  }

  return null;
}

function findDeepValue(object, aliases, depth = 0) {
  if (!object || typeof object !== 'object' || depth > 7) {
    return null;
  }

  for (const [key, value] of Object.entries(object)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');

    if (aliases.includes(normalizedKey)) {
      const number = numericValue(value);
      if (number !== null) return number;
    }
  }

  for (const value of Object.values(object)) {
    if (value && typeof value === 'object') {
      const result = findDeepValue(value, aliases, depth + 1);
      if (result !== null) return result;
    }
  }

  return null;
}

function extractLiveStats(payload) {
  const root = payload && payload.data !== undefined
    ? payload.data
    : payload;

  const homePossession = findDeepValue(root, [
    'homepossession',
    'possessionhome',
    'homepossessionpercentage'
  ]);

  const awayPossession = findDeepValue(root, [
    'awaypossession',
    'possessionaway',
    'awaypossessionpercentage'
  ]);

  return {
    homeShots: findDeepValue(root, [
      'homeshots',
      'shotshome',
      'homeshotsontarget',
      'totalshotshome'
    ]),
    awayShots: findDeepValue(root, [
      'awayshots',
      'shotsaway',
      'awayshotsontarget',
      'totalshotsaway'
    ]),
    homeShotsOnTarget: findDeepValue(root, [
      'homeshotson target',
      'homeshotson',
      'shotson targethome',
      'shotson targethome'
    ]),
    awayShotsOnTarget: findDeepValue(root, [
      'awayshotson',
      'shotson targetaway'
    ]),
    homeCorners: findDeepValue(root, [
      'homecorners',
      'cornershome'
    ]),
    awayCorners: findDeepValue(root, [
      'awaycorners',
      'cornersaway'
    ]),
    homeDangerousAttacks: findDeepValue(root, [
      'homedangerousattacks',
      'dangerousattackshome'
    ]),
    awayDangerousAttacks: findDeepValue(root, [
      'awaydangerousattacks',
      'dangerousattacksaway'
    ]),
    homeAttacks: findDeepValue(root, [
      'homeattacks',
      'attackshome'
    ]),
    awayAttacks: findDeepValue(root, [
      'awayattacks',
      'attacksaway'
    ]),
    homePossession,
    awayPossession,
    raw: root
  };
}

function hasUsefulStats(stats) {
  if (!stats) return false;

  const fields = [
    'homeShots',
    'awayShots',
    'homeShotsOnTarget',
    'awayShotsOnTarget',
    'homeCorners',
    'awayCorners',
    'homeDangerousAttacks',
    'awayDangerousAttacks',
    'homeAttacks',
    'awayAttacks'
  ];

  return fields.some(field => stats[field] !== null);
}

async function fetchLiveStats(match) {
  const cached = liveStatsCache.get(match.id);

  if (
    cached &&
    Date.now() - cached.time < LIVE_POLL_MS - 1000
  ) {
    return cached.stats;
  }

  const sourceOrder = [
    ['pitchapi', match.sourceIds && match.sourceIds.pitchapi],
    ['goalapi', match.sourceIds && match.sourceIds.goalapi],
    ['sportapi', match.sourceIds && match.sourceIds.sportapi]
  ];

  for (const [source, sourceId] of sourceOrder) {
    if (!sourceId) continue;

    try {
      let payload;

      if (source === 'pitchapi') {
        payload = await pitchGet(
          `/v1/matches/${encodeURIComponent(sourceId)}/live`
        );

        let stats = extractLiveStats(payload);

        if (!hasUsefulStats(stats)) {
          payload = await pitchGet(
            `/v1/matches/${encodeURIComponent(sourceId)}/stats`
          );
          stats = extractLiveStats(payload);
        }

        if (hasUsefulStats(stats)) {
          liveStatsCache.set(match.id, {
            time: Date.now(),
            stats
          });
          return stats;
        }
      }

      if (source === 'goalapi' && GOALAPI_BASE && GOAL_API_KEY) {
        payload = await requestJson(
          `${GOALAPI_BASE}/matches/${encodeURIComponent(sourceId)}/stats`,
          {
            headers: {
              'Authorization': `Bearer ${GOAL_API_KEY}`,
              'X-API-KEY': GOAL_API_KEY
            }
          }
        );

        const stats = extractLiveStats(payload);

        if (hasUsefulStats(stats)) {
          liveStatsCache.set(match.id, {
            time: Date.now(),
            stats
          });
          return stats;
        }
      }

      if (source === 'sportapi' && SPORTAPI_BASE && SPORTAPI_KEY) {
        payload = await requestJson(
          `${SPORTAPI_BASE}/matches/${encodeURIComponent(sourceId)}/stats`,
          {
            headers: {
              'Authorization': `Bearer ${SPORTAPI_KEY}`,
              'X-API-KEY': SPORTAPI_KEY
            }
          }
        );

        const stats = extractLiveStats(payload);

        if (hasUsefulStats(stats)) {
          liveStatsCache.set(match.id, {
            time: Date.now(),
            stats
          });
          return stats;
        }
      }
    } catch (error) {
      state.errors[`${source}_live_${match.id}`] = error.message;
    }
  }

  return cached ? cached.stats : null;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function calculateGoalProbability(match, stats, horizon) {
  if (!stats || !hasUsefulStats(stats)) return null;

  const minute = clamp(toNumber(match.minute, 0), 0, 130);
  const homeScore = toNumber(match.homeScore, 0);
  const awayScore = toNumber(match.awayScore, 0);

  const totalShots =
    (stats.homeShots || 0) + (stats.awayShots || 0);

  const shotsOnTarget =
    (stats.homeShotsOnTarget || 0) +
    (stats.awayShotsOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) + (stats.awayCorners || 0);

  const dangerousAttacks =
    (stats.homeDangerousAttacks || 0) +
    (stats.awayDangerousAttacks || 0);

  const attacks =
    (stats.homeAttacks || 0) + (stats.awayAttacks || 0);

  const remainingMinutes = horizon === 'firstHalf'
    ? Math.max(0, 45 - minute)
    : Math.max(0, 90 - minute);

  if (horizon === 'firstHalf' && minute >= 45) return null;
  if (horizon === 'remainingMatch' && minute >= 90) return null;
  if (remainingMinutes <= 0) return null;

  const intensity =
    totalShots * 0.055 +
    shotsOnTarget * 0.19 +
    corners * 0.075 +
    dangerousAttacks * 0.008 +
    attacks * 0.0015;

  const scoreFactor = (homeScore + awayScore) >= 4 ? 0.78 : 1;
  const timeFactor = remainingMinutes / 45;

  const ratePerMinute = clamp(
    0.006 + intensity / Math.max(minute, 15) * 0.09,
    0.002,
    0.075
  );

  const probability = 1 -
    Math.exp(-ratePerMinute * remainingMinutes * scoreFactor * timeFactor);

  return clamp(Math.round(probability * 100), 1, 99);
}

function makePrediction(match, stats) {
  const firstHalf = calculateGoalProbability(
    match,
    stats,
    'firstHalf'
  );

  const remainingMatch = calculateGoalProbability(
    match,
    stats,
    'remainingMatch'
  );

  function pair(probability) {
    if (probability === null) {
      return {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      };
    }

    return {
      status: 'calculated',
      olur: probability,
      olmaz: 100 - probability
    };
  }

  return {
    firstHalf: pair(firstHalf),
    remainingMatch: pair(remainingMatch),
    calculatedAt: nowIso()
  };
                                    }
async function initDatabase() {
  if (!pool) {
    console.warn('DATABASE_URL yok: tahmin kayıtları kalıcı tutulamayacak.');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS goal_radar_prediction_snapshots_v1 (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      minute INTEGER NOT NULL,
      home_score INTEGER NOT NULL,
      away_score INTEGER NOT NULL,
      first_half_olur INTEGER,
      remaining_match_olur INTEGER,
      stats JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_goal_radar_snapshots_match
    ON goal_radar_prediction_snapshots_v1(match_id);

    CREATE TABLE IF NOT EXISTS goal_radar_match_results_v1 (
      match_id TEXT PRIMARY KEY,
      halftime_home_score INTEGER,
      halftime_away_score INTEGER,
      final_home_score INTEGER,
      final_away_score INTEGER,
      halftime_recorded_at TIMESTAMPTZ,
      finished_recorded_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS halftime_home_score INTEGER;

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS halftime_away_score INTEGER;

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS final_home_score INTEGER;

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS final_away_score INTEGER;

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS halftime_recorded_at TIMESTAMPTZ;

    ALTER TABLE goal_radar_match_results_v1
      ADD COLUMN IF NOT EXISTS finished_recorded_at TIMESTAMPTZ;
  `);
}

async function saveLivePrediction(match, prediction, stats) {
  if (!pool) return;

  const minute = toNumber(match.minute, 0);
  const homeScore = toNumber(match.homeScore, 0);
  const awayScore = toNumber(match.awayScore, 0);

  const key = [
    match.id,
    minute,
    homeScore,
    awayScore
  ].join(':');

  if (savedPredictionKeys.has(key)) return;

  try {
    await pool.query(
      `
      INSERT INTO goal_radar_prediction_snapshots_v1
      (
        match_id,
        minute,
        home_score,
        away_score,
        first_half_olur,
        remaining_match_olur,
        stats
      )
      SELECT $1, $2, $3, $4, $5, $6, $7::jsonb
      WHERE NOT EXISTS (
        SELECT 1
        FROM goal_radar_prediction_snapshots_v1
        WHERE match_id = $1
          AND minute = $2
          AND home_score = $3
          AND away_score = $4
      )
      `,
      [
        match.id,
        minute,
        homeScore,
        awayScore,
        prediction.firstHalf.status === 'calculated'
          ? prediction.firstHalf.olur
          : null,
        prediction.remainingMatch.status === 'calculated'
          ? prediction.remainingMatch.olur
          : null,
        JSON.stringify(stats || {})
      ]
    );

    savedPredictionKeys.add(key);
  } catch (error) {
    console.error('Tahmin kaydı hatası:', error.message);
  }
}

async function saveHalftimeResult(match) {
  if (!pool) return;

  const home = toNumber(match.homeScore);
  const away = toNumber(match.awayScore);

  if (home === null || away === null) return;

  await pool.query(
    `
    INSERT INTO goal_radar_match_results_v1
    (
      match_id,
      halftime_home_score,
      halftime_away_score,
      halftime_recorded_at
    )
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (match_id)
    DO UPDATE SET
      halftime_home_score = EXCLUDED.halftime_home_score,
      halftime_away_score = EXCLUDED.halftime_away_score,
      halftime_recorded_at = NOW(),
      updated_at = NOW()
    `,
    [match.id, home, away]
  );
}

async function saveFinishedResult(match) {
  if (!pool) return;

  const home = toNumber(match.homeScore);
  const away = toNumber(match.awayScore);

  if (home === null || away === null) return;

  await pool.query(
    `
    INSERT INTO goal_radar_match_results_v1
    (
      match_id,
      final_home_score,
      final_away_score,
      finished_recorded_at
    )
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (match_id)
    DO UPDATE SET
      final_home_score = EXCLUDED.final_home_score,
      final_away_score = EXCLUDED.final_away_score,
      finished_recorded_at = NOW(),
      updated_at = NOW()
    `,
    [match.id, home, away]
  );
}

async function captureMatchResults() {
  if (!pool) return;

  const sources = [
    ['pitchapi', loadPitchMatches],
    ['goalapi', loadGoalMatches],
    ['sportapi', loadSportMatches]
  ];

  for (const [source, loader] of sources) {
    try {
      const matches = await loader();

      for (const match of matches) {
        if (match.status === 'halftime') {
          await saveHalftimeResult(match);
        }

        if (match.status === 'finished') {
          await saveFinishedResult(match);
        }
      }
    } catch (error) {
      state.errors[`${source}_results`] = error.message;
    }
  }
}

async function processLiveMatches() {
  const liveMatches = state.matches.filter(
    match => match.status === 'live' || match.status === 'halftime'
  );

  if (!liveMatches.length) {
    state.lastLivePoll = nowIso();
    return;
  }

  // Her döngüde maç listesinin farklı bölümünü işle.
  const batchSize = Math.min(10, liveMatches.length);
  const selected = [];

  for (let index = 0; index < batchSize; index++) {
    const position = (liveCursor + index) % liveMatches.length;
    selected.push(liveMatches[position]);
  }

  liveCursor = (liveCursor + batchSize) % liveMatches.length;

  for (const match of selected) {
    if (match.status === 'halftime') {
      await saveHalftimeResult(match);
      continue;
    }

    const stats = await fetchLiveStats(match);
    match.stats = stats;

    if (!stats || !hasUsefulStats(stats)) {
      match.firstHalfPrediction = {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      };

      match.remainingMatchPrediction = {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      };

      continue;
    }

    const prediction = makePrediction(match, stats);

    match.firstHalfPrediction = prediction.firstHalf;
    match.remainingMatchPrediction = prediction.remainingMatch;

    await saveLivePrediction(match, prediction, stats);
  }

  state.lastLivePoll = nowIso();
}

async function getCalibration(horizon) {
  if (!pool) {
    return {
      available: false,
      message: 'Veritabanı bağlantısı bulunamadı.'
    };
  }

  const firstHalf = horizon === 'firstHalf';

  const probabilityColumn = firstHalf
    ? 's.first_half_olur'
    : 's.remaining_match_olur';

  const outcomeExpression = firstHalf
    ? `CASE
         WHEN r.halftime_home_score IS NULL
           OR r.halftime_away_score IS NULL THEN NULL
         WHEN
           (r.halftime_home_score + r.halftime_away_score) >
           (s.home_score + s.away_score) THEN 1
         ELSE 0
       END`
    : `CASE
         WHEN r.final_home_score IS NULL
           OR r.final_away_score IS NULL THEN NULL
         WHEN
           (r.final_home_score + r.final_away_score) >
           (s.home_score + s.away_score) THEN 1
         ELSE 0
       END`;

  const query = `
    WITH evaluated AS (
      SELECT
        ${probabilityColumn}::numeric / 100 AS probability,
        ${outcomeExpression} AS outcome
      FROM goal_radar_prediction_snapshots_v1 s
      INNER JOIN goal_radar_match_results_v1 r
        ON r.match_id = s.match_id
      WHERE ${probabilityColumn} IS NOT NULL
        AND ${probabilityColumn} BETWEEN 1 AND 99
    )
    SELECT
      COUNT(*) FILTER (WHERE outcome IS NOT NULL)::integer
        AS evaluated_count,
      COUNT(*) FILTER (
        WHERE outcome = 1 AND probability >= 0.5
           OR outcome = 0 AND probability < 0.5
      )::integer AS correct_count,
      AVG(
        POWER(probability - outcome, 2)
      ) FILTER (WHERE outcome IS NOT NULL) AS brier_score,
      AVG(probability) FILTER (WHERE outcome IS NOT NULL)
        AS average_probability,
      AVG(outcome) FILTER (WHERE outcome IS NOT NULL)
        AS actual_goal_rate
    FROM evaluated
    WHERE outcome IS NOT NULL
  `;

  const result = await pool.query(query);
  const row = result.rows[0];

  const count = Number(row.evaluated_count || 0);
  const correct = Number(row.correct_count || 0);

  return {
    available: count > 0,
    evaluatedPredictions: count,
    correctPredictions: correct,
    accuracyPercent: count
      ? Number((correct / count * 100).toFixed(2))
      : null,
    brierScore: row.brier_score === null
      ? null
      : Number(Number(row.brier_score).toFixed(4)),
    averageProbability: row.average_probability === null
      ? null
      : Number((Number(row.average_probability) * 100).toFixed(2)),
    actualGoalRate: row.actual_goal_rate === null
      ? null
      : Number((Number(row.actual_goal_rate) * 100).toFixed(2)),
    message: count
      ? 'Gerçekleşmiş maç sonuçlarıyla değerlendirilmiştir.'
      : 'Henüz değerlendirilebilir tahmin ve sonuç kaydı yok.'
  };
}

async function getCalibrationSummary() {
  const [firstHalf, remainingMatch] = await Promise.all([
    getCalibration('firstHalf'),
    getCalibration('remainingMatch')
  ]);

  return {
    firstHalf,
    remainingMatch,
    generatedAt: nowIso()
  };
}

// ---------------- API ROUTES ----------------

app.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar',
    version: '4.0.0',
    status: 'active'
  });
});

app.get('/health', async (req, res) => {
  let database = false;

  if (pool) {
    try {
      await pool.query('SELECT 1');
      database = true;
    } catch {
      database = false;
    }
  }

  res.json({
    success: true,
    status: 'active',
    version: '4.0.0',
    database,
    sources: state.sourceStatus,
    totalMatches: state.matches.length,
    liveMatches: state.matches.filter(
      match => match.status === 'live'
    ).length,
    lastRefresh: state.lastRefresh,
    lastLivePoll: state.lastLivePoll,
    serverTime: nowIso()
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    message: 'Goal Radar backend aktif.',
    sources: state.sourceStatus
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: state.sourceStatus,
    errors: state.errors,
    configured: {
      pitchapi: Boolean(PITCHAPI_API_KEY),
      goalapi: Boolean(GOAL_API_KEY && GOALAPI_BASE),
      sportapi: Boolean(SPORTAPI_KEY && SPORTAPI_BASE)
    }
  });
});

app.get('/api/matches', async (req, res) => {
  try {
    if (!state.lastRefresh) await refreshMatches();

    res.json({
      success: true,
      total: state.matches.length,
      live: state.matches.filter(
        match => match.status === 'live'
      ).length,
      matches: state.matches
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/matches/today', async (req, res) => {
  try {
    if (!state.lastRefresh) await refreshMatches();

    const today = new Date().toISOString().slice(0, 10);

    const matches = state.matches.filter(match =>
      match.kickoff && match.kickoff.slice(0, 10) === today
    );

    res.json({
      success: true,
      total: matches.length,
      matches
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/analysis', async (req, res) => {
  try {
    if (!state.lastRefresh) await refreshMatches();

    const matches = state.matches.map(match => ({
      id: match.id,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      league: match.league,
      country: match.country,
      status: match.status,
      minute: match.minute,
      homeScore: match.homeScore,
      awayScore: match.awayScore,
      firstHalf: match.firstHalfPrediction || {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      },
      remainingMatch: match.remainingMatchPrediction || {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      }
    }));

    res.json({
      success: true,
      total: matches.length,
      matches
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/calibration', async (req, res) => {
  try {
    const summary = await getCalibrationSummary();

    res.json({
      success: true,
      ...summary
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/calibration/first-half', async (req, res) => {
  try {
    res.json({
      success: true,
      ...(await getCalibration('firstHalf'))
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/calibration/remaining-match', async (req, res) => {
  try {
    res.json({
      success: true,
      ...(await getCalibration('remainingMatch'))
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/matches/:id', (req, res) => {
  const match = state.matches.find(
    item => item.id === req.params.id
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match
  });
});

app.post('/api/refresh', async (req, res) => {
  try {
    await refreshMatches();
    await processLiveMatches();

    res.json({
      success: true,
      total: state.matches.length,
      refreshedAt: state.lastRefresh
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------- DASHBOARD ----------------

app.get('/dashboard', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial,sans-serif;background:#101827;color:#fff;margin:0;padding:18px}
h1{margin:0 0 8px}
small{color:#9caec5}
.card{background:#1b293c;border-radius:12px;padding:14px;margin:12px 0}
.green{color:#36d982}.red{color:#ff6262}
.bar{height:9px;background:#39485d;border-radius:8px;overflow:hidden;margin:6px 0}
.fill{height:100%;background:#32ca78}
.row{display:flex;justify-content:space-between;gap:10px}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<small id="updated">Veriler yükleniyor...</small>
<div class="card" id="summary">Maçlar yükleniyor...</div>
<div id="matches"></div>
<script>
async function load(){
 try{
  const response=await fetch('/api/matches');
  const data=await response.json();
  document.getElementById('updated').textContent=
   'Son güncelleme: '+new Date().toLocaleTimeString('tr-TR');
  document.getElementById('summary').textContent=
   'Toplam maç: '+data.total+' | Canlı: '+data.live;
  document.getElementById('matches').innerHTML=data.matches.map(m=>{
   const p=m.remainingMatchPrediction||{};
   const first=m.firstHalfPrediction||{};
   const score=(m.homeScore??'-')+' - '+(m.awayScore??'-');
   const percent=value=>value==null?'Veri bekleniyor':value+'%';
   return '<div class="card"><b>'+m.homeTeam+' - '+m.awayTeam+
    '</b><div>'+m.league+' | '+m.status+' | '+m.minute+
    "' | "+score+'</div><p>İlk yarı gol: <span class="green">OLUR '+
    percent(first.olur)+'</span> / <span class="red">OLMAZ '+
    percent(first.olmaz)+'</span></p><p>Maçın kalanı: <span class="green">OLUR '+
    percent(p.olur)+'</span> / <span class="red">OLMAZ '+
    percent(p.olmaz)+'</span></p></div>';
  }).join('');
 }catch(e){
  document.getElementById('summary').textContent='Veri alınamadı: '+e.message;
 }
}
load();
setInterval(load,45000);
</script>
</body>
</html>`);
});

// ---------------- STARTUP ----------------

let refreshTimer = null;
let liveTimer = null;
let resultTimer = null;

async function startServer() {
  try {
    await initDatabase();

    await refreshMatches();
    await processLiveMatches();
    await captureMatchResults();

    app.listen(PORT, () => {
      console.log(`Goal Radar v4.0.0 ${PORT} portunda çalışıyor.`);
      console.log(`Maç sayısı: ${state.matches.length}`);
    });

    refreshTimer = setInterval(async () => {
      try {
        await refreshMatches();
      } catch (error) {
        console.error('Maç yenileme hatası:', error.message);
      }
    }, REFRESH_INTERVAL_MS);

    liveTimer = setInterval(async () => {
      try {
        await processLiveMatches();
      } catch (error) {
        console.error('Canlı analiz hatası:', error.message);
      }
    }, LIVE_POLL_MS);

    resultTimer = setInterval(async () => {
      try {
        await captureMatchResults();
      } catch (error) {
        console.error('Sonuç kayıt hatası:', error.message);
      }
    }, 60000);

  } catch (error) {
    console.error('Sunucu başlatma hatası:', error);
    process.exit(1);
  }
}

async function shutdown() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (liveTimer) clearInterval(liveTimer);
  if (resultTimer) clearInterval(resultTimer);

  if (pool) {
    await pool.end().catch(() => {});
  }

  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

startServer();
