'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();

app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';

const SPORTAPI_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_API_KEY = process.env.GOAL_API_KEY || '';

const SPORT_BASE = 'https://sportapi.ai/api';
const GOAL_BASE = 'https://api.goal-api.com/v1';

const REFRESH_INTERVAL = Math.max(
  60000,
  Number(process.env.REFRESH_INTERVAL || 120000)
);

const ENRICH_INTERVAL = Math.max(
  60000,
  Number(process.env.ENRICH_INTERVAL || 120000)
);

const ENRICH_BATCH_SIZE = Math.max(
  1,
  Number(process.env.ENRICH_BATCH_SIZE || 5)
);

const REQUEST_TIMEOUT = 15000;

let matches = [];
let lastUpdate = null;
let lastError = null;
let refreshRunning = false;
let enrichRunning = false;

const analysisMap = new Map();
const statisticsCache = new Map();
const eventsCache = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function safeString(value, fallback = '') {
  if (value === undefined || value === null) {
    return fallback;
  }

  return String(value);
}

function firstValue(...values) {
  for (const value of values) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ''
    ) {
      return value;
    }
  }

  return null;
}

function normalizeName(value) {
  return safeString(value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeStatus(value) {
  const status = normalizeName(value);

  const liveStatuses = [
    'live',
    'inplay',
    'in_play',
    '1h',
    '2h',
    'ht',
    'et',
    'p',
    'break',
    'first half',
    'second half',
    'extra time'
  ];

  const finishedStatuses = [
    'ft',
    'finished',
    'fulltime',
    'full time',
    'after extra time',
    'after penalties',
    'aet',
    'pen'
  ];

  if (liveStatuses.includes(status)) {
    return 'LIVE';
  }

  if (finishedStatuses.includes(status)) {
    return 'FT';
  }

  if (
    status.includes('live') ||
    status.includes('in play')
  ) {
    return 'LIVE';
  }

  if (
    status.includes('finished') ||
    status.includes('full time')
  ) {
    return 'FT';
  }

  return status ? status.toUpperCase() : 'NS';
}

function getTeamName(team) {
  if (!team) return 'Bilinmiyor';

  if (typeof team === 'string') {
    return team;
  }

  return safeString(
    firstValue(
      team.name,
      team.title,
      team.shortName,
      team.displayName
    ),
    'Bilinmiyor'
  );
}

function getScore(value) {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'number') {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (typeof value === 'object') {
    return toNumber(
      firstValue(value.total, value.goals, value.score),
      null
    );
  }

  return null;
}

function getMatchId(item, source) {
  return safeString(
    firstValue(
      item.id,
      item.fixture_id,
      item.fixtureId,
      item.match_id,
      item.matchId,
      item.event_id,
      item.eventId,
      item.game_id
    ),
    `${source}-${Date.now()}-${Math.random()}`
  );
}

function getCompetition(item) {
  const league = firstValue(
    item.league,
    item.competition,
    item.tournament,
    item.competition_name
  );

  if (typeof league === 'string') {
    return league;
  }

  if (league && typeof league === 'object') {
    return safeString(
      firstValue(
        league.name,
        league.title,
        league.displayName
      ),
      'Bilinmeyen Lig'
    );
  }

  return 'Bilinmeyen Lig';
}

function getCountry(item) {
  const country = firstValue(
    item.country,
    item.country_name,
    item.area
  );

  if (typeof country === 'string') {
    return country;
  }

  if (country && typeof country === 'object') {
    return safeString(
      firstValue(country.name, country.title),
      ''
    );
  }

  return '';
}

function getTeams(item) {
  const home = firstValue(
    item.homeTeam,
    item.home_team,
    item.home,
    item.teams?.home
  );

  const away = firstValue(
    item.awayTeam,
    item.away_team,
    item.away,
    item.teams?.away
  );

  return {
    home: getTeamName(home),
    away: getTeamName(away)
  };
}

function getGoals(item) {
  const home = firstValue(
    item.homeScore,
    item.home_score,
    item.score?.home,
    item.goals?.home,
    item.scores?.home,
    item.result?.home
  );

  const away = firstValue(
    item.awayScore,
    item.away_score,
    item.score?.away,
    item.goals?.away,
    item.scores?.away,
    item.result?.away
  );

  return {
    home: getScore(home),
    away: getScore(away)
  };
}

function getMinute(item) {
  const value = firstValue(
    item.minute,
    item.elapsed,
    item.time?.elapsed,
    item.fixture?.status?.elapsed,
    item.status?.elapsed,
    item.currentMinute
  );

  if (typeof value === 'object' && value !== null) {
    return toNumber(
      firstValue(value.elapsed, value.minute),
      0
    );
  }

  return Math.max(0, toNumber(value, 0));
}

function getDate(item) {
  return firstValue(
    item.date,
    item.startDate,
    item.start_date,
    item.fixture?.date,
    item.timestamp,
    null
  );
}

function normalizeMatch(item, source) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  const teams = getTeams(item);
  const score = getGoals(item);

  const rawStatus = firstValue(
    item.status?.short,
    item.status?.long,
    item.status,
    item.fixture?.status?.short,
    item.fixture?.status?.long,
    item.state,
    item.match_status
  );

  const status = normalizeStatus(rawStatus);

  const id = getMatchId(item, source);

  const minute = getMinute(item);

  const isFinished = status === 'FT';

  const isLive =
    status === 'LIVE' ||
    (
      !isFinished &&
      minute > 0 &&
      minute < 150
    );

  return {
    id,
    source,
    goalapi_id:
      source === 'goalapi' ? id : null,
    sportapi_id:
      source === 'sportapi' ? id : null,

    home_team: teams.home,
    away_team: teams.away,

    home_score: score.home,
    away_score: score.away,

    league: getCompetition(item),
    country: getCountry(item),

    status,
    minute,

    date: getDate(item),

    is_live: isLive,
    is_finished: isFinished,

    statistics: {},
    events: [],

    enriched: false,
    enriched_at: null,

    updated_at: new Date().toISOString()
  };
}

function extractArray(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }

  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const candidates = [
    payload.data,
    payload.results,
    payload.fixtures,
    payload.matches,
    payload.events,
    payload.response,
    payload.data?.fixtures,
    payload.data?.matches,
    payload.data?.events,
    payload.result
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

function getHeaders(source) {
  if (source === 'goalapi') {
    return {
      Authorization: `Bearer ${GOAL_API_KEY}`,
      Accept: 'application/json'
    };
  }

  return {
    'X-Api-Key': SPORTAPI_KEY,
    Accept: 'application/json'
  };
}

async function requestJson(url, source) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: getHeaders(source),
      signal: controller.signal
    });

    const body = await response.text();

    let data;

    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      throw new Error(
        `${source} geçersiz JSON yanıtı verdi.`
      );
    }

    if (!response.ok) {
      const error = new Error(
        `${source} HTTP ${response.status}`
      );

      error.status = response.status;
      error.response = data;

      throw error;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function makeMatchKey(match) {
  return [
    normalizeName(match.home_team),
    normalizeName(match.away_team),
    normalizeName(match.league),
    safeString(match.date).slice(0, 10)
  ].join('|');
}

function mergeMatchData(primary, secondary) {
  return {
    ...secondary,
    ...primary,

    goalapi_id:
      primary.goalapi_id || secondary.goalapi_id,

    sportapi_id:
      primary.sportapi_id || secondary.sportapi_id,

    statistics:
      Object.keys(primary.statistics || {}).length
        ? primary.statistics
        : secondary.statistics || {},

    events:
      primary.events?.length
        ? primary.events
        : secondary.events || {},

    source: 'goalapi+sportapi'
  };
}

function mergeMatches(sportList, goalList) {
  const result = new Map();

  for (const match of sportList) {
    if (!match) continue;

    result.set(makeMatchKey(match), match);
  }

  for (const match of goalList) {
    if (!match) continue;

    const key = makeMatchKey(match);

    if (result.has(key)) {
      result.set(
        key,
        mergeMatchData(match, result.get(key))
      );
    } else {
      result.set(key, match);
    }
  }

  return Array.from(result.values());
  }
   
async function getGoalFixtures() {
  if (!GOAL_API_KEY) {
    console.log('GOAL API anahtarı bulunamadı.');
    return [];
  }

  try {
    const payload = await requestJson(
      `${GOAL_BASE}/fixtures`,
      'goalapi'
    );

    return extractArray(payload)
      .map(item => normalizeMatch(item, 'goalapi'))
      .filter(Boolean);
  } catch (error) {
    console.error('GOAL API MAÇ HATASI:', error.message);
    return [];
  }
}

async function getSportFixtures() {
  if (!SPORTAPI_KEY) {
    console.log('SPORTAPI anahtarı bulunamadı.');
    return [];
  }

  try {
    const payload = await requestJson(
      `${SPORT_BASE}/fixtures`,
      'sportapi'
    );

    return extractArray(payload)
      .map(item => normalizeMatch(item, 'sportapi'))
      .filter(Boolean);
  } catch (error) {
    console.error('SPORTAPI MAÇ HATASI:', error.message);
    return [];
  }
}

function normalizeStatisticName(value) {
  return safeString(value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function normalizeStats(payload) {
  const rows = extractArray(payload);
  const result = {};

  const aliases = {
    ontarget: 'shots_on_target',
    shotsongoal: 'shots_on_target',
    shotsonTarget: 'shots_on_target',
    offtarget: 'shots_off_target',
    shotsoffgoal: 'shots_off_target',
    shotsofftarget: 'shots_off_target',
    shotsblocked: 'shots_blocked',
    shotsinsidebox: 'shots_inside_box',
    shotsoutsidebox: 'shots_outside_box',
    corners: 'corners',
    cornerkicks: 'corners',
    attacks: 'attacks',
    dangerousattacks: 'dangerous_attacks',
    ballpossession: 'possession',
    possession: 'possession',
    fouls: 'fouls',
    offsides: 'offsides',
    saves: 'saves',
    goalkeeper saves: 'saves',
    passestotal: 'passes_total',
    passesaccurate: 'passes_accurate',
    yellowcards: 'yellow_cards',
    redcards: 'red_cards'
  };

  for (const row of rows) {
    const name = firstValue(
      row.type,
      row.name,
      row.statistic,
      row.label
    );

    const key = normalizeStatisticName(name);

    const mapped = aliases[key] || key;

    let value = firstValue(
      row.value,
      row.total,
      row.amount,
      row.statistic_value
    );

    if (typeof value === 'string') {
      value = value.replace('%', '').trim();
    }

    const numeric = Number(value);

    if (Number.isFinite(numeric)) {
      result[mapped] = numeric;
    }
  }

  return result;
}

function normalizeEvents(payload) {
  const rows = extractArray(payload);

  return rows.map(event => {
    const time = firstValue(
      event.time?.elapsed,
      event.minute,
      event.elapsed,
      event.time
    );

    const team = firstValue(
      event.team?.name,
      event.team,
      event.team_name
    );

    return {
      minute: toNumber(time, 0),
      team: safeString(team),
      type: safeString(
        firstValue(event.type, event.event_type)
      ),
      detail: safeString(
        firstValue(event.detail, event.comments)
      ),
      player: safeString(
        firstValue(
          event.player?.name,
          event.player,
          event.player_name
        )
      )
    };
  });
}

function findStatisticRows(payload) {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const candidates = [
    payload.statistics,
    payload.data?.statistics,
    payload.data?.match?.statistics,
    payload.data?.match?.fullTime,
    payload.match?.statistics,
    payload.response
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

function findEventRows(payload) {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const candidates = [
    payload.events,
    payload.data?.events,
    payload.data?.match?.events,
    payload.match?.events,
    payload.response
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return [];
}

async function getGoalMatchStatistics(matchId) {
  if (!GOAL_API_KEY || !matchId) {
    return {};
  }

  try {
    const payload = await requestJson(
      `${GOAL_BASE}/fixtures/${encodeURIComponent(matchId)}/statistics`,
      'goalapi'
    );

    const rows = findStatisticRows(payload);

    return normalizeStats({ data: rows });
  } catch (error) {
    console.error(
      'GOAL API İSTATİSTİK HATASI:',
      matchId,
      error.message
    );

    return {};
  }
}

async function getGoalMatchEvents(matchId) {
  if (!GOAL_API_KEY || !matchId) {
    return [];
  }

  try {
    const payload = await requestJson(
      `${GOAL_BASE}/fixtures/${encodeURIComponent(matchId)}/events`,
      'goalapi'
    );

    return normalizeEvents({
      data: findEventRows(payload)
    });
  } catch (error) {
    console.error(
      'GOAL API OLAY HATASI:',
      matchId,
      error.message
    );

    return [];
  }
}

function getStat(match, key) {
  return toNumber(
    match.statistics?.[key],
    0
  );
}

function calculateAnalysis(match) {
  const minute = Math.max(
    0,
    toNumber(match.minute, 0)
  );

  const homeGoals = toNumber(match.home_score, 0);
  const awayGoals = toNumber(match.away_score, 0);

  const totalGoals = homeGoals + awayGoals;

  const shotsOnTarget = getStat(
    match,
    'shots_on_target'
  );

  const shotsOffTarget = getStat(
    match,
    'shots_off_target'
  );

  const corners = getStat(match, 'corners');

  const dangerousAttacks = getStat(
    match,
    'dangerous_attacks'
  );

  const attacks = getStat(match, 'attacks');

  const possession = getStat(
    match,
    'possession'
  );

  const elapsed = Math.min(minute, 120);

  const remaining = Math.max(
    0,
    95 - elapsed
  );

  const pressure =
    shotsOnTarget * 4 +
    shotsOffTarget * 1.5 +
    corners * 1.2 +
    dangerousAttacks * 0.15 +
    attacks * 0.025;

  const pressureScore = Math.min(
    100,
    Math.max(0, pressure)
  );

  const baseProbability =
    18 +
    pressureScore * 0.55 +
    Math.min(20, elapsed * 0.12);

  const remainingFactor =
    Math.max(0, remaining / 90);

  let remainingGoalProbability =
    baseProbability * remainingFactor;

  if (remaining <= 5) {
    remainingGoalProbability *= 0.55;
  }

  remainingGoalProbability = Math.max(
    2,
    Math.min(95, remainingGoalProbability)
  );

  let firstHalfProbability = 0;

  if (minute < 45) {
    const firstHalfRemaining = Math.max(
      0,
      45 - minute
    );

    firstHalfProbability =
      (
        12 +
        pressureScore * 0.65 +
        firstHalfRemaining * 0.45
      );

    firstHalfProbability = Math.max(
      2,
      Math.min(95, firstHalfProbability)
    );
  }

  const firstHalfYes =
    minute < 45 &&
    firstHalfProbability >= 50;

  const remainingGoalYes =
    remainingGoalProbability >= 50;

  return {
    match_id: match.id,

    minute,

    score: {
      home: homeGoals,
      away: awayGoals,
      total: totalGoals
    },

    statistics: {
      shots_on_target: shotsOnTarget,
      shots_off_target: shotsOffTarget,
      corners,
      dangerous_attacks: dangerousAttacks,
      attacks,
      possession
    },

    first_half_goal: {
      probability: Math.round(firstHalfProbability),
      prediction: firstHalfYes ? 'OLUR' : 'OLMAZ',
      color: firstHalfYes ? 'green' : 'red'
    },

    remaining_match_goal: {
      probability: Math.round(remainingGoalProbability),
      prediction: remainingGoalYes ? 'OLUR' : 'OLMAZ',
      color: remainingGoalYes ? 'green' : 'red'
    },

    updated_at: new Date().toISOString()
  };
    }
    
async function enrichMatch(match) {
  if (!match || !match.goalapi_id) {
    return match;
  }

  const id = match.goalapi_id;

  const [statistics, events] = await Promise.all([
    getGoalMatchStatistics(id),
    getGoalMatchEvents(id)
  ]);

  if (Object.keys(statistics).length > 0) {
    match.statistics = statistics;
    statisticsCache.set(id, statistics);
  }

  if (events.length > 0) {
    match.events = events;
    eventsCache.set(id, events);
  }

  match.enriched = true;
  match.enriched_at = new Date().toISOString();

  analysisMap.set(
    match.id,
    calculateAnalysis(match)
  );

  return match;
}

async function refreshMatches() {
  if (refreshRunning) return;

  refreshRunning = true;

  try {
    console.log('GOAL RADAR: Maçlar yenileniyor.');

    const [goalList, sportList] = await Promise.all([
      getGoalFixtures(),
      getSportFixtures()
    ]);

    if (goalList.length === 0 && sportList.length === 0) {
      lastError = 'İki veri kaynağından da maç alınamadı.';
      console.error(lastError);
      return;
    }

    const oldMatches = new Map(
      matches.map(match => [makeMatchKey(match), match])
    );

    const merged = mergeMatches(sportList, goalList);

    matches = merged.map(match => {
      const old = oldMatches.get(makeMatchKey(match));

      if (!old) return match;

      return {
        ...match,
        statistics:
          Object.keys(match.statistics || {}).length
            ? match.statistics
            : old.statistics || {},
        events:
          match.events?.length
            ? match.events
            : old.events || [],
        enriched: old.enriched || false,
        enriched_at: old.enriched_at || null
      };
    });

    matches = matches.filter(match => !match.is_finished);

    for (const match of matches) {
      analysisMap.set(
        match.id,
        calculateAnalysis(match)
      );
    }

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'GOAL RADAR MAÇ SAYISI:',
      matches.length
    );

    console.log(
      'CANLI MAÇ SAYISI:',
      matches.filter(match => match.is_live).length
    );
  } catch (error) {
    lastError = error.message;
    console.error('MAÇ YENİLEME HATASI:', error);
  } finally {
    refreshRunning = false;
  }
}

async function enrichMatches() {
  if (enrichRunning) return;

  enrichRunning = true;

  try {
    const liveMatches = matches
      .filter(match =>
        match.is_live &&
        !match.is_finished &&
        match.goalapi_id
      )
      .slice(0, ENRICH_BATCH_SIZE);

    for (const match of liveMatches) {
      try {
        await enrichMatch(match);
        await sleep(300);
      } catch (error) {
        console.error(
          'MAÇ ANALİZ HATASI:',
          match.id,
          error.message
        );
      }
    }
  } finally {
    enrichRunning = false;
  }
}

function getTodayMatches() {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  return matches.filter(match => {
    if (!match.date) return false;

    const matchDate = new Date(match.date);

    if (Number.isNaN(matchDate.getTime())) {
      return safeString(match.date).slice(0, 10) === today;
    }

    const localDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(matchDate);

    return localDate === today;
  });
}

function getPublicMatch(match) {
  return {
    ...match,
    analysis:
      analysisMap.get(match.id) ||
      calculateAnalysis(match)
  };
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    application: 'Goal Radar',
    status: 'active',
    message: 'Goal Radar backend çalışıyor.'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    timestamp: new Date().toISOString()
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    status: 'active',
    goalapi_configured: Boolean(GOAL_API_KEY),
    sportapi_configured: Boolean(SPORTAPI_KEY),
    last_update: lastUpdate
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    success: true,
    active: true,
    total: matches.length,
    live: matches.filter(match => match.is_live).length,
    last_update: lastUpdate,
    last_error: lastError,
    sources: {
      goalapi: Boolean(GOAL_API_KEY),
      sportapi: Boolean(SPORTAPI_KEY)
    }
  });
});

app.get('/api/matches', (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches.map(getPublicMatch)
  });
});

