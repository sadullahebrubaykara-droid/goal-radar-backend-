
'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORT_BASE = 'https://sportapi.ai/api';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const REFRESH_INTERVAL = Math.max(60000, Number(process.env.REFRESH_INTERVAL || 120000));
const ENRICH_INTERVAL = Math.max(60000, Number(process.env.ENRICH_INTERVAL || 120000));
const ENRICH_BATCH_SIZE = Math.max(1, Math.min(3, Number(process.env.ENRICH_BATCH_SIZE || 1)));
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;
const REQUEST_TIMEOUT = 15000;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;
let goalCooldownUntil = 0;
let sportCooldownUntil = 0;

const nowIso = () => new Date().toISOString();

function dateInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function clean(v) {
  return String(v ?? '')
    .toLocaleLowerCase('en')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function first(obj, paths, fallback = null) {
  for (const path of paths) {
    let v = obj;
    for (const part of path.split('.')) {
      v = v == null ? undefined : v[part];
    }
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return fallback;
}

function listFrom(payload) {
  if (Array.isArray(payload)) return payload;

  const paths = [
    'data',
    'fixtures',
    'results',
    'response',
    'items',
    'matches'
  ];

  for (const k of paths) {
    if (Array.isArray(payload?.[k])) return payload[k];
  }

  if (payload?.data && typeof payload.data === 'object') {
    return listFrom(payload.data);
  }

  return [];
}

function numeric(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : null;
  }

  if (typeof v === 'string') {
    const n = parseFloat(
      v.replace('%', '').replace(',', '.').trim()
    );
    return Number.isFinite(n) ? n : null;
  }

  if (v && typeof v === 'object') {
    return numeric(v.value ?? v.total ?? v.count);
  }

  return null;
}

function statusOf(m) {
  const s = first(m, [
    'matchStatus',
    'status.short',
    'status',
    'fixture.status.short',
    'match_status'
  ], '');

  return typeof s === 'object'
    ? String(s.short || s.name || s.long || '')
    : String(s);
}

function periodOf(m, status) {
  const p = String(first(m, [
    'matchPeriod',
    'period',
    'match_period'
  ], '')).toUpperCase();

  if (p) return p;

  const s = String(status).toUpperCase();

  if (['FT', 'AET', 'PEN', 'FINISHED', 'FINISH', 'ENDED', 'COMPLETED'].includes(s)) {
    return 'FINISHED';
  }

  if (['HT', 'HALF_TIME'].includes(s)) return 'HALF_TIME';
  if (['1H', 'FIRST_HALF'].includes(s)) return 'FIRST_HALF';

  if (['2H', 'SECOND_HALF', 'LIVE', 'INPLAY', 'IN_PLAY', 'PLAYING'].includes(s)) {
    return 'SECOND_HALF';
  }

  return 'NOT_STARTED';
}

function isFinished(period, status) {
  return period === 'FINISHED' ||
    ['FT', 'AET', 'PEN', 'FINISHED', 'FINISH', 'ENDED', 'COMPLETED']
      .includes(String(status).toUpperCase());
}

function isLive(period, status) {
  return [
    'FIRST_HALF',
    'HALF_TIME',
    'SECOND_HALF',
    'EXTRA_TIME',
    'PENALTIES'
  ].includes(period) ||
    ['LIVE', '1H', '2H', 'HT', 'ET', 'P', 'INPLAY', 'IN_PLAY', 'PLAYING']
      .includes(String(status).toUpperCase());
}

function minuteOf(m) {
  const n = numeric(first(m, [
    'matchElapsed',
    'elapsed',
    'minute',
    'matchMinute',
    'time.elapsed',
    'status.elapsed'
  ], 0));

  return Math.max(0, n || 0);
}

function normalizeMatch(m, source) {
  const goalId = first(m, ['id', 'fixtureId', 'fixture_id'], null);
  const sportId = first(m, ['id', 'fixture_id', 'fixture.id'], null);

  const home = first(m, source === 'goalapi'
    ? ['homeTeamName', 'homeTeam.name', 'homeTeam', 'home_team', 'home.name', 'home']
    : ['home_team', 'homeTeam.name', 'homeTeam', 'home.name', 'home', 'teams.home.name'],
    'Ev sahibi'
  );

  const away = first(m, source === 'goalapi'
    ? ['awayTeamName', 'awayTeam.name', 'awayTeam', 'away_team', 'away.name', 'away']
    : ['away_team', 'awayTeam.name', 'awayTeam', 'away.name', 'away', 'teams.away.name'],
    'Deplasman'
  );

  const status = statusOf(m);
  const period = periodOf(m, status);

  const hscore = numeric(first(m, [
    'homeTeamScore',
    'homeScore',
    'home_score',
    'goals.home',
    'score.home',
    'homeTeam.score'
  ], 0)) ?? 0;

  const ascore = numeric(first(m, [
    'awayTeamScore',
    'awayScore',
    'away_score',
    'goals.away',
    'score.away',
    'awayTeam.score'
  ], 0)) ?? 0;

  const homeName = typeof home === 'object'
    ? (home.name || home.shortName || 'Ev sahibi')
    : String(home);

  const awayName = typeof away === 'object'
    ? (away.name || away.shortName || 'Deplasman')
    : String(away);

  const id = source === 'goalapi'
    ? String(goalId || '')
    : String(sportId || '');

  const leagueValue = first(m, [
    'leagueName',
    'league_name',
    'league.name',
    'league',
    'competition.name'
  ], '');

  return {
    id: `${source}_${id || clean(homeName) + '_' + clean(awayName)}`,
    goalapi_id: source === 'goalapi' && goalId != null ? String(goalId) : null,
    sportapi_id: source === 'sportapi' && sportId != null ? String(sportId) : null,
    source,
    home_team: homeName,
    away_team: awayName,
    home_score: hscore,
    away_score: ascore,
    league: String(leagueValue?.name || leagueValue || ''),
    country: String(first(m, ['countryName', 'country', 'league.country'], '') || ''),
    date: first(m, [
      'kickoffUtc',
      'kickoff_utc',
      'date',
      'datetime',
      'startTime',
      'fixture.date'
    ], null),
    status,
    period,
    minute: minuteOf(m),
    is_live: isLive(period, status),
    is_finished: isFinished(period, status),
    stats: null,
    events: null,
    analysis: {
      available: false,
      message: 'İstatistik verisi bekleniyor.',
      predictions: []
    },
    enriched_at: null
  };
}

async function requestJson(url, headers, source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...headers
      },
      signal: controller.signal
    });

    const body = await res.text();
    let data;

    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      throw new Error(`${source}: JSON olmayan cevap (HTTP ${res.status})`);
    }

    if (res.status === 429) {
      const retry = Number(res.headers.get('retry-after') || 300);

      if (source === 'goalapi') {
        goalCooldownUntil = Date.now() + Math.max(60, retry) * 1000;
      } else {
        sportCooldownUntil = Date.now() + Math.max(60, retry) * 1000;
      }

      throw new Error(`${source}: HTTP 429 kota sınırı; yeniden deneme beklemeye alındı`);
    }

    if (!res.ok || data?.success === false) {
      throw new Error(
        `${source}: HTTP ${res.status} ${String(data?.message || data?.error || '').slice(0, 180)}`
      );
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY bulunamadı');
  if (Date.now() < goalCooldownUntil) throw new Error('GOAL API kota beklemesinde');

  return requestJson(
    `${GOAL_BASE}${path}`,
    { Authorization: `Bearer ${GOAL_API_KEY}` },
    'GOAL API'
  );
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error('SPORTAPI_KEY bulunamadı');
  if (Date.now() < sportCooldownUntil) throw new Error('SportAPI kota beklemesinde');

  return requestJson(
    `${SPORT_BASE}${path}`,
    { 'X-Api-Key': SPORTAPI_KEY },
    'SportAPI'
  );
}

