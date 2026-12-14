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
const ENRICH_BATCH_SIZE = Math.max(1, Math.min(10, Number(process.env.ENRICH_BATCH_SIZE || 5)));
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;

function dateInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const get = t => parts.find(p => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function clean(v) {
  return String(v ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function pick(o, paths, fallback = null) {
  for (const path of paths) {
    let v = o;
    for (const k of path.split('.')) v = v?.[k];
    if (v !== undefined && v !== null) return v;
  }
  return fallback;
}

function listFrom(raw) {
  if (Array.isArray(raw)) return raw;

  let x = raw;

  for (let i = 0; i < 8 && x && typeof x === 'object'; i++) {
    for (const k of ['data', 'results', 'fixtures', 'response', 'items']) {
      if (Array.isArray(x[k])) return x[k];
    }

    x = x.data && typeof x.data === 'object' ? x.data : null;
  }

  return [];
}

function teamName(v, fallback) {
  return typeof v === 'string'
    ? v
    : (v?.name || v?.shortName || v?.title || fallback);
}

function statusOf(m) {
  const s = pick(m, [
    'matchStatus',
    'status.short',
    'status',
    'fixture.status.short',
    'fixture.status',
    'match_status'
  ], '');

  return typeof s === 'object'
    ? String(s.short || s.name || s.long || '')
    : String(s || '');
}

function finished(s) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(s).toUpperCase());
}

function live(s, m) {
  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P',
    'FIRST_HALF', 'SECOND_HALF', 'HALF_TIME',
    'INPLAY', 'IN_PLAY', 'PLAYING'
  ].includes(String(s).toUpperCase())
    || m?.is_live === true
    || m?.isLive === true;
}

function minuteOf(m) {
  const n = Number(pick(m, [
    'matchElapsed',
    'elapsed',
    'minute',
    'matchMinute',
    'time.elapsed',
    'status.elapsed',
    'fixture.status.elapsed'
  ], 0));

  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function normalizeMatch(m, source) {
  const goal = source === 'goalapi';

  const home = pick(m, goal
    ? ['homeTeam.name', 'homeTeam', 'homeTeamName', 'home_team', 'home.name', 'home']
    : ['home_team', 'homeTeam.name', 'homeTeam', 'home.name', 'home', 'teams.home.name', 'homeTeamName']
  );

  const away = pick(m, goal
    ? ['awayTeam.name', 'awayTeam', 'awayTeamName', 'away_team', 'away.name', 'away']
    : ['away_team', 'awayTeam.name', 'awayTeam', 'away.name', 'away', 'teams.away.name', 'awayTeamName']
  );

  const id = String(pick(m, goal
    ? ['id', 'fixtureId', 'fixture_id']
    : ['id', 'fixture_id', 'fixture.id'], ''
  ) || '');

  const s = statusOf(m);

  const hs = Number(pick(m, [
    'homeScore',
    'home_score',
    'homeTeam.score',
    'score.home',
    'goals.home'
  ], 0));

  const as = Number(pick(m, [
    'awayScore',
    'away_score',
    'awayTeam.score',
    'score.away',
    'goals.away'
  ], 0));

  return {
    id: `${goal ? 'goalapi' : 'sportapi'}_${id}`,
    sportapi_id: goal ? null : id || null,
    goalapi_id: goal ? id || null : null,
    source: goal ? 'goalapi' : 'sportapi',
    home_team: teamName(home, 'Ev sahibi'),
    away_team: teamName(away, 'Deplasman'),
    home_score: Number.isFinite(hs) ? hs : 0,
    away_score: Number.isFinite(as) ? as : 0,
    league: teamName(pick(m, [
      'league.name',
      'league',
      'competition.name'
    ], ''), ''),
    date: pick(m, [
      'kickoffUtc',
      'date',
      'startTime',
      'fixture.date'
    ], null),
    status: s,
    period: String(pick(m, [
      'matchPeriod',
      'period',
      'fixture.status.long'
    ], '') || ''),
    minute: minuteOf(m),
    is_live: live(s, m),
    is_finished: finished(s),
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

function similarity(a, b) {
  const x = clean(a);
  const y = clean(b);

  if (!x || !y) return 0;
  if (x === y) return 1;

  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }

  const longer = x.length >= y.length ? x : y;
  const shorter = x.length >= y.length ? y : x;

  let prev = Array.from(
    { length: shorter.length + 1 },
    (_, i) => i
  );

  for (let i = 1; i <= longer.length; i++) {
    const cur = [i];

    for (let j = 1; j <= shorter.length; j++) {
      cur[j] = Math.min(
        cur[j - 1] + 1,
        prev[j] + 1,
        prev[j - 1] + (longer[i - 1] === shorter[j - 1] ? 0 : 1)
      );
    }

    prev = cur;
  }

  return 1 - prev[shorter.length] / Math.max(longer.length, shorter.length);
}

function sameMatch(a, b) {
  if (
    similarity(a.home_team, b.home_team) < 0.84 ||
    similarity(a.away_team, b.away_team) < 0.84
  ) return false;

  if (
    a.date &&
    b.date &&
    String(a.date).slice(0, 10) !== String(b.date).slice(0, 10)
  ) return false;

  return true;
}

function mergeMatches(sport, goal) {
  const out = [];
  const used = new Set();

  for (const s of sport) {
    const g = goal.find(x =>
      x.goalapi_id &&
      !used.has(x.goalapi_id) &&
      sameMatch(s, x)
    );

    if (!g) {
      out.push(s);
      continue;
    }

    used.add(g.goalapi_id);

    const useGoalScore =
      (g.is_live && !s.is_live) ||
      (g.home_score + g.away_score > s.home_score + s.away_score);

    out.push({
      ...s,
      goalapi_id: g.goalapi_id,
      source: 'sportapi+goalapi',
      home_score: useGoalScore ? g.home_score : s.home_score,
      away_score: useGoalScore ? g.away_score : s.away_score,
      league: g.league || s.league,
      date: s.date || g.date,
      status: g.status || s.status,
      period: g.period || s.period,
      minute: Math.max(s.minute, g.minute),
      is_live: s.is_live || g.is_live,
      is_finished: s.is_finished || g.is_finished
    });
  }

  for (const g of goal) {
    if (!g.goalapi_id || !used.has(g.goalapi_id)) {
      out.push(g);
    }
  }

  return out;
}

async function requestJson(url, headers) {
  const r = await fetch(url, {
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: AbortSignal.timeout(20000)
  });

  const body = await r.text();
  let data;

  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`JSON okunamadı (HTTP ${r.status})`);
  }

  if (!r.ok || data?.success === false) {
    throw new Error(
      `HTTP ${r.status}: ${String(data?.message || body).slice(0, 220)}`
    );
  }

  return data;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error('GOAL_API_KEY bulunamadı');
  }

  console.log('GOAL API ISTEK:', path);

  return requestJson(
    `${GOAL_BASE}${path}`,
    { Authorization: `Bearer ${GOAL_API_KEY}` }
  );
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) {
    throw new Error('SPORTAPI_KEY bulunamadı');
  }

  console.log('SPORTAPI ISTEK:', path);

  return requestJson(
    `${SPORT_BASE}${path}`,
    { 'X-Api-Key': SPORTAPI_KEY }
  );
}

