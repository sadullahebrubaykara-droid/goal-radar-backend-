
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
  goalBase: process.env.GOAL_API_BASE_URL || '',
  goalKey: process.env.GOAL_API_KEY || '',
  sportBase: process.env.SPORTAPI_BASE_URL || '',
  sportKey: process.env.SPORTAPI_KEY || '',
  refreshMs: Math.max(120000, Number(process.env.REFRESH_INTERVAL_MS || 120000)),
  livePollMs: Math.max(10000, Number(process.env.LIVE_POLL_MS || 30000)),
  timeoutMs: 12000,
  maxLivePerCycle: Math.max(1, Number(process.env.MAX_LIVE_PER_CYCLE || 20))
};

const state = {
  matches: [],
  lastRefresh: null,
  lastError: null,
  sources: {
    pitchapi: 'waiting',
    goalapi: 'not_configured',
    sportapi: 'not_configured'
  },
  apiHealth: {},
  polling: false,
  lastLivePoll: 0
};

const liveCache = new Map();
const predictionHistory = new Map();
const previousScores = new Map();

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') {
    if (value.value !== undefined) return number(value.value);
    if (value.total !== undefined) return number(value.total);
    return null;
  }
  const n = Number(String(value).replace(',', '.').replace('%', '').trim());
  return Number.isFinite(n) ? n : null;
}