async function getGoalFixtures() {
  const all = [];
  const date = dateInZone();

  for (let page = 0; page < GOAL_MAX_PAGES; page++) {
    const part = listFrom(
      await goalGet(
        `/fixtures/date/${date}?limit=${GOAL_PAGE_SIZE}&offset=${page * GOAL_PAGE_SIZE}`
      )
    );

    all.push(...part);

    if (part.length < GOAL_PAGE_SIZE) break;
  }

  return all
    .map(x => normalizeMatch(x, 'goalapi'))
    .filter(x => x.home_team && x.away_team);
}

async function getSportFixtures() {
  const data = await sportGet(`/fixtures/date/${dateInZone()}`);

  return listFrom(data)
    .map(x => normalizeMatch(x, 'sportapi'))
    .filter(x => x.home_team && x.away_team);
}

function fixtureDate(m) {
  if (!m.date) return '';

  const d = new Date(m.date);

  return Number.isNaN(d.getTime())
    ? String(m.date).slice(0, 10)
    : dateInZone(d);
}

function similar(a, b) {
  const x = clean(a);
  const y = clean(b);

  if (!x || !y) return 0;
  if (x === y) return 1;

  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }

  return 0;
}

function sameFixture(a, b) {
  return similar(a.home_team, b.home_team) >= 0.86 &&
    similar(a.away_team, b.away_team) >= 0.86 &&
    (!fixtureDate(a) || !fixtureDate(b) || fixtureDate(a) === fixtureDate(b));
}

