import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

dotenv.config();

const { Pool } = pg;

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 10000;
const PITCH_KEY = process.env.PITCHAPI_API_KEY;
const GOAL_KEY = process.env.GOAL_API_KEY;
const PITCH_BASE = "https://api.pitchapi.dev/v1";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "goal-radar-store.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("render.com")
        ? { rejectUnauthorized: false }
        : undefined
    })
  : null;

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
  } catch {
    return {
      predictions: {},
      history: [],
      updatedAt: null
    };
  }
}

const store = loadStore();

function saveStore() {
  fs.writeFileSync(
    STORE_FILE,
    JSON.stringify(store, null, 2)
  );
}

let matches = [];
let lastUpdate = null;

let sourceStatus = {
  primary: "not_checked",
  fallback: "not_checked",
  database: pool ? "configured" : "not_configured"
};

const liveCache = new Map();

const POLL_INTERVAL = 15000;
const MAX_LIVE_PER_CYCLE = 10;

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function utcDate() {
  return new Date().toISOString().slice(0, 10);
}

async function pitchRequest(endpoint) {
  if (!PITCH_KEY) {
    throw new Error("PITCHAPI_API_KEY eksik");
  }

  const response = await fetch(
    `${PITCH_BASE}${endpoint}`,
    {
      headers: {
        "X-API-KEY": PITCH_KEY
      },
      signal: AbortSignal.timeout(18000)
    }
  );

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      body?.error?.message ||
      `PitchAPI HTTP ${response.status}`
    );
  }

  if (body.error) {
    throw new Error(body.error.message || "PitchAPI hatası");
  }

  return body.data ?? body;
}

function normalizePitch(match) {
  return {
    id: String(match.id),
    source: "pitchapi",
    league:
      match.league?.name ||
      match.competition?.name ||
      "Bilinmeyen lig",
    country:
      match.league?.country ||
      match.competition?.country ||
      "",
    home:
      match.home_team?.name ||
      match.homeTeam?.name ||
      match.home?.name ||
      "Ev sahibi",
    away:
      match.away_team?.name ||
      match.awayTeam?.name ||
      match.away?.name ||
      "Deplasman",
    homeScore: Number(
      match.score_home ??
      match.home_score ??
      match.homeScore ??
      0
    ),
    awayScore: Number(
      match.score_away ??
      match.away_score ??
      match.awayScore ??
      0
    ),
    minute: Number(
      match.minute ??
      match.clock?.minute ??
      0
    ),
    status: String(match.status || "unknown").toLowerCase(),
    kickoff: match.time_utc || match.kickoff || null,
    raw: match
  };
}
function normalizeGoal(match) {
  return {
    id: String(match.id ?? match.fixture?.id),
    source: "goalapi",
    league: match.league?.name || "Bilinmeyen lig",
    country: match.league?.country || "",
    home: match.homeTeam?.name || match.home?.name || "Ev sahibi",
    away: match.awayTeam?.name || match.away?.name || "Deplasman",
    homeScore: Number(match.homeScore ?? match.goals?.home ?? 0),
    awayScore: Number(match.awayScore ?? match.goals?.away ?? 0),
    minute: Number(match.minute ?? match.elapsed ?? 0),
    status: String(match.status || "unknown").toLowerCase(),
    kickoff: match.date || null,
    raw: match
  };
}

function isLive(match) {
  return [
    "started", "live", "in_play", "1h", "2h", "ht",
    "first_half", "second_half", "extra_time", "penalty"
  ].some(status => match.status.includes(status));
}

function isFinished(match) {
  return [
    "finished", "ft", "full_time", "ended",
    "after_extra_time"
  ].some(status => match.status.includes(status));
}

function numberFrom(value) {
  if (typeof value === "number") return value;

  if (typeof value === "string") {
    const number = Number.parseFloat(value.replace("%", ""));
    return Number.isFinite(number) ? number : 0;
  }

  if (value && typeof value === "object") {
    return numberFrom(value.value ?? value.total ?? value.home);
  }

  return 0;
}

function collectStats(obj, output = {}) {
  if (!obj || typeof obj !== "object") return output;

  if (Array.isArray(obj)) {
    for (const item of obj) collectStats(item, output);
    return output;
  }

  for (const [key, value] of Object.entries(obj)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");

    if (typeof value === "object" && value !== null) {
      collectStats(value, output);
    } else {
      output[normalizedKey] = numberFrom(value);
    }
  }

  return output;
}

function findStat(stats, names) {
  for (const name of names) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");

    if (Number.isFinite(stats[key])) {
      return stats[key];
    }
  }

  return null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function calibrationFactor() {
  const completed = store.history.slice(-300);

  if (completed.length < 30) return 1;

  let predicted = 0;
  let actual = 0;

  for (const item of completed) {
    predicted += item.probability / 100;
    actual += item.outcome;
  }

  const meanPredicted = predicted / completed.length;
  const meanActual = actual / completed.length;

  if (meanPredicted <= 0 || meanActual <= 0) return 1;

  return clamp(meanActual / meanPredicted, 0.75, 1.25);
}

