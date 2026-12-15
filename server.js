'use strict';

/*
 * GOAL RADAR BACKEND
 * Node.js 20+
 *
 * Primary: PitchAPI
 * Secondary: GoalAPI (GOAL_API_URL ile yapılandırılır)
 * Fallback: SportAPI
 *
 * Tahminler istatistik tabanlı sezgisel hesaplamadır;
 * doğrulanmış makine öğrenmesi tahmini değildir.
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

  goalUrl: (process.env.GOAL_API_URL || '').replace(/\/+$/, ''),
  goalKey: process.env.GOAL_API_KEY || '',
  goalHeader: process.env.GOAL_API_HEADER || 'X-API-KEY',

  sportUrl: (process.env.SPORTAPI_URL || 'https://sportapi.ai/api').replace(/\/+$/, ''),
  sportKey: process.env.SPORTAPI_KEY || '',

  refreshMs: Math.max(120000, Number(process.env.REFRESH_INTERVAL_MS || 120000)),
  livePollMs: Math.max(10000, Number(process.env.LIVE_POLL_MS || 15000)),
  statsPollMs: Math.max(30000, Number(process.env.STATS_POLL_MS || 60000)),
  timeoutMs: 15000,
  maxLivePerCycle: 20
};

const state = {
  matches: [],
  lastRefresh: null,
  lastLivePoll: null,
  lastError: null,
  refreshing: false,
  pollingLive: false,
  apiHealth: {},
  sources: {},
  liveCursor: 0
};

const liveCache = new Map();
const statsCache = new Map();

/* ---------------- HELPERS ---------------- */

function now() {
  return new Date().toISOString();
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    value = value.replace('%', '').replace(',', '.').trim();
  }
  const n = Number(value);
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

function asText(value) {
  if (value && typeof value === 'object') {
    return [
      value.short, value.code, value.name, value.type,
      value.description, value.state, value.long
    ].filter(Boolean).join(' ');
  }
  return String(value ?? '');
}

function normalizedText(value) {
  return asText(value).toLowerCase().trim();
}

function parseClock(value) {
  if (value === null || value === undefined) {
    return { minute: null, baseMinute: null, extraMinute: 0 };
  }

  if (typeof value === 'object') {
    const base = num(value.elapsed ?? value.minute ?? value.value);
    const extra = num(value.extra ?? value.added ?? value.stoppage) || 0;
    return {
      minute: base === null ? null : base + extra,
      baseMinute: base,
      extraMinute: extra
    };
  }

  const match = String(value).match(/(\d+)\s*(?:\+\s*(\d+))?/);
  if (match) {
    const base = Number(match[1]);
    const extra = Number(match[2] || 0);
    return {
      minute: base + extra,
      baseMinute: base,
      extraMinute: extra
    };
  }

  const n = num(value);
  return { minute: n, baseMinute: n, extraMinute: 0 };
}

function dateString(date) {
  return date.toISOString().slice(0, 10);
}

function unwrap(payload) {
  let data = payload;

  for (let i = 0; i < 7; i++) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];

    if (Array.isArray(data.data)) return data.data;
    if (data.data && typeof data.data === 'object') {
      data = data.data;
      continue;
    }

    const next = data.matches ?? data.fixtures ?? data.results ??
      data.response ?? data.events;

    if (next !== undefined) {
      data = next;
      continue;
    }

    break;
  }

  return Array.isArray(data) ? data : [];
}

function healthFor(source) {
  if (!state.apiHealth[source]) {
    state.apiHealth[source] = {
      successes: 0,
      errors: 0,
      rateLimitedUntil: 0,
      lastError: null,
      lastSuccess: null
    };
  }
  return state.apiHealth[source];
}

/* ---------------- HTTP ---------------- */