function mergeFixtures(goalList, sportList) {
  const used = new Set();
  const out = [];

  for (const g of goalList) {
    const s = sportList.find(
      x => !used.has(x.sportapi_id) && sameFixture(g, x)
    );

    if (!s) {
      out.push(g);
      continue;
    }

    used.add(s.sportapi_id);

    const gIsNewer = g.minute >= s.minute || g.is_live;

    out.push({
      ...s,
      ...g,
      id: s.id,
      goalapi_id: g.goalapi_id,
      sportapi_id: s.sportapi_id,
      source: 'goalapi+sportapi',
      home_team: g.home_team || s.home_team,
      away_team: g.away_team || s.away_team,
      home_score: gIsNewer ? g.home_score : s.home_score,
      away_score: gIsNewer ? g.away_score : s.away_score,
      league: g.league || s.league,
      country: g.country || s.country,
      date: g.date || s.date,
      status: g.status || s.status,
      period: g.period || s.period,
      minute: Math.max(g.minute, s.minute),
      is_live: g.is_live || s.is_live,
      is_finished: g.is_finished || s.is_finished
    });
  }

  for (const s of sportList) {
    if (!used.has(s.sportapi_id)) out.push(s);
  }

  return out;
}

function findRows(raw) {
  const candidates = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.fullTime,
    raw?.fullTime,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats,
    raw?.data?.match?.firstHalf,
    raw?.data?.match?.secondHalf
  ];

  for (const x of candidates) {
    if (Array.isArray(x) && x.length) return x;
  }

  const walk = (v, depth = 0) => {
    if (!v || depth > 9) return [];

    if (Array.isArray(v)) {
      if (v.some(r =>
        r && typeof r === 'object' &&
        (r.type || r.name || r.label || r.key)
      )) return v;

      for (const x of v) {
        const r = walk(x, depth + 1);
        if (r.length) return r;
      }

      return [];
    }

    if (typeof v === 'object') {
      for (const x of Object.values(v)) {
        const r = walk(x, depth + 1);
        if (r.length) return r;
      }
    }

    return [];
  };

  return walk(raw);
}

