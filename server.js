'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';

const GOAL_API_KEY = process.env.GOAL_API_KEY;
const SPORTAPI_KEY = process.env.SPORTAPI_KEY;

const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';

const REFRESH_INTERVAL = Number(process.env.REFRESH_INTERVAL || 120000);
const ENRICH_INTERVAL = Number(process.env.ENRICH_INTERVAL || 120000);

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = {
  goalapi: null,
  sportapi: null
};

let refreshing = false;
let enriching = false;

function today() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const get = type => parts.find(p => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function cleanText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function getValue(obj, paths) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split('.')) {
      value = value?.[part];
    }
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function unwrap(payload) {
  if (Array.isArray(payload)) return payload;

  const paths = [
    payload?.data,
    payload?.results,
    payload?.fixtures,
    payload?.response,
    payload?.items,
    payload?.data?.fixtures,
    payload?.data?.results
  ];

  for (const value of paths) {
    if (Array.isArray(value)) return value;
  }

  return [];
}

function teamName(value, fallback) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    return value.name || value.shortName || value.title || fallback;
  }
  return fallback;
}

function getStatus(match) {
  const value = getValue(match, [
    'matchStatus',
    'status.short',
    'status',
    'fixture.status.short',
    'fixture.status',
    'match_status'
  ]);

  if (value && typeof value === 'object') {
    return String(value.short || value.name || value.long || '');
  }

  return String(value || '');
}

function getMinute(match) {
  const value = getValue(match, [
    'matchElapsed',
    'elapsed',
    'minute',
    'matchMinute',
    'time.elapsed',
    'status.elapsed'
  ]);

  const minute = Number(value);
  return Number.isFinite(minute) ? minute : 0;
}

function isLive(status, match) {
  const value = String(status || '').toUpperCase();

  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P',
    'FIRST_HALF', 'SECOND_HALF', 'HALF_TIME',
    'INPLAY', 'IN_PLAY', 'PLAYING'
  ].includes(value) ||
    match?.is_live === true ||
    match?.isLive === true;
}

function isFinished(status) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(status || '').toUpperCase());
}

