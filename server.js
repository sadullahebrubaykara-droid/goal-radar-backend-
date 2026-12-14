
'use strict';

const express = require('express');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || 'Europe/Istanbul';

const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const SPORT_BASE = 'https://sportapi.ai/api';
const GOAL_BASE = 'https://api.goal-api.com/v1';

const REFRESH_INTERVAL = Math.max(30000, Number(process.env.REFRESH_INTERVAL || 120000));
const ENRICH_INTERVAL = Math.max(30000, Number(process.env.ENRICH_INTERVAL || 120000));
const ENRICH_BATCH_SIZE = Math.max(1, Number(process.env.ENRICH_BATCH_SIZE || 5));

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;

function today() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const values = {};
  for (const part of parts) values[part.type] = part.value;

  return `${values.year}-${values.month}-${values.day}`;
}

function cleanText(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function getValue(obj, paths, fallback = null) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split('.')) value = value?.[part];
    if (value !== undefined && value !== null) return value;
  }
  return fallback;
}

function unwrapArray(value) {
  let current = value;

  for (let i = 0; i < 10; i++) {
    if (Array.isArray(current)) return current;
    if (!current || typeof current !== 'object') return [];

    for (const key of ['data', 'results', 'fixtures', 'response', 'items', 'events']) {
      if (Array.isArray(current[key])) return current[key];
    }

    if (current.data && typeof current.data === 'object') {
      current = current.data;
    } else {
      return [];
    }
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
  ], '');

  if (value && typeof value === 'object') {
    return String(value.short || value.name || value.long || '');
  }

  return String(value || '');
}

function getMinute(match) {
  const value = Number(getValue(match, [
    'matchElapsed',
    'elapsed',
    'minute',
    'matchMinute',
    'time.elapsed',
    'status.elapsed',
    'fixture.status.elapsed'
  ], 0));

  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function isLive(status, match = {}) {
  const s = String(status).toUpperCase();

  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P',
    'FIRST_HALF', 'SECOND_HALF', 'HALF_TIME',
    'INPLAY', 'IN_PLAY', 'PLAYING',
    'İLK_YARI', 'İKİNCİ_YARI', 'DEVRE_ARASI'
  ].includes(s) || match.is_live === true || match.isLive === true;
}

function isFinished(status) {
  return [
    'FT', 'AET', 'PEN', 'FINISHED',
    'FINISH', 'ENDED', 'COMPLETED'
  ].includes(String(status).toUpperCase());
}

function normalizeMatch(raw, source) {
  const isGoal = source === 'goalapi';

  const homeRaw = getValue(raw, isGoal
    ? ['homeTeam.name', 'homeTeam', 'homeTeamName', 'home_team', 'home.name', 'home']
    : ['home_team', 'homeTeam.name', 'homeTeam', 'home.name', 'home', 'teams.home.name', 'homeTeamName']
  );

  const awayRaw = getValue(raw, isGoal
    ? ['awayTeam.name', 'awayTeam', 'awayTeamName', 'away_team', 'away.name', 'away']
    : ['away_team', 'awayTeam.name', 'awayTeam', 'away.name', 'away', 'teams.away.name', 'awayTeamName']
  );

  const rawId = String(getValue(raw, isGoal
    ? ['id', 'fixtureId', 'fixture_id']
    : ['id', 'fixture_id', 'fixture.id']
  , '') || '');

  const status = getStatus(raw);

  const homeScore = Number(getValue(raw, [
    'home_score', 'homeScore', 'goals.home', 'score.home', 'homeTeam.score'
  ], 0));

  const awayScore = Number(getValue(raw, [
    'away_score', 'awayScore', 'goals.away', 'score.away', 'awayTeam.score'
  ], 0));

  return {
    id: rawId ? `${source}_${rawId}` : '',
    goalapi_id: isGoal ? rawId || null : null,
    sportapi_id: isGoal ? null : rawId || null,
    source,
    home_team: teamName(homeRaw, 'Ev sahibi'),
    away_team: teamName(awayRaw, 'Deplasman'),
    home_score: Number.isFinite(homeScore) ? homeScore : 0,
    away_score: Number.isFinite(awayScore) ? awayScore : 0,
    league: teamName(getValue(raw, ['league.name', 'league', 'competition.name']), ''),
    date: getValue(raw, isGoal
      ? ['kickoffUtc', 'date', 'startTime']
      : ['date', 'fixture.date', 'kickoffUtc']
    ),
    status,
    period: String(getValue(raw, ['matchPeriod', 'period', 'fixture.status.long'], '') || ''),
    minute: getMinute(raw),
    is_live: isLive(status, raw),
    is_finished: isFinished(status),
    stats: null,
    events: null,
    analysis: { available: false, predictions: [] },
    enriched_at: null
  };
}

