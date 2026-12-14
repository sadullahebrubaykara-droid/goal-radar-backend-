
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
const ENRICH_INTERVAL = 20000;
const ENRICH_MAX_AGE = 120000;
const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { sportapi: null, goalapi: null };
let refreshing = false;
let enriching = false;
let enrichIndex = 0;

// --------------------------------------------------
// GENEL YARDIMCI FONKSIYONLAR
// --------------------------------------------------

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(value) {
  return String(value ?? "")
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

    if (value !== undefined && value !== null) {
      return value;
    }
  }

  return null;
}

function unwrap(value) {
  let current = value;

  for (let i = 0; i < 8; i++) {
    if (Array.isArray(current)) return current;
    if (!current || typeof current !== "object") break;

    const arrayKeys = [
      "data",
      "results",
      "fixtures",
      "response",
      "matches",
      "items"
    ];

    let foundArray = false;

    for (const key of arrayKeys) {
      if (Array.isArray(current[key])) {
        return current[key];
      }
    }

    for (const key of ["data", "result"]) {
      if (
        current[key] &&
        typeof current[key] === "object"
      ) {
        current = current[key];
        foundArray = true;
        break;
      }
    }

    if (!foundArray) break;
  }

  return [];
}

function getStatus(obj) {
  const value = getValue(obj, [
    "status.short",
    "fixture.status.short",
    "matchStatus",
    "status",
    "fixture.status",
    "match_status",
    "state"
  ]);

  if (value && typeof value === "object") {
    return String(value.short || value.code || value.name || "");
  }

  return String(value || "");
}

function getMinute(obj) {
  const value = getValue(obj, [
    "matchElapsed",
    "elapsed",
    "minute",
    "matchMinute",
    "time.elapsed",
    "status.elapsed",
    "fixture.status.elapsed",
    "time.minute"
  ]);

  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function isLive(status, obj = {}) {
  const s = String(status || "").toUpperCase().replace(/[\s-]/g, "_");

  return [
    "LIVE", "1H", "2H", "HT", "ET", "P",
    "FIRST_HALF", "SECOND_HALF", "HALF_TIME",
    "INPLAY", "IN_PLAY", "PLAYING",
    "1ST_HALF", "2ND_HALF",
    "Q1", "Q2", "Q3", "Q4"
  ].includes(s) ||
  obj.is_live === true ||
  obj.isLive === true ||
  obj.inPlay === true;
}

function isFinished(status) {
  return [
    "FT", "AET", "PEN", "FINISHED",
    "FULL_TIME", "ENDED", "CANCELLED",
    "CANCELED", "ABANDONED"
  ].includes(String(status || "").toUpperCase());
}

function numericValue(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const cleaned = value
      .replace("%", "")
      .replace(",", ".")
      .trim();

    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  if (value && typeof value === "object") {
    return numericValue(
      value.value ??
      value.total ??
      value.count ??
      value.number
    );
  }

  return null;
}

// --------------------------------------------------
// MAC NORMALIZE
// --------------------------------------------------

function normalizeSportMatch(m) {
  const home = getValue(m, [
    "home_team",
    "homeTeam.name",
    "home.name",
    "teams.home.name",
    "homeTeamName"
  ]) || "Ev sahibi";

  const away = getValue(m, [
    "away_team",
    "awayTeam.name",
    "away.name",
    "teams.away.name",
    "awayTeamName"
  ]) || "Deplasman";

  const id = String(getValue(m, [
    "id",
    "fixture_id",
    "fixture.id"
  ]) || "");

  const status = getStatus(m);

  return {
    id,
    sportapi_id: id || null,
    goalapi_id: null,
    source: "sportapi",

    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,

    home_score: Number(getValue(m, [
      "home_score",
      "goals.home",
      "score.home",
      "homeScore",
      "homeTeam.score",
      "scores.home"
    ]) || 0),

    away_score: Number(getValue(m, [
      "away_score",
      "goals.away",
      "score.away",
      "awayScore",
      "awayTeam.score",
      "scores.away"
    ]) || 0),

    league: getValue(m, [
      "league.name",
      "league",
      "competition.name"
    ]) || "",

    date: getValue(m, [
      "date",
      "fixture.date",
      "kickoffUtc",
      "startTime"
    ]),

    status,
    period: getValue(m, [
      "matchPeriod",
      "period",
      "fixture.status.long"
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
    "homeTeam.name",
    "homeTeamName",
    "home_team",
    "home.name",
    "teams.home.name"
  ]) || "Ev sahibi";

  const away = getValue(m, [
    "awayTeam.name",
    "awayTeamName",
    "away_team",
    "away.name",
    "teams.away.name"
  ]) || "Deplasman";

  const id = String(getValue(m, [
    "id",
    "fixtureId",
    "fixture_id",
    "fixture.id"
  ]) || "");

  const status = getStatus(m);

  return {
    id: "goalapi_" + id,
    sportapi_id: null,
    goalapi_id: id || null,
    source: "goalapi",

    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,

    home_score: Number(getValue(m, [
      "homeScore",
      "homeTeam.score",
      "score.home",
      "goals.home"
    ]) || 0),

    away_score: Number(getValue(m, [
      "awayScore",
      "awayTeam.score",
      "score.away",
      "goals.away"
    ]) || 0),

    league: getValue(m, [
      "league.name",
      "league",
      "competition.name"
    ]) || "",

    date: getValue(m, [
      "kickoffUtc",
      "date",
      "startTime"
    ]),

    status,
    period: getValue(m, [
      "matchPeriod",
      "period"
    ]) || "",

    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),

    stats: null,
    events: null,
    analysis: { available: false }
  };
}

// --------------------------------------------------
// API ISTEKLERI
// --------------------------------------------------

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
    throw new Error(
      "JSON okunamadı. HTTP " + response.status
    );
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

  const result = await apiRequest(
    SPORT_BASE + path,
    { "X-Api-Key": SPORTAPI_KEY }
  );

  console.log("SPORTAPI HTTP: 200", path);
  return result;
}