async function fetchGoalFixtures() {
  const all = [];
  const d = dateInZone();

  for (let p = 0; p < GOAL_MAX_PAGES; p++) {
    const rows = listFrom(
      await goalGet(
        `/fixtures/date/${d}?limit=${GOAL_PAGE_SIZE}&offset=${p * GOAL_PAGE_SIZE}`
      )
    );

    all.push(...rows);

    console.log(
      'GOAL API SAYFA:',
      p + 1,
      'MAC:',
      rows.length,
      'TOPLAM:',
      all.length
    );

    if (rows.length < GOAL_PAGE_SIZE) break;
  }

  return all
    .map(x => normalizeMatch(x, 'goalapi'))
    .filter(x => x.goalapi_id);
}

async function fetchSportFixtures() {
  const d = dateInZone();
  const raw = await sportGet(`/fixtures/date/${d}`);

  return listFrom(raw)
    .map(x => normalizeMatch(x, 'sportapi'))
    .filter(x => x.sportapi_id);
}

function statisticRows(raw) {
  const candidates = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.fullTime,
    raw?.fullTime,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats
  ];

  for (const a of candidates) {
    if (
      Array.isArray(a) &&
      a.some(x => x && (x.type || x.name || x.label))
    ) return a;
  }

  return [];
}

function numberValue(v) {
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
    return numberValue(v.value ?? v.total ?? v.count);
  }

  return null;
}

