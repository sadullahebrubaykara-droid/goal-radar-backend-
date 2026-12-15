
'use strict';

/*
 * GOAL RADAR BACKEND v2
 * Node.js 20+
 *
 * Primary: PitchAPI
 * Optional fallback: GoalAPI / SportAPI
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);

const CFG = {
  pitchUrl: (process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev').replace(/\/+$/, ''),
  pitchKey: process.env.PITCHAPI_API_KEY || '',

  // Bu iki URL sağlayıcının gerçek maç listesi endpoint'i olmalı.
  goalUrl: process.env.GOAL_API_URL || '',
  goalKey: process.env.GOAL_API_KEY || '',

  sportUrl: process.env.SPORTAPI_URL || '',
  sportKey: process.env.SPORTAPI_KEY || '',

  refreshMs: Math.max(120000, Number(process.env.REFRESH_INTERVAL_MS || 120000)),
  livePollMs: Math.max(10000, Number(process.env.LIVE_POLL_MS || 30000)),
  timeoutMs: 15000,
  maxLivePerCycle: 20,
  normalMatchEnd: Number(process.env.MATCH_END_MINUTE || 95),
  extraTimeEnd: Number(process.env.EXTRA_TIME_END_MINUTE || 125)
};

const state = {
  matches: [],
  lastRefresh: null,
  lastLivePoll: null,
  lastError: null,
  refreshing: false,
  apiHealth: {},
  sources: {},
  liveCursor: 0
};

const liveCache = new Map();
const predictionHistory = new Map();

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(',', '.').replace('%', ''));
  return Number.isFinite(n) ? n : null;
}

function first(obj, paths) {
  for (const path of paths) {
    const value = path.split('.').reduce(
      (v, key) => v == null ? undefined : v[key],
      obj
    );
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function minuteValue(value) {
  if (value == null) return null;

  if (typeof value === 'object') {
    const elapsed = number(value.elapsed ?? value.minute ?? value.value);
    const extra = number(value.extra ?? value.added ?? value.stoppage);
    return elapsed === null ? null : elapsed + (extra || 0);
  }

  const match = String(value).match(/(\d+)\s*(?:\+\s*(\d+))?/);
  if (match) return Number(match[1]) + Number(match[2] || 0);

  return number(value);
}

function statusText(raw) {
  if (raw && typeof raw === 'object') {
    return [
      raw.short, raw.code, raw.name, raw.type,
      raw.description, raw.state
    ].filter(Boolean).join(' ').toLowerCase();
  }
  return String(raw || '').toLowerCase();
}

function normalizeStatus(raw, minute) {
  const s = statusText(raw);

  if (/cancel|postpon|abandon|suspend|void/.test(s)) return 'postponed';
  if (/finished|full.?time|\bft\b|ended|complete/.test(s)) return 'finished';
  if (/half.?time|\bht\b|half.?time.?break/.test(s)) return 'halftime';
  if (/extra.?time|extra.?period/.test(s)) return 'extra_time';
  if (/live|in.?play|playing|\b1h\b|\b2h\b|second.?half/.test(s)) return 'live';

  if (minute !== null && minute > 0) return 'live';
  return 'scheduled';
}

function unwrap(payload) {
  let data = payload;

  for (let i = 0; i < 6; i++) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];

    if (data.data !== undefined) data = data.data;
    else if (data.matches !== undefined) data = data.matches;
    else if (data.fixtures !== undefined) data = data.fixtures;
    else if (data.results !== undefined) data = data.results;
    else if (data.response !== undefined) data = data.response;
    else break;
  }

  return Array.isArray(data) ? data : [];
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function normalizeMatch(raw, source) {
  const home = first(raw, [
    'home.name', 'home_team.name', 'homeTeam.name',
    'teams.home.name', 'home', 'localteam.name'
  ]);

  const away = first(raw, [
    'away.name', 'away_team.name', 'awayTeam.name',
    'teams.away.name', 'away', 'visitorteam.name'
  ]);

  const id = first(raw, [
    'id', 'match_id', 'fixture_id', 'fixture.id', 'event_id'
  ]);

  if (!id || !home || !away) return null;

  const kickoff = first(raw, [
    'kickoff', 'kickoff_at', 'starting_at',
    'date', 'fixture.date', 'match_date'
  ]);

  const minute = minuteValue(first(raw, [
    'minute', 'clock', 'time.elapsed',
    'status.elapsed', 'fixture.status.elapsed'
  ]));

  const rawStatus = first(raw, [
    'status', 'state', 'fixture.status', 'match_status'
  ]);

  const homeScore = number(first(raw, [
    'home_score', 'scores.home', 'score.home',
    'goals.home', 'teams.home.score'
  ]));

  const awayScore = number(first(raw, [
    'away_score', 'scores.away', 'score.away',
    'goals.away', 'teams.away.score'
  ]));

  return {
    id: String(id),
    sourceId: String(id),
    source,
    home: typeof home === 'object' ? home.name : String(home),
    away: typeof away === 'object' ? away.name : String(away),
    league: first(raw, [
      'league.name', 'competition.name', 'tournament.name'
    ]) || 'Bilinmeyen Lig',
    country: first(raw, [
      'league.country', 'competition.country'
    ]) || '',
    kickoff: kickoff ? String(kickoff) : null,
    status: normalizeStatus(rawStatus, minute),
    minute,
    homeScore,
    awayScore,
    stats: null,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    goalDetected: false,
    updatedAt: new Date().toISOString()
  };
}

function healthFor(source) {
  if (!state.apiHealth[source]) {
    state.apiHealth[source] = {
      successes: 0,
      errors: 0,
      rateLimitedUntil: 0,
      lastError: null
    };
  }
  return state.apiHealth[source];
}

async function requestJson(url, headers = {}, source = 'unknown') {
  const health = healthFor(source);

  if (health.rateLimitedUntil > Date.now()) {
    const error = new Error(`${source}: 429 bekleme süresi devam ediyor`);
    error.status = 429;
    throw error;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);

  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal
    });

    if (!response.ok) {
      const error = new Error(`${source} HTTP ${response.status}`);
      error.status = response.status;
      error.retryAfter = response.headers.get('retry-after');
      throw error;
    }

    const result = await response.json();
    health.successes++;
    health.lastError = null;
    return result;
  } catch (error) {
    health.errors++;
    health.lastError = error.message;

    if (error.status === 429) {
      const seconds = Math.max(10, Number(error.retryAfter || 60));
      health.rateLimitedUntil = Date.now() + seconds * 1000;
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function pitchGet(path) {
  if (!CFG.pitchKey) throw new Error('PITCHAPI_API_KEY tanımlı değil');

  return requestJson(
    `${CFG.pitchUrl}${path}`,
    { 'X-API-KEY': CFG.pitchKey },
    'pitchapi'
  );
}

async function loadPitchFixtures() {
  const matches = [];

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + offset);

    try {
      const payload = await pitchGet(
        `/v1/date/${isoDate(date)}?status=all`
      );

      for (const item of unwrap(payload)) {
        const match = normalizeMatch(item, 'pitchapi');
        if (match) matches.push(match);
      }
    } catch (error) {
      console.error('PitchAPI fikstür:', error.message);
    }
  }

  state.sources.pitchapi = matches.length ? 'ok' : 'error';
  return matches;
}

/*
 * GoalAPI / SportAPI URL değişkenlerine gerçek maç listesi endpoint'i
 * girilmelidir. Sağlayıcıya özel URL ve kimlik doğrulama farklı olabilir.
 * Bu fonksiyon genel JSON yanıtlarını okuyacak şekilde tasarlanmıştır.
 */
