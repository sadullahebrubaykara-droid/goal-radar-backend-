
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
const ENRICH_INTERVAL = 120000;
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

function unwrap(value) {
  let current = value;

  for (let i = 0; i < 8; i++) {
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

function getMinute(obj) {
  const value = getValue(obj, [
    "matchElapsed",
    "elapsed",
    "minute",
    "matchMinute",
    "time.elapsed",
    "status.elapsed",
    "fixture.status.elapsed"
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
  ].includes(s) ||
  obj.is_live === true ||
  obj.isLive === true;
}

function isFinished(status) {
  return [
    "FT", "AET", "PEN", "FINISHED",
    "FULL_TIME", "ENDED"
  ].includes(String(status || "").toUpperCase());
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
    "id", "fixtureId", "fixture_id",
    "fixture.id"
  ]) || "");

  const status = getValue(m, [
    "matchStatus", "status",
    "fixture.status.short", "fixture.status"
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
  if (!SPORTAPI_KEY) {
    throw new Error("SPORTAPI_KEY bulunamadı");
  }

  console.log("SPORTAPI ISTEK:", path);

  const result = await apiRequest(SPORT_BASE + path, {
    "X-Api-Key": SPORTAPI_KEY
  });

  console.log("SPORTAPI HTTP: 200", path);
  return result;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error("GOAL_API_KEY bulunamadı");
  }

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
        home_team: goal.home_team || sport.home_team,
        away_team: goal.away_team || sport.away_team,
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

    const previous = new Map();

    for (const old of matches) {
      if (old.goalapi_id) {
        previous.set("g:" + old.goalapi_id, old);
      }

      if (old.sportapi_id) {
        previous.set("s:" + old.sportapi_id, old);
      }
    }

    matches = mergeMatches(sportList, goalList).map(m => {
      const old =
        (m.goalapi_id && previous.get("g:" + m.goalapi_id)) ||
        (m.sportapi_id && previous.get("s:" + m.sportapi_id));

      if (!old) return m;

      return {
        ...m,
        stats: old.stats || m.stats,
        events: old.events || m.events,
        analysis: old.analysis || m.analysis,
        enriched_at: old.enriched_at
      };
    });

    lastUpdate = new Date().toISOString();

    const liveCount = matches.filter(
      m => m.is_live && !m.is_finished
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

// Goal API: data.match.fullTime dahil bütün olası yapıları tarar.
function findStatisticRows(raw) {
  if (!raw) return [];

  const directPaths = [
    raw?.data?.match?.fullTime,
    raw?.match?.fullTime,
    raw?.data?.fullTime,
    raw?.fullTime,
    raw?.data?.match?.firstHalf,
    raw?.data?.match?.secondHalf,
    raw?.match?.firstHalf,
    raw?.match?.secondHalf,
    raw?.data?.match?.statistics,
    raw?.match?.statistics,
    raw?.data?.statistics,
    raw?.statistics,
    raw?.stats
  ];

  for (const candidate of directPaths) {
    if (Array.isArray(candidate) && candidate.length) {
      return candidate;
    }
  }

  function search(value, depth = 0) {
    if (!value || depth > 12) return [];

    if (Array.isArray(value)) {
      if (value.some(item =>
        item && typeof item === "object" &&
        (item.type || item.name || item.label || item.statistic)
      )) {
        return value;
      }

      for (const item of value) {
        const found = search(item, depth + 1);
        if (found.length) return found;
      }

      return [];
    }

    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key === "players" || key === "events") continue;

        const found = search(child, depth + 1);
        if (found.length) return found;
      }
    }

    return [];
  }

  return search(raw);
}

