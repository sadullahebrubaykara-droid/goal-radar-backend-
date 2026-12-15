
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config();

const { Pool } = pg;
const app = express();

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 10000);
const PITCH_KEY = process.env.PITCHAPI_API_KEY || "";
const GOAL_KEY = process.env.GOAL_API_KEY || "";
const PITCH_BASE = "https://api.pitchapi.dev/v1";

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

const state = {
  matches: new Map(),
  liveSnapshots: new Map(),
  source: {
    pitchapi: "not_checked",
    goalapi: GOAL_KEY ? "configured_unverified" : "missing"
  },
  lastFixtureUpdate: null,
  lastLiveUpdate: null,
  lastError: null,
  quotaWaitUntil: 0,
  liveQueue: [],
  liveBusy: false,
  liveCalls: [],
  calibration: {
    firstHalf: [],
    remaining: []
  }
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function unwrap(payload) {
  if (payload && payload.data !== undefined) return payload.data;
  return payload;
}

async function requestJson(url, headers = {}, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal
    });

    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after") || 30);
      state.quotaWaitUntil = Date.now() + Math.max(10, retry) * 1000;
      throw new Error(`RATE_LIMITED:${retry}`);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`HTTP_${response.status}:${body.slice(0, 300)}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function pitchGet(path) {
  if (!PITCH_KEY) throw new Error("PITCHAPI_API_KEY eksik");

  const url = `${PITCH_BASE}${path}`;
  return unwrap(await requestJson(url, {
    "X-API-KEY": PITCH_KEY,
    "Accept": "application/json"
  }));
}

function firstNumber(object, aliases) {
  if (!object || typeof object !== "object") return null;

  const wanted = new Set(aliases.map(x =>
    x.toLowerCase().replace(/[^a-z0-9]/g, "")
  ));

  const stack = [object];
  let visited = 0;

  while (stack.length && visited < 5000) {
    const item = stack.pop();
    visited++;

    if (!item || typeof item !== "object") continue;

    for (const [key, value] of Object.entries(item)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");

      if (wanted.has(normalized)) {
        const number = Number(value);
        if (Number.isFinite(number)) return number;
      }

      if (value && typeof value === "object") stack.push(value);
    }
  }

  return null;
}

function normalizeMatch(raw) {
  const home = raw.home_team || raw.homeTeam || raw.home || {};
  const away = raw.away_team || raw.awayTeam || raw.away || {};

  const status = String(raw.status || raw.state || "unknown").toLowerCase();
  const minute = Number(
    raw.minute ?? raw.clock?.minute ?? raw.elapsed ?? 0
  );

  const homeScore = Number(
    raw.score_home ?? raw.home_score ?? raw.score?.home ?? 0
  );

  const awayScore = Number(
    raw.score_away ?? raw.away_score ?? raw.score?.away ?? 0
  );

  return {
    id: String(raw.id || raw.match_id || ""),
    source: "pitchapi",
    home: home.name || raw.home_name || "Ev sahibi",
    away: away.name || raw.away_name || "Deplasman",
    league: raw.league?.name || raw.competition?.name || raw.league_name || "",
    status,
    minute: Number.isFinite(minute) ? minute : 0,
    homeScore: Number.isFinite(homeScore) ? homeScore : 0,
    awayScore: Number.isFinite(awayScore) ? awayScore : 0,
    kickoff: raw.time_utc || raw.kickoff || raw.date || null,
    raw
  };
}

function isFinished(match) {
  return [
    "finished", "ft", "full_time", "ended", "completed",
    "after_extra_time", "after_penalties"
  ].some(x => match.status.includes(x));
}

function isLive(match) {
  if (isFinished(match)) return false;

  return [
    "started", "live", "in_play", "inplay", "1h", "2h",
    "halftime", "half_time", "extra_time"
  ].some(x => match.status.includes(x)) || match.minute > 0;
}

async function loadFixtures() {
  const collected = new Map();

  for (const offset of [0, 1, 2]) {
    const date = utcDate(offset);

    try {
      const result = await pitchGet(
        `/date/${date}?status=all`
      );

      const list = Array.isArray(result)
        ? result
        : result?.matches || result?.items || [];

      for (const raw of list) {
        const match = normalizeMatch(raw);
        if (match.id) collected.set(match.id, match);
      }
    } catch (error) {
      state.lastError = `Fikstür ${date}: ${error.message}`;
      if (!collected.size) throw error;
    }
  }

  if (collected.size) {
    for (const [id, match] of collected) {
      const previous = state.matches.get(id) || {};
      state.matches.set(id, { ...previous, ...match });
    }

    state.lastFixtureUpdate = new Date().toISOString();
    state.source.pitchapi = "connected";
  }

  return collected.size;
}

function addLiveQueue(match) {
  if (!match?.id || state.liveQueue.some(x => x.id === match.id)) return;
  state.liveQueue.push({ id: match.id, queuedAt: Date.now() });
}

function enqueueLiveMatches() {
  for (const match of state.matches.values()) {
    if (isLive(match)) addLiveQueue(match);
  }
}

async function takeLiveRateSlot() {
  while (true) {
    const now = Date.now();

    if (now < state.quotaWaitUntil) {
      await sleep(state.quotaWaitUntil - now);
      continue;
    }

    state.liveCalls = state.liveCalls.filter(t => now - t < 60000);

    if (state.liveCalls.length < 50) {
      state.liveCalls.push(now);
      return;
    }

    await sleep(Math.max(1000, 60000 - (now - state.liveCalls[0])));
  }
}

async function fetchLiveSnapshot(matchId) {
  await takeLiveRateSlot();

  const snapshot = await pitchGet(
    `/matches/${encodeURIComponent(matchId)}/live`
  );

  return snapshot || {};
}
// ===============================
// 2. ANALİZ, TAHMİN VE KALİBRASYON
// ===============================

function toNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstNumber(obj, aliases) {
  if (!obj || typeof obj !== "object") return null;

  const wanted = aliases.map(x => x.toLowerCase());

  function walk(value) {
    if (!value || typeof value !== "object") return null;

    for (const [key, item] of Object.entries(value)) {
      if (wanted.includes(key.toLowerCase())) {
        const n = toNumber(
          typeof item === "object"
            ? item.value ?? item.total ?? item.count
            : item
        );

        if (n !== null) return n;
      }
    }

    for (const item of Object.values(value)) {
      if (item && typeof item === "object") {
        const found = walk(item);
        if (found !== null) return found;
      }
    }

    return null;
  }

  return walk(obj);
}

function extractStats(snapshot) {
  const source = snapshot?.data ?? snapshot?.match ?? snapshot;

  return {
    homeShots: firstNumber(source, [
      "home_shots",
      "shots_home",
      "homeShots",
      "shots"
    ]),

    awayShots: firstNumber(source, [
      "away_shots",
      "shots_away",
      "awayShots"
    ]),

    homeShotsOnTarget: firstNumber(source, [
      "home_shots_on_target",
      "shots_on_target_home",
      "homeShotsOnTarget"
    ]),

    awayShotsOnTarget: firstNumber(source, [
      "away_shots_on_target",
      "shots_on_target_away",
      "awayShotsOnTarget"
    ]),

    homeCorners: firstNumber(source, [
      "home_corners",
      "corners_home",
      "homeCorners"
    ]),

    awayCorners: firstNumber(source, [
      "away_corners",
      "corners_away",
      "awayCorners"
    ]),

    homeDangerousAttacks: firstNumber(source, [
      "home_dangerous_attacks",
      "dangerous_attacks_home",
      "homeDangerousAttacks"
    ]),

    awayDangerousAttacks: firstNumber(source, [
      "away_dangerous_attacks",
      "dangerous_attacks_away",
      "awayDangerousAttacks"
    ]),

    homePossession: firstNumber(source, [
      "home_possession",
      "possession_home",
      "homePossession"
    ]),

    awayPossession: firstNumber(source, [
      "away_possession",
      "possession_away",
      "awayPossession"
    ]),

    homeXg: firstNumber(source, [
      "home_xg",
      "xg_home",
      "home_expected_goals"
    ]),

    awayXg: firstNumber(source, [
      "away_xg",
      "xg_away",
      "away_expected_goals"
    ]),

    redCards: firstNumber(source, [
      "red_cards",
      "redCards"
    ]),

    yellowCards: firstNumber(source, [
      "yellow_cards",
      "yellowCards"
    ])
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function logistic(value) {
  return 1 / (1 + Math.exp(-value));
}

function rawPrediction(match, stats, kind) {
  const minute = Number(match.minute || 0);
  const homeGoals = Number(match.homeScore || 0);
  const awayGoals = Number(match.awayScore || 0);

  const totalGoals = homeGoals + awayGoals;

  const remainingMinutes =
    kind === "firstHalf"
      ? Math.max(0, 45 - minute)
      : Math.max(0, 90 - minute);

  if (remainingMinutes <= 0) return null;

  const shots =
    (stats.homeShots || 0) +
    (stats.awayShots || 0);

  const shotsOnTarget =
    (stats.homeShotsOnTarget || 0) +
    (stats.awayShotsOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) +
    (stats.awayCorners || 0);

  const dangerous =
    (stats.homeDangerousAttacks || 0) +
    (stats.awayDangerousAttacks || 0);

  const xg =
    (stats.homeXg || 0) +
    (stats.awayXg || 0);

  const hasStats =
    shots > 0 ||
    shotsOnTarget > 0 ||
    corners > 0 ||
    dangerous > 0 ||
    xg > 0;

  if (!hasStats) return null;

  const timeFactor = remainingMinutes / 45;

  const attackSignal =
    shots * 0.035 +
    shotsOnTarget * 0.12 +
    corners * 0.055 +
    dangerous * 0.008 +
    xg * 0.85;

  const scorePenalty = totalGoals * 0.10;

  const redCardEffect =
    Number(stats.redCards || 0) * 0.08;

  const base =
    -1.35 +
    attackSignal +
    timeFactor * 0.75 -
    scorePenalty +
    redCardEffect;

  return clamp(logistic(base), 0.02, 0.98);
}

function loadCalibration(rows) {
  const result = {
    firstHalf: [],
    remaining: []
  };

  for (const row of rows || []) {
    const kind =
      row.kind === "first_half"
        ? "firstHalf"
        : row.kind === "remaining"
          ? "remaining"
          : null;

    if (!kind) continue;

    const probability = Number(row.probability);
    const outcome = Number(row.outcome);

    if (
      !Number.isFinite(probability) ||
      !Number.isFinite(outcome) ||
      (outcome !== 0 && outcome !== 1)
    ) {
      continue;
    }

    result[kind].push({
      probability: clamp(probability, 0, 1),
      outcome
    });
  }

  return result;
}

function calibrateProbability(raw, samples) {
  if (raw === null || raw === undefined) return null;

  const valid = (samples || []).filter(
    x =>
      Number.isFinite(x.probability) &&
      (x.outcome === 0 || x.outcome === 1)
  );

  if (valid.length < 30) {
    return clamp(raw, 0.01, 0.99);
  }

  const binSize = 0.10;
  const binStart = Math.floor(raw / binSize) * binSize;

  const bin = valid.filter(
    x =>
      x.probability >= binStart &&
      x.probability < binStart + binSize
  );

  if (bin.length < 10) {
    return clamp(raw, 0.01, 0.99);
  }

  const observed =
    bin.reduce((sum, x) => sum + x.outcome, 0) /
    bin.length;

  const weight = Math.min(0.75, bin.length / 40);

  return clamp(
    raw * (1 - weight) + observed * weight,
    0.01,
    0.99
  );
}

function buildPrediction(match, stats, calibration) {
  const firstHalfRaw = rawPrediction(
    match,
    stats,
    "firstHalf"
  );

  const remainingRaw = rawPrediction(
    match,
    stats,
    "remaining"
  );

  const firstHalf = calibrateProbability(
    firstHalfRaw,
    calibration.firstHalf
  );

  const remaining = calibrateProbability(
    remainingRaw,
    calibration.remaining
  );

  return {
    firstHalf: firstHalf === null
      ? null
      : {
          olur: Math.round(firstHalf * 100),
          olmaz: Math.round((1 - firstHalf) * 100)
        },

    remaining: remaining === null
      ? null
      : {
          olur: Math.round(remaining * 100),
          olmaz: Math.round((1 - remaining) * 100)
        }
  };
}

async function loadCalibrationData() {
  if (!pool) return {
    firstHalf: [],
    remaining: []
  };

  const result = await pool.query(`
    SELECT kind, probability, outcome
    FROM prediction_outcomes
    ORDER BY created_at DESC
    LIMIT 5000
  `);

  return loadCalibration(result.rows);
}

async function saveMatch(match, prediction, stats) {
  if (!pool) return;

  await pool.query(
    `
    INSERT INTO matches (
      match_id,
      home_team,
      away_team,
      status,
      minute,
      home_score,
      away_score,
      updated_at
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
    ON CONFLICT (match_id)
    DO UPDATE SET
      status = EXCLUDED.status,
      minute = EXCLUDED.minute,
      home_score = EXCLUDED.home_score,
      away_score = EXCLUDED.away_score,
      updated_at = NOW()
    `,
    [
      String(match.id),
      match.homeTeam,
      match.awayTeam,
      match.status,
      Number(match.minute || 0),
      Number(match.homeScore || 0),
      Number(match.awayScore || 0)
    ]
  );

  await pool.query(
    `
    INSERT INTO prediction_snapshots (
      match_id,
      minute,
      home_score,
      away_score,
      first_half_probability,
      remaining_probability,
      stats,
      created_at
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
    `,
    [
      String(match.id),
      Number(match.minute || 0),
      Number(match.homeScore || 0),
      Number(match.awayScore || 0),
      prediction.firstHalf?.olur ?? null,
      prediction.remaining?.olur ?? null,
      JSON.stringify(stats)
    ]
  );
}

async function processLiveMatch(match) {
  const snapshot = await fetchLiveSnapshot(match.id);

  if (!snapshot) return;

  const stats = extractStats(snapshot);

  const record = {
    ...match,
    raw: snapshot,
    events:
      snapshot.events ||
      snapshot.timeline ||
      snapshot.data?.events ||
      snapshot.data?.timeline ||
      []
  };

  const calibration = await loadCalibrationData();

  const prediction = buildPrediction(
    record,
    stats,
    calibration
  );

  record.stats = stats;
  record.prediction = prediction;
  record.lastUpdated = new Date().toISOString();

  state.liveSnapshots.set(String(match.id), record);

  await saveMatch(record, prediction, stats);
}

async function getFirstHalfOutcome(match, row) {
  const snapshot = state.liveSnapshots.get(String(match.id));

  if (!snapshot) return null;

  const events = snapshot.events;

  if (!Array.isArray(events) || events.length === 0) {
    return null;
  }

  const predictionMinute = Number(row.minute || 0);

  const goalEvents = events.filter(event => {
    const type = String(
      event.type ||
      event.event ||
      event.name ||
      ""
    ).toLowerCase();

    const minute = Number(
      event.minute ??
      event.time?.minute ??
      event.elapsed ??
      0
    );

    const isGoal =
      type.includes("goal") ||
      type.includes("score");

    return (
      isGoal &&
      minute > predictionMinute &&
      minute <= 45
    );
  });

  const feedComplete =
    snapshot.eventsComplete === true ||
    snapshot.raw?.events_complete === true ||
    snapshot.raw?.data?.events_complete === true;

  if (goalEvents.length > 0) return 1;

  if (!feedComplete) return null;

  return 0;
}

async function getRemainingOutcome(match, row) {
  const finalHome = Number(match.homeScore);
  const finalAway = Number(match.awayScore);

  const startHome = Number(row.home_score);
  const startAway = Number(row.away_score);

  if (
    !Number.isFinite(finalHome) ||
    !Number.isFinite(finalAway) ||
    !Number.isFinite(startHome) ||
    !Number.isFinite(startAway)
  ) {
    return null;
  }

  return (
    finalHome + finalAway >
    startHome + startAway
  ) ? 1 : 0;
}

async function settleFinishedMatches() {
  if (!pool) return;

  const finished = [...state.matches.values()].filter(
    match => isFinished(match.status)
  );

  for (const match of finished) {
    const result = await pool.query(
      `
      SELECT *
      FROM prediction_snapshots
      WHERE match_id = $1
      ORDER BY minute ASC, created_at ASC
      `,
      [String(match.id)]
    );

    const rows = result.rows;

    if (!rows.length) continue;

    const firstHalfRow = rows.find(
      row => Number(row.minute) < 45
    );

    if (firstHalfRow) {
      const firstOutcome = await getFirstHalfOutcome(
        match,
        firstHalfRow
      );

      if (firstOutcome !== null) {
        await pool.query(
          `
          INSERT INTO prediction_outcomes (
            match_id,
            kind,
            probability,
            outcome,
            created_at
          )
          VALUES ($1,'first_half',$2,$3,NOW())
          ON CONFLICT (match_id, kind)
          DO NOTHING
          `,
          [
            String(match.id),
            Number(firstHalfRow.first_half_probability) / 100,
            firstOutcome
          ]
        );
      }
    }

    const remainingRow = rows[rows.length - 1];

    const remainingOutcome = await getRemainingOutcome(
      match,
      remainingRow
    );

    if (remainingOutcome !== null) {
      await pool.query(
        `
        INSERT INTO prediction_outcomes (
          match_id,
          kind,
          probability,
          outcome,
          created_at
        )
        VALUES ($1,'remaining',$2,$3,NOW())
        ON CONFLICT (match_id, kind)
        DO NOTHING
        `,
        [
          String(match.id),
          Number(remainingRow.remaining_probability) / 100,
          remainingOutcome
        ]
      );
    }
  }
}

// ==========================================
// 3. VERİTABANI, API, PERFORMANS VE SUNUCU
// ==========================================

async function initDatabase() {
  if (!pool) {
    console.warn(
      "DATABASE_URL bulunamadı. Veriler geçici bellekte tutulacak; kalıcı kalibrasyon çalışmayacak."
    );
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS matches (
      match_id TEXT PRIMARY KEY,
      home_team TEXT,
      away_team TEXT,
      status TEXT,
      minute INTEGER DEFAULT 0,
      home_score INTEGER DEFAULT 0,
      away_score INTEGER DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS prediction_snapshots (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      minute INTEGER DEFAULT 0,
      home_score INTEGER DEFAULT 0,
      away_score INTEGER DEFAULT 0,
      first_half_probability NUMERIC,
      remaining_probability NUMERIC,
      stats JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_match
      ON prediction_snapshots(match_id);

    CREATE INDEX IF NOT EXISTS idx_snapshots_created
      ON prediction_snapshots(created_at DESC);

    CREATE TABLE IF NOT EXISTS prediction_outcomes (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      probability NUMERIC NOT NULL,
      outcome INTEGER NOT NULL CHECK (outcome IN (0, 1)),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(match_id, kind)
    );

    CREATE INDEX IF NOT EXISTS idx_outcomes_kind
      ON prediction_outcomes(kind);
  `);

  console.log("Veritabanı tabloları hazır.");
}

