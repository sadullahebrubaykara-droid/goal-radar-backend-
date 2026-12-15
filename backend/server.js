
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);
const TZ = process.env.APP_TIMEZONE || 'Europe/Istanbul';
const REFRESH_MS = Math.max(60000, Number(process.env.REFRESH_MS || 120000));
const GOAL_KEY = process.env.GOAL_API_KEY || '';
const SPORT_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';
const MIN_TRAINING_SAMPLES = 25;

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

let matches = [];
let lastRefreshAt = null;
let lastRefreshError = null;
let refreshing = false;
let lastRefreshDuration = 0;

const cache = new Map();

function nowIso() {
  return new Date().toISOString();
}

function dateInTZ(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function unwrap(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.response)) return payload.response;
  if (Array.isArray(payload?.matches)) return payload.matches;
  if (Array.isArray(payload?.fixtures)) return payload.fixtures;
  return [];
}

function first(...values) {
  return values.find(v => v !== undefined && v !== null && v !== '');
}

function statusOf(m) {
  return String(first(m.matchStatus, m.status, m.fixture?.status?.short, '')).toUpperCase();
}

function isFinished(m) {
  const s = statusOf(m);
  return ['FT', 'AET', 'PEN', 'FINISHED', 'FULL_TIME', 'AFTER_EXTRA_TIME'].includes(s);
}

function isLive(m) {
  const s = statusOf(m);
  const p = String(m.matchPeriod || '').toUpperCase();
  return !isFinished(m) && (
    ['LIVE', '1H', '2H', 'HT', 'ET', 'P', 'IN_PLAY'].includes(s) ||
    ['FIRST_HALF', 'SECOND_HALF', 'HALF_TIME', 'EXTRA_TIME', 'PENALTIES'].includes(p) ||
    m.is_live === true
  );
}

function minuteOf(m) {
  const raw = first(m.matchElapsed, m.minute, m.elapsed, m.time?.elapsed, 0);
  return Math.max(0, safeNumber(raw));
}

function periodOf(m) {
  const p = String(first(m.matchPeriod, m.period, '')).toUpperCase();
  if (p.includes('FIRST') || p === '1H') return 'FIRST_HALF';
  if (p.includes('SECOND') || p === '2H') return 'SECOND_HALF';
  if (p.includes('EXTRA')) return 'EXTRA_TIME';
  if (p.includes('HALF_TIME') || p === 'HT') return 'HALF_TIME';
  return p || 'UNKNOWN';
}

function normalizeGoal(m) {
  const id = String(first(m.id, m.fixture?.id, ''));
  if (!id) return null;

  const home = first(m.homeTeamName, m.homeTeam?.name, m.teams?.home?.name, 'Ev sahibi');
  const away = first(m.awayTeamName, m.awayTeam?.name, m.teams?.away?.name, 'Deplasman');

  return {
    id: `goal_${id}`,
    providerIds: { goalApi: id },
    source: 'goal-api',
    league: first(m.competitionName, m.leagueName, m.league?.name, 'Bilinmeyen lig'),
    leagueId: first(m.competitionId, m.leagueId, m.league?.id, null),
    country: first(m.countryName, m.country, m.league?.country, ''),
    homeTeam: home,
    awayTeam: away,
    homeTeamId: first(m.homeTeamId, m.homeTeam?.id, null),
    awayTeamId: first(m.awayTeamId, m.awayTeam?.id, null),
    homeLogo: first(m.homeTeamLogo, m.homeTeam?.logo, m.teams?.home?.logo, ''),
    awayLogo: first(m.awayTeamLogo, m.awayTeam?.logo, m.teams?.away?.logo, ''),
    kickoffUtc: first(m.kickoffUtc, m.date, m.fixture?.date, null),
    minute: minuteOf(m),
    extraMinute: safeNumber(first(m.matchExtra, m.extraMinute, 0)),
    period: periodOf(m),
    status: statusOf(m),
    is_live: isLive(m),
    is_finished: isFinished(m),
    homeScore: safeNumber(first(m.homeTeamScore, m.homeScore, m.goals?.home, 0)),
    awayScore: safeNumber(first(m.awayTeamScore, m.awayScore, m.goals?.away, 0)),
    events: [],
    statistics: null,
    analysis: null,
    updatedAt: nowIso()
  };
}

