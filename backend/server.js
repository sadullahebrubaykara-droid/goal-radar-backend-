// Goal Radar backend - production-oriented single-file server
// Node.js 20/22. Keep secrets in Render Environment, never in this file.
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
const REFRESH_MS = Math.max(120000, Number(process.env.REFRESH_MS || 120000));
const GOAL_KEY = process.env.GOAL_API_KEY || '';
const SPORT_KEY = process.env.SPORTAPI_KEY || '';
const GOAL_BASE = 'https://api.goal-api.com/v1';
const SPORT_BASE = 'https://sportapi.ai/api';
const MIN_SAMPLES = Math.max(10, Number(process.env.MIN_TRAINING_SAMPLES || 25));
const DETAIL_LIMIT = Math.max(0, Number(process.env.LIVE_DETAIL_LIMIT || 2));
const SPORT_REFRESH_MS = Math.max(600000, Number(process.env.SPORT_REFRESH_MS || 600000));
const DETAIL_CACHE_MS = Math.max(300000, Number(process.env.DETAIL_CACHE_MS || 300000));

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
let lastRefreshDuration = 0;
let refreshing = false;
let sportLastFetchAt = 0;
let goalTomorrowLastFetchAt = 0;
let goalCooldownUntil = 0;
let sportCooldownUntil = 0;
let lastSourceStatus = { goalApi: 'not_checked', sportApi: 'not_checked' };
const cache = new Map();

const nowIso = () => new Date().toISOString();

const dateInTZ = (date = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
}).format(date);

function first(...values) {
  return values.find(v => v !== undefined && v !== null && v !== '');
}

function num(v, fallback = 0) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

function minuteValue(v) {
  if (typeof v === 'number') return Math.max(0, v);
  const s = String(v ?? '').trim().toUpperCase();
  if (s === 'HT' || s === 'HALF-TIME') return 45;
  if (s === 'FT') return 90;
  const m = s.match(/(\d+)(?:\s*\+\s*(\d+))?/);
  return m ? Number(m[1]) + Number(m[2] || 0) : 0;
}

function unwrap(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ['data', 'response', 'matches', 'fixtures']) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  if (payload?.fixture && typeof payload.fixture === 'object') {
    return [payload.fixture];
  }
  return [];
}

function statusOf(m) {
  return String(first(
    m.matchStatus,
    m.status,
    m.fixture?.status?.short,
    ''
  )).toUpperCase();
}

function periodOf(m) {
  const p = String(first(m.matchPeriod, m.period, '')).toUpperCase();
  const s = statusOf(m);

  if (p.includes('FIRST') || p === '1H' || s === '1H') return 'FIRST_HALF';
  if (p.includes('SECOND') || p === '2H' || s === '2H') return 'SECOND_HALF';
  if (p.includes('EXTRA') || s === 'ET') return 'EXTRA_TIME';

  if (
    p.includes('HALF_TIME') ||
    p === 'HT' ||
    s === 'HT' ||
    String(m.minute).toUpperCase() === 'HT'
  ) return 'HALF_TIME';

  if (p.includes('PENAL')) return 'PENALTIES';
  return p || '';
}

function isFinished(m) {
  return [
    'FT', 'AET', 'PENS', 'FINISHED',
    'FULL_TIME', 'AFTER_EXTRA_TIME'
  ].includes(statusOf(m));
}

function isLive(m) {
  const s = statusOf(m);
  const p = periodOf(m);

  return !isFinished(m) && (
    ['LIVE', '1H', '2H', 'HT', 'ET', 'IN_PLAY'].includes(s) ||
    ['FIRST_HALF', 'SECOND_HALF', 'HALF_TIME', 'EXTRA_TIME'].includes(p) ||
    m.is_live === true
  );
}

function cleanLogo(v) {
  if (!v || typeof v !== 'string') return '';
  return /^https?:\/\//i.test(v) ? v : '';
}

function countryCode(value) {
  const s = String(value || '').trim();
  const m = s.match(/^([A-Za-z]{2})(?:-|$)/);
  return m ? m[1].toUpperCase() : '';
}

