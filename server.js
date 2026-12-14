
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const GOAL_BASE = "https://api.goal-api.com/v1";
const SPORT_BASE = "https://sportapi.ai/api";

const REFRESH_INTERVAL = 120000;
const ENRICH_INTERVAL = 10000;
const ENRICH_PER_TICK = 2;
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { goalapi: null, sportapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function getValue(obj, paths) {
  for (const path of paths) {
    let value = obj;
    for (const part of path.split(".")) {
      value = value?.[part];
    }
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function unwrap(value) {
  let current = value;

  for (let i = 0; i < 7; i++) {
    if (Array.isArray(current)) return current;
    if (!current || typeof current !== "object") break;

    for (const key of ["data", "results", "fixtures", "response"]) {
      if (Array.isArray(current[key])) return current[key];
    }

    if (current.data && typeof current.data === "object") {
      current = current.data;
      continue;
    }
    break;
  }
  return [];
}

function getMinute(obj) {
  const value = getValue(obj, [
    "matchElapsed",
    "elapsed",
    "minute",
    "matchMinute",
    "time.elapsed",
    "status.elapsed"
  ]);
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function isLive(status, obj = {}) {
  const s = String(status || "").toUpperCase();

  return [
    "LIVE", "1H", "2H", "HT", "ET", "P",
    "FIRST_HALF", "SECOND_HALF", "HALF_TIME",
    "INPLAY", "IN_PLAY", "PLAYING",
    "İLK_YARI", "İKİNCİ_YARI", "DEVRE_ARASI"
  ].includes(s) || obj.is_live === true || obj.isLive === true;
}

function isFinished(status) {
  return [
    "FT", "AET", "PEN", "FINISHED",
    "FULL_TIME", "MATCH_FINISHED"
  ].includes(String(status || "").toUpperCase());
}

function normalizeGoalMatch(m) {
  const home = getValue(m, [
    "homeTeam.name", "homeTeamName",
    "home_team", "home.name"
  ]) || "Ev sahibi";

  const away = getValue(m, [
    "awayTeam.name", "awayTeamName",
    "away_team", "away.name"
  ]) || "Deplasman";

  const id = String(getValue(m, [
    "id", "fixtureId", "fixture_id"
  ]) || "");

  const status = getValue(m, [
    "matchStatus", "status", "fixture.status"
  ]) || "";

  return {
    id: "goalapi_" + id,
    sportapi_id: null,
    goalapi_id: id || null,
    source: "goalapi",
    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,
    home_score: Number(getValue(m, [
      "homeScore", "homeTeam.score",
      "score.home", "goals.home"
    ]) || 0),
    away_score: Number(getValue(m, [
      "awayScore", "awayTeam.score",
      "score.away", "goals.away"
    ]) || 0),
    league: getValue(m, [
      "league.name", "league", "competition.name"
    ]) || "",
    date: getValue(m, [
      "kickoffUtc", "date", "startTime"
    ]),
    status,
    period: getValue(m, [
      "matchPeriod", "period"
    ]) || "",
    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),
    stats: null,
    events: null,
    analysis: { available: false }
  };
}

function normalizeSportMatch(m) {
  const home = getValue(m, [
    "home_team", "homeTeam.name", "home.name",
    "teams.home.name", "homeTeamName"
  ]) || "Ev sahibi";

  const away = getValue(m, [
    "away_team", "awayTeam.name", "away.name",
    "teams.away.name", "awayTeamName"
  ]) || "Deplasman";

  const id = String(getValue(m, [
    "id", "fixture_id", "fixture.id"
  ]) || "");

  const status = getValue(m, [
    "status", "fixture.status.short",
    "fixture.status", "matchStatus"
  ]) || "";

  return {
    id,
    sportapi_id: id || null,
    goalapi_id: null,
    source: "sportapi",
    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,
    home_score: Number(getValue(m, [
      "home_score", "goals.home", "score.home",
      "homeScore", "homeTeam.score"
    ]) || 0),
    away_score: Number(getValue(m, [
      "away_score", "goals.away", "score.away",
      "awayScore", "awayTeam.score"
    ]) || 0),
    league: getValue(m, [
      "league.name", "league", "competition.name"
    ]) || "",
    date: getValue(m, [
      "date", "fixture.date", "kickoffUtc"
    ]),
    status,
    period: getValue(m, [
      "matchPeriod", "period", "fixture.status.long"
    ]) || "",
    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),
    stats: null,
    events: null,
    analysis: { available: false }
  };
}

async function apiRequest(url, headers = {}) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      ...headers
    },
    signal: AbortSignal.timeout(20000)
  });

  const body = await response.text();
  let json;

  try {
    json = JSON.parse(body);
  } catch {
    throw new Error("JSON okunamadı. HTTP " + response.status);
  }

  if (!response.ok || json?.success === false) {
    throw new Error(
      "HTTP " + response.status + ": " +
      String(json?.message || body).slice(0, 250)
    );
  }

  return json;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error("GOAL_API_KEY bulunamadı");

  console.log("GOAL API ISTEK:", path);

  const result = await apiRequest(GOAL_BASE + path, {
    Authorization: "Bearer " + GOAL_API_KEY
  });

  console.log("GOAL API HTTP: 200", path);
  return result;
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error("SPORTAPI_KEY bulunamadı");

  console.log("SPORTAPI ISTEK:", path);

  const result = await apiRequest(SPORT_BASE + path, {
    "X-Api-Key": SPORTAPI_KEY
  });

  console.log("SPORTAPI HTTP: 200", path);
  return result;
}

