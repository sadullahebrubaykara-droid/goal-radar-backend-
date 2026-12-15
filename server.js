'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);
const HOST = '0.0.0.0';
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';

const GOAL_API_KEY = process.env.GOAL_API_KEY || '';
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';

const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';

const REFRESH_MS = Math.max(
  60000,
  Number(process.env.REFRESH_MS || 120000)
);

const ENRICH_MS = Math.max(
  60000,
  Number(process.env.ENRICH_MS || 120000)
);

const ENRICH_BATCH = Math.max(
  1,
  Number(process.env.ENRICH_BATCH || 8)
);

const REQUEST_TIMEOUT = 15000;
const CACHE_MS = 90000;

let matches = [];
let lastUpdate = null;
let lastRefreshStarted = null;
let refreshRunning = false;
let enrichRunning = false;

const sourceErrors = {
  goalapi: null,
  sportapi: null
};

function dateInZone(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function clean(value) {
  return String(value || '')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function first(...values) {
  return values.find(v =>
    v !== undefined && v !== null && v !== ''
  );
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  if (Array.isArray(value?.items)) return value.items;
  if (Array.isArray(value?.results)) return value.results;
  if (Array.isArray(value?.fixtures)) return value.fixtures;
  return [];
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const parsed = Number(
    String(value).replace('%', '').replace(',', '.')
  );

  return Number.isFinite(parsed) ? parsed : null;
}

function teamName(team) {
  if (typeof team === 'string') return team;

  return first(
    team?.name,
    team?.team_name,
    team?.title,
    team?.shortName,
    team?.short_name,
    ''
  );
}

function scoreValue(value) {
  if (typeof value === 'number') return value;

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (value && typeof value === 'object') {
    return numberOrNull(first(
      value.total,
      value.goals,
      value.score,
      value.current
    ));
  }

  return null;
}

function statusOf(match) {
  return String(first(
    match?.status,
    match?.fixture?.status?.short,
    match?.fixture?.status?.long,
    match?.state,
    ''
  )).toUpperCase();
}

function finishedStatus(status) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FULL_TIME', 'MATCH FINISHED',
    'ENDED', 'COMPLETED'
  ].some(s => status.includes(s));
}

function liveStatus(status) {
  if (finishedStatus(status)) return false;

  return [
    'LIVE', '1H', '2H', 'HT', 'ET',
    'P', 'INPLAY', 'IN_PLAY',
    'FIRST_HALF', 'SECOND_HALF',
    'HALF_TIME', 'EXTRA_TIME'
  ].some(s => status.includes(s));
}

