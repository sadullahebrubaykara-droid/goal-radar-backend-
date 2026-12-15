
function getMatchDates() {
  const dates = new Set();
  const now = new Date();

  for (let offset = -1; offset <= 2; offset++) {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() + offset);
    dates.add(date.toISOString().slice(0, 10));
  }

  return [...dates];
}

function normalizeStatus(status) {
  const value = String(status || "")
    .toLowerCase()
    .trim()
    .replace(/[_-]/g, " ");

  if (
    /half time|halftime|break|ht/.test(value)
  ) return "halftime";

  if (
    /finished|full time|fulltime|ended|complete|after penalty|aet|ft/.test(value)
  ) return "finished";

  if (
    /live|started|in play|inplay|playing|first half|second half|1h|2h|extra time|overtime/.test(value)
  ) return "live";

  if (
    /not started|scheduled|fixture|pending|upcoming|timed|ns/.test(value)
  ) return "scheduled";

  return "scheduled";
}

async function loadPitchMatches() {
  const dates = getMatchDates();

  const results = await Promise.all(
    dates.map(async date => {
      const payload = await pitchGet(
        `/v1/date/${date}?status=all`
      );

      const matches =
        payload?.data?.matches ??
        payload?.matches ??
        payload?.data;

      if (!Array.isArray(matches)) {
        throw new Error(
          `PitchAPI beklenmeyen yanıt formatı: ${date}`
        );
      }

      return matches;
    })
  );

  return results
    .flat()
    .map(item => normalizeMatch(item, "pitchapi"))
    .filter(Boolean);
}

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? number
    : null;
}

// Tahmin için kullanılacak canlı istatistikleri alır.
// Bu alanlar normalizeMatch tarafından bu isimlerle hazırlanmalıdır.
function getLivePredictionStats(match) {
  const stats = match?.stats || {};

  return {
    shots: safeNumber(stats.shots),
    shotsOnTarget: safeNumber(stats.shotsOnTarget),
    corners: safeNumber(stats.corners),
    dangerousAttacks: safeNumber(stats.dangerousAttacks),
    attacks: safeNumber(stats.attacks)
  };
}

function calculateGoalProbability(match, endMinute) {
  const status = normalizeStatus(match.status);
  const minute = safeNumber(match.minute);

  if (
    status === "finished" ||
    status === "scheduled" ||
    minute === null ||
    minute >= endMinute
  ) {
    return null;
  }

  const remainingMinutes = endMinute - minute;

  if (remainingMinutes <= 0) return null;

  const stats = getLivePredictionStats(match);

  const available = Object.values(stats)
    .filter(value => value !== null).length;

  // Yeterli canlı veri yoksa tahmin üretme.
  if (
    available < 2 ||
    (stats.shots === null &&
     stats.shotsOnTarget === null &&
     stats.dangerousAttacks === null)
  ) {
    return null;
  }

  const shots = stats.shots ?? 0;
  const shotsOnTarget = stats.shotsOnTarget ?? 0;
  const corners = stats.corners ?? 0;
  const dangerousAttacks = stats.dangerousAttacks ?? 0;
  const attacks = stats.attacks ?? 0;

  // Maçın şu ana kadarki hücum yoğunluğu.
  const elapsedMinutes = Math.max(minute, 1);

  const shotRate = shots / elapsedMinutes;
  const targetRate = shotsOnTarget / elapsedMinutes;
  const cornerRate = corners / elapsedMinutes;
  const dangerousRate = dangerousAttacks / elapsedMinutes;
  const attackRate = attacks / elapsedMinutes;

  // Canlı baskı göstergesi.
  const pressure =
    shotRate * 0.30 +
    targetRate * 0.90 +
    cornerRate * 0.35 +
    dangerousRate * 0.012 +
    attackRate * 0.002;

  // Başlangıç yoğunluğu; kalibrasyon verileriyle
  // üçüncü parçada geliştirilecek.
  const intensity = Math.max(
    0.001,
    Math.min(0.12, 0.008 + pressure * 0.018)
  );

  // Şu andan hedef dakikaya kadar yeni gol olasılığı.
  const probability =
    1 - Math.exp(-intensity * remainingMinutes);

  const yes = Math.round(
    Math.max(0, Math.min(1, probability)) * 100
  );

  return {
    olur: yes,
    olmaz: 100 - yes,
    remainingMinutes,
    dataAvailable: true
  };
}