function normalizeStats(raw) {
  if (raw?.data?.home && raw?.data?.away) {
    return {
      home: normalizeTeamStats(raw.data.home),
      away: normalizeTeamStats(raw.data.away)
    };
  }

  if (raw?.home && raw?.away) {
    return {
      home: normalizeTeamStats(raw.home),
      away: normalizeTeamStats(raw.away)
    };
  }

  const aliases = {
    shots: 'shots',
    total: 'shots',
    totalshots: 'shots',
    shotstotal: 'shots',
    shotsontarget: 'shots_on_target',
    totalshotsontarget: 'shots_on_target',
    shotsongoal: 'shots_on_target',
    ontarget: 'shots_on_target',
    shotsoffgoal: 'shots_off_target',
    shotsofftarget: 'shots_off_target',
    offtarget: 'shots_off_target',
    shotsblocked: 'shots_blocked',
    shotsinsidebox: 'shots_inside_box',
    shotsoutsidebox: 'shots_outside_box',
    corners: 'corners',
    cornerkicks: 'corners',
    possession: 'possession',
    ballpossession: 'possession',
    dangerousattacks: 'dangerous_attacks',
    attacks: 'attacks',
    yellowcards: 'yellow_cards',
    redcards: 'red_cards',
    fouls: 'fouls',
    offsides: 'offsides',
    saves: 'saves',
    passestotal: 'passes_total',
    totalpasses: 'passes_total',
    passesaccurate: 'passes_accurate',
    passaccuracy: 'pass_accuracy'
  };

  const result = { home: {}, away: {} };

  for (const row of findRows(raw)) {
    const name = clean(
      row.type || row.name || row.statistic || row.label || row.key
    );

    const key = aliases[name];
    if (!key) continue;

    const h = numeric(
      row.home ?? row.homeValue ?? row.homeTeamValue ?? row.value?.home
    );

    const a = numeric(
      row.away ?? row.awayValue ?? row.awayTeamValue ?? row.value?.away
    );

    if (h !== null) result.home[key] = h;
    if (a !== null) result.away[key] = a;
  }

  return Object.keys(result.home).length &&
    Object.keys(result.away).length
    ? result
    : null;
}

function normalizeTeamStats(team) {
  const map = {
    shots: ['shots', 'total_shots'],
    shots_on_target: ['shots_on_target', 'shotsOnTarget', 'on_target'],
    shots_off_target: ['shots_off_target', 'shotsOffTarget'],
    corners: ['corners'],
    possession: ['possession', 'ball_possession'],
    dangerous_attacks: ['dangerous_attacks'],
    attacks: ['attacks'],
    fouls: ['fouls'],
    offsides: ['offsides'],
    saves: ['saves'],
    yellow_cards: ['yellow_cards', 'yellowCards'],
    red_cards: ['red_cards', 'redCards'],
    passes_total: ['total_passes', 'passes_total'],
    passes_accurate: ['passes_accurate'],
    pass_accuracy: ['pass_accuracy']
  };

  const out = {};

  for (const [k, keys] of Object.entries(map)) {
    const v = first(team, keys);
    const n = numeric(v);

    if (n !== null) out[k] = n;
  }

  return out;
}

