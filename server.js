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
const ENRICH_INTERVAL = Math.max(30000, Number(process.env.ENRICH_INTERVAL || 120000));
const ENRICH_BATCH_SIZE = Math.max(1, Number(process.env.ENRICH_BATCH_SIZE || 5));
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;
let sportApiBlockedUntil = 0;

function dateInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function clean(value) {
  return String(value ?? '').toLocaleLowerCase('en').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}
function first(obj, paths, fallback = null) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split('.')) value = value?.[part];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}
function listFrom(payload) {
  if (Array.isArray(payload)) return payload;
  const candidates = [payload?.data, payload?.results, payload?.fixtures,
    payload?.response, payload?.items, payload?.data?.fixtures,
    payload?.data?.items, payload?.data?.results];
  for (const item of candidates) if (Array.isArray(item)) return item;
  return [];
}
function teamName(value, fallback) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return value.name || value.shortName || value.title || fallback;
  return fallback;
}
function statusText(m) {
  const s = first(m, ['matchStatus', 'status.short', 'status', 'fixture.status.short', 'fixture.status', 'match_status'], '');
  return typeof s === 'object' ? String(s.short || s.name || s.long || '') : String(s);
}
function minuteOf(m) {
  const n = Number(first(m, ['matchElapsed', 'elapsed', 'minute', 'matchMinute', 'time.elapsed', 'status.elapsed'], 0));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}
function liveStatus(s, m) {
  return ['LIVE','1H','2H','HT','ET','P','INPLAY','IN_PLAY','PLAYING','FIRST_HALF','SECOND_HALF','HALF_TIME'].includes(String(s).toUpperCase()) || m?.is_live === true || m?.isLive === true;
}
function finishedStatus(s) {
  return ['FT','AET','PEN','FINISHED','FINISH','ENDED','COMPLETED'].includes(String(s).toUpperCase());
}
function normalizeMatch(m, source) {
  const goal = source === 'goalapi';
  const home = first(m, goal ? ['homeTeam.name','homeTeam','homeTeamName','home_team','home.name','home'] : ['home_team','homeTeam.name','homeTeam','home.name','home','teams.home.name']);
  const away = first(m, goal ? ['awayTeam.name','awayTeam','awayTeamName','away_team','away.name','away'] : ['away_team','awayTeam.name','awayTeam','away.name','away','teams.away.name']);
  const id = String(first(m, goal ? ['id','fixtureId','fixture_id'] : ['id','fixture_id','fixture.id'], ''));
  if (!id || !home || !away) return null;
  const status = statusText(m);
  const hs = Number(first(m, ['homeScore','home_score','homeTeam.score','score.home','goals.home'], 0));
  const as = Number(first(m, ['awayScore','away_score','awayTeam.score','score.away','goals.away'], 0));
  return {
    id: `${goal ? 'goalapi' : 'sportapi'}_${id}`,
    goalapi_id: goal ? id : null,
    sportapi_id: goal ? null : id,
    source,
    home_team: teamName(home, 'Ev sahibi'), away_team: teamName(away, 'Deplasman'),
    home_score: Number.isFinite(hs) ? hs : 0, away_score: Number.isFinite(as) ? as : 0,
    league: teamName(first(m, ['league.name','league','competition.name'], ''), ''),
    date: first(m, ['kickoffUtc','date','startTime','fixture.date'], null),
    status, period: String(first(m, ['matchPeriod','period'], '')),
    minute: minuteOf(m), is_live: liveStatus(status, m), is_finished: finishedStatus(status),
    stats: null, events: null, analysis: { available: false, predictions: [] }, enriched_at: null
  };
}
async function requestJson(url, headers = {}) {
  const response = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20000) });
  const body = await response.text();
  let json;
  try { json = JSON.parse(body); } catch { throw new Error(`JSON okunamadı (HTTP ${response.status})`); }
  if (!response.ok || json?.success === false) {
    const error = new Error(`HTTP ${response.status}: ${String(json?.message || json?.error || body).slice(0, 220)}`);
    error.status = response.status;
    if (response.status === 429) error.retryAfter = Number(response.headers.get('retry-after') || 0);
    throw error;
  }
  return json;
                  }
