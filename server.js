
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const SPORT_BASE = "https://sportapi.ai/api";
const GOAL_BASE = "https://api.goal-api.com/v1";

const REFRESH_INTERVAL = 120000;
const ENRICH_INTERVAL = 30000;
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { sportapi: null, goalapi: null };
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

  for (let i = 0; i < 8; i++) {
    if (Array.isArray(current)) return current;
    if (!current || typeof current !== "object") break;

    const arrayKeys = [
      "data", "results", "fixtures", "response", "matches"
    ];

    let found = false;
    for (const key of arrayKeys) {
      if (Array.isArray(current[key])) return current[key];
    }

    for (const key of arrayKeys) {
      if (current[key] && typeof current[key] === "object") {
        current = current[key];
        found = true;
        break;
      }
    }

    if (!found) break;
  }

  return [];
}

function getMinute(obj) {
  const value = getValue(obj, [
    "matchElapsed", "elapsed", "minute", "matchMinute",
    "time.elapsed", "status.elapsed", "fixture.status.elapsed"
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
  return ["FT", "AET", "PEN", "FINISHED", "FINISHED_AFTER_EXTRA_TIME"]
    .includes(String(status || "").toUpperCase());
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
    date: getValue(m, ["date", "fixture.date", "kickoffUtc"]),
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
    date: getValue(m, ["kickoffUtc", "date", "startTime"]),
    status,
    period: getValue(m, ["matchPeriod", "period"]) || "",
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

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error("SPORTAPI_KEY bulunamadı");

  console.log("SPORTAPI ISTEK:", path);

  const result = await apiRequest(SPORT_BASE + path, {
    "X-Api-Key": SPORTAPI_KEY
  });

  console.log("SPORTAPI HTTP: 200", path);
  return result;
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

function matchKey(m) {
  return cleanText(m.home_team) + "_" + cleanText(m.away_team);
}

function mergeMatches(sportList, goalList) {
  const result = [];
  const usedGoalIds = new Set();

  for (const sport of sportList) {
    const key = matchKey(sport);

    const goal = goalList.find(g =>
      !usedGoalIds.has(g.goalapi_id) &&
      matchKey(g) === key
    );

    if (goal) {
      usedGoalIds.add(goal.goalapi_id);
      result.push({
        ...sport,
        goalapi_id: goal.goalapi_id,
        source: "sportapi+goalapi",
        league: goal.league || sport.league,
        minute: Math.max(sport.minute || 0, goal.minute || 0),
        is_live: sport.is_live || goal.is_live,
        is_finished: sport.is_finished || goal.is_finished
      });
    } else {
      result.push(sport);
    }
  }

  for (const goal of goalList) {
    if (!usedGoalIds.has(goal.goalapi_id)) {
      result.push(goal);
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

  try {
    let sportList = [];
    let goalList = [];

    try {
      const data = await sportGet("/fixtures/date/" + today());
      sportList = unwrap(data).map(normalizeSportMatch);
      sourceErrors.sportapi = null;
      console.log("SPORTAPI MAC SAYISI:", sportList.length);
    } catch (e) {
      sourceErrors.sportapi = e.message;
      console.log("SPORTAPI HATA:", e.message);
    }

    try {
      const data = await getGoalFixtures();
      goalList = data.map(normalizeGoalMatch);
      sourceErrors.goalapi = null;
      console.log("GOAL API MAC SAYISI:", goalList.length);
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.log("GOAL API HATA:", e.message);
    }

    const previous = new Map(matches.map(m => [String(m.id), m]));
    const combined = mergeMatches(sportList, goalList);

    matches = combined.map(m => {
      const old = previous.get(String(m.id));
      if (!old) return m;

      return {
        ...m,
        stats: old.stats || null,
        events: old.events || null,
        analysis: old.analysis || { available: false },
        enriched_at: old.enriched_at || null
      };
    });

    lastUpdate = new Date().toISOString();

    const liveCount = matches.filter(m =>
      m.is_live && !m.is_finished
    ).length;

    lastError = matches.length
      ? null
      : "İki kaynaktan da maç alınamadı.";

    console.log("TOPLAM MAC:", matches.length);
    console.log("CANLI MAC:", liveCount);
    console.log(
      "KAYNAK SAYILARI:",
      "SPORTAPI:", sportList.length,
      "GOAL API:", goalList.length,
      "BIRLESIK:", matches.length
    );
  } catch (e) {
    lastError = e.message;
    console.log("YENILEME HATASI:", e.message);
  } finally {
    refreshing = false;
  }
}

// İstatistik cevabının içindeki tüm dizileri tarar.
function findStatisticRows(value, depth = 0) {
  if (depth > 15 || value == null) return [];

  if (Array.isArray(value)) {
    const rows = value.filter(item =>
      item && typeof item === "object" &&
      (
        item.type || item.name || item.statistic ||
        item.label || item.key
      )
    );

    if (rows.length) return rows;

    for (const item of value) {
      const found = findStatisticRows(item, depth + 1);
      if (found.length) return found;
    }
  }

  if (typeof value === "object") {
    for (const child of Object.values(value)) {
      const found = findStatisticRows(child, depth + 1);
      if (found.length) return found;
    }
  }

  return [];
}

function numericValue(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const cleaned = value.replace("%", "").replace(",", ".").trim();
    const n = parseFloat(cleaned);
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
    totalattempts: "shots",
    shotsontarget: "shots_on_target",
    shotsongoal: "shots_on_target",
    totalshotsontarget: "shots_on_target",
    ontarget: "shots_on_target",
    shotsoffgoal: "shots_off_target",
    shotsofftarget: "shots_off_target",
    offtarget: "shots_off_target",
    shotsblocked: "shots_blocked",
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
    saves: "saves"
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
      row.homeTeamValue ?? row.value?.home ??
      row.values?.home
    );

    const away = numericValue(
      row.away ?? row.awayValue ??
      row.awayTeamValue ?? row.value?.away ??
      row.values?.away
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

  return null;
}

function normalizeEvents(raw) {
  const direct = unwrap(raw);
  if (direct.length) return direct;

  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;
  if (Array.isArray(raw?.data?.match?.events)) {
    return raw.data.match.events;
  }

  return null;
}

function calculateAnalysis(match) {
  const h = match.stats?.home;
  const a = match.stats?.away;

  if (!h || !a) {
    return {
      available: false,
      message: "İstatistik verisi henüz hazır değil.",
      predictions: []
    };
  }

  const hasShots =
    h.shots !== undefined || a.shots !== undefined ||
    h.shots_on_target !== undefined ||
    a.shots_on_target !== undefined ||
    h.dangerous_attacks !== undefined ||
    a.dangerous_attacks !== undefined;

  if (!hasShots) {
    return {
      available: false,
      message: "Tahmin için yeterli istatistik yok.",
      predictions: []
    };
  }

  const minute = Number(match.minute || 0);
  const shots =
    Number(h.shots || 0) + Number(a.shots || 0);
  const target =
    Number(h.shots_on_target || 0) +
    Number(a.shots_on_target || 0);
  const corners =
    Number(h.corners || 0) + Number(a.corners || 0);
  const dangerous =
    Number(h.dangerous_attacks || 0) +
    Number(a.dangerous_attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    dangerous * 0.15;

  const remaining = Math.max(0, 90 - minute);
  const raw = 15 + pressure * Math.max(0.2, remaining / 90);

  const probability = Math.max(
    5,
    Math.min(95, Math.round(raw))
  );

  const yes = probability >= 50;

  return {
    available: true,
    method: "basic_statistical_heuristic",
    warning: "Bu değer doğrulanmış bir tahmin modeli değildir.",
    minute,
    remaining_goal_probability: probability,
    remaining_goal: yes,
    remaining_goal_text: yes ? "OLUR" : "OLMAZ",
    color: yes ? "green" : "red",
    predictions: [
      {
        type: "remaining_match_goal",
        probability,
        prediction: yes ? "OLUR" : "OLMAZ",
        color: yes ? "green" : "red"
      }
    ],
    updated_at: new Date().toISOString()
  };
}

async function getGoalStats(match) {
  if (!match.goalapi_id) return null;

  const id = encodeURIComponent(match.goalapi_id);

  try {
    const raw = await goalGet(
      "/fixtures/" + id + "/statistics"
    );

    const stats = normalizeStats(raw);

    console.log("GOAL API ISTATISTIK:", match.goalapi_id, {
      statistics_keys: Object.keys(raw || {}),
      statistics_recognized: Boolean(stats),
      rows_found: findStatisticRows(raw).length
    });

    if (!stats) {
      console.log(
        "GOAL API HAM ISTATISTIK:",
        JSON.stringify(raw).slice(0, 2500)
      );
    }

    return stats;
  } catch (e) {
    console.log("GOAL API ISTATISTIK HATASI:", e.message);
    return null;
  }
}

async function getGoalEvents(match) {
  if (!match.goalapi_id) return null;

  const id = encodeURIComponent(match.goalapi_id);

  try {
    const raw = await goalGet(
      "/fixtures/" + id + "/events"
    );
    return normalizeEvents(raw);
  } catch (e) {
    console.log("GOAL API OLAY HATASI:", e.message);
    return null;
  }
}

async function getSportStats(match) {
  if (!match.sportapi_id) return null;

  const id = encodeURIComponent(match.sportapi_id);

  try {
    const raw = await sportGet(
      "/fixtures/" + id + "/stats"
    );

    const stats = normalizeStats(raw);

    console.log("SPORTAPI ISTATISTIK:", match.sportapi_id, {
      statistics_keys: Object.keys(raw || {}),
      statistics_recognized: Boolean(stats),
      rows_found: findStatisticRows(raw).length
    });

    if (!stats) {
      console.log(
        "SPORTAPI HAM ISTATISTIK:",
        JSON.stringify(raw).slice(0, 2500)
      );
    }

    return stats;
  } catch (e) {
    console.log("SPORTAPI ISTATISTIK HATASI:", e.message);
    return null;
  }
}

async function getSportEvents(match) {
  if (!match.sportapi_id) return null;

  const id = encodeURIComponent(match.sportapi_id);

  try {
    const raw = await sportGet(
      "/fixtures/" + id + "/events"
    );
    return normalizeEvents(raw);
  } catch (e) {
    console.log("SPORTAPI OLAY HATASI:", e.message);
    return null;
  }
}

async function enrichOneLiveMatch() {
  if (enriching) return;

  const live = matches.filter(m =>
    m.is_live && !m.is_finished
  );

  if (!live.length) return;

  enriching = true;

  try {
    const match = live[enrichIndex % live.length];
    enrichIndex++;

    console.log("CANLI MAC ANALIZ BASLIYOR:", match.id);

    // Öncelik Goal API.
    let stats = await getGoalStats(match);
    let events = await getGoalEvents(match);

    // Goal API istatistiği yoksa SportAPI yedek kaynak.
    if (!stats && match.sportapi_id) {
      stats = await getSportStats(match);
    }

    // Olaylar tahmin için zorunlu değildir.
    if (!events && match.sportapi_id) {
      events = await getSportEvents(match);
    }

    match.stats = stats || match.stats || null;
    match.events = events || match.events || null;
    match.analysis = calculateAnalysis(match);
    match.enriched_at = new Date().toISOString();

    console.log(
      "ANALIZ SONUCU:",
      JSON.stringify(match.analysis)
    );
  } catch (e) {
    console.log("CANLI ANALIZ HATASI:", e.message);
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
  const data = matches.filter(m =>
    m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: data.length,
    total_live: data.length,
    data
  });
});

app.get("/api/matches/upcoming", (req, res) => {
  const data = matches.filter(m =>
    !m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get("/api/analysis", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches.map(m => ({
      ...m,
      analysis: m.analysis || { available: false }
    }))
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const id = String(req.params.id);

  const match = matches.find(m =>
    String(m.id) === id ||
    String(m.sportapi_id) === id ||
    String(m.goalapi_id) === id
  );

  if (!match) {
    return res.status(404).j