function calculateAnalysis(m) {
  const h = m.stats?.home || {};
  const a = m.stats?.away || {};

  const hasShots = [
    'shots',
    'shots_on_target',
    'shots_off_target',
    'shots_blocked',
    'dangerous_attacks',
    'attacks',
    'corners'
  ].some(k => h[k] !== undefined || a[k] !== undefined);

  if (!hasShots) {
    return {
      available: false,
      message: 'Tahmin için yeterli istatistik yok.',
      predictions: []
    };
  }

  const minute = Math.max(0, Number(m.minute) || 0);
  const shots = (h.shots || 0) + (a.shots || 0);
  const target = (h.shots_on_target || 0) + (a.shots_on_target || 0);
  const corners = (h.corners || 0) + (a.corners || 0);
  const danger = (h.dangerous_attacks || 0) + (a.dangerous_attacks || 0);
  const attacks = (h.attacks || 0) + (a.attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    danger * 0.35 +
    attacks * 0.05;

  const remaining = Math.max(0, 90 - minute);

  const probability = Math.max(
    5,
    Math.min(
      95,
      Math.round(12 + pressure * Math.max(0.2, remaining / 90))
    )
  );

  const predictions = [{
    type: 'remaining_match_goal',
    probability,
    prediction: probability >= 50 ? 'OLUR' : 'OLMAZ',
    color: probability >= 50 ? 'green' : 'red'
  }];

  const status = String(m.period || m.status || '').toUpperCase();

  if (
    minute <= 45 &&
    !['HALF_TIME', 'HT', 'FINISHED'].includes(status)
  ) {
    const p = Math.max(
      5,
      Math.min(
        95,
        Math.round(10 + pressure * Math.max(0.2, (45 - minute) / 45))
      )
    );

    predictions.unshift({
      type: 'first_half_goal',
      probability: p,
      prediction: p >= 50 ? 'OLUR' : 'OLMAZ',
      color: p >= 50 ? 'green' : 'red'
    });
  }

  return {
    available: true,
    message: 'İstatistiklere dayalı tahmini gösterge; garanti değildir.',
    predictions,
    updated_at: nowIso()
  };
}

function preserve(oldList, fresh) {
  const byGoal = new Map();
  const bySport = new Map();

  for (const x of oldList) {
    if (x.goalapi_id) byGoal.set(String(x.goalapi_id), x);
    if (x.sportapi_id) bySport.set(String(x.sportapi_id), x);
  }

  return fresh.map(x => {
    const old =
      (x.goalapi_id && byGoal.get(String(x.goalapi_id))) ||
      (x.sportapi_id && bySport.get(String(x.sportapi_id)));

    const merged = old
      ? {
          ...x,
          stats: old.stats || null,
          events: old.events || null,
          enriched_at: old.enriched_at || null
        }
      : x;

    merged.analysis = calculateAnalysis(merged);
    return merged;
  });
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    let goalList = [];
    let sportList = [];

    const results = await Promise.allSettled([
      getGoalFixtures(),
      getSportFixtures()
    ]);

    if (results[0].status === 'fulfilled') {
      goalList = results[0].value;
      sourceErrors.goalapi = null;
    } else {
      sourceErrors.goalapi = results[0].reason.message;
      console.error('GOAL API fixtures:', sourceErrors.goalapi);
    }

    if (results[1].status === 'fulfilled') {
      sportList = results[1].value;
      sourceErrors.sportapi = null;
    } else {
      sourceErrors.sportapi = results[1].reason.message;
      console.error('SportAPI fixtures:', sourceErrors.sportapi);
    }

    if (!goalList.length && !sportList.length) {
      lastError =
        sourceErrors.goalapi ||
        sourceErrors.sportapi ||
        'Hiçbir veri kaynağından maç alınamadı';

      if (!matches.length) throw new Error(lastError);
      return;
    }

    const merged = mergeFixtures(goalList, sportList)
      .filter(m => !m.is_finished);

    matches = preserve(matches, merged);
    lastUpdate = nowIso();
    lastError = null;

    console.log(
      'MAC YENILEME:',
      matches.length,
      'CANLI:',
      matches.filter(m => m.is_live).length,
      'GOAL:',
      goalList.length,
      'SPORT:',
      sportList.length
    );
  } catch (e) {
    lastError = e.message;
    console.error('YENILEME HATASI:', e.message);
  } finally {
    refreshing = false;
  }
}

async function enrichOne(m) {
  if (!m.goalapi_id) return false;

  try {
    const raw = await goalGet(
      `/fixtures/${encodeURIComponent(m.goalapi_id)}/statistics`
    );

    const stats = normalizeStats(raw);

    if (stats) {
      m.stats = stats;
      m.enriched_at = nowIso();
      m.analysis = calculateAnalysis(m);
      return true;
    }
  } catch (e) {
    console.warn(
      'GOAL istatistik alınamadı:',
      m.goalapi_id,
      e.message
    );
  }

  if (m.sportapi_id) {
    try {
      const raw = await sportGet(
        `/fixtures/${encodeURIComponent(m.sportapi_id)}/stats`
      );

      const stats = normalizeStats(raw);

      if (stats) {
        m.stats = stats;
        m.enriched_at = nowIso();
        m.analysis = calculateAnalysis(m);
        return true;
      }
    } catch (e) {
      console.warn(
        'SportAPI istatistik alınamadı:',
        m.sportapi_id,
        e.message
      );
    }
  }

  return false;
}