function calculateProbability(match, liveData, target) {
  const stats = collectStats(liveData || match.raw || {});
  const minute = clamp(match.minute || 0, 0, 130);
  const score = match.homeScore + match.awayScore;

  const shots = findStat(stats, [
    "totalshots", "shots", "attempts"
  ]);

  const shotsOnTarget = findStat(stats, [
    "shotsontarget", "ontarget", "shotsongoal"
  ]);

  const corners = findStat(stats, [
    "corners", "cornerkicks"
  ]);

  const xg = findStat(stats, [
    "xg", "expectedgoals", "totalxg"
  ]);

  const dangerous = findStat(stats, [
    "dangerousattacks"
  ]);

  const redCards = findStat(stats, [
    "redcards", "redcard"
  ]);

  const availableStats = [
    shots,
    shotsOnTarget,
    corners,
    xg,
    dangerous
  ].filter(value => value !== null).length;

  const remaining = target === "first_half"
    ? Math.max(0, 45 - minute)
    : Math.max(0, 95 - minute);

  if (target === "first_half" && minute >= 45) {
    return {
      yes: 0,
      no: 100,
      confidence: "settled"
    };
  }

  if (
    target === "remaining" &&
    (minute >= 95 || isFinished(match))
  ) {
    return {
      yes: 0,
      no: 100,
      confidence: "settled"
    };
  }

  const timeFactor = remaining / 90;

  let intensity = 0.95;

  if (shots !== null) {
    intensity += Math.min(shots, 30) * 0.035;
  }

  if (shotsOnTarget !== null) {
    intensity += Math.min(shotsOnTarget, 15) * 0.09;
  }

  if (corners !== null) {
    intensity += Math.min(corners, 20) * 0.018;
  }

  if (xg !== null) {
    intensity += Math.min(xg, 5) * 0.42;
  }

  if (dangerous !== null) {
    intensity += Math.min(dangerous, 100) * 0.004;
  }

  if (redCards !== null) {
    intensity += Math.min(redCards, 3) * 0.13;
  }

  if (score > 0) {
    intensity *= 0.96;
  }

  const lambda = Math.max(0.01, intensity * timeFactor);

  let probability = 100 * (1 - Math.exp(-lambda));

  probability *= calibrationFactor();
  probability = clamp(probability, 1, 99);

  const yes = Math.round(probability);

  return {
    yes,
    no: 100 - yes,
    confidence:
      availableStats >= 4 ? "high" :
      availableStats >= 2 ? "medium" : "low",
    dataFields: availableStats,
    calculatedAt: new Date().toISOString()
  };
}

function makePrediction(match, liveData) {
  return {
    firstHalfGoal: calculateProbability(
      match,
      liveData,
      "first_half"
    ),
    remainingGoal: calculateProbability(
      match,
      liveData,
      "remaining"
    )
  };
}

async function fetchPitchFixtures() {
  const data = await pitchRequest(`/date/${utcDate()}?status=all`);

  const list = Array.isArray(data)
    ? data
    : data.matches || [];

  return list.map(normalizePitch);
}