async function loadFallback(source, url, key) {
  if (!url || !key) {
    state.sources[source] = 'not_configured';
    return [];
  }

  try {
    const payload = await requestJson(
      url,
      {
        'X-API-KEY': key,
        Authorization: `Bearer ${key}`
      },
      source
    );

    const matches = unwrap(payload)
      .map(item => normalizeMatch(item, source))
      .filter(Boolean);

    state.sources[source] = matches.length ? 'ok' : 'empty';
    return matches;
  } catch (error) {
    state.sources[source] = 'error';
    console.error(`${source}:`, error.message);
    return [];
  }
}

function mergeMatches(list) {
  const map = new Map();

  for (const incoming of list) {
    const key = `${incoming.home.toLowerCase()}|${incoming.away.toLowerCase()}|${String(incoming.kickoff || '').slice(0, 10)}`;

    const old = map.get(key);

    if (!old) {
      map.set(key, incoming);
      continue;
    }

    // PitchAPI verisi varsa ana kayıt olarak korunur.
    const preferred = incoming.source === 'pitchapi' ? incoming : old;
    const other = preferred === incoming ? old : incoming;

    map.set(key, {
      ...other,
      ...preferred,
      stats: preferred.stats || other.stats,
      firstHalfPrediction:
        preferred.firstHalfPrediction || other.firstHalfPrediction,
      remainingMatchPrediction:
        preferred.remainingMatchPrediction || other.remainingMatchPrediction
    });
  }

  return [...map.values()];
}

