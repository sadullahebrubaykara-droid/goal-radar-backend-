
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;

const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const SPORTAPI_BASE = "https://sportapi.ai/api";

const GOAL_API_KEY = process.env.GOAL_API_KEY;
const GOAL_API_BASE = "https://api.goal-api.com/v1";

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { sportapi: null, goalapi: null };
let refreshing = false;
let enriching = false;
let lastEnrichment = 0;
let enrichmentIndex = 0;

const REFRESH_INTERVAL = 120000;
const ENRICH_INTERVAL = 15 * 60 * 1000;
const GOAL_API_PAGE_SIZE = 100;
const GOAL_API_MAX_PAGES = 20;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function parseMinute(value) {
  if (value === null || value === undefined) return null;

  const text = String(value);
  const match = text.match(/\d+/);

  return match ? Number(match[0]) : null;
}

function isFinishedStatus(status, period) {
  const s = String(status || "").toUpperCase();
  const p = String(period || "").toUpperCase();

  return [
    "FT", "FINISHED", "FULL_TIME", "AET",
    "PENS", "PENALTIES", "COMPLETED",
    "CANCELLED", "POSTPONED", "ABANDONED"
  ].includes(s) || [
    "FINISHED", "PENALTIES"
  ].includes(p);
}

function isLiveStatus(status, period) {
  const s = String(status || "").toUpperCase();
  const p = String(period || "").toUpperCase();

  if (isFinishedStatus(s, p)) return false;

  return [
    "LIVE", "IN_PLAY", "INPLAY", "1H", "2H",
    "HT", "HALFTIME", "FIRST_HALF",
    "SECOND_HALF", "EXTRA_TIME"
  ].includes(s) || [
    "FIRST_HALF", "HALF_TIME",
    "SECOND_HALF", "EXTRA_TIME"
  ].includes(p);
}

async function sportApiGet(path) {
  if (!SPORTAPI_KEY) {
    throw new Error("SPORTAPI_KEY bulunamadi");
  }

  console.log("SPORTAPI ISTEK:", path);

  const response = await fetch(SPORTAPI_BASE + path, {
    headers: { "X-Api-Key": SPORTAPI_KEY },
    signal: AbortSignal.timeout(20000)
  });

  console.log("SPORTAPI HTTP:", response.status, path);

  const raw = await response.text();

  if (!response.ok) {
    throw new Error("SportAPI HTTP " + response.status + ": " + raw.slice(0, 300));
  }

  return JSON.parse(raw);
}

async function goalApiGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error("GOAL_API_KEY bulunamadi");
  }

  console.log("GOAL API ISTEK:", path);

  const response = await fetch(GOAL_API_BASE + path, {
    headers: {
      "Authorization": "Bearer " + GOAL_API_KEY,
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(20000)
  });

  console.log("GOAL API HTTP:", response.status, path);

  const raw = await response.text();

  if (!response.ok) {
    throw new Error("GOAL API HTTP " + response.status + ": " + raw.slice(0, 300));
  }

  return JSON.parse(raw);
}

function normalizeSportMatch(m) {
  const status = String(m.status || "").toUpperCase();
  const finished = isFinishedStatus(status, "");
  const live = isLiveStatus(status, "");

  return {
    id: String(m.id),
    sportapi_id: String(m.id),
    goalapi_id: null,
    source: "sportapi",

    home_team: m.home_team || null,
    away_team: m.away_team || null,
    home_id: m.home_id || null,
    away_id: m.away_id || null,

    league: m.league_name || null,
    date: m.date || null,
    kickoff: m.kickoff_utc || m.datetime || null,

    status: status.toLowerCase(),
    period: null,
    minute: parseMinute(m.minute),

    home_score: m.home_score ?? null,
    away_score: m.away_score ?? null,

    is_live: live && !finished,
    is_finished: finished,

    stats: null,
    events: null,
    analysis: {
      available: false,
      message: "Canli analiz verisi bekleniyor",
      predictions: []
    }
  };
}

