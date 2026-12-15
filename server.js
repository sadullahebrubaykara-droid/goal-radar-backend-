
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';
const REFRESH_MS = Math.max(60000, Number(process.env.REFRESH_INTERVAL || 120000));
const ENRICH_MS = Math.max(60000, Number(process.env.ENRICH_INTERVAL || 120000));
const ENRICH_BATCH = Math.max(1, Math.min(10, Number(process.env.ENRICH_BATCH_SIZE || 3)));
const PAGE_SIZE = 100;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichCursor = 0;

function dateInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function clean(value) {
  return String(value ?? '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

function first(obj, paths, fallback = null) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split('.')) value = value?.[part];
    if (value !== undefined && value !== null) return value;
  }
  return fallback;
}

function listFrom(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ['data', 'results', 'fixtures', 'items', 'matches']) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  if (payload?.data && typeof payload.data === 'object') return listFrom(payload.data);
  return [];
}

async function requestJson(url, headers = {}) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(20000)
  });

  const body = await response.text();
  let json;

  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`JSON yanıtı okunamadı (HTTP ${response.status})`);
  }

  if (!response.ok || json?.success === false) {
    throw new Error(`HTTP ${response.status}: ${String(json?.message || json?.error || body).slice(0, 240)}`);
  }

  return json;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY tanımlı değil');

  console.log('GOAL API İSTEK:', path);

  const data = await requestJson(`${GOAL_BASE}${path}`, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });

  console.log('GOAL API HTTP: 200', path);
  return data;
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error('SPORTAPI_KEY tanımlı değil');

  console.log('SPORTAPI İSTEK:', path);

  const data = await requestJson(`${SPORT_BASE}${path}`, {
    'X-Api-Key': SPORTAPI_KEY
  });

  console.log('SPORTAPI HTTP: 200', path);
  return data;
}

function statusOf(m) {
  const s = first(m, [
    'matchStatus', 'status.short', 'status',
    'fixture.status.short', 'match_status'
  ], '');

  return typeof s === 'object'
    ? String(s.short || s.name || s.long || '')
    : String(s);
}

function minuteOf(m) {
  const n = Number(first(m, [
    'matchElapsed', 'elapsed', 'minute',
    'matchMinute', 'time.elapsed', 'status.elapsed'
  ], 0));

  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function liveStatus(status, m = {}) {
  const s = String(status).toUpperCase();

  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P',
    'FIRST_HALF', 'SECOND_HALF', 'HALF_TIME',
    'INPLAY', 'IN_PLAY', 'PLAYING'
  ].includes(s) || m.isLive === true || m.is_live === true;
}

function finishedStatus(status) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(status).toUpperCase());
}

function teamName(value, fallback) {
  if (typeof value === 'string') return value;

  if (value && typeof value === 'object') {
    return value.name || value.shortName || value.title || fallback;
  }

  return fallback;
}

