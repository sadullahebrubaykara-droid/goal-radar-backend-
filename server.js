
'use strict';

// GOAL RADAR BACKEND
// PitchAPI primary data source
// Supabase and Firebase are optional.
// Node.js 18+ required.

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const PORT = Number(process.env.PORT || 3000);

const API_KEY = (
  process.env.PITCHAPI_KEY ||
  process.env.PITCHAPI_API_KEY ||
  ''
).trim();

const API_BASE =
  (process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev')
    .replace(/\/$/, '') + '/v1';

const FIXTURE_REFRESH_MS = Math.max(
  120000,
  Number(process.env.FIXTURE_REFRESH_MS || 180000)
);

const LIVE_REFRESH_MS = Math.max(
  30000,
  Number(process.env.LIVE_REFRESH_MS || 75000)
);

const REQUEST_TIMEOUT_MS = 15000;
const LIVE_GAP_MS = 1100;

const SUPABASE_URL =
  (process.env.SUPABASE_URL || '').replace(/\/$/, '');

const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const FIREBASE_SERVICE_ACCOUNT =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';

const FCM_ENABLED = Boolean(FIREBASE_SERVICE_ACCOUNT);

let matches = [];
let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastError = null;

let refreshingFixtures = false;
let refreshingLive = false;
let firebaseApp = null;

const liveCache = new Map();
const analysisCache = new Map();
const notificationQueue = [];
const deviceTokens = new Map();
const previousScores = new Map();
const lastSnapshotAt = new Map();

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

const isoNow = () => new Date().toISOString();

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function unwrap(body) {
  return body &&
    Object.prototype.hasOwnProperty.call(body, 'data')
    ? body.data
    : body;
}

async function pitchGet(path) {
  if (!API_KEY) {
    throw new Error(
      'PITCHAPI_API_KEY veya PITCHAPI_KEY Render ortam değişkeni eksik.'
    );
  }

  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      headers: {
        'X-API-KEY': API_KEY,
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok || body?.error) {
      const err = new Error(
        body?.error?.message ||
        body?.message ||
        `PitchAPI HTTP ${response.status}`
      );

      err.status = response.status;
      err.retryAfter = response.headers.get('retry-after');

      throw err;
    }

    return unwrap(body);
  } finally {
    clearTimeout(timer);
  }
}

function val(o, keys, fallback = null) {
  for (const k of keys) {
    if (
      o &&
      o[k] !== undefined &&
      o[k] !== null
    ) {
      return o[k];
    }
  }

  return fallback;
}

function nameOf(x) {
  return typeof x === 'string'
    ? x
    : (x?.name || x?.title || '');
}