function buildMatchPredictions(match) {
  const status = normalizeStatus(match.status);
  const minute = safeNumber(match.minute);

  if (
    status === "finished" ||
    status === "scheduled" ||
    minute === null
  ) {
    return {
      firstHalf: null,
      remainingMatch: null
    };
  }

  // Devre arasında ilk yarı tahmini kapanır.
  const firstHalf =
    status === "halftime" || minute >= 45
      ? null
      : calculateGoalProbability(
          match,
          Number(match.halfEndMinute) || 45
        );

  // Maçın kalanında yeni gol ihtimali devam eder.
  const remainingMatch =
    calculateGoalProbability(
      match,
      Number(match.fullTimeMinute) || 90
    );

  return {
    firstHalf,
    remainingMatch
  };
}

async function createPredictionTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS prediction_snapshots (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      source TEXT,
      minute INTEGER NOT NULL,
      home_score INTEGER,
      away_score INTEGER,
      first_half_yes INTEGER,
      first_half_no INTEGER,
      remaining_yes INTEGER,
      remaining_no INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_prediction_match
    ON prediction_snapshots(match_id);

    CREATE TABLE IF NOT EXISTS prediction_results (
      id BIGSERIAL PRIMARY KEY,
      snapshot_id BIGINT UNIQUE
        REFERENCES prediction_snapshots(id),
      first_half_actual BOOLEAN,
      remaining_actual BOOLEAN,
      first_half_brier NUMERIC,
      remaining_brier NUMERIC,
      evaluated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

async function savePredictionSnapshot(match) {
  const predictions = buildMatchPredictions(match);
  const minute = safeNumber(match.minute);

  if (minute === null) return;

  if (
    !predictions.firstHalf &&
    !predictions.remainingMatch
  ) return;

  await pool.query(
    `INSERT INTO prediction_snapshots (
      match_id, source, minute,
      home_score, away_score,
      first_half_yes, first_half_no,
      remaining_yes, remaining_no
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      String(match.id),
      match.source || null,
      minute,
      safeNumber(match.homeScore),
      safeNumber(match.awayScore),
      predictions.firstHalf?.olur ?? null,
      predictions.firstHalf?.olmaz ?? null,
      predictions.remainingMatch?.olur ?? null,
      predictions.remainingMatch?.olmaz ?? null
    ]
  );
}

function calculateBrierScore(probability, actual) {
  if (
    probability === null ||
    probability === undefined ||
    typeof actual !== "boolean"
  ) return null;

  const predicted = probability / 100;
  return Number(
    Math.pow(predicted - (actual ? 1 : 0), 2).toFixed(5)
  );
}

async function evaluatePrediction(
  snapshotId,
  firstHalfActual,
  remainingActual
) {
  const result = await pool.query(
    `SELECT * FROM prediction_snapshots
     WHERE id = $1`,
    [snapshotId]
  );

  if (!result.rows.length) return null;

  const snapshot = result.rows[0];

  const firstBrier = calculateBrierScore(
    snapshot.first_half_yes,
    firstHalfActual
  );

  const remainingBrier = calculateBrierScore(
    snapshot.remaining_yes,
    remainingActual
  );

  await pool.query(
    `INSERT INTO prediction_results (
      snapshot_id,
      first_half_actual,
      remaining_actual,
      first_half_brier,
      remaining_brier
    ) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (snapshot_id) DO NOTHING`,
    [
      snapshotId,
      firstHalfActual,
      remainingActual,
      firstBrier,
      remainingBrier
    ]
  );

  return {
    firstHalfBrier: firstBrier,
    remainingBrier
  };
}

async function getPredictionCalibration() {
  const result = await pool.query(`
    SELECT
      COUNT(*) AS evaluated_predictions,
      ROUND(AVG(first_half_brier)::numeric, 4)
        AS first_half_brier,
      ROUND(AVG(remaining_brier)::numeric, 4)
        AS remaining_brier
    FROM prediction_results
  `);

  return result.rows[0];
}
const REFRESH_INTERVAL = 2 * 60 * 1000;

let refreshRunning = false;
let lastRefreshAt = null;
let lastRefreshError = null;

// Maç listesini ve tahminleri yeniler.
async function refreshGoalRadar() {
  if (refreshRunning) return;

  refreshRunning = true;

  try {
    const matches = await loadPitchMatches();

    const activeMatches = matches.filter(match => {
      const status = normalizeStatus(match.status);

      return status === "live" ||
             status === "halftime";
    });

    // Her canlı maçın tahminini kaydet.
    for (const match of activeMatches) {
      try {
        await savePredictionSnapshot(match);
      } catch (error) {
        console.error(
          "Tahmin kayıt hatası:",
          match.id,
          error.message
        );
      }
    }

    lastRefreshAt = new Date().toISOString();
    lastRefreshError = null;

    console.log(
      `Goal Radar yenilendi: ${matches.length} maç, ${activeMatches.length} canlı`
    );

    return matches;
  } catch (error) {
    lastRefreshError = error.message;

    console.error(
      "Goal Radar yenileme hatası:",
      error.message
    );
  } finally {
    refreshRunning = false;
  }
}

// Sistem durumunu gösterir.
app.get("/api/system/status", (req, res) => {
  res.json({
    success: true,
    service: "Goal Radar",
    version: "4.0",
    refreshInterval: REFRESH_INTERVAL,
    refreshRunning,
    lastRefreshAt,
    lastRefreshError,
    databaseConfigured: Boolean(pool)
  });
});

// Tekrar yenileme komutu.
app.post("/api/system/refresh", async (req, res) => {
  if (refreshRunning) {
    return res.status(409).json({
      success: false,
      message: "Yenileme zaten devam ediyor."
    });
  }

  const matches = await refreshGoalRadar();

  res.json({
    success: !lastRefreshError,
    total: Array.isArray(matches)
      ? matches.length
      : 0,
    lastRefreshAt,
    error: lastRefreshError
  });
});

// Otomatik yenileme.
async function startGoalRadarRefresh() {
  await refreshGoalRadar();

  setInterval(() => {
    refreshGoalRadar();
  }, REFRESH_INTERVAL);
}
async function getPredictionQualityReport() {
  const result = await pool.query(`
    SELECT
      COUNT(*) AS total_evaluated,

      ROUND(
        AVG(first_half_brier)::numeric,
        4
      ) AS first_half_brier,

      ROUND(
        AVG(remaining_brier)::numeric,
        4
      ) AS remaining_brier,

      COUNT(*) FILTER (
        WHERE first_half_actual = TRUE
      ) AS first_half_goal_yes,

      COUNT(*) FILTER (
        WHERE first_half_actual = FALSE
      ) AS first_half_goal_no,

      COUNT(*) FILTER (
        WHERE remaining_actual = TRUE
      ) AS remaining_goal_yes,

      COUNT(*) FILTER (
        WHERE remaining_actual = FALSE
      ) AS remaining_goal_no

    FROM prediction_results
  `);

  return result.rows[0];
}

async function getMinutePerformance() {
  const result = await pool.query(`
    SELECT
      CASE
        WHEN minute < 15 THEN '0-14'
        WHEN minute < 30 THEN '15-29'
        WHEN minute < 45 THEN '30-44'
        WHEN minute < 60 THEN '45-59'
        WHEN minute < 75 THEN '60-74'
        ELSE '75-90+'
      END AS minute_range,

      COUNT(*) AS prediction_count,

      ROUND(
        AVG(first_half_brier)::numeric,
        4
      ) AS first_half_brier,

      ROUND(
        AVG(remaining_brier)::numeric,
        4
      ) AS remaining_brier

    FROM prediction_snapshots p
    LEFT JOIN prediction_results r
      ON r.snapshot_id = p.id

    WHERE r.id IS NOT NULL
    GROUP BY minute_range
    ORDER BY MIN(p.minute)
  `);

  return result.rows;
}

async function getLeaguePerformance() {
  const result = await pool.query(`
    SELECT
      p.source,
      COUNT(*) AS evaluated_count,

      ROUND(
        AVG(r.first_half_brier)::numeric,
        4
      ) AS first_half_brier,

      ROUND(
        AVG(r.remaining_brier)::numeric,
        4
      ) AS remaining_brier

    FROM prediction_snapshots p
    INNER JOIN prediction_results r
      ON r.snapshot_id = p.id

    GROUP BY p.source
    ORDER BY evaluated_count DESC
  `);

  return result.rows;
}
const crypto = require("crypto");

async function createUserSystemTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS user_favorites (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
      item_type TEXT NOT NULL,
      item_value TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, item_type, item_value)
    );

    CREATE TABLE IF NOT EXISTS notification_devices (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
      device_token TEXT UNIQUE NOT NULL,
      platform TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS user_feedback (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      message TEXT NOT NULL,
      category TEXT DEFAULT 'general',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

// Şifreyi düz metin saklamadan hash üretir.
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");

  const hash = crypto.scryptSync(
    password,
    salt,
    64
  ).toString("hex");

  return `${salt}:${hash}`;
}

// Şifre doğrulama.
function verifyPassword(password, stored) {
  const [salt, originalHash] = stored.split(":");

  const hash = crypto.scryptSync(
    password,
    salt,
    64
  );

  const original = Buffer.from(originalHash, "hex");

  return original.length === hash.length &&
    crypto.timingSafeEqual(hash, original);
}
async function createAdminTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_logs (
      id BIGSERIAL PRIMARY KEY,
      action TEXT NOT NULL,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS system_logs (
      id BIGSERIAL PRIMARY KEY,
      level TEXT NOT NULL,
      source TEXT,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

async function saveSystemLog(
  level,
  source,
  message
) {
  await pool.query(
    `INSERT INTO system_logs
      (level, source, message)
     VALUES ($1, $2, $3)`,
    [level, source, String(message).slice(0, 2000)]
  );
}

async function saveAdminLog(action, details = {}) {
  await pool.query(
    `INSERT INTO admin_logs
      (action, details)
     VALUES ($1, $2::jsonb)`,
    [action, JSON.stringify(details)]
  );
}

async function getSystemLog(limit = 100) {
  const safeLimit = Math.max(
    1,
    Math.min(500, Number(limit) || 100)
  );

  const result = await pool.query(
    `SELECT * FROM system_logs
     ORDER BY created_at DESC
     LIMIT $1`,
    [safeLimit]
  );

  return result.rows;
}
function createMatchAnalysis(match) {
  const predictions = buildMatchPredictions(match);
  const stats = getLivePredictionStats(match);

  const minute = Number(match.minute) || 0;
  const home = match.homeTeam || "Ev sahibi";
  const away = match.awayTeam || "Deplasman";
  const homeScore = Number(match.homeScore) || 0;
  const awayScore = Number(match.awayScore) || 0;

  const firstHalf = predictions.firstHalf;
  const remaining = predictions.remainingMatch;

  const availableStats = Object.entries(stats)
    .filter(([, value]) => value !== null);

  return {
    match: `${home} - ${away}`,
    score: `${homeScore}-${awayScore}`,
    minute,

    statistics: Object.fromEntries(availableStats),

    predictions: {
      firstHalf: firstHalf
        ? {
            olur: firstHalf.olur,
            olmaz: firstHalf.olmaz
          }
        : null,

      remainingMatch: remaining
        ? {
            olur: remaining.olur,
            olmaz: remaining.olmaz
          }
        : null
    },

    explanation: [
      `Maçın mevcut dakikası: ${minute}`,
      `Mevcut skor: ${homeScore}-${awayScore}`,
      firstHalf
        ? `İlk yarıda kalan sürede yeni gol ihtimali: %${firstHalf.olur}`
        : "İlk yarı tahmini şu anda aktif değil.",
      remaining
        ? `Maçın kalanında yeni gol ihtimali: %${remaining.olur}`
        : "Maçın kalan süresi için yeterli tahmin verisi yok."
    ],

    dataQuality:
      availableStats.length >= 3
        ? "İstatistik verisi mevcut"
        : "İstatistik verisi sınırlı"
  };
}
async function createModelVersionTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS prediction_models (
      id BIGSERIAL PRIMARY KEY,
      model_name TEXT NOT NULL,
      version TEXT NOT NULL,
      description TEXT,
      brier_score NUMERIC,
      evaluated_count INTEGER DEFAULT 0,
      active BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(model_name, version)
    );
  `);
}

async function registerPredictionModel(
  name,
  version,
  description
) {
  await pool.query(
    `INSERT INTO prediction_models
      (model_name, version, description)
     VALUES ($1, $2, $3)
     ON CONFLICT (model_name, version)
     DO UPDATE SET description = EXCLUDED.description`,
    [name, version, description]
  );
}

async function getPredictionModels() {
  const result = await pool.query(`
    SELECT *
    FROM prediction_models
    ORDER BY created_at DESC
  `);

  return result.rows;
}

async function activatePredictionModel(id) {
  await pool.query("BEGIN");

  try {
    await pool.query(
      `UPDATE prediction_models
       SET active = FALSE`
    );

    await pool.query(
      `UPDATE prediction_models
       SET active = TRUE
       WHERE id = $1`,
      [id]
    );

    await pool.query("COMMIT");
  } catch (error) {
    await pool.query("ROLLBACK");
    throw error;
  }
}
function calculatePressureLevel(match) {
  const stats = getLivePredictionStats(match);

  const shots = stats.shots ?? 0;
  const shotsOnTarget = stats.shotsOnTarget ?? 0;
  const corners = stats.corners ?? 0;
  const dangerousAttacks = stats.dangerousAttacks ?? 0;

  const available = Object.values(stats)
    .filter(value => value !== null).length;

  if (available < 3) {
    return {
      available: false,
      level: "insufficient",
      score: null
    };
  }

  const score =
    shots * 1.5 +
    shotsOnTarget * 3 +
    corners * 1.2 +
    dangerousAttacks * 0.15;

  let level = "low";

  if (score >= 35) level = "high";
  else if (score >= 18) level = "medium";

  return {
    available: true,
    level,
    score: Math.round(score)
  };
}

function buildEarlyWarning(match) {
  const pressure = calculatePressureLevel(match);
  const predictions = buildMatchPredictions(match);

  if (!pressure.available) {
    return {
      alert: false,
      reason: "İstatistik yetersiz"
    };
  }

  const remaining = predictions.remainingMatch;

  if (!remaining) {
    return {
      alert: false,
      reason: "Aktif maç tahmini yok"
    };
  }

  const alert =
    pressure.level === "high" &&
    remaining.olur >= 65;

  return {
    alert,
    pressure: pressure.level,
    goalProbability: remaining.olur,
    reason: alert
      ? "Yüksek hücum baskısı ve gol olasılığı"
      : "Erken uyarı eşiği karşılanmadı"
  };
}
async function createReliabilityTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS api_health_logs (
      id BIGSERIAL PRIMARY KEY,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT,
      checked_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS system_recovery_logs (
      id BIGSERIAL PRIMARY KEY,
      event TEXT NOT NULL,
      details JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_api_health_source
      ON api_health_logs(source, checked_at DESC);
  `);
}

async function recordApiHealth(source, status, error = null) {
  await pool.query(
    `INSERT INTO api_health_logs
      (source, status, error_message)
     VALUES ($1, $2, $3)`,
    [source, status, error]
  );
}

async function recordRecoveryEvent(event, details = {}) {
  await pool.query(
    `INSERT INTO system_recovery_logs
      (event, details)
     VALUES ($1, $2::jsonb)`,
    [event, JSON.stringify(details)]
  );
}
async function getApiHealthReport() {
  const result = await pool.query(`
    SELECT DISTINCT ON (source)
      source,
      status,
      error_message,
      checked_at
    FROM api_health_logs
    ORDER BY source, checked_at DESC
  `);

  return result.rows;
}

app.get("/api/system/api-health", async (req, res) => {
  try {
    const sources = await getApiHealthReport();

    res.json({
      success: true,
      sources
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "API sağlık raporu alınamadı."
    });
  }
});
async function retryOperation(
  operation,
  attempts = 3,
  delayMs = 1500
) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      await recordRecoveryEvent(
        "api_retry",
        {
          attempt,
          error: error.message
        }
      );

      if (attempt < attempts) {
        await new Promise(resolve =>
          setTimeout(resolve, delayMs * attempt)
        );
      }
    }
  }

  throw lastError;
}
app.get("/api/system/health", async (req, res) => {
  let database = "ok";

  try {
    await pool.query("SELECT 1");
  } catch (error) {
    database = "error";
  }

  const healthy = database === "ok";

  res.status(healthy ? 200 : 503).json({
    success: healthy,
    service: "Goal Radar",
    database,
    timestamp: new Date().toISOString(),
    refreshRunning
  });
});
function getDataTimestamp(match) {
  const value =
    match.updatedAt ||
    match.lastUpdated ||
    match.timestamp;

  const time = Date.parse(value);

  return Number.isFinite(time) ? time : 0;
}

function isFreshMatch(match, maxAgeMs = 180000) {
  const timestamp = getDataTimestamp(match);

  if (!timestamp) return false;

  return Date.now() - timestamp <= maxAgeMs;
}

function getMatchIdentity(match) {
  const home = String(match.homeTeam || "")
    .toLowerCase().trim();

  const away = String(match.awayTeam || "")
    .toLowerCase().trim();

  const kickoff = String(match.kickoff || "")
    .slice(0, 10);

  return `${home}|${away}|${kickoff}`;
    }
/* =====================================================
   GOAL RADAR — BÖLÜM 13–17
   Güven seviyesi, maç doğrulama, başarı ölçümü,
   API koruması ve yedekleme
===================================================== */

/* -----------------------------
   13. TAHMİN GÜVEN SEVİYESİ
----------------------------- */

function calculatePredictionConfidence(match) {
  const stats = match.stats || {};

  const requiredStats = [
    "homeShots",
    "awayShots",
    "homeShotsOnTarget",
    "awayShotsOnTarget",
    "homeCorners",
    "awayCorners"
  ];

  const available = requiredStats.filter(key =>
    Number.isFinite(Number(stats[key]))
  ).length;

  const completeness =
    available / requiredStats.length;

  const hasScore =
    Number.isFinite(Number(match.homeScore)) &&
    Number.isFinite(Number(match.awayScore));

  const hasMinute =
    Number.isFinite(Number(match.minute));

  const scoreQuality = hasScore ? 1 : 0;
  const minuteQuality = hasMinute ? 1 : 0;

  const confidence = Math.round(
    (
      completeness * 0.70 +
      scoreQuality * 0.15 +
      minuteQuality * 0.15
    ) * 100
  );

  return {
    confidence,
    level:
      confidence >= 80 ? "yüksek" :
      confidence >= 55 ? "orta" :
      "düşük",
    sufficient: confidence >= 55
  };
}

/* -----------------------------
   14. MAÇ DAKİKASI VE SKOR
   DOĞRULAMASI
----------------------------- */

const matchStateCache = new Map();

function validateMatchUpdate(match) {
  const id = String(match.id || "");

  if (!id) {
    return {
      valid: false,
      reason: "Maç kimliği eksik"
    };
  }

  const minute = Number(match.minute);
  const homeScore = Number(match.homeScore);
  const awayScore = Number(match.awayScore);

  if (
    !Number.isFinite(homeScore) ||
    !Number.isFinite(awayScore) ||
    homeScore < 0 ||
    awayScore < 0
  ) {
    return {
      valid: false,
      reason: "Geçersiz skor"
    };
  }

  if (
    !Number.isFinite(minute) ||
    minute < 0 ||
    minute > 150
  ) {
    return {
      valid: false,
      reason: "Geçersiz maç dakikası"
    };
  }

  const previous = matchStateCache.get(id);

  if (previous) {
    if (
      minute < previous.minute &&
      match.status !== "halftime"
    ) {
      return {
        valid: false,
        reason: "Maç dakikası geriye gitti"
      };
    }

    if (
      homeScore < previous.homeScore ||
      awayScore < previous.awayScore
    ) {
      return {
        valid: false,
        reason: "Skor geriye gitti"
      };
    }
  }

  matchStateCache.set(id, {
    minute,
    homeScore,
    awayScore
  });

  return {
    valid: true,
    reason: null
  };
}

/* -----------------------------
   15. TAHMİN BAŞARI ÖLÇÜMÜ
----------------------------- */

// Tahminler veritabanında saklanmalıdır.
// pool mevcut PostgreSQL bağlantısıdır.

async function savePredictionSnapshot(match, prediction) {
  if (!pool) return;

  await pool.query(`
    INSERT INTO prediction_history
    (
      match_id,
      minute,
      home_score,
      away_score,
      first_half_probability,
      remaining_probability,
      created_at
    )
    VALUES ($1,$2,$3,$4,$5,$6,NOW())
  `, [
    String(match.id),
    Number(match.minute),
    Number(match.homeScore),
    Number(match.awayScore),
    prediction.firstHalf?.yes ?? null,
    prediction.remaining?.yes ?? null
  ]);
}

async function getPredictionPerformance(days = 30) {
  if (!pool) {
    throw new Error("Veritabanı bağlantısı yok");
  }

  const result = await pool.query(`
    SELECT
      COUNT(*) AS total,
      AVG(
        POWER(
          first_half_probability / 100.0 -
          first_half_actual,
          2
        )
      ) AS first_half_brier,
      AVG(
        POWER(
          remaining_probability / 100.0 -
          remaining_actual,
          2
        )
      ) AS remaining_brier
    FROM prediction_history
    WHERE evaluated_at IS NOT NULL
      AND created_at >= NOW() - ($1 * INTERVAL '1 day')
  `, [days]);

  return result.rows[0];
}

/* -----------------------------
   16. API KOTA VE HATA KORUMASI
----------------------------- */

const apiHealth = new Map();

function recordApiResult(source, success, statusCode) {
  const previous = apiHealth.get(source) || {
    errors: 0,
    successes: 0,
    rateLimitedUntil: 0,
    lastError: null
  };

  if (success) {
    previous.successes++;
    previous.lastError = null;
  } else {
    previous.errors++;
    previous.lastError = statusCode || "unknown";

    if (Number(statusCode) === 429) {
      previous.rateLimitedUntil =
        Date.now() + 5 * 60 * 1000;
    }
  }

  apiHealth.set(source, previous);
}

function canCallApi(source) {
  const state = apiHealth.get(source);

  if (!state) return true;

  return Date.now() >= state.rateLimitedUntil;
}

function getApiHealth() {
  return Object.fromEntries(apiHealth);
}

/* -----------------------------
   17. YEDEKLEME VE KURTARMA
----------------------------- */

// Tahmin geçmişi ve maç kayıtları PostgreSQL'de
// tutulur. Sunucu yeniden başladığında kaybolmaz.

async function createGoalRadarBackup() {
  if (!pool) {
    throw new Error("Veritabanı bağlantısı yok");
  }

  const predictions = await pool.query(`
    SELECT *
    FROM prediction_history
    ORDER BY created_at DESC
    LIMIT 10000
  `);

  const backup = {
    version: 1,
    createdAt: new Date().toISOString(),
    predictions: predictions.rows
  };

  return backup;
}

async function restoreGoalRadarBackup(backup) {
  if (!pool) {
    throw new Error("Veritabanı bağlantısı yok");
  }

  if (
    !backup ||
    backup.version !== 1 ||
    !Array.isArray(backup.predictions)
  ) {
    throw new Error("Yedek dosyası geçersiz");
  }

  for (const item of backup.predictions) {
    await pool.query(`
      INSERT INTO prediction_history
      (
        match_id,
        minute,
        home_score,
        away_score,
        first_half_probability,
        remaining_probability,
        created_at
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT DO NOTHING
    `, [
      item.match_id,
      item.minute,
      item.home_score,
      item.away_score,
      item.first_half_probability,
      item.remaining_probability,
      item.created_at
    ]);
  }

  return {
    success: true,
    restored: backup.predictions.length
  };
}

/* -----------------------------
   13–17 SAĞLIK RAPORU
----------------------------- */

function getSystemQualityStatus() {
  return {
    confidence: "enabled",
    matchValidation: "enabled",
    predictionMeasurement: "database_required",
    apiProtection: "enabled",
    backup: "database_required",
    apiSources: getApiHealth()
  };
    }
      