function normalizeGoal(m) {
  const id = String(first(m, ['id', 'fixtureId', 'fixture_id'], ''));
  const status = statusOf(m);

  const hs = Number(first(m, [
    'homeTeamScore', 'homeScore', 'home_score',
    'score.home', 'goals.home'
  ], 0));

  const as = Number(first(m, [
    'awayTeamScore', 'awayScore', 'away_score',
    'score.away', 'goals.away'
  ], 0));

  return {
    id: `goalapi_${id}`,
    goalapi_id: id || null,
    sportapi_id: null,
    source: 'goalapi',

    home_team: teamName(first(m, [
      'homeTeamName', 'homeTeam.name', 'homeTeam',
      'home_team', 'home.name', 'home'
    ]), 'Ev sahibi'),

    away_team: teamName(first(m, [
      'awayTeamName', 'awayTeam.name', 'awayTeam',
      'away_team', 'away.name', 'away'
    ]), 'Deplasman'),

    home_score: Number.isFinite(hs) ? hs : 0,
    away_score: Number.isFinite(as) ? as : 0,

    league: teamName(first(m, [
      'league.name', 'league', 'competition.name', 'competition'
    ]), ''),

    date: first(m, ['kickoffUtc', 'date', 'startTime', 'matchDate']),
    status,
    period: String(first(m, ['matchPeriod', 'period'], '')),
    minute: minuteOf(m),
    is_live: liveStatus(status, m),
    is_finished: finishedStatus(status),

    stats: null,
    events: null,
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
}

function normalizeSport(m) {
  const id = String(first(m, ['id', 'fixture_id', 'fixture.id'], ''));
  const status = statusOf(m);

  const hs = Number(first(m, [
    'home_score', 'homeScore', 'goals.home', 'score.home'
  ], 0));

  const as = Number(first(m, [
    'away_score', 'awayScore', 'goals.away', 'score.away'
  ], 0));

  return {
    id: `sportapi_${id}`,
    goalapi_id: null,
    sportapi_id: id || null,
    source: 'sportapi',

    home_team: teamName(first(m, [
      'home_team', 'homeTeam.name', 'homeTeam',
      'home.name', 'home', 'homeTeamName'
    ]), 'Ev sahibi'),

    away_team: teamName(first(m, [
      'away_team', 'awayTeam.name', 'awayTeam',
      'away.name', 'away', 'awayTeamName'
    ]), 'Deplasman'),

    home_score: Number.isFinite(hs) ? hs : 0,
    away_score: Number.isFinite(as) ? as : 0,

    league: teamName(first(m, [
      'league.name', 'league', 'competition.name'
    ]), ''),

    date: first(m, ['date', 'fixture.date', 'kickoffUtc']),
    status,
    period: String(first(m, ['matchPeriod', 'period'], '')),
    minute: minuteOf(m),
    is_live: liveStatus(status, m),
    is_finished: finishedStatus(status),

    stats: null,
    events: null,
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
}

function sameMatch(a, b) {
  if (
    clean(a.home_team) !== clean(b.home_team) ||
    clean(a.away_team) !== clean(b.away_team)
  ) return false;

  if (
    a.date && b.date &&
    String(a.date).slice(0, 10) !== String(b.date).slice(0, 10)
  ) return false;

  return true;
}

function mergeMatches(sportList, goalList) {
  const result = [];
  const used = new Set();

  for (const s of sportList) {
    const g = goalList.find(
      x => !used.has(x.goalapi_id) && sameMatch(s, x)
    );

    if (!g) {
      result.push(s);
      continue;
    }

    used.add(g.goalapi_id);

    result.push({
      ...s,
      id: `goalapi_${g.goalapi_id}`,
      goalapi_id: g.goalapi_id,
      source: 'sportapi+goalapi',
      home_score: g.home_score,
      away_score: g.away_score,
      league: g.league || s.league,
      date: g.date || s.date,
      status: g.status || s.status,
      period: g.period || s.period,
      minute: Math.max(s.minute, g.minute),
      is_live: s.is_live || g.is_live,
      is_finished: s.is_finished || g.is_finished
    });
  }

  for (const g of goalList) {
    if (!used.has(g.goalapi_id)) result.push(g);
  }

  return result;
}

async function getGoalFixtures() {
  const all = [];
  const date = dateInZone();

  for (let page = 0; page < 20; page++) {
    const offset = page * PAGE_SIZE;

    const response = await goalGet(
      `/fixtures/date/${date}?limit=${PAGE_SIZE}&offset=${offset}`
    );

    const items = listFrom(response);
    all.push(...items);

    console.log(
      `GOAL API SAYFA ${page + 1}: ${items.length}, TOPLAM: ${all.length}`
    );

    if (
      items.length < PAGE_SIZE ||
      response?.pagination?.hasMore === false
    ) break;
  }

  return all.map(normalizeGoal).filter(m => m.goalapi_id);
}

async function getSportFixtures() {
  if (!SPORTAPI_KEY) return [];

  const response = await sportGet(`/fixtures/date/${dateInZone()}`);

  return listFrom(response)
    .map(normalizeSport)
    .filter(m => m.sportapi_id);
}

function preserveData(incoming) {
  const old = new Map();

  for (const m of matches) {
    if (m.goalapi_id) old.set(`g:${m.goalapi_id}`, m);
    if (m.sportapi_id) old.set(`s:${m.sportapi_id}`, m);
  }

  return incoming.map(m => {
    const previous =
      (m.goalapi_id && old.get(`g:${m.goalapi_id}`)) ||
      (m.sportapi_id && old.get(`s:${m.sportapi_id}`));

    if (!previous) return m;

    const merged = {
      ...m,
      stats: previous.stats || null,
      events: previous.events || null,
      enriched_at: previous.enriched_at || null
    };

    merged.analysis = calculateAnalysis(merged);
    return merged;
  });
}

function statRows(raw) {
  const candidates = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.fullTime,
    raw?.fullTime,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats,
    raw?.data?.statistics?.fullTime
  ];

  for (const c of candidates) {
    if (Array.isArray(c)) return c;
  }

  const found = [];

  function walk(v, depth = 0) {
    if (!v || depth > 8 || found.length) return;

    if (Array.isArray(v)) {
      if (
        v.some(x =>
          x && typeof x === 'object' &&
          (x.type || x.name || x.label)
        )
      ) {
        found.push(v);
        return;
      }

      for (const x of v) walk(x, depth + 1);
    } else if (typeof v === 'object') {
      for (const x of Object.values(v)) walk(x, depth + 1);
    }
  }

  walk(raw);
  return found[0] || [];
}

function num(v) {
  if (typeof v === 'object' && v) {
    return num(v.value ?? v.total ?? v.count);
  }

  const n = Number(
    String(v ?? '').replace('%', '').replace(',', '.').trim()
  );

  return Number.isFinite(n) ? n : null;
}

function normalizeStats(raw) {
  const aliases = {
    total: 'shots',
    shots: 'shots',
    totalshots: 'shots',
    shotstotal: 'shots',
    shotsontarget: 'shots_on_target',
    shotsongoal: 'shots_on_target',
    ontarget: 'shots_on_target',
    shotsofftarget: 'shots_off_target',
    shotsoffgoal: 'shots_off_target',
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
    yellowcards: 'yellow_cards',
    redcards: 'red_cards',
    fouls: 'fouls',
    offsides: 'offsides',
    saves: 'saves',
    passestotal: 'passes_total',
    passesaccurate: 'passes_accurate'
  };

  const out = { home: {}, away: {} };

  for (const row of statRows(raw)) {
    if (!row || typeof row !== 'object') continue;

    const key = aliases[
      clean(row.type || row.name || row.statistic || row.label || row.key || '')
    ];

    if (!key) continue;

    const h = num(
      row.home ?? row.homeValue ?? row.homeTeamValue ?? row.value?.home
    );

    const a = num(
      row.away ?? row.awayValue ?? row.awayTeamValue ?? row.value?.away
    );

    if (h !== null) out.home[key] = h;
    if (a !== null) out.away[key] = a;
  }

  for (const side of ['home', 'away']) {
    if (
      out[side].shots == null &&
      (
        out[side].shots_on_target != null ||
        out[side].shots_off_target != null ||
        out[side].shots_blocked != null
      )
    ) {
      out[side].shots =
        (out[side].shots_on_target || 0) +
        (out[side].shots_off_target || 0) +
        (out[side].shots_blocked || 0);
    }
  }

  return (
    Object.keys(out.home).length &&
    Object.keys(out.away).length
  ) ? out : null;
}

function normalizeEvents(raw) {
  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;
  return listFrom(raw);
}

function calculateAnalysis(match) {
  return {
    available: false,
    message: 'Geçmiş maç verileri doğrulanana kadar tahmin üretilmiyor.',
    predictions: [],
    first_half_probability: null,
    remaining_probability: null
  };
}
async function enrichOne(match) {
  const h = match.stats.home || {};
  const a = match.stats.away || {};

  const totalShots = (h.shots || 0) + (a.shots || 0);
  const onTarget = (h.shots_on_target || 0) + (a.shots_on_target || 0);
  const corners = (h.corners || 0) + (a.corners || 0);
  const dangerous = (h.dangerous_attacks || 0) + (a.dangerous_attacks || 0);

  const minute = Math.max(0, Number(match.minute || 0));

  if (
    totalShots === 0 &&
    onTarget === 0 &&
    corners === 0 &&
    dangerous === 0
  ) {
    return {
      available: false,
      message: 'Tahmin için yeterli istatistik yok.',
      predictions: []
    };
  }

  const pressure =
    onTarget * 8 +
    totalShots * 2 +
    corners * 2.5 +
    dangerous * 0.18;

  const remaining = Math.max(0, 90 - Math.min(minute, 90));
  const rawProbability = 12 + pressure * Math.max(0.2, remaining / 90);

  const probability = Math.max(
    5,
    Math.min(95, Math.round(rawProbability))
  );

  const remainingYes = probability >= 50;

  const predictions = [{
    type: 'remaining_match_goal',
    probability,
    prediction: remainingYes ? 'OLUR' : 'OLMAZ',
    color: remainingYes ? 'green' : 'red'
  }];

  const status = String(match.status || '').toUpperCase();
  let firstHalfProbability = null;

  if (
    minute <= 45 &&
    !['HT', 'HALF_TIME', 'DEVRE_ARASI', 'FT', 'AET', 'PEN'].includes(status)
  ) {
    const firstHalfRemaining = Math.max(0, 45 - minute);

    firstHalfProbability = Math.max(
      5,
      Math.min(
        95,
        Math.round(
          10 + pressure * Math.max(0.2, firstHalfRemaining / 45)
        )
      )
    );

    const firstHalfYes = firstHalfProbability >= 50;

    predictions.push({
      type: 'first_half_goal',
      probability: firstHalfProbability,
      prediction: firstHalfYes ? 'OLUR' : 'OLMAZ',
      color: firstHalfYes ? 'green' : 'red'
    });
  }

  return {
    available: true,
    message: 'İstatistiklerden hesaplanan tahmin (deneysel).',
    predictions,
    first_half_probability: firstHalfProbability,
    remaining_probability: probability
  };
}

async function enrichOne(match) {
  if (!match.goalapi_id || match.is_finished) return;

  const id = encodeURIComponent(match.goalapi_id);

  const tasks = await Promise.allSettled([
    goalGet(`/fixtures/${id}/statistics`),
    goalGet(`/fixtures/${id}/events`)
  ]);

  const statsResult = tasks[0];
  const eventsResult = tasks[1];

  if (statsResult.status === 'fulfilled') {
    match.stats = normalizeStats(statsResult.value) || match.stats;
  } else {
    console.log(
      'İSTATİSTİK HATASI:',
      match.id,
      statsResult.reason?.message
    );
  }

  if (eventsResult.status === 'fulfilled') {
    match.events = normalizeEvents(eventsResult.value) || match.events;
  } else {
    console.log(
      'OLAY HATASI:',
      match.id,
      eventsResult.reason?.message
    );
  }

  match.enriched_at = new Date().toISOString();
  match.analysis = calculateAnalysis(match);
}

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    let goalList = [];

    try {
      goalList = await getGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.error('GOAL API HATA:', e.message);
    }

    let sportList = [];

    if (SPORTAPI_KEY) {
      try {
        sportList = await getSportFixtures();
        sourceErrors.sportapi = null;
      } catch (e) {
        sourceErrors.sportapi = e.message;
        console.error('SPORTAPI HATA:', e.message);
      }
    } else {
      sourceErrors.sportapi = 'SPORTAPI_KEY kapalı; kaynak devre dışı.';
    }

    if (!goalList.length && !sportList.length) {
      throw new Error('Hiçbir veri kaynağından maç alınamadı.');
    }

    const combined = mergeMatches(sportList, goalList);
    matches = preserveData(combined);

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'TOPLAM MAÇ:',
      matches.length,
      'CANLI:',
      matches.filter(m => m.is_live && !m.is_finished).length,
      'GOAL API:',
      goalList.length,
      'SPORTAPI:',
      sportList.length
    );
  } catch (e) {
    lastError = e.message;
    console.error('YENİLEME HATASI:', e.message);
  } finally {
    refreshing = false;
  }
}

