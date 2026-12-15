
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
const PITCH_KEY = process.env.PITCHAPI_API_KEY;
const GOAL_KEY = process.env.GOAL_API_KEY;

const PITCH_BASE = "https://api.pitchapi.dev/v1";
const GOAL_BASE = "http://api.goalapi.com/v1";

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
  sourceStatus: {
    pitchApi: "not_checked",
    goalApi: "not_checked"
  },
  lastRefreshAt: null,
  lastRefreshError: null,
  refreshing: false,
  quotaWaitUntil: 0,
  liveQueue: [],
  liveBusy: false,
  lastGoalCheck: null
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function unwrap(body) {
  return body?.data ?? body;
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function firstDefined(...values) {
  return values.find(v => v !== undefined && v !== null);
}

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function isFinished(status) {
  return [
    "finished", "ft", "full_time", "complete",
    "completed", "after_extra_time", "after_penalties"
  ].includes(String(status || "").toLowerCase());
}

function isLive(status) {
  return [
    "live", "started", "in_play", "inplay",
    "first_half", "second_half", "half_time",
    "extra_time", "penalties"
  ].includes(String(status || "").toLowerCase());
}

function isScheduled(status) {
  return [
    "not_started", "scheduled", "upcoming",
    "fixture", "timed"
  ].includes(String(status || "").toLowerCase());
}

function normalizeMinute(value) {
  if (typeof value === "number") return value;
  const text = String(value ?? "");
  const match = text.match(/(\d+)(?:\s*\+\s*(\d+))?/);
  if (!match) return 0;
  return Number(match[1]) + Number(match[2] || 0);
}

async function requestJson(url, headers = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...headers
      },
      signal: controller.signal
    });

    if (response.status === 429) {
      const retry = Number(response.headers.get("retry-after") || 60);
      state.quotaWaitUntil = Date.now() + retry * 1000;
      throw new Error(`RATE_LIMITED: ${retry} saniye beklenmeli`);
    }

    const text = await response.text();
    let body = {};

    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Geçersiz JSON yanıtı: HTTP ${response.status}`);
    }

    if (!response.ok) {
      throw new Error(
        `HTTP ${response.status}: ${body?.error?.message || body?.message || "API isteği başarısız"}`
      );
    }

    if (body?.error) {
      throw new Error(
        body.error.message || body.error.code || "API hata yanıtı"
      );
    }

    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function pitchGet(path) {
  if (!PITCH_KEY) {
    throw new Error("PITCHAPI_API_KEY ortam değişkeni eksik.");
  }

  if (Date.now() < state.quotaWaitUntil) {
    throw new Error("PitchAPI kota bekleme süresinde.");
  }

  return requestJson(
    `${PITCH_BASE}${path}`,
    { "X-API-KEY": PITCH_KEY }
  );
}

async function goalGet(path) {
  if (!GOAL_KEY) {
    throw new Error("GOAL_API_KEY ortam değişkeni eksik.");
  }

  return requestJson(
    `${GOAL_BASE}${path}`,
    { "X-AUTH-APIKEY": GOAL_KEY }
  );
}

// GoalAPI'nin belgelenmiş kök adresi anahtar ve
// abonelik durumunu doğrular. Burada belgelenmemiş
// bir canlı maç adresi uydurulmuyor.
async function checkGoalApi() {
  if (!GOAL_KEY) {
    state.sourceStatus.goalApi = "not_configured";
    return null;
  }

  try {
    const result = await goalGet("/");
    state.sourceStatus.goalApi = "connected_metadata_only";
    state.lastGoalCheck = new Date().toISOString();
    return result;
  } catch (error) {
    state.sourceStatus.goalApi = error.message;
    return null;
  }
}

function normalizePitchMatch(raw) {
  const match = raw || {};
  const home = match.home_team || match.homeTeam || {};
  const away = match.away_team || match.awayTeam || {};
  const competition = match.competition || match.league || {};

  const status = String(
    firstDefined(match.status, match.state, "not_started")
  ).toLowerCase();

  const scoreHome = firstDefined(
    match.score_home,
    match.home_score,
    match.score?.home,
    null
  );

  const scoreAway = firstDefined(
    match.score_away,
    match.away_score,
    match.score?.away,
    null
  );

  const clock = match.clock || match.time || {};

  const minute = normalizeMinute(
    firstDefined(
      clock.minute,
      match.minute,
      match.elapsed,
      match.elapsed_minutes,
      0
    )
  );

  const id = String(match.id || "");

  if (!id) return null;

  return {
    id: `pitch_${id}`,
    providerIds: { pitchApi: id },
    source: "pitch-api",
    league: competition.name || match.league_name || "Bilinmeyen lig",
    country: competition.country || match.country || "",
    homeTeam: home.name || match.home_team_name || "Ev sahibi",
    awayTeam: away.name || match.away_team_name || "Deplasman",
    homeLogo: home.logo || null,
    awayLogo: away.logo || null,
    kickoffUtc: firstDefined(
      match.time_utc,
      match.kickoff_utc,
      match.start_time,
      null
    ),
    minute,
    extraMinute: safeNumber(
      firstDefined(clock.added, match.extra_minute, 0)
    ),
    status,
    is_live: isLive(status),
    is_finished: isFinished(status),
    homeScore: scoreHome === null ? null : safeNumber(scoreHome),
    awayScore: scoreAway === null ? null : safeNumber(scoreAway),
    events: [],
    statistics: null,
    analysis: { available: false },
    updatedAt: new Date().toISOString()
  };
}

function extractMatches(body) {
  const data = unwrap(body);

  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.matches)) return data.matches;
  if (Array.isArray(data?.fixtures)) return data.fixtures;
  if (Array.isArray(data?.items)) return data.items;

  return [];
}

async function loadFixtures() {
  if (state.refreshing) return;

  state.refreshing = true;
  const started = Date.now();

  try {
    if (!PITCH_KEY) {
      throw new Error("PITCHAPI_API_KEY ayarlanmamış.");
    }

    const dates = [-1, 0, 1].map(utcDate);
    const all = [];

    for (const date of dates) {
      const body = await pitchGet(
        `/date/${date}?status=all`
      );

      all.push(...extractMatches(body));
      await sleep(150);
    }

    let added = 0;

    for (const raw of all) {
      const match = normalizePitchMatch(raw);
      if (!match) continue;

      const previous = state.matches.get(match.id);

      if (previous) {
        match.analysis = previous.analysis || match.analysis;
      }

      state.matches.set(match.id, match);
      added++;
    }

    state.sourceStatus.pitchApi = "ok";
    state.lastRefreshAt = new Date().toISOString();
    state.lastRefreshError = null;

    console.log(
      `Goal Radar yenilendi: ${state.matches.size} maç, ` +
      `${[...state.matches.values()].filter(m => m.is_live).length} canlı, ` +
      `${Date.now() - started} ms`
    );

    enqueueLiveMatches();
  } catch (error) {
    state.lastRefreshError = error.message;
    state.sourceStatus.pitchApi = error.message;
    console.error("Maç yenileme hatası:", error.message);
  } finally {
    state.refreshing = false;
  }
}

async function fetchPitchLive(id) {
  const body = await pitchGet(
    `/matches/${encodeURIComponent(id)}/live`
  );

  return unwrap(body);
}

function findArrayDeep(value, keys, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return null;

  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findArrayDeep(child, keys, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

function normalizeLiveSnapshot(match, snapshot) {
  const data = snapshot?.match || snapshot;
  const clock = data?.clock || data?.time || {};
  const score = data?.score || {};

  const events = findArrayDeep(
    data,
    ["events", "timeline", "incidents"]
  ) || [];

  const stats = firstDefined(
    data?.team_stats,
    data?.statistics,
    data?.stats,
    data?.statistics?.teams,
    null
  );

  return {
    ...match,
    minute: normalizeMinute(
      firstDefined(
        clock.minute,
        data.minute,
        data.elapsed,
        match.minute
      )
    ),
    extraMinute: safeNumber(
      firstDefined(clock.added, data.extra_minute, match.extraMinute)
    ),
    status: String(firstDefined(data.status, match.status)).toLowerCase(),
    is_live: data.live === false ? false : isLive(
      firstDefined(data.status, match.status)
    ),
    homeScore: safeNumber(
      firstDefined(
        score.home,
        data.score_home,
        data.home_score,
        match.homeScore
      )
    ),
    awayScore: safeNumber(
      firstDefined(
        score.away,
        data.score_away,
        data.away_score,
        match.awayScore
      )
    ),
    events,
    statistics: stats,
    rawLive: data,
    fetchedAt: data.fetched_at || new Date().toISOString(),
    stale: Boolean(data.stale),
    updatedAt: new Date().toISOString()
  };
}

function enqueueLiveMatches() {
  const live = [...state.matches.values()]
    .filter(m => m.is_live && !m.is_finished)
    .map(m => m.id);

  state.liveQueue = [...new Set([
    ...state.liveQueue,
    ...live
  ])];
}
// ================================
// PART 2 - LIVE ANALYSIS ENGINE
// ================================

function findNumberDeep(value, aliases, depth = 0) {
  if (!value || typeof value !== "object" || depth > 7) {
    return null;
  }

  const wanted = aliases.map(x =>
    String(x).toLowerCase().replace(/[^a-z0-9]/g, "")
  );

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNumberDeep(item, aliases, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }

  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");

    if (wanted.includes(normalizedKey)) {
      const number = safeNumber(
        typeof child === "object" && child !== null
          ? firstDefined(child.value, child.total, child.count)
          : child
      );

      if (number !== null) return number;
    }
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      const found = findNumberDeep(child, aliases, depth + 1);
      if (found !== null) return found;
    }
  }

  return null;
}

function extractLiveStats(snapshot) {
  const stats = snapshot?.statistics;

  if (!stats || typeof stats !== "object") {
    return { available: false };
  }

  const homeShots = findNumberDeep(stats, [
    "home_shots", "home_total_shots", "shots_home"
  ]);

  const awayShots = findNumberDeep(stats, [
    "away_shots", "away_total_shots", "shots_away"
  ]);

  const homeOnTarget = findNumberDeep(stats, [
    "home_shots_on_target", "home_shotsontarget",
    "shots_on_target_home"
  ]);

  const awayOnTarget = findNumberDeep(stats, [
    "away_shots_on_target", "away_shotsontarget",
    "shots_on_target_away"
  ]);

  const homeCorners = findNumberDeep(stats, [
    "home_corners", "corners_home"
  ]);

  const awayCorners = findNumberDeep(stats, [
    "away_corners", "corners_away"
  ]);

  const homeXg = findNumberDeep(stats, [
    "home_xg", "home_expected_goals", "xg_home"
  ]);

  const awayXg = findNumberDeep(stats, [
    "away_xg", "away_expected_goals", "xg_away"
  ]);

  const values = [
    homeShots, awayShots,
    homeOnTarget, awayOnTarget,
    homeCorners, awayCorners,
    homeXg, awayXg
  ];

  const available = values.some(v => v !== null);

  return {
    available,
    shots: homeShots !== null && awayShots !== null
      ? homeShots + awayShots : null,
    shotsOnTarget:
      homeOnTarget !== null && awayOnTarget !== null
        ? homeOnTarget + awayOnTarget : null,
    corners: homeCorners !== null && awayCorners !== null
      ? homeCorners + awayCorners : null,
    xg: homeXg !== null && awayXg !== null
      ? homeXg + awayXg : null,
    homeShots,
    awayShots,
    homeOnTarget,
    awayOnTarget,
    homeCorners,
    awayCorners,
    homeXg,
    awayXg
  };
}

function probabilityFromIntensity(intensity, minutes) {
  if (!Number.isFinite(intensity) || minutes <= 0) return null;

  const lambda = Math.max(0, intensity * minutes);
  const probability = 1 - Math.exp(-lambda);

  return Math.max(0, Math.min(0.99, probability));
}

function calculateLiveIntensity(stats, minute) {
  if (!stats?.available) return null;

  const elapsed = Math.max(5, Math.min(90, minute || 5));
  let intensity = 0.012;

  if (stats.shots !== null) {
    intensity += (stats.shots / elapsed) * 0.055;
  }

  if (stats.shotsOnTarget !== null) {
    intensity += (stats.shotsOnTarget / elapsed) * 0.22;
  }

  if (stats.corners !== null) {
    intensity += (stats.corners / elapsed) * 0.025;
  }

  if (stats.xg !== null) {
    intensity += (stats.xg / elapsed) * 0.30;
  }

  return Math.max(0.002, Math.min(0.12, intensity));
}

async function getCalibration(kind, probability) {
  if (!pool || probability === null) return null;

  try {
    const result = await pool.query(
      `SELECT
         COUNT(*)::int AS total,
         AVG(outcome)::float AS observed_rate
       FROM prediction_outcomes
       WHERE kind = $1
         AND probability BETWEEN $2 AND $3`,
      [
        kind,
        Math.max(0, probability - 0.10),
        Math.min(1, probability + 0.10)
      ]
    );

    const row = result.rows[0];
    const total = Number(row?.total || 0);

    if (total < 10 || row.observed_rate === null) {
      return {
        applied: false,
        samples: total,
        reason: "Kalibrasyon için yeterli geçmiş tahmin yok."
      };
    }

    return {
      applied: true,
      samples: total,
      observedRate: Number(row.observed_rate)
    };
  } catch (error) {
    console.error("Kalibrasyon hatası:", error.message);
    return null;
  }
}

async function applyCalibration(kind, probability) {
  if (probability === null) return null;

  const calibration = await getCalibration(kind, probability);

  if (!calibration?.applied) {
    return {
      probability,
      calibrated: false,
      samples: calibration?.samples || 0
    };
  }

  // Az sayıda geçmiş örnekle aşırı düzeltme yapılmasını önler.
  const weight = Math.min(0.35, calibration.samples / 100);

  const adjusted =
    probability * (1 - weight) +
    calibration.observedRate * weight;

  return {
    probability: Math.max(0, Math.min(1, adjusted)),
    calibrated: true,
    samples: calibration.samples
  };
}

async function buildLiveAnalysis(match, snapshot) {
  const minute = Number(snapshot.minute || 0);
  const stats = extractLiveStats(snapshot);

  if (!stats.available) {
    return {
      available: false,
      reason: "Canlı istatistik bekleniyor.",
      firstHalf: null,
      remainingMatch: null
    };
  }

  const intensity = calculateLiveIntensity(stats, minute);

  if (intensity === null) {
    return {
      available: false,
      reason: "Tahmin için yeterli canlı veri yok.",
      firstHalf: null,
      remainingMatch: null
    };
  }

  const firstHalfMinutes = Math.max(0, 45 - minute);
  const remainingMinutes = Math.max(0, 90 - minute);

  const firstRaw = firstHalfMinutes > 0
    ? probabilityFromIntensity(intensity, firstHalfMinutes)
    : null;

  const remainingRaw = remainingMinutes > 0
    ? probabilityFromIntensity(intensity, remainingMinutes)
    : null;

  const firstCalibrated = firstRaw === null
    ? null
    : await applyCalibration("first_half", firstRaw);

  const remainingCalibrated = remainingRaw === null
    ? null
    : await applyCalibration("remaining_match", remainingRaw);

  function makeResult(result) {
    if (!result) return null;

    const yes = Math.round(result.probability * 100);

    return {
      olur: yes,
      olmaz: 100 - yes,
      calibrated: result.calibrated,
      calibrationSamples: result.samples
    };
  }

  return {
    available: true,
    minute,
    stats,
    firstHalf: makeResult(firstCalibrated),
    remainingMatch: makeResult(remainingCalibrated),
    model: "live-statistics-heuristic-v1",
    updatedAt: new Date().toISOString()
  };
}

async function saveLiveSnapshot(match, snapshot, analysis) {
  if (!pool || !analysis?.available) return null;

  try {
    const result = await pool.query(
      `INSERT INTO prediction_snapshots
       (
         match_id, minute, extra_minute,
         home_score, away_score,
         first_half_probability,
         remaining_probability,
         stats, events, raw_snapshot
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id`,
      [
        String(match.id),
        Number(snapshot.minute || 0),
        Number(snapshot.extraMinute || 0),
        Number(snapshot.homeScore || 0),
        Number(snapshot.awayScore || 0),
        analysis.firstHalf
          ? analysis.firstHalf.olur / 100 : null,
        analysis.remainingMatch
          ? analysis.remainingMatch.olur / 100 : null,
        JSON.stringify(analysis.stats),
        JSON.stringify(snapshot.events || []),
        JSON.stringify(snapshot.rawLive || {})
      ]
    );

    return result.rows[0]?.id || null;
  } catch (error) {
    console.error("Tahmin kayıt hatası:", error.message);
    return null;
  }
}

async function processLiveMatch(match) {
  try {
    const providerId = String(match.id).replace(/^pitch_/, "");
    const response = await pitchGet(
      `/matches/${encodeURIComponent(providerId)}/live`
    );

    const raw = response?.data ?? response;

    if (!raw || raw.error) return;

    const snapshot = normalizeLiveSnapshot(match, raw);

    if (!snapshot.is_live) return;

    state.liveSnapshots.set(match.id, snapshot);

    const analysis = await buildLiveAnalysis(match, snapshot);

    snapshot.analysis = analysis;

    if (analysis.available) {
      await saveLiveSnapshot(match, snapshot, analysis);
    }
  } catch (error) {
    console.error(
      `Canlı maç işleme hatası (${match.id}):`,
      error.message
    );
  }
}

let liveWorkerRunning = false;

async function liveWorker() {
  if (liveWorkerRunning) return;

  liveWorkerRunning = true;

  try {
    enqueueLiveMatches();

    while (state.liveQueue.length > 0) {
      const id = state.liveQueue.shift();
      const match = state.matches.get(id);

      if (!match || !match.is_live || match.is_finished) continue;

      await processLiveMatch(match);

      // PitchAPI canlı veri limitini korumak için aralık.
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
  } finally {
    liveWorkerRunning = false;
  }
}

function eventMinute(event) {
  const raw = firstDefined(
    event?.minute,
    event?.time?.minute,
    event?.elapsed,
    event?.time
  );

  if (typeof raw === "number") return raw;

  const match = String(raw ?? "").match(/(\d+)\s*(?:['’]?\s*\+\s*(\d+))?/);

  if (!match) return 0;

  return Number(match[1]) + Number(match[2] || 0);
}

function isGoalEvent(event) {
  const type = String(
    firstDefined(event?.type, event?.event, event?.detail, "")
  ).toLowerCase();

  return (
    type.includes("goal") ||
    type.includes("penalty scored") ||
    type.includes("own goal")
  );
}

function isFirstHalfEvent(event) {
  const period = String(
    firstDefined(event?.period, event?.half, event?.phase, "")
  ).toLowerCase();

  const rawMinute = String(
    firstDefined(event?.minute, event?.time?.minute, event?.elapsed, "")
  );

  const minute = eventMinute(event);

  return (
    period.includes("first") ||
    period.includes("1st") ||
    minute <= 45 ||
    /^45\s*['’]?\s*\+/.test(rawMinute)
  );
}

async function settlePredictionsForMatch(match) {
  if (!pool || !match?.is_finished) return;

  try {
    const providerId = String(match.id).replace(/^pitch_/, "");
    const response = await pitchGet(
      `/matches/${encodeURIComponent(providerId)}/events`
    );

    const raw = response?.data ?? response;

    const events = Array.isArray(raw)
      ? raw
      : findArrayDeep(raw, ["events", "timeline", "incidents"]);

    // Olay listesi doğrulanamıyorsa sonuç yazma.
    if (!Array.isArray(events)) return;

    const snapshots = await pool.query(
      `SELECT *
       FROM prediction_snapshots
       WHERE match_id = $1
       ORDER BY created_at ASC`,
      [String(match.id)]
    );

    for (const row of snapshots.rows) {
      const minute = Number(row.minute || 0);
      const scoreAtPrediction =
        Number(row.home_score || 0) + Number(row.away_score || 0);

      const firstHalfGoal = events.some(event =>
        isGoalEvent(event) &&
        eventMinute(event) > minute &&
        isFirstHalfEvent(event)
      );

      const finalGoals =
        Number(match.homeScore || 0) +
        Number(match.awayScore || 0);

      const remainingGoal = finalGoals > scoreAtPrediction;

      if (row.first_half_probability !== null && minute < 45) {
        await pool.query(
          `INSERT INTO prediction_outcomes
           (snapshot_id, match_id, kind, probability, outcome)
           VALUES ($1,$2,'first_half',$3,$4)
           ON CONFLICT (snapshot_id, kind) DO NOTHING`,
          [
            row.id,
            String(match.id),
            Number(row.first_half_probability),
            firstHalfGoal ? 1 : 0
          ]
        );
      }

      if (row.remaining_probability !== null && minute < 90) {
        await pool.query(
          `INSERT INTO prediction_outcomes
           (snapshot_id, match_id, kind, probability, outcome)
           VALUES ($1,$2,'remaining_match',$3,$4)
           ON CONFLICT (snapshot_id, kind) DO NOTHING`,
          [
            row.id,
            String(match.id),
            Number(row.remaining_probability),
            remainingGoal ? 1 : 0
          ]
        );
      }
    }
  } catch (error) {
    console.error(
      `Tahmin sonuçlandırma hatası (${match.id}):`,
      error.message
    );
  }
}
// ================================
// PART 3 - DATABASE, API & SERVER
// ================================

async function initDatabase() {
  if (!pool) {
    console.warn("PostgreSQL bağlı değil. Tahmin geçmişi kaydedilemeyecek.");
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS prediction_snapshots (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      minute INTEGER NOT NULL DEFAULT 0,
      extra_minute INTEGER DEFAULT 0,
      home_score INTEGER DEFAULT 0,
      away_score INTEGER DEFAULT 0,
      first_half_probability DOUBLE PRECISION,
      remaining_probability DOUBLE PRECISION,
      stats JSONB,
      events JSONB,
      raw_snapshot JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS prediction_outcomes (
      id BIGSERIAL PRIMARY KEY,
      snapshot_id BIGINT NOT NULL,
      match_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      probability DOUBLE PRECISION NOT NULL,
      outcome INTEGER NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(snapshot_id, kind)
    );

    CREATE TABLE IF NOT EXISTS goal_radar_matches (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      data JSONB,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_prediction_snapshots_match
      ON prediction_snapshots(match_id);

    CREATE INDEX IF NOT EXISTS idx_prediction_outcomes_kind
      ON prediction_outcomes(kind);
  `);

  // Önceden oluşturulmuş tabloları silmeden eksik alanları tamamla.
  await pool.query(`
    ALTER TABLE prediction_snapshots
      ADD COLUMN IF NOT EXISTS extra_minute INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS events JSONB,
      ADD COLUMN IF NOT EXISTS raw_snapshot JSONB,
      ADD COLUMN IF NOT EXISTS first_half_probability DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS remaining_probability DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS stats JSONB;

    ALTER TABLE prediction_outcomes
      ADD COLUMN IF NOT EXISTS snapshot_id BIGINT,
      ADD COLUMN IF NOT EXISTS kind TEXT,
      ADD COLUMN IF NOT EXISTS probability DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS outcome INTEGER;

    CREATE UNIQUE INDEX IF NOT EXISTS
      idx_prediction_outcomes_snapshot_kind
      ON prediction_outcomes(snapshot_id, kind);
  `);

  console.log("Goal Radar veritabanı hazır.");
}

