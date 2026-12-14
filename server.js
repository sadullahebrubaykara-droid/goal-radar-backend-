
'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';
const REFRESH_INTERVAL = Math.max(60000, Number(process.env.REFRESH_INTERVAL || 120000));
const ENRICH_INTERVAL = Math.max(60000, Number(process.env.ENRICH_INTERVAL || 120000));
const ENRICH_BATCH_SIZE = Math.max(1, Number(process.env.ENRICH_BATCH_SIZE || 5));
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let sportBlockedUntil = 0;
let enrichCursor = 0;

function todayInZone() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const get = type => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function clean(value) {
  return String(value ?? '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

function pick(obj, paths, fallback = null) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split('.')) value = value?.[part];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

function asName(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return value.name || value.shortName || value.title || fallback;
  return fallback;
}

function unwrapList(payload) {
  const candidates = [
    payload, payload?.data, payload?.results, payload?.fixtures,
    payload?.response, payload?.items, payload?.data?.fixtures,
    payload?.data?.results, payload?.data?.items
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function getStatus(m) {
  const value = pick(m, [
    'matchStatus', 'status.short', 'status',
    'fixture.status.short', 'fixture.status', 'match_status'
  ], '');
  return typeof value === 'object'
    ? String(value.short || value.name || value.long || '')
    : String(value);
}

function getMinute(m) {
  const value = Number(pick(m, [
    'matchElapsed', 'elapsed', 'minute', 'matchMinute',
    'time.elapsed', 'status.elapsed'
  ], 0));
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function isLive(status, m) {
  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P', 'INPLAY',
    'IN_PLAY', 'PLAYING', 'FIRST_HALF', 'SECOND_HALF',
    'HALF_TIME', 'İLK_YARI', 'İKİNCİ_YARI', 'DEVRE_ARASI'
  ].includes(String(status).toUpperCase()) ||
    m?.is_live === true || m?.isLive === true;
}

function isFinished(status) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(status).toUpperCase());
}

function normalizeMatch(m, source) {
  const home = pick(m, [
    'homeTeam.name', 'homeTeam', 'homeTeamName',
    'home_team', 'home.name', 'home', 'teams.home.name'
  ]);
  const away = pick(m, [
    'awayTeam.name', 'awayTeam', 'awayTeamName',
    'away_team', 'away.name', 'away', 'teams.away.name'
  ]);
  const id = String(pick(m, [
    'id', 'fixtureId', 'fixture_id', 'fixture.id'
  ], ''));

  if (!id || !home || !away) return null;

  const status = getStatus(m);
  const hs = Number(pick(m, [
    'homeScore', 'home_score', 'homeTeam.score',
    'score.home', 'goals.home'
  ], 0));
  const as = Number(pick(m, [
    'awayScore', 'away_score', 'awayTeam.score',
    'score.away', 'goals.away'
  ], 0));

  return {
    id: `${source}_${id}`,
    goalapi_id: source === 'goalapi' ? id : null,
    sportapi_id: source === 'sportapi' ? id : null,
    source,
    home_team: asName(home, 'Ev sahibi'),
    away_team: asName(away, 'Deplasman'),
    home_score: Number.isFinite(hs) ? hs : 0,
    away_score: Number.isFinite(as) ? as : 0,
    league: asName(pick(m, ['league.name', 'league', 'competition.name']), ''),
    date: pick(m, ['kickoffUtc', 'date', 'startTime', 'fixture.date']),
    status,
    period: String(pick(m, ['matchPeriod', 'period'], '')),
    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),
    stats: null,
    events: [],
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
}

async function apiRequest(url, headers = {}) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(20000)
  });

  const body = await response.text();
  let data;

  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`JSON okunamadı (HTTP ${response.status})`);
  }

  if (!response.ok || data?.success === false) {
    const error = new Error(
      `HTTP ${response.status}: ${String(data?.message || data?.error || body).slice(0, 220)}`
    );
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('retry-after') || 0);
    throw error;
  }

  return data;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY bulunamadı');
  return apiRequest(`${GOAL_BASE}${path}`, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });
}