async function enrichBatch() {
  if (enriching) return;

  const candidates = matches.filter(m =>
    m.goalapi_id &&
    !m.is_finished &&
    (
      !m.enriched_at ||
      Date.now() - Date.parse(m.enriched_at) > ENRICH_MS
    )
  );

  if (!candidates.length) return;

  enriching = true;

  try {
    for (
      let i = 0;
      i < Math.min(ENRICH_BATCH, candidates.length);
      i++
    ) {
      const match = candidates[
        (enrichCursor + i) % candidates.length
      ];

      try {
        await enrichOne(match);
      } catch (e) {
        console.error('ANALİZ ZENGİNLEŞTİRME HATASI:', e.message);
      }
    }

    enrichCursor = (enrichCursor + ENRICH_BATCH) % candidates.length;
  } finally {
    enriching = false;
  }
}

function publicMatch(m) {
  return {
    ...m,
    analiz: m.analysis,
    istatistikler: m.stats,
    olaylar: m.events
  };
}

app.get('/', (_req, res) => {
  res.json({
    success: true,
    mesaj: 'Goal Radar Backend aktif',
    matches: matches.length
  });
});

app.get('/health', (_req, res) => {
  res.json({
    başarı: true,
    api_key: Boolean(GOAL_API_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    son_güncelleme: lastUpdate,
    toplam: matches.length,
    canlı: matches.filter(m => m.is_live && !m.is_finished).length,
    hatalar: sourceErrors,
    hata: lastError
  });
});

app.get('/health/sportmonks', (_req, res) => {
  res.json({
    success: true,
    goalapi_key: Boolean(GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    matches: matches.length,
    lastUpdate,
    sourceErrors
  });
});

app.get('/api/matches', (_req, res) => {
  res.json({
    başarı: true,
    toplam: matches.length,
    veri: matches.map(publicMatch)
  });
});

app.get('/api/matches/today', (_req, res) => {
  res.json({
    başarı: true,
    toplam: matches.length,
    veri: matches.map(publicMatch)
  });
});

app.get('/api/analysis', (_req, res) => {
  const data = matches
    .filter(m => m.is_live && !m.is_finished)
    .map(m => ({
      ...publicMatch(m),
      analiz: m.analysis
    }));

  res.json({
    başarı: true,
    toplam: data.length,
    veri: data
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
      başarı: false,
      hata: 'Maç bulunamadı.'
    });
  }

  return res.json({
    başarı: true,
    veri: publicMatch(m),
    analiz: m.analysis
  });
});

app.get('/dashboard', (_req, res) => {
  const live = matches.filter(m => m.is_live && !m.is_finished);

  res.type('html').send(`
    <!doctype html>
    <html lang="tr">
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Goal Radar</title>
    <style>
      body{font:16px Arial;background:#101820;color:#eef;padding:20px}
      h1{color:#75e0a2}
      .box{background:#1c2b36;padding:14px;margin:10px 0;border-radius:10px}
    </style>
    <h1>GOAL RADAR</h1>
    <div class="box">Toplam maç: ${matches.length}</div>
    <div class="box">Canlı maç: ${live.length}</div>
    <div class="box">Son güncelleme: ${lastUpdate || '-'}</div>
    <div class="box">Goal API: ${sourceErrors.goalapi || 'Bağlantı başarılı'}</div>
    <div class="box">SportAPI: ${sourceErrors.sportapi || (SPORTAPI_KEY ? 'Bağlantı başarılı' : 'Devre dışı')}</div>
    ${live.map(m => `
      <div class="box">
        <b>${m.home_team} ${m.home_score}-${m.away_score} ${m.away_team}</b>
        <br>${m.minute}' | ${m.analysis?.message || 'Analiz bekleniyor'}
      </div>
    `).join('')}
    </html>
  `);
});

app.use((err, _req, res, _next) => {
  console.error('EXPRESS HATA:', err);
  res.status(500).json({
    success: false,
    error: 'Sunucu hatası'
  });
});

app.listen(PORT, () => {
  console.log(`GOAL RADAR BACKEND AKTİF: ${PORT}`);
  console.log('SPORTAPI KEY:', Boolean(SPORTAPI_KEY));
  console.log('GOAL API KEY:', Boolean(GOAL_API_KEY));

  refreshMatches().then(() => enrichBatch());

  setInterval(refreshMatches, REFRESH_MS);
  setInterval(enrichBatch, ENRICH_MS);
});