function normalizeStatus(s) {
  const v = String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[ -]/g, '_');

  const map = {
    not_started: 'scheduled',
    scheduled: 'scheduled',
    upcoming: 'scheduled',
    fixture: 'scheduled',

    live: 'live',
    started: 'live',
    in_play: 'live',
    inprogress: 'live',

    first_half: 'first_half',
    '1h': 'first_half',

    second_half: 'second_half',
    '2h': 'second_half',

    halftime: 'halftime',
    half_time: 'halftime',

    extra_time: 'extra_time',
    first_extra_time: 'extra_time',
    second_extra_time: 'extra_time',

    penalty_shootout: 'penalties',
    penalties: 'penalties',

    finished: 'finished',
    ft: 'finished',
    full_time: 'finished',
    after_extra_time: 'finished',
    after_penalties: 'finished',

    cancelled: 'cancelled',
    abandoned: 'abandoned',
    postponed: 'postponed',
    suspended: 'suspended',
    delayed: 'postponed'
  };

  return map[v] || v || 'unknown';
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const homeObj = val(
    raw,
    ['home_team', 'home', 'localteam'],
    {}
  );

  const awayObj = val(
    raw,
    ['away_team', 'away', 'visitorteam'],
    {}
  );

  const id = val(
    raw,
    ['id', 'match_id', 'fixture_id']
  );

  if (!id) return null;

  const kickoff = val(
    raw,
    [
      'time_utc',
      'kickoff',
      'date',
      'starting_at',
      'match_date'
    ]
  );

  let kickoffISO = null;

  if (kickoff) {
    const date = new Date(kickoff);

    if (Number.isFinite(date.getTime())) {
      kickoffISO = date.toISOString();
    }
  }

  return {
    id: String(id),

    league:
      nameOf(val(raw, ['league', 'competition'], {})) ||
      val(raw, ['league_name', 'competition_name'], ''),

    leagueId: val(
      raw,
      ['league_id', 'competition_id']
    ),

    home: nameOf(homeObj),
    away: nameOf(awayObj),

    homeId:
      val(homeObj, ['id', 'team_id']) ||
      val(raw, ['home_team_id']),

    awayId:
      val(awayObj, ['id', 'team_id']) ||
      val(raw, ['away_team_id']),

    homeImage:
      val(homeObj, ['image', 'logo', 'image_url']) ||
      val(raw, ['home_image']),

    awayImage:
      val(awayObj, ['image', 'logo', 'image_url']) ||
      val(raw, ['away_image']),

    leagueImage:
      val(raw.league, ['image', 'logo']) ||
      val(raw, ['league_image']),

    homeScore: val(
      raw,
      ['score_home', 'home_score']
    ),

    awayScore: val(
      raw,
      ['score_away', 'away_score']
    ),

    status: normalizeStatus(
      val(raw, ['status', 'source_status'])
    ),

    sourceStatus: String(
      val(raw, ['source_status', 'status'], '')
    ),

    kickoff: kickoffISO,

    minute:
      Number(
        val(raw, ['minute', 'elapsed', 'clock_minute'], 0)
      ) || 0,

    addedMinute:
      Number(
        val(raw, ['added_minute', 'stoppage_time'], 0)
      ) || 0,

    raw
  };
}

function isFinished(m) {
  return [
    'finished',
    'cancelled',
    'abandoned'
  ].includes(m.status);
}

function isLive(m) {
  return [
    'live',
    'first_half',
    'second_half',
    'halftime',
    'extra_time',
    'penalties'
  ].includes(m.status);
}

function isFuture(m) {
  return (
    m.kickoff &&
    new Date(m.kickoff).getTime() > Date.now()
  );
}

function extractList(data) {
  if (Array.isArray(data)) return data;

  for (const k of [
    'matches',
    'fixtures',
    'items',
    'results'
  ]) {
    if (Array.isArray(data?.[k])) {
      return data[k];
    }
  }

  return [];
}

// FIXTURE REFRESH

async function refreshFixtures() {
  if (refreshingFixtures) return;

  refreshingFixtures = true;

  try {
    const dates = [
      utcDate(-1),
      utcDate(0),
      utcDate(1)
    ];

    const map = new Map();

    for (const date of dates) {
      const data = await pitchGet(
        `/date/${date}?status=all`
      );

      for (const raw of extractList(data)) {
        const m = normalizeMatch(raw);

        if (m) {
          map.set(m.id, m);
        }
      }

      await sleep(250);
    }

    const fresh = [...map.values()];

    for (const m of fresh) {
      if (
        m.status === 'scheduled' &&
        m.kickoff &&
        new Date(m.kickoff).getTime() <
          Date.now() - 3 * 60 * 60 * 1000
      ) {
        try {
          const detail = await pitchGet(
            `/matches/${encodeURIComponent(m.id)}`
          );

          const d = normalizeMatch(
            detail?.match || detail
          );

          if (d) {
            Object.assign(m, d);
          }
        } catch (e) {
          console.warn(
            `Detail check ${m.id}: ${e.message}`
          );
        }

        await sleep(250);
      }
    }

    matches = fresh.filter(m =>
      !isFinished(m) &&
      !(
        m.status === 'scheduled' &&
        !isFuture(m) &&
        m.kickoff &&
        Date.now() -
          new Date(m.kickoff).getTime() >
          6 * 60 * 60 * 1000
      )
    );

    lastFixtureRefresh = isoNow();
    lastError = null;

  } catch (e) {
    lastError = e.message;
    console.error('Fixture refresh:', e.message);

  } finally {
    refreshingFixtures = false;
  }
}

// STATISTICS