async function requestJson(url, headers = {}, source = 'unknown') {
  const health = healthFor(source);

  if (health.rateLimitedUntil > Date.now()) {
    const error = new Error(`${source}: kota bekleme süresinde`);
    error.status = 429;
    throw error;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CFG.timeoutMs);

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

    if (!response.ok) {
      const error = new Error(`${source} HTTP ${response.status}`);
      error.status = response.status;
      error.retryAfter = response.headers.get('retry-after');
      throw error;
    }

    const result = await response.json();

    health.successes++;
    health.lastSuccess = now();
    health.lastError = null;

    return result;
  } catch (error) {
    health.errors++;
    health.lastError = error.message;

    if (error.status === 429) {
      const retry = Number(error.retryAfter);
      const seconds = Number.isFinite(retry) && retry > 0 ? retry : 60;
      health.rateLimitedUntil = Date.now() + Math.max(10, seconds) * 1000;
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

/* ---------------- STATUS ---------------- */

function getPeriod(raw) {
  const period = normalizedText(first(raw, [
    'period', 'time.period', 'clock.period',
    'fixture.period', 'status.period', 'current_period',
    'period_name'
  ]));

  const status = normalizedText(first(raw, [
    'status', 'state', 'fixture.status',
    'match_status', 'short_status'
  ]));

  const combined = `${period} ${status}`;

  if (/half.?time|\bht\b|break/.test(combined)) return 'halftime';
  if (/first.?half|\b1h\b|period.?1/.test(combined)) return 'first_half';
  if (/second.?half|\b2h\b|period.?2/.test(combined)) return 'second_half';
  if (/extra.?time|extra.?period|overtime|\baet\b/.test(combined)) return 'extra_time';
  if (/penalt|\bpens\b/.test(combined)) return 'penalties';
  if (/full.?time|\bft\b|finished|ended|complete/.test(combined)) return 'finished';

  return 'unknown';
}

function normalizeStatus(rawStatus, minute, period) {
  const s = normalizedText(rawStatus);

  if (/cancel|postpon|abandon|suspend|void/.test(s)) return 'postponed';
  if (period === 'finished' || /finished|full.?time|\bft\b|ended|complete/.test(s)) {
    return 'finished';
  }
  if (period === 'halftime' || /\bht\b|half.?time|break/.test(s)) return 'halftime';
  if (period === 'extra_time' || period === 'penalties') return 'extra_time';

  if (
    period === 'first_half' ||
    period === 'second_half' ||
    /live|in.?play|playing|\b1h\b|\b2h\b/.test(s)
  ) return 'live';

  if (minute !== null && minute > 0 && /live|playing|started/.test(s)) return 'live';

  return 'scheduled';
}

/* ---------------- MATCH NORMALIZATION ---------------- */

function teamName(raw, side) {
  const paths = side === 'home'
    ? [
        'home.name', 'home_team.name', 'homeTeam.name',
        'teams.home.name', 'localteam.name',
        'home_team', 'homeTeam', 'home', 'home_name'
      ]
    : [
        'away.name', 'away_team.name', 'awayTeam.name',
        'teams.away.name', 'visitorteam.name',
        'away_team', 'awayTeam', 'away', 'away_name'
      ];

  const value = first(raw, paths);
  if (value && typeof value === 'object') {
    return value.name || value.short_name || value.display_name || null;
  }
  return value == null ? null : String(value);
}

function normalizeMatch(raw, source) {
  if (!raw || typeof raw !== 'object') return null;

  const home = teamName(raw, 'home');
  const away = teamName(raw, 'away');

  const id = first(raw, [
    'id', 'match_id', 'fixture_id', 'fixture.id',
    'event_id', 'game_id'
  ]);

  if (!id || !home || !away) return null;

  const clock = parseClock(first(raw, [
    'minute', 'clock', 'time.elapsed',
    'status.elapsed', 'fixture.status.elapsed',
    'time.minute', 'elapsed'
  ]));

  const period = getPeriod(raw);
  const rawStatus = first(raw, [
    'status', 'state', 'fixture.status',
    'match_status', 'short_status'
  ]);

  const homeScore = num(first(raw, [
    'home_score', 'homeScore', 'scores.home',
    'score.home', 'goals.home', 'teams.home.score',
    'result.home'
  ]));

  const awayScore = num(first(raw, [
    'away_score', 'awayScore', 'scores.away',
    'score.away', 'goals.away', 'teams.away.score',
    'result.away'
  ]));

  const leagueValue = first(raw, [
    'league.name', 'competition.name', 'tournament.name',
    'league_name', 'competition_name', 'league'
  ]);

  const countryValue = first(raw, [
    'league.country', 'competition.country',
    'country.name', 'league_country', 'country'
  ]);

  const kickoff = first(raw, [
    'kickoff', 'kickoff_at', 'starting_at',
    'date', 'fixture.date', 'match_date',
    'datetime', 'kickoff_utc', 'time_utc'
  ]);

  return {
    id: `${source}:${String(id)}`,
    sourceId: String(id),
    source,
    home: String(home),
    away: String(away),
    league: typeof leagueValue === 'object'
      ? (leagueValue.name || 'Bilinmeyen Lig')
      : (leagueValue || 'Bilinmeyen Lig'),
    country: typeof countryValue === 'object'
      ? (countryValue.name || '')
      : (countryValue || ''),
    kickoff: kickoff ? String(kickoff) : null,
    status: normalizeStatus(rawStatus, clock.minute, period),
    period,
    minute: clock.minute,
    baseMinute: clock.baseMinute,
    extraMinute: clock.extraMinute,
    homeScore,
    awayScore,
    stats: null,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    goalDetected: false,
    updatedAt: now()
  };
}

/* ---------------- SOURCES: FIXTURES ---------------- */

async function loadPitchFixtures() {
  const matches = [];

  if (!CFG.pitchKey) {
    state.sources.pitchapi = 'not_configured';
    return matches;
  }

  let successfulDays = 0;

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + offset);

    try {
      const payload = await pitchGet(
        `/v1/date/${dateString(date)}?status=all`
      );

      successfulDays++;

      for (const item of unwrap(payload)) {
        const match = normalizeMatch(item, 'pitchapi');
        if (match) matches.push(match);
      }
    } catch (error) {
      console.error('PitchAPI fikstür:', error.message);
    }
  }

  state.sources.pitchapi = successfulDays ? 'ok' : 'error';
  return matches;
}