function flagEmoji(code) {
  const c = String(code || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  return String.fromCodePoint(
    ...[...c].map(ch => 127397 + ch.charCodeAt(0))
  );
}

function normalizeGoal(m) {
  const id = String(first(m.id, m.fixture?.id, ''));
  if (!id) return null;

  const home = first(
    m.homeTeamName,
    m.homeTeam?.name,
    m.teams?.home?.name
  );

  const away = first(
    m.awayTeamName,
    m.awayTeam?.name,
    m.teams?.away?.name
  );

  if (!home || !away) return null;

  const status = statusOf(m);
  const period = periodOf(m);

  return {
    id: `goal_${id}`,
    providerIds: { goalApi: id },
    source: 'goal-api',

    league: first(
      m.competitionName,
      m.leagueName,
      m.league?.name,
      'Bilinmeyen lig'
    ),

    leagueId: first(
      m.competitionId,
      m.leagueId,
      m.league?.id,
      null
    ),

    country: first(
      m.countryName,
      m.country,
      m.league?.country,
      ''
    ),

    countryCode: first(
      m.countryCode,
      m.league?.countryCode,
      countryCode(m.countryCode || m.league?.countryCode || '')
    ),

    flagEmoji: flagEmoji(first(
      m.countryCode,
      m.league?.countryCode,
      countryCode(m.countryCode || m.league?.countryCode || '')
    )),

    leagueLogo: cleanLogo(first(
      m.competitionLogo,
      m.leagueLogo,
      m.league?.logo,
      ''
    )),

    homeTeam: home,
    awayTeam: away,

    homeTeamId: first(m.homeTeamId, m.homeTeam?.id, null),
    awayTeamId: first(m.awayTeamId, m.awayTeam?.id, null),

    homeLogo: cleanLogo(first(
      m.homeTeamLogo,
      m.homeTeam?.logo,
      m.teams?.home?.logo,
      ''
    )),

    awayLogo: cleanLogo(first(
      m.awayTeamLogo,
      m.awayTeam?.logo,
      m.teams?.away?.logo,
      ''
    )),

    kickoffUtc: first(m.kickoffUtc, m.date, m.fixture?.date, null),

    minute: minuteValue(first(
      m.matchElapsed,
      m.minute,
      m.elapsed,
      0
    )),

    extraMinute: num(first(m.matchExtra, m.extraMinute, 0)),
    period,
    status,
    is_live: isLive(m),
    is_finished: isFinished(m),

    homeScore: num(first(
      m.homeTeamScore,
      m.homeScore,
      m.goals?.home,
      0
    )),

    awayScore: num(first(
      m.awayTeamScore,
      m.awayScore,
      m.goals?.away,
      0
    )),

    halfHomeScore: first(m.halfTimeHomeScore, m.htHome, null),
    halfAwayScore: first(m.halfTimeAwayScore, m.htAway, null),

    events: [],
    statistics: null,
    analysis: null,
    updatedAt: nowIso()
  };
}

function normalizeSport(m) {
  const id = String(first(m.id, m.fixture?.id, ''));
  if (!id) return null;

  const home = first(
    m.home_team,
    m.homeTeam?.name,
    m.teams?.home?.name,
    m.homeTeamName
  );

  const away = first(
    m.away_team,
    m.awayTeam?.name,
    m.teams?.away?.name,
    m.awayTeamName
  );

  if (!home || !away) return null;

  const rawMinute = first(m.minute, m.matchElapsed, m.elapsed, 0);
  const status = String(first(m.status, m.matchStatus, '')).toUpperCase();
  const period = periodOf({ ...m, status, minute: rawMinute });

  return {
    id: `sport_${id}`,
    providerIds: { sportApi: id },
    source: 'sport-api',

    league: first(
      m.league_name,
      m.league?.name,
      m.leagueName,
      'Bilinmeyen lig'
    ),

    leagueId: first(m.league_id, m.league?.id, m.leagueId, null),

    country: first(
      m.league_zone,
      m.country,
      m.league?.country,
      m.league_geo,
      ''
    ),

    countryCode: countryCode(first(
      m.league_geo,
      m.country_code,
      m.countryCode,
      ''
    )),

    flagEmoji: flagEmoji(countryCode(first(
      m.league_geo,
      m.country_code,
      m.countryCode,
      ''
    ))),

    leagueLogo: cleanLogo(first(m.league_logo, m.league?.logo, '')),
    homeLogoKey: first(m.home_logo, null),
    awayLogoKey: first(m.away_logo, null),

    homeTeam: home,
    awayTeam: away,

    homeTeamId: first(m.home_id, m.homeTeam?.id, m.teams?.home?.id, null),
    awayTeamId: first(m.away_id, m.awayTeam?.id, m.teams?.away?.id, null),

    homeLogo: cleanLogo(first(
      m.home_logo,
      m.homeTeam?.logo,
      m.teams?.home?.logo,
      ''
    )),

    awayLogo: cleanLogo(first(
      m.away_logo,
      m.awayTeam?.logo,
      m.teams?.away?.logo,
      ''
    )),

    kickoffUtc: first(
      m.kickoff_utc,
      m.date,
      m.datetime,
      m.fixture?.date,
      null
    ),

    minute: minuteValue(rawMinute),
    extraMinute: 0,
    period,
    status,

    is_live: [
      'LIVE', 'HT', '1H', '2H', 'IN_PLAY'
    ].includes(status) ||
      period === 'FIRST_HALF' ||
      period === 'SECOND_HALF' ||
      period === 'HALF_TIME',

    is_finished: [
      'FT', 'AET', 'PENS', 'FINISHED'
    ].includes(status),

    homeScore: num(first(
      m.home_score,
      m.homeScore,
      m.goals?.home,
      m.score?.home,
      0
    )),

    awayScore: num(first(
      m.away_score,
      m.awayScore,
      m.goals?.away,
      m.score?.away,
      0
    )),

    halfHomeScore: first(m.ht_home, m.half_time_home, null),
    halfAwayScore: first(m.ht_away, m.half_time_away, null),

    events: Array.isArray(m.events) ? m.events : [],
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

    if (response.status === 304) {
      return { notModified: true, data: [] };
    }

    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      throw new Error(`API_LIMIT_429${retry ? `_RETRY_${retry}` : ''}`);
    }

    if (!response.ok) {
      throw new Error(`HTTP_${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function goalRequest(path) {
  if (Date.now() < goalCooldownUntil) {
    throw new Error('GOAL_API_COOLDOWN');
  }

  try {
    return await requestJson(`${GOAL_BASE}${path}`, {
      Authorization: `Bearer ${GOAL_KEY}`,
      Accept: 'application/json'
    });
  } catch (e) {
    if (String(e.message).startsWith('API_LIMIT_429')) {
      const retry = Number(
        String(e.message).match(/RETRY_(\d+)/)?.[1] || 900
      );

      goalCooldownUntil =
        Date.now() + Math.max(300, retry) * 1000;
    }

    throw e;
  }
}

async function sportRequest(path) {
  if (Date.now() < sportCooldownUntil) {
    throw new Error('SPORT_API_COOLDOWN');
  }

  try {
    return await requestJson(`${SPORT_BASE}${path}`, {
      'X-Api-Key': SPORT_KEY,
      Accept: 'application/json'
    });
  } catch (e) {
    if (String(e.message).startsWith('API_LIMIT_429')) {
      const retry = Number(
        String(e.message).match(/RETRY_(\d+)/)?.[1] || 1800
      );

      sportCooldownUntil =
        Date.now() + Math.max(600, retry) * 1000;
    }

    throw e;
  }
}

async function fetchGoalDate(date) {
  if (!GOAL_KEY || Date.now() < goalCooldownUntil) return [];

  const j = await goalRequest(
    `/fixtures/date/${date}?limit=100&offset=0`
  );

  return unwrap(j).map(normalizeGoal).filter(Boolean);
}

async function fetchGoalLive() {
  if (!GOAL_KEY || Date.now() < goalCooldownUntil) return [];

  const j = await goalRequest('/fixtures/live');

  return unwrap(j).map(normalizeGoal).filter(Boolean);
}

async function fetchSportDate(date) {
  if (!SPORT_KEY || Date.now() < sportCooldownUntil) return [];

  const j = await sportRequest(`/fixtures/date/${date}`);

  return unwrap(j).map(normalizeSport).filter(Boolean);
}
function teamKey(s) {
  return String(s || '')
    .toLocaleLowerCase('tr')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function matchKey(m) {
  const h = teamKey(m.homeTeam);
  const a = teamKey(m.awayTeam);
  const t = m.kickoffUtc
    ? new Date(m.kickoffUtc).getTime()
    : 0;

  return `${h}|${a}|${t ? Math.round(t / 300000) : 0}`;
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

    old.providerIds = {
      ...m.providerIds,
      ...old.providerIds
    };

    for (const f of [
      'homeLogo',
      'awayLogo',
      'leagueId',
      'country',
      'halfHomeScore',
      'halfAwayScore'
    ]) {
      if (!old[f] && m[f] !== null && m[f] !== undefined) {
        old[f] = m[f];
      }
    }

    if (
      (!old.league || old.league === 'Bilinmeyen lig') &&
      m.league
    ) {
      old.league = m.league;
    }

    if (m.is_live && (!old.is_live || m.minute > old.minute)) {
      for (const f of [
        'is_live',
        'minute',
        'extraMinute',
        'period',
        'status',
        'homeScore',
        'awayScore'
      ]) {
        old[f] = m[f];
      }
    }

    old.is_finished = old.is_finished || m.is_finished;
  }

  return [...map.values()];
}

async function cachedDetail(key, fetcher, ttl = DETAIL_CACHE_MS) {
  const old = cache.get(key);

  if (old && Date.now() - old.at < ttl) {
    return old.data;
  }

  const data = await fetcher();

  cache.set(key, {
    at: Date.now(),
    data
  });

  return data;
}

async function enrichLive(m) {
  const jobs = [];

  if (GOAL_KEY && m.providerIds?.goalApi) {
    const id = encodeURIComponent(m.providerIds.goalApi);

    jobs.push(
      cachedDetail(
        `ge:${id}`,
        () => goalRequest(`/fixtures/${id}/events`)
      ).then(j => {
        m.events = unwrap(j);
      })
    );

    jobs.push(
      cachedDetail(
        `gs:${id}`,
        () => goalRequest(`/fixtures/${id}/statistics`)
      ).then(j => {
        m.statistics = j?.data ?? j;
      })
    );
  } else if (SPORT_KEY && m.providerIds?.sportApi) {
    const id = encodeURIComponent(m.providerIds.sportApi);

    jobs.push(
      cachedDetail(
        `se:${id}`,
        () => sportRequest(`/fixtures/${id}/events`)
      ).then(j => {
        m.events = unwrap(j);
      })
    );

    jobs.push(
      cachedDetail(
        `ss:${id}`,
        () => sportRequest(`/fixtures/${id}/stats`)
      ).then(j => {
        m.statistics = j?.data ?? j;
      })
    );
  }

  await Promise.allSettled(jobs);
  return m;
}

async function initDatabase() {
  if (!pool) {
    console.warn(
      'DATABASE_URL yok; tahmin geçmişi ve doğruluk istatistiği devre dışı.'
    );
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

    ALTER TABLE match_snapshots
      ADD COLUMN IF NOT EXISTS firsthalf_goal_after BOOLEAN;

    ALTER TABLE match_snapshots
      ADD COLUMN IF NOT EXISTS fulltime_goal_after BOOLEAN;

    DELETE FROM match_snapshots a
    USING match_snapshots b
    WHERE a.ctid < b.ctid
      AND a.match_id=b.match_id
      AND a.period=b.period
      AND a.minute=b.minute
      AND a.home_score=b.home_score
      AND a.away_score=b.away_score;

    CREATE INDEX IF NOT EXISTS idx_snapshots_match
      ON match_snapshots(match_id);

    CREATE INDEX IF NOT EXISTS idx_snapshots_training
      ON match_snapshots(period, minute);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshot_dedupe
      ON match_snapshots(
        match_id,
        period,
        minute,
        home_score,
        away_score
      );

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

    CREATE TABLE IF NOT EXISTS match_halftimes (
      match_id TEXT PRIMARY KEY,
      home_score INTEGER NOT NULL,
      away_score INTEGER NOT NULL,
      captured_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS predictions (
      id BIGSERIAL PRIMARY KEY,
      match_id TEXT NOT NULL,
      horizon TEXT NOT NULL,
      snapshot_minute INTEGER NOT NULL,
      snapshot_period TEXT NOT NULL,
      home_score INTEGER NOT NULL,
      away_score INTEGER NOT NULL,
      probability_yes INTEGER NOT NULL,
      predicted_yes BOOLEAN NOT NULL,
      sample_count INTEGER NOT NULL,
      outcome_yes BOOLEAN,
      evaluated_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),

      UNIQUE(
        match_id,
        horizon,
        snapshot_minute,
        home_score,
        away_score
      )
    );

    CREATE INDEX IF NOT EXISTS idx_predictions_eval
      ON predictions(horizon, outcome_yes);
  `);
}

async function saveSnapshot(m) {
  if (!pool || !m.is_live || m.is_finished) return;

  const period = m.period ||
    (m.minute <= 45 ? 'FIRST_HALF' : 'SECOND_HALF');

  await pool.query(`
    INSERT INTO match_snapshots(
      match_id,
      league,
      period,
      minute,
      home_score,
      away_score,
      stats
    )
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (
      match_id,
      period,
      minute,
      home_score,
      away_score
    ) DO NOTHING
  `, [
    m.id,
    m.league,
    period,
    m.minute,
    m.homeScore,
    m.awayScore,
    JSON.stringify(m.statistics || {})
  ]);
}

async function captureHalftime(m) {
  if (!pool) return;

  let hh = m.halfHomeScore;
  let ha = m.halfAwayScore;

  if (
    hh === null || hh === undefined ||
    ha === null || ha === undefined
  ) {
    if (m.period !== 'HALF_TIME') return;
    hh = m.homeScore;
    ha = m.awayScore;
  }

  await pool.query(`
    INSERT INTO match_halftimes(
      match_id,
      home_score,
      away_score
    )
    VALUES($1,$2,$3)
    ON CONFLICT(match_id) DO NOTHING
  `, [m.id, num(hh), num(ha)]);

  await pool.query(`
    UPDATE match_snapshots s
    SET firsthalf_goal_after =
      ((h.home_score + h.away_score) >
       (s.home_score + s.away_score))
    FROM match_halftimes h
    WHERE h.match_id=s.match_id
      AND s.match_id=$1
      AND s.period IN ('FIRST_HALF','HALF_TIME')
      AND s.firsthalf_goal_after IS NULL
  `, [m.id]);

  await pool.query(`
    UPDATE predictions p
    SET outcome_yes =
      ((h.home_score+h.away_score) >
       (p.home_score+p.away_score)),
      evaluated_at=NOW()
    FROM match_halftimes h
    WHERE h.match_id=p.match_id
      AND p.match_id=$1
      AND p.horizon='first_half'
      AND p.outcome_yes IS NULL
  `, [m.id]);
}

async function saveFinished(m) {
  if (!pool || !m.is_finished) return;

  await pool.query(`
    INSERT INTO match_results(
      match_id,
      league,
      home_team,
      away_team,
      home_score,
      away_score,
      status,
      kickoff_utc,
      raw
    )
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT(match_id) DO UPDATE SET
      home_score=EXCLUDED.home_score,
      away_score=EXCLUDED.away_score,
      status=EXCLUDED.status,
      raw=EXCLUDED.raw,
      finished_at=NOW()
  `, [
    m.id,
    m.league,
    m.homeTeam,
    m.awayTeam,
    m.homeScore,
    m.awayScore,
    m.status,
    m.kickoffUtc || null,
    JSON.stringify(m)
  ]);

  await pool.query(`
    UPDATE match_snapshots
    SET fulltime_goal_after =
      (($1::integer + $2::integer) >
       (home_score + away_score))
    WHERE match_id=$3
      AND fulltime_goal_after IS NULL
  `, [
    num(m.homeScore),
    num(m.awayScore),
    m.id
  ]);

  await pool.query(`
    UPDATE predictions
    SET outcome_yes =
      (($1::integer+$2::integer) >
       (home_score+away_score)),
      evaluated_at=NOW()
    WHERE match_id=$3
      AND horizon='full_match'
      AND outcome_yes IS NULL
  `, [
    num(m.homeScore),
    num(m.awayScore),
    m.id
  ]);

  // If no halftime record exists, do not invent first-half outcomes.
}

async function estimate(m, horizon) {
  if (!pool) {
    return {
      available: false,
      reason: 'Veritabanı bağlantısı yok.'
    };
  }

  const period = m.period ||
    (m.minute <= 45 ? 'FIRST_HALF' : 'SECOND_HALF');

  if (horizon === 'first_half' && period !== 'FIRST_HALF') {
    return {
      available: false,
      reason: 'İlk yarı tahmini yalnızca ilk yarı devam ederken hesaplanır.'
    };
  }

  if (horizon === 'full_match' && m.is_finished) {
    return {
      available: false,
      reason: 'Maç tamamlandı.'
    };
  }

  const minute = Math.floor(Math.max(0, m.minute) / 5) * 5;
  const totalScore = m.homeScore + m.awayScore;

  const label = horizon === 'first_half'
    ? 'firsthalf_goal_after'
    : 'fulltime_goal_after';

  const allowedPeriods = horizon === 'first_half'
    ? ['FIRST_HALF']
    : ['FIRST_HALF', 'HALF_TIME', 'SECOND_HALF', 'EXTRA_TIME'];

  const q = await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER(
        WHERE ${label}=TRUE
      )::int AS yes_count
    FROM match_snapshots
    WHERE period = ANY($1::text[])
      AND minute BETWEEN $2 AND $2+4
      AND (home_score+away_score)=$3
      AND ${label} IS NOT NULL
  `, [
    allowedPeriods,
    minute,
    totalScore
  ]);

  const total = q.rows[0]?.total || 0;
  const yes = q.rows[0]?.yes_count || 0;

  if (total < MIN_SAMPLES) {
    return {
      available: false,
      reason: 'Yeterli sayıda doğrulanmış geçmiş örnek yok.',
      samples: total,
      requiredSamples: MIN_SAMPLES
    };
  }

  const p = Math.round((yes / total) * 100);

  const result = {
    available: true,
    horizon,
    method: 'Benzer dakika, skor ve maç dönemindeki doğrulanmış geçmiş örnekler',
    samples: total,
    yesPercent: p,
    noPercent: 100 - p,
    goalAfter: p,
    noGoalAfter: 100 - p,
    confidence: total >= 100
      ? 'Yüksek örnek sayısı'
      : 'Sınırlı örnek sayısı'
  };

  await pool.query(`
    INSERT INTO predictions(
      match_id,
      horizon,
      snapshot_minute,
      snapshot_period,
      home_score,
      away_score,
      probability_yes,
      predicted_yes,
      sample_count
    )
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT(
      match_id,
      horizon,
      snapshot_minute,
      home_score,
      away_score
    ) DO NOTHING
  `, [
    m.id,
    horizon,
    m.minute,
    period,
    m.homeScore,
    m.awayScore,
    p,
    p >= 50,
    total
  ]);

  return result;
}

async function calculateAnalysis(m) {
  if (!m.is_live || m.is_finished) {
    return {
      available: false,
      reason: 'Canlı maç değil.'
    };
  }

  const [firstHalf, fullMatch] = await Promise.all([
    estimate(m, 'first_half'),
    estimate(m, 'full_match')
  ]);

  return {
    available: firstHalf.available || fullMatch.available,
    firstHalf,
    fullMatch
  };
    }
async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;
  const started = Date.now();

  try {
    const today = dateInTZ();
    const tomorrow = dateInTZ(
      new Date(Date.now() + 86400000)
    );

    const goalJobs =
      GOAL_KEY && Date.now() >= goalCooldownUntil
        ? [fetchGoalDate(today), fetchGoalLive()]
        : [Promise.resolve([]), Promise.resolve([])];

    const goalSettled = await Promise.allSettled(goalJobs);

    const goalToday =
      goalSettled[0].status === 'fulfilled'
        ? goalSettled[0].value
        : [];

    const goalLive =
      goalSettled[1].status === 'fulfilled'
        ? goalSettled[1].value
        : [];

    let goalTomorrow = [];

    if (
      GOAL_KEY &&
      Date.now() >= goalCooldownUntil &&
      Date.now() - goalTomorrowLastFetchAt >= SPORT_REFRESH_MS
    ) {
      try {
        goalTomorrow = await fetchGoalDate(tomorrow);
        goalTomorrowLastFetchAt = Date.now();
      } catch (e) {
        console.warn('Goal API yarın fikstürü:', e.message);
      }
    }

    // SportAPI is a quota-conscious secondary feed:
    // refresh no more than once per 10 minutes.
    let sportToday = [];
    let sportTomorrow = [];
    let sportResult = 'not_due';

    if (
      SPORT_KEY &&
      Date.now() >= sportCooldownUntil &&
      Date.now() - sportLastFetchAt >= SPORT_REFRESH_MS
    ) {
      const sportSettled = await Promise.allSettled([
        fetchSportDate(today),
        fetchSportDate(tomorrow)
      ]);

      sportToday =
        sportSettled[0].status === 'fulfilled'
          ? sportSettled[0].value
          : [];

      sportTomorrow =
        sportSettled[1].status === 'fulfilled'
          ? sportSettled[1].value
          : [];

      if (sportSettled.some(x => x.status === 'fulfilled')) {
        sportLastFetchAt = Date.now();
      }

      sportResult = sportSettled.every(
        x => x.status === 'fulfilled'
      ) ? 'ok' : 'partial_or_error';

      if (sportSettled.every(x => x.status === 'rejected')) {
        lastRefreshError = sportSettled
          .map(x => x.reason?.message || 'SportAPI error')
          .join(' | ');
      }
    } else if (!SPORT_KEY) {
      sportResult = 'not_configured';
    } else if (Date.now() < sportCooldownUntil) {
      sportResult = 'cooldown';
    }

    const goalOk = goalSettled.some(
      x => x.status === 'fulfilled'
    );

    lastSourceStatus = {
      goalApi: !GOAL_KEY
        ? 'not_configured'
        : (
            Date.now() < goalCooldownUntil
              ? 'cooldown'
              : (goalOk ? 'ok' : 'error')
          ),

      sportApi: sportResult
    };

    let combined = mergeMatches(
      [...goalToday, ...goalLive, ...goalTomorrow],
      [...sportToday, ...sportTomorrow]
    );

    // Never wipe the last good feed when providers temporarily fail.
    if (!combined.length && matches.length) {
      combined = matches;
    }

    if (
      !combined.length &&
      !goalOk &&
      sportResult === 'partial_or_error'
    ) {
      throw new Error(
        'Her iki veri kaynağından da kullanılabilir maç alınamadı.'
      );
    }

    const live = combined.filter(
      m => m.is_live && !m.is_finished
    );

    const detailMatches = live.slice(0, DETAIL_LIMIT);

    await Promise.all(
      detailMatches.map(enrichLive)
    );

    for (const m of live) {
      if (pool) {
        await saveSnapshot(m);

        // First-half outcomes are evaluated only from a real HT score.
        if (
          m.period === 'HALF_TIME' ||
          (
            m.halfHomeScore !== null &&
            m.halfHomeScore !== undefined &&
            m.halfAwayScore !== null &&
            m.halfAwayScore !== undefined
          )
        ) {
          await captureHalftime(m);
        }

        m.analysis = await calculateAnalysis(m);
      } else {
        m.analysis = {
          available: false,
          reason: 'Tahmin geçmişi için DATABASE_URL gerekli.'
        };
      }
    }

    for (const m of combined.filter(x => x.is_finished)) {
      await saveFinished(m);
    }

    matches = combined.filter(m => !m.is_finished);

    lastRefreshAt = nowIso();

    if (
      !lastRefreshError ||
      !String(lastRefreshError).includes('API_LIMIT_429')
    ) {
      lastRefreshError = null;
    }

    lastRefreshDuration = Date.now() - started;

    console.log(
      `Goal Radar yenilendi: ${matches.length} maç, ${live.length} canlı, ${lastRefreshDuration} ms`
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
      reason: 'Tahmin henüz hesaplanmadı.'
    }
  };
}

function escapeHtml(v) {
  return String(v ?? '').replace(
    /[&<>"']/g,
    c => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c])
  );
}

app.get('/', (_req, res) => res.json({
  name: 'Goal Radar API',
  status: 'active',
  endpoints: [
    '/health',
    '/health/sportmonks',
    '/api/matches',
    '/api/matches/today',
    '/api/analysis',
    '/api/results',
    '/api/performance',
    '/dashboard'
  ]
}));

app.get('/health', (_req, res) => res.json({
  success: true,
  status: 'active',
  lastRefreshAt,
  refreshing,
  refreshIntervalMs: REFRESH_MS,
  refreshDurationMs: lastRefreshDuration,
  matches: matches.length,

  live: matches.filter(
    m => m.is_live && !m.is_finished
  ).length,

  database: Boolean(pool),

  sources: {
    goalApi: Boolean(GOAL_KEY),
    sportApi: Boolean(SPORT_KEY)
  },

  sourceStatus: lastSourceStatus,
  lastRefreshError
}));

app.get('/health/sportmonks', (_req, res) => res.json({
  success: true,
  service: 'Goal Radar',
  database: Boolean(pool),
  goalApiConfigured: Boolean(GOAL_KEY),
  sportApiConfigured: Boolean(SPORT_KEY),
  lastRefreshAt,
  lastRefreshError,
  sourceStatus: lastSourceStatus
}));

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

  const list = matches
    .filter(m =>
      m.kickoffUtc &&
      dateInTZ(new Date(m.kickoffUtc)) === today
    )
    .map(publicMatch);

  res.json({
    success: true,
    total: list.length,
    live: list.filter(m => m.is_live).length,
    matches: list,
    updatedAt: lastRefreshAt
  });
});

app.get('/api/analysis', (_req, res) => {
  const list = matches
    .filter(m => m.is_live && !m.is_finished)
    .map(publicMatch);

  res.json({
    success: true,
    available: list.some(m => m.analysis?.available),
    total: list.length,
    matches: list
  });
});

app.get('/api/analysis/:id', (req, res) => {
  const m = matches.find(x => x.id === req.params.id);

  if (!m) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: publicMatch(m),
    analysis: m.analysis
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
    const r = await pool.query(
      'SELECT * FROM match_results ORDER BY finished_at DESC LIMIT 200'
    );

    res.json({
      success: true,
      total: r.rowCount,
      results: r.rows
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      message: e.message
    });
  }
});

app.get('/api/performance', async (_req, res) => {
  if (!pool) {
    return res.status(503).json({
      success: false,
      message: 'Performans için veritabanı gerekli.'
    });
  }

  try {
    const [full, half] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)::int evaluated,
          COUNT(*) FILTER(
            WHERE outcome_yes=predicted_yes
          )::int correct,
          COUNT(*) FILTER(
            WHERE outcome_yes<>predicted_yes
          )::int wrong
        FROM predictions
        WHERE horizon='full_match'
          AND outcome_yes IS NOT NULL
      `),

      pool.query(`
        SELECT
          COUNT(*)::int evaluated,
          COUNT(*) FILTER(
            WHERE outcome_yes=predicted_yes
          )::int correct,
          COUNT(*) FILTER(
            WHERE outcome_yes<>predicted_yes
          )::int wrong
        FROM predictions
        WHERE horizon='first_half'
          AND outcome_yes IS NOT NULL
      `)
    ]);

    const shape = r => {
      const x = r.rows[0];
      const evaluated = x.evaluated || 0;
      const correct = x.correct || 0;
      const wrong = x.wrong || 0;

      return {
        evaluated,
        correct,
        wrong,
        accuracyPercent: evaluated
          ? Math.round(correct / evaluated * 100)
          : null
      };
    };

    res.json({
      success: true,
      fullMatch: shape(full),
      firstHalf: shape(half),
      note: 'Yalnızca sonucu kesinleşmiş ve değerlendirilmiş tahminler sayılır. Veri yoksa başarı yüzdesi null döner.'
    });

  } catch (e) {
    res.status(500).json({
      success: false,
      message: e.message
    });
  }
});

