
'use strict';
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 10000);
const TZ = process.env.APP_TIMEZONE || 'Europe/Istanbul';
const SPORT_KEY = process.env.SPORTAPI_KEY;
const GOAL_KEY = process.env.GOAL_API_KEY;
const SPORT_BASE = 'https://sportapi.ai/api';
const GOAL_BASE = 'https://api.goal-api.com/v1';

const REFRESH_MS = Math.max(30000, Number(process.env.REFRESH_INTERVAL || 120000));
const ENRICH_MS = Math.max(30000, Number(process.env.ENRICH_INTERVAL || 120000));
const BATCH = Math.max(1, Number(process.env.ENRICH_BATCH_SIZE || 5));
const PAGE_SIZE = 100;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichCursor = 0;

function dateKey(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);

  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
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

function arr(data) {
  let v = data;

  for (let i = 0; i < 8 && v && !Array.isArray(v); i++) {
    if (Array.isArray(v.data)) return v.data;
    if (Array.isArray(v.results)) return v.results;
    if (Array.isArray(v.fixtures)) return v.fixtures;
    if (Array.isArray(v.events)) return v.events;

    v = v.data && typeof v.data === 'object' ? v.data : null;
  }

  return Array.isArray(v) ? v : [];
}

function team(v, fallback) {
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

  return Number.isFinite(n) ? n : 0;
}

function live(s, m) {
  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P',
    'INPLAY', 'IN_PLAY', 'PLAYING',
    'FIRST_HALF', 'SECOND_HALF', 'HALF_TIME'
  ].includes(String(s).toUpperCase())
    || m?.is_live === true
    || m?.isLive === true;
}

function finished(s) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(s).toUpperCase());
}

function normalize(m, source) {
  const goal = source === 'goalapi';

  const id = String(pick(m,
    goal
      ? ['id', 'fixtureId', 'fixture_id']
      : ['id', 'fixture_id', 'fixture.id'],
    ''
  ) || '');

  const h = pick(m, goal
    ? ['homeTeam.name', 'homeTeam', 'homeTeamName', 'home_team', 'home.name', 'home']
    : ['home_team', 'homeTeam.name', 'homeTeam', 'home.name', 'home', 'teams.home.name', 'homeTeamName']
  );

  const a = pick(m, goal
    ? ['awayTeam.name', 'awayTeam', 'awayTeamName', 'away_team', 'away.name', 'away']
    : ['away_team', 'awayTeam.name', 'awayTeam', 'away.name', 'away', 'teams.away.name', 'awayTeamName']
  );

  const s = statusOf(m);
  const hs = Number(pick(m, [
    'home_score', 'homeScore', 'goals.home', 'score.home', 'homeTeam.score'
  ], 0));

  const as = Number(pick(m, [
    'away_score', 'awayScore', 'goals.away', 'score.away', 'awayTeam.score'
  ], 0));

  return {
    id: `${goal ? 'goalapi' : 'sportapi'}_${id}`,
    goalapi_id: goal ? id : null,
    sportapi_id: goal ? null : id,
    source,
    home_team: team(h, 'Ev sahibi'),
    away_team: team(a, 'Deplasman'),
    home_score: Number.isFinite(hs) ? hs : 0,
    away_score: Number.isFinite(as) ? as : 0,
    league: team(pick(m, ['league.name', 'league', 'competition.name']), ''),
    date: pick(m, goal
      ? ['kickoffUtc', 'date', 'startTime']
      : ['date', 'fixture.date', 'kickoffUtc']
    ),
    status: s,
    period: String(pick(m, [
      'matchPeriod', 'period', 'fixture.status.long'
    ], '') || ''),
    minute: minuteOf(m),
    is_live: live(s, m),
    is_finished: finished(s),
    stats: null,
    events: null,
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
}

async function request(base, path, headers) {
  const r = await fetch(base + path, {
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: AbortSignal.timeout(20000)
  });

  const body = await r.text();
  let j;

  try {
    j = JSON.parse(body);
  } catch {
    throw new Error(`HTTP ${r.status}: geçersiz JSON`);
  }

  if (!r.ok || j?.success === false) {
    throw new Error(
      `HTTP ${r.status}: ${String(j?.message || body).slice(0, 180)}`
    );
  }

  return j;
}

const goalGet = p => {
  if (!GOAL_KEY) throw new Error('GOAL_API_KEY bulunamadı');
  return request(GOAL_BASE, p, {
    Authorization: `Bearer ${GOAL_KEY}`
  });
};

const sportGet = p => {
  if (!SPORT_KEY) throw new Error('SPORTAPI_KEY bulunamadı');
  return request(SPORT_BASE, p, {
    'X-Api-Key': SPORT_KEY
  });
};

async function getGoalFixtures() {
  const all = [];
  const day = dateKey();

  for (let page = 0; page < 20; page++) {
    const data = await goalGet(
      `/fixtures/date/${day}?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`
    );

    const rows = arr(data);
    all.push(...rows);

    console.log(
      'GOAL API SAYFA', page + 1,
      'MAC', rows.length,
      'TOPLAM', all.length
    );

    if (rows.length < PAGE_SIZE) break;
  }

  return all
    .map(x => normalize(x, 'goalapi'))
    .filter(x => x.goalapi_id && x.home_team && x.away_team);
}

async function getSportFixtures() {
  const data = await sportGet(`/fixtures/date/${dateKey()}`);

  return arr(data)
    .map(x => normalize(x, 'sportapi'))
    .filter(x => x.sportapi_id && x.home_team && x.away_team);
}

function similarity(a, b) {
  const x = clean(a);
  const y = clean(b);

  if (!x || !y) return 0;
  if (x === y) return 1;

  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }

  return 0;
}