function matchKey(m) {
  return cleanText(m.home_team) + "_" + cleanText(m.away_team);
}

function preserveEnrichment(newMatches, oldMatches) {
  for (const m of newMatches) {
    const old = oldMatches.find(x =>
      (m.goalapi_id && x.goalapi_id === m.goalapi_id) ||
      (m.sportapi_id && x.sportapi_id === m.sportapi_id) ||
      matchKey(x) === matchKey(m)
    );

    if (old) {
      m.stats = old.stats;
      m.events = old.events;
      m.analysis = old.analysis;
      m.enriched_at = old.enriched_at;
    }
  }
  return newMatches;
}

function mergeMatches(goalList, sportList) {
  const result = [];
  const usedSportIds = new Set();

  // Goal API ana kaynaktır.
  for (const goal of goalList) {
    const sport = sportList.find(s =>
      !usedSportIds.has(s.sportapi_id) &&
      matchKey(s) === matchKey(goal)
    );

    if (sport) {
      usedSportIds.add(sport.sportapi_id);

      result.push({
        ...goal,
        sportapi_id: sport.sportapi_id,
        source: "goalapi+sportapi",
        home_score: goal.home_score ?? sport.home_score,
        away_score: goal.away_score ?? sport.away_score,
        league: goal.league || sport.league,
        minute: Math.max(goal.minute || 0, sport.minute || 0),
        is_live: goal.is_live || sport.is_live,
        is_finished: goal.is_finished || sport.is_finished
      });
    } else {
      result.push(goal);
    }
  }

  // Goal API'de bulunmayan maçlar SportAPI'den eklenir.
  for (const sport of sportList) {
    if (!usedSportIds.has(sport.sportapi_id)) {
      result.push(sport);
    }
  }

  return result;
}

async function getGoalFixtures() {
  let all = [];

  for (let page = 0; page < GOAL_MAX_PAGES; page++) {
    const offset = page * GOAL_PAGE_SIZE;
    const path =
      "/fixtures/date/" + today() +
      "?limit=" + GOAL_PAGE_SIZE +
      "&offset=" + offset;

    const response = await goalGet(path);
    const items = unwrap(response);

    all = all.concat(items);

    console.log(
      "GOAL API SAYFA:", page + 1,
      "MAC:", items.length,
      "TOPLAM:", all.length
    );

    if (items.length < GOAL_PAGE_SIZE) break;
  }

  return all;
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  const oldMatches = matches;

  try {
    let goalList = [];
    let sportList = [];

    // Önce Goal API.
    try {
      const data = await getGoalFixtures();
      goalList = data.map(normalizeGoalMatch);
      sourceErrors.goalapi = null;
      console.log("GOAL API MAC SAYISI:", goalList.length);
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.log("GOAL API HATA:", e.message);
    }

    // SportAPI yalnızca tamamlayıcı kaynaktır.
    try {
      const data = await sportGet("/fixtures/date/" + today());
      sportList = unwrap(data).map(normalizeSportMatch);
      sourceErrors.sportapi = null;
      console.log("SPORTAPI MAC SAYISI:", sportList.length);
    } catch (e) {
      sourceErrors.sportapi = e.message;
      console.log("SPORTAPI HATA:", e.message);
    }

    const merged = mergeMatches(goalList, sportList);
    matches = preserveEnrichment(merged, oldMatches);

    lastUpdate = new Date().toISOString();
    lastError = matches.length
      ? null
      : "İki kaynaktan da maç alınamadı.";

    console.log("TOPLAM MAC:", matches.length);
    console.log(
      "CANLI MAC:",
      matches.filter(m => m.is_live && !m.is_finished).length
    );
    console.log(
      "KAYNAK SAYILARI:",
      "GOAL API:", goalList.length,
      "SPORTAPI:", sportList.length,
      "BIRLESIK:", matches.length
    );
  } catch (e) {
    lastError = e.message;
    console.log("YENILEME HATASI:", e.message);
  } finally {
    refreshing = false;
  }
}

