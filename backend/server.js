const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const TIMEZONE = process.env.APP_TIMEZONE || "Europe/Istanbul";

const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const SPORT_BASE = "https://sportapi.ai/api";
const GOAL_BASE = "https://api.goal-api.com/v1";

const REFRESH_INTERVAL = Number(process.env.REFRESH_INTERVAL || 120000);
const ENRICH_INTERVAL = Number(process.env.ENRICH_INTERVAL || 120000);
const ENRICH_BATCH_SIZE = Number(process.env.ENRICH_BATCH_SIZE || 5);

const GOAL_PAGE_SIZE = 100;
const GOAL_MAX_PAGES = 20;

let matches = [];
let lastUpdate = null;
let lastError = null;

let sourceErrors = {
  sportapi: null,
  goalapi: null
};

let refreshing = false;
let enriching = false;
let enrichIndex = 0;

function formatDateInTimezone(dateInput = new Date(), timeZone = TIMEZONE) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return "";

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const year = parts.find(p => p.type === "year")?.value;
  const month = parts.find(p => p.type === "month")?.value;
  const day = parts.find(p => p.type === "day")?.value;

  return year && month && day ? `${year}-${month}-${day}` : "";
}

function today() {
  return formatDateInTimezone(new Date(), TIMEZONE);
}

function cleanText(value) {
  return String(value || "")
    .toLocaleLowerCase("en")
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

    if (!current || typeof current !== "object") {
      break;
    }

    for (const key of [
      "data",
      "results",
      "fixtures",
      "response",
      "items"
    ]) {
      if (Array.isArray(current[key])) {
        return current[key];
      }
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

function getStatus(obj) {
  const value = getValue(obj, [
    "matchStatus",
    "status.short",
    "status",
    "fixture.status.short",
    "fixture.status",
    "match_status"
  ]);

  if (value && typeof value === "object") {
    return String(value.short || value.name || value.long || "");
  }

  return String(value || "");
}

function isLive(status, obj = {}) {
  const s = String(status || "").toUpperCase();

  return (
    [
      "LIVE",
      "1H",
      "2H",
      "HT",
      "ET",
      "P",
      "FIRST_HALF",
      "SECOND_HALF",
      "HALF_TIME",
      "INPLAY",
      "IN_PLAY",
      "PLAYING",
      "İLK_YARI",
      "İKİNCİ_YARI",
      "DEVRE_ARASI"
    ].includes(s) ||
    obj.is_live === true ||
    obj.isLive === true
  );
}

function isFinished(status) {
  return [
    "FT",
    "AET",
    "PEN",
    "FINISHED",
    "FINISH",
    "ENDED",
    "COMPLETED"
  ].includes(String(status || "").toUpperCase());
}

function extractTeamName(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") {
    return raw.name || raw.shortName || raw.title || fallback;
  }
  return fallback;
}

function normalizeSportMatch(m) {
  const homeRaw = getValue(m, [
    "home_team",
    "homeTeam.name",
    "homeTeam",
    "home.name",
    "home",
    "teams.home.name",
    "homeTeamName"
  ]);

  const awayRaw = getValue(m, [
    "away_team",
    "awayTeam.name",
    "awayTeam",
    "away.name",
    "away",
    "teams.away.name",
    "awayTeamName"
  ]);

  const id = String(
    getValue(m, [
      "id",
      "fixture_id",
      "fixture.id"
    ]) || ""
  );

  const status = getStatus(m);
  const homeScore = Number(
    getValue(m, [
      "home_score",
      "goals.home",
      "score.home",
      "homeScore",
      "homeTeam.score"
    ]) ?? 0
  );
  const awayScore = Number(
    getValue(m, [
      "away_score",
      "goals.away",
      "score.away",
      "awayScore",
      "awayTeam.score"
    ]) ?? 0
  );

  return {
    id: id ? `sportapi_${id}` : "",
    sportapi_id: id || null,
    goalapi_id: null,
    source: "sportapi",

    home_team: extractTeamName(homeRaw, "Ev sahibi"),
    away_team: extractTeamName(awayRaw, "Deplasman"),

    home_score: Number.isFinite(homeScore) ? homeScore : 0,
    away_score: Number.isFinite(awayScore) ? awayScore : 0,

    league: extractTeamName(
      getValue(m, ["league.name", "league", "competition.name"]),
      ""
    ),

    date: getValue(m, [
      "date",
      "fixture.date",
      "kickoffUtc"
    ]),

    status,
    period: String(
      getValue(m, [
        "matchPeriod",
        "period",
        "fixture.status.long"
      ]) || ""
    ),

    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),

    stats: null,
    events: null,
    analysis: { available: false },
    enriched_at: null
  };
}

