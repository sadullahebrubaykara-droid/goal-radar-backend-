'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const PORT = Number(process.env.PORT || 10000);
const HOST = '0.0.0.0';

const REFRESH_INTERVAL_MS = Math.max(
  120000,
  Number(process.env.REFRESH_INTERVAL_MS || 120000)
);

const LIVE_POLL_MS = Math.max(
  30000,
  Number(process.env.LIVE_POLL_MS || 45000)
);

const PITCHAPI_API_KEY = process.env.PITCHAPI_API_KEY || '';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';

const PITCHAPI_BASE = (
  process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev'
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
  },
  backupAt: null
};

const liveStatsCache = new Map();
const savedPredictionKeys = new Set();
const matchStateCache = new Map();
const apiHealth = new Map();

let liveCursor = 0;
let refreshTimer = null;
let liveTimer = null;
let resultTimer = null;
let backupTimer = null;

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
  return values.find(value =>
    value !== undefined && value !== null && value !== ''
  ) ?? null;
}

function safeString(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);

  if (value && typeof value === 'object') {
    return String(firstValue(
      value.name,
      value.title,
      value.short_name,
      fallback
    ));
  }

  return fallback;
}

function getNested(object, paths) {
  for (const path of paths) {
    const value = path.split('.').reduce(
      (current, key) => current?.[key],
      object
    );

    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }

  return null;
}

function extractArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];

  const candidates = [
    payload.data?.matches,
    payload.data?.fixtures,
    payload.data,
    payload.matches,
    payload.fixtures,
    payload.response,
    payload.results,
    payload.events
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }

  return [];
}

function parseKickoff(match) {
  const raw = getNested(match, [
    'time_utc',
    'kickoff',
    'start_time',
    'starting_at',
    'fixture.date',
    'fixture.timestamp',
    'date'
  ]);

  if (!raw) return null;

  const value = typeof raw === 'number'
    ? (raw < 10000000000 ? raw * 1000 : raw)
    : raw;

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : date.toISOString();
}