// Goal API'nin iç içe istatistik yapısını bulur.
function findStatisticRows(value, depth = 0) {
  if (depth > 9 || value == null) return [];

  if (Array.isArray(value)) {
    const looksLikeRows = value.some(item =>
      item && typeof item === "object" &&
      (item.type || item.name || item.statistic ||
       item.label || item.key)
    );

    if (looksLikeRows) return value;

    for (const item of value) {
      const found = findStatisticRows(item, depth + 1);
      if (found.length) return found;
    }
  }

  if (typeof value === "object") {
    // Gerçek Goal API yanıtındaki öncelikli alanlar.
    const priorityPaths = [
      value.data?.match?.fullTime,
      value.data?.match?.secondHalf,
      value.data?.match?.firstHalf,
      value.match?.fullTime,
      value.match?.secondHalf,
      value.match?.firstHalf
    ];

    for (const candidate of priorityPaths) {
      if (Array.isArray(candidate) && candidate.length) {
        return candidate;
      }
    }

    for (const key of [
      "fullTime", "firstHalf", "secondHalf",
      "statistics", "stats", "data", "match",
      "results", "fixtureStatistics",
      "teamStatistics"
    ]) {
      if (value[key] != null) {
        const found = findStatisticRows(value[key], depth + 1);
        if (found.length) return found;
      }
    }
  }

  return [];
}

function numericValue(value) {
  if (typeof value === "number") return value;

  if (typeof value === "string") {
    const n = parseFloat(
      value.replace("%", "").replace(",", ".")
    );
    return Number.isFinite(n) ? n : null;
  }

  if (value && typeof value === "object") {
    return numericValue(
      value.value ?? value.total ?? value.count
    );
  }

  return null;
}

function normalizeStats(raw) {
  const rows = findStatisticRows(raw);

  const result = {
    home: {},
    away: {}
  };

  const aliases = {
    shots: "shots",
    totalshots: "shots",
    shotstotal: "shots",
    shotsontarget: "shots_on_target",
    totalshotsontarget: "shots_on_target",
    shotsongoal: "shots_on_target",
    ontarget: "shots_on_target",
    shotsofftarget: "shots_off_target",
    off target: "shots_off_target",
    shotsoffgoal: "shots_off_target",
    shotsblocked: "shots_blocked",
    shotsinsidebox: "shots_inside_box",
    shotsoutsidebox: "shots_outside_box",
    corners: "corners",
    cornerkicks: "corners",
    possession: "possession",
    ballpossession: "possession",
    dangerousattacks: "dangerous_attacks",
    attacks: "attacks",
    yellowcards: "yellow_cards",
    redcards: "red_cards",
    fouls: "fouls",
    offsides: "offsides",
    saves: "saves",
    passestotal: "passes",
    passesaccurate: "accurate_passes"
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;

    const rawName =
      row.type || row.name || row.statistic ||
      row.label || row.key || "";

    const name = cleanText(rawName);
    const key = aliases[name];

    if (!key) continue;

    const home = numericValue(
      row.home ?? row.homeValue ??
      row.homeTeamValue ?? row.value?.home
    );

    const away = numericValue(
      row.away ?? row.awayValue ??
      row.awayTeamValue ?? row.value?.away
    );

    if (home !== null && away !== null) {
      result.home[key] = home;
      result.away[key] = away;
    }
  }

  if (
    Object.keys(result.home).length ||
    Object.keys(result.away).length
  ) {
    return result;
  }

  console.log("GOAL API ISTATISTIK SATIRI BULUNAMADI");
  return null;
}

function findEvents(value, depth = 0) {
  if (depth > 8 || value == null) return null;

  if (Array.isArray(value)) {
    if (!value.length) return [];
    const looksLikeEvents = value.some(item =>
      item && typeof item === "object" &&
      (item.type || item.event || item.detail ||
       item.minute || item.time)
    );
    if (looksLikeEvents) return value;

    for (const item of value) {
      const found = findEvents(item, depth + 1);
      if (found !== null) return found;
    }
  }

  if (typeof value === "object") {
    for (const key of [
      "events", "data", "match", "results",
      "incidents", "timeline"
    ]) {
      if (value[key] != null) {
        const found = findEvents(value[key], depth + 1);
        if (found !== null) return found;
      }
    }
  }

  return null;
}

function normalizeEvents(raw) {
  return findEvents(raw);
}