async function loadSportFixtures() {
  const matches = [];

  if (!CFG.sportKey) {
    state.sources.sportapi = 'not_configured';
    return matches;
  }

  let successfulDays = 0;

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + offset);

    try {
      const payload = await requestJson(
        `${CFG.sportUrl}/fixtures/date/${dateString(date)}`,
        { 'X-Api-Key': CFG.sportKey },
        'sportapi'
      );

      successfulDays++;

      for (const item of unwrap(payload)) {
        const match = normalizeMatch(item, 'sportapi');
        if (match) matches.push(match);
      }
    } catch (error) {
      console.error('SportAPI fikstür:', error.message);
    }
  }

  state.sources.sportapi = successfulDays ? 'ok' : 'error';
  return matches;
}

/*
 * GoalAPI sağlayıcısı henüz kesin olarak tanımlanmadığı için
 * GOAL_API_URL tam bir GET fikstür adresi olmalıdır.
 * Örnek: sağlayıcının kendi dokümanındaki tarihli maç endpoint'i.
 */
async function loadGoalFixtures() {
  if (!CFG.goalKey || !CFG.goalUrl) {
    state.sources.goalapi = 'not_configured';
    return [];
  }

  try {
    const payload = await requestJson(
      CFG.goalUrl,
      { [CFG.goalHeader]: CFG.goalKey },
      'goalapi'
    );

    const matches = unwrap(payload)
      .map(item => normalizeMatch(item, 'goalapi'))
      .filter(Boolean);

    state.sources.goalapi = matches.length ? 'ok' : 'empty';
    return matches;
  } catch (error) {
    state.sources.goalapi = 'error';
    console.error('GoalAPI:', error.message);
    return [];
  }
}

/* ---------------- MERGE ---------------- */