async function sportGet(path) {
  if (!SPORTAPI_KEY || Date.now() < sportBlockedUntil) return null;
  return apiRequest(`${SPORT_BASE}${path}`, {
    'X-Api-Key': SPORTAPI_KEY
  });
}

async function getGoalFixtures() {
  const all = [];
  const date = todayInZone();

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const payload = await goalGet(
      `/fixtures/date/${date}?limit=${PAGE_SIZE}&offset=${offset}`
    );

    let rows = unwrapList(payload);

    if (!rows.length && payload?.data?.match &&
        !Array.isArray(payload.data.match)) {
      rows = [payload.data.match];
    }

    all.push(...rows);
    console.log(
      'GOAL API SAYFA:', page + 1,
      'MAC:', rows.length,
      'TOPLAM:', all.length
    );

    if (rows.length < PAGE_SIZE) break;
  }

  return all.map(m => normalizeMatch(m, 'goalapi')).filter(Boolean);
}

async function getSportFixtures() {
  if (!SPORTAPI_KEY || Date.now() < sportBlockedUntil) return [];

  try {
    const payload = await sportGet(
      `/fixtures/date/${todayInZone()}?limit=100`
    );
    sourceErrors.sportapi = null;

    return unwrapList(payload)
      .map(m => normalizeMatch(m, 'sportapi'))
      .filter(Boolean);
  } catch (error) {
    sourceErrors.sportapi = error.message;

    if (error.status === 429) {
      sportBlockedUntil = Date.now() +
        Math.max(3600000, (error.retryAfter || 3600) * 1000);
    }

    console.error('SPORTAPI HATA:', error.message);
    return [];
  }
}

function mergeMatches(goalRows, sportRows) {
  const result = [...goalRows];
  const byTeams = new Map(
    result.map(m => [
      `${clean(m.home_team)}_${clean(m.away_team)}`, m
    ])
  );

  for (const sport of sportRows) {
    const key = `${clean(sport.home_team)}_${clean(sport.away_team)}`;
    const goal = byTeams.get(key);

    if (!goal) {
      result.push(sport);
      byTeams.set(key, sport);
      continue;
    }

    goal.sportapi_id = sport.sportapi_id;
    if (!goal.league) goal.league = sport.league;
    if (!goal.date) goal.date = sport.date;

    if (sport.home_score + sport.away_score >
        goal.home_score + goal.away_score) {
      goal.home_score = sport.home_score;
      goal.away_score = sport.away_score;
    }

    if (sport.is_live && !goal.is_live) {
      goal.is_live = true;
      goal.minute = sport.minute;
      goal.status = sport.status;
    }

    goal.is_finished = goal.is_finished || sport.is_finished;
  }

  return result.filter(m => !m.is_finished);
}
function statisticRows(payload) {
  const candidates = [
    payload?.data?.match?.fullTime,
    payload?.data?.match?.statistics,
    payload?.data?.statistics,
    payload?.statistics,
    payload?.data?.match?.firstHalf,
    payload?.data?.match?.secondHalf
  ];

  return candidates.find(Array.isArray) || [];
}

function normalizeStats(payload) {
  const rows = statisticRows(payload);

  const aliases = {
    corners: 'corners',
    'on target': 'shots_on_target',
    'shots on target': 'shots_on_target',
    'off target': 'shots_off_target',
    'shots off target': 'shots_off_target',
    'total shots': 'shots',
    shots: 'shots',
    'ball possession': 'possession',
    possession: 'possession',
    'yellow cards': 'yellow_cards',
    'red cards': 'red_cards',
    fouls: 'fouls',
    offsides: 'offsides',
    saves: 'saves',
    'goalkeeper saves': 'saves',
    'dangerous attacks': 'dangerous_attacks',
    attacks: 'attacks'
  };

  const result = { home: {}, away: {} };

  for (const row of rows) {
    const label = String(
      row?.type || row?.name || row?.label || ''
    ).toLowerCase().trim();

    const key = aliases[label];
    if (!key) continue;

    const parse = value => {
      const n = Number(
        String(value ?? '').replace('%', '').replace(',', '.').trim()
      );
      return Number.isFinite(n) ? n : null;
    };

    const home = parse(row.home ?? row.homeValue);
    const away = parse(row.away ?? row.awayValue);

    if (home !== null && away !== null) {
      result.home[key] = home;
      result.away[key] = away;
    }
  }

  if (Object.keys(result.home).length &&
      Object.keys(result.away).length) {
    return result;
  }

  return null;
}