async function getGoalFixtures() {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY bulunamadı');
  const today = dateInZone();
  const all = [];

  for (let page = 0; page < GOAL_MAX_PAGES; page++) {
    const offset = page * GOAL_PAGE_SIZE;
    const url = `${GOAL_BASE}/fixtures/date/${today}?limit=${GOAL_PAGE_SIZE}&offset=${offset}`;
    const payload = await requestJson(url, {
      Authorization: `Bearer ${GOAL_API_KEY}`
    });

    let rows = listFrom(payload);
    if (!rows.length && Array.isArray(payload?.data?.match)) {
      rows = payload.data.match;
    }
    if (!rows.length && payload?.data?.match && typeof payload.data.match === 'object') {
      rows = [payload.data.match];
    }

    all.push(...rows);
    if (rows.length < GOAL_PAGE_SIZE) break;
  }

  return all.map(m => normalizeMatch(m, 'goalapi')).filter(Boolean);
}

async function getSportFixtures() {
  if (!SPORTAPI_KEY || Date.now() < sportApiBlockedUntil) return [];

  const today = dateInZone();
  const url = `${SPORT_BASE}/fixtures/date/${today}?limit=100`;

  try {
    const payload = await requestJson(url, {
      'X-Api-Key': SPORTAPI_KEY
    });
    sourceErrors.sportapi = null;
    return listFrom(payload)
      .map(m => normalizeMatch(m, 'sportapi'))
      .filter(Boolean);
  } catch (error) {
    sourceErrors.sportapi = error.message;

    if (error.status === 429) {
      sportApiBlockedUntil = Date.now() +
        Math.max(3600000, (error.retryAfter || 3600) * 1000);
    }
    throw error;
  }
}

function mergeMatches(goalMatches, sportMatches) {
  const result = [...goalMatches];
  const index = new Map();

  for (const match of result) {
    index.set(
      `${clean(match.home_team)}_${clean(match.away_team)}`,
      match
    );
  }

  for (const sport of sportMatches) {
    const key = `${clean(sport.home_team)}_${clean(sport.away_team)}`;
    const existing = index.get(key);

    if (existing) {
      existing.sportapi_id = sport.sportapi_id;
      if (!existing.league) existing.league = sport.league;
      if (!existing.date) existing.date = sport.date;
      if (!existing.is_live && sport.is_live) {
        existing.is_live = true;
        existing.minute = sport.minute;
        existing.status = sport.status;
      }
      if (existing.home_score === 0 && existing.away_score === 0 &&
          (sport.home_score > 0 || sport.away_score > 0)) {
        existing.home_score = sport.home_score;
        existing.away_score = sport.away_score;
      }
    } else {
      result.push(sport);
      index.set(key, sport);
    }
  }

  return result.filter(m => !m.is_finished);
}

function findStatisticRows(payload) {
  const possible = [
    payload?.data?.match?.fullTime,
    payload?.data?.match?.statistics,
    payload?.data?.statistics,
    payload?.statistics,
    payload?.data?.match?.firstHalf,
    payload?.data?.match?.secondHalf
  ];

  for (const rows of possible) {
    if (Array.isArray(rows) && rows.length) return rows;
  }

  return [];
}

function normalizeStats(payload) {
  const rows = findStatisticRows(payload);
  const stats = {};

  const aliases = {
    'corners': 'corners',
    'on target': 'shots_on_target',
    'shots on target': 'shots_on_target',
    'off target': 'shots_off_target',
    'shots off target': 'shots_off_target',
    'total shots': 'total_shots',
    'ball possession': 'possession',
    'possession': 'possession',
    'yellow cards': 'yellow_cards',
    'red cards': 'red_cards',
    'fouls': 'fouls',
    'offsides': 'offsides',
    'goalkeeper saves': 'saves',
    'saves': 'saves',
    'big chances': 'big_chances',
    'passes': 'passes',
    'accurate passes': 'accurate_passes'
  };

  for (const row of rows) {
    const type = clean(row?.type || row?.name || row?.label || '');
    const key = aliases[
      Object.keys(aliases).find(alias => clean(alias) === type)
    ];

    if (!key) continue;

    const home = Number(String(row.home ?? row.homeValue ?? 0).replace('%', ''));
    const away = Number(String(row.away ?? row.awayValue ?? 0).replace('%', ''));

    stats[key] = {
      home: Number.isFinite(home) ? home : 0,
      away: Number.isFinite(away) ? away : 0
    };
  }

  return Object.keys(stats).length ? stats : null;
}