async function apiRequest(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers
    },
    signal: AbortSignal.timeout(20000)
  });

  const body = await response.text();
  let json;

  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`HTTP ${response.status}: JSON okunamadı`);
  }

  if (!response.ok || json?.success === false) {
    throw new Error(
      `HTTP ${response.status}: ${String(json?.message || body).slice(0, 250)}`
    );
  }

  return json;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error('GOAL_API_KEY bulunamadı');

  console.log('GOAL API ISTEK:', path);

  const result = await apiRequest(`${GOAL_BASE}${path}`, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });

  console.log('GOAL API HTTP: 200', path);
  return result;
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error('SPORTAPI_KEY bulunamadı');

  console.log('SPORTAPI ISTEK:', path);

  const result = await apiRequest(`${SPORT_BASE}${path}`, {
    'X-Api-Key': SPORTAPI_KEY
  });

  console.log('SPORTAPI HTTP: 200', path);
  return result;
}

async function getGoalFixtures() {
  const all = [];
  const date = today();

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const response = await goalGet(
      `/fixtures/date/${date}?limit=${PAGE_SIZE}&offset=${offset}`
    );

    const items = unwrapArray(response);
    all.push(...items);

    console.log(
      'GOAL API SAYFA:', page + 1,
      'MAC:', items.length,
      'TOPLAM:', all.length
    );

    if (items.length < PAGE_SIZE) break;
  }

  return all
    .map(item => normalizeMatch(item, 'goalapi'))
    .filter(item => item.goalapi_id);
}

async function getSportFixtures() {
  const response = await sportGet(`/fixtures/date/${today()}`);

  return unwrapArray(response)
    .map(item => normalizeMatch(item, 'sportapi'))
    .filter(item => item.sportapi_id);
}

function teamSimilarity(a, b) {
  const x = cleanText(a);
  const y = cleanText(b);

  if (!x || !y) return 0;
  if (x === y) return 1;

  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }

  return 0;
}

function sameFixture(a, b) {
  if (teamSimilarity(a.home_team, b.home_team) < 0.84) return false;
  if (teamSimilarity(a.away_team, b.away_team) < 0.84) return false;

  if (a.date && b.date) {
    const da = String(a.date).slice(0, 10);
    const db = String(b.date).slice(0, 10);
    if (da && db && da !== db) return false;
  }

  return true;
}

function mergeMatches(sportList, goalList) {
  const result = [];
  const usedSportIds = new Set();

  // Goal API ana kaynaktır.
  for (const goal of goalList) {
    const sport = sportList.find(item =>
      !usedSportIds.has(item.sportapi_id) && sameFixture(goal, item)
    );

    if (!sport) {
      result.push(goal);
      continue;
    }

    usedSportIds.add(sport.sportapi_id);

    result.push({
      ...sport,
      ...goal,
      id: `sportapi_${sport.sportapi_id}`,
      goalapi_id: goal.goalapi_id,
      sportapi_id: sport.sportapi_id,
      source: 'goalapi+sportapi',
      home_score: goal.home_score,
      away_score: goal.away_score,
      stats: null,
      events: null,
      analysis: { available: false, predictions: [] }
    });
  }

  // Goal API'de bulunmayan maçlar SportAPI'den tamamlanır.
  for (const sport of sportList) {
    if (!usedSportIds.has(sport.sportapi_id)) result.push(sport);
  }

  const unique = new Map();

  for (const match of result) {
    const key = match.goalapi_id
      ? `goal:${match.goalapi_id}`
      : `sport:${match.sportapi_id}`;

    if (!unique.has(key)) unique.set(key, match);
  }

  return [...unique.values()];
}