function minuteOf(match) {
  const value = first(
    match?.minute,
    match?.elapsed,
    match?.time?.elapsed,
    match?.fixture?.status?.elapsed,
    match?.match_time
  );

  if (value === null || value === undefined) return null;

  const parsed = parseInt(String(value).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeMatch(raw, source) {
  if (!raw || typeof raw !== 'object') return null;

  const fixture = raw.fixture || raw;
  const teams = raw.teams || {};
  const goals = raw.goals || raw.score || {};
  const score = raw.score || {};

  const homeObject = first(
    teams.home,
    raw.homeTeam,
    raw.home_team,
    raw.home,
    {}
  );

  const awayObject = first(
    teams.away,
    raw.awayTeam,
    raw.away_team,
    raw.away,
    {}
  );

  const home = teamName(homeObject);
  const away = teamName(awayObject);

  if (!home || !away) return null;

  const status = statusOf(raw);
  const homeScore = scoreValue(first(
    goals.home,
    score.home,
    raw.home_score,
    raw.homeGoals,
    raw.goals_home
  ));

  const awayScore = scoreValue(first(
    goals.away,
    score.away,
    raw.away_score,
    raw.awayGoals,
    raw.goals_away
  ));

  const date = first(
    raw.date,
    fixture.date,
    raw.starting_at,
    raw.kickoff,
    raw.match_date,
    null
  );

  const leagueObject = first(
    raw.league,
    raw.competition,
    raw.tournament,
    {}
  );

  const venue = first(
    raw.venue?.name,
    raw.venue,
    ''
  );

  const goalId = source === 'goalapi'
    ? first(raw.id, raw.fixture_id, fixture.id, null)
    : first(raw.id, raw.fixture_id, fixture.id, null);

  const sportId = source === 'sportapi'
    ? first(raw.id, raw.fixture_id, fixture.id, null)
    : null;

  const id = `${clean(home)}_${clean(away)}_${date || ''}`;

  const isFinished = finishedStatus(status);
  const isLive = liveStatus(status);

  return {
    id,
    goalapi_id: source === 'goalapi' ? goalId : null,
    sportapi_id: sportId,

    source,

    home_team: home,
    away_team: away,

    home_score: homeScore,
    away_score: awayScore,

    score: {
      home: homeScore,
      away: awayScore
    },

    status,
    minute: minuteOf(raw),

    is_live: isLive,
    is_finished: isFinished,

    date,
    league: teamName(leagueObject) ||
      first(leagueObject.name, raw.league_name, ''),
    league_id: first(leagueObject.id, raw.league_id, null),
    country: first(leagueObject.country, raw.country, ''),
    venue,

    stats: {
      home: {},
      away: {}
    },

    events: [],
    analysis: unavailableAnalysis(),

    enriched_at: null,
    updated_at: new Date().toISOString()
  };
}

function unavailableAnalysis() {
  return {
    available: false,
    message: 'Doğrulanmış geçmiş maç verisi bekleniyor.',
    predictions: [],
    first_half_probability: null,
    remaining_probability: null
  };
}

function matchKey(match) {
  return [
    clean(match.home_team),
    clean(match.away_team),
    String(match.date || '').slice(0, 10)
  ].join('_');
}

function mergeMatches(goalMatches, sportMatches) {
  const merged = new Map();

  for (const match of sportMatches) {
    const key = matchKey(match);
    merged.set(key, { ...match });
  }

  for (const goal of goalMatches) {
    const key = matchKey(goal);
    const existing = merged.get(key);

    if (existing) {
      merged.set(key, {
        ...existing,
        ...goal,
        goalapi_id: goal.goalapi_id,
        sportapi_id: existing.sportapi_id,
        source: 'goalapi+sportapi',
        stats: existing.stats || goal.stats,
        events: existing.events || goal.events
      });
    } else {
      merged.set(key, goal);
    }
  }

  return Array.from(merged.values());
}

async function requestJson(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  });

  const text = await response.text();

  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`JSON yanıtı okunamadı (HTTP ${response.status})`);
  }

  if (!response.ok) {
    const message = first(
      body?.message,
      body?.error,
      body?.errors?.[0]?.message,
      `HTTP ${response.status}`
    );

    throw new Error(String(message));
  }

  if (body?.success === false) {
    throw new Error(String(first(
      body.message,
      body.error,
      'API isteği başarısız'
    )));
  }

  return body;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error('GOAL_API_KEY tanımlı değil');
  }

  return requestJson(
    `${GOAL_BASE}${path}`,
    {
      Authorization: `Bearer ${GOAL_API_KEY}`
    }
  );
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) {
    throw new Error('SPORTAPI_KEY tanımlı değil');
  }

  return requestJson(
    `${SPORT_BASE}${path}`,
    {
      'X-Api-Key': SPORTAPI_KEY
    }
  );
}

async function getGoalFixtures(date) {
  if (!GOAL_API_KEY) {
    throw new Error('GOAL_API_KEY tanımlı değil');
  }

  const all = [];
  const pageSize = 100;
  const maxPages = 5;

  for (let page = 0; page < maxPages; page++) {
    const offset = page * pageSize;

    const result = await goalGet(
      `/fixtures/date/${encodeURIComponent(date)}?limit=${pageSize}&offset=${offset}`
    );

    const items = asArray(result);
    all.push(...items);

    if (items.length < pageSize) break;
  }

  return all
    .map(item => normalizeMatch(item, 'goalapi'))
    .filter(Boolean);
}

async function getSportFixtures(date) {
  if (!SPORTAPI_KEY) {
    throw new Error('SPORTAPI_KEY tanımlı değil');
  }

  const result = await sportGet(
    `/fixtures/date/${encodeURIComponent(date)}`
  );

  return asArray(result)
    .map(item => normalizeMatch(item, 'sportapi'))
    .filter(Boolean);
}

function preserveMatchData(previous, incoming) {
  if (!previous) return incoming;

  return {
    ...incoming,
    stats: previous.stats || incoming.stats,
    events: previous.events || incoming.events,
    enriched_at: previous.enriched_at || null,
    analysis: unavailableAnalysis()
  };
}