function walkObjects(
  root,
  fn,
  depth = 0,
  seen = new Set()
) {
  if (
    !root ||
    typeof root !== 'object' ||
    depth > 14 ||
    seen.has(root)
  ) {
    return;
  }

  seen.add(root);
  fn(root);

  for (const v of Object.values(root)) {
    walkObjects(v, fn, depth + 1, seen);
  }
}

function statRows(root) {
  const rows = [];

  walkObjects(root, node => {
    if (Array.isArray(node)) return;

    const key = String(
      val(
        node,
        ['key', 'name', 'label', 'type', 'stat_name'],
        ''
      )
    ).toLowerCase();

    const value = val(
      node,
      ['value', 'total', 'display_value', 'home']
    );

    if (
      key &&
      value !== null &&
      value !== undefined &&
      typeof value !== 'object'
    ) {
      rows.push({
        key,
        value: String(value)
      });
    }
  });

  return rows;
}

function numberFor(rows, patterns) {
  for (const row of rows) {
    if (
      patterns.some(p => row.key.includes(p))
    ) {
      const m = row.value.match(
        /-?\d+(?:[.,]\d+)?/
      );

      if (m) {
        const n = Number(
          m[0].replace(',', '.')
        );

        if (Number.isFinite(n)) {
          return n;
        }
      }
    }
  }

  return null;
}

function periodMatches(label, half) {
  const p = String(label || '')
    .toLowerCase()
    .replace(/[ _-]/g, '');

  if (half === 1) {
    return (
      p.includes('firsthalf') ||
      p === '1h' ||
      p === '1sthalf' ||
      p.includes('period1')
    );
  }

  return (
    p.includes('secondhalf') ||
    p === '2h' ||
    p === '2ndhalf' ||
    p.includes('period2')
  );
}

function extractHalfStats(live, full, half) {
  const candidates = [];

  for (const root of [live, full]) {
    walkObjects(root, node => {
      const label = val(
        node,
        ['period', 'half', 'name', 'label', 'type'],
        ''
      );

      if (periodMatches(label, half)) {
        candidates.push(...statRows(node));
      }
    });
  }

  const rows = [
    ...new Map(
      candidates.map(x => [
        `${x.key}:${x.value}`,
        x
      ])
    ).values()
  ];

  const stats = {
    shots: numberFor(
      rows,
      ['total_shots', 'shots_total', 'shots']
    ),

    shotsOnTarget: numberFor(
      rows,
      ['shots_on_target', 'on_target']
    ),

    xg: numberFor(
      rows,
      ['expected_goals', 'xg']
    ),

    corners: numberFor(
      rows,
      ['corner']
    ),

    dangerousAttacks: numberFor(
      rows,
      ['dangerous_attack']
    )
  };

  stats.available = Object.values(stats)
    .some(v => typeof v === 'number');

  stats.reason = stats.available
    ? null
    : 'Bu devreye ait istatistik kaynağı henüz bulunamadı.';

  return stats;
}

// MATCH CLOCK

function readClock(live, match) {
  const clock = live?.clock || {};

  const rawPeriod = String(
    val(
      clock,
      ['period', 'name'],
      val(
        live,
        ['period', 'status'],
        match.status
      )
    ) || ''
  ).toLowerCase();

  let half =
    periodMatches(rawPeriod, 2) ||
    ['2h', 'second_half'].includes(rawPeriod)
      ? 2
      : (
        periodMatches(rawPeriod, 1) ||
        ['1h', 'first_half'].includes(rawPeriod)
          ? 1
          : null
      );

  if (
    !half &&
    ['halftime', 'half_time'].includes(
      normalizeStatus(rawPeriod)
    )
  ) {
    half = 1;
  }

  const minute =
    Number(
      val(
        clock,
        ['minute', 'elapsed'],
        val(
          live,
          ['minute', 'elapsed'],
          match.minute
        )
      )
    ) || 0;

  const added =
    Number(
      val(
        clock,
        ['added_minute', 'stoppage', 'added'],
        val(
          live,
          ['added_minute'],
          match.addedMinute
        )
      )
    ) || 0;

  if (!half) {
    half = minute > 45 ? 2 : 1;
  }

  return {
    half,
    minute,
    added,
    period: rawPeriod,
    display:
      added > 0
        ? `${minute}+${added}`
        : String(minute)
  };
}