function normalizeGoalMatch(m) {
  const homeRaw = getValue(m, [
    "homeTeam.name",
    "homeTeam",
    "homeTeamName",
    "home_team",
    "home.name",
    "home"
  ]);

  const awayRaw = getValue(m, [
    "awayTeam.name",
    "awayTeam",
    "awayTeamName",
    "away_team",
    "away.name",
    "away"
  ]);

  const id = String(
    getValue(m, [
      "id",
      "fixtureId",
      "fixture_id"
    ]) || ""
  );

  const status = getStatus(m);
  const homeScore = Number(
    getValue(m, [
      "homeScore",
      "homeTeam.score",
      "score.home",
      "goals.home"
    ]) ?? 0
  );
  const awayScore = Number(
    getValue(m, [
      "awayScore",
      "awayTeam.score",
      "score.away",
      "goals.away"
    ]) ?? 0
  );

  return {
    id: id ? `goalapi_${id}` : "",
    sportapi_id: null,
    goalapi_id: id || null,
    source: "goalapi",

    home_team: extractTeamName(homeRaw, "Ev sahibi"),
    away_team: extractTeamName(awayRaw, "Deplasman"),

    home_score: Number.isFinite(homeScore) ? homeScore : 0,
    away_score: Number.isFinite(awayScore) ? awayScore : 0,

    league: extractTeamName(
      getValue(m, ["league.name", "league", "competition.name"]),
      ""
    ),

    date: getValue(m, [
      "kickoffUtc",
      "date",
      "startTime"
    ]),

    status,
    period: String(
      getValue(m, [
        "matchPeriod",
        "period"
      ]) || ""
    ),

    minute: getMinute(m),
    is_live: isLive(status, m),
    is_finished: isFinished(status),

    stats: null,
    events: null,
    analysis: { available: false },
    enriched_at: null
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
    throw new Error(`JSON okunamadı. HTTP ${response.status}`);
  }

  if (!response.ok || json?.success === false) {
    throw new Error(
      `HTTP ${response.status}: ${String(json?.message || body).slice(0, 250)}`
    );
  }

  return json;
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) {
    throw new Error("SPORTAPI_KEY bulunamadı");
  }

  console.log("SPORTAPI ISTEK:", path);

  const result = await apiRequest(`${SPORT_BASE}${path}`, {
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

  const result = await apiRequest(`${GOAL_BASE}${path}`, {
    Authorization: `Bearer ${GOAL_API_KEY}`
  });

  console.log("GOAL API HTTP: 200", path);
  return result;
}

function getDateKey(value) {
  if (!value) return "";
  return formatDateInTimezone(value, TIMEZONE) || String(value).slice(0, 10);
}

function teamSimilarity(a, b) {
  const x = cleanText(a);
  const y = cleanText(b);

  if (!x || !y) return 0;
  if (x === y) return 1;

  if (x.includes(y) || y.includes(x)) {
    return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  }

  const longer = x.length >= y.length ? x : y;
  const shorter = x.length >= y.length ? y : x;

  let previous = Array.from({ length: shorter.length + 1 }, (_, i) => i);

  for (let i = 1; i <= longer.length; i++) {
    const current = [i];

    for (let j = 1; j <= shorter.length; j++) {
      const cost = longer[i - 1] === shorter[j - 1] ? 0 : 1;
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost
      );
    }

    previous = current;
  }

  return 1 - previous[shorter.length] / Math.max(longer.length, shorter.length);
}