// ------------------------------------------
// MAÇLARI TEK YERDE TOPLAMA
// ------------------------------------------

function getPublicMatches() {
  const output = [];

  for (const match of state.matches.values()) {
    if (isFinished(match.status)) continue;

    const live = state.liveSnapshots.get(String(match.id));

    output.push({
      ...match,
      ...(live || {}),
      id: String(match.id),
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      status: match.status,
      minute: live?.minute ?? match.minute ?? 0,
      homeScore: live?.homeScore ?? match.homeScore ?? 0,
      awayScore: live?.awayScore ?? match.awayScore ?? 0,
      stats: live?.stats ?? null,
      prediction: live?.prediction ?? null
    });
  }

  return output;
}

// ------------------------------------------
// PERFORMANS VE DOĞRULUK ÖLÇÜMÜ
// ------------------------------------------

async function getPerformance() {
  if (!pool) {
    return {
      available: false,
      message: "Kalıcı performans verisi için DATABASE_URL gerekli."
    };
  }

  const result = await pool.query(`
    SELECT kind, probability, outcome
    FROM prediction_outcomes
    ORDER BY created_at DESC
    LIMIT 5000
  `);

  const groups = {
    first_half: [],
    remaining: []
  };

  for (const row of result.rows) {
    if (!groups[row.kind]) continue;

    const probability = Number(row.probability);
    const outcome = Number(row.outcome);

    if (
      !Number.isFinite(probability) ||
      (outcome !== 0 && outcome !== 1)
    ) continue;

    groups[row.kind].push({
      probability,
      outcome
    });
  }

  function calculate(rows) {
    if (!rows.length) {
      return {
        sampleCount: 0,
        accuracy: null,
        brierScore: null
      };
    }

    let correct = 0;
    let brierTotal = 0;

    for (const row of rows) {
      const predicted = row.probability >= 0.5 ? 1 : 0;

      if (predicted === row.outcome) correct++;

      brierTotal += Math.pow(
        row.probability - row.outcome,
        2
      );
    }

    return {
      sampleCount: rows.length,
      accuracy: Number(
        (correct / rows.length * 100).toFixed(2)
      ),
      brierScore: Number(
        (brierTotal / rows.length).toFixed(4)
      )
    };
  }

  return {
    available: true,
    firstHalf: calculate(groups.first_half),
    remaining: calculate(groups.remaining),
    updatedAt: new Date().toISOString()
  };
}