// PREDICTION MODEL

function probability(
  stats,
  elapsed,
  remaining,
  half,
  calibration = null
) {
  if (!stats?.available) {
    return {
      available: false,
      reason: stats?.reason || 'İstatistik yok.'
    };
  }

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu devre tamamlandı.'
    };
  }

  let expectedForRemaining = null;
  let method = '';
  let confidence = 'low';

  if (Number.isFinite(stats.xg)) {
    const rate =
      stats.xg / Math.max(5, elapsed);

    expectedForRemaining = rate * remaining;
    method = 'devre xG hızı';
    confidence = 'medium';

  } else if (
    Number.isFinite(stats.shotsOnTarget)
  ) {
    const rate =
      (stats.shotsOnTarget * 0.22) /
      Math.max(5, elapsed);

    expectedForRemaining = rate * remaining;
    method = 'isabetli şut temelli yaklaşık model';

  } else if (Number.isFinite(stats.shots)) {
    const rate =
      (stats.shots * 0.055) /
      Math.max(5, elapsed);

    expectedForRemaining = rate * remaining;
    method = 'şut temelli yaklaşık model';
  }

  if (!Number.isFinite(expectedForRemaining)) {
    return {
      available: false,
      reason: 'Olasılık için yeterli sayısal veri yok.'
    };
  }

  let p =
    1 - Math.exp(-Math.max(0, expectedForRemaining));

  if (Number.isFinite(calibration)) {
    p = Math.max(
      0.01,
      Math.min(0.99, p * calibration)
    );
  }

  const olur =
    Math.round(
      Math.max(0, Math.min(1, p)) * 1000
    ) / 10;

  return {
    available: true,
    half,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    method,
    confidence,
    calibrated: false,
    warning:
      'İlk model tahminidir; yeterli geçmiş sonuç birikmeden doğrulanmış başarı oranı değildir.',
    remainingMinutes: remaining
  };
}

// SUPABASE

async function supabaseRequest(path, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return null;
  }

  const r = await fetch(
    `${SUPABASE_URL}/rest/v1/${path}`,
    {
      ...options,
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
        ...(options.headers || {})
      }
    }
  );

  if (!r.ok) {
    const t = await r.text();

    throw new Error(
      `Supabase ${r.status}: ${t.slice(0, 300)}`
    );
  }

  return r.status === 204
    ? null
    : r.json().catch(() => null);
}

async function saveSnapshot(
  match,
  half,
  clock,
  pred,
  score
) {
  if (
    !SUPABASE_URL ||
    !SUPABASE_KEY ||
    !pred?.available
  ) {
    return;
  }

  const key = `${match.id}:${half}`;
  const stamp = Date.now();

  if (
    stamp - (lastSnapshotAt.get(key) || 0) <
    120000
  ) {
    return;
  }

  lastSnapshotAt.set(key, stamp);

  try {
    await supabaseRequest(
      'goal_radar_prediction_snapshots',
      {
        method: 'POST',
        body: JSON.stringify({
          match_id: match.id,
          half,
          minute: clock.minute,
          added_minute: clock.added,

          goals_so_far:
            Number(score.home || 0) +
            Number(score.away || 0),

          p_raw: pred.olur / 100,
          p_final: pred.olur / 100,
          resolved: false,
          actual_goal_after: null
        })
      }
    );

  } catch (e) {
    console.error('Snapshot save:', e.message);
  }
}

async function resolveSnapshots(
  matchId,
  half,
  actualGoal
) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return;
  }

  try {
    await supabaseRequest(
      `goal_radar_prediction_snapshots?match_id=eq.${encodeURIComponent(matchId)}&half=eq.${half}&resolved=eq.false`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          resolved: true,
          actual_goal_after: Boolean(actualGoal)
        })
      }
    );

  } catch (e) {
    console.error('Snapshot resolve:', e.message);
  }
}

// NOTIFICATIONS

function queueNotification(type, match, payload) {
  notificationQueue.unshift({
    id: `${Date.now()}_${match.id}`,
    type,
    matchId: match.id,
    match: `${match.home} - ${match.away}`,
    payload,
    createdAt: isoNow()
  });

  if (notificationQueue.length > 300) {
    notificationQueue.length = 300;
  }
}

