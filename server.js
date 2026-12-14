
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
    "FULL_TIME", "MATCH_FINISHED"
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

function preservePreviousData(current) {
  const previous = matches.find(old =>
    (
      current.goalapi_id &&
      old.goalapi_id === current.goalapi_id
    ) ||
    (
      current.sportapi_id &&
      old.sportapi_id === current.sportapi_id
    ) ||
    matchKey(old) === matchKey(current)
  );

  if (!previous) return current;

  return {
    ...current,
    stats: previous.stats || current.stats,
    events: previous.events || current.events,
    analysis: previous.analysis || current.analysis,
    enriched_at: previous.enriched_at || null
  };
}

function mergeMatches(goalList, sportList) {
  const result = [];
  const usedSportIds = new Set();

  for (const goal of goalList) {
    const key = matchKey(goal);

    const sport = sportList.find(s =>
      !usedSportIds.has(s.sportapi_id) &&
      matchKey(s) === key
    );

    let merged = { ...goal };

    if (sport) {
      usedSportIds.add(sport.sportapi_id);

      merged = {
        ...goal,
        sportapi_id: sport.sportapi_id,
        source: "goalapi+sportapi",
        league: goal.league || sport.league,
        date: goal.date || sport.date,
        minute: Math.max(goal.minute || 0, sport.minute || 0),
        home_score: goal.home_score ?? sport.home_score,
        away_score: goal.away_score ?? sport.away_score,
        is_live: goal.is_live || sport.is_live,
        is_finished: goal.is_finished || sport.is_finished
      };
    }

    result.push(preservePreviousData(merged));
  }

  for (const sport of sportList) {
    if (!usedSportIds.has(sport.sportapi_id)) {
      result.push(preservePreviousData(sport));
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
    let goalList = [];
    let sportList = [];

    // Birincil kaynak: Goal API
    try {
      const data = await getGoalFixtures();

      goalList = data.map(normalizeGoalMatch);

      sourceErrors.goalapi = null;

      console.log("GOAL API MAC SAYISI:", goalList.length);
    } catch (e) {
      sourceErrors.goalapi = e.message;
      console.log("GOAL API HATA:", e.message);
    }

    // İkincil kaynak: SportAPI
    try {
      const data = await sportGet("/fixtures/date/" + today());

      sportList = unwrap(data).map(normalizeSportMatch);

      sourceErrors.sportapi = null;

      console.log("SPORTAPI MAC SAYISI:", sportList.length);
    } catch (e) {
      sourceErrors.sportapi = e.message;
      console.log("SPORTAPI HATA:", e.message);
    }

    matches = mergeMatches(goalList, sportList);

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

// İstatistik satırlarını iç içe tüm veri yapılarında arar.
function findStatisticRows(value, depth = 0) {
  if (depth > 10 || value == null) return [];

  if (Array.isArray(value)) {
    const looksLikeRows = value.some(item =>
      item &&
      typeof item === "object" &&
      (
        item.type ||
        item.name ||
        item.statistic ||
        item.label ||
        item.key
      )
    );

    if (looksLikeRows) return value;

    for (const item of value) {
      const found = findStatisticRows(item, depth + 1);
      if (found.length) return found;
    }

    return [];
  }

  if (typeof value === "object") {
    // Goal API: data.match.fullTime / firstHalf / secondHalf
    const preferredKeys = [
      "fullTime",
      "firstHalf",
      "secondHalf",
      "statistics",
      "stats",
      "match",
      "data",
      "results",
      "fixtureStatistics",
      "teamStatistics",
      "homeTeamStatistics",
      "awayTeamStatistics"
    ];

    for (const key of preferredKeys) {
      if (value[key] != null) {
        const found = findStatisticRows(value[key], depth + 1);
        if (found.length) return found;
      }
    }

    // Bilinmeyen iç içe alanları da kontrol et.
    for (const [key, child] of Object.entries(value)) {
      if (preferredKeys.includes(key)) continue;

      if (child && typeof child === "object") {
        const found = findStatisticRows(child, depth + 1);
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
    total: "shots",
    totalshotsontarget: "shots_on_target",
    shotsontarget: "shots_on_target",
    shotsongoal: "shots_on_target",
    ontarget: "shots_on_target",
    shotsoffgoal: "shots_off_target",
    shotsofftarget: "shots_off_target",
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
      row.type ||
      row.name ||
      row.statistic ||
      row.label ||
      row.key ||
      "";

    const name = cleanText(rawName);
    const key = aliases[name];

    if (!key) continue;

    const home = numericValue(
      row.home ??
      row.homeValue ??
      row.homeTeamValue ??
      row.value?.home
    );

    const away = numericValue(
      row.away ??
      row.awayValue ??
      row.awayTeamValue ??
      row.value?.away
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
  if (Array.isArray(raw?.data?.events)) {
    return raw.data.events;
  }

  if (Array.isArray(raw?.events)) {
    return raw.events;
  }

  const direct = unwrap(raw);

  if (direct.length) return direct;

  return null;
}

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
      message: "İstatistik alanları henüz tanınmadı.",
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

  const attacks =
    Number(h.attacks || 0) +
    Number(a.attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    dangerous * 0.25 +
    attacks * 0.05;

  const remaining = Math.max(0, 90 - minute);

  const raw =
    12 +
    pressure * Math.max(0.2, remaining / 90);

  const probability = Math.max(
    5,
    Math.min(95, Math.round(raw))
  );

  const yes = probability >= 50;

  const predictions = [
    {
      type: "remaining_match_goal",
      probability,
      prediction: yes ? "OLUR" : "OLMAZ",
      color: yes ? "green" : "red"
    }
  ];

  // İlk yarı tahmini yalnızca ilk yarı devam ederken gösterilir.
  const period = String(match.period || match.status || "")
    .toUpperCase();

  const firstHalf =
    minute <= 45 &&
    !["2H", "HT", "SECOND_HALF", "HALF_TIME", "FT", "AET", "PEN"]
      .includes(period);

  if (firstHalf) {
    const firstHalfRaw =
      10 +
      pressure * Math.max(0.25, (45 - minute) / 45);

    const firstHalfProbability = Math.max(
      5,
      Math.min(95, Math.round(firstHalfRaw))
    );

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
    method: "basic_statistical_heuristic",
    warning: "Bu değer doğrulanmış bir tahmin modeli değildir.",
    minute,
    remaining_goal_probability: probability,
    remaining_goal: yes,
    remaining_goal_text: yes ? "OLUR" : "OLMAZ",
    color: yes ? "green" : "red",
    predictions,
    updated_at: new Date().toISOString()
  };
}

async function getGoalEnrichment(match) {
  if (!match.goalapi_id) return null;

  const id = encodeURIComponent(match.goalapi_id);

  // İstatistik ve olay istekleri birbirinden bağımsızdır.
  const results = await Promise.allSettled([
    goalGet("/fixtures/" + id + "/statistics"),
    goalGet("/fixtures/" + id + "/events")
  ]);

  const statsRaw =
    results[0].status === "fulfilled"
      ? results[0].value
      : null;

  const eventsRaw =
    results[1].status === "fulfilled"
      ? results[1].value
      : null;

  if (results[0].status === "rejected") {
    console.log(
      "GOAL API ISTATISTIK HATASI:",
      results[0].reason.message
    );
  }

  if (results[1].status === "rejected") {
    console.log(
      "GOAL API OLAY HATASI:",
      results[1].reason.message
    );
  }

  const stats = statsRaw ? normalizeStats(statsRaw) : null;
  const events = eventsRaw ? normalizeEvents(eventsRaw) : null;

  console.log("GOAL API ISTATISTIK:", match.goalapi_id, {
    statistics_keys: Object.keys(statsRaw || {}),
    statistics_recognized: Boolean(stats),
    events_count: events ? events.length : null
  });

  if (statsRaw && !stats) {
    console.log(
      "GOAL API ISTATISTIK YAPISI TANINMADI:",
      JSON.stringify(statsRaw).slice(0, 1500)
    );
  }

  return { stats, events };
}

async function getSportEnrichment(match) {
  if (!match.sportapi_id) return null;

  const id = encodeURIComponent(match.sportapi_id);

  const results = await Promise.allSettled([
    sportGet("/fixtures/" + id + "/stats"),
    sportGet("/fixtures/" + id + "/events")
  ]);

  const statsRaw =
    results[0].status === "fulfilled"
      ? results[0].value
      : null;

  const eventsRaw =
    results[1].status === "fulfilled"
      ? results[1].value
      : null;

  const stats = statsRaw ? normalizeStats(statsRaw) : null;
  const events = eventsRaw ? normalizeEvents(eventsRaw) : null;

  console.log("SPORTAPI ISTATISTIK:", match.sportapi_id, {
    statistics_recognized: Boolean(stats),
    events_count: events ? events.length : null
  });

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

    // Önce Goal API istatistikleri.
    if (match.goalapi_id) {
      try {
        result = await getGoalEnrichment(match);
      } catch (e) {
        console.log("GOAL API ANALIZ HATASI:", e.message);
      }
    }

    // Yalnızca eksik alanlar için SportAPI yedeği.
    if (
      (!result || !result.stats || !result.events) &&
      match.sportapi_id
    ) {
      try {
        const backup = await getSportEnrichment(match);

        if (backup) {
          result = {
            stats: result?.stats || backup.stats,
            events: result?.events || backup.events
          };
        }
      } catch (e) {
        console.log("SPORTAPI YEDEK HATASI:", e.message);
      }
    }

    if (result) {
      match.stats = result.stats || match.stats;
      match.events = result.events || match.events;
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
    console.log("CANLI ANALIZ GENEL HATA:", e.message);
  } finally {
    enriching = false;
  }
}

// API ROUTES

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
    return res.status(404).json({
      success: false,
      message: "Maç bulunamadı"
    });
  }

  res.json({
    success: true,
    data: match,
    analysis: match.analysis || { available: false }
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Endpoint bulunamadı"
  });
});

app.listen(PORT, () => {
  console.log("GOAL RADAR BACKEND AKTIF:", PORT);
  console.log("SPORTAPI KEY:", Boolean(SPORTAPI_KEY));
  console.log("GOAL API KEY:", Boolean(GOAL_API_KEY));

  refreshMatches();

  setInterval(refreshMatches, REFRESH_INTERVAL);
  setInterval(enrichOneLiveMatch, ENRICH_INTERVAL);
});