function normalizeStatus(rawStatus, kickoff) {
  const raw = safeString(
    typeof rawStatus === 'object'
      ? firstValue(rawStatus.short, rawStatus.code, rawStatus.name)
      : rawStatus,
    ''
  ).toLowerCase().replace(/[_-]/g, ' ');

  if (/cancel|postpon|abandon|suspend|void|pst|abd/.test(raw)) {
    return 'postponed';
  }

  if (/finished|full time|fulltime|ended|complete|after penalty|aet|\bft\b/.test(raw)) {
    return 'finished';
  }

  if (/half time|halftime|break|\bht\b/.test(raw)) {
    return 'halftime';
  }

  if (/not started|scheduled|fixture|pending|upcoming|timed|\bns\b/.test(raw)) {
    return 'scheduled';
  }

  if (/live|started|in play|inplay|playing|first half|second half|\b1h\b|\b2h\b|extra time|overtime/.test(raw)) {
    if (
      kickoff &&
      new Date(kickoff).getTime() > Date.now() + 3 * 60 * 1000
    ) {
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
    ? ['home_team.id', 'homeTeam.id', 'teams.home.id', 'home.id']
    : ['away_team.id', 'awayTeam.id', 'teams.away.id', 'away.id'];

  return getNested(match, paths);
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

function getMinute(match) {
  const value = getNested(match, [
    'minute',
    'time.elapsed',
    'fixture.status.elapsed',
    'status.elapsed',
    'elapsed',
    'match_time'
  ]);

  if (value && typeof value === 'object') {
    return toNumber(firstValue(value.elapsed, value.minute), 0);
  }

  return toNumber(value, 0);
}

function normalizeMatch(raw, source) {
  const kickoff = parseKickoff(raw);

  const rawStatus = firstValue(
    raw.status,
    raw.fixture?.status,
    raw.match_status,
    raw.state
  );

  const id = firstValue(
    raw.id,
    raw.match_id,
    raw.fixture_id,
    raw.fixture?.id
  );

  if (id === null) return null;

  return {
    id: `${source}_${String(id)}`,
    source,
    sourceIds: { [source]: String(id) },
    homeTeam: getTeamName(raw, 'home'),
    awayTeam: getTeamName(raw, 'away'),
    homeTeamId: getTeamId(raw, 'home'),
    awayTeamId: getTeamId(raw, 'away'),
    league: safeString(getNested(raw, [
      'league.name',
      'competition.name',
      'tournament.name',
      'league',
      'competition'
    ]), 'Bilinmeyen Lig'),
    country: safeString(getNested(raw, [
      'league.country',
      'competition.country',
      'country.name',
      'country'
    ]), ''),
    status: normalizeStatus(rawStatus, kickoff),
    minute: getMinute(raw),
    homeScore: getScore(raw, 'home'),
    awayScore: getScore(raw, 'away'),
    kickoff,
    stats: null,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    confidence: null,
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

    // PitchAPI ana kaynak; diğer kaynaklar eksik alanları tamamlar.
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
      if (!existing.country) existing.country = match.country;
    }
  }

  return [...merged.values()];
}

function recordApiResult(source, success, statusCode = null) {
  const previous = apiHealth.get(source) || {
    successes: 0,
    errors: 0,
    rateLimitedUntil: 0,
    lastError: null
  };

  if (success) {
    previous.successes++;
    previous.lastError = null;
  } else {
    previous.errors++;
    previous.lastError = statusCode || 'unknown';

    if (Number(statusCode) === 429) {
      previous.rateLimitedUntil = Date.now() + 5 * 60 * 1000;
    }
  }

  apiHealth.set(source, previous);
}

function canCallApi(source) {
  const health = apiHealth.get(source);
  return !health || Date.now() >= health.rateLimitedUntil;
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

async function sourceRequest(source, url, options = {}) {
  if (!canCallApi(source)) {
    throw new Error(`${source} kota bekleme süresinde`);
  }

  try {
    const result = await requestJson(url, options);
    recordApiResult(source, true);
    return result;
  } catch (error) {
    recordApiResult(source, false, error.status);
    throw error;
  }
}

async function pitchGet(path) {
  if (!PITCHAPI_API_KEY) {
    throw new Error('PITCHAPI_API_KEY tanımlı değil');
  }

  return sourceRequest(
    'pitchapi',
    `${PITCHAPI_BASE}${path}`,
    {
      headers: {
        'X-API-KEY': PITCHAPI_API_KEY,
        Accept: 'application/json'
      }
    }
  );
}

function getMatchDates() {
  const dates = new Set();
  const now = new Date();

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() + offset);
    dates.add(date.toISOString().slice(0, 10));
  }

  return [...dates];
}

async function loadPitchMatches() {
  const dates = getMatchDates();

  const results = await Promise.all(
    dates.map(async date => {
      const payload = await pitchGet(
        `/v1/date/${date}?status=all`
      );

      const matches =
        payload?.data?.matches ??
        payload?.matches ??
        payload?.data;

      if (!Array.isArray(matches)) {
        throw new Error(`PitchAPI yanıt formatı geçersiz: ${date}`);
      }

      return matches;
    })
  );

  return results.flat()
    .map(item => normalizeMatch(item, 'pitchapi'))
    .filter(Boolean);
}

async function loadGoalMatches() {
  if (!GOAL_API_KEY || !GOALAPI_BASE) {
    throw new Error('GoalAPI anahtarı veya URL tanımlı değil');
  }

  const payload = await sourceRequest(
    'goalapi',
    `${GOALAPI_BASE}/matches`,
    {
      headers: {
        Authorization: `Bearer ${GOAL_API_KEY}`,
        'X-API-KEY': GOAL_API_KEY,
        Accept: 'application/json'
      }
    }
  );

  return extractArray(payload)
    .map(item => normalizeMatch(item, 'goalapi'))
    .filter(Boolean);
}

async function loadSportMatches() {
  if (!SPORTAPI_KEY || !SPORTAPI_BASE) {
    throw new Error('SportAPI anahtarı veya URL tanımlı değil');
  }

  const payload = await sourceRequest(
    'sportapi',
    `${SPORTAPI_BASE}/matches`,
    {
      headers: {
        Authorization: `Bearer ${SPORTAPI_KEY}`,
        'X-API-KEY': SPORTAPI_KEY,
        Accept: 'application/json'
      }
    }
  );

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
        if (
          match.status === 'postponed' ||
          match.status === 'finished'
        ) return false;

        if (match.status === 'live' || match.status === 'halftime') {
          return true;
        }

        if (!match.kickoff) return false;

        const kickoff = new Date(match.kickoff).getTime();

        return kickoff >= now - 6 * 60 * 60 * 1000 &&
          kickoff <= now + 72 * 60 * 60 * 1000;
      })
      .sort((a, b) => {
        const priority = { live: 0, halftime: 1, scheduled: 2 };
        const difference =
          (priority[a.status] ?? 3) - (priority[b.status] ?? 3);

        return difference ||
          new Date(a.kickoff || 0) - new Date(b.kickoff || 0);
      });

    state.lastRefresh = nowIso();
    return state.matches;
  } finally {
    state.refreshing = false;
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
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
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');

    if (aliases.includes(normalized)) {
      const number = numericValue(value);
      if (number !== null) return number;
    }
  }

  for (const value of Object.values(object)) {
    if (value && typeof value === 'object') {
      const found = findDeepValue(value, aliases, depth + 1);
      if (found !== null) return found;
    }
  }

  return null;
}