async function enrichLiveMatches() {
  if (enriching) return;
  enriching = true;

  try {
    const live = matches.filter(
      m => m.is_live && !m.is_finished && m.goalapi_id
    );

    if (!live.length) return;

    for (let i = 0; i < Math.min(ENRICH_BATCH_SIZE, live.length); i++) {
      const m = live[enrichIndex % live.length];
      enrichIndex = (enrichIndex + 1) % live.length;

      if (
        m.enriched_at &&
        Date.now() - new Date(m.enriched_at).getTime() < ENRICH_INTERVAL * 2
      ) {
        continue;
      }

      await enrichOne(m);
    }
  } finally {
    enriching = false;
  }
}

function publicState() {
  return {
    success: true,
    total: matches.length,
    total_live: matches.filter(m => m.is_live && !m.is_finished).length,
    last_update: lastUpdate,
    last_error: lastError,
    matches
  };
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar API',
    status: 'running',
    time: nowIso(),
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    last_update: lastUpdate,
    last_error: lastError,
    goalapi_key: !!GOAL_API_KEY,
    sportapi_key: !!SPORTAPI_KEY,
    matches: matches.length,
    live: matches.filter(m => m.is_live).length,
    source_errors: sourceErrors
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    provider: 'Goal API + SportAPI',
    goalapi_key: !!GOAL_API_KEY,
    sportapi_key: !!SPORTAPI_KEY,
    last_update: lastUpdate,
    source_errors: sourceErrors
  });
});

app.get('/api/matches', (req, res) => {
  res.json(publicState());
});

app.get('/api/matches/today', (req, res) => {
  res.json(publicState());
});

app.get('/api/analysis', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    analyses: matches.map(m => ({
      id: m.id,
      goalapi_id: m.goalapi_id,
      sportapi_id: m.sportapi_id,
      home_team: m.home_team,
      away_team: m.away_team,
      minute: m.minute,
      analysis: m.analysis
    }))
  });
});

app.get('/api/analysis/:id', (req, res) => {
  const m = matches.find(x =>
    x.id === req.params.id ||
    x.goalapi_id === req.params.id ||
    x.sportapi_id === req.params.id
  );

  if (!m) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı'
    });
  }

  res.json(m.analysis || calculateAnalysis(m));
});

app.get('/dashboard', (req, res) => {
  const live = matches.filter(m => m.is_live && !m.is_finished);

  res.type('html').send(`<!doctype html>
<html lang="tr">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font:15px system-ui;background:#101820;color:#eef;padding:20px}
h1{color:#7dff9b}
small{color:#9ab}
article{background:#1b2935;padding:12px;margin:10px 0;border-radius:10px}
b{color:#fff}
.ok{color:#7dff9b}
.bad{color:#ff8585}
</style>
<h1>Goal Radar aktif</h1>
<p>Toplam maç: ${matches.length} · Canlı: ${live.length}</p>
<p>Son güncelleme: ${lastUpdate || 'Henüz yok'}</p>
<p>Hata: ${lastError || 'Yok'}</p>
${live.map(m => `
<article>
<b>${m.home_team} ${m.home_score}-${m.away_score} ${m.away_team}</b><br>
${m.league} · ${m.minute}' · ${m.period}<br>
${m.analysis?.available
  ? m.analysis.predictions.map(p =>
      `${p.type}: <span class="${p.color === 'green' ? 'ok' : 'bad'}">${p.prediction} ${p.probability}%</span>`
    ).join(' | ')
  : 'İstatistik bekleniyor'}
</article>
`).join('') || '<p>Şu anda canlı maç yok.</p>'}
<script>setTimeout(()=>location.reload(),30000)</script>
</html>`);
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Endpoint bulunamadı',
    path: req.path
  });
});

app.use((err, req, res, next) => {
  console.error('EXPRESS HATA:', err);
  res.status(500).json({
    success: false,
    message: 'Sunucu hatası'
  });
});

app.listen(PORT, () => {
  console.log(`GOAL RADAR AKTIF: ${PORT}`);
  console.log('GOAL API KEY:', !!GOAL_API_KEY, 'SPORTAPI KEY:', !!SPORTAPI_KEY);

  refreshMatches();

  setInterval(refreshMatches, REFRESH_INTERVAL);
  setInterval(enrichLiveMatches, ENRICH_INTERVAL);
});
