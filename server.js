
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;

// API ANAHTARLARI
const API_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const BASE = "https://sportapi.ai/api";
const GOAL_BASE = "https://api.goal-api.com/v1";

let matches = [];
let lastUpdate = null;
let lastError = null;
let refreshing = false;
let enriching = false;
let lastEnrichment = 0;
let enrichmentIndex = 0;

const ENRICH_INTERVAL = 15 * 60 * 1000;
const REFRESH_INTERVAL = 120 * 1000;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function matchKey(m) {
  const home = normalizeText(m.home_team);
  const away = normalizeText(m.away_team);
  const date = String(
    m.date || m.kickoff || ""
  ).slice(0, 10);

  if (!home || !away || !date) {
    return String(m.source || "unknown") + "_" + String(m.id);
  }

  return `${home}_${away}_${date}`;
}

function normalizeMatch(m) {
  const status = String(m.status || "").toLowerCase();

  const finished = [
    "ft", "finished", "full_time", "aet",
    "pens", "completed", "cancelled", "postponed"
  ].includes(status);

  const live = [
    "live", "in_play", "1h", "2h",
    "ht", "halftime", "extra_time",
    "first_half", "second_half"
  ].includes(status);

  return {
    id: String(m.id),
    sportapi_id: String(m.id),
    goalapi_id: null,
    source: "sportapi",
    sources: ["sportapi"],
    home_team: m.home_team || null,
    away_team: m.away_team || null,
    home_id: m.home_id || null,
    away_id: m.away_id || null,
    league: m.league_name || null,
    date: m.date || null,
    kickoff: m.kickoff_utc || m.datetime || null,
    status,
    minute: m.minute ?? null,
    minute_display: m.minute ?? null,
    home_score: m.home_score ?? null,
    away_score: m.away_score ?? null,
    is_live: live && !finished,
    is_finished: finished,
    stats: null,
    events: null,
    analysis: {
      available: false,
      message: "Canlı analiz verisi bekleniyor",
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

  const rawStatus = String(
    m.matchStatus ||
    m.status ||
    m.matchPeriod ||
    "scheduled"
  );

  const status = rawStatus.toLowerCase();

  const period = String(m.matchPeriod || "").toUpperCase();

  const finished =
    ["FINISHED", "FT", "AET", "PENALTIES"].includes(period) ||
    [
      "finished", "ft", "full_time",
      "completed", "aet", "pens",
      "cancelled", "postponed"
    ].includes(status);

  const live =
    [
      "FIRST_HALF",
      "SECOND_HALF",
      "HALF_TIME",
      "EXTRA_TIME",
      "PENALTIES"
    ].includes(period) ||
    [
      "live", "in_play", "1h", "2h",
      "ht", "halftime", "extra_time"
    ].includes(status);

  const kickoff =
    m.kickoffUtc ||
    m.kickoff_utc ||
    m.datetime ||
    null;

  const date =
    m.matchDate ||
    m.date ||
    (kickoff ? String(kickoff).slice(0, 10) : null);

  const elapsed =
    m.matchElapsed ??
    m.minute ??
    null;

  return {
    id: "goal_" + String(m.id),
    sportapi_id: null,
    goalapi_id: String(m.id),
    source: "goalapi",
    sources: ["goalapi"],
    home_team: homeTeam,
    away_team: awayTeam,
    home_id: m.homeTeam?.id || null,
    away_id: m.awayTeam?.id || null,
    league:
      m.league?.name ||
      m.leagueName ||
      m.league_name ||
      null,
    date,
    kickoff,
    status,
    minute: elapsed,
    minute_display:
      m.matchMinute ??
      m.matchStatus ??
      elapsed,
    home_score:
      m.homeScore ??
      m.homeTeamScore ??
      m.home_score ??
      null,
    away_score:
      m.awayScore ??
      m.awayTeamScore ??
      m.away_score ??
      null,
    is_live: live && !finished,
    is_finished: finished,
    stats: null,
    events: null,
    analysis: {
      available: false,
      message: "Canlı analiz verisi bekleniyor",
      predictions: []
    }
  };
}

async function apiGet(path) {
  if (!API_KEY) {
    throw new Error("SPORTAPI_KEY bulunamadi");
  }

  console.log("SPORTAPI ISTEK:", path);

  const response = await fetch(BASE + path, {
    headers: {
      "X-Api-Key": API_KEY
    }
  });

  console.log("SPORTAPI HTTP:", response.status, path);

  const rawText = await response.text();

  if (response.status === 429) {
    throw new Error("SportAPI kota siniri (429)");
  }

  if (!response.ok) {
    throw new Error("SportAPI HTTP " + response.status);
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error("SportAPI JSON yaniti okunamadi");
  }
}

async function goalApiGet(path) {
  if (!GOAL_API_KEY) {
    throw new Error("GOAL_API_KEY bulunamadi");
  }

  console.log("GOAL API ISTEK:", path);

  const response = await fetch(GOAL_BASE + path, {
    headers: {
      "Authorization": `Bearer ${GOAL_API_KEY}`
    }
  });

  console.log("GOAL API HTTP:", response.status, path);

  const rawText = await response.text();

  if (response.status === 429) {
    throw new Error("GOAL API kota veya hiz siniri (429)");
  }

  if (!response.ok) {
    throw new Error("GOAL API HTTP " + response.status);
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error("GOAL API JSON yaniti okunamadi");
  }
}

function getStatsData(result) {
  if (!result || result.available === false) {
    return null;
  }

  const data = result.data ?? result;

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
  if (!result) return null;

  if (Array.isArray(result)) return result;
  if (Array.isArray(result.data)) return result.data;
  if (Array.isArray(result.events)) return result.events;

  if (result.data && Array.isArray(result.data.events)) {
    return result.data.events;
  }

  return null;
}

function eventType(event) {
  return String(
    event.event_type ||
    event.type ||
    event.event ||
    ""
  ).toLowerCase();
}

function calculateAnalysis(match, stats, events) {
  if (!stats || !Array.isArray(events)) {
    return {
      available: false,
      message: "Bu maç için yeterli istatistik verisi yok",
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
      const firstHalfRemaining = Math.max(0, 45 - minute);

      const firstHalfProbability = Math.min(
        85,
        Math.max(
          5,
          15 + onTarget * 2.5 + shots * 0.5 -
          goals * 5 -
          (firstHalfRemaining < 5 ? 10 : 0)
        )
      );

      predictions.push({
        type: "first_half_goal",
        label: "İlk yarıda gol",
        probability: Math.round(firstHalfProbability),
        result: firstHalfProbability >= 50 ? "olur" : "olmaz"
      });
    }

    if (remaining > 0) {
      const goalScore = Math.min(
        85,
        Math.max(5, 20 + onTarget * 3 + shots * 0.7)
      );

      const remainingProbability = Math.min(
        90,
        Math.max(
          5,
          goalScore * (remaining / 90) +
          (onTarget > 0 ? 8 : 0)
        )
      );

      predictions.push({
        type: "remaining_goal",
        label: "Kalan sürede gol",
        probability: Math.round(remainingProbability),
        result: remainingProbability >= 50 ? "olur" : "olmaz"
      });
    }
  }

  const cardSignal = Math.min(
    85,
    Math.max(5, 15 + yellowCards * 10 + fouls * 0.8)
  );

  predictions.push({
    type: "yellow_card",
    label: "Yeni sarı kart",
    probability: Math.round(cardSignal),
    result: cardSignal >= 50 ? "olur" : "olmaz"
  });

  return {
    available: true,
    method: "Basit istatistiksel gösterge; kalibre edilmiş model değildir",
    data: {
      shots,
      shots_on_target: onTarget,
      goals,
      fouls,
      yellow_cards: yellowCards,
      red_cards: redCards
    },
    red_card_events: redCards,
    corners_available: false,
    predictions
  };
}

function mergeTwoMatches(first, second) {
  const sport = first.sportapi_id ? first : second;
  const goal = first.goalapi_id ? first : second;

  const merged = {
    ...first,
    ...second,

    id: sport.sportapi_id || goal.id,
    sportapi_id: sport.sportapi_id || null,
    goalapi_id: goal.goalapi_id || null,

    source: "sportapi+goalapi",
    sources: ["sportapi", "goalapi"],

    home_team: second.home_team || first.home_team,
    away_team: second.away_team || first.away_team,
    league: second.league || first.league,
    date: second.date || first.date,
    kickoff: second.kickoff || first.kickoff,

    home_score:
      second.home_score ?? first.home_score,
    away_score:
      second.away_score ?? first.away_score,

    minute:
      second.minute ?? first.minute,
    minute_display:
      second.minute_display ?? first.minute_display,

    status:
      second.status || first.status,

    is_live:
      second.is_live || first.is_live,

    is_finished:
      second.is_finished || first.is_finished,

    stats: first.stats || second.stats || null,
    events: first.events || second.events || null,

    analysis:
      first.analysis?.available
        ? first.analysis
        : second.analysis
  };

  return merged;
}

function mergeMatches(sportMatches, goalMatches) {
  const combined = new Map();

  for (const match of sportMatches) {
    combined.set(matchKey(match), match);
  }

  for (const match of goalMatches) {
    const key = matchKey(match);
    const existing = combined.get(key);

    if (existing) {
      combined.set(
        key,
        mergeTwoMatches(existing, match)
      );
    } else {
      combined.set(key, match);
    }
  }

  return Array.from(combined.values());
}

async function enrichOneLiveMatch() {
  if (enriching) return;

  if (Date.now() - lastEnrichment < ENRICH_INTERVAL) {
    return;
  }

  const liveMatches = matches.filter(
    m => m.is_live && m.sportapi_id
  );

  if (liveMatches.length === 0) {
    console.log("SPORTAPI CANLI MAC YOK: Analiz bekleniyor");
    return;
  }

  enriching = true;
  lastEnrichment = Date.now();

  try {
    const match = liveMatches[
      enrichmentIndex % liveMatches.length
    ];

    enrichmentIndex++;

    console.log("CANLI MAC ANALIZ BASLIYOR:", match.id);

    const results = await Promise.allSettled([
      apiGet(`/fixtures/${match.sportapi_id}/stats`),
      apiGet(`/fixtures/${match.sportapi_id}/events`)
    ]);

    let stats = null;
    let events = null;

    if (results[0].status === "fulfilled") {
      stats = getStatsData(results[0].value);
    } else {
      console.error(
        "ISTATISTIK HATASI:",
        results[0].reason.message
      );
    }

    if (results[1].status === "fulfilled") {
      events = getEventsData(results[1].value);
    } else {
      console.error(
        "OLAY HATASI:",
        results[1].reason.message
      );
    }

    match.stats = stats;
    match.events = events;

    match.analysis = calculateAnalysis(
      match,
      stats,
      events
    );

    console.log(
      "ANALIZ SONUCU:",
      match.id,
      JSON.stringify(match.analysis)
    );
  } catch (error) {
    lastError = error.message;
    console.error("ANALIZ HATASI:", lastError);
  } finally {
    enriching = false;
  }
}

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    const results = await Promise.allSettled([
      apiGet(`/fixtures/date/${today()}`),
      goalApiGet(`/fixtures/date/${today()}?limit=100&offset=0`)
    ]);

    let sportMatches = [];
    let goalMatches = [];

    let sportOK = false;
    let goalOK = false;

    if (results[0].status === "fulfilled") {
      const result = results[0].value;

      if (result.success && Array.isArray(result.data)) {
        sportMatches = result.data.map(normalizeMatch);
        sportOK = true;
      } else {
        console.error("SPORTAPI VERI FORMATI GECERSIZ");
      }
    } else {
      console.error(
        "SPORTAPI HATASI:",
        results[0].reason.message
      );
    }

    if (results[1].status === "fulfilled") {
      const result = results[1].value;

      if (result.success && Array.isArray(result.data)) {
        goalMatches = result.data.map(normalizeGoalMatch);
        goalOK = true;

        console.log(
          "GOAL API SAYFALAMA:",
          JSON.stringify(result.pagination || {})
        );
      } else {
        console.error("GOAL API VERI FORMATI GECERSIZ");
      }
    } else {
      console.error(
        "GOAL API HATASI:",
        results[1].reason.message
      );
    }

    if (!sportOK && !goalOK) {
      throw new Error("Iki veri kaynagi da veri getiremedi");
    }

    const oldMatches = matches;
    const merged = mergeMatches(sportMatches, goalMatches);

    // Bir kaynak geçici olarak hata verirse,
    // o kaynağın eski maçlarını koru.
    if (!sportOK || !goalOK) {
      for (const old of oldMatches) {
        const sourceFailed =
          (!sportOK && old.sources?.includes("sportapi")) ||
          (!goalOK && old.sources?.includes("goalapi"));

        if (sourceFailed) {
          const key = matchKey(old);
          const exists = merged.some(
            m => matchKey(m) === key
          );

          if (!exists) merged.push(old);
        }
      }
    }

    const previousById = new Map(
      oldMatches.map(m => [String(m.id), m])
    );

    const previousByKey = new Map(
      oldMatches.map(m => [matchKey(m), m])
    );

    matches = merged.map(match => {
      const old =
        previousById.get(String(match.id)) ||
        previousByKey.get(matchKey(match));

      if (old) {
        match.stats = old.stats || match.stats;
        match.events = old.events || match.events;

        if (old.analysis?.available) {
          match.analysis = old.analysis;
        }
      }

      return match;
    });

    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(
      "GOAL RADAR:",
      matches.length,
      "TEKIL MAC"
    );

    console.log(
      "KAYNAK SAYILARI:",
      "SPORTAPI:", sportMatches.length,
      "GOAL API:", goalMatches.length
    );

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
    message: "Goal Radar aktif"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    sportapi_key: Boolean(API_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    last_update: lastUpdate,
    error: lastError
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    api_key: Boolean(API_KEY),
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
    !["suspended", "cancelled", "postponed"].includes(m.status)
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
      !["suspended", "cancelled", "postponed"].includes(m.status)
    ).length,
    analyzed: live.filter(m => m.analysis.available).length,
    matches: live
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const match = matches.find(
    m => String(m.id) === String(req.params.id)
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: "Mac bulunamadi"
    });
  }

  res.json({
    success: true,
    match
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
    enriching,
    total: matches.length,
    lastUpdate,
    lastError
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
  refreshMatches();
  setInterval(refreshMatches, REFRESH_INTERVAL);
});