async function sendFcm(title, body, data = {}) {
  if (!FCM_ENABLED) {
    return {
      sent: false,
      reason: 'Firebase daha sonra yapılandırılacak.'
    };
  }

  try {
    if (!firebaseApp) {
      const admin = require('firebase-admin');
      const service = JSON.parse(
        FIREBASE_SERVICE_ACCOUNT
      );

      firebaseApp = admin.apps.length
        ? admin.app()
        : admin.initializeApp({
            credential: admin.credential.cert(service)
          });
    }

    const tokens = [...deviceTokens.values()]
      .map(x => x.token);

    if (!tokens.length) {
      return {
        sent: false,
        reason: 'Kayıtlı cihaz tokenı yok.'
      };
    }

    const result =
      await firebaseApp.messaging()
        .sendEachForMulticast({
          tokens,
          notification: { title, body },
          data: Object.fromEntries(
            Object.entries(data).map(
              ([k, v]) => [k, String(v)]
            )
          )
        });

    return {
      sent: result.successCount,
      failed: result.failureCount
    };

  } catch (e) {
    console.error('FCM:', e.message);

    return {
      sent: false,
      reason: e.message
    };
  }
}

// MATCH ANALYSIS

async function analyzeMatch(match) {
  const [live, fullStats] = await Promise.all([
    pitchGet(
      `/matches/${encodeURIComponent(match.id)}/live`
    ),

    pitchGet(
      `/matches/${encodeURIComponent(match.id)}/stats`
    ).catch(() => null)
  ]);

  const clock = readClock(live, match);

  const firstStats =
    extractHalfStats(live, fullStats, 1);

  const secondStats =
    extractHalfStats(live, fullStats, 2);

  const score = {
    home: val(live, ['score_home'], match.homeScore),
    away: val(live, ['score_away'], match.awayScore)
  };

  const elapsed1 = Math.min(
    45,
    clock.minute +
      (clock.half === 1 ? clock.added : 0)
  );

  const elapsed2 = Math.max(
    0,
    Math.min(
      45,
      clock.minute - 45 +
        (clock.half === 2 ? clock.added : 0)
    )
  );

  const first =
    clock.half === 1
      ? probability(
          firstStats,
          elapsed1,
          Math.max(0, 45 - elapsed1),
          1
        )
      : {
          available: false,
          reason: 'İlk yarı sona erdi.'
        };

  const second =
    clock.half === 2
      ? probability(
          secondStats,
          elapsed2,
          Math.max(0, 45 - elapsed2),
          2
        )
      : {
          available: false,
          reason: 'İkinci yarı henüz başlamadı.'
        };

  const result = {
    available: first.available || second.available,
    matchId: match.id,
    minute: clock.minute,
    addedMinute: clock.added,
    clock: clock.display,
    currentHalf: clock.half,
    period: clock.period,
    score,
    firstHalf: first,
    secondHalf: second,

    stats: {
      firstHalf: firstStats,
      secondHalf: secondStats
    },

    updatedAt: isoNow(),
    source: 'PitchAPI'
  };

  const old = previousScores.get(match.id);

  if (
    old &&
    old.home !== null &&
    old.away !== null &&
    score.home !== null &&
    score.away !== null &&
    (
      Number(score.home) + Number(score.away) >
      Number(old.home) + Number(old.away)
    )
  ) {
    queueNotification(
      'goal',
      match,
      {
        previousScore: old,
        score,
        minute: clock.display
      }
    );

    await sendFcm(
      'Gol oldu!',
      `${match.home} ${score.home}-${score.away} ${match.away}`,
      {
        matchId: match.id,
        type: 'goal'
      }
    );

    lastSnapshotAt.delete(`${match.id}:1`);
    lastSnapshotAt.delete(`${match.id}:2`);
  }

  if (
    old &&
    old.half === 1 &&
    clock.half === 2
  ) {
    await resolveSnapshots(
      match.id,
      1,
      false
    );
  }

  previousScores.set(match.id, {
    home: score.home,
    away: score.away,
    half: clock.half
  });

  await saveSnapshot(
    match,
    clock.half,
    clock,
    clock.half === 1 ? first : second,
    score
  );

  analysisCache.set(match.id, result);
  liveCache.set(match.id, live);

  return result;
}