function normalizeGoalMatch(m) {
  const homeTeam =
    m.homeTeam?.name ||
    m.homeTeamName ||
    m.home_team ||
    null;

  const awayTeam =
    m.awayTeam?.name ||
    m.awayTeamName ||
    m.away_team ||
    null;

  const league =
    m.league?.name ||
    m.leagueName ||
    m.league_name ||
    null;

  const status = String(
    m.matchStatus || m.status || ""
  ).toUpperCase();

  const period = String(
    m.matchPeriod || m.period || ""
  ).toUpperCase();

  const finished = isFinishedStatus(status, period);
  const live = isLiveStatus(status, period);

  const minute =
    m.matchElapsed ??
    m.matchMinute ??
    m.minute ??
    m.clock?.elapsed ??
    null;

  return {
    id: "goalapi_" + String(m.id),
    sportapi_id: null,
    goalapi_id: String(m.id),
    source: "goalapi",

    home_team: homeTeam,
    away_team: awayTeam,
    home_id: m.homeTeam?.id || m.homeTeamId || null,
    away_id: m.awayTeam?.id || m.awayTeamId || null,

    league,
    date: m.matchDate || m.date || null,
    kickoff: m.kickoffUtc || m.matchDate || null,

    status: status.toLowerCase(),
    period: period || null,
    minute: parseMinute(minute),

    home_score:
      m.homeTeamScore ?? m.homeScore ?? m.home_score ?? null,
    away_score:
      m.awayTeamScore ?? m.awayScore ?? m.away_score ?? null,

    is_live: live && !finished,
    is_finished: finished,

    stats: null,
    events: null,
    analysis: {
      available: false,
      message: "Canli analiz verisi bekleniyor",
      predictions: []
    }
  };
}

function getGoalApiArray(result) {
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result?.data?.data)) return result.data.data;
  if (Array.isArray(result?.fixtures)) return result.fixtures;
  return [];
}

async function fetchGoalApiFixtures(date) {
  let all = [];
  let offset = 0;

  for (let page = 0; page < GOAL_API_MAX_PAGES; page++) {
    const path =
      `/fixtures/date/${date}?limit=${GOAL_API_PAGE_SIZE}&offset=${offset}`;

    const result = await goalApiGet(path);

    if (result.success === false) {
      throw new Error("GOAL API basarili yanit vermedi");
    }

    const pageData = getGoalApiArray(result);
    all = all.concat(pageData);

    console.log(
      "GOAL API SAYFA:",
      page + 1,
      "MAC:",
      pageData.length,
      "TOPLAM:",
      all.length
    );

    const pagination = result.pagination || {};

    if (pagination.hasMore !== true) break;
    if (pageData.length === 0) break;

    offset = Number(pagination.offset ?? offset) + pageData.length;
  }

  return all;
}

function matchKey(match) {
  const home = cleanText(match.home_team);
  const away = cleanText(match.away_team);

  if (!home || !away) return null;

  const kickoff = match.kickoff
    ? new Date(match.kickoff).getTime()
    : null;

  const timePart = Number.isFinite(kickoff)
    ? Math.floor(kickoff / 60000)
    : match.date || "";

  return `${home}|${away}|${timePart}`;
}

function mergeMatches(sportMatches, goalMatches) {
  const merged = [];
  const usedGoalIndexes = new Set();

  for (const sport of sportMatches) {
    const sportKey = matchKey(sport);
    let duplicateIndex = -1;

    if (sportKey) {
      duplicateIndex = goalMatches.findIndex((goal, index) => {
        if (usedGoalIndexes.has(index)) return false;

        const goalKey = matchKey(goal);
        if (goalKey === sportKey) return true;

        // Saat bilgisi kaynaklar arasinda farkliysa
        // takimlar ve mac tarihi ile ikinci kontrol.
        const sameTeams =
          cleanText(sport.home_team) === cleanText(goal.home_team) &&
          cleanText(sport.away_team) === cleanText(goal.away_team);

        return sameTeams &&
          sport.date &&
          goal.date &&
          sport.date === goal.date;
      });
    }

    if (duplicateIndex >= 0) {
      usedGoalIndexes.add(duplicateIndex);

      const goal = goalMatches[duplicateIndex];

      merged.push({
        ...goal,
        ...sport,

        id: sport.id,
        sportapi_id: sport.sportapi_id,
        goalapi_id: goal.goalapi_id,
        source: "sportapi+goalapi",

        home_team: sport.home_team || goal.home_team,
        away_team: sport.away_team || goal.away_team,
        league: sport.league || goal.league,
        kickoff: sport.kickoff || goal.kickoff,

        status: sport.is_live ? sport.status : goal.status,
        period: goal.period || sport.period,
        minute: sport.minute ?? goal.minute,

        home_score: sport.home_score ?? goal.home_score,
        away_score: sport.away_score ?? goal.away_score,

        is_live: sport.is_live || goal.is_live,
        is_finished: sport.is_finished || goal.is_finished
      });
    } else {
      merged.push(sport);
    }
  }

  goalMatches.forEach((goal, index) => {
    if (!usedGoalIndexes.has(index)) {
      merged.push(goal);
    }
  });

  return merged;
}