function normalizeSport(m) {
  const id = String(first(m.id, m.fixture?.id, ''));
  if (!id) return null;

  return {
    id: `sport_${id}`,
    providerIds: { sportApi: id },
    source: 'sport-api',
    league: first(m.league?.name, m.leagueName, 'Bilinmeyen lig'),
    leagueId: first(m.league?.id, m.leagueId, null),
    country: first(m.country, m.league?.country, ''),
    homeTeam: first(m.homeTeam?.name, m.teams?.home?.name, m.homeTeamName, 'Ev sahibi'),
    awayTeam: first(m.awayTeam?.name, m.teams?.away?.name, m.awayTeamName, 'Deplasman'),
    homeTeamId: first(m.homeTeam?.id, m.teams?.home?.id, null),
    awayTeamId: first(m.awayTeam?.id, m.teams?.away?.id, null),
    homeLogo: first(m.homeTeam?.logo, m.teams?.home?.logo, ''),
    awayLogo: first(m.awayTeam?.logo, m.teams?.away?.logo, ''),
    kickoffUtc: first(m.date, m.fixture?.date, m.kickoffUtc, null),
    minute: minuteOf(m),
    extraMinute: safeNumber(first(m.extraMinute, 0)),
    period: periodOf(m),
    status: statusOf(m),
    is_live: isLive(m),
    is_finished: isFinished(m),
    homeScore: safeNumber(first(m.homeScore, m.goals?.home, m.score?.home, 0)),
    awayScore: safeNumber(first(m.awayScore, m.goals?.away, m.score?.away, 0)),
    events: [],
    statistics: null,
    analysis: null,
    updatedAt: nowIso()
  };
}

async function requestJson(url, headers = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal
    });

    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      throw new Error(`API_LIMIT_429${retry ? `_RETRY_${retry}` : ''}`);
    }

    if (!response.ok) {
      throw new Error(`HTTP_${response.status}: ${url}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoalDate(date) {
  if (!GOAL_KEY) return [];

  const url = `${GOAL_BASE}/fixtures/date/${date}?limit=100&offset=0`;
  const json = await requestJson(url, {
    Authorization: `Bearer ${GOAL_KEY}`,
    Accept: 'application/json'
  });

  return unwrap(json).map(normalizeGoal).filter(Boolean);
}

async function fetchGoalLive() {
  if (!GOAL_KEY) return [];

  const json = await requestJson(`${GOAL_BASE}/fixtures/live`, {
    Authorization: `Bearer ${GOAL_KEY}`,
    Accept: 'application/json'
  });

  return unwrap(json).map(normalizeGoal).filter(Boolean);
}

async function fetchSportDate(date) {
  if (!SPORT_KEY) return [];

  const json = await requestJson(`${SPORT_BASE}/fixtures/date/${date}`, {
    'X-Api-Key': SPORT_KEY,
    Accept: 'application/json'
  });

  return unwrap(json).map(normalizeSport).filter(Boolean);
}

function matchKey(m) {
  const h = String(m.homeTeam || '').toLowerCase().trim();
  const a = String(m.awayTeam || '').toLowerCase().trim();
  const t = m.kickoffUtc ? new Date(m.kickoffUtc).getTime() : 0;
  return `${h}|${a}|${Math.floor(t / 60000)}`;
}

function mergeMatches(primary, secondary) {
  const map = new Map();

  for (const m of primary) {
    map.set(matchKey(m), m);
  }

  for (const m of secondary) {
    const key = matchKey(m);
    const old = map.get(key);

    if (!old) {
      map.set(key, m);
      continue;
    }

    old.providerIds = { ...m.providerIds, ...old.providerIds };
    old.homeLogo ||= m.homeLogo;
    old.awayLogo ||= m.awayLogo;
    old.leagueId ||= m.leagueId;
    old.country ||= m.country;

    if (!old.is_live && m.is_live) {
      old.is_live = true;
      old.minute = m.minute;
      old.period = m.period;
      old.status = m.status;
      old.homeScore = m.homeScore;
      old.awayScore = m.awayScore;
    }
  }

  return [...map.values()];
}

async function cachedGoalDetail(id, type) {
  const key = `${type}:${id}`;
  const old = cache.get(key);

  if (old && Date.now() - old.at < 90000) return old.data;

  const data = await requestJson(`${GOAL_BASE}/fixtures/${encodeURIComponent(id)}/${type}`, {
    Authorization: `Bearer ${GOAL_KEY}`,
    Accept: 'application/json'
  });

  cache.set(key, { at: Date.now(), data });
  return data;
}

async function enrichLive(m) {
  const id = m.providerIds?.goalApi;
  if (!GOAL_KEY || !id) return m;

  try {
    const [events, stats] = await Promise.allSettled([
      cachedGoalDetail(id, 'events'),
      cachedGoalDetail(id, 'statistics')
    ]);

    if (events.status === 'fulfilled') m.events = unwrap(events.value);
    if (stats.status === 'fulfilled') {
      m.statistics = stats.value?.data ?? stats.value;
    }
  } catch (e) {
    console.warn('Canlı detay alınamadı:', m.id, e.message);
  }

  return m;
}

async function initDatabase() {
  if (!pool) {
    console.warn('DATABASE_URL yok. Veritabanı özellikleri devre dışı.');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS match_snapshots (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      league TEXT,
      period TEXT,
      minute INTEGER NOT NULL DEFAULT 0,
      home_score INTEGER NOT NULL DEFAULT 0,
      away_score INTEGER NOT NULL DEFAULT 0,
      stats JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      fulltime_goal_after BOOLEAN,
      firsthalf_goal_after BOOLEAN
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_match
      ON match_snapshots(match_id);

    CREATE INDEX IF NOT EXISTS idx_snapshots_training
      ON match_snapshots(period, minute);

    CREATE TABLE IF NOT EXISTS match_results (
      match_id TEXT PRIMARY KEY,
      league TEXT,
      home_team TEXT,
      away_team TEXT,
      home_score INTEGER,
      away_score INTEGER,
      status TEXT,
      kickoff_utc TIMESTAMPTZ,
      finished_at TIMESTAMPTZ DEFAULT NOW(),
      raw JSONB
    );
  `);
}

