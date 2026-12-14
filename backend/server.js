const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.SPORTAPI_KEY;

let matches = [];
let lastUpdate = null;
let lastError = null;
let refreshing = false;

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

function normalizeMatch(m) {
  const status = String(
    pick(m, ["status", "durum", "match_status", "state"]) || ""
  ).toLowerCase();

  const minute = pick(m, [
    "minute", "dakika", "elapsed", "match_minute"
  ]);

  const homeScore = pick(m, [
    "home_score", "ev_skoru", "home_goals", "ev_gol"
  ]);

  const awayScore = pick(m, [
    "away_score", "deplasman_skoru", "away_goals", "dep_gol"
  ]);

  const liveWords = [
    "live", "in_play", "in play", "canli", "canlı",
    "1h", "2h", "ht", "halftime", "half time",
    "extra_time", "penalty"
  ];

  const finishedWords = [
    "finished", "ft", "full_time", "full time",
    "completed", "bitmiş", "bitti"
  ];

  const isLive = liveWords.some(word => status.includes(word));
  const isFinished = finishedWords.some(word => status.includes(word));

  return {
    id: pick(m, ["id", "fixture_id", "mac_id"]),
    home_team: pick(m, [
      "home_team", "home_name", "ev_sahibi",
      "ev_takimi", "ev_takım", "home"
    ]),
    away_team: pick(m, [
      "away_team", "away_name", "deplasman",
      "deplasman_takimi", "deplasman_takım", "away"
    ]),
    home_id: pick(m, ["home_id", "ev_id"]),
    away_id: pick(m, ["away_id", "deplasman_id"]),
    league: pick(m, ["league", "league_name", "lig", "turnuva"]),
    date: pick(m, ["date", "tarih", "match_date"]),
    kickoff: pick(m, [
      "starting_at", "start_time", "saat",
      "başlangıç_utc", "baslangic_utc"
    ]),
    status: status,
    minute: minute,
    home_score: homeScore,
    away_score: awayScore,
    is_live: isLive && !isFinished,
    is_finished: isFinished,
    raw: m
  };
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    if (!API_KEY) {
      throw new Error("SPORTAPI_KEY bulunamadi");
    }

    const response = await fetch(
      `https://sportapi.ai/api/fixtures/date/${today()}`,
      {
        headers: {
          "X-Api-Key": API_KEY
        }
      }
    );

    if (!response.ok) {
      throw new Error(`SportAPI HTTP ${response.status}`);
    }

    const result = await response.json();

    if (!result.success || !Array.isArray(result.data)) {
      throw new Error("SportAPI veri formati beklenenden farkli");
    }

    matches = result.data.map(normalizeMatch);
    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(`GOAL RADAR: ${matches.length} MAC YENILENDI`);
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
  const upcoming = matches.filter(
    m => !m.is_live && !m.is_finished
  );

  res.json({
    success: true,
    total: upcoming.length,
    data: upcoming
  });
});

app.get("/api/analysis", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
    upcoming: matches.filter(m => !m.is_live && !m.is_finished).length,
    matches
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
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
  console.log(`GOAL RADAR BACKEND AKTIF: ${PORT}`);
  refreshMatches();
  setInterval(refreshMatches, 120000);
});