async function goalGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error("GOAL_API_KEY bulunamadı");
  }

  console.log("GOAL API ISTEK:", path);

  const result = await apiRequest(
    GOAL_BASE + path,
    { Authorization: "Bearer " + GOAL_API_KEY }
  );

  console.log("GOAL API HTTP: 200", path);
  return result;
}

// --------------------------------------------------
// MACLARI BIRLESTIRME
// --------------------------------------------------

function matchKey(m) {
  return (
    cleanText(m.home_team) +
    "_" +
    cleanText(m.away_team)
  );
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
        minute: Math.max(
          sport.minute || 0,
          goal.minute || 0
        ),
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

// Yenileme sırasında eski istatistikleri ve analizleri korur.
function preserveEnrichment(newMatches, oldMatches) {
  const oldById = new Map();

  for (const old of oldMatches) {
    if (old.sportapi_id) {
      oldById.set("sport:" + old.sportapi_id, old);
    }

    if (old.goalapi_id) {
      oldById.set("goal:" + old.goalapi_id, old);
    }

    oldById.set("teams:" + matchKey(old), old);
  }

  return newMatches.map(match => {
    const old =
      (match.sportapi_id &&
        oldById.get("sport:" + match.sportapi_id)) ||
      (match.goalapi_id &&
        oldById.get("goal:" + match.goalapi_id)) ||
      oldById.get("teams:" + matchKey(match));

    if (!old) return match;

    return {
      ...match,
      stats: old.stats || match.stats,
      events: old.events || match.events,
      analysis: old.analysis || match.analysis,
      enriched_at: old.enriched_at || null
    };
  });
}

// --------------------------------------------------
// FIKSTUR LISTELERI
// --------------------------------------------------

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
      "GOAL API SAYFA:",
      page + 1,
      "MAC:",
      items.length,
      "TOPLAM:",
      all.length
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
      const data = await sportGet(
        "/fixtures/date/" + today()
      );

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

    const combined = mergeMatches(sportList, goalList);

    // Eski analizleri silmeden yeni fikstürü kaydet.
    matches = preserveEnrichment(combined, matches);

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

// --------------------------------------------------
// ISTATISTIK OKUMA - DUZELTILMIS
// --------------------------------------------------

function findStatisticRows(value, depth = 0) {
  if (depth > 12 || value == null) return [];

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
      ) &&
      (
        item.home !== undefined ||
        item.away !== undefined ||
        item.homeValue !== undefined ||
        item.awayValue !== undefined ||
        item.value !== undefined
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
    // Goal API'nin gerçek yapısı:
    // data.match.fullTime
    // data.match.firstHalf
    // data.match.secondHalf
    const priorityKeys = [
      "fullTime",
      "firstHalf",
      "secondHalf",
      "statistics",
      "stats",
      "match",
      "data",
      "results",
      "response",
      "fixtureStatistics",
      "teamStatistics",
      "homeTeamStatistics",
      "awayTeamStatistics"
    ];

    for (const key of priorityKeys) {
      if (value[key] != null) {
        const found = findStatisticRows(
          value[key],
          depth + 1
        );

        if (found.length) return found;
      }
    }

    // Bilinmeyen iç içe veri yapıları için genel tarama.
    for (const [key, child] of Object.entries(value)) {
      if (priorityKeys.includes(key)) continue;

      if (child && typeof child === "object") {
        const found = findStatisticRows(
          child,
          depth + 1
        );

        if (found.length) return found;
      }
    }
  }

  return [];
}