function findEvents(payload) {
  const candidates = [
    payload?.data?.events,
    payload?.data?.match?.events,
    payload?.events,
    payload?.data
  ];

  for (const value of candidates) {
    if (Array.isArray(value)) return value;
  }

  return [];
}

async function getGoalMatchStatistics(id) {
  if (!GOAL_API_KEY || !id) return null;

  const url = `${GOAL_BASE}/fixtures/${encodeURIComponent(id)}/statistics`;
  const payload = await requestJson(url, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });

  return normalizeStats(payload);
}

async function getGoalMatchEvents(id) {
  if (!GOAL_API_KEY || !id) return [];

  const url = `${GOAL_BASE}/fixtures/${encodeURIComponent(id)}/events`;
  const payload = await requestJson(url, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });

  return findEvents(payload);
      }
function calculateAnalysis(match) {
  const minute = Math.min(120, Math.max(0, Number(match.minute || 0)));
  const score = Number(match.home_score || 0) + Number(match.away_score || 0);
  const stats = match.stats || {};

  const shots = Number(stats.shots_on_target?.home || 0) +
    Number(stats.shots_on_target?.away || 0);
  const corners = Number(stats.corners?.home || 0) +
    Number(stats.corners?.away || 0);
  const totalShots = Number(stats.total_shots?.home || 0) +
    Number(stats.total_shots?.away || 0);

  const activity = shots * 2 + corners + totalShots * 0.4;
  const timeFactor = Math.max(0, (95 - minute) / 95);

  let remainingProbability = 25 + activity * 1.8 + timeFactor * 12;
  if (score >= 4) remainingProbability -= 8;
  if (minute >= 85) remainingProbability -= 8;
  remainingProbability = Math.max(5, Math.min(90, remainingProbability));

  const firstHalfProbability = minute >= 45
    ? 0
    : Math.max(5, Math.min(90,
        28 + activity * 1.5 + Math.max(0, (45 - minute)) * 0.35
      ));

  const hasStats = Object.keys(stats).length > 0;
  const available = hasStats || (Array.isArray(match.events) && match.events.length > 0);

  return {
    available,
    method: 'Basit istatistik tabanlı tahmin; garanti değildir.',
    minute,
    score,
    first_half_goal: {
      probability: Math.round(firstHalfProbability),
      prediction: firstHalfProbability >= 50 ? 'OLUR' : 'OLMAZ'
    },
    remaining_match_goal: {
      probability: Math.round(remainingProbability),
      prediction: remainingProbability >= 50 ? 'OLUR' : 'OLMAZ'
    },
    stats_recognized: hasStats,
    updated_at: new Date().toISOString()
  };
}

async function enrichMatch(match) {
  if (!match || !match.goalapi_id || !match.is_live) return match;

  const results = await Promise.allSettled([
    getGoalMatchStatistics(match.goalapi_id),
    getGoalMatchEvents(match.goalapi_id)
  ]);

  if (results[0].status === 'fulfilled' && results[0].value) {
    match.stats = results[0].value;
  }

  if (results[1].status === 'fulfilled') {
    match.events = results[1].value;
  }

  match.analysis = calculateAnalysis(match);
  match.enriched_at = new Date().toISOString();

  return match;
}