function getStatsData(result) {
  const data = result?.data ?? result;

  if (
    data &&
    typeof data === "object" &&
    data.home &&
    data.away
  ) {
    return data;
  }

  return null;
}

function getEventsData(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result?.events)) return result.events;
  if (Array.isArray(result?.data?.events)) return result.data.events;

  return null;
}

function eventType(event) {
  return String(event.event_type || "").toLowerCase();
}

function calculateAnalysis(match, stats, events) {
  if (!stats || !Array.isArray(events)) {
    return {
      available: false,
      message: "Bu mac icin yeterli istatistik verisi yok",
      predictions: []
    };
  }

  const home = stats.home || {};
  const away = stats.away || {};

  const shots =
    Number(home.shots || 0) +
    Number(away.shots || 0);

  const onTarget =
    Number(home.shots_on_target || 0) +
    Number(away.shots_on_target || 0);

  const fouls =
    Number(home.fouls || 0) +
    Number(away.fouls || 0);

  const yellowCards = events.filter(e =>
    eventType(e).includes("yellow_card")
  ).length;

  const redCards = events.filter(e =>
    eventType(e).includes("red_card")
  ).length;

  const goals = events.filter(e =>
    eventType(e) === "goal"
  ).length;

  const minute = Number(match.minute);
  const predictions = [];

  if (Number.isFinite(minute)) {
    const remaining = Math.max(0, 90 - minute);

    if (minute <= 45) {
      const probability = Math.min(
        85,
        Math.max(5, 15 + onTarget * 2.5 + shots * 0.5 - goals * 5)
      );

      predictions.push({
        type: "first_half_goal",
        label: "Ilk yari gol",
        probability: Math.round(probability),
        result: probability >= 50 ? "olur" : "olmaz"
      });
    }

    if (remaining > 0) {
      const probability = Math.min(
        90,
        Math.max(5, (20 + onTarget * 3 + shots * 0.7) * remaining / 90)
      );

      predictions.push({
        type: "remaining_goal",
        label: "Kalan surede gol",
        probability: Math.round(probability),
        result: probability >= 50 ? "olur" : "olmaz"
      });
    }
  }

  return {
    available: true,
    method: "Basit istatistiksel gosterge; kalibre edilmis model degildir",
    data: {
      shots,
      shots_on_target: onTarget,
      goals,
      fouls,
      yellow_cards: yellowCards,
      red_cards: redCards
    },
    predictions
  };
}