// ------------------------------------------
// SAĞLIK KONTROLÜ
// ------------------------------------------

app.get("/health", async (req, res) => {
  let database = false;

  if (pool) {
    try {
      await pool.query("SELECT 1");
      database = true;
    } catch {
      database = false;
    }
  }

  res.json({
    ok: true,
    service: "Goal Radar",
    provider: "PitchAPI",
    pitchApiConfigured: Boolean(process.env.PITCHAPI_API_KEY),
    goalApiConfigured: Boolean(process.env.GOAL_API_KEY),
    database,
    matches: state.matches.size,
    liveMatches: getPublicMatches().filter(
      match => isLive(match.status)
    ).length,
    time: new Date().toISOString()
  });
});

app.get("/health/sportmonks", async (req, res) => {
  res.json({
    ok: true,
    service: "Goal Radar",
    provider: "PitchAPI",
    message: "Backend çalışıyor. Bu adres eski uygulama uyumluluğu için korunuyor."
  });
});

// ------------------------------------------
// MAÇ LİSTESİ
// ------------------------------------------

app.get("/api/matches", (req, res) => {
  const matches = getPublicMatches();

  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(
      match => isLive(match.status)
    ).length,
    matches
  });
});

app.get("/api/matches/today", (req, res) => {
  const matches = getPublicMatches();

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

// ------------------------------------------
// CANLI ANALİZ
// ------------------------------------------

app.get("/api/analysis", (req, res) => {
  const matches = getPublicMatches();

  const analyzed = matches.filter(
    match => match.prediction
  );

  res.json({
    success: true,
    totalMatches: matches.length,
    analyzedMatches: analyzed.length,
    liveMatches: matches.filter(
      match => isLive(match.status)
    ).length,
    matches: analyzed
  });
});

// ------------------------------------------
// SONUÇLAR VE PERFORMANS
// ------------------------------------------

app.get("/api/results", async (req, res) => {
  if (!pool) {
    return res.json({
      success: false,
      results: [],
      message: "Veritabanı bağlantısı yok."
    });
  }

  try {
    const result = await pool.query(`
      SELECT *
      FROM prediction_outcomes
      ORDER BY created_at DESC
      LIMIT 200
    `);

    res.json({
      success: true,
      total: result.rows.length,
      results: result.rows
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/api/performance", async (req, res) => {
  try {
    const performance = await getPerformance();

    res.json({
      success: true,
      performance
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ------------------------------------------
// BASİT DURUM PANELİ
// ------------------------------------------

app.get("/dashboard", (req, res) => {
  const matches = getPublicMatches();

  const live = matches.filter(
    match => isLive(match.status)
  );

  res.type("html").send(`
    <!DOCTYPE html>
    <html lang="tr">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Goal Radar</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #101827;
          color: white;
          padding: 20px;
        }
        .card {
          background: #1d293b;
          padding: 15px;
          margin: 12px 0;
          border-radius: 10px;
        }
        .green { color: #39d98a; }
        .red { color: #ff6262; }
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <p>Toplam maç: ${matches.length}</p>
      <p>Canlı maç: ${live.length}</p>
      ${live.map(match => `
        <div class="card">
          <h3>${escapeHtml(match.homeTeam)} - ${escapeHtml(match.awayTeam)}</h3>
          <p>${Number(match.homeScore || 0)} - ${Number(match.awayScore || 0)}</p>
          <p>${Number(match.minute || 0)}'</p>
          <p class="green">
            İlk yarı OLUR:
            ${match.prediction?.firstHalf?.olur ?? "Veri bekleniyor"}%
          </p>
          <p class="red">
            İlk yarı OLMAZ:
            ${match.prediction?.firstHalf?.olmaz ?? "Veri bekleniyor"}%
          </p>
          <p class="green">
            Kalan maç OLUR:
            ${match.prediction?.remaining?.olur ?? "Veri bekleniyor"}%
          </p>
          <p class="red">
            Kalan maç OLMAZ:
            ${match.prediction?.remaining?.olmaz ?? "Veri bekleniyor"}%
          </p>
        </div>
      `).join("")}
    </body>
    </html>
  `);
});

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    char => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]
  );
}

// ------------------------------------------
// OTOMATİK GÜNCELLEME
// ------------------------------------------

let fixtureRefreshRunning = false;
let settlementRunning = false;

async function safeFixtureRefresh() {
  if (fixtureRefreshRunning) return;

  fixtureRefreshRunning = true;

  try {
    await loadFixtures();
  } catch (error) {
    console.error(
      "Maç listesi güncellenemedi:",
      error.message
    );
  } finally {
    fixtureRefreshRunning = false;
  }
}

async function safeSettlement() {
  if (settlementRunning) return;

  settlementRunning = true;

  try {
    await settleFinishedMatches();
  } catch (error) {
    console.error(
      "Sonuç değerlendirme hatası:",
      error.message
    );
  } finally {
    settlementRunning = false;
  }
}

function scheduler() {
  safeFixtureRefresh();

  setInterval(
    safeFixtureRefresh,
    5 * 60 * 1000
  );

  setInterval(() => {
    try {
      enqueueLiveMatches();
    } catch (error) {
      console.error(
        "Canlı maç kuyruğu hatası:",
        error.message
      );
    }
  }, 10 * 1000);

  setInterval(
    safeSettlement,
    60 * 1000
  );
}

// ------------------------------------------
// SUNUCUYU BAŞLAT
// ------------------------------------------

async function startServer() {
  try {
    await initDatabase();

    const PORT = Number(process.env.PORT || 10000);

    app.listen(PORT, "0.0.0.0", () => {
      console.log(
        `Goal Radar ${PORT} portunda çalışıyor.`
      );

      scheduler();
    });
  } catch (error) {
    console.error(
      "Sunucu başlatılamadı:",
      error
    );

    process.exit(1);
  }
}

startServer();