// LIVE REFRESH

async function refreshLive() {
  if (refreshingLive) return;

  refreshingLive = true;

  try {
    const active = matches.filter(isLive);

    for (const match of active) {
      try {
        await analyzeMatch(match);

      } catch (e) {
        lastError = e.message;

        console.error(
          `Live ${match.id}:`,
          e.message
        );

        if (e.status === 429) {
          await sleep(
            Math.max(
              15,
              Number(e.retryAfter) || 30
            ) * 1000
          );
        }
      }

      await sleep(LIVE_GAP_MS);
    }

    lastLiveRefresh = isoNow();

  } finally {
    refreshingLive = false;
  }
}

// API ROUTES

app.get('/', (_req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'running',
    version: '2.0.0'
  });
});

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),

    match_count: matches.length,
    live_count: matches.filter(isLive).length,

    scheduled_count:
      matches.filter(
        m => m.status === 'scheduled'
      ).length,

    last_fixture_refresh: lastFixtureRefresh,
    last_live_refresh: lastLiveRefresh,
    last_error: lastError,

    pitchapi_configured: Boolean(API_KEY),

    supabase_configured:
      Boolean(SUPABASE_URL && SUPABASE_KEY),

    fcm_configured: FCM_ENABLED
  });
});

app.get('/health/sportmonks', (_req, res) => {
  res.json({
    success: true,
    provider: 'PitchAPI',
    configured: Boolean(API_KEY),
    match_count: matches.length,
    live_count: matches.filter(isLive).length,
    last_error: lastError
  });
});

app.get('/api/sources', (_req, res) => {
  res.json({
    primary: 'PitchAPI',
    configured: Boolean(API_KEY),
    supabase: Boolean(
      SUPABASE_URL && SUPABASE_KEY
    ),
    fcm: FCM_ENABLED
  });
});

app.get('/api/matches', (_req, res) => {
  res.json({
    total: matches.length,
    live: matches.filter(isLive).length,
    matches
  });
});

app.get('/api/matches/today', (_req, res) => {
  const today = utcDate();

  const list = matches.filter(
    m =>
      m.kickoff &&
      m.kickoff.slice(0, 10) === today
  );

  res.json({
    total: list.length,
    matches: list
  });
});

app.get('/api/analysis', (_req, res) => {
  const list = matches
    .filter(isLive)
    .map(m => ({
      ...m,
      analysis: analysisCache.get(m.id) || null
    }));

  res.json({
    success: true,
    total: list.length,
    live_total: list.length,

    analyzed_total: list.filter(
      m => m.analysis?.available
    ).length,

    matches: list
  });
});

app.get('/api/matches/:id', async (req, res) => {
  let m = matches.find(
    x => x.id === req.params.id
  );

  if (!m) {
    try {
      const d = await pitchGet(
        `/matches/${encodeURIComponent(req.params.id)}`
      );

      m = normalizeMatch(d?.match || d);

    } catch (e) {
      return res.status(e.status || 404).json({
        success: false,
        error: e.message
      });
    }
  }

  if (!m) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: m,
    live: liveCache.get(m.id) || null,
    analysis: analysisCache.get(m.id) || null
  });
});

// SOURCE DEBUGGING

app.get('/api/debug/pitch/:id', async (req, res) => {
  try {
    const [detail, live, stats] =
      await Promise.all([
        pitchGet(
          `/matches/${encodeURIComponent(req.params.id)}`
        ),

        pitchGet(
          `/matches/${encodeURIComponent(req.params.id)}/live`
        ).catch(e => ({
          error: e.message
        })),

        pitchGet(
          `/matches/${encodeURIComponent(req.params.id)}/stats`
        ).catch(e => ({
          error: e.message
        }))
      ]);

    res.json({
      detail,
      live,
      stats
    });

  } catch (e) {
    res.status(e.status || 500).json({
      success: false,
      error: e.message
    });
  }
});

// DEVICE REGISTRATION