function extractLiveStats(payload) {
  const root = payload?.data ?? payload;

  return {
    homeShots: findDeepValue(root, [
      'homeshots', 'shotshome', 'totalshotshome'
    ]),
    awayShots: findDeepValue(root, [
      'awayshots', 'shotsaway', 'totalshotsaway'
    ]),
    homeShotsOnTarget: findDeepValue(root, [
      'homeshotson target'.replace(/\s/g, ''),
      'homeshotson',
      'shotson targethome'.replace(/\s/g, '')
    ]),
    awayShotsOnTarget: findDeepValue(root, [
      'awayshotson',
      'shotson targetaway'.replace(/\s/g, '')
    ]),
    homeCorners: findDeepValue(root, [
      'homecorners', 'cornershome'
    ]),
    awayCorners: findDeepValue(root, [
      'awaycorners', 'cornersaway'
    ]),
    homeDangerousAttacks: findDeepValue(root, [
      'homedangerousattacks', 'dangerousattackshome'
    ]),
    awayDangerousAttacks: findDeepValue(root, [
      'awaydangerousattacks', 'dangerousattacksaway'
    ]),
    homeAttacks: findDeepValue(root, [
      'homeattacks', 'attackshome'
    ]),
    awayAttacks: findDeepValue(root, [
      'awayattacks', 'attacksaway'
    ]),
    homePossession: findDeepValue(root, [
      'homepossession', 'possessionhome'
    ]),
    awayPossession: findDeepValue(root, [
      'awaypossession', 'possessionaway'
    ]),
    raw: root
  };
}

function hasUsefulStats(stats) {
  if (!stats) return false;

  return [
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
  ].some(key => stats[key] !== null && stats[key] !== undefined);
}