function numericValue(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const n = parseFloat(
      value.replace("%", "").replace(",", ".").trim()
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
    total: "shots",
    totalshots: "shots",
    shotstotal: "shots",

    totalshotsontarget: "shots_on_target",
    shotsontarget: "shots_on_target",
    shotsongoal: "shots_on_target",
    ontarget: "shots_on_target",

    shotsoffgoal: "shots_off_target",
    shotsofftarget: "shots_off_target",
    offtarget: "shots_off_target",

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

    passestotal: "passes_total",
    passesaccurate: "passes_accurate"
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;

    const rawName =
      row.type || row.name || row.statistic ||
      row.label || row.key || "";

    const key = aliases[cleanText(rawName)];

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

  console.log("GOAL API PARSER:", {
    rows: rows.length,
    homeKeys: Object.keys(result.home),
    awayKeys: Object.keys(result.away)
  });

  if (
    Object.keys(result.home).length &&
    Object.keys(result.away).length
  ) {
    return result;
  }

  return null;
}

function normalizeEvents(raw) {
  if (Array.isArray(raw?.data?.events)) {
    return raw.data.events;
  }

  if (Array.isArray(raw?.events)) {
    return raw.events;
  }

  if (Array.isArray(raw?.data)) {
    return raw.data;
  }

  if (Array.isArray(raw)) {
    return raw;
  }

  return null;
}

function calculateAnalysis(match) {
  // Olay verisi zorunlu değil; istatistik varsa analiz yapılır.
  if (!match.stats) {
    return {
      available: false,
      message: "İstatistik verisi henüz hazır değil.",
      predictions: []
    };
  }

  const h = match.stats.home;
  const a = match.stats.away;

  if (!h || !a) {
    return {
      available: false,
      message: "İstatistik alanları henüz tanınmadı.",
      predictions: []
    };
  }

  const hasUsefulStats = [
    "shots",
    "shots_on_target",
    "shots_off_target",
    "corners",
    "dangerous_attacks",
    "attacks"
  ].some(key =>
    h[key] !== undefined || a[key] !== undefined
  );

  if (!hasUsefulStats) {
    return {
      available: false,
      message: "Tahmin için yeterli istatistik yok.",
      predictions: []
    };
  }

  const minute = Number(match.minute || 0);

  const shots =
    Number(h.shots || 0) +
    Number(a.shots || 0);

  const target =
    Number(h.shots_on_target || 0) +
    Number(a.shots_on_target || 0);

  const corners =
    Number(h.corners || 0) +
    Number(a.corners || 0);

  const dangerous =
    Number(h.dangerous_attacks || 0) +
    Number(a.dangerous_attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    dangerous * 0.25;

  const remaining = Math.max(0, 90 - minute);

  const probability = Math.max(
    5,
    Math.min(
      95,
      Math.round(
        15 + pressure * Math.max(0.2, remaining / 90)
      )
    )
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

async function getGoalEnrichment(match) {
  if (!match.goalapi_id) {
    throw new Error("Goal API maç kimliği bulunamadı: " + match.id);
  }

  const id = encodeURIComponent(match.goalapi_id);

  console.log("GOAL API MAC KIMLIGI:", id);

  const [statsResult, eventsResult] = await Promise.allSettled([
    goalGet("/fixtures/" + id + "/statistics"),
    goalGet("/fixtures/" + id + "/events")
  ]);

  let statsRaw = null;
  let eventsRaw = null;

  if (statsResult.status === "fulfilled") {
    statsRaw = statsResult.value;
  } else {
    console.log(
      "GOAL API ISTATISTIK HATASI:",
      statsResult.reason?.message
    );
  }

  if (eventsResult.status === "fulfilled") {
    eventsRaw = eventsResult.value;
  } else {
    console.log(
      "GOAL API OLAY HATASI:",
      eventsResult.reason?.message
    );
  }

  const stats = statsRaw ? normalizeStats(statsRaw) : null;
  const events = eventsRaw ? normalizeEvents(eventsRaw) : null;

  console.log("GOAL API ISTATISTIK:", id, {
    statistics_keys: Object.keys(statsRaw || {}),
    statistics_recognized: Boolean(stats),
    events_count: events ? events.length : null
  });

  if (!stats && statsRaw) {
    console.log(
      "GOAL API ISTATISTIK YAPISI TANINMADI:",
      JSON.stringify(statsRaw).slice(0, 1600)
    );
  }

  return { stats, events };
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
    console.log("ANALIZ GOAL ID:", match.goalapi_id);

    if (!match.goalapi_id) {
      console.log(
        "ANALIZ ATLANDI: Goal API kimliği yok:",
        match.id
      );

      match.analysis = {
        available: false,
        message: "Goal API maç kimliği bulunamadı.",
        predictions: []
      };

      return;
    }

    let result;

    try {
      result = await getGoalEnrichment(match);
    } catch (e) {
      console.log("GOAL API ANALIZ HATASI:", e.message);

      match.analysis = {
        available: false,
        message: "Goal API analiz hatası: " + e.message,
        predictions: []
      };

      return;
    }

    if (result.stats) {
      match.stats = result.stats;
    }

    if (result.events) {
      match.events = result.events;
    }

    match.analysis = calculateAnalysis(match);
    match.enriched_at = new Date().toISOString();

    console.log(
      "ANALIZ SONUCU:",
      JSON.stringify(match.analysis)
    );
  } finally {
    enriching = false;
  }
}

// ENDPOINTLER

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
    total_live: matches.filter(m =>
      m.is_live && !m.is_finished
    ).length,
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
  c