function merge(sport, goal) {
  const out = [];
  const usedSportIds = new Set();

  // Goal API birincil kaynaktır.
  // SportAPI yalnızca eksik maçları ve eşleşen ID'leri tamamlar.
  for (const g of goal) {
    const s = sport.find(x =>
      !usedSportIds.has(x.sportapi_id) &&
      similarity(g.home_team, x.home_team) >= 0.84 &&
      similarity(g.away_team, x.away_team) >= 0.84
    );

    if (!s) {
      out.push(g);
      continue;
    }

    usedSportIds.add(s.sportapi_id);

    out.push({
      ...s,
      ...g,
      id: `sportapi_${s.sportapi_id}`,
      goalapi_id: g.goalapi_id,
      sportapi_id: s.sportapi_id,
      source: 'goalapi+sportapi',
      stats: null,
      events: null,
      analysis: { available: false, predictions: [] }
    });
  }

  for (const s of sport) {
    if (!usedSportIds.has(s.sportapi_id)) out.push(s);
  }

  const unique = new Map();

  for (const m of out) {
    const key = m.goalapi_id
      ? `g:${m.goalapi_id}`
      : `s:${m.sportapi_id}`;

    if (!unique.has(key)) unique.set(key, m);
  }

  return [...unique.values()];
}

function rowsFrom(raw) {
  const candidates = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats
  ];

  for (const x of candidates) {
    if (Array.isArray(x) && x.length) return x;
  }

  return [];
}

function num(v) {
  if (v == null) return null;

  const n = Number(
    String(typeof v === 'object'
      ? (v.value ?? v.total ?? v.count)
      : v
    ).replace('%', '').replace(',', '.').trim()
  );

  return Number.isFinite(n) ? n : null;
}

function parseStats(raw) {
  const aliases = {
    total: 'shots',
    shots: 'shots',
    shotstotal: 'shots',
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
    ballpossession: 'possession',
    possession: 'possession',
    dangerousattacks: 'dangerous_attacks',
    attacks: 'attacks',
    fouls: 'fouls',
    offsides: 'offsides',
    saves: 'saves',
    yellowcards: 'yellow_cards',
    redcards: 'red_cards',
    passestotal: 'passes_total',
    passesaccurate: 'passes_accurate'
  };

  const out = { home: {}, away: {} };

  for (const r of rowsFrom(raw)) {
    const k = aliases[clean(r.type || r.name || r.label || r.key)];
    if (!k) continue;

    const h = num(r.home ?? r.homeValue ?? r.value?.home);
    const a = num(r.away ?? r.awayValue ?? r.value?.away);

    if (h !== null && a !== null) {
      out.home[k] = h;
      out.away[k] = a;
    }
  }

  for (const side of ['home', 'away']) {
    if (
      out[side].shots === undefined &&
      ['shots_on_target', 'shots_off_target', 'shots_blocked']
        .some(k => out[side][k] !== undefined)
    ) {
      out[side].shots =
        (out[side].shots_on_target || 0) +
        (out[side].shots_off_target || 0) +
        (out[side].shots_blocked || 0);
    }
  }

  return Object.keys(out.home).length && Object.keys(out.away).length
    ? out
    : null;
}