async function enrichOneLiveMatch() {
  if (enriching) return;
  if (Date.now() - lastEnrichment < ENRICH_INTERVAL) return;

  const liveMatches = matches.filter(m =>
    m.is_live && m.sportapi_id
  );

  if (liveMatches.length === 0) return;

  enriching = true;
  lastEnrichment = Date.now();

  try {
    const match = liveMatches[enrichmentIndex % liveMatches.length];
    enrichmentIndex++;

    console.log("CANLI MAC ANALIZ BASLIYOR:", match.sportapi_id);

    const results = await Promise.allSettled([
      sportApiGet(`/fixtures/${match.sportapi_id}/stats`),
      sportApiGet(`/fixtures/${match.sportapi_id}/events`)
    ]);

    let stats = null;
    let events = null;

    if (results[0].status === "fulfilled") {
      stats = getStatsData(results[0].value);
    } else {
      console.error("ISTATISTIK HATASI:", results[0].reason.message);
    }

    if (results[1].status === "fulfilled") {
      events = getEventsData(results[1].value);
    } else {
      console.error("OLAY HATASI:", results[1].reason.message);
    }

    match.stats = stats;
    match.events = events;
    match.analysis = calculateAnalysis(match, stats, events);

    console.log("ANALIZ SONUCU:", match.analysis);
  } catch (error) {
    console.error("CANLI ANALIZ HATASI:", error.message);
  } finally {
    enriching = false;
  }
}

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    const date = today();

    const results = await Promise.allSettled([
      sportApiGet(`/fixtures/date/${date}`),
      fetchGoalApiFixtures(date)
    ]);

    let sportMatches = [];
    let goalMatches = [];

    sourceErrors = { sportapi: null, goalapi: null };

    if (results[0].status === "fulfilled") {
      const result = results[0].value;

      if (result.success && Array.isArray(result.data)) {
        sportMatches = result.data.map(normalizeSportMatch);
      } else {
        sourceErrors.sportapi = "SportAPI beklenmeyen veri formati";
      }
    } else {
      sourceErrors.sportapi = results[0].reason.message;
    }

    if (results[1].status === "fulfilled") {
      goalMatches = results[1].value.map(normalizeGoalMatch);
    } else {
      sourceErrors.goalapi = results[1].reason.message;
    }

    if (
      sourceErrors.sportapi &&
      sourceErrors.goalapi
    ) {
      throw new Error(
        "Iki veri kaynagi da basarisiz. SportAPI: " +
        sourceErrors.sportapi +
        " | GOAL API: " +
        sourceErrors.goalapi
      );
    }

    const previous = new Map(
      matches.map(m => [String(m.id), m])
    );

    const combined = mergeMatches(sportMatches, goalMatches);

    matches = combined.map(match => {
      const old = previous.get(String(match.id));

      if (old) {
        match.stats = old.stats;
        match.events = old.events;
        match.analysis = old.analysis;
      }

      return match;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log("GOAL RADAR:", matches.length, "TEKIL MAC");
    console.log(
      "KAYNAK SAYILARI:",
      "SPORTAPI:", sportMatches.length,
      "GOAL API:", goalMatches.length,
      "BIRLESIK:", matches.length
    );

    if (sourceErrors.sportapi) {
      console.error("SPORTAPI KAYNAK HATASI:", sourceErrors.sportapi);
    }

    if (sourceErrors.goalapi) {
      console.error("GOAL API KAYNAK HATASI:", sourceErrors.goalapi);
    }

    await enrichOneLiveMatch();
  } catch (error) {
    lastError = error.message;
    console.error("MAC YENILEME HATASI:", lastError);
  } finally {
    refreshing = false;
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
    success: !lastError,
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
    success: !lastError,
    api_key: Boolean(SPORTAPI_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    last_update: lastUpdate,
    error: lastError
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
  const live = matches.filter(m => m.is_live);

  res.json({
    success: true,
    total: live.length,
    data: live
  });
});

app.get("/api/matches/upcoming", (req, res) => {
  const upcoming = matches.filter(m =>
    !m.is_live &&
    !m.is_finished &&
    !["suspended", "cancelled", "postponed", "abandoned"].includes(m.status)
  );

  res.json({
    success: true,
    total: upcoming.length,
    data: upcoming
  });
});

app.get("/api/analysis", (req, res) => {
  const live = matches.filter(m => m.is_live);

  res.json({
    success: true,
    total: matches.length,
    live: live.length,
    upcoming: matches.filter(m =>
      !m.is_live &&
      !m.is_finished &&
      !["suspended", "cancelled", "postponed", "abandoned"].includes(m.status)
    ).length,
    analyzed: live.filter(m => m.analysis?.available).length,
    matches: live
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const match = matches.find(m =>
    String(m.id) === String(req.params.id) ||
    String(m.sportapi_id) === String(req.params.id) ||
    String(m.goalapi_id) === String(req.params.id)
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: "Mac bulunamadi"
    });
  }

  res.json({ success: true, match });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
    enriching,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    lastUpdate,
    lastError,
    sourceErrors
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "Endpoint bulunamadi"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("GOAL RADAR BACKEND AKTIF:", PORT);
  console.log("SPORTAPI KEY:", Boolean(SPORTAPI_KEY));
  console.log("GOAL API KEY:", Boolean(GOAL_API_KEY));

  refreshMatches();
  setInterval(refreshMatches, REFRESH_INTERVAL);
});