function findStatisticRows(raw) {
  const direct = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.fullTime,
    raw?.fullTime,
    raw?.data?.match?.firstHalf,
    raw?.data?.match?.secondHalf,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats
  ];

  for (const candidate of direct) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
  }

  function search(value, depth = 0) {
    if (depth > 10 || value == null) return [];

    if (Array.isArray(value)) {
      if (value.some(row =>
        row && typeof row === 'object' &&
        (row.type || row.name || row.label || row.key)
      )) return value;

      for (const item of value) {
        const found = search(item, depth + 1);
        if (found.length) return found;
      }
      return [];
    }

    if (typeof value === 'object') {
      for (const key of Object.keys(value)) {
        const found = search(value[key], depth + 1);
        if (found.length) return found;
      }
    }

    return [];
  }

  return search(raw);
}

function numericValue(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'object') {
    return numericValue(value.value ?? value.total ?? value.count);
  }

  const number = Number(String(value).replace('%', '').replace(',', '.').trim());
  return Number.isFinite(number) ? number : null;
}

function normalizeStats(raw) {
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

  const result = { home: {}, away: {} };

  for (const row of findStatisticRows(raw)) {
    if (!row || typeof row !== 'object') continue;

    const label = row.type || row.name || row.statistic || row.label || row.key || '';
    const key = aliases[cleanText(label)];
    if (!key) continue;

    const home = numericValue(
      row.home ?? row.homeValue ?? row.homeTeamValue ?? row.value?.home
    );
    const away = numericValue(
      row.away ?? row.awayValue ?? row.awayTeamValue ?? row.value?.away
    );

    if (home !== null && away !== null) {
      result.home[key] = home;
      result.away[key] = away;
    }
  }

  for (const side of ['home', 'away']) {
    if (result[side].shots === undefined) {
      const hasShotParts = [
        'shots_on_target',
        'shots_off_target',
        'shots_blocked'
      ].some(key => result[side][key] !== undefined);

      if (hasShotParts) {
        result[side].shots =
          (result[side].shots_on_target || 0) +
          (result[side].shots_off_target || 0) +
          (result[side].shots_blocked || 0);
      }
    }
  }

  return Object.keys(result.home).length && Object.keys(result.away).length
    ? result
    : null;
}

function normalizeEvents(raw) {
  if (!raw) return [];

  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;
  if (Array.isArray(raw?.data)) return raw.data;

  return unwrapArray(raw);
}