function visibleMatch(match) {
  return !['finished', 'postponed'].includes(match.status);
}

async function refreshMatches() {
  if (state.refreshing) return;
  state.refreshing = true;

  try {
    const [pitch, goal, sport] = await Promise.all([
      loadPitchFixtures(),
      loadFallback('goalapi', CFG.goalUrl, CFG.goalKey),
      loadFallback('sportapi', CFG.sportUrl, CFG.sportKey)
    ]);

    const oldById = new Map(state.matches.map(m => [m.id, m]));

    const merged = mergeMatches([...pitch, ...goal, ...sport]);

    state.matches = merged
      .filter(visibleMatch)
      .map(match => {
        const old = oldById.get(match.id);
        return old ? {
          ...old,
          ...match,
          stats: match.stats || old.stats,
          firstHalfPrediction: old.firstHalfPrediction,
          remainingMatchPrediction: old.remainingMatchPrediction
        } : match;
      });

    state.lastRefresh = new Date().toISOString();
    state.lastError = null;
    console.log(`Maç listesi yenilendi: ${state.matches.length}`);
  } catch (error) {
    state.lastError = error.message;
    console.error('Fikstür yenileme hatası:', error.message);
  } finally {
    state.refreshing = false;
  }
}

/* ---------- CANLI DURUM VE İSTATİSTİK OKUMA ---------- */

