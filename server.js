
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.SPORTAPI_KEY;
const BASE = "https://sportapi.ai/api";
const REFRESH_INTERVAL = 120000;
const ENRICH_INTERVAL = 15 * 60 * 1000;

let matches = [];
let sourceMatches = [];
let lastUpdate = null;
let lastError = null;
let refreshing = false;
let enriching = false;
let lastEnrichment = 0;
let enrichmentIndex = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function pick(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return null;
}

function cleanStatus(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function isLiveStatus(status) {
  return [
    "live",
    "in_play",
    "inplay",
    "1h",
    "2h",
    "ht",
    "halftime",
    "half_time",
    "extra_time",
    "extra_time_1",
    "extra_time_2",
    "penalties"
  ].includes(status);
}

function isFinishedStatus(status) {
  return [
    "ft",
    "finished",
    "full_time",
    "aet",
    "pens",
    "completed",
    "cancelled",
    "canceled",
    "postponed",
    "abandoned"
  ].includes(status);
}

function normalizeMatch(m) {
  const rawStatus = pick(m, [
    "status",
    "fixture_status",
    "match_status",
    "state"
  ]);

  const status = cleanStatus(rawStatus);
  const finished = isFinishedStatus(status);
  const live = isLiveStatus(status) && !finished;

  return {
    id: pick(m, ["id", "fixture_id"]),
    home_team: pick(m, ["home_team", "home_name"]),
    away_team: pick(m, ["away_team", "away_name"]),
    home_id: pick(m, ["home_id", "home_team_id"]),
    away_id: pick(m, ["away_id", "away_team_id"]),
    league: pick(m, ["league_name", "league"]),
    date: m.date || null,
    kickoff: m.kickoff_utc || m.datetime || null,
    status,
    source_status: rawStatus,
    minute: m.minute ?? null,
    home_score: m.home_score ?? null,
    away_score: m.away_score ?? null,
    is_live: live,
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

  const response = await fetch(BASE + path, {
    headers: {
      "X-Api-Key": API_KEY,
      "Accept": "application/json"
    }
  });

  if (!response.ok) {
    throw new Error("SportAPI HTTP " + response.status);
  }

  return response.json();
}

function calculateAnalysis(match, stats, events) {
  if (!stats || !Array.isArray(events)) {
    return {
      available: false,
      message: "Yeterli istatistik verisi yok",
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
    String(e.event_type || "").includes("yellow_card")
  ).length;

  const redCards = events.filter(e =>
    String(e.event_type || "").includes("red_card")
  ).length;

  const goals = events.filter(e =>
    String(e.event_type || "") === "goal"
  ).length;

  const minute = Number(match.minute);
  const predictions = [];

  if (Number.isFinite(minute)) {
    const remaining = Math.max(0, 90 - minute);

    if (minute <= 45) {
      const firstHalfRemaining = Math.max(0, 45 - minute);

      const probability = Math.min(85, Math.max(
        5,
        15 + onTarget * 2.5 + shots * 0.5 -
        goals * 5 -
        (firstHalfRemaining < 5 ? 10 : 0)
      ));

      predictions.push({
        type: "first_half_goal",
        label: "İlk yarıda gol",
        probability: Math.round(probability),
        result: probability >= 50 ? "olur" : "olmaz"
      });
    }

    if (remaining > 0) {
      const probability = Math.min(90, Math.max(
        5,
        (20 + onTarget * 3 + shots * 0.7) *
        (remaining / 90) +
        (onTarget > 0 ? 8 : 0)
      ));

      predictions.push({
        type: "remaining_goal",
        label: "Kalan sürede gol",
        probability: Math.round(probability),
        result: probability >= 50 ? "olur" : "olmaz"
      });
    }
  }

  const cardProbability = Math.min(
    85,
    Math.max(5, 15 + yellowCards * 10 + fouls * 0.8)
  );

  predictions.push({
    type: "yellow_card",
    label: "Yeni sarı kart",
    probability: Math.round(cardProbability),
    result: cardProbability >= 50 ? "olur" : "olmaz"
  });

  return {
    available: true,
    method: "Basit istatistiksel gösterge; kalibre edilmiş tahmin değildir",
    data: {
      shots,
      shots_on_target: onTarget,
      goals,
      fouls,
      yellow_cards: yellowCards,
      red_cards: redCards
    },
    corners_available: false,
    predictions
  };
}

async function enrichOneLiveMatch() {
  if (enriching) return;
  if (Date.now() - lastEnrichment < ENRICH_INTERVAL) return;

  const live = matches.filter(m => m.is_live && m.id);
  if (!live.length) return;

  enriching = true;
  lastEnrichment = Date.now();

  try {
    const match = live[enrichmentIndex % live.length];
    enrichmentIndex++;

    const [statsResult, eventsResult] = await Promise.all([
      apiGet(`/fixtures/${match.id}/stats`),
      apiGet(`/fixtures/${match.id}/events`)
    ]);

    match.stats = statsResult.available === false
      ? null
      : statsResult.data || null;

    match.events = Array.isArray(eventsResult.data)
      ? eventsResult.data
      : null;

    match.analysis = calculateAnalysis(
      match,
      match.stats,
      match.events
    );

    console.log("CANLI ANALIZ:", match.id);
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
    const result = await apiGet(`/fixtures/date/${today()}`);

    if (!result.success || !Array.isArray(result.data)) {
      throw new Error("SportAPI mac verisi beklenen formatta degil");
    }

    sourceMatches = result.data;

    const previous = new Map(
      matches.map(m => [String(m.id), m])
    );

    matches = sourceMatches.map(raw => {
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
    lastError = null;

    console.log(
      "CANLI RADAR:",
      matches.length,
      "MAC;",
      matches.filter(m => m.is_live).length,
      "CANLI"
    );

    await enrichOneLiveMatch();
  } catch (error) {
    lastError = error.message;
    console.error("YENILEME HATASI:", lastError);
  } finally {
    refreshing = false;
  }
}

app.get("/", (req, res) => {
  res.json({ success: true, message: "CANLI RADAR aktif" });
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

  res.json({ success: true, match });
});

app.get("/api/debug/source", (req, res) => {
  const statuses = {};

  for (const item of sourceMatches) {
    const status = cleanStatus(item.status) || "(bos)";
    statuses[status] = (statuses[status] || 0) + 1;
  }

  res.json({
    success: true,
    total: sourceMatches.length,
    statuses,
    sample: sourceMatches.slice(0, 5)
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
    enriching,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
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
  console.log("CANLI RADAR BACKEND AKTIF:", PORT);
  refreshMatches();
  setInterval(refreshMatches, REFRESH_INTERVAL);
});
          