function calculateAnalysis(match) {
  if (!match.stats) {
    return {
      available: false,
      message: 'İstatistik verisi bekleniyor.',
      predictions: []
    };
  }

  const home = match.stats.home || {};
  const away = match.stats.away || {};

  const hasData = [
    home.shots, away.shots,
    home.shots_on_target, away.shots_on_target,
    home.dangerous_attacks, away.dangerous_attacks,
    home.attacks, away.attacks
  ].some(value => value !== undefined);

  if (!hasData) {
    return {
      available: false,
      message: 'Tahmin için yeterli istatistik yok.',
      predictions: []
    };
  }

  const minute = Math.max(0, Number(match.minute) || 0);
  const shots = Number(home.shots || 0) + Number(away.shots || 0);
  const target = Number(home.shots_on_target || 0) + Number(away.shots_on_target || 0);
  const corners = Number(home.corners || 0) + Number(away.corners || 0);
  const dangerous = Number(home.dangerous_attacks || 0) + Number(away.dangerous_attacks || 0);
  const attacks = Number(home.attacks || 0) + Number(away.attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    dangerous * 0.35 +
    attacks * 0.05;

  const remaining = Math.max(0, 90 - minute);
  const probability = Math.max(
    5,
    Math.min(95, Math.round(12 + pressure * Math.max(0.2, remaining / 90)))
  );

  const predictions = [{
    type: 'remaining_match_goal',
    probability,
    prediction: probability >= 50 ? 'OLUR' : 'OLMAZ',
    color: probability >= 50 ? 'green' : 'red'
  }];

  const status = String(match.status || '').toUpperCase();

  if (minute <= 45 && !['HT', 'HALF_TIME', 'DEVRE_ARASI'].includes(status)) {
    const firstHalfProbability = Math.max(
      5,
      Math.min(
        95,
        Math.round(10 + pressure * Math.max(0.2, Math.max(0, 45 - minute) / 45))
      )
    );

    predictions.push({
      type: 'first_half_goal',
      probability: firstHalfProbability,
      prediction: firstHalfProbability >= 50 ? 'OLUR' : 'OLMAZ',
      color: firstHalfProbability >= 50 ? 'green' : 'red'
    });
  }

  return {
    available: true,
    method: 'istatistik tabanlı sezgisel tahmin',
    warning: 'Yüzdeler garanti veya doğrulanmış bahis olasılığı değildir.',
    predictions
  };
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    let goalList = [];
    let sportList = [];

    try {
      goalList = await getGoalFixtures();
      sourceErrors.goalapi = null;
    } catch (error) {
      sourceErrors.goalapi = error.message;
      console.error('GOAL API HATA:', error.message);
    }

    try {
      sportList = await getSportFixtures();
      sourceErrors.sportapi = null;
    } catch (error) {
      sourceErrors.sportapi = error.message;
      console.error('SPORTAPI HATA:', error.message);
    }

    if (!goalList.length && !sportList.length) {
      throw new Error('İki veri kaynağından da maç alınamadı.');
    }

    const oldById = new Map();

    for (const old of matches) {
      if (old.goalapi_id) oldById.set(`g:${old.goalapi_id}`, old);
      if (old.sportapi_id) oldById.set(`s:${old.sportapi_id}`, old);
    }

    const combined = mergeMatches(sportList, goalList)
      .filter(match => !match.is_finished);

    matches = combined.map(current => {
      const old =
        (current.goalapi_id && oldById.get(`g:${current.goalapi_id}`)) ||
        (current.sportapi_id && oldById.get(`s:${current.sportapi_id}`));

      const updated = {
        ...current,
        stats: old?.stats || null,
        events: old?.events || null,
        enriched_at: old?.enriched_at || null
      };

      updated.analysis = calculateAnalysis(updated);
      return updated;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      'MACLAR YENILENDI:',
      matches.length,
      'CANLI:',
      matches.filter(match => match.is_live).length,
      'GOAL:',
      goalList.length,
      'SPORT:',
      sportList.length
    );
  } catch (error) {
    lastError = error.message;
    console.error('MAC YENILEME HATASI:', error.message);
  } finally {
    refreshing = false;
  }
}

async function enrichMatch(match) {
  if (!match.goalapi_id) return;

  const id = encodeURIComponent(match.goalapi_id);

  const results = await Promise.allSettled([
    goalGet(`/fixtures/${id}/statistics`),
    goalGet(`/fixtures/${id}/events`)
  ]);

  if (results[0].status === 'fulfilled') {
    match.stats = normalizeStats(results[0].value);
    console.log('GOAL API ISTATISTIK:', id, 'tanindi:', Boolean(match.stats));
  } else {
    console.error('GOAL API ISTATISTIK HATA:', id, results[0].reason.message);
  }

  if (results[1].status === 'fulfilled') {
    match.events = normalizeEvents(results[1].value);
    console.log('GOAL API OLAY:', id, 'adet:', match.events.length);
  } else {
    console.error('GOAL API OLAY HATA:', id, results[1].reason.message);
  }

  match.enriched_at = new Date().toISOString();
  match.analysis = calculateAnalysis(match);
}

async function enrichMatches() {
  if (enriching) return;

  const liveMatches = matches.filter(
    match => match.is_live && !match.is_finished && match.goalapi_id
  );

  if (!liveMatches.length) return;

  enriching = true;

  try {
    const count = Math.min(ENRICH_BATCH_SIZE, liveMatches.length);

    for (let i = 0; i < count; i++) {
      const index = (enrichIndex + i) % liveMatches.length;
      await enrichMatch(liveMatches[index]);
    }

    enrichIndex = (enrichIndex + count) % liveMatches.length;
  } finally {
    enriching = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar Backend',
    status: 'active',
    time: new Date().toISOString()
  });
});