function sameFixture(sport, goal) {
  const homeScore = teamSimilarity(sport.home_team, goal.home_team);
  const awayScore = teamSimilarity(sport.away_team, goal.away_team);

  if (homeScore < 0.84 || awayScore < 0.84) {
    return false;
  }

  const sportDate = getDateKey(sport.date);
  const goalDate = getDateKey(goal.date);

  if (sportDate && goalDate && sportDate !== goalDate) {
    return false;
  }

  return true;
}

function matchKey(m) {
  return `${cleanText(m.home_team)}_${cleanText(m.away_team)}`;
}

function mergeMatches(sportList, goalList) {
  const result = [];
  const usedGoalIds = new Set();

  for (const sport of sportList) {
    const exact = goalList.find(
      g => g.goalapi_id && !usedGoalIds.has(g.goalapi_id) && matchKey(g) === matchKey(sport)
    );

    const goal =
      exact ||
      goalList.find(
        g => g.goalapi_id && !usedGoalIds.has(g.goalapi_id) && sameFixture(sport, g)
      );

    if (goal) {
      usedGoalIds.add(goal.goalapi_id);

      const liveFlag = Boolean(sport.is_live || goal.is_live);
      const finishedFlag = Boolean(sport.is_finished || goal.is_finished);
      const preferGoalScore =
        goal.is_live && !sport.is_live
          ? true
          : Math.max(sport.home_score + sport.away_score, goal.home_score + goal.away_score) ===
              goal.home_score + goal.away_score &&
            (goal.home_score > sport.home_score || goal.away_score > sport.away_score);

      result.push({
        ...sport,
        id: sport.sportapi_id ? `sportapi_${sport.sportapi_id}` : `goalapi_${goal.goalapi_id}`,
        goalapi_id: goal.goalapi_id,
        source: "sportapi+goalapi",

        home_score: preferGoalScore ? goal.home_score : sport.home_score,
        away_score: preferGoalScore ? goal.away_score : sport.away_score,

        league: goal.league || sport.league,
        date: sport.date || goal.date,
        status: goal.status || sport.status,
        period: goal.period || sport.period,

        minute: Math.max(sport.minute || 0, goal.minute || 0),
        is_live: liveFlag,
        is_finished: finishedFlag
      });
    } else {
      result.push(sport);
    }
  }

  for (const goal of goalList) {
    if (!goal.goalapi_id || !usedGoalIds.has(goal.goalapi_id)) {
      result.push(goal);
    }
  }

  return result;
}