function normalizeEvents(payload) {
  const candidates = [
    payload?.data?.events,
    payload?.data?.match?.events,
    payload?.events,
    payload?.data
  ];

  return candidates.find(Array.isArray) || [];
}

async function getGoalStatistics(id) {
  const payload = await goalGet(
    `/fixtures/${encodeURIComponent(id)}/statistics`
  );
  return normalizeStats(payload);
}

async function getGoalEvents(id) {
  const payload = await goalGet(
    `/fixtures/${encodeURIComponent(id)}/events`
  );
  return normalizeEvents(payload);
}

function calculateAnalysis(match) {
  const stats = match.stats;

  if (!stats) {
    return {
      available: false,
      message: 'İstatistik verisi bekleniyor.',
      predictions: []
    };
  }

  const h = stats.home || {};
  const a = stats.away || {};

  const shots = Number(h.shots || 0) + Number(a.shots || 0);
  const target =
    Number(h.shots_on_target || 0) +
    Number(a.shots_on_target || 0);
  const corners =
    Number(h.corners || 0) + Number(a.corners || 0);

  const pressure = target * 5 + shots * 1.5 + corners * 2;
  const minute = Number(match.minute || 0);
  const remaining = Math.max(0, 95 - minute);

  const remainingProbability = Math.max(
    5,
    Math.min(
      95,
      Math.round(12 + pressure * Math.max(0.2, remaining / 90))
    )
  );

  const predictions = [{
    type: 'remaining_match_goal',
    probability: remainingProbability,
    prediction: remainingProbability >= 50 ? 'OLUR' : 'OLMAZ',
    color: remainingProbability >= 50 ? 'green' : 'red'
  }];

  const status = String(match.status || '').toUpperCase();

  if (minute < 45 &&
      !['HT', 'HALF_TIME', 'DEVRE_ARASI'].includes(status)) {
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
    method: 'İstatistik tabanlı yaklaşık tahmin; garanti değildir.',
    minute,
    predictions,
    updated_at: new Date().toISOString()
  };
}