function trainingBucket(m) {
  const period = m.period;
  const minute = Math.floor(m.minute / 5) * 5;
  const score = m.homeScore + m.awayScore;
  return { period, minute, score };
}

async function calculatePrediction(m) {
  if (!pool || !m.is_live || m.is_finished) {
    return {
      available: false,
      reason: 'Canlı maç veya veritabanı bağlantısı yok.'
    };
  }

  const bucket = trainingBucket(m);
  const result = await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE fulltime_goal_after = TRUE)::int AS goals
    FROM match_snapshots
    WHERE period = $1
      AND minute BETWEEN $2 AND $2 + 4
      AND (home_score + away_score) = $3
      AND fulltime_goal_after IS NOT NULL
  `, [bucket.period, bucket.minute, bucket.score]);

  const total = result.rows[0]?.total || 0;
  const goals = result.rows[0]?.goals || 0;

  if (total < MIN_TRAINING_SAMPLES) {
    return {
      available: false,
      reason: 'Bu maç durumunda henüz yeterli doğrulanmış geçmiş örnek yok.',
      samples: total,
      requiredSamples: MIN_TRAINING_SAMPLES
    };
  }

  const p = Math.max(0, Math.min(1, goals / total));
  const percent = Math.round(p * 100);

  return {
    available: true,
    method: 'Benzer dakika, devre ve skor durumundaki geçmiş canlı örnekler',
    samples: total,
    goalAfter: percent,
    noGoalAfter: 100 - percent,
    confidence: total >= 100 ? 'Yüksek örnek sayısı' : 'Sınırlı örnek sayısı'
  };
}

async function saveSnapshot(m) {
  if (!pool || !m.is_live) return;

  const key = `${m.id}:${m.minute}:${m.homeScore}:${m.awayScore}:${m.period}`;
  if (cache.has(`snapshot:${key}`)) return;

  cache.set(`snapshot:${key}`, { at: Date.now(), data: true });

  await pool.query(`
    INSERT INTO match_snapshots
      (match_id, league, period, minute, home_score, away_score, stats)
    SELECT $1,$2,$3,$4,$5,$6,$7
    WHERE NOT EXISTS (
      SELECT 1 FROM match_snapshots
      WHERE match_id = $1
        AND minute = $4
        AND home_score = $5
        AND away_score = $6
        AND period = $3
        AND created_at > NOW() - INTERVAL '3 minutes'
    )
  `, [
    m.id,
    m.league,
    m.period,
    m.minute,
    m.homeScore,
    m.awayScore,
    JSON.stringify(m.statistics || {})
  ]);
}

async function saveFinished(m) {
  if (!pool || !m.is_finished) return;

  await pool.query(`
    INSERT INTO match_results
      (match_id, league, home_team, away_team, home_score,
       away_score, status, kickoff_utc, raw)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (match_id) DO UPDATE SET
      home_score = EXCLUDED.home_score,
      away_score = EXCLUDED.away_score,
      status = EXCLUDED.status,
      raw = EXCLUDED.raw,
      finished_at = NOW()
  `, [
    m.id, m.league, m.homeTeam, m.awayTeam,
    m.homeScore, m.awayScore, m.status,
    m.kickoffUtc || null, JSON.stringify(m)
  ]);

  await pool.query(`
    UPDATE match_snapshots
    SET fulltime_goal_after =
      (($1::integer + $2::integer) > (home_score + away_score))
    WHERE match_id = $3
      AND fulltime_goal_after IS NULL
  `, [m.homeScore, m.awayScore, m.id]);
}
async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;
  const started = Date.now();

  try {
    const today = dateInTZ();
    const tomorrow = dateInTZ(new Date(Date.now() + 86400000));

    const tasks = await Promise.allSettled([
      fetchGoalDate(today),
      fetchGoalDate(tomorrow),
      fetchGoalLive(),
      fetchSportDate(today),
      fetchSportDate(tomorrow)
    ]);

    const goalToday = tasks[0].status === 'fulfilled' ? tasks[0].value : [];
    const goalTomorrow = tasks[1].status === 'fulfilled' ? tasks[1].value : [];
    const goalLive = tasks[2].status === 'fulfilled' ? tasks[2].value : [];
    const sportToday = tasks[3].status === 'fulfilled' ? tasks[3].value : [];
    const sportTomorrow = tasks[4].status === 'fulfilled' ? tasks[4].value : [];

    const primary = [...goalToday, ...goalTomorrow, ...goalLive];
    const secondary = [...sportToday, ...sportTomorrow];

    if (!primary.length && !secondary.length) {
      const errors = tasks
        .filter(x => x.status === 'rejected')
        .map(x => x.reason?.message || 'Bilinmeyen hata');

      if (errors.length) throw new Error(errors.join(' | '));
    }

    let combined = mergeMatches(primary, secondary);
    const live = combined.filter(m => m.is_live && !m.is_finished);

    const enriched = await Promise.all(
      live.slice(0, 8).map(enrichLive)
    );

    const enrichedMap = new Map(enriched.map(m => [m.id, m]));
    combined = combined.map(m => enrichedMap.get(m.id) || m);

    for (const m of combined) {
      if (m.is_live) {
        await saveSnapshot(m);
        m.analysis = await calculatePrediction(m);
      }

      if (m.is_finished) {
        await saveFinished(m);
      }
    }

    matches = combined.filter(m => !m.is_finished);
    lastRefreshAt = nowIso();
    lastRefreshError = null;
    lastRefreshDuration = Date.now() - started;

    console.log(
      `Goal Radar yenilendi: ${matches.length} maç, ` +
      `${live.length} canlı, ${lastRefreshDuration} ms`
    );
  } catch (e) {
    lastRefreshError = e.message;
    console.error('Maç yenileme hatası:', e.message);
  } finally {
    refreshing = false;
  }
}

function publicMatch(m) {
  return {
    ...m,
    analysis: m.analysis || {
      available: false,
      reason: 'Tahmin verisi henüz hazır değil.'
    }
  };
}

app.get('/', (_req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'active',
    endpoints: [
      '/health',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/results',
      '/api/performance',
      '/dashboard'
    ]
  });
});

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    status: 'active',
    lastRefreshAt,
    refreshing,
    refreshDurationMs: lastRefreshDuration,
    matches: matches.length,
    live: matches.filter(m => m.is_live).length,
    database: Boolean(pool),
    sources: {
      goalApi: Boolean(GOAL_KEY),
      sportApi: Boolean(SPORT_KEY)
    },
    lastRefreshError
  });
});

app.get('/health/sportmonks', (_req, res) => {
  res.json({
    success: true,
    service: 'Goal Radar',
    database: Boolean(pool),
    goalApiConfigured: Boolean(GOAL_KEY),
    sportApiConfigured: Boolean(SPORT_KEY),
    lastRefreshAt,
    lastRefreshError
  });
});

app.get('/api/matches', (_req, res) => {
  const list = matches.map(publicMatch);
  res.json({
    success: true,
    total: list.length,
    live: list.filter(m => m.is_live).length,
    matches: list,
    updatedAt: lastRefreshAt
  });
});

app.get('/api/matches/today', (_req, res) => {
  const today = dateInTZ();
  const list = matches.filter(m =>
    m.kickoffUtc && dateInTZ(new Date(m.kickoffUtc)) === today
  ).map(publicMatch);

  res.json({
    success: true,
    total: list.length,
    live: list.filter(m => m.is_live).length,
    matches: list,
    updatedAt: lastRefreshAt
  });
});

app.get('/api/analysis', (_req, res) => {
  const list = matches.filter(m => m.is_live).map(publicMatch);
  res.json({
    success: true,
    available: list.some(m => m.analysis?.available),
    total: list.length,
    matches: list,
    message: 'Tahminler yalnızca yeterli geçmiş örnek bulunduğunda gösterilir.'
  });
});

app.get('/api/analysis/:id', (req, res) => {
  const match = matches.find(m => m.id === req.params.id);
  if (!match) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: publicMatch(match),
    analysis: match.analysis
  });
});

app.get('/api/results', async (_req, res) => {
  if (!pool) {
    return res.status(503).json({
      success: false,
      message: 'Sonuç geçmişi için DATABASE_URL gerekli.'
    });
  }

  try {
    const result = await pool.query(`
      SELECT * FROM match_results
      ORDER BY finished_at DESC
      LIMIT 200
    `);

    res.json({
      success: true,
      total: result.rowCount,
      results: result.rows
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/api/performance', async (_req, res) => {
  if (!pool) {
    return res.status(503).json({
      success: false,
      message: 'Performans ölçümü için veritabanı gerekli.'
    });
  }

  try {
    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS evaluated,
        COUNT(*) FILTER (WHERE fulltime_goal_after = TRUE)::int AS goal_yes,
        COUNT(*) FILTER (WHERE fulltime_goal_after = FALSE)::int AS goal_no
      FROM match_snapshots
      WHERE fulltime_goal_after IS NOT NULL
    `);

    const row = result.rows[0];
    res.json({
      success: true,
      evaluatedSnapshots: row.evaluated,
      goalAfterCount: row.goal_yes,
      noGoalAfterCount: row.goal_no,
      message: 'Bu sayılar sonuç kayıtlarıdır; tahmin başarı oranı değildir.'
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/dashboard', (_req, res) => {
  const live = matches.filter(m => m.is_live && !m.is_finished);

  const cards = live.map(m => {
    const a = m.analysis || {};
    const prediction = a.available
      ? `<p>Gol olur: ${a.goalAfter}%</p>
         <progress value="${a.goalAfter}" max="100"></progress>
         <p>Gol olmaz: ${a.noGoalAfter}%</p>
         <progress value="${a.noGoalAfter}" max="100"></progress>
         <small>${a.samples} geçmiş örnek</small>`
      : `<p>Tahmin hazır değil</p><small>${a.reason || ''}</small>`;

    return `<article>
      <h3>${escapeHtml(m.homeTeam)} - ${escapeHtml(m.awayTeam)}</h3>
      <p>${escapeHtml(m.league)} | ${m.minute}' | ${m.homeScore}-${m.awayScore}</p>
      ${prediction}
    </article>`;
  }).join('');

  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font:16px Arial;background:#101820;color:#fff;margin:0;padding:18px}
h1{color:#62d98b}article{background:#1b2935;padding:15px;margin:12px 0;border-radius:12px}
progress{width:100%;height:16px;accent-color:#35c878}
small{color:#bdc8d1}
</style></head>
<body>
<h1>Goal Radar</h1>
<p>Canlı maç: ${live.length} | Toplam maç: ${matches.length}</p>
${cards || '<p>Şu anda canlı maç bulunmuyor.</p>'}
<p>Son güncelleme: ${lastRefreshAt || 'Henüz yok'}</p>
</body></html>`);
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}

async function start() {
  try {
    await initDatabase();
    await refreshMatches();

    app.listen(PORT, () => {
      console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
    });

    setInterval(refreshMatches, REFRESH_MS);
  } catch (e) {
    console.error('Sunucu başlatılamadı:', e);
    process.exit(1);
  }
}

start();