function normalizeStats(raw) {
  const rows = statisticRows(raw);

  if (!rows.length) return null;

  const aliases = {
    shots: 'shots',
    total: 'shots',
    totalshots: 'shots',
    shotstotal: 'shots',
    totalshotsontarget: 'shots_on_target',
    shotsontarget: 'shots_on_target',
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
    passesaccurate: 'passes_accurate'
  };

  const result = {
    home: {},
    away: {}
  };

  for (const row of rows) {
    const key = aliases[
      clean(
        row.type ||
        row.name ||
        row.statistic ||
        row.label ||
        row.key ||
        ''
      )
    ];

    if (!key) continue;

    const h = numberValue(
      row.home ??
      row.homeValue ??
      row.homeTeamValue ??
      row.value?.home
    );

    const a = numberValue(
      row.away ??
      row.awayValue ??
      row.awayTeamValue ??
      row.value?.away
    );

    if (h !== null && a !== null) {
      result.home[key] = h;
      result.away[key] = a;
    }
  }

  for (const side of ['home', 'away']) {
    if (
      result[side].shots === undefined &&
      [
        'shots_on_target',
        'shots_off_target',
        'shots_blocked'
      ].some(k => result[side][k] !== undefined)
    ) {
      result[side].shots =
        (result[side].shots_on_target || 0) +
        (result[side].shots_off_target || 0) +
        (result[side].shots_blocked || 0);
    }
  }

  return (
    Object.keys(result.home).length &&
    Object.keys(result.away).length
  ) ? result : null;
}

function normalizeEvents(raw) {
  if (!raw) return null;

  const a = listFrom(raw);

  if (a.length) return a;
  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;

  return [];
}

function calculateAnalysis(m) {
  if (!m.stats) {
    return {
      available: false,
      message: 'İstatistik verisi bekleniyor.',
      predictions: []
    };
  }

  const h = m.stats.home || {};
  const a = m.stats.away || {};

  const has = [
    'shots',
    'shots_on_target',
    'dangerous_attacks',
    'attacks',
    'corners'
  ].some(k => h[k] !== undefined || a[k] !== undefined);

  if (!has) {
    return {
      available: false,
      message: 'Tahmin için yeterli istatistik yok.',
      predictions: []
    };
  }

  const sum = k => Number(h[k] || 0) + Number(a[k] || 0);

  const pressure =
    sum('shots_on_target') * 5 +
    sum('shots') * 1.5 +
    sum('corners') * 2 +
    sum('dangerous_attacks') * 0.35 +
    sum('attacks') * 0.05;

  const minute = Number(m.minute || 0);
  const remain = Math.max(0, 90 - minute);

  const p = Math.max(
    5,
    Math.min(
      95,
      Math.round(12 + pressure * Math.max(0.2, remain / 90))
    )
  );

  const predictions = [{
    type: 'remaining_match_goal',
    probability: p,
    prediction: p >= 50 ? 'OLUR' : 'OLMAZ',
    color: p >= 50 ? 'green' : 'red'
  }];

  const st = String(m.status || '').toUpperCase();

  if (
    minute <= 45 &&
    ![
      'HT',
      'HALF_TIME',
      'DEVRE_ARASI',
      '2H',
      'SECOND_HALF'
    ].includes(st)
  ) {
    const firstRemain = Math.max(0, 45 - minute);

    const fp = Math.max(
      5,
      Math.min(
        95,
        Math.round(
          10 + pressure * Math.max(0.2, firstRemain / 45)
        )
      )
    );

    predictions.push({
      type: 'first_half_goal',
      probability: fp,
      prediction: fp >= 50 ? 'OLUR' : 'OLMAZ',
      color: fp >= 50 ? 'green' : 'red'
    });
  }

  return {
    available: true,
    method: 'statistics_heuristic',
    warning: 'Bu yüzdeler istatistiklerden üretilen deneysel tahminlerdir; garanti veya doğrulanmış başarı oranı değildir.',
    predictions
  };
}