const STAT_ALIASES = {
  shots: "shots",
  shotstotal: "shots",
  totalshots: "shots",
  totalshotsontarget: "shots_on_target",
  shotsontarget: "shots_on_target",
  shotsongoal: "shots_on_target",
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
  saves: "saves",
  passestotal: "passes",
  passesaccurate: "accurate_passes",
  shotsinsidebox: "shots_inside_box",
  shotsoutsidebox: "shots_outside_box"
};

function parseStatisticRows(rows) {
  const result = {
    home: {},
    away: {}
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
    const key = STAT_ALIASES[name];

    if (!key) continue;

    const home = numericValue(
      row.home ??
      row.homeValue ??
      row.homeTeamValue ??
      row.value?.home ??
      row.values?.home
    );

    const away = numericValue(
      row.away ??
      row.awayValue ??
      row.awayTeamValue ??
      row.value?.away ??
      row.values?.away
    );

    if (home !== null && away !== null) {
      result.home[key] = home;
      result.away[key] = away;
    }
  }

  return (
    Object.keys(result.home).length > 0 &&
    Object.keys(result.away).length > 0
  ) ? result : null;
}

function normalizeStats(raw) {
  if (!raw || typeof raw !== "object") return null;

  // Önce Goal API'nin tam zamanlı istatistiklerini oku.
  const fullTimeRows = findStatisticRows(
    raw?.data?.match?.fullTime
  );

  const fullTime = parseStatisticRows(fullTimeRows);

  // İlk yarı ve ikinci yarı istatistiklerini de sakla.
  const firstHalfRows = findStatisticRows(
    raw?.data?.match?.firstHalf
  );

  const secondHalfRows = findStatisticRows(
    raw?.data?.match?.secondHalf
  );

  const firstHalf = parseStatisticRows(firstHalfRows);
  const secondHalf = parseStatisticRows(secondHalfRows);

  // Goal API dışındaki kaynaklarda genel arama yap.
  const generalRows = findStatisticRows(raw);
  const general = parseStatisticRows(generalRows);

  const main = fullTime || general;

  if (!main) return null;

  return {
    home: main.home,
    away: main.away,
    firstHalf: firstHalf,
    secondHalf: secondHalf,
    fullTime: fullTime,
    source: "normalized"
  };
}

// --------------------------------------------------
// OLAYLARI OKUMA
// --------------------------------------------------

function normalizeEvents(raw) {
  if (!raw) return null;

  const direct = unwrap(raw);
  if (direct.length) return direct;

  const possible = [
    raw?.data?.events,
    raw?.data?.match?.events,
    raw?.events,
    raw?.results
  ];

  for (const item of possible) {
    if (Array.isArray(item)) return item;
  }

  // API başarılı cevap verdi ama olay listesi boş olabilir.
  if (raw?.success === true) return [];

  return null;
}

// --------------------------------------------------
// ANALIZ
// --------------------------------------------------

function calculateAnalysis(match) {
  if (!match.stats) {
    return {
      available: false,
      message: "İstatistik verisi henüz hazır değil.",
      predictions: []
    };
  }

  const h = match.stats.home || {};
  const a = match.stats.away || {};

  const hasShots =
    h.shots !== undefined ||
    a.shots !== undefined ||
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
    dangerous * 0.15;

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

  // İlk yarı devam ediyorsa ilk yarı gol tahmini üret.
  if (
    minute <= 45 &&
    !["HT", "HALF_TIME", "2H", "SECOND_HALF"].includes(
      String(match.status || "").toUpperCase()
    )
  ) {
    const firstHalfStats =
      match.stats.firstHalf || match.stats;

    const fh = firstHalfStats.home || {};
    const fa = firstHalfStats.away || {};

    const fhShots =
      Number(fh.shots || 0) +
      Number(fa.shots || 0);

    const fhTarget =
      Number(fh.shots_on_target || 0) +
      Number(fa.shots_on_target || 0);

    const fh