app.post('/api/devices/register', (req, res) => {
  const token = String(
    req.body?.token || ''
  ).trim();

  if (!token || token.length < 20) {
    return res.status(400).json({
      success: false,
      error: 'Geçerli FCM token gerekli.'
    });
  }

  deviceTokens.set(token, {
    token,
    registeredAt: isoNow()
  });

  res.json({
    success: true,
    registered: true
  });
});

// NOTIFICATIONS

app.get('/api/notifications', (_req, res) => {
  res.json({
    total: notificationQueue.length,
    notifications: notificationQueue
  });
});

// PERFORMANCE

app.get('/api/performance', async (_req, res) => {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.json({
      available: false,
      reason: 'Supabase yapılandırılmadı.',
      resolved: 0
    });
  }

  try {
    const rows = await supabaseRequest(
      'goal_radar_prediction_snapshots?select=half,p_final,actual_goal_after&resolved=eq.true&limit=5000',
      { method: 'GET' }
    ) || [];

    const n = rows.length;

    const correct = rows.filter(
      r =>
        (Number(r.p_final) >= 0.5) ===
        Boolean(r.actual_goal_after)
    ).length;

    const brier = n
      ? rows.reduce(
          (s, r) =>
            s +
            (
              Number(r.p_final) -
              (r.actual_goal_after ? 1 : 0)
            ) ** 2,
          0
        ) / n
      : null;

    res.json({
      available: true,
      resolved: n,

      accuracy: n
        ? Number(
            (correct / n * 100).toFixed(2)
          )
        : null,

      brier_score: brier
    });

  } catch (e) {
    res.status(500).json({
      available: false,
      error: e.message
    });
  }
});

// DASHBOARD

app.get('/dashboard', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>

<style>
body {
  font:15px Arial;
  background:#101827;
  color:white;
  padding:16px
}
.card {
  background:#1d293b;
  padding:14px;
  margin:10px 0;
  border-radius:12px
}
.green { color:#38d982 }
.red { color:#ff6262 }
.muted { color:#aab6c8 }
</style>

<h2>Goal Radar</h2>
<div id="status">Yükleniyor</div>
<div id="list"></div>

<script>
async function load() {
  try {
    const d = await (
      await fetch('/api/analysis')
    ).json();

    document.getElementById('status')
      .textContent = 'Canlı maç: ' + d.total;

    document.getElementById('list').innerHTML =
      d.matches.map(m => {
        const a = m.analysis || {};

        const p = (t, x) =>
          x && x.available
            ? '<p>' + t +
              ': <b class="green">OLUR ' +
              x.olur + '%</b> / ' +
              '<b class="red">OLMAZ ' +
              x.olmaz + '%</b></p>'
            : '<p>' + t + ': Veri bekleniyor</p>';

        return '<div class="card">' +
          '<b>' + m.home + ' - ' + m.away + '</b>' +
          '<p>' + m.homeScore + '-' + m.awayScore +
          ' | ' + (a.clock || m.minute) + '′</p>' +
          p('İlk yarı', a.firstHalf) +
          p('İkinci yarı', a.secondHalf) +
          '<small class="muted">' +
          'Tahminler model çıktısıdır; kalibrasyon ' +
          'verisi birikmelidir.</small>' +
          '</div>';
      }).join('');

  } catch (e) {
    document.getElementById('status')
      .textContent = 'Bağlantı hatası';
  }
}

load();
setInterval(load, 30000);
</script>
</html>`);
});

// SERVER START

async function start() {
  app.listen(PORT, () => {
    console.log(
      `Goal Radar listening on ${PORT}; ` +
      `PitchAPI ${API_KEY ? 'configured' : 'MISSING'}; ` +
      `Supabase ${
        SUPABASE_URL && SUPABASE_KEY
          ? 'configured'
          : 'disabled'
      }; ` +
      `FCM ${FCM_ENABLED ? 'configured' : 'disabled'}`
    );
  });

  await refreshFixtures();
  await refreshLive();

  setInterval(
    refreshFixtures,
    FIXTURE_REFRESH_MS
  );

  setInterval(
    refreshLive,
    LIVE_REFRESH_MS
  );
}

start().catch(e => {
  console.error('Startup error:', e);
  process.exit(1);
});