function matchKey(match) {
  const day = match.kickoff ? match.kickoff.slice(0, 10) : '';
  return [
    match.home.toLowerCase().replace(/\s+/g, ' ').trim(),
    match.away.toLowerCase().replace(/\s+/g, ' ').trim(),
    day
  ].join('|');
}

function sourceRank(source) {
  return source === 'pitchapi' ? 3 :
    source === 'goalapi' ? 2 :
    source === 'sportapi' ? 1 : 0;
}

function mergeMatches(list) {
  const map = new Map();

  for (const incoming of list) {
    const key = matchKey(incoming);
    const old = map.get(key);

    if (!old) {
      map.set(key, incoming);
      continue;
    }

    const preferred = sourceRank(incoming.source) > sourceRank(old.source)
      ? incoming : old;
    const other = preferred === incoming ? old : incoming;

    map.set(key, {
      ...other,
      ...preferred,
      minute: preferred.minute ?? other.minute,
      baseMinute: preferred.baseMinute ?? other.baseMinute,
      extraMinute: preferred.extraMinute ?? other.extraMinute,
      homeScore: preferred.homeScore ?? other.homeScore,
      awayScore: preferred.awayScore ?? other.awayScore,
      kickoff: preferred.kickoff ?? other.kickoff,
      stats: preferred.stats || other.stats
    });
  }

  return [...map.values()];
}

function isVisible(match) {
  return !['finished', 'postponed'].includes(match.status);
}

/* ---------------- REFRESH FIXTURES ---------------- */

async function refreshMatches() {
  if (state.refreshing) return;
  state.refreshing = true;

  try {
    const [pitch, goal, sport] = await Promise.all([
      loadPitchFixtures(),
      loadGoalFixtures(),
      loadSportFixtures()
    ]);

    const previous = new Map(
      state.matches.map(match => [matchKey(match), match])
    );

    const merged = mergeMatches([...pitch, ...goal, ...sport]);

    state.matches = merged
      .filter(isVisible)
      .map(match => {
        const old = previous.get(matchKey(match));
        if (!old) return match;

        return {
          ...old,
          ...match,
          minute: match.minute ?? old.minute,
          baseMinute: match.baseMinute ?? old.baseMinute,
          extraMinute: match.extraMinute ?? old.extraMinute,
          homeScore: match.homeScore ?? old.homeScore,
          awayScore: match.awayScore ?? old.awayScore,
          stats: match.stats || old.stats,
          firstHalfPrediction: old.firstHalfPrediction,
          remainingMatchPrediction: old.remainingMatchPrediction
        };
      });

    state.lastRefresh = now();
    state.lastError = null;

    console.log(`Maç listesi yenilendi: ${state.matches.length}`);
  } catch (error) {
    state.lastError = error.message;
    console.error('Maç yenileme:', error.message);
  } finally {
    state.refreshing = false;
  }
}

/* ---------------- STATISTICS ---------------- */