function normalizeMatch(match, source) {
  const goal = source === 'goalapi';

  const home = getValue(match, goal
    ? ['homeTeam.name', 'homeTeam', 'homeTeamName', 'home_team', 'home.name', 'home']
    : ['home_team', 'homeTeam.name', 'homeTeam', 'home.name', 'home', 'teams.home.name']);

  const away = getValue(match, goal
    ? ['awayTeam.name', 'awayTeam', 'awayTeamName', 'away_team', 'away.name', 'away']
    : ['away_team', 'awayTeam.name', 'awayTeam', 'away.name', 'away', 'teams.away.name']);

  const id = String(getValue(match, [
    'id', 'fixtureId', 'fixture_id', 'fixture.id'
  ]) || '');

  if (!id || !home || !away) return null;

  const status = getStatus(match);

  return {
    id: `${source}_${id}`,
    goalapi_id: goal ? id : null,
    sportapi_id: goal ? null : id,
    source,
    home_team: teamName(home, 'Ev sahibi'),
    away_team: teamName(away, 'Deplasman'),
    home_score: Number(getValue(match, [
      'homeScore', 'home_score', 'goals.home', 'score.home', 'homeTeam.score'
    ]) || 0),
    away_score: Number(getValue(match, [
      'awayScore', 'away_score', 'goals.away', 'score.away', 'awayTeam.score'
    ]) || 0),
    league: teamName(getValue(match, [
      'league.name', 'league', 'competition.name'
    ]), ''),
    date: getValue(match, [
      'kickoffUtc', 'date', 'startTime', 'fixture.date'
    ]),
    status,
    minute: getMinute(match),
    is_live: isLive(status, match),
    is_finished: isFinished(status),
    stats: null,
    events: null,
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
    }
async function requestJson(url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    });

    const text = await response.text();

    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`JSON okunamadı: HTTP ${response.status}`);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${JSON.stringify(payload).slice(0, 250)}`);
    }

    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchGoalApi(date) {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY bulunamadı');

  let all = [];
  let offset = 0;
  const limit = 100;

  for (let page = 0; page < 10; page++) {
    const url =
      `${GOAL_BASE}/fixtures/date/${date}?limit=${limit}&offset=${offset}`;

    console.log('GOAL API İSTEK:', url);

    const payload = await requestJson(url, {
      Authorization: `Bearer ${GOAL_API_KEY}`,
      Accept: 'application/json'
    });

    const rows = unwrap(payload);
    console.log('GOAL API SAYFA:', rows.length);

    all = all.concat(rows);

    if (rows.length < limit) break;
    offset += limit;
  }

  return all
    .map(item => normalizeMatch(item, 'goalapi'))
    .filter(Boolean);
}

async function fetchSportApi(date) {
  if (!SPORTAPI_KEY) throw new Error('SPORTAPI_KEY bulunamadı');

  const url = `${SPORT_BASE}/fixtures/date/${date}?limit=100`;

  console.log('SPORTAPI İSTEK:', url);

  const payload = await requestJson(url, {
    'X-Api-Key': SPORTAPI_KEY,
    Accept: 'application/json'
  });

  return unwrap(payload)
    .map(item => normalizeMatch(item, 'sportapi'))
    .filter(Boolean);
}

function matchKey(match) {
  return `${cleanText(match.home_team)}_${cleanText(match.away_team)}`;
}

function mergeMatches(primary, secondary) {
  const result = new Map();

  for (const match of primary) {
    result.set(matchKey(match), match);
  }

  for (const match of secondary) {
    const key = matchKey(match);
    const existing = result.get(key);

    if (!existing) {
      result.set(key, match);
      continue;
    }

    if (existing.goalapi_id && !existing.sportapi_id) {
      existing.sportapi_id = match.sportapi_id;
    }

    if (!existing.league && match.league) {
      existing.league = match.league;
    }

    if (!existing.date && match.date) {
      existing.date = match.date;
    }

    if (match.is_live) {
      existing.is_live = true;
      existing.minute = Math.max(existing.minute || 0, match.minute || 0);
      existing.status = match.status || existing.status;
    }

    if (match.home_score !== null) {
      existing.home_score = match.home_score;
    }

    if (match.away_score !== null) {
      existing.away_score = match.away_score;
    }
  }

  return Array.from(result.values());
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  const date = today();
  let goalRows = [];
  let sportRows = [];

  try {
    try {
      goalRows = await fetchGoalApi(date);
      sourceErrors.goalapi = null;
      console.log('GOAL API MAÇ SAYISI:', goalRows.length);
    } catch (error) {
      sourceErrors.goalapi = error.message;
      console.error('GOAL API HATASI:', error.message);
    }

    if (goalRows.length === 0) {
      try {
        sportRows = await fetchSportApi(date);
        sourceErrors.sportapi = null;
        console.log('SPORTAPI MAÇ SAYISI:', sportRows.length);
      } catch (error) {
        sourceErrors.sportapi = error.message;
        console.error('SPORTAPI HATASI:', error.message);
      }
    } else {
      console.log('GOAL API ANA KAYNAK OLARAK KULLANILDI');
    }

    if (goalRows.length || sportRows.length) {
      matches = mergeMatches(goalRows, sportRows)
        .filter(match => !match.is_finished);

      lastUpdate = new Date().toISOString();
      lastError = null;
      console.log('TOPLAM MAÇ:', matches.length);
    } else {
      lastError = 'İki veri kaynağından da maç alınamadı';
      console.error(lastError);
    }
  } finally {
    refreshing = false;
  }
      }
function parseStatistics(payload) {
  const root = payload?.data?.match || payload?.data || payload;
  const fullTime = root?.fullTime || root?.statistics || [];

  const result = {};

  if (Array.isArray(fullTime)) {
    for (const item of fullTime) {
      const key = cleanText(item.type || item.name || '');
      const home = Number(String(item.home ?? '').replace('%', ''));
      const away = Number(String(item.away ?? '').replace('%', ''));

      if (key.includes('ontarget') || key.includes('shotsontarget')) {
        result.shots_on_target_home = home;
        result.shots_on_target_away = away;
      } else if (key.includes('corner')) {
        result.corners_home = home;
        result.corners_away = away;
      } else if (key.includes('possession')) {
        result.possession_home = home;
        result.possession_away = away;
      } else if (key.includes('totalshots')) {
        result.total_shots_home = home;
        result.total_shots_away = away;
      }
    }
  }

  return Object.keys(result).length ? result : null;
}

function parseEvents(payload) {
  const rows = unwrap(payload);
  return rows.map(event => ({
    minute: event.minute ?? event.time?.elapsed ?? null,
    type: event.type || event.eventType || '',
    detail: event.detail || event.description || '',
    team: event.team?.name || event.team || '',
    player: event.player?.name || event.player || ''
  }));
}

async function enrichOne(match) {
  if (!match.goalapi_id) return;

  const id = encodeURIComponent(match.goalapi_id);

  const requests = await Promise.allSettled([
    requestJson(`${GOAL_BASE}/fixtures/${id}/statistics`, {
      Authorization: `Bearer ${GOAL_API_KEY}`,
      Accept: 'application/json'
    }),
    requestJson(`${GOAL_BASE}/fixtures/${id}/events`, {
      Authorization: `Bearer ${GOAL_API_KEY}`,
      Accept: 'application/json'
    })
  ]);

  if (requests[0].status === 'fulfilled') {
    match.stats = parseStatistics(requests[0].value);
  }

  if (requests[1].status === 'fulfilled') {
    match.events = parseEvents(requests[1].value);
  }

  match.enriched_at = new Date().toISOString();
  match.analysis = createAnalysis(match);
}

function createAnalysis(match) {
  const minute = Number(match.minute || 0);
  const stats = match.stats || {};
  const events = match.events || [];

  const homeShots = Number(stats.shots_on_target_home || 0);
  const awayShots = Number(stats.shots_on_target_away || 0);
  const corners = Number(stats.corners_home || 0) +
    Number(stats.corners_away || 0);

  const totalGoals = Number(match.home_score || 0) +
    Number(match.away_score || 0);

  const dangerousEvents = events.filter(event => {
    const value = cleanText(`${event.type} ${event.detail}`);
    return value.includes('goal') ||
      value.includes('redcard') ||
      value.includes('penalty');
  }).length;

  const pressure = homeShots + awayShots + corners * 0.35 +
    dangerousEvents * 1.5;

  const remaining = Math.max(0, 95 - minute);

  const rawProbability = Math.min(
    90,
    Math.max(8, 22 + pressure * 3 + remaining * 0.25)
  );

  const goalProbability = Math.round(rawProbability);

  const firstHalf = minute <= 45;
  const firstHalfProbability = firstHalf
    ? Math.min(90, Math.max(5, Math.round(20 + pressure * 3)))
    : 0;

  return {
    available: Boolean(match.stats || match.events),
    remaining_goal_probability: goalProbability,
    remaining_goal: {
      probability: goalProbability,
      prediction: goalProbability >= 50 ? 'OLUR' : 'OLMAZ'
    },
    first_half_goal: {
      probability: firstHalfProbability,
      prediction: firstHalfProbability >= 50 ? 'OLUR' : 'OLMAZ'
    },
    explanation: 'İstatistik ve maç olaylarına dayalı yaklaşık tahmin.',
    updated_at: new Date().toISOString()
  };
}

async function enrichMatches() {
  if (enriching || !GOAL_API_KEY) return;
  enriching = true;

  try {
    const liveMatches = matches.filter(match =>
      match.is_live && match.goalapi_id
    );

    for (const match of liveMatches) {
      try {
        await enrichOne(match);
      } catch (error) {
        console.error('ANALİZ HATASI:', match.id, error.message);
      }
    }
  } finally {
    enriching = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar',
    status: 'active',
    message: 'Goal Radar backend çalışıyor'
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Goal Radar',
    last_update: lastUpdate,
    total_matches: matches.length,
    live_matches: matches.filter(m => m.is_live).length,
    error: lastError
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Goal Radar',
    goal_api_key: Boolean(GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    last_update: lastUpdate,
    total_matches: matches.length,
    source_errors: sourceErrors
  });
});

app.get('/api/matches', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    updated_at: lastUpdate,
    matches
  });
});

app.get('/api/matches/today', (req, res) => {
  res.json({
    success: true,
    date: today(),
    total: matches.length,
    matches
  });
});

app.get('/api/analysis', (req, res) => {
  const result = matches.map(match => ({
    ...match,
    analysis: match.analysis || createAnalysis(match)
  }));

  res.json({
    success: true,
    total: result.length,
    matches: result
  });
});

app.get('/dashboard', (req, res) => {
  res.send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body{font-family:Arial,sans-serif;background:#101820;color:white;padding:20px}
        h1{color:#54df91}
        .card{background:#1d2b36;padding:14px;margin:10px 0;border-radius:10px}
        .green{color:#54df91}.red{color:#ff6464}
      </style>
    </head>
    <body>
      <h1>GOAL RADAR</h1>
      <p>Canlı maçlar ve analizler</p>
      <div id="matches">Maçlar yükleniyor...</div>
      <script>
        async function load(){
          const box=document.getElementById('matches');
          try{
            const response=await fetch('/api/matches');
            const data=await response.json();
            box.innerHTML='<p>Toplam maç: '+data.total+'</p>';
            for(const m of data.matches){
              const a=m.analysis||{};
              const p=a.remaining_goal||{};
              const div=document.createElement('div');
              div.className='card';
              const title=document.createElement('strong');
              title.textContent=m.home_team+' '+m.home_score+' - '+m.away_score+' '+m.away_team;
              const info=document.createElement('p');
              info.textContent=m.league+' | '+m.status+' '+m.minute+' dakika';
              const prediction=document.createElement('p');
              prediction.textContent='Kalan maç gol: '+(p.prediction||'HESAPLANIYOR')+' (%'+(p.probability??0)+')';
              prediction.className=p.prediction==='OLUR'?'green':'red';
              div.append(title,info,prediction);
              box.appendChild(div);
            }
          }catch(e){
            box.textContent='Maçlar alınamadı: '+e.message;
          }
        }
        load();
        setInterval(load,120000);
      </script>
    </body>
    </html>
  `);
}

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