async function enrichMatch(m) {
  if (!m.goalapi_id) return m;

  try {
    const [statsRaw, eventsRaw] = await Promise.all([
      goalGet(
        `/fixtures/${encodeURIComponent(m.goalapi_id)}/statistics`
      ).catch(e => {
        console.log('GOAL API ISTATISTIK HATA:', e.message);
        return null;
      }),

      goalGet(
        `/fixtures/${encodeURIComponent(m.goalapi_id)}/events`
      ).catch(e => {
        console.log('GOAL API OLAY HATA:', e.message);
        return null;
      })
    ]);

    const stats = normalizeStats(statsRaw);
    const events = normalizeEvents(eventsRaw);

    const updated = {
      ...m,
      stats: stats || m.stats,
      events: eventsRaw ? events : m.events,
      enriched_at: new Date().toISOString()
    };

    updated.analysis = calculateAnalysis(updated);

    console.log(
      'GOAL API ISTATISTIK TANINDI:',
      Boolean(updated.stats),
      'OLAY:',
      Array.isArray(updated.events) ? updated.events.length : null,
      'MAC:',
      m.goalapi_id
    );

    return updated;
  } catch (e) {
    console.log('MAC ZENGINLESTIRME HATA:', e.message);
    return m;
  }
}

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    let goal = [];
    let sport = [];

    try {
      goal = await fetchGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.error('GOAL FIXTURE HATA:', e.message);
    }

    try {
      sport = await fetchSportFixtures();
      sourceErrors.sportapi = null;
    } catch (e) {
      sourceErrors.sportapi = e.message;
      console.error('SPORT FIXTURE HATA:', e.message);
    }

    if (!goal.length && !sport.length) {
      throw new Error('İki veri kaynağından da maç alınamadı.');
    }

    const merged = mergeMatches(sport, goal);

    const oldGoal = new Map(
      matches
        .filter(x => x.goalapi_id)
        .map(x => [String(x.goalapi_id), x])
    );

    const oldSport = new Map(
      matches
        .filter(x => x.sportapi_id)
        .map(x => [String(x.sportapi_id), x])
    );

    matches = merged.map(m => {
      const old =
        (m.goalapi_id && oldGoal.get(String(m.goalapi_id))) ||
        (m.sportapi_id && oldSport.get(String(m.sportapi_id)));

      const x = old
        ? {
            ...m,
            stats: old.stats || null,
            events: old.events || null,
            enriched_at: old.enriched_at || null
          }
        : m;

      x.analysis = calculateAnalysis(x);

      return x;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'MACLAR YENILENDI. GOAL:',
      goal.length,
      'SPORT:',
      sport.length,
      'TOPLAM:',
      matches.length,
      'CANLI:',
      matches.filter(x => x.is_live && !x.is_finished).length
    );
  } catch (e) {
    lastError = e.message;
    console.error('YENILEME HATASI:', e.message);
  } finally {
    refreshing = false;
  }
}

async function enrichBatch() {
  if (enriching || !matches.length) return;

  enriching = true;

  try {
    const active = matches.filter(m =>
      m.goalapi_id &&
      !m.is_finished &&
      (m.is_live || !m.stats)
    );

    if (!active.length) return;

    const batch = [];

    for (
      let i = 0;
      i < Math.min(ENRICH_BATCH_SIZE, active.length);
      i++
    ) {
      batch.push(active[(enrichIndex + i) % active.length]);
    }

    enrichIndex = (enrichIndex + batch.length) % active.length;

    for (const m of batch) {
      const updated = await enrichMatch(m);

      const idx = matches.findIndex(
        x => x.goalapi_id === m.goalapi_id
      );

      if (idx >= 0) {
        matches[idx] = updated;
      }
    }
  } finally {
    enriching = false;
  }
}

function publicStatus() {
  return {
    success: true,
    api_key: Boolean(SPORTAPI_KEY || GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    last_update: lastUpdate,
    errors: sourceErrors,
    error: lastError,
    total: matches.length,
    live: matches.filter(m => m.is_live && !m.is_finished).length
  };
}

app.get('/', (_req, res) => {
  res.json({
    success: true,
    app: 'Goal Radar Backend',
    status: 'active',
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/status',
      '/api/matches',
      '/api/matches/today',
      '/api/matches/live',
      '/api/matches/upcoming',
      '/api/analysis',
      '/api/analysis/:id'
    ]
  });
});

app.get('/health', (_req, res) => res.json(publicStatus()));

app.get('/health/sportmonks', (_req, res) => res.json(publicStatus()));

app.get('/api/status', (_req, res) => res.json(publicStatus()));

app.get('/api/matches', (_req, res) => {
  res.json({
    success: true,
    total: matches.length,
    last_update: lastUpdate,
    data: matches
  });
});

app.get('/api/matches/today', (_req, res) => {
  const d = dateInZone();

  const data = matches.filter(m =>
    !m.date || String(m.date).slice(0, 10) === d
  );

  res.json({
    success: true,
    total: data.length,
    last_update: lastUpdate,
    data
  });
});

app.get('/api/matches/live', (_req, res) => {
  const data = matches.filter(m =>
    m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: data.length,
    last_update: lastUpdate,
    data
  });
});

app.get('/api/matches/upcoming', (_req, res) => {
  const data = matches.filter(m =>
    !m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: data.length,
    last_update: lastUpdate,
    data
  });
});

app.get('/api/analysis', (_req, res) => {
  const data = matches.filter(m =>
    m.analysis?.available
  );

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get('/api/analysis/:id', (req, res) => {
  const id = String(req.params.id);

  const m = matches.find(x =>
    String(x.id) =