async function enrichMatch(match) {
  if (!match.goalapi_id || !match.is_live) return;

  const [statsResult, eventsResult] = await Promise.allSettled([
    getGoalStatistics(match.goalapi_id),
    getGoalEvents(match.goalapi_id)
  ]);

  if (statsResult.status === 'fulfilled' && statsResult.value) {
    match.stats = statsResult.value;
  }

  if (eventsResult.status === 'fulfilled') {
    match.events = eventsResult.value;
  }

  if (statsResult.status === 'rejected') {
    console.error(
      'STATISTICS HATA:',
      match.goalapi_id,
      statsResult.reason.message
    );
  }

  if (eventsResult.status === 'rejected') {
    console.error(
      'EVENTS HATA:',
      match.goalapi_id,
      eventsResult.reason.message
    );
  }

  match.analysis = calculateAnalysis(match);
  match.enriched_at = new Date().toISOString();
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    let goalRows = [];

    try {
      goalRows = await getGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (error) {
      sourceErrors.goalapi = error.message;
      console.error('GOAL API HATA:', error.message);
    }

    const sportRows = await getSportFixtures();

    if (!goalRows.length && !sportRows.length) {
      throw new Error('Hiçbir veri kaynağından maç alınamadı.');
    }

    const previous = new Map(
      matches
        .filter(m => m.goalapi_id)
        .map(m => [String(m.goalapi_id), m])
    );

    matches = mergeMatches(goalRows, sportRows).map(m => {
      const old = m.goalapi_id
        ? previous.get(String(m.goalapi_id))
        : null;

      if (old) {
        m.stats = old.stats;
        m.events = old.events || [];
        m.enriched_at = old.enriched_at;
      }

      m.analysis = calculateAnalysis(m);
      return m;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'GOAL RADAR MAÇLAR:',
      matches.length,
      'GOAL API:',
      goalRows.length,
      'SPORTAPI:',
      sportRows.length
    );
  } catch (error) {
    lastError = error.message;
    console.error('GÜNCELLEME HATASI:', error.message);
  } finally {
    refreshing = false;
  }
}

async function enrichMatches() {
  if (enriching) return;
  enriching = true;

  try {
    const live = matches.filter(m =>
      m.is_live &&
      m.goalapi_id &&
      (!m.enriched_at ||
       Date.now() - new Date(m.enriched_at).getTime() >= ENRICH_INTERVAL)
    );

    if (!live.length) return;

    for (let i = 0; i < Math.min(ENRICH_BATCH_SIZE, live.length); i++) {
      const match = live[(enrichCursor + i) % live.length];

      try {
        await enrichMatch(match);
      } catch (error) {
        console.error('ANALİZ HATASI:', match.id, error.message);
      }
    }

    enrichCursor = (enrichCursor + ENRICH_BATCH_SIZE) % live.length;
  } finally {
    enriching = false;
  }
}

app.get('/', (req, res) => res.json({
  success: true,
  name: 'Goal Radar Backend',
  status: 'active',
  dashboard: '/dashboard'
}));

app.get('/health', (req, res) => res.json({
  success: true,
  status: 'active',
  last_update: lastUpdate,
  total_matches: matches.length,
  last_error: lastError,
  errors: sourceErrors
}));

app.get('/health/sportmonks', (req, res) => res.json({
  success: true,
  status: 'active',
  goalapi_key: Boolean(GOAL_API_KEY),
  sportapi_key: Boolean(SPORTAPI_KEY),
  total_matches: matches.length,
  last_update: lastUpdate,
  errors: sourceErrors
}));

app.get('/api/matches', (req, res) => res.json({
  success: true,
  total: matches.length,
  last_update: lastUpdate,
  data: matches
}));

app.get('/api/matches/today', (req, res) => res.json({
  success: true,
  total: matches.length,
  last_update: lastUpdate,
  data: matches
}));

app.get('/api/analysis', (req, res) => res.json({
  success: true,
  total: matches.length,
  data: matches.map(m => ({
    id: m.id,
    home_team: m.home_team,
    away_team: m.away_team,
    score: `${m.home_score}-${m.away_score}`,
    minute: m.minute,
    status: m.status,
    analysis: m.analysis
  }))
}));

app.get('/dashboard', (req, res) => res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial;background:#101827;color:white;padding:18px}
.card{background:#1e293b;padding:14px;margin:10px 0;border-radius:9px}
</style>
</head>
<body>
<h1>GOAL RADAR</h1>
<p>Toplam maç: ${matches.length}</p>
<p>Canlı maç: ${matches.filter(m => m.is_live).length}</p>
<div id="list"></div>
<script>
async function load(){
 try{
  const r=await fetch('/api/matches');
  const j=await r.json();
  document.getElementById('list').innerHTML=(j.data||[])
   .filter(m=>m.is_live)
   .map(m=>'<div class="card"><b>'+m.home_team+' '+m.home_score+' - '+m.away_score+' '+m.away_team+'</b><br>'+m.minute+' dk</div>')
   .join('');
 }catch(e){}
}
load();
setInterval(load,30000);
</script>
</body>
</html>`));

app.use((error, req, res, next) => {
  console.error('SUNUCU HATASI:', error.message);
  res.status(500).json({
    success: false,
    message: 'Sunucu hatası'
  });
});

async function startServer() {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('GOAL RADAR AKTİF:', PORT);
    console.log('GOAL API ANAHTARI:', Boolean(GOAL_API_KEY));
    console.log('SPORTAPI ANAHTARI:', Boolean(SPORTAPI_KEY));
  });

  await refreshMatches();
  await enrichMatches();

  setInterval(refreshMatches, REFRESH_INTERVAL);
  setInterval(enrichMatches, ENRICH_INTERVAL);
}

startServer().catch(error => {
  console.error('BAŞLATMA HATASI:', error);
  process.exit(1);
});  