async function refreshMatches() {
  if (refreshing) return { success: false, message: 'Güncelleme zaten devam ediyor.' };
  refreshing = true;

  try {
    let goalMatches = [];
    let sportMatches = [];

    try {
      goalMatches = await getGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (error) {
      sourceErrors.goalapi = error.message;
      console.error('GOAL API HATA:', error.message);
    }

    try {
      sportMatches = await getSportFixtures();
    } catch (error) {
      console.error('SPORTAPI HATA:', error.message);
    }

    if (!goalMatches.length && !sportMatches.length) {
      throw new Error('Hiçbir veri kaynağından maç alınamadı.');
    }

    matches = mergeMatches(goalMatches, sportMatches);
    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log('GOAL RADAR MAÇLAR:', matches.length);
    console.log('GOAL API:', goalMatches.length, 'SPORTAPI:', sportMatches.length);

    return {
      success: true,
      total: matches.length,
      goalapi: goalMatches.length,
      sportapi: sportMatches.length
    };
  } catch (error) {
    lastError = error.message;
    console.error('MAÇ GÜNCELLEME HATASI:', error.message);
    return { success: false, message: error.message };
  } finally {
    refreshing = false;
  }
}

async function enrichMatches() {
  if (enriching) return;
  enriching = true;

  try {
    const liveMatches = matches.filter(match =>
      match.is_live && match.goalapi_id &&
      (!match.enriched_at ||
       Date.now() - new Date(match.enriched_at).getTime() >= ENRICH_INTERVAL)
    );

    if (!liveMatches.length) return;

    const batch = [];
    for (let i = 0; i < Math.min(ENRICH_BATCH_SIZE, liveMatches.length); i++) {
      const index = (enrichIndex + i) % liveMatches.length;
      batch.push(liveMatches[index]);
    }

    enrichIndex = (enrichIndex + batch.length) % liveMatches.length;

    for (const match of batch) {
      try {
        await enrichMatch(match);
      } catch (error) {
        console.error('MAÇ ANALİZ HATASI:', match.id, error.message);
      }
    }
  } finally {
    enriching = false;
  }
}

function publicMatch(match) {
  return {
    ...match,
    analysis: match.analysis || { available: false, predictions: [] }
  };
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar Backend',
    status: 'active',
    dashboard: '/dashboard',
    matches: '/api/matches',
    analysis: '/api/analysis'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    last_update: lastUpdate,
    total_matches: matches.length,
    refreshing,
    enriching,
    errors: sourceErrors
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    goalapi_key: Boolean(GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    last_update: lastUpdate,
    total_matches: matches.length,
    errors: sourceErrors
  });
});

app.get('/api/matches', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    last_update: lastUpdate,
    data: matches.map(publicMatch)
  });
});

app.get('/api/matches/today', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    last_update: lastUpdate,
    data: matches.map(publicMatch)
  });
});

app.get('/api/analysis', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches.map(match => ({
      id: match.id,
      home_team: match.home_team,
      away_team: match.away_team,
      score: `${match.home_score}-${match.away_score}`,
      minute: match.minute,
      status: match.status,
      analysis: match.analysis
    }))
  });
});

app.get('/dashboard', (req, res) => {
  const live = matches.filter(match => match.is_live);

  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial,sans-serif;background:#101827;color:#fff;padding:20px}
.card{background:#1e293b;padding:14px;margin:12px 0;border-radius:10px}
.green{color:#4ade80}.red{color:#f87171}
small{color:#cbd5e1}
</style>
</head>
<body>
<h1>GOAL RADAR</h1>
<p>Sunucu aktif</p>
<p>Toplam maç: ${matches.length}</p>
<p>Canlı maç: ${live.length}</p>
<p>Son güncelleme: ${lastUpdate || 'Henüz yok'}</p>
<div id="matches"></div>
<script>
async function load(){
 try{
  const r=await fetch('/api/matches');
  const j=await r.json();
  document.getElementById('matches').innerHTML=(j.data||[])
   .filter(m=>m.is_live)
   .map(m=>'<div class="card"><b>'+m.home_team+' '+m.home_score+' - '+m.away_score+' '+m.away_team+'</b><br><small>'+m.minute+' dakika | '+m.status+'</small></div>')
   .join('');
 }catch(e){}
}
load();
setInterval(load,30000);
</script>
</body>
</html>`);
});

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
  