function statName(item) {
  return String(
    item.type || item.name || item.key || item.label || ''
  ).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sideValue(item, side) {
  const direct = side === 'home'
    ? item.home ?? item.home_value ?? item.homeValue
    : item.away ?? item.away_value ?? item.awayValue;

  if (direct !== undefined) return number(direct);

  const values = item.values || item.value || {};
  return number(values[side] ?? values[side === 'home' ? '1' : '2']);
}

function findStat(items, aliases) {
  for (const item of items) {
    const name = statName(item);

    if (aliases.some(alias => name.includes(alias))) {
      const home = sideValue(item, 'home');
      const away = sideValue(item, 'away');

      if (home !== null || away !== null) {
        return { home: home ?? 0, away: away ?? 0 };
      }
    }
  }

  return null;
}

function extractStats(payload) {
  const root =
    payload?.data?.match ||
    payload?.data?.fixture ||
    payload?.match ||
    payload?.fixture ||
    payload?.data ||
    payload;

  const candidates = [
    root?.statistics,
    root?.stats,
    root?.team_stats,
    root?.team_statistics,
    root?.match?.statistics,
    root?.fixture?.statistics
  ];

  let items = candidates.find(Array.isArray);

  if (!items && root && typeof root === 'object') {
    // Nesne biçimi: { home: {...}, away: {...} }
    const home = root.home || root.teams?.home;
    const away = root.away || root.teams?.away;

    if (home || away) {
      items = [];
      const keys = new Set([
        ...Object.keys(home || {}),
        ...Object.keys(away || {})
      ]);

      for (const key of keys) {
        items.push({
          name: key,
          home: home?.[key],
          away: away?.[key]
        });
      }
    }
  }

  if (!Array.isArray(items)) return null;

  const stats = {
    shots: findStat(items, ['totalshots', 'shots']),
    shotsOnTarget: findStat(items, ['shotsontarget', 'ontarget']),
    corners: findStat(items, ['corner']),
    attacks: findStat(items, ['attacks']),
    dangerousAttacks: findStat(items, ['dangerousattacks']),
    possession: findStat(items, ['possession'])
  };

  stats.available = Boolean(
    stats.shots ||
    stats.shotsOnTarget ||
    stats.corners ||
    stats.attacks ||
    stats.dangerousAttacks
  );

  return stats.available ? stats : null;
}

function applyLiveSnapshot(match, payload) {
  const root =
    payload?.data?.match ||
    payload?.data?.fixture ||
    payload?.match ||
    payload?.fixture ||
    payload?.data ||
    payload;

  const rawStatus = first(root, [
    'status', 'state', 'fixture.status'
  ]);

  const rawMinute = first(root, [
    'clock', 'minute', 'time.elapsed',
    'time.minute', 'status.elapsed'
  ]);

  const minute = minuteValue(rawMinute);

  const homeScore = number(first(root, [
    'home_score', 'score.home', 'scores.home',
    'goals.home', 'teams.home.score'
  ]));

  const awayScore = number(first(root, [
    'away_score', 'score.away', 'scores.away',
    'goals.away', 'teams.away.score'
  ]));

  const oldHome = match.homeScore;
  const oldAway = match.awayScore;

  if (minute !== null) match.minute = minute;
  if (homeScore !== null) match.homeScore = homeScore;
  if (awayScore !== null) match.awayScore = awayScore;

  if (rawStatus !== null) {
    match.status = normalizeStatus(rawStatus, match.minute);
  } else if (match.minute !== null && match.minute > 0) {
    match.status = 'live';
  }

  const scoreChanged =
    oldHome !== match.homeScore ||
    oldAway !== match.awayScore;

  if (scoreChanged) {
    match.goalDetected = true;
    match.lastGoalDetectedAt = new Date().toISOString();
  } else {
    match.goalDetected = false;
  }

  return { root, scoreChanged };
}

async function fetchLiveData(match) {
  if (!match.sourceId || match.source !== 'pitchapi') return null;

  const cached = liveCache.get(match.id);

  if (cached && Date.now() - cached.time < CFG.livePollMs) {
    return cached.value;
  }

  const payload = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.sourceId)}/live`
  );

  const change = applyLiveSnapshot(match, payload);
  let stats = extractStats(payload);

  // İstatistikler canlı snapshot içinde yoksa stats endpoint'i denenir.
  if (!stats) {
    try {
      const statsPayload = await pitchGet(
        `/v1/matches/${encodeURIComponent(match.sourceId)}/stats`
      );
      stats = extractStats(statsPayload);
    } catch (error) {
      console.error('Stats endpoint:', error.message);
    }
  }

  const result = {
    stats,
    scoreChanged: change.scoreChanged
  };

  liveCache.set(match.id, {
    time: Date.now(),
    value: result
  });

  return result;
}

/* ---------- TAHMİN MOTORU ---------- */

function total(stat) {
  return stat ? (stat.home || 0) + (stat.away || 0) : 0;
}

function probabilityResult(value, reason, confidence) {
  if (value === null) {
    return {
      status: 'insufficient_data',
      olur: null,
      olmaz: null,
      confidence: 0,
      reason
    };
  }

  const olur = Math.round(Math.max(1, Math.min(99, value)));

  return {
    status: 'calculated',
    olur,
    olmaz: 100 - olur,
    confidence,
    reason,
    updatedAt: new Date().toISOString()
  };
}

function matchPhase(match) {
  const s = statusText(match.status);

  if (match.status === 'finished' || /finished|full.?time|\bft\b/.test(s)) {
    return 'finished';
  }

  if (match.status === 'halftime' || /\bht\b|half.?time/.test(s)) {
    return 'halftime';
  }

  if (match.status === 'extra_time' || /extra.?time/.test(s)) {
    return 'extra_time';
  }

  if (match.minute !== null && match.minute >= 60) {
    return 'second_half';
  }

  return 'first_half';
}

function calculateProbability(match, stats, horizon) {
  if (!stats?.available || match.minute === null) return null;

  const phase = matchPhase(match);

  if (horizon === 'firstHalf' &&
      ['halftime', 'second_half', 'extra_time', 'finished'].includes(phase)) {
    return null;
  }

  if (phase === 'finished') return null;

  let endMinute;

  if (horizon === 'firstHalf') {
    // 45+ uzatmalarına izin verir. HT sinyali gelmeden erken kapatmaz.
    endMinute = Number(process.env.FIRST_HALF_END_MINUTE || 50);
  } else {
    endMinute = phase === 'extra_time'
      ? CFG.extraTimeEnd
      : CFG.normalMatchEnd;
  }

  const remaining = Math.max(0, endMinute - match.minute);
  if (remaining <= 0) return null;

  const shots = total(stats.shots);
  const target = total(stats.shotsOnTarget);
  const corners = total(stats.corners);
  const attacks = total(stats.attacks);
  const dangerous = total(stats.dangerousAttacks);

  const availableFields = [
    stats.shots,
    stats.shotsOnTarget,
    stats.corners,
    stats.attacks,
    stats.dangerousAttacks
  ].filter(Boolean).length;

  if (availableFields < 2) return null;

  /*
   * Bu bir başlangıç heuristiğidir; doğrulanmış makine öğrenmesi
   * modeli değildir. Canlı istatistiklerle her güncellemede hesaplanır.
   */
  const pressure =
    Math.min(shots, 35) * 0.045 +
    Math.min(target, 18) * 0.15 +
    Math.min(corners, 18) * 0.07 +
    Math.min(dangerous, 120) * 0.0035 +
    Math.min(attacks, 200) * 0.002;

  const elapsed = Math.max(1, match.minute);
  const pressurePerMinute = pressure / elapsed;

  const scoreTotal =
    (match.homeScore || 0) + (match.awayScore || 0);

  const scoreFactor = scoreTotal === 0 ? 1.05 : 0.98;
  const timeFactor = Math.min(1.4, remaining / 45);

  const rate = Math.max(
    0.002,
    Math.min(0.045, pressurePerMinute * 0.16)
  );

  const probability = (
    1 - Math.exp(-rate * remaining * scoreFactor * timeFactor)
  ) * 100;

  return {
    value: Math.max(1, Math.min(95, probability)),
    confidence: availableFields >= 4 ? 65 : 45
  };
}

function buildPredictions(match) {
  const first = calculateProbability(
    match, match.stats, 'firstHalf'
  );

  const remaining = calculateProbability(
    match, match.stats, 'remainingMatch'
  );

  return {
    firstHalf: probabilityResult(
      first?.value ?? null,
      first ? 'İlk yarının kalan süresi' :
        'İlk yarı tamamlandı veya yeterli veri yok',
      first?.confidence || 0
    ),

    remainingMatch: probabilityResult(
      remaining?.value ?? null,
      remaining ? 'Maçın kalan süresi' :
        'Yeterli canlı veri yok veya maç tamamlandı',
      remaining?.confidence || 0
    )
  };
}

function saveHistory(match, reason) {
  const history = predictionHistory.get(match.id) || [];

  history.push({
    minute: match.minute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    goalDetected: match.goalDetected,
    reason,
    firstHalfPrediction: match.firstHalfPrediction,
    remainingMatchPrediction: match.remainingMatchPrediction,
    timestamp: new Date().toISOString()
  });

  if (history.length > 200) history.shift();
  predictionHistory.set(match.id, history);
}

function processPrediction(match, scoreChanged) {
  if (match.status === 'finished' || match.status === 'postponed') {
    match.firstHalfPrediction = {
      status: 'closed',
      olur: null,
      olmaz: null,
      reason: 'Maç tamamlandı'
    };

    match.remainingMatchPrediction = {
      status: 'closed',
      olur: null,
      olmaz: null,
      reason: 'Maç tamamlandı'
    };

    saveHistory(match, 'match_finished');
    return;
  }

  const phase = matchPhase(match);
  const predictions = buildPredictions(match);

  if (phase === 'halftime' || phase === 'second_half' || phase === 'extra_time') {
    match.firstHalfPrediction = {
      status: 'closed',
      olur: null,
      olmaz: null,
      reason: 'İlk yarı tamamlandı'
    };
  } else {
    match.firstHalfPrediction = predictions.firstHalf;
  }

  match.remainingMatchPrediction = predictions.remainingMatch;

  saveHistory(
    match,
    scoreChanged ? 'goal_score_changed_recalculated' : 'live_update'
  );

  match.updatedAt = new Date().toISOString();
}

/* ---------- CANLI MAÇ İŞLEME ---------- */

async function processLiveMatches() {
  const candidates = state.matches.filter(match => {
    if (match.source !== 'pitchapi') return false;

    if (['finished', 'postponed'].includes(match.status)) return false;

    if (['live', 'halftime', 'extra_time'].includes(match.status)) {
      return true;
    }

    if (match.status === 'scheduled' && match.kickoff) {
      const kickoff = new Date(match.kickoff).getTime();
      return Number.isFinite(kickoff) &&
        kickoff <= Date.now() + 5 * 60 * 1000 &&
        kickoff >= Date.now() - 4 * 60 * 60 * 1000;
    }

    return false;
  });

  if (!candidates.length) {
    state.lastLivePoll = new Date().toISOString();
    return;
  }

  const start = state.liveCursor % candidates.length;
  const selected = [];

  for (let i = 0; i < Math.min(CFG.maxLivePerCycle, candidates.length); i++) {
    selected.push(candidates[(start + i) % candidates.length]);
  }

  state.liveCursor = (start + selected.length) % candidates.length;

  for (const match of selected) {
    try {
      const result = await fetchLiveData(match);

      if (result?.stats) match.stats = result.stats;

      // Skor değişmişse geçmiş gol yeni tahminin sonucu sayılmaz.
      // Aynı maç için gelecek süre yeniden hesaplanır.
      processPrediction(match, Boolean(result?.scoreChanged));
    } catch (error) {
      console.error(`Canlı maç ${match.id}:`, error.message);
    }
  }

  state.lastLivePoll = new Date().toISOString();

  state.matches = state.matches.filter(match =>
    !['finished', 'postponed'].includes(match.status)
  );
}

/* ---------- API ÇIKTILARI ---------- */

function publicMatch(match) {
  return {
    ...match,
    firstHalf: match.firstHalfPrediction,
    remainingMatch: match.remainingMatchPrediction
  };
}

function matchList() {
  return state.matches.filter(match =>
    !['finished', 'postponed'].includes(match.status)
  ).map(publicMatch);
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
    status: 'healthy',
    lastRefresh: state.lastRefresh,
    matches: state.matches.length
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    service: 'Goal Radar'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: state.sources,
    configured: {
      pitchapi: Boolean(CFG.pitchKey),
      goalapi: Boolean(CFG.goalKey && CFG.goalUrl),
      sportapi: Boolean(CFG.sportKey && CFG.sportUrl)
    },
    apiHealth: state.apiHealth
  });
});

app.get('/api/system/status', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    total: state.matches.length,
    live: state.matches.filter(m =>
      ['live', 'extra_time'].includes(m.status)
    ).length,
    halftime: state.matches.filter(m => m.status === 'halftime').length,
    lastRefresh: state.lastRefresh,
    lastLivePoll: state.lastLivePoll,
    lastError: state.lastError,
    refreshing: state.refreshing
  });
});

app.get('/api/matches', (req, res) => {
  const matches = matchList();

  res.json({
    success: true,
    total: matches.length,
    total_matches: matches.length,
    live: matches.filter(m =>
      ['live', 'extra_time'].includes(m.status)
    ).length,
    matches
  });
});

app.get('/api/matches/today', (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  const matches = matchList().filter(match =>
    String(match.kickoff || '').slice(0, 10) === today
  );

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get('/api/analysis', (req, res) => {
  const matches = matchList();

  res.json({
    success: true,
    total: matches.length,
    matches: matches.map(match => ({
      ...match,
      firstHalfPrediction: match.firstHalfPrediction,
      remainingMatchPrediction: match.remainingMatchPrediction
    }))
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

/* ---------- BAŞLAT ---------- */

async function start() {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Goal Radar backend ${PORT} portunda çalışıyor.`);
  });

  await refreshMatches();
  await processLiveMatches();

  setInterval(refreshMatches, CFG.refreshMs);
  setInterval(processLiveMatches, CFG.livePollMs);
}

start().catch(error => {
  console.error('Başlatma hatası:', error);
  process.exit(1);
});