function statName(item) {
  return String(
    item.type || item.name || item.key ||
    item.label || item.stat || item.displayName || ''
  ).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sideValue(item, side) {
  const direct = side === 'home'
    ? item.home ?? item.home_value ?? item.homeValue ??
      item.team_home ?? item.value_home
    : item.away ?? item.away_value ?? item.awayValue ??
      item.team_away ?? item.value_away;

  if (direct !== undefined) return num(direct);

  const values = item.values || item.value || {};
  return num(values[side] ?? values[side === 'home' ? '1' : '2']);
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

  let items = [
    root?.statistics,
    root?.stats,
    root?.team_stats,
    root?.team_statistics,
    root?.match?.statistics,
    root?.fixture?.statistics
  ].find(Array.isArray);

  if (!items && root && typeof root === 'object') {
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

  if (!items && Array.isArray(root)) items = root;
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
    stats.shots || stats.shotsOnTarget ||
    stats.corners || stats.attacks || stats.dangerousAttacks
  );

  return stats.available ? stats : null;
}

function total(stat) {
  return stat ? (stat.home || 0) + (stat.away || 0) : 0;
}

/* ---------------- LIVE SNAPSHOT ---------------- */

function applyLiveSnapshot(match, payload) {
  const root =
    payload?.data?.match ||
    payload?.data?.fixture ||
    payload?.match ||
    payload?.fixture ||
    payload?.data ||
    payload;

  const clock = parseClock(first(root, [
    'clock', 'minute', 'time.elapsed',
    'time.minute', 'status.elapsed'
  ]));

  const period = getPeriod(root);
  const rawStatus = first(root, [
    'status', 'state', 'fixture.status', 'match_status'
  ]);

  const homeScore = num(first(root, [
    'score_home', 'home_score', 'homeScore',
    'score.home', 'scores.home', 'goals.home',
    'teams.home.score'
  ]));

  const awayScore = num(first(root, [
    'score_away', 'away_score', 'awayScore',
    'score.away', 'scores.away', 'goals.away',
    'teams.away.score'
  ]));

  const oldHome = match.homeScore;
  const oldAway = match.awayScore;

  if (clock.minute !== null) {
    match.minute = clock.minute;
    match.baseMinute = clock.baseMinute;
    match.extraMinute = clock.extraMinute;
  }

  if (homeScore !== null) match.homeScore = homeScore;
  if (awayScore !== null) match.awayScore = awayScore;

  match.period = period;
  match.status = normalizeStatus(rawStatus, match.minute, period);

  const scoreChanged =
    oldHome !== match.homeScore ||
    oldAway !== match.awayScore;

  match.goalDetected = scoreChanged;

  if (scoreChanged) {
    match.lastGoalDetectedAt = now();
    match.predictionResetAt = now();
  }

  match.updatedAt = now();

  return { scoreChanged, root };
}

async function fetchPitchLive(match) {
  const cached = liveCache.get(match.id);

  if (cached && Date.now() - cached.time < CFG.livePollMs) {
    return cached.value;
  }

  const payload = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.sourceId)}/live`
  );

  const snapshot = applyLiveSnapshot(match, payload);
  let stats = extractStats(payload);

  const statsCached = statsCache.get(match.id);

  if (!stats && (!statsCached || Date.now() - statsCached.time >= CFG.statsPollMs)) {
    try {
      const statsPayload = await pitchGet(
        `/v1/matches/${encodeURIComponent(match.sourceId)}/stats`
      );
      stats = extractStats(statsPayload);

      if (stats) {
        statsCache.set(match.id, { time: Date.now(), value: stats });
      }
    } catch (error) {
      console.error('PitchAPI stats:', error.message);
    }
  }

  if (!stats && statsCached) stats = statsCached.value;
  if (stats) match.stats = stats;

  const result = {
    scoreChanged: snapshot.scoreChanged,
    stats
  };

  liveCache.set(match.id, { time: Date.now(), value: result });
  return result;
}

async function fetchSportLiveStats(match) {
  if (!CFG.sportKey) return null;

  const cached = statsCache.get(match.id);
  if (cached && Date.now() - cached.time < CFG.statsPollMs) {
    return cached.value;
  }

  const payload = await requestJson(
    `${CFG.sportUrl}/fixtures/${encodeURIComponent(match.sourceId)}/stats`,
    { 'X-Api-Key': CFG.sportKey },
    'sportapi'
  );

  const stats = extractStats(payload);

  if (stats) {
    statsCache.set(match.id, { time: Date.now(), value: stats });
    match.stats = stats;
  }

  return stats;
}

/* ---------------- PREDICTIONS ---------------- */

function closedPrediction(reason) {
  return {
    status: 'closed',
    olur: null,
    olmaz: null,
    confidence: 0,
    reason,
    updatedAt: now()
  };
}

function insufficientPrediction(reason) {
  return {
    status: 'insufficient_data',
    olur: null,
    olmaz: null,
    confidence: 0,
    reason,
    updatedAt: now()
  };
}

function pair(value, confidence, reason) {
  if (value === null || !Number.isFinite(value)) {
    return insufficientPrediction(reason || 'Yeterli veri yok');
  }

  const olur = Math.round(Math.max(1, Math.min(99, value)));

  return {
    status: 'calculated',
    olur,
    olmaz: 100 - olur,
    confidence,
    reason,
    updatedAt: now()
  };
}

function currentPhase(match) {
  if (match.status === 'finished' || match.period === 'finished') return 'finished';
  if (match.status === 'halftime' || match.period === 'halftime') return 'halftime';
  if (match.status === 'extra_time' || match.period === 'extra_time') return 'extra_time';
  if (match.period === 'second_half') return 'second_half';
  if (match.period === 'first_half') return 'first_half';

  // 45+ uzatmasını ikinci yarı sanma.
  if (match.baseMinute === 45 && match.extraMinute > 0) return 'first_half';
  if (match.minute !== null && match.minute >= 46) return 'second_half';

  return 'first_half';
}

function calculateProbability(match, stats, horizon) {
  if (!stats?.available || match.minute === null) return null;

  const phase = currentPhase(match);

  if (phase === 'finished') return null;

  if (
    horizon === 'firstHalf' &&
    ['halftime', 'second_half', 'extra_time'].includes(phase)
  ) return null;

  let remaining;

  if (horizon === 'firstHalf') {
    const endMinute = Number(process.env.FIRST_HALF_END_MINUTE || 52);
    remaining = Math.max(0, endMinute - match.minute);
  } else {
    const endMinute = phase === 'extra_time'
      ? Number(process.env.EXTRA_TIME_END_MINUTE || 125)
      : Number(process.env.MATCH_END_MINUTE || 100);

    remaining = Math.max(0, endMinute - match.minute);
  }

  if (remaining <= 0) return null;

  const availableStats = [
    stats.shots,
    stats.shotsOnTarget,
    stats.corners,
    stats.attacks,
    stats.dangerousAttacks
  ].filter(Boolean).length;

  if (availableStats < 2) return null;

  const shots = total(stats.shots);
  const target = total(stats.shotsOnTarget);
  const corners = total(stats.corners);
  const attacks = total(stats.attacks);
  const dangerous = total(stats.dangerousAttacks);

  const pressure =
    Math.min(shots, 35) * 0.045 +
    Math.min(target, 18) * 0.15 +
    Math.min(corners, 18) * 0.07 +
    Math.min(dangerous, 120) * 0.0035 +
    Math.min(attacks, 200) * 0.002;

  const elapsed = Math.max(1, match.minute);
  const pressurePerMinute = pressure / elapsed;

  const totalGoals =
    (match.homeScore || 0) + (match.awayScore || 0);

  const scoreFactor = totalGoals === 0 ? 1.05 : 0.98;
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
    confidence: availableStats >= 4 ? 65 : 45
  };
}

function buildPredictions(match) {
  const phase = currentPhase(match);

  if (phase === 'finished') {
    return {
      firstHalf: closedPrediction('Maç tamamlandı'),
      remaining: closedPrediction('Maç tamamlandı')
    };
  }

  if (phase === 'halftime') {
    return {
      firstHalf: closedPrediction('İlk yarı tamamlandı'),
      remaining: calculatePair(match, 'remaining')
    };
  }

  if (['second_half', 'extra_time'].includes(phase)) {
    return {
      firstHalf: closedPrediction('İlk yarı tamamlandı'),
      remaining: calculatePair(match, 'remaining')
    };
  }

  return {
    firstHalf: calculatePair(match, 'firstHalf'),
    remaining: calculatePair(match, 'remaining')
  };
}

function calculatePair(match, horizon) {
  const result = calculateProbability(match, match.stats, horizon);

  if (!result) {
    return insufficientPrediction(
      match.stats
        ? 'Tahmin için yeterli istatistik veya kalan süre yok'
        : 'Canlı maç istatistikleri bekleniyor'
    );
  }

  return pair(
    result.value,
    result.confidence,
    'Canlı maç istatistikleri ve kalan süreye dayalı tahmin'
  );
}

function updatePredictions(match) {
  const predictions = buildPredictions(match);

  match.firstHalfPrediction = predictions.firstHalf;
  match.remainingMatchPrediction = predictions.remaining;

  // Eski Android sürümlerinde farklı alan adları kullanılmış olabilir.
  match.firstHalf = predictions.firstHalf;
  match.remaining = predictions.remaining;

  match.updatedAt = now();
}

/* ---------------- LIVE POLLING LOOP ---------------- */

async function pollLiveMatches() {
  if (state.pollingLive) return;
  state.pollingLive = true;

  try {
    const live = state.matches.filter(match =>
      ['live', 'halftime', 'extra_time'].includes(match.status) &&
      match.status !== 'finished'
    );

    if (!live.length) {
      state.lastLivePoll = now();
      return;
    }

    const start = state.liveCursor % live.length;
    const batch = [];

    for (let i = 0; i < Math.min(CFG.maxLivePerCycle, live.length); i++) {
      batch.push(live[(start + i) % live.length]);
    }

    state.liveCursor = (start + batch.length) % live.length;

    for (const match of batch) {
      try {
        if (match.source === 'pitchapi') {
          await fetchPitchLive(match);
        } else if (match.source === 'sportapi') {
          await fetchSportLiveStats(match);
        }

        updatePredictions(match);

        if (match.status === 'finished') {
          match.firstHalfPrediction = closedPrediction('Maç tamamlandı');
          match.remainingMatchPrediction = closedPrediction('Maç tamamlandı');
        }
      } catch (error) {
        console.error(`Canlı veri ${match.home} - ${match.away}:`, error.message);
      }
    }

    state.lastLivePoll = now();

    // Biten maçları canlı listeden çıkar.
    state.matches = state.matches.filter(match => match.status !== 'finished');
  } finally {
    state.pollingLive = false;
  }
}

/* ---------------- RESPONSE FORMAT ---------------- */

function publicMatch(match) {
  return {
    ...match,

    // Türkçe alan adları: eski istemciler için.
    ev_sahibi: match.home,
    deplasman: match.away,
    lig: match.league,
    dakika: match.minute,
    durum: match.status,
    ev_sahibi_skor: match.homeScore,
    deplasman_skor: match.awayScore,
    ilk_yari_tahmini: match.firstHalfPrediction,
    kalan_mac_tahmini: match.remainingMatchPrediction,

    // İngilizce alan adları.
    firstHalfPrediction: match.firstHalfPrediction,
    remainingMatchPrediction: match.remainingMatchPrediction
  };
}

function matchesResponse(list) {
  const data = list.map(publicMatch);

  return {
    success: true,
    başarı: true,
    total: data.length,
    total_matches: data.length,
    total_live: data.filter(m => m.status === 'live').length,
    matches: data,
    maçlar: data,
    lastRefresh: state.lastRefresh
  };
}

/* ---------------- ROUTES ---------------- */

app.get('/', (req, res) => {
  res.json({
    success: true,
    başarı: true,
    name: 'Goal Radar',
    version: '6.0.0',
    status: 'active',
    message: 'Goal Radar backend çalışıyor',
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/sources',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    service: 'Goal Radar',
    lastRefresh: state.lastRefresh,
    lastLivePoll: state.lastLivePoll,
    matches: state.matches.length,
    live: state.matches.filter(m => m.status === 'live').length,
    lastError: state.lastError
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    provider: 'Goal Radar backend',
    pitchapi: state.sources.pitchapi || 'unknown',
    goalapi: state.sources.goalapi || 'unknown',
    sportapi: state.sources.sportapi || 'unknown'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: state.sources,
    configured: {
      pitchapi: Boolean(CFG.pitchKey),
      goalapi: Boolean(CFG.goalKey && CFG.goalUrl),
      sportapi: Boolean(CFG.sportKey)
    },
    apiHealth: state.apiHealth,
    lastRefresh: state.lastRefresh,
    lastLivePoll: state.lastLivePoll
  });
});

app.get('/api/matches', (req, res) => {
  res.json(matchesResponse(state.matches));
});

app.get('/api/matches/today', (req, res) => {
  const today = dateString(new Date());

  const matches = state.matches.filter(match =>
    !match.kickoff || match.kickoff.slice(0, 10) === today
  );

  res.json(matchesResponse(matches));
});

app.get('/api/analysis', (req, res) => {
  const matches = state.matches.map(match => {
    const output = publicMatch(match);

    return {
      ...output,
      analysis: {
        firstHalf: match.firstHalfPrediction,
        remaining: match.remainingMatchPrediction,
        statsAvailable: Boolean(match.stats?.available),
        phase: currentPhase(match)
      }
    };
  });

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get('/api/matches/:id', (req, res) => {
  const match = state.matches.find(item =>
    item.id === req.params.id ||
    item.sourceId === req.params.id
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı'
    });
  }

  res.json({
    success: true,
    match: publicMatch(match)
  });
});

app.post('/api/refresh', async (req, res) => {
  await refreshMatches();
  res.json({
    success: true,
    total: state.matches.length,
    lastRefresh: state.lastRefresh
  });
});

/* ---------------- SIMPLE DASHBOARD ---------------- */

app.get('/dashboard', (req, res) => {
  const liveCount = state.matches.filter(m => m.status === 'live').length;

  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial,sans-serif;background:#101827;color:#f5f7fb;margin:0;padding:20px}
h1{margin-bottom:4px}
small{color:#9ca9bd}
.card{background:#1b293d;border-radius:12px;padding:15px;margin:12px 0}
.good{color:#55dc87}.bad{color:#ff6b6b}
.row{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
</style>
</head>
<body>
<h1>GOAL RADAR</h1>
<small>Canlı maç takip paneli</small>
<div class="card">
<div class="row"><span>Toplam maç</span><b>${state.matches.length}</b></div>
<div class="row"><span>Canlı maç</span><b class="good">${liveCount}</b></div>
<div class="row"><span>Son yenileme</span><b>${state.lastRefresh || 'Henüz yok'}</b></div>
<div class="row"><span>Son canlı kontrol</span><b>${state.lastLivePoll || 'Henüz yok'}</b></div>
</div>
<div id="matches"></div>
<script>
async function load(){
 try{
  const r=await fetch('/api/matches');
  const j=await r.json();
  document.getElementById('matches').innerHTML=(j.matches||[]).slice(0,100).map(m=>
   '<div class="card"><b>'+m.home+' - '+m.away+'</b>'+
   '<div>'+m.league+' | '+(m.minute??'-')+"' | "+m.status+'</div>'+
   '<div>Skor: '+(m.homeScore??'-')+' - '+(m.awayScore??'-')+'</div>'+
   '<div class="good">İlk yarı OLUR: '+(m.firstHalfPrediction?.olur??'-')+'%</div>'+
   '<div class="bad">İlk yarı OLMAZ: '+(m.firstHalfPrediction?.olmaz??'-')+'%</div>'+
   '<div class="good">Kalan maç OLUR: '+(m.remainingMatchPrediction?.olur??'-')+'%</div>'+
   '<div class="bad">Kalan maç OLMAZ: '+(m.remainingMatchPrediction?.olmaz??'-')+'%</div></div>'
  ).join('');
 }catch(e){}
}
load();setInterval(load,15000);
</script>
</body>
</html>`);
});

/* ---------------- START ---------------- */

app.use((err, req, res, next) => {
  console.error('Sunucu hatası:', err.message);
  res.status(500).json({
    success: false,
    message: 'Sunucu hatası'
  });
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`Goal Radar 6.0.0 ${PORT} portunda çalışıyor.`);
  console.log('HTTP sunucusu hazır.');

  await refreshMatches();
  await pollLiveMatches();

  setInterval(refreshMatches, CFG.refreshMs);
  setInterval(pollLiveMatches, CFG.livePollMs);
});