app.get('/dashboard', (_req, res) => {
  const live = matches.filter(
    m => m.is_live && !m.is_finished
  );

  const cards = live.map(m => {
    const a = m.analysis || {};
    const fh = a.firstHalf || {};
    const fm = a.fullMatch || {};

    const block = (title, x) => x.available
      ? `
        <section>
          <b>${title}</b>
          <p class="yes">OLUR ${x.yesPercent}%</p>
          <div class="bar">
            <i class="green" style="width:${x.yesPercent}%"></i>
          </div>
          <p class="no">OLMAZ ${x.noPercent}%</p>
          <div class="bar">
            <i class="red" style="width:${x.noPercent}%"></i>
          </div>
          <small>${x.samples} doğrulanmış örnek</small>
        </section>
      `
      : `
        <section>
          <b>${title}</b>
          <p class="muted">
            ${escapeHtml(x.reason || 'Yeterli veri yok')}
          </p>
        </section>
      `;

    return `
      <article>
        <h3>
          ${escapeHtml(m.homeTeam)} - ${escapeHtml(m.awayTeam)}
        </h3>

        <p>
          ${escapeHtml(m.league)} ·
          ${m.minute}' ·
          ${m.homeScore}-${m.awayScore}
        </p>

        ${block('İlk yarı kalanında gol', fh)}
        ${block('Maçın kalanında gol', fm)}
      </article>
    `;
  }).join('');

  res.type('html').send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar</title>

      <style>
        * {
          box-sizing: border-box;
        }

        body {
          font: 16px Arial;
          background: #101820;
          color: #fff;
          margin: 0;
          padding: 16px;
        }

        h1 {
          color: #62d98b;
        }

        article {
          background: #1b2935;
          padding: 16px;
          margin: 12px 0;
          border-radius: 14px;
          overflow-wrap: anywhere;
        }

        section {
          margin: 16px 0;
        }

        .bar {
          height: 12px;
          background: #394957;
          border-radius: 20px;
          overflow: hidden;
        }

        .bar i {
          display: block;
          height: 100%;
        }

        .green {
          background: #22c55e;
        }

        .red {
          background: #ef4444;
        }

        .yes {
          color: #4ade80;
          font-weight: bold;
        }

        .no {
          color: #f87171;
          font-weight: bold;
        }

        small,
        .muted {
          color: #bdc8d1;
        }
      </style>
    </head>

    <body>
      <h1>Goal Radar</h1>

      <p>
        Canlı maç: ${live.length} ·
        Toplam maç: ${matches.length}
      </p>

      ${cards || '<p>Şu anda canlı maç bulunmuyor.</p>'}

      <p>
        Son güncelleme:
        ${escapeHtml(lastRefreshAt || 'Henüz yok')}
      </p>
    </body>
    </html>
  `);
});

app.use((err, _req, res, _next) => {
  console.error('İstek hatası:', err);

  res.status(500).json({
    success: false,
    message: 'Sunucu hatası.'
  });
});

async function start() {
  try {
    await initDatabase();

    app.listen(PORT, () => {
      console.log(`Goal Radar ${PORT} portunda çalışıyor.`);
    });

    await refreshMatches();

    setInterval(refreshMatches, REFRESH_MS);

  } catch (e) {
    console.error('Sunucu başlatılamadı:', e);
    process.exit(1);
  }
}

start();