function parseEvents(raw) {
  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;
  return arr(raw);
}

function analysis(m) {
  if (!m.stats) {
    return {
      available: false,
      message: 'İstatistik verisi bekleniyor.',
      predictions: []
    };
  }

  const h = m.stats.home || {};
  const a = m.stats.away || {};

  const pressure =
    (Number(h.shots_on_target || 0) + Number(a.shots_on_target || 0)) * 5 +
    (Number(h.shots || 0) + Number(a.shots || 0)) * 1.5 +
    (Number(h.corners || 0) + Number(a.corners || 0)) * 2 +
    (Number(h.dangerous_attacks || 0) + Number(a.dangerous_attacks || 0)) * 0.35 +
    (Number(h.attacks || 0) + Number(a.attacks || 0)) * 0.05;

  const minute = Math.max(0, Number(m.minute) || 0);
  const rem = Math.max(0, 90 - minute);

  const p = Math.max(
    5,
    Math.min(95, Math.round(12 + pressure * Math.max(0.2, rem / 90)))
  );

  const predictions = [{
    type: 'remaining_match_goal',
    probability: p,
    prediction: p >= 50 ? 'OLUR' : 'OLMAZ',
    color: p >= 50 ? 'green' : 'red'
  }];

  if (
    minute <= 45 &&
    !['HT', 'HALF_TIME'].includes(String(m.status).toUpperCase())
  ) {
    const fp = Math.max(
      5,
      Math.min(
        95,
        Math.round(
          10 + pressure * Math.max(0.2, Math.max(0, 45 - minute) / 45)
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
    method: 'istatistik tabanlı sezgisel tahmin; garanti değildir',
    predictions
  };
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    let goals = [];
    let sports = [];

    try {
      goals = await getGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.error('GOAL API HATA:', e.message);
    }

    try {
      sports = await getSportFixtures();
      sourceErrors.sportapi = null;
    } catch (e) {
      sourceErrors.sportapi = e.message;
      console.error('SPORTAPI HATA:', e.message);
    }

    if (!goals.length && !sports.length) {
      throw new Error('İki veri kaynağından da maç alınamadı.');
    }

    const old = new Map(
      matches.map(m => [
        m.goalapi_id ? `g:${m.goalapi_id}` : `s:${m.sportapi_id}`,
        m
      ])
    );

    const combined = merge(sports, goals)
      .filter(m => !m.is_finished);

    matches = combined.map(m => {
      const prev = old.get(
        m.goalapi_id ? `g:${m.goalapi_id}` : `s:${m.sportapi_id}`
      );

      const x = {
        ...m,
        stats: prev?.stats || null,
        events: prev?.events || null,
        enriched_at: prev?.enriched_at || null
      };

      x.analysis = analysis(x);
      return x;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'MACLAR YENILENDI:',
      matches.length,
      'CANLI:',
      matches.filter(m => m.is_live).length,
      'GOAL:',
      goals.length,
      'SPORT:',
      sports.length
    );
  } catch (e) {
    lastError = e.message;
    console.error('YENILEME HATASI:', e.message);
  } finally {
    refreshing = false;
  }
}

async function enrichOne(m) {
  if (!m.goalapi_id) return;

  const id = encodeURIComponent(m.goalapi_id);

  const [stats, events] = await Promise.allSettled([
    goalGet(`/fixtures/${id}/statistics`),
    goalGet(`/fixtures/${id}/events`)
  ]);

  if (stats.status === 'fulfilled') {
    m.stats = parseStats(stats.value);
    console.log('GOAL API ISTATISTIK:', id, 'tanindi:', !!m.stats);
  } else {
    console.error('GOAL API ISTATISTIK HATA:', id, stats.reason.message);
  }

  if (events.status === 'fulfilled') {
    m.events = parseEvents(events.value);
    console.log('GOAL API OLAY:', id, 'adet:', m.events.length);
  } else {
    console.error('GOAL API OLAY HATA:', id, events.reason.message);
  }

  m.enriched_at = new Date().toISOString();
  m.analysis = analysis(m);
}

async function enrichMatches() {
  if (enriching || !matches.length) return;
  enriching = true;

  try {
    const liveList = matches.filter(
      m => m.is_live && !m.is_finished && m.goalapi_id
    );

    if (!liveList.length) return;

    for (let i = 0; i < Math.min(BATCH, liveList.length); i++) {
      const m = liveList[(enrichCursor + i) % liveList.length];
      await enrichOne(m);
    }

    enrichCursor = (enrichCursor + BATCH) % liveList.length;
  } finally {
    enriching = false;
  }
}

app.get('/', (req, res) => res.json({
  name: 'Goal Radar Backend',
  status: 'active',
  time: new Date().toISOString()
}));

app.get('/dashboard', (req, res) => res.type('html').send(`
<!doctype html>
<html lang="tr">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<body style="font-family:Arial;background:#101820;color:#fff;padding:24px">
<h1>Goal Radar Backend</h1>
<p>Sunucu aktif.</p>
<p>Maçlar: ${matches.length}</p>
<p>Canlı: ${matches.filter(m => m.is_live).length}</p>
<p>Son güncelleme: ${lastUpdate || 'Henüz yok'}</p>
<p>Hata: ${lastError || 'Yok'}</p>
<p><a style="color:#8ee6a8" href="/api/status">API durumu</a></p>
</body>
</html>
`));

app.get('/health', (req, res) => res.json({
  ok: true,
  status: 'active',
  last_update: lastUpdate,
  error: lastError
}));

app.get('/health/sportmonks', (req, res) => res.json({
  ok: true,
  status: 'active',
  sources: {
    goalapi: !!GOAL_KEY,
    sportapi: !!SPORT_KEY
  },
  last_update: lastUpdate
}));

app.get('/api/status', (req, res) => res.json({
  success: true,
  active: true,
  total: matches.length,
  live: matches.filter(m => m.is_live).length,
  last_update: lastUpdate,
  last_error: lastError,
  source_errors: sourceErrors,
  keys: {
    goalapi: !!GOAL_KEY,
    sportapi: !!SPORT_KEY
  }
}));

app.get('/api/matches', (req, res) => res.json({
  success: true,
  total: matches.length,
  data: matches
}));

app.get('/api/matches/today', (req, res) => res.json({
  success: true,
  total: matches.length,
  data: matches
}));

app.get('/api/matches/live', (req, res) => {
  const data = matches.filter(m => m.is_live && !m.is_finished);
  res.json({ success: true, total: data.length, data });
});

app.get('/api/matches/upcoming', (req, res) => {
  const data = matches.filter(m => !m.is_live && !m.is_finished);
  res.json({ success: true, total: data.length, data });
});

app.get('/api/analysis', (req, res) => {
  const data = matches.map(m => ({
    ...m,
    analysis: m.analysis || analysis(m)
  }));

  res.json({ success: true, total: data.length, data });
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

  res.json({
    success: true,
    data: { ...m, analysis: m.analysis || analysis(m) }
  });
});

app.post('/api/refresh', async (req, res) => {
  await refreshMatches();
  res.json({
    success: !lastError,
    error: lastError,
    total: matches.length
  });
});

app.listen(PORT, () => {
  console.log('GOAL RADAR BACKEND AKTIF:', PORT);
  console.log('SPORTAPI KEY:', !!SPORT_KEY, 'GOAL API KEY:', !!GOAL_KEY);

  refreshMatches();
  setInterval(refreshMatches, REFRESH_MS);
  setInterval(enrichMatches, ENRICH_MS);
});
                        