function get(obj, paths) {
  for (const path of paths) {
    let value = obj;
    for (const key of path.split('.')) value = value?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function unwrap(payload) {
  let data = payload;
  for (let i = 0; i < 6; i++) {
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

function parseMinute(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'object') {
    const elapsed = number(value.elapsed ?? value.minute ?? value.current);
    const extra = number(value.extra ?? value.added);
    return elapsed === null ? null : elapsed + (extra || 0);
  }

  const match = String(value).match(/(\d+)\s*(?:\+\s*(\d+))?/);
  if (match) return Number(match[1]) + Number(match[2] || 0);

  return number(value);
}

function normalizeStatus(raw, kickoff, minute) {
  const s = typeof raw === 'object'
    ? [
        raw.short, raw.code, raw.name, raw.type,
        raw.description, raw.state, raw.status
      ].filter(Boolean).join(' ').toLowerCase()
    : String(raw || '').toLowerCase();

  if (/cancel|postpon|abandon|suspend|void/.test(s)) return 'postponed';
  if (/finished|full.?time|\bft\b|ended|complete/.test(s)) return 'finished';
  if (/half.?time|\bht\b|break/.test(s)) return 'halftime';

  if (
    /live|in.?play|playing|1h|2h|first.?half|second.?half|in_progress|extra.?time|penalty/.test(s)
  ) return 'live';

  if (minute !== null && minute > 0) return 'live';

  if (kickoff) {
    const t = new Date(kickoff).getTime();
    if (Number.isFinite(t) && t <= Date.now()) return 'scheduled';
  }

  return 'scheduled';
}

function validDate(value) {
  if (value === null || value === undefined || value === '') return null;

  const date = typeof value === 'number'
    ? new Date(value < 10000000000 ? value * 1000 : value)
    : new Date(value);

  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extractMatch(raw, source = 'pitchapi') {
  const home = get(raw, [
    'home_team.name', 'home.name', 'teams.home.name',
    'homeTeam.name', 'localteam.name'
  ]);

  const away = get(raw, [
    'away_team.name', 'away.name', 'teams.away.name',
    'awayTeam.name', 'visitorteam.name'
  ]);

  const id = get(raw, ['id', 'match_id', 'fixture.id', 'event_id']);
  if (!id || !home || !away) return null;

  const kickoff = validDate(get(raw, [
    'time_utc', 'kickoff', 'starting_at', 'date',
    'fixture.date', 'fixture.timestamp', 'match_date'
  ]));

  const minute = parseMinute(get(raw, [
    'clock', 'minute', 'time.elapsed',
    'fixture.status.elapsed', 'status.elapsed'
  ]));

  const statusRaw = get(raw, [
    'status', 'fixture.status', 'match_status'
  ]);

  return {
    id: String(id),
    sourceId: String(id),
    source,
    home: String(home),
    away: String(away),
    league: get(raw, ['league.name', 'competition.name', 'tournament.name']) || 'Bilinmeyen Lig',
    country: get(raw, ['league.country', 'competition.country']) || '',
    kickoff,
    status: normalizeStatus(statusRaw, kickoff, minute),
    minute,
    homeScore: number(get(raw, [
      'score_home', 'score.home', 'scores.home',
      'goals.home', 'home.score'
    ])),
    awayScore: number(get(raw, [
      'score_away', 'score.away', 'scores.away',
      'goals.away', 'away.score'
    ])),
    stats: null,
    live: false,
    stale: false,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    updatedAt: new Date().toISOString()
  };
}

async function requestJson(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(CONFIG.timeoutMs)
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
      const retry = Number(error.retryAfter);
      const seconds = Number.isFinite(retry) && retry > 0 ? retry : 60;
      item.rateLimitedUntil = Date.now() + seconds * 1000;
    }
  }

  state.apiHealth[source] = item;
}

async function pitchGet(path) {
  if (!CONFIG.pitchKey) throw new Error('PITCHAPI_API_KEY tanımlı değil');

  const health = state.apiHealth.pitchapi;
  if (health?.rateLimitedUntil > Date.now()) {
    throw new Error('PitchAPI 429 bekleme süresinde');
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

function utcDate(date) {
  return date.toISOString().slice(0, 10);
}

async function loadPitchMatches() {
  const matches = [];
  const today = new Date();

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date(today);
    date.setUTCDate(date.getUTCDate() + offset);

    try {
      const payload = await pitchGet(
        `/v1/date/${utcDate(date)}?status=all`
      );

      for (const raw of unwrap(payload)) {
        const match = extractMatch(raw, 'pitchapi');
        if (match) matches.push(match);
      }
    } catch (error) {
      console.error('PitchAPI fikstür:', error.message);
    }
  }

  return matches;
}

/*
 * GoalAPI ve SportAPI adaptörleri:
 * Bu iki sağlayıcının doğrulanmış endpoint ve yanıt şeması
 * henüz bu dosyada bulunmadığından tahmini URL çağrısı yapılmaz.
 * Gerçek API sözleşmesi geldiğinde bu fonksiyonlara eklenebilir.
 */
async function loadOptionalSource(source) {
  const configured = source === 'goalapi'
    ? Boolean(CONFIG.goalBase && CONFIG.goalKey)
    : Boolean(CONFIG.sportBase && CONFIG.sportKey);

  state.sources[source] = configured
    ? 'configured_adapter_pending'
    : 'not_configured';

  return [];
}

function mergeMatches(primary, secondary) {
  const map = new Map();

  for (const match of [...primary, ...secondary]) {
    const identity = match.sourceId
      ? `${match.source}:${match.sourceId}`
      : `${match.home.toLowerCase()}_${match.away.toLowerCase()}_${match.kickoff || ''}`;

    const existing = map.get(identity);

    if (!existing) {
      map.set(identity, match);
    } else {
      map.set(identity, {
        ...existing,
        ...match,
        stats: match.stats || existing.stats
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

    if (state.apiHealth.pitchapi?.lastError &&
        !pitch.length) {
      state.sources.pitchapi = 'error';
    } else {
      state.sources.pitchapi = 'ok';
    }

    const merged = mergeMatches(pitch, [...goal, ...sport]);

    // Canlı bellekteki istatistik ve tahminleri fikstür yenilemesinde koru.
    const old = new Map(state.matches.map(m => [m.id, m]));

    state.matches = merged
      .filter(m => !['finished', 'postponed'].includes(m.status))
      .map(m => {
        const previous = old.get(m.id);
        return previous ? {
          ...m,
          minute: m.minute ?? previous.minute,
          homeScore: m.homeScore ?? previous.homeScore,
          awayScore: m.awayScore ?? previous.awayScore,
          stats: previous.stats || m.stats,
          firstHalfPrediction: previous.firstHalfPrediction,
          remainingMatchPrediction: previous.remainingMatchPrediction
        } : m;
      });

    state.lastRefresh = new Date().toISOString();
    state.lastError = null;

    console.log(`Maç listesi yenilendi: ${state.matches.length}`);
  } catch (error) {
    state.lastError = error.message;
    console.error('Maç yenileme:', error.message);
  } finally {
    state.polling = false;
  }
}

/*
 * PitchAPI stats yanıtının tam JSON örneği paylaşılmadığı için
 * burada yalnızca bilinen genel nesne biçimleri okunur.
 * Anlaşılamayan formatlardan istatistik uydurulmaz.
 */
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
      'home.shots_on_target', 'statistics.home.shots_on_target',
      'home_stats.shots_on_target'
    ],
    awayShotsOnTarget: [
      'away.shots_on_target', 'statistics.away.shots_on_target',
      'away_stats.shots_on_target'
    ],
    homeCorners: ['home.corners', 'statistics.home.corners'],
    awayCorners: ['away.corners', 'statistics.away.corners'],
    homeDangerousAttacks: [
      'home.dangerous_attacks', 'statistics.home.dangerous_attacks'
    ],
    awayDangerousAttacks: [
      'away.dangerous_attacks', 'statistics.away.dangerous_attacks'
    ],
    homePossession: ['home.possession', 'statistics.home.possession'],
    awayPossession: ['away.possession', 'statistics.away.possession']
  };

  for (const [key, paths] of Object.entries(aliases)) {
    stats[key] = number(get(data, paths));
  }

  return Object.values(stats).some(v => v !== null) ? stats : null;
}

function extractLiveData(payload) {
  const data = payload?.data?.match ||
    payload?.data ||
    payload?.match ||
    payload;

  const clock = get(data, [
    'clock', 'time', 'match_clock', 'minute',
    'fixture.status.elapsed', 'status.elapsed'
  ]);

  const status = get(data, ['status', 'match_status', 'fixture.status']);

  return {
    data,
    live: data?.live === true,
    stale: data?.stale === true,
    minute: parseMinute(clock),
    status,
    homeScore: number(get(data, [
      'score_home', 'score.home', 'scores.home',
      'home_score', 'goals.home'
    ])),
    awayScore: number(get(data, [
      'score_away', 'score.away', 'scores.away',
      'away_score', 'goals.away'
    ])),
    stats: extractStats(payload)
  };
}

async function fetchLiveStats(match) {
  if (match.source !== 'pitchapi' || !match.sourceId) return null;

  const cached = liveCache.get(match.id);

  if (cached && Date.now() - cached.time < CONFIG.livePollMs) {
    return cached.value;
  }

  const payload = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.sourceId)}/live`
  );

  const live = extractLiveData(payload);

  if (live.minute !== null) match.minute = live.minute;
  if (live.homeScore !== null) match.homeScore = live.homeScore;
  if (live.awayScore !== null) match.awayScore = live.awayScore;

  match.live = live.live;
  match.stale = live.stale;

  if (live.status !== null) {
    match.status = normalizeStatus(live.status, match.kickoff, match.minute);
  } else if (live.live && match.status !== 'halftime') {
    match.status = 'live';
  }

  let stats = live.stats;

  // Stale snapshot kullanılabilir ama yeni veri gibi işaretlenmez.
  if (stats) match.stats = stats;

  // Canlı yanıtında istatistik yoksa ayrı stats endpoint'i denenir.
  if (!stats && !live.stale) {
    try {
      const statsPayload = await pitchGet(
        `/v1/matches/${encodeURIComponent(match.sourceId)}/stats`
      );
      stats = extractStats(statsPayload);
      if (stats) match.stats = stats;
    } catch (error) {
      console.error('Stats endpoint:', error.message);
    }
  }

  const result = {
    stats: match.stats,
    stale: live.stale,
    live: live.live
  };

  liveCache.set(match.id, { time: Date.now(), value: result });
  return result;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function probabilityPair(probability, reason, confidence = 0) {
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
    confidence,
    reason
  };
}

function calculateGoalProbability(match, stats, horizon) {
  const minute = match.minute;

  if (minute === null || !stats) return null;
  if (match.stale) return null;

  const values = [
    stats.homeShots, stats.awayShots,
    stats.homeShotsOnTarget, stats.awayShotsOnTarget,
    stats.homeCorners, stats.awayCorners,
    stats.homeDangerousAttacks, stats.awayDangerousAttacks
  ];

  if (!values.some(v => v !== null)) return null;

  const sum = (...items) => items.reduce(
    (total, value) => total + (value ?? 0), 0
  );

  const shots = sum(stats.homeShots, stats.awayShots);
  const onTarget = sum(
    stats.homeShotsOnTarget, stats.awayShotsOnTarget
  );
  const corners = sum(stats.homeCorners, stats.awayCorners);
  const dangerous = sum(
    stats.homeDangerousAttacks, stats.awayDangerousAttacks
  );

  let remaining;

  if (horizon === 'firstHalf') {
    if (match.status === 'halftime' || minute >= 50) return 0;
    remaining = Math.max(0, 45 - minute);
  } else {
    if (match.status === 'finished') return 0;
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
      first === null
        ? 'Yeterli ve güncel canlı istatistik yok'
        : match.status === 'halftime' || match.minute >= 50
          ? 'İlk yarı tamamlandı'
          : 'Canlı istatistik tahmini',
      first === null ? 0 : 60
    ),
    remainingMatch: probabilityPair(
      remaining,
      remaining === null
        ? 'Yeterli ve güncel canlı istatistik yok'
        : 'Maçın kalan süresi için tahmin',
      remaining === null ? 0 : 60
    ),
    updatedAt: new Date().toISOString()
  };
}

function savePredictionHistory(match) {
  const history = predictionHistory.get(match.id) || [];

  history.push({
    minute: match.minute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    firstHalf: match.firstHalfPrediction,
    remainingMatch: match.remainingMatchPrediction,
    createdAt: new Date().toISOString()
  });

  if (history.length > 100) history.shift();
  predictionHistory.set(match.id, history);
}

function detectGoal(match) {
  const score = `${match.homeScore ?? '-'}:${match.awayScore ?? '-'}`;
  const previous = previousScores.get(match.id);

  previousScores.set(match.id, score);

  if (!previous || previous === score) return false;

  return true;
}

async function processLiveMatches() {
  if (Date.now() - state.lastLivePoll < CONFIG.livePollMs) return;

  state.lastLivePoll = Date.now();

  const candidates = state.matches.filter(match =>
    match.source === 'pitchapi' &&
    ['live', 'halftime', 'scheduled'].includes(match.status)
  );

  let processed = 0;

  for (const match of candidates) {
    if (processed >= CONFIG.maxLivePerCycle) break;

    if (match.status === 'scheduled') {
      const kickoff = match.kickoff
        ? new Date(match.kickoff).getTime()
        : 0;

      if (!kickoff || Date.now() < kickoff - 10 * 60 * 1000) continue;
    }

    processed++;

    try {
      const previousScore =
        `${match.homeScore ?? '-'}:${match.awayScore ?? '-'}`;

      const live = await fetchLiveStats(match);

      if (match.status === 'finished' || match.status === 'postponed') {
        continue;
      }

      const currentScore =
        `${match.homeScore ?? '-'}:${match.awayScore ?? '-'}`;

      const goalScored =
        previousScore !== currentScore &&
        previousScore !== '-:-' &&
        currentScore !== '-:-';

      // Gol olduğunda geçmiş tahmini kapatılmaz.
      // Yeni skor ve güncel istatistiklerle tahmin tekrar hesaplanır.
      if (live?.stats) match.stats = live.stats;

      const prediction = makePrediction(match, match.stats);

      match.firstHalfPrediction = prediction.firstHalf;
      match.remainingMatchPrediction = prediction.remainingMatch;
      match.updatedAt = prediction.updatedAt;
      match.lastGoalDetected = goalScored
        ? new Date().toISOString()
        : match.lastGoalDetected || null;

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
    version: '2.0.0',
    status: 'active'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    lastRefresh: state.lastRefresh,
    matches: state.matches.length,
    live: state.matches.filter(m => m.status === 'live').length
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
    live: state.matches.filter(m => m.status === 'live').length,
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
    .filter(m => m.kickoff?.slice(0, 10) === today)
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