app.get('/api/matches/today', (req, res) => {
  const today = getTodayMatches();

  res.json({
    success: true,
    total: today.length,
    data: today.map(getPublicMatch)
  });
});

app.get('/api/matches/live', (req, res) => {
  const live = matches.filter(match =>
    match.is_live && !match.is_finished
  );

  res.json({
    success: true,
    total: live.length,
    data: live.map(getPublicMatch)
  });
});

app.get('/api/matches/upcoming', (req, res) => {
  const upcoming = matches.filter(match =>
    !match.is_live && !match.is_finished
  );

  res.json({
    success: true,
    total: upcoming.length,
    data: upcoming.map(getPublicMatch)
  });
});

app.get('/api/analysis', (req, res) => {
  const data = matches.map(match =>
    analysisMap.get(match.id) ||
    calculateAnalysis(match)
  );

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get('/api/analysis/:id', (req, res) => {
  const match = matches.find(item =>
    item.id === req.params.id ||
    item.goalapi_id === req.params.id ||
    item.sportapi_id === req.params.id
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    data: getPublicMatch(match)
  });
});

app.get('/api/refresh', async (req, res) => {
  await refreshMatches();

  res.json({
    success: !lastError,
    message: lastError || 'Maç yenileme tamamlandı.',
    total: matches.length,
    last_update: lastUpdate
  });
});

app.post('/api/refresh', async (req, res) => {
  await refreshMatches();

  res.json({
    success: !lastError,
    total: matches.length,
    last_update: lastUpdate,
    error: lastError
  });
});

app.get('/dashboard', (req, res) => {
  const live = matches.filter(match => match.is_live);

  const rows = live.map(match => {
    const analysis =
      analysisMap.get(match.id) ||
      calculateAnalysis(match);

    return `
      <tr>
        <td>${match.home_team} - ${match.away_team}</td>
        <td>${match.home_score ?? '-'} : ${match.away_score ?? '-'}</td>
        <td>${match.minute}'</td>
        <td>${analysis.remaining_match_goal.probability}%</td>
        <td>${analysis.remaining_match_goal.prediction}</td>
      </tr>
    `;
  }).join('');

  res.send(`
    <!DOCTYPE html>
    <html lang="tr">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body {
          background: #101827;
          color: white;
          font-family: Arial, sans-serif;
          padding: 20px;
        }
        h1 { color: #38d996; }
        .card {
          background: #1d293b;
          padding: 15px;
          border-radius: 10px;
          margin-bottom: 15px;
        }
        table {
          width: 100%;
          border-collapse: collapse;
        }
        th, td {
          padding: 12px;
          border-bottom: 1px solid #39465a;
          text-align: left;
        }
        th { color: #38d996; }
      </style>
    </head>
    <body>
      <h1>GOAL RADAR</h1>
      <div class="card">
        <h3>Sunucu aktif</h3>
        <p>Toplam maç: ${matches.length}</p>
        <p>Canlı maç: ${live.length}</p>
        <p>Son güncelleme: ${lastUpdate || 'Henüz yok'}</p>
        <p>Son hata: ${lastError || 'Yok'}</p>
      </div>
      <div class="card">
        <h3>Canlı maç analizleri</h3>
        <table>
          <thead>
            <tr>
              <th>Maç</th>
              <th>Skor</th>
              <th>Dakika</th>
              <th>Gol ihtimali</th>
              <th>Tahmin</th>
            </tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="5">Canlı maç bulunamadı.</td></tr>'}</tbody>
        </table>
      </div>
    </body>
    </html>
  `);
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'İstenen adres bulunamadı.'
  });
});

app.use((error, req, res, next) => {
  console.error('SUNUCU HATASI:', error);

  res.status(500).json({
    success: false,
    message: 'Sunucu hatası oluştu.'
  });
});

async function startServer() {
  app.listen(PORT, () => {
    console.log('================================');
    console.log('GOAL RADAR AKTİF');
    console.log('PORT:', PORT);
    console.log('GOAL API:', Boolean(GOAL_API_KEY));
    console.log('SPORTAPI:', Boolean(SPORTAPI_KEY));
    console.log('================================');
  });

  await refreshMatches();
  await enrichMatches();

  setInterval(async () => {
    await refreshMatches();
  }, REFRESH_INTERVAL);

  setInterval(async () => {
    await enrichMatches();
  }, ENRICH_INTERVAL);
}

startServer().catch(error => {
  console.error('BAŞLATMA HATASI:', error);
  process.exitCode = 1;
});
      