function calculateAnalysis(match) {
  const stats = match.stats;
  if (!stats?.home || !stats?.away) {
    return {
      available: false,
      message: "Goal API istatistikleri bekleniyor.",
      predictions: []
    };
  }

  const h = stats.home;
  const a = stats.away;

  const hasUsefulStats = [
    "shots", "shots_on_target", "shots_off_target",
    "dangerous_attacks", "corners", "attacks"
  ].some(key => h[key] !== undefined || a[key] !== undefined);

  if (!hasUsefulStats) {
    return {
      available: false,
      message: "Tahmin için yeterli istatistik yok.",
      predictions: []
    };
  }

  const minute = Number(match.minute || 0);
  const total = key =>
    Number(h[key] || 0) + Number(a[key] || 0);

  const shots = total("shots");
  const target = total("shots_on_target");
  const offTarget = total("shots_off_target");
  const corners = total("corners");
  const dangerous = total("dangerous_attacks");
  const attacks = total("attacks");

  // Basit başlangıç modeli; doğrulanmış bahis modeli değildir.
  const pressure =
    target * 4 +
    shots * 1.2 +
    offTarget * 0.5 +
    corners * 1.5 +
    dangerous * 0.12 +
    attacks * 0.025;

  const remaining = Math.max(0, 90 - minute);
  const raw = 12 + pressure * Math.max(0.15, remaining / 90);
  const probability = Math.max(
    5,
    Math.min(95, Math.round(raw))
  );

  const firstHalfRemaining = Math.max(0, 45 - minute);
  let firstHalfProbability = null;

  if (minute <= 45) {
    firstHalfProbability = Math.max(
      5,
      Math.min(
        95,
        Math.round(
          10 + pressure * Math.max(0.15, firstHalfRemaining / 90)
        )
      )
    );
  }

  const remainingYes = probability >= 50;
  const predictions = [
    {
      type: "remaining_match_goal",
      probability,
      no_probability: 100 - probability,
      prediction: remainingYes ? "OLUR" : "OLMAZ",
      color: remainingYes ? "green" : "red"
    }
  ];

  if (firstHalfProbability !== null) {
    predictions.push({
      type: "first_half_goal",
      probability: firstHalfProbability,
      no_probability: 100 - firstHalfProbability,
      prediction: firstHalfProbability >= 50 ? "OLUR" : "OLMAZ",
      color: firstHalfProbability >= 50 ? "green" : "red"
    });
  }

  return {
    available: true,
    method: "basic_statistical_heuristic",
    warning: "Bu değer doğrulanmış veya kalibre edilmiş bir tahmin modeli değildir.",
    minute,
    remaining_goal_probability: probability,
    remaining_goal_no_probability: 100 - probability,
    predictions,
    updated_at: new Date().toISOString()
  };
}

async function getGoalEnrichment(match) {
  if (!match.goalapi_id) return null;

  const id = encodeURIComponent(match.goalapi_id);

  // İstatistik ve olaylar birbirinden bağımsız alınır.
  const results = await Promise.allSettled([
    goalGet("/fixtures/" + id + "/statistics"),
    goalGet("/fixtures/" + id + "/events")
  ]);

  let stats = null;
  let events = null;

  if (results[0].status === "fulfilled") {
    stats = normalizeStats(results[0].value);
  } else {
    console.log(
      "GOAL API ISTATISTIK HATASI:",
      match.goalapi_id,
      results[0].reason.message
    );
  }

  if (results[1].status === "fulfilled") {
    events = normalizeEvents(results[1].value);
  } else {
    console.log(
      "GOAL API OLAY HATASI:",
      match.goalapi_id,
      results[1].reason.message
    );
  }

  console.log("GOAL API ISTATISTIK:", match.goalapi_id, {
    statistics_recognized: Boolean(stats),
    events_count: events ? events.length : null
  });

  return { stats, events };
}

async function enrichOneLiveMatch() {
  if (enriching) return;

  const live = matches.filter(m =>
    m.is_live && !m.is_finished && m.goalapi_id
  );

  if (!live.length) return;

  enriching = true;

  try {
    for (let i = 0; i < ENRICH_PER_TICK; i++) {
      if (!live.length) break;

      const match = live[enrichIndex % live.length];
      enrichIndex++;

      console.log("GOAL API CANLI ANALIZ:", match.goalapi_id);

      try {
        const result = await getGoalEnrichment(match);

        if (result) {
          if (result.stats) match.stats = result.stats;
          if (result.events !== null) match.events = result.events;

          match.analysis = calculateAnalysis(match);
          match.enriched_at = new Date().toISOString();

          console.log(
            "ANALIZ SONUCU:",
            match.goalapi_id,
            JSON.stringify(match.analysis)
          );
        }
      } catch (e) {
        console.log("CANLI ANALIZ HATASI:", e.message);
      }
    }
  } finally {
    enriching = false;
  }
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Goal Radar aktif",
    total: matches.length
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    api_key: Boolean(SPORTAPI_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    last_update: lastUpdate,
    errors: sourceErrors,
    error: lastError
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    message: "Goal Radar backend aktif",
    last_update: lastUpdate
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    total_live: matches.filter(m => m.is_live && !m.is_finished).length,
    last_update: lastUpdate,
    errors: sourceErrors
  });
});

app.get("/api/matches", (req, res) => {
  res.json({
    success: true,
    