async function fetchGoalFixtures() {
  if (!GOAL_KEY) {
    throw new Error("GOAL_API_KEY tanımlı değil");
  }

  const response = await fetch(
    `https://api.goalapi.com/fixtures?date=${utcDate()}`,
    {
      headers: {
        "x-api-key": GOAL_KEY
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw new Error(`Goal API HTTP ${response.status}`);
  }

  const result = await response.json();
  const list = result.data || result.response || [];

  return list.map(normalizeGoal);
}

function mergeMatches(primary, fallback) {
  const map = new Map();

  for (const match of primary) {
    map.set(match.id, match);
  }

  for (const match of fallback) {
    if (!map.has(match.id)) {
      map.set(match.id, match);
    }
  }

  return [...map.values()];
}

async function refreshFixtures() {
  let primary = [];
  let fallback = [];

  try {
    primary = await fetchPitchFixtures();
    sourceStatus.primary = "ok";
  } catch (error) {
    sourceStatus.primary = error.message;
  }

  if (primary.length === 0) {
    try {
      fallback = await fetchGoalFixtures();
      sourceStatus.fallback = "ok";
    } catch (error) {
      sourceStatus.fallback = error.message;
    }
  }

  if (primary.length || fallback.length) {
    matches = mergeMatches(primary, fallback);
  }

  lastUpdate = new Date().toISOString();

  return matches;
}

async function fetchLiveSnapshot(match) {
  if (match.source !== "pitchapi") {
    return match.raw;
  }

  return pitchRequest(
    `/matches/${encodeURIComponent(match.id)}/live`
  );
}

async function updateLiveMatches() {
  const live = matches.filter(isLive);

  if (!live.length) return;

  const batchSize = Math.min(10, live.length);

  for (let i = 0; i < batchSize; i++) {
    const match = live[i];

    try {
      const snapshot = await fetchLiveSnapshot(match);

      liveCache.set(match.id, snapshot);

      const prediction = makePrediction(match, snapshot);

      store.predictions[match.id] = {
        matchId: match.id,
        home: match.home,
        away: match.away,
        score: `${match.homeScore}-${match.awayScore}`,
        minute: match.minute,
        ...prediction,
        updatedAt: new Date().toISOString()
      };
    } catch (error) {
      console.error(
        "Canlı maç güncelleme hatası:",
        match.id,
        error.message
      );
    }

    await sleep(150);
  }

  saveStore();
    }
function settleFinishedMatches() {
  for (const match of matches.filter(isFinished)) {
    const saved = store.predictions[match.id];

    if (!saved || saved.settled) continue;

    const oldScore = saved.score.split("-").map(Number);
    const newScore = [
      match.homeScore,
      match.awayScore
    ];

    const goalHappened =
      newScore[0] + newScore[1] >
      oldScore[0] + oldScore[1];

    for (const key of ["firstHalfGoal", "remainingGoal"]) {
      const prediction = saved[key];

      if (!prediction || prediction.confidence === "settled") {
        continue;
      }

      store.history.push({
        matchId: match.id,
        type: key,
        probability: prediction.yes,
        outcome: goalHappened ? 1 : 0,
        settledAt: new Date().toISOString()
      });
    }

    saved.settled = true;
  }

  saveStore();
}

app.get("/", (req, res) => {
  res.json({
    name: "Goal Radar",
    status: "active",
    lastUpdate,
    matches: matches.length,
    live: matches.filter(isLive).length
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    pitchapi: sourceStatus.primary,
    goalapi: sourceStatus.fallback,
    database: sourceStatus.database,
    lastUpdate
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    status: "ok",
    provider: "PitchAPI primary / Goal API fallback"
  });
});

app.get("/api/matches", (req, res) => {
  const includeFinished = req.query.finished === "true";

  const result = includeFinished
    ? matches
    : matches.filter(match => !isFinished(match));

  res.json({
    success: true,
    total: result.length,
    total_live: result.filter(isLive).length,
    updatedAt: lastUpdate,
    matches: result.map(({ raw, ...match }) => match)
  });
});

app.get("/api/matches/today", (req, res) => {
  const result = matches.filter(match => !isFinished(match));

  res.json({
    success: true,
    total: result.length,
    matches: result.map(({ raw, ...match }) => match)
  });
});

app.get("/api/analysis", (req, res) => {
  const data = matches
    .filter(isLive)
    .map(match => {
      const saved = store.predictions[match.id];

      return {
        id: match.id,
        home: match.home,
        away: match.away,
        minute: match.minute,
        score: `${match.homeScore}-${match.awayScore}`,
        prediction:
          saved ||
          makePrediction(match, liveCache.get(match.id))
      };
    });

  res.json({
    success: true,
    total: data.length,
    calibrationSamples: store.history.length,
    matches: data
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const prediction = store.predictions[req.params.id];

  if (!prediction) {
    return res.status(404).json({
      success: false,
      error: "Bu maç için henüz tahmin yok"
    });
  }

  res.json({
    success: true,
    prediction
  });
});

app.get("/api/calibration", (req, res) => {
  const history = store.history;
  const count = history.length;

  const brier = count
    ? history.reduce((sum, item) => {
        const error =
          item.probability / 100 - item.outcome;

        return sum + error * error;
      }, 0) / count
    : null;

  const accuracy = count
    ? history.filter(item =>
        (item.probability >= 50) ===
        (item.outcome === 1)
      ).length / count * 100
    : null;

  res.json({
    success: true,
    samples: count,
    accuracy:
      accuracy === null
        ? null
        : Number(accuracy.toFixed(2)),
    brierScore:
      brier === null
        ? null
        : Number(brier.toFixed(4)),
    calibrationReady: count >= 30
  });
});

async function scheduler() {
  try {
    await refreshFixtures();
    await updateLiveMatches();
    settleFinishedMatches();
  } catch (error) {
    console.error(
      "Zamanlayıcı hatası:",
      error.message
    );
  }

  setTimeout(scheduler, POLL_INTERVAL);
}

app.listen(PORT, () => {
  console.log(
    `Goal Radar ${PORT} portunda çalışıyor.`
  );

  scheduler();
});
