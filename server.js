
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;
const BASE = "https://sportapi.ai/api";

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

function normalizeMatch(m) {
  const status = String(m.status || "").toLowerCase();

  const finished = [
    "ft", "finished", "full_time", "aet",
    "pens", "completed", "cancelled", "postponed"
  ].includes(status);

  const live = [
    "live", "in_play", "1h", "2h",
    "ht", "halftime", "extra_time"
  ].includes(status);

  return {
    id: m.id,
    home_team: m.home_team || null,
    away_team: m.away_team || null,
    home_id: m.home_id || null,
    away_id: m.away_id || null,
    league: m.league_name || null,
    date: m.date || null,
    kickoff: m.kickoff_utc || m.datetime || null,
    status,
    minute: m.minute ?? null,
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

  console.log(
    "SPORTAPI YANIT:",
    path,
    rawText.slice(0, 10000)
  );

  if (response.status === 429) {
    throw new Error("SportAPI kota siniri (429)");
  }

  if (!response.ok) {
    throw new Error("SportAPI HTTP " + response.status);
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error("SportAPI JSON yaniti okunamadi: " + path);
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

async function enrichOneLiveMatch() {
  if (enriching) return;

  if (Date.now() - lastEnrichment < ENRICH_INTERVAL) {
    return;
  }

  const liveMatches = matches.filter(m => m.is_live && m.id);

  if (liveMatches.length === 0) {
    console.log("CANLI MAC YOK: Analiz bekleniyor");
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
      apiGet(`/fixtures/${match.id}/stats`),
      apiGet(`/fixtures/${match.id}/events`)
    ]);

    let stats = null;
    let events = null;

    if (results[0].status === "fulfilled") {
      console.log(
        "HAM ISTATISTIK SONUCU:",
        JSON.stringify(results[0].value).slice(0, 10000)
      );

      stats = getStatsData(results[0].value);
    } else {
      console.error(
        "ISTATISTIK ISTEGI HATASI:",
        results[0].reason.message
      );
    }

    if (results[1].status === "fulfilled") {
      console.log(
        "HAM OLAY SONUCU:",
        JSON.stringify(results[1].value).slice(0, 10000)
      );

      events = getEventsData(results[1].value);
    } else {
      console.error(
        "OLAY ISTEGI HATASI:",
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
    const result = await apiGet(
      `/fixtures/date/${today()}`
    );

    if (!result.success || !Array.isArray(result.data)) {
      throw new Error(
        "SportAPI mac verisi beklenen formatta degil"
      );
    }

    const previous = new Map(
      matches.map(m => [String(m.id), m])
    );

    matches = result.data.map(raw => {
      const match = normalizeMatch(raw);
      const old = previous.get(String(match.id));

      if (old) {
        match.stats = old.stats;
        match.events = old.events;
        match.analysis = old.analysis;
      }

      return match;
    });

    lastUpdate = new Date().toISOString();

    console.log(
      "GOAL RADAR:",
      matches.length,
      "MAC YENILENDI"
    );

    await enrichOneLiveMatch();

    lastError = null;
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
    api_key: Boolean(API_KEY),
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
    