function isFinishedMatch(match) {
  const status = String(match?.status || "").toLowerCase();

  return Boolean(
    match?.is_finished ||
    ["ft", "finished", "full_time", "after_extra_time",
     "after_penalties", "ended"].includes(status)
  );
}

function getPublicMatches() {
  return [...state.matches.values()]
    .filter(match => !isFinishedMatch(match))
    .map(match => {
      const live = state.liveSnapshots.get(match.id);

      return live
        ? { ...match, ...live, analysis: live.analysis || null }
        : { ...match, analysis: null };
    })
    .sort((a, b) => {
      if (a.is_live && !b.is_live) return -1;
      if (!a.is_live && b.is_live) return 1;
      return String(a.kickoff || "").localeCompare(
        String(b.kickoff || "")
      );
    });
}

async function getPerformance(kind = null) {
  if (!pool) {
    return {
      success: false,
      reason: "Veritabanı bağlantısı yok."
    };
  }

  const kinds = kind
    ? [kind]
    : ["first_half", "remaining_match"];

  const output = {};

  for (const item of kinds) {
    const result = await pool.query(
      `SELECT
         COUNT(*)::int AS evaluated,
         COALESCE(SUM(
           CASE
             WHEN (probability >= 0.5 AND outcome = 1)
               OR (probability < 0.5 AND outcome = 0)
             THEN 1 ELSE 0
           END
         ), 0)::int AS correct,
         COALESCE(AVG(
           POWER(probability - outcome, 2)
         ), 0)::float AS brier
       FROM prediction_outcomes
       WHERE kind = $1`,
      [item]
    );

    const row = result.rows[0];
    const evaluated = Number(row.evaluated || 0);
    const correct = Number(row.correct || 0);

    output[item] = {
      evaluated,
      correct,
      wrong: evaluated - correct,
      accuracyPercent: evaluated
        ? Number((correct / evaluated * 100).toFixed(2))
        : null,
      brierScore: evaluated
        ? Number(Number(row.brier).toFixed(4))
        : null
    };
  }

  return {
    success: true,
    firstHalf: output.first_half || null,
    remainingMatch: output.remaining_match || null
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

// ----------------
// WEB ROUTES
// ----------------

app.get("/", (req, res) => {
  res.json({
    name: "Goal Radar",
    status: "active",
    message: "Goal Radar backend çalışıyor.",
    dashboard: "/dashboard",
    health: "/health",
    matches: "/api/matches",
    analysis: "/api/analysis",
    performance: "/api/performance"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "active",
    lastRefreshAt: state.lastRefreshAt || null,
    refreshing: Boolean(state.refreshing),
    refreshIntervalMs: 120000,
    matches: state.matches.size,
    live: [...state.matches.values()].filter(
      m => m.is_live && !isFinishedMatch(m)
    ).length,
    database: Boolean(pool),
    sources: {
      pitchApi: Boolean(process.env.PITCHAPI_API_KEY),
      goalApi: Boolean(process.env.GOAL_API_KEY)
    },
    sourceStatus: state.sourceStatus || {},
    lastRefreshError: state.lastRefreshError || null
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    status: "active",
    message: "Goal Radar backend sağlık kontrolü",
    matches: state.matches.size
  });
});

app.get("/api/matches", (req, res) => {
  const matches = getPublicMatches();

  res.json({
    success: true,
    total: matches.length,
    live: matches.filter(m => m.is_live).length,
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

app.get("/api/analysis", (req, res) => {
  const matches = getPublicMatches()
    .filter(match => match.is_live)
    .map(match => ({
      id: match.id,
      homeTeam: match.homeTeam,
      awayTeam: match.awayTeam,
      minute: match.minute,
      homeScore: match.homeScore,
      awayScore: match.awayScore,
      analysis: match.analysis || null
    }));

  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get("/api/performance", async (req, res) => {
  try {
    res.json(await getPerformance());
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/api/results", async (req, res) => {
  if (!pool) {
    return res.status(503).json({
      success: false,
      error: "Veritabanı bağlantısı yok."
    });
  }

  try {
    const result = await pool.query(
      `SELECT
         kind,
         COUNT(*)::int AS total,
         AVG(outcome)::float AS goal_rate,
         AVG(POWER(probability - outcome, 2))::float AS brier_score
       FROM prediction_outcomes
       GROUP BY kind`
    );

    res.json({
      success: true,
      results: result.rows
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/api/sources", (req, res) => {
  res.json({
    success: true,
    sources: {
      pitchApi: {
        configured: Boolean(process.env.PITCHAPI_API_KEY),
        role: "Primary live data source"
      },
      goalApi: {
        configured: Boolean(process.env.GOAL_API_KEY),
        role: "Secondary source; fixture fallback not yet verified"
      }
    },
    status: state.sourceStatus || {}
  });
});

// ----------------
// DASHBOARD
// ----------------

app.get("/dashboard", (req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial,sans-serif;background:#101827;color:#fff;margin:0;padding:20px}
h1{color:#55df8a}
.card{background:#1d293b;padding:15px;border-radius:12px;margin:12px 0}
.match{border-bottom:1px solid #39465a;padding:12px 0}
.green{color:#55df8a}.red{color:#ff6666}
.small{color:#aab7ca;font-size:13px}
.bar{height:9px;background:#39465a;border-radius:8px;overflow:hidden;margin:5px 0}
.fill{height:100%;background:#55df8a}
</style>
</head>
<body>
<h1>GOAL RADAR</h1>
<div class="card" id="status">Sunucu kontrol ediliyor...</div>
<div id="matches"></div>
<script>
async function refresh(){
 try{
  const [h,m]=await Promise.all([
   fetch('/health').then(r=>r.json()),
   fetch('/api/matches').then(r=>r.json())
  ]);
  document.getElementById('status').innerHTML=
   '<b>Sunucu aktif</b><br>'+
   'Toplam maç: '+h.matches+'<br>'+
   'Canlı maç: '+h.live+'<br>'+
   'Veritabanı: '+(h.database?'Bağlı':'Bağlı değil');

  document.getElementById('matches').innerHTML=
   (m.matches||[]).map(x=>{
    const a=x.analysis||{};
    const f=a.firstHalf;
    const r=a.remainingMatch;
    function prediction(p){
     if(!p)return '<div class="small">İstatistik bekleniyor</div>';
     return '<div class="green">OLUR '+p.olur+'%</div>'+
      '<div class="bar"><div class="fill" style="width:'+p.olur+'%"></div></div>'+
      '<div class="red">OLMAZ '+p.olmaz+'%</div>';
    }
    return '<div class="card"><b>'+
     (x.homeTeam||'Ev sahibi')+' - '+(x.awayTeam||'Deplasman')+
     '</b><div class="small">'+(x.minute||0)+"' | "+
     (x.homeScore??0)+'-'+(x.awayScore??0)+'</div>'+
     '<p>İlk yarı gol tahmini</p>'+prediction(f)+
     '<p>Kalan maç gol tahmini</p>'+prediction(r)+'</div>';
   }).join('');
 }catch(e){
  document.getElementById('status').textContent='Veri alınamadı: '+e.message;
 }
}
refresh();
setInterval(refresh,30000);
</script>
</body>
</html>`);
});

// ----------------
// SCHEDULER
// ----------------

let schedulerStarted = false;

function startScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;

  const refreshMatches = async () => {
    try {
      state.refreshing = true;
      await loadFixtures();
      state.lastRefreshAt = new Date().toISOString();
      state.lastRefreshError = null;
    } catch (error) {
      state.lastRefreshError = error.message;
      console.error("Maç yenileme hatası:", error.message);
    } finally {
      state.refreshing = false;
    }
  };

  // İlk maç listesini hemen yükle.
  refreshMatches();

  // Maç listesi 2 dakikada bir yenilenir.
  setInterval(refreshMatches, 120000);

  // Canlı maç istatistikleri sırayla kontrol edilir.
  setInterval(() => {
    liveWorker().catch(error =>
      console.error("Canlı işçi hatası:", error.message)
    );
  }, 10000);

  // Biten maçların tahminleri sonuçlandırılır.
  setInterval(async () => {
    for (const match of state.matches.values()) {
      if (isFinishedMatch(match)) {
        await settlePredictionsForMatch({
          ...match,
          is_finished: true
        });
      }
    }
  }, 60000);

  // GoalAPI şimdilik anahtar/servis kontrolü içindir.
  if (typeof checkGoalApi === "function") {
    checkGoalApi().catch(error =>
      console.error("GoalAPI kontrol hatası:", error.message)
    );

    setInterval(() => {
      checkGoalApi().catch(error =>
        console.error("GoalAPI kontrol hatası:", error.message)
      );
    }, 1800000);
  }
}

// ----------------
// SERVER START
// ----------------

async function startServer() {
  try {
    await initDatabase();

    const PORT = Number(process.env.PORT || 10000);

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
      startScheduler();
    });
  } catch (error) {
    console.error("Sunucu başlatılamadı:", error);
    process.exit(1);
  }
}

startServer();