async function refreshMatches() {
  if (refreshRunning) return;

  refreshRunning = true;
  lastRefreshStarted = new Date().toISOString();

  try {
    const date = dateInZone();
    let goalMatches = [];
    let sportMatches = [];

    const goalResult = await Promise.allSettled([
      getGoalFixtures(date)
    ]);

    if (goalResult[0].status === 'fulfilled') {
      goalMatches = goalResult[0].value;
      sourceErrors.goalapi = null;
    } else {
      sourceErrors.goalapi =
        goalResult[0].reason?.message || 'Goal API bağlantı hatası';
      console.error('GOAL API:', sourceErrors.goalapi);
    }

    const sportResult = await Promise.allSettled([
      getSportFixtures(date)
    ]);

    if (sportResult[0].status === 'fulfilled') {
      sportMatches = sportResult[0].value;
      sourceErrors.sportapi = null;
    } else {
      sourceErrors.sportapi =
        sportResult[0].reason?.message || 'SportAPI bağlantı hatası';
      console.error('SPORTAPI:', sourceErrors.sportapi);
    }

    const combined = mergeMatches(goalMatches, sportMatches);

    const previousMap = new Map(
      matches.map(match => [matchKey(match), match])
    );

    const next = combined.map(match =>
      preserveMatchData(previousMap.get(matchKey(match)), match)
    );

    // Tamamlanmış maçları aktif listeden çıkar.
    matches = next.filter(match => !match.is_finished);

    lastUpdate = new Date().toISOString();

    console.log(
      `Maç yenileme tamamlandı: ${matches.length} maç | Goal: ${goalMatches.length} | Sport: ${sportMatches.length}`
    );
  } catch (error) {
    console.error('MAÇ YENİLEME HATASI:', error.message);
  } finally {
    refreshRunning = false;
  }
}

function normalizeStats(response) {
  const rows = asArray(response);

  const result = {
    home: {},
    away: {}
  };

  for (const row of rows) {
    const team = first(
      row.team?.name,
      row.team_name,
      row.location,
      ''
    );

    const statistics = first(
      row.statistics,
      row.stats,
      row
    );

    const target = result.home;

    if (Array.isArray(statistics)) {
      for (const item of statistics) {
        const key = String(first(
          item.type,
          item.name,
          item.key,
          ''
        )).toLowerCase();

        const value = numberOrNull(first(
          item.value,
          item.total,
          item.count
        ));

        if (key) {
          target[key] = value;
        }
      }
    } else if (statistics && typeof statistics === 'object') {
      Object.assign(target, statistics);
    }

    // Takım adı ayrıştırılamayan istatistikler ham şekilde korunur.
    if (team) {
      result[clean(team)] = target;
    }
  }

  return result;
}

function normalizeEvents(response) {
  return asArray(response).map(event => ({
    id: first(event.id, null),
    minute: first(
      event.time?.elapsed,
      event.minute,
      event.elapsed,
      null
    ),
    extra_minute: first(
      event.time?.extra,
      event.extra_minute,
      null
    ),
    team: teamName(first(event.team, {})) ||
      first(event.team_name, ''),
    player: first(
      event.player?.name,
      event.player_name,
      event.player,
      ''
    ),
    assist: first(
      event.assist?.name,
      event.assist_name,
      ''
    ),
    type: first(event.type, event.kind, ''),
    detail: first(event.detail, event.description, '')
  }));
}

async function enrichOne(match) {
  if (!match.goalapi_id || !match.is_live || match.is_finished) {
    return;
  }

  if (match.enriched_at) {
    const age = Date.now() - new Date(match.enriched_at).getTime();
    if (Number.isFinite(age) && age < CACHE_MS) return;
  }

  const id = encodeURIComponent(match.goalapi_id);

  const tasks = await Promise.allSettled([
    goalGet(`/fixtures/${id}/statistics`),
    goalGet(`/fixtures/${id}/events`)
  ]);

  if (tasks[0].status === 'fulfilled') {
    match.stats = normalizeStats(tasks[0].value);
  } else {
    console.log(
      'İSTATİSTİK HATASI:',
      match.id,
      tasks[0].reason?.message
    );
  }

  if (tasks[1].status === 'fulfilled') {
    match.events = normalizeEvents(tasks[1].value);
  } else {
    console.log(
      'OLAY HATASI:',
      match.id,
      tasks[1].reason?.message
    );
  }

  match.enriched_at = new Date().toISOString();
  match.analysis = unavailableAnalysis();
}

async function enrichBatch() {
  if (enrichRunning || !GOAL_API_KEY) return;

  enrichRunning = true;

  try {
    const live = matches.filter(match =>
      match.is_live &&
      !match.is_finished &&
      match.goalapi_id
    );

    const batch = live.slice(0, ENRICH_BATCH);

    for (const match of batch) {
      try {
        await enrichOne(match);
      } catch (error) {
        console.error('MAÇ ZENGİNLEŞTİRME HATASI:', error.message);
      }
    }
  } finally {
    enrichRunning = false;
  }
}

function publicMatch(match) {
  return {
    ...match,
    analysis: match.analysis || unavailableAnalysis()
  };
}

function matchResponse(list = matches) {
  return {
    success: true,
    total: list.length,
    last_update: lastUpdate,
    data: list.map(publicMatch)
  };
}