async function getGoalFixtures() {
  let all = [];
  const dateStr = today();

  for (let page = 0; page < GOAL_MAX_PAGES; page++) {
    const offset = page * GOAL_PAGE_SIZE;
    const path = `/fixtures/date/${dateStr}?limit=${GOAL_PAGE_SIZE}&offset=${offset}`;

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

function preservePreviousData(newMatches) {
  const oldByGoalId = new Map();
  const oldBySportId = new Map();

  for (const old of matches) {
    if (old.goalapi_id) oldByGoalId.set(String(old.goalapi_id), old);
    if (old.sportapi_id) oldBySportId.set(String(old.sportapi_id), old);
  }

  return newMatches.map(current => {
    const old =
      (current.goalapi_id && oldByGoalId.get(String(current.goalapi_id))) ||
      (current.sportapi_id && oldBySportId.get(String(current.sportapi_id)));

    if (!old) {
      return {
        ...current,
        analysis: calculateAnalysis(current)
      };
    }

    const updated = {
      ...current,
      stats: old.stats || current.stats,
      events: old.events || current.events,
      enriched_at: old.enriched_at || null
    };

    updated.analysis = calculateAnalysis(updated);
    return updated;
  });
}

function findStatisticRows(raw) {
  if (!raw) return [];

  const directPaths = [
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

  for (const candidate of directPaths) {
    if (
      Array.isArray(candidate) &&
      candidate.some(
        row =>
          row &&
          typeof row === "object" &&
          (row.type || row.name || row.label)
      )
    ) {
      return candidate;
    }
  }

  function search(value, depth = 0) {
    if (depth > 10 || value == null) return [];

    if (Array.isArray(value)) {
      if (
        value.some(
          row =>
            row &&
            typeof row === "object" &&
            (row.type || row.name || row.label || row.key)
        )
      ) {
        return value;
      }

      for (const item of value) {
        const found = search(item, depth + 1);
        if (found.length) return found;
      }

      return [];
    }

    if (typeof value === "object") {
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
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const cleaned = value.replace("%", "").replace(",", ".").trim();
    const n = parseFloat(cleaned);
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

  if (
    result.home.shots === undefined &&
    (result.home.shots_on_target !== undefined ||
      result.home.shots_off_target !== undefined ||
      result.home.shots_blocked !== undefined)
  ) {
    result.home.shots =
      (result.home.shots_on_target || 0) +
      (result.home.shots_off_target || 0) +
      (result.home.shots_blocked || 0);
  }

  if (
    result.away.shots === undefined &&
    (result.away.shots_on_target !== undefined ||
      result.away.shots_off_target !== undefined ||
      result.away.shots_blocked !== undefined)
  ) {
    result.away.shots =
      (result.away.shots_on_target || 0) +
      (result.away.shots_off_target || 0) +
      (result.away.shots_blocked || 0);
  }

  const hasHome = Object.keys(result.home).length > 0;
  const hasAway = Object.keys(result.away).length > 0;

  return hasHome && hasAway ? result : null;
}

function normalizeEvents(raw) {
  if (!raw) return null;

  const direct = unwrap(raw);
  if (direct.length) return direct;

  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;
  if (Array.isArray(raw?.data)) return raw.data;

  return [];
}

function calculateAnalysis(match) {
  if (!match?.stats) {
    return {
      available: false,
      message: "İstatistik verisi bekleniyor.",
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
    a.dangerous_attacks !== undefined ||
    h.attacks !== undefined ||
    a.attacks !== undefined;

  if (!hasShots) {
    return {
      available: false,
      message: "Tahmin için yeterli istatistik yok.",
      predictions: []
    };
  }

  const minute = Number(match.minute || 0);
  const shots = Number(h.shots || 0) + Number(a.shots || 0);
  const target = Number(h.shots_on_target || 0) + Number(a.shots_on_target || 0);
  const corners = Number(h.corners || 0) + Number(a.corners || 0);
  const dangerous = Number(h.dangerous_attacks || 0) + Number(a.dangerous_attacks || 0);
  const attacks = Number(h.attacks || 0) + Number(a.attacks || 0);

  const pressure =
    target * 5 +
    shots * 1.5 +
    corners * 2 +
    dangerous * 0.35 +
    attacks * 0.05;

  const remaining = Math.max(0, 90 - minute);
  const rawProbability = 12 + pressure * Math.max(0.2, remaining / 90);
  const probability = Math.max(5, Math.min(95, Math.round(rawProbability)));
  const remainingYes = probability >= 50;

  const predictions = [
    {
      type: "remaining_match_goal",
      probability,
      prediction: remainingYes ? "OLUR" : "OLMAZ",
      color: remainingYes ? "green" : "red"
    }
  ];

  let firstHalfProbability = null;
  const status = String(match.status || "").toUpperCase();

  if (
    minute <= 45 &&
    !["HT", "HALF_TIME", "DEVRE_ARASI"].includes(status)
  ) {
    const firstHalfRemaining = Math.max(0, 45 - minute);

    firstHalfProbability = Math.max(
      5,
      Math.min(
        95,
        Math.round(10 + pressure * Math.max(0.2, firstHalfRemaining / 45))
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