app.get('/dashboard', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title></head>
<body style="font-family:Arial;background:#101820;color:white;padding:24px">
<h1>Goal Radar Backend</h1>
<p>Sunucu aktif</p>
<p>Toplam maç: ${matches.length}</p>
<p>Canlı maç: ${matches.filter(m => m.is_live).length}</p>
<p>Son güncelleme: ${lastUpdate || 'Henüz yok'}</p>
<p>Son hata: ${lastError || 'Yok'}</p>
<p><a style="color:#8ee6a8" href="/api/status">API durumu</a></p>
</body></html>`);
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    status: 'active',
    last_update: lastUpdate,
    error: lastError
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    ok: true,
    status: 'active',
    sources: {
      goalapi: Boolean(GOAL_API_KEY),
      sportapi: Boolean(SPORTAPI_KEY)
    },
    last_update: lastUpdate
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    success: true,
    active: true,
    total: matches.length,
    live: matches.filter(m => m.is_live && !m.is_finished).length,
    last_update: lastUpdate,
 
    const firstHalfYes = firstHalfProbability >= 50;

    predictions.unshift({
      type: "first_half_goal",
      probability: firstHalfProbability,
      prediction: firstHalfYes ? "OLUR" : "OLMAZ",
      color: firstHalfYes ? "green" : "red"
    });
  }

  return {
    available: true,
    minute,
    predictions,
    stats: match.stats,
    events: match.events,
    message: "Tahmin istatistiklere göre hesaplandı."
  };
}

async function enrichMatch(match) {
  if (!match.goalapi_id || !match.is_live) return match;

  try {
    const [statsRaw, eventsRaw] = await Promise.all([
      goalGet(`/fixtures/${match.goalapi_id}/statistics`),
      goalGet(`/fixtures/${match.goalapi_id}/events`)
    ]);

    const stats = normalizeStats(statsRaw);
    const events = normalizeEvents(eventsRaw);

    const updated = {
      ...match,
      stats,
      events,
      enriched_at: new Date().toISOString()
    };

    updated.analysis = calculateAnalysis(updated);

    console.log(
      "GOAL API İSTATİSTİK:",
      match.home_team,
      match.away_team,
      "statistics_recognized:",
      Boolean(stats),
      "events_count:",
      Array.isArray(events) ? events.length : 0
    );

    return updated;
  } catch (error) {
    console.error(
      "MAÇ ANALİZ HATASI:",
      match.goalapi_id,
      error.message
    );

    return match;
  }
}

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    let goalList = [];
    let sportList = [];

    try {
      const goalRaw = await getGoalFixtures();
      goalList = goalRaw
        .map(normalizeGoalMatch)
        .filter(m => m.id && m.home_team && m.away_team);

      sourceErrors.goalapi = null;
      console.log("GOAL API MAÇ SAYISI:", goalList.length);
    } catch (error) {
      sourceErrors.goalapi = error.message;
      console.error("GOAL API HATASI:", error.message);
    }

    try {
      const sportRaw = await sportGet(`/fixtures/date/${today()}`);
      sportList = unwrap(sportRaw)
        .map(normalizeSportMatch)
        .filter(m => m.id && m.home_team && m.away_team);

      sourceErrors.sportapi = null;
      console.log("SPORTAPI MAÇ SAYISI:", sportList.length);
    } catch (error) {
      sourceErrors.sportapi = error.message;
      console.error("SPORTAPI HATASI:", error.message);
    }

    if (!goalList.length && !sportList.length) {
      throw new Error("İki veri kaynağından da maç alınamadı.");
    }

    const merged = mergeMatches(sportList, goalList);

    const activeMatches = merged.filter(m => !m.is_finished);

    matches = preservePreviousData(activeMatches);
    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      "GOAL RADAR MAÇLAR YENİLENDİ:",
      matches.length
    );

    return matches;
  } catch (error) {
    lastError = error.message;
    console.error("YENİLEME HATASI:", error.message);
    return matches;
  } finally {
    refreshing = false;
  }
}

async function enrichLiveMatches() {
  if (enriching) return;

  enriching = true;

  try {
    const liveMatches = matches.filter(
      m => m.is_live && m.goalapi_id && !m.is_finished
    );

    if (!liveMatches.length) return;

    const batch = [];

    for (let i = 0; i < Math.min(ENRICH_BATCH_SIZE, liveMatches.length); i++) {
      const index = enrichIndex % liveMatches.length;
      batch.push(liveMatches[index]);
      enrichIndex++;
    }

    for (const match of batch) {
      const updated = await enrichMatch(match);
      const position = matches.findIndex(
        m => m.goalapi_id === updated.goalapi_id
      );

      if (position !== -1) {
        matches[position] = updated;
      }
    }
  } finally {
    enriching = false;
  }
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    app: "Goal Radar",
    status: "active",
    message: "Goal Radar sunucusu çalışıyor."
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    lastUpdate,
    totalMatches: matches.length
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    goalApiKey: Boolean(GOAL_API_KEY),
    sportApiKey: Boolean(SPORTAPI_KEY),
    lastUpdate,
    lastError
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    matches: matches.length,
    live: matches.filter(m => m.is_live).length,
    lastUpdate,
    lastError,
    sourceErrors
  });
});

app.get("/api/matches", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches
  });
});

app.get("/api/matches/today", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches
  });
});

app.get("/api/matches/live", (req, res) => {
  const live = matches.filter(m => m.is_live && !m.is_finished);

  res.json({
    success: true,
    total: live.length,
    data: live
  });
});

app.get("/api/matches/upcoming", (req, res) => {
  const upcoming = matches.filter(
    m => !m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: upcoming.length,
    data: upcoming
  });
});

app.get("/api/analysis", (req, res) => {
  const data = matches.map(m => ({
    ...m,
    analysis: calculateAnalysis(m)
  }));

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const match = matches.find(
    m => String(m.id) === String(req.params.id) ||
         String(m.goalapi_id) === String(req.params.id) ||
         String(m.sportapi_id) === String(req.params.id)
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      message: "Maç bulunamadı."
    });
  }

  res.json({
    success: true,
    data: {
      ...match,
      analysis: calculateAnalysis(match)
    }
  });
});

app.post("/api/refresh", async (req, res) => {
  await refreshMatches();

  res.json({
    success: !lastError,
    total: matches.length,
    lastUpdate,
    error: lastError
  });
});

app.get("/dashboard", (req, res) => {
  res.send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body{font-family:Arial;background:#101820;color:white;padding:24px}
        h1{color:#37d67a}
        pre{white-space:pre-wrap;background:#202b35;padding:16px;border-radius:8px}
      </style>
    </head>
    <body>
      <h1>Goal Radar aktif</h1>
      <p>Canlı maçlar kontrol ediliyor.</p>
      <pre id="data">Yükleniyor...</pre>
      <script>
        fetch('/api/status')
          .then(r=>r.json())
          .then(d=>document.getElementById('data').textContent=
            JSON.stringify(d,null,2))
          .catch(e=>document.getElementById('data').textContent=e.message);
      </script>
    </body>
    </html>
  `);
});

app.use((err, req, res, next) => {
  console.error("SUNUCU HATASI:", err);
  res.status(500).json({
    success: false,
    message: "Sunucu hatası."
  });
});

async function startServer() {
  app.listen(PORT, () => {
    console.log("GOAL RADAR AKTİF. PORT:", PORT);
  });

  await refreshMatches();

  setInterval(refreshMatches, REFRESH_INTERVAL);
  setInterval(enrichLiveMatches, ENRICH_INTERVAL);
}

startServer().catch(error => {
  console.error("BAŞLATMA HATASI:", error);
  process.exitCode = 1;
});