async function fetchLiveStats(match) {
  const cached = liveStatsCache.get(match.id);

  if (
    cached &&
    Date.now() - cached.time < LIVE_POLL_MS - 1000
  ) {
    return cached.stats;
  }

  const sources = [
    ['pitchapi', match.sourceIds?.pitchapi],
    ['goalapi', match.sourceIds?.goalapi],
    ['sportapi', match.sourceIds?.sportapi]
  ];

  for (const [source, sourceId] of sources) {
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
        payload = await sourceRequest(
          'goalapi',
          `${GOALAPI_BASE}/matches/${encodeURIComponent(sourceId)}/stats`,
          {
            headers: {
              Authorization: `Bearer ${GOAL_API_KEY}`,
              'X-API-KEY': GOAL_API_KEY
            }
          }
        );

        const stats = extractLiveStats(payload);

        if (hasUsefulStats(stats)) {
          liveStatsCache.set(match.id, { time: Date.now(), stats });
          return stats;
        }
      }

      if (source === 'sportapi' && SPORTAPI_BASE && SPORTAPI_KEY) {
        payload = await sourceRequest(
          'sportapi',
          `${SPORTAPI_BASE}/matches/${encodeURIComponent(sourceId)}/stats`,
          {
            headers: {
              Authorization: `Bearer ${SPORTAPI_KEY}`,
              'X-API-KEY': SPORTAPI_KEY
            }
          }
        );

        const stats = extractLiveStats(payload);

        if (hasUsefulStats(stats)) {
          liveStatsCache.set(match.id, { time: Date.now(), stats });
          return stats;
        }
      }
    } catch (error) {
      state.errors[`${source}_live_${match.id}`] = error.message;
    }
  }

  return cached?.stats || null;
}

// 13. Tahmin güven seviyesi
function calculatePredictionConfidence(match, stats) {
  const fields = [
    'homeShots',
    'awayShots',
    'homeShotsOnTarget',
    'awayShotsOnTarget',
    'homeCorners',
    'awayCorners'
  ];

  const available = fields.filter(key =>
    stats && Number.isFinite(Number(stats[key]))
  ).length;

  const confidence = Math.round(
    available / fields.length * 100
  );

  return {
    confidence,
    level:
      confidence >= 80 ? 'yüksek' :
      confidence >= 50 ? 'orta' : 'düşük',
    sufficient: confidence >= 50
  };
}

// 14. Maç dakikası ve skor doğrulaması
function validateMatchUpdate(match) {
  const id = String(match.id || '');
  const minute = toNumber(match.minute);
  const home = toNumber(match.homeScore);
  const away = toNumber(match.awayScore);

  if (!id || minute === null || home === null || away === null) {
    return { valid: false, reason: 'Eksik maç verisi' };
  }

  if (minute < 0 || minute > 150 || home < 0 || away < 0) {
    return { valid: false, reason: 'Geçersiz dakika veya skor' };
  }

  const previous = matchStateCache.get(id);

  if (previous) {
    if (
      minute < previous.minute &&
      match.status !== 'halftime'
    ) {
      return { valid: false, reason: 'Dakika geriye gitti' };
    }

    if (
      home < previous.homeScore ||
      away < previous.awayScore
    ) {
      return { valid: false, reason: 'Skor geriye gitti' };
    }
  }

  matchStateCache.set(id, {
    minute,
    homeScore: home,
    awayScore: away
  });

  return { valid: true };
}

// 2 ayrı zaman aralığı için gelecek gol olasılığı.
function calculateGoalProbability(match, stats, horizon) {
  if (!hasUsefulStats(stats)) return null;

  const minute = clamp(toNumber(match.minute, 0), 0, 150);

  // İlk yarı yalnızca devre arasına kadar açıktır.
  if (horizon === 'firstHalf' && (
    match.status === 'halftime' ||
    match.status === 'finished' ||
    minute >= 45
  )) {
    return null;
  }

  if (
    horizon === 'remainingMatch' &&
    match.status === 'finished'
  ) {
    return null;
  }

  const addedTime = horizon === 'firstHalf' ? 5 : 10;
  const endMinute = horizon === 'firstHalf'
    ? 45 + addedTime
    : 90 + addedTime;

  const remainingMinutes = Math.max(0, endMinute - minute);

  if (remainingMinutes <= 0) return null;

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

  const intensity =
    totalShots * 0.055 +
    shotsOnTarget * 0.19 +
    corners * 0.075 +
    dangerousAttacks * 0.008 +
    attacks * 0.0015;

  const scoreTotal =
    toNumber(match.homeScore, 0) +
    toNumber(match.awayScore, 0);

  const scoreFactor = scoreTotal >= 4 ? 0.78 : 1;

  const ratePerMinute = clamp(
    0.006 + intensity / Math.max(minute, 15) * 0.09,
    0.002,
    0.075
  );

  const probability = 1 - Math.exp(
    -ratePerMinute * remainingMinutes * scoreFactor
  );

  return clamp(Math.round(probability * 100), 1, 99);
}

