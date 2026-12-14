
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
const ENRICH_INTERVAL = 60000;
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

  for (let i = 0; i < 6; i++) {
    if (Array.isArray(current)) return current;
    if (!current || typeof current !== "object") break;

    for (const key of ["data", "results", "fixtures", "response", "items"]) {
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
    "PENS", "PEN"
  ].includes(s) ||
  obj.is_live === true ||
  obj.isLive === true;
}

function isFinished(status) {
  return [
    "FT", "AET", "PEN", "FINISHED",
    "FULL_TIME", "AFTER_EXTRA_TIME"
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
    "status.short", "status", "fixture.status.short",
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
    "id", "fixtureId", "fixture_id"
  ]) || "");

  const status = getValue(m, [
    "matchStatus", "status.short", "status",
    "fixture.status"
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

    const previous = new Map(matches.map(m => [m.id, m]));
    const combined = mergeMatches(sportList, goalList);

    matches = combined.map(m => {
      const old = previous.get(m.id);
      if (!old) return m;

      return {
        ...m,
        stats: old.stats,
        events: old.events,
        analysis: old.analysis,
        enriched_at: old.enriched_at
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

// GOAL API İSTATİSTİK OKUYUCU

function findStatisticRows(raw) {
  const fullTime = raw?.data?.match?.fullTime;
  if (Array.isArray(fullTime) && fullTime.length) {
    return fullTime;
  }

  const secondHalf = raw?.data?.match?.secondHalf;
  if (Array.isArray(secondHalf) && secondHalf.length) {
    return secondHalf;
  }

  const firstHalf = raw?.data?.match?.firstHalf;
  if (Array.isArray(firstHalf) && firstHalf.length) {
    return firstHalf;
  }

  const direct = raw?.match?.fullTime;
  if (Array.isArray(direct) && direct.length) {
    return direct;
  }

  const rows = unwrap(raw);
  if (rows.length && rows.some(x => x?.type)) {
    return rows;
  }

  return [];
}

function numericValue(value) {
  if (typeof value === "number") return value;

  if (typeof value === "string") {
    const cleaned = value.replace("%", "").replace(",", ".").trim();
    if (!cleaned) return null;

    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  if (value && typeof value === "object") {
    return numericValue(value.value ?? value.total ?? value.count);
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
    shots: [
      "shots",
      "shotstotal",
      "totalshots"
    ],
    shots_on_target: [
      "shotsontarget",
      "totalshotsontarget",
      "ontarget",
      "shotsongoal",
      "ontargetshots"
    ],
    shots_off_target: [
      "shotsoffgoal",
      "shotsofftarget",
      "offtarget"
    ],
    corners: [
      "corners",
      "cornerkicks"
    ],
    possession: [
      "possession",
      "ballpossession"
    ],
    dangerous_attacks: [
      "dangerousattacks"
    ],
    attacks: [
      "attacks"
    ],
    yellow_cards: [
      "yellowcards"
    ],
    red_cards: [
      "redcards"
    ],
    passes: [
      "passestotal"
    ],
    accurate_passes: [
      "passesaccurate"
    ]
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;

    const rawName = row.type || row.name ||
      row.statistic || row.label || row.key || "";

    const name = cleanText(rawName);

    let key = null;

    for (const [target, names] of Object.entries(aliases)) {
      if (names.includes(name)) {
        key = target;
        break;
      }
    }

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
    Object.keys(result.home).length &&
    Object.keys(result.away).length
  ) {
    return result;
  }

  return null;
}

function normalizeEvents(raw) {
  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;

  const direct = unwrap(raw);
  return direct.length ? direct : null;
}

// BASİT DENEYSEL ANALİZ

function calculateAnalysis(match) {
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
      message: "İstatistik alanları tanınmadı.",
      predictions: []
    };
  }

  const hasShots =
    h.shots !== undefined ||
    a.shots !== undefined ||
    h.shots_on_target !== undefined ||
    a.shots_on_target !== undefined ||
    h.corners !== undefined ||
    a.corners !== undefined;

  if (!hasShots) {
    return {
      available: false,
      message: "Yeterli istatistik yok.",
      predictions: []
    };
  }

  const minute = Number(match.minute || 0);
  const shots = Number(h.shots || 0) + Number(a.shots || 0);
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

  const rawProbability =
    15 + pressure * Math.max(0.2, remaining / 90);

  const probability = Math.max(
    5,
    Math.min(95, Math.round(rawProbability))
  );

  const yes = probability >= 50;

  const predictions = [{
    type: "remaining_match_goal",
    probability,
    prediction: yes ? "OLUR" : "OLMAZ",
    color: yes ? "green" : "red"
  }];

  let firstHalfProbability = null;

  if (minute < 45) {
    firstHalfProbability = Math.max(
      5,
      Math.min(
        95,
        Math.round(15 + pressure * Math.max(0.2, (45 - minute) / 90))
      )
    );

    const firstHalfYes = firstHalfProbability >= 50;

    predictions.push({
      type: "first_half_goal",
      probability: firstHalfProbability,
      prediction: firstHalfYes ? "OLUR" : "OLMAZ",
      color: firstHalfYes ? "green" : "red"
    });
  }

  return {
    available: true,
    method: "basic_statistical_heuristic",
    warning: "Bu değer doğrulanmış bir tahmin modeli değildir.",
    minute,
    remaining_goal_probability: probability,
    remaining_goal: yes,
    remaining_goal_text: yes ? "OLUR" : "OLMAZ",
    first_half_goal_probability: firstHalfProbability,
    color: yes ? "green" : "red",
    predictions,
    updated_at: new Date().toISOString()
  };
}

// İSTATİSTİK VE OLAY İSTEKLERİ AYRI YÖNETİLİR

async function getGoalEnrichment(match) {
  if (!match.goalapi_id) return null;

  const id = encodeURIComponent(match.goalapi_id);

  let stats = null;
  let events = null;

  try {
    const statsRaw = await goalGet(
      "/fixtures/" + id + "/statistics"
    );

    stats = normalizeStats(statsRaw);

    console.log("GOAL API ISTATISTIK:", match.goalapi_id, {
      recognized: Boolean(stats),
      row_count: findStatisticRows(statsRaw).length
    });

    if (!stats) {
      console.log(
        "GOAL API ISTATISTIK YAPISI TANINMADI:",
        JSON.stringify(statsRaw).slice(0, 1500)
      );
    }
  } catch (e) {
    console.log("GOAL API ISTATISTIK HATASI:", e.message);
  }

  try {
    const eventsRaw = await goalGet(
      "/fixtures/" + id + "/events"
    );
    events = normalizeEvents(eventsRaw);
  } catch (e) {
    console.log("GOAL API OLAY HATASI:", e.message);
  }

  return { stats, events };
}

async function getSportEnrichment(match) {
  if (!match.sportapi_id) return null;

  const id = encodeURIComponent(match.sportapi_id);

  let stats = null;
  let events = null;

  try {
    const raw = await sportGet("/fixtures/" + id + "/stats");
    stats = normalizeStats(raw);
  } catch (e) {
    console.log("SPORTAPI ISTATISTIK HATASI:", e.message);
  }

  try {
    const raw = await sportGet("/fixtures/" + id + "/events");
    events = normalizeEvents(raw);
  } catch (e) {
    console.log("SPORTAPI OLAY HATASI:", e.message);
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

    let result = null;

    if (match.goalapi_id) {
      result = await getGoalEnrichment(match);
    }

    if (
      (!result || !result.stats) &&
      match.sportapi_id
    ) {
      const backup = await getSportEnrichment(match);

      if (backup) {
        result = {
          stats: result?.stats || backup.stats,
          events: result?.events || backup.events
        };
      }
    }

    if (result) {
      match.stats = result.stats;
      match.events = result.events;
      match.analysis = calculateAnalysis(match);
      match.enriched_at = new Date().toISOString();

      console.log(
        "ANALIZ SONUCU:",
        JSON.stringify(match.analysis)
      );
    } else {
      match.analysis = {
        available: false,
        message: "Canlı analiz verisi bekleniyor.",
        predictions: []
      };
    }
  } catch (e) {
    console.log("CANLI ANALIZ HATASI:", e.message);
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

  if 