function analysisResponse(list = matches) {
  return {
    success: true,
    total: list.length,
    last_update: lastUpdate,
    data: list.map(match => ({
      ...publicMatch(match),
      analysis: match.analysis || unavailableAnalysis()
    }))
  };
}

app.get('/', (_req, res) => {
  res.json({
    success: true,
    name: 'Goal Radar Backend',
    status: 'active',
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    dashboard: '/dashboard'
  });
});

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    status: 'active',
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    last_update: lastUpdate,
    last_refresh_started: lastRefreshStarted,
    sources: {
      goalapi: {
        configured: Boolean(GOAL_API_KEY),
        error: sourceErrors.goalapi
      },
      sportapi: {
        configured: Boolean(SPORTAPI_KEY),
        error: sourceErrors.sportapi
      }
    }
  });
});

app.get('/health/sportmonks', (_req, res) => {
  res.json({
    success: true,
    goalapi_key: Boolean(GOAL_API_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    total_matches: matches.length,
    live_matches: matches.filter(m => m.is_live).length,
    last_update: lastUpdate
  });
});

app.get('/api/status', (_req, res) => {
  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    upcoming: matches.filter(m => !m.is_live).length,
    last_update: lastUpdate
  });
});

app.get('/api/matches', (_req, res) => {
  res.json(matchResponse());
});

app.get('/api/matches/today', (_req, res) => {
  res.json(matchResponse());
});

app.get('/api/matches/live', (_req, res) => {
  res.json(matchResponse(matches.filter(m => m.is_live)));
});

app.get('/api/matches/upcoming', (_req, res) => {
  res.json(matchResponse(matches.filter(m => !m.is_live)));
});

app.get('/api/analysis', (_req, res) => {
  res.json(analysisResponse());
});

app.get('/api/analysis/:id', (req, res) => {
  const match = matches.find(m =>
    String(m.id) === String(req.params.id) ||
    String(m.goalapi_id) === String(req.params.id) ||
    String(m.sportapi_id) === String(req.params.id)
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı'
    });
  }

  res.json({
    success: true,
    data: publicMatch(match),
    analysis: match.analysis || unavailableAnalysis()
  });
});

app.get('/dashboard', (_req, res) => {
  const live = matches.filter(m => m.is_live && !m.is_finished);

  const cards = live.map(match => `
    <div class="box">
      <b>${escapeHtml(match.home_team)}
      ${match.home_score ?? '-'} - ${match.away_score ?? '-'}
      ${escapeHtml(match.away_team)}</b>
      <br>
      ${escapeHtml(match.league || '')}
      <br>
      ${match.minute ?? '-'} dakika
      <br>
      ${escapeHtml(match.analysis?.message || 'Analiz bekleniyor')}
    </div>
  `).join('');

  res.type('html').send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body {
          font: 16px Arial, sans-serif;
          background: #101820;
          color: #eef;
          padding: 20px;
        }
        h1 { color: #75e0a2; }
        .box {
          background: #1c2b36;
          padding: 14px;
          margin: 10px 0;
          border-radius: 10px;
          line-height: 1.7;
        }
      </style>
    </head>
    <body>
      <h1>GOAL RADAR</h1>
      <div class="box">Durum: Aktif</div>
      <div class="box">Toplam maç: ${matches.length}</div>
      <div class="box">Canlı maç: ${live.length}</div>
      <div class="box">Son güncelleme: ${escapeHtml(lastUpdate || '-')}</div>
      <div class="box">Goal API: ${escapeHtml(sourceErrors.goalapi || (GOAL_API_KEY ? 'Bağlantı başarılı' : 'Anahtar yok'))}</div>
      <div class="box">SportAPI: ${escapeHtml(sourceErrors.sportapi || (SPORTAPI_KEY ? 'Bağlantı başarılı' : 'Anahtar yok'))}</div>
      ${cards || '<div class="box">Şu anda canlı maç bulunmuyor.</div>'}
    </body>
    </html>
  `);
});

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

app.use((err, _req, res, _next) => {
  console.error('EXPRESS HATA:', err);

  res.status(500).json({
    success: false,
    error: 'Sunucu hatası'
  });
});

async function startServer() {
  app.listen(PORT, HOST, () => {
    console.log(`GOAL RADAR BACKEND AKTİF: ${PORT}`);
    console.log('GOAL API KEY:', Boolean(GOAL_API_KEY));
    console.log('SPORTAPI KEY:', Boolean(SPORTAPI_KEY));
    console.log('Saat dilimi:', TIMEZONE);

    refreshMatches().then(() => enrichBatch());

    setInterval(refreshMatches, REFRESH_MS);
    setInterval(enrichBatch, ENRICH_MS);
  });
}

startServer().catch(error => {
  console.error('SUNUCU BAŞLATILAMADI:', error);
  process.exit(1);
});