function makePrediction(match, stats) {
  const firstHalf = calculateGoalProbability(
    match, stats, 'firstHalf'
  );

  const remainingMatch = calculateGoalProbability(
    match, stats, 'remainingMatch'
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

  const confidence = calculatePredictionConfidence(match, stats);

  return {
    firstHalf: pair(firstHalf),
    remainingMatch: pair(remainingMatch),
    confidence,
    calculatedAt: nowIso()
  };
}

// 15. Tahmin geçmişi ve sonuç tabloları
async function initDatabase() {
  if (!pool) {
    console.warn('DATABASE_URL yok: kayıtlar kalıcı tutulamaz.');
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
  `);
}

async function saveLivePrediction(match, prediction, stats) {
  if (!pool) return;

  const minute = toNumber(match.minute, 0);
  const home = toNumber(match.homeScore, 0);
  const away = toNumber(match.awayScore, 0);

  const key = `${match.id}:${minute}:${home}:${away}`;

  if (savedPredictionKeys.has(key)) return;

  await pool.query(`
    INSERT INTO goal_radar_prediction_snapshots_v1
    (
      match_id, minute, home_score, away_score,
      first_half_olur, remaining_match_olur, stats
    )
    SELECT $1,$2,$3,$4,$5,$6,$7::jsonb
    WHERE NOT EXISTS (
      SELECT 1
      FROM goal_radar_prediction_snapshots_v1
      WHERE match_id=$1 AND minute=$2
        AND home_score=$3 AND away_score=$4
    )
  `, [
    match.id,
    minute,
    home,
    away,
    prediction.firstHalf.olur,
    prediction.remainingMatch.olur,
    JSON.stringify(stats || {})
  ]);

  savedPredictionKeys.add(key);
}

async function saveMatchResult(match, halftime = false) {
  if (!pool) return;

  const home = toNumber(match.homeScore);
  const away = toNumber(match.awayScore);

  if (home === null || away === null) return;

  if (halftime) {
    await pool.query(`
      INSERT INTO goal_radar_match_results_v1
      (match_id, halftime_home_score, halftime_away_score,
       halftime_recorded_at)
      VALUES ($1,$2,$3,NOW())
      ON CONFLICT (match_id) DO UPDATE SET
        halftime_home_score=EXCLUDED.halftime_home_score,
        halftime_away_score=EXCLUDED.halftime_away_score,
        halftime_recorded_at=NOW(),
        updated_at=NOW()
    `, [match.id, home, away]);
  } else {
    await pool.query(`
      INSERT INTO goal_radar_match_results_v1
      (match_id, final_home_score, final_away_score,
       finished_recorded_at)
      VALUES ($1,$2,$3,NOW())
      ON CONFLICT (match_id) DO UPDATE SET
        final_home_score=EXCLUDED.final_home_score,
        final_away_score=EXCLUDED.final_away_score,
        finished_recorded_at=NOW(),
        updated_at=NOW()
    `, [match.id, home, away]);
  }
}

async function captureMatchResults() {
  if (!pool) return;

  for (const loader of [
    loadPitchMatches,
    loadGoalMatches,
    loadSportMatches
  ]) {
    try {
      const matches = await loader();

      for (const match of matches) {
        if (match.status === 'halftime') {
          await saveMatchResult(match, true);
        }

        if (match.status === 'finished') {
          await saveMatchResult(match, false);
        }
      }
    } catch (error) {
      state.errors.results = error.message;
    }
  }
}

async function processLiveMatches() {
  const liveMatches = state.matches.filter(match =>
    match.status === 'live' || match.status === 'halftime'
  );

  if (!liveMatches.length) {
    state.lastLivePoll = nowIso();
    return;
  }

  const batchSize = Math.min(10, liveMatches.length);
  const selected = [];

  for (let index = 0; index < batchSize; index++) {
    selected.push(
      liveMatches[(liveCursor + index) % liveMatches.length]
    );
  }

  liveCursor = (liveCursor + batchSize) % liveMatches.length;

  for (const match of selected) {
    if (match.status === 'halftime') {
      match.firstHalfPrediction = {
        status: 'closed',
        olur: null,
        olmaz: null
      };

      await saveMatchResult(match, true);
      continue;
    }

    const validation = validateMatchUpdate(match);

    if (!validation.valid) {
      state.errors[`match_${match.id}`] = validation.reason;
      continue;
    }

    const stats = await fetchLiveStats(match);
    match.stats = stats;

    if (!hasUsefulStats(stats)) {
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

      match.confidence = {
        confidence: 0,
        level: 'düşük',
        sufficient: false
      };

      continue;
    }

    const prediction = makePrediction(match, stats);

    match.firstHalfPrediction = prediction.firstHalf;
    match.remainingMatchPrediction = prediction.remainingMatch;
    match.confidence = prediction.confidence;

    await saveLivePrediction(match, prediction, stats);
  }

  state.lastLivePoll = nowIso();
}

// Brier Score ve tahmin başarı raporu.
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

  const outcome = firstHalf
    ? `(r.halftime_home_score + r.halftime_away_score) >
       (s.home_score + s.away_score)`
    : `(r.final_home_score + r.final_away_score) >
       (s.home_score + s.away_score)`;

  const result = await pool.query(`
    WITH evaluated AS (
      SELECT
        ${probabilityColumn}::numeric / 100 AS probability,
        CASE WHEN ${outcome} THEN 1 ELSE 0 END AS actual
      FROM goal_radar_prediction_snapshots_v1 s
      INNER JOIN goal_radar_match_results_v1 r
        ON r.match_id=s.match_id
      WHERE ${probabilityColumn} IS NOT NULL
        AND ${probabilityColumn} BETWEEN 1 AND 99
        AND ${
          firstHalf
            ? 'r.halftime_recorded_at IS NOT NULL'
            : 'r.finished_recorded_at IS NOT NULL'
        }
    )
    SELECT
      COUNT(*)::integer AS total,
      AVG(POWER(probability-actual,2)) AS brier,
      AVG(
        CASE WHEN
          (probability >= 0.5 AND actual=1) OR
          (probability < 0.5 AND actual=0)
        THEN 1 ELSE 0 END
      ) AS accuracy
    FROM evaluated
  `);

  const row = result.rows[0];
  const total = Number(row.total || 0);

  return {
    available: total > 0,
    evaluatedPredictions: total,
    accuracyPercent: row.accuracy === null
      ? null
      : Number((Number(row.accuracy) * 100).toFixed(2)),
    brierScore: row.brier === null
      ? null
      : Number(Number(row.brier).toFixed(4))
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

/* =========================================
   16. API KOTA VE HATA KORUMASI
========================================= */

function getApiHealth() {
  return Object.fromEntries(apiHealth);
}

function getSystemQualityStatus() {
  return {
    confidence: 'enabled',
    matchValidation: 'enabled',
    predictionMeasurement: pool ? 'enabled' : 'database_required',
    apiProtection: 'enabled',
    backup: pool ? 'enabled' : 'database_required',
    apiSources: getApiHealth()
  };
}

/* =========================================
   17. YEDEKLEME VE KURTARMA
========================================= */

async function createGoalRadarBackup() {
  if (!pool) {
    throw new Error('Veritabanı bağlantısı yok');
  }

  const [predictions, results] = await Promise.all([
    pool.query(`
      SELECT *
      FROM goal_radar_prediction_snapshots_v1
      ORDER BY created_at DESC
      LIMIT 10000
    `),
    pool.query(`
      SELECT *
      FROM goal_radar_match_results_v1
    `)
  ]);

  return {
    version: 1,
    createdAt: nowIso(),
    predictions: predictions.rows,
    results: results.rows
  };
}

async function restoreGoalRadarBackup(backup) {
  if (!pool) {
    throw new Error('Veritabanı bağlantısı yok');
  }

  if (
    !backup ||
    backup.version !== 1 ||
    !Array.isArray(backup.predictions) ||
    !Array.isArray(backup.results)
  ) {
    throw new Error('Yedek dosyası geçersiz');
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    for (const item of backup.predictions) {
      await client.query(`
        INSERT INTO goal_radar_prediction_snapshots_v1
        (
          match_id, minute, home_score, away_score,
          first_half_olur, remaining_match_olur,
          stats, created_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
        ON CONFLICT DO NOTHING
      `, [
        item.match_id,
        item.minute,
        item.home_score,
        item.away_score,
        item.first_half_olur,
        item.remaining_match_olur,
        JSON.stringify(item.stats || {}),
        item.created_at
      ]);
    }

    for (const item of backup.results) {
      await client.query(`
        INSERT INTO goal_radar_match_results_v1
        (
          match_id,
          halftime_home_score,
          halftime_away_score,
          final_home_score,
          final_away_score,
          halftime_recorded_at,
          finished_recorded_at,
          updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (match_id) DO NOTHING
      `, [
        item.match_id,
        item.halftime_home_score,
        item.halftime_away_score,
        item.final_home_score,
        item.final_away_score,
        item.halftime_recorded_at,
        item.finished_recorded_at,
        item.updated_at
      ]);
    }

    await client.query('COMMIT');

    return {
      success: true,
      predictionsRestored: backup.predictions.length,
      resultsRestored: backup.results.length
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/* =========================================
   18. SİSTEM KONTROLÜ VE API ENDPOINTLERİ
========================================= */

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_API_KEY;

  if (!expected) {
    return res.status(503).json({
      success: false,
      error: 'ADMIN_API_KEY yapılandırılmamış'
    });
  }

  const supplied = req.headers['x-admin-key'];

  if (supplied !== expected) {
    return res.status(401).json({
      success: false,
      error: 'Yetkisiz işlem'
    });
  }

  next();
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar',
    version: '5.0.0',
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
    version: '5.0.0',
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
    },
    apiHealth: getApiHealth()
  });
});

app.get('/api/system/status', (req, res) => {
  res.json({
    success: true,
    service: 'Goal Radar',
    version: '5.0.0',
    port: PORT,
    refreshInterval: REFRESH_INTERVAL_MS,
    livePollInterval: LIVE_POLL_MS,
    refreshing: state.refreshing,
    lastRefresh: state.lastRefresh,
    lastLivePoll: state.lastLivePoll,
    databaseConfigured: Boolean(pool),
    backupAt: state.backupAt,
    quality: getSystemQualityStatus()
  });
});

app.get('/api/matches', async (req, res) => {
  try {
    if (!state.lastRefresh) {
      await refreshMatches();
    }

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
      match.kickoff &&
      match.kickoff.slice(0, 10) === today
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
      },
      confidence: match.confidence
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

app.get('/api/matches/:id', (req, res) => {
  const match = state.matches.find(
    item => item.id === req.params.id
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı'
    });
  }

  res.json({
    success: true,
    match
  });
});

app.get('/api/calibration', async (req, res) => {
  try {
    res.json({
      success: true,
      ...(await getCalibrationSummary())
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

app.post('/api/system/refresh', async (req, res) => {
  if (state.refreshing) {
    return res.status(409).json({
      success: false,
      message: 'Yenileme zaten devam ediyor'
    });
  }

  try {
    await refreshMatches();
    await processLiveMatches();

    res.json({
      success: true,
      total: state.matches.length,
      lastRefresh: state.lastRefresh
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Yedek indirme: ADMIN_API_KEY gerektirir.
app.get(
  '/api/system/backup',
  requireAdmin,
  async (req, res) => {
    try {
      const backup = await createGoalRadarBackup();

      res.setHeader(
        'Content-Disposition',
        'attachment; filename="goal-radar-backup.json"'
      );

      res.json(backup);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }
);

// Yedekten geri yükleme: ADMIN_API_KEY gerektirir.
app.post(
  '/api/system/restore',
  requireAdmin,
  async (req, res) => {
    try {
      const result = await restoreGoalRadarBackup(req.body);
      res.json(result);
    } catch (error) {
      res.status(400).json({
        success: false,
        error: error.message
      });
    }
  }
);

/* =========================================
   DASHBOARD
========================================= */

app.get('/dashboard', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial;background:#101827;color:white;margin:0;padding:18px}
.card{background:#1b293c;border-radius:12px;padding:14px;margin:12px 0}
.green{color:#36d982}.red{color:#ff6262}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<div id="summary">Maçlar yükleniyor...</div>
<div id="matches"></div>
<script>
async function load(){
 try{
  const response=await fetch('/api/matches');
  const data=await response.json();

  document.getElementById('summary').textContent=
    'Toplam maç: '+data.total+' | Canlı: '+data.live;

  document.getElementById('matches').innerHTML=
    data.matches.map(m=>{
      const first=m.firstHalfPrediction||{};
      const remaining=m.remainingMatchPrediction||{};
      const percent=v=>v==null?'Veri bekleniyor':v+'%';

      return '<div class="card"><b>'+
        m.homeTeam+' - '+m.awayTeam+
        '</b><p>'+m.league+' | '+m.status+
        ' | '+m.minute+"' | "+
        m.homeScore+'-'+m.awayScore+
        '</p><p>İlk yarı: <span class="green">OLUR '+
        percent(first.olur)+'</span> / <span class="red">OLMAZ '+
        percent(first.olmaz)+'</span></p>'+
        '<p>Maçın kalanı: <span class="green">OLUR '+
        percent(remaining.olur)+'</span> / <span class="red">OLMAZ '+
        percent(remaining.olmaz)+'</span></p></div>';
    }).join('');
 }catch(e){
  document.getElementById('summary').textContent=
    'Veri alınamadı: '+e.message;
 }
}
load();
setInterval(load,45000);
</script>
</body>
</html>`);
});

/* =========================================
   SUNUCUYU BAŞLATMA
   PORT ÖNCE AÇILIR; API SONRA YÜKLENİR.
========================================= */

async function backgroundStartup() {
  try {
    await initDatabase();
    console.log('Veritabanı kontrol edildi.');
  } catch (error) {
    console.error('Veritabanı başlatma hatası:', error.message);
  }

  try {
    await refreshMatches();
    await processLiveMatches();
    await captureMatchResults();

    console.log(
      `İlk veri yüklemesi tamamlandı: ${state.matches.length} maç`
    );
  } catch (error) {
    console.error('İlk veri yükleme hatası:', error.message);
  }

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

  // Günlük yedekleme zamanlaması.
  // Yedek dışarıya indirilmediği sürece DB içinde zaten kalıcıdır.
  backupTimer = setInterval(async () => {
    try {
      if (pool) {
        await pool.query('SELECT 1');
        state.backupAt = nowIso();
      }
    } catch (error) {
      console.error('Yedekleme kontrol hatası:', error.message);
    }
  }, 24 * 60 * 60 * 1000);
}

const server = app.listen(PORT, HOST, () => {
  console.log(`Goal Radar v5.0.0 ${HOST}:${PORT} üzerinde çalışıyor.`);
  console.log('HTTP sunucusu hazır.');
});

backgroundStartup();

async function shutdown() {
  console.log('Goal Radar kapatılıyor...');

  if (refreshTimer) clearInterval(refreshTimer);
  if (liveTimer) clearInterval(liveTimer);
  if (resultTimer) clearInterval(resultTimer);
  if (backupTimer) clearInterval(backupTimer);

  server.close(async () => {
    if (pool) {
      await pool.end().catch(() => {});
    }

    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
