
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);

const PITCH_KEY =
  process.env.PITCHAPI_API_KEY ||
  process.env.PITCHAPI_KEY ||
  process.env.PITCH_API_KEY ||
  '';

const PITCH_BASE = (
  process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev'
).replace(/\/+$/, '');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  '';

const FIXTURE_REFRESH_MS = 3 * 60 * 1000;
const LIVE_REFRESH_MS = 90 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

const matches = new Map();
const liveSnapshots = new Map();

let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastRefreshError = null;
let fixtureRefreshRunning = false;
let liveRefreshRunning = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function unwrap(json) {
  return json && Object.prototype.hasOwnProperty.call(json, 'data')
    ? json.data
    : json;
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  let json;
  try {
    json = await response.json();
  } catch {
    throw new Error(`Geçersiz JSON yanıtı: HTTP ${response.status}`);
  }

  if (!response.ok) {
    const error = json?.error || {};
    const message = error.message || `HTTP ${response.status}`;
    const code = error.code || 'API_ERROR';
    const err = new Error(`${code}: ${message}`);
    err.status = response.status;
    err.code = code;
    err.retryAfter = response.headers.get('retry-after');
    throw err;
  }

  return unwrap(json);
}

async function pitchGet(path) {
  if (!PITCH_KEY) throw new Error('PITCHAPI_API_KEY ayarlanmamış.');

  return fetchJson(`${PITCH_BASE}/v1${path}`, {
    'X-API-KEY': PITCH_KEY,
    Accept: 'application/json'
  });
}

function supabaseReady() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

async function supabaseRequest(path, options = {}) {
  if (!supabaseReady()) {
    throw new Error('Supabase URL veya sunucu anahtarı eksik.');
  }

  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: options.method || 'GET',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: options.prefer || 'return=minimal',
      ...(options.headers || {})
    },
    body: options.body === undefined
      ? undefined
      : JSON.stringify(options.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  const bodyText = await response.text();

  if (!response.ok) {
    throw new Error(
      `Supabase HTTP ${response.status}: ${bodyText.slice(0, 400)}`
    );
  }

  if (!bodyText) return null;

  try {
    return JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
}

function teamName(team) {
  if (!team) return 'Bilinmiyor';
  if (typeof team === 'string') return team;
  return team.name || team.short_name || 'Bilinmiyor';
}

function normalStatus(value) {
  const s = String(value || '').toLowerCase();

  if (
    ['finished', 'ft', 'full_time', 'full-time', 'ended', 'after_extra_time',
      'after_penalties'].includes(s)
  ) return 'finished';

  if (
    ['started', 'live', 'in_play', '1h', '2h', 'ht', 'half_time',
      'half-time', 'inplay'].includes(s)
  ) return 'live';

  if (
    ['postponed', 'cancelled', 'canceled', 'abandoned', 'suspended'].includes(s)
  ) return s;

  return 'scheduled';
}

function normalizeFixture(m) {
  const id = String(m.id || '');
  if (!id) return null;

  const status = normalStatus(m.status);

  return {
    id: `pitch_${id}`,
    providerId: id,
    provider: 'PitchAPI',
    league: m.league?.name || m.league?.title || 'Bilinmeyen Lig',
    leagueId: m.league?.id || null,
    home: teamName(m.home_team),
    away: teamName(m.away_team),
    homeTeamId: m.home_team?.id || null,
    awayTeamId: m.away_team?.id || null,
    status,
    providerStatus: m.status || null,
    minute: null,
    addedMinute: 0,
    minuteDisplay: null,
    homeScore: m.score_home ?? null,
    awayScore: m.score_away ?? null,
    timeUtc: m.time_utc || null,
    statistics: null,
    predictions: null,
    updatedAt: new Date().toISOString()
  };
}

function isLiveCandidate(match) {
  return match && match.status === 'live' && match.providerId;
}

function isFinishedStatus(status) {
  return normalStatus(status) === 'finished';
}

async function refreshFixtures() {
  if (fixtureRefreshRunning) return;
  fixtureRefreshRunning = true;

  try {
    const dates = [utcDate(-1), utcDate(0), utcDate(1)];
    const found = new Map();

    for (const date of dates) {
      try {
        const data = await pitchGet(`/date/${date}?status=all`);
        const list = Array.isArray(data?.matches) ? data.matches : [];

        for (const item of list) {
          const normalized = normalizeFixture(item);
          if (!normalized) continue;

          if (isFinishedStatus(normalized.status)) continue;
          found.set(normalized.id, normalized);
        }
      } catch (error) {
        console.error(`PitchAPI fikstür hatası (${date}):`, error.message);
        lastRefreshError = error.message;
      }

      await sleep(250);
    }

    for (const [id, oldMatch] of matches.entries()) {
      if (oldMatch.status === 'live' && !found.has(id)) {
        found.set(id, oldMatch);
      }
    }

    matches.clear();
    for (const [id, match] of found.entries()) {
      matches.set(id, match);
    }

    lastFixtureRefresh = Date.now();
  } catch (error) {
    lastRefreshError = error.message;
    console.error('Fikstür yenileme hatası:', error.message);
  } finally {
    fixtureRefreshRunning = false;
  }
}

function parseNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  const match = String(value).replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;

  const number = Number(match[0]);
  return Number.isFinite(number) ? number : null;
}

function normKey(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function findStat(statList, aliases) {
  if (!Array.isArray(statList)) return null;

  const wanted = aliases.map(normKey);

  for (const stat of statList) {
    const key = normKey(stat.key);
    const title = normKey(stat.title);

    if (
      wanted.includes(key) ||
      wanted.includes(title) ||
      wanted.some(alias => key.includes(alias) || title.includes(alias))
    ) {
      const home = parseNumber(stat.home);
      const away = parseNumber(stat.away);

      if (home === null && away === null) continue;

      return {
        home,
        away,
        total: (home || 0) + (away || 0)
      };
    }
  }

  return null;
}

function collectHalfStats(statList) {
  const totalShots = findStat(statList, [
    'total_shots', 'total shots', 'shots', 'totalshots'
  ]);

  const shotsOnTarget = findStat(statList, [
    'shots_on_target', 'shots on target', 'shotsontarget', 'on_target'
  ]);

  const corners = findStat(statList, [
    'corner_kicks', 'corners', 'corner kicks', 'corner'
  ]);

  const bigChances = findStat(statList, [
    'big_chances', 'big chances', 'bigchances'
  ]);

  const expectedGoals = findStat(statList, [
    'expected_goals', 'expected goals', 'xg', 'expectedgoals'
  ]);

  const stats = {
    totalShots: totalShots?.total ?? null,
    shotsOnTarget: shotsOnTarget?.total ?? null,
    corners: corners?.total ?? null,
    bigChances: bigChances?.total ?? null,
    xg: expectedGoals?.total ?? null
  };

  const availableFields = Object.values(stats).filter(v => v !== null).length;

  return {
    ...stats,
    availableFields,
    source: 'PitchAPI half-specific statistics'
  };
}

function getCurrentHalf(period) {
  const p = normKey(period);

  if (
    p === '1h' ||
    p.includes('firsthalf') ||
    p === 'first' ||
    p === '1sthalf'
  ) return 1;

  if (
    p === '2h' ||
    p.includes('secondhalf') ||
    p === 'second' ||
    p === '2ndhalf'
  ) return 2;

  return null;
}

function getClock(live) {
  const clock = live?.clock;
  if (!clock) return null;

  let minute = Number(clock.minute);
  let added = Number(clock.added || 0);

  if (!Number.isFinite(minute)) return null;
  if (!Number.isFinite(added)) added = 0;

  const half = getCurrentHalf(clock.period);

  // Bazı kaynak biçimlerinde ikinci yarı dakikası 1-45 olarak gelebilir.
  if (half === 2 && minute <= 45) minute += 45;

  return {
    half,
    minute,
    added,
    display: clock.display || `${minute}'`,
    period: clock.period || null,
    elapsedSeconds: clock.elapsed_seconds ?? null
  };
}

function remainingMinutes(clock) {
  if (!clock || !clock.half) return 0;

  if (clock.half === 1) {
    return Math.max(0, 45 - clock.minute + clock.added);
  }

  return Math.max(0, 90 - clock.minute + clock.added);
}

function halfElapsedMinutes(clock) {
  if (!clock) return 0;

  if (clock.half === 1) {
    return Math.max(1, clock.minute + clock.added);
  }

  return Math.max(1, clock.minute - 45 + clock.added);
}

function calculateRawProbability(stats, clock) {
  if (!stats || stats.availableFields === 0) {
    return {
      available: false,
      reason: 'Bu yarıya ait canlı istatistik verisi henüz yok.'
    };
  }

  const remaining = remainingMinutes(clock);
  const elapsed = halfElapsedMinutes(clock);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu yarının süresi tamamlandı.'
    };
  }

  const shots = stats.totalShots ?? 0;
  const onTarget = stats.shotsOnTarget ?? 0;
  const corners = stats.corners ?? 0;
  const bigChances = stats.bigChances ?? 0;
  const xg = stats.xg ?? 0;

  // Deneysel canlı model. Lig/takım geçmişinden tahmin üretmez.
  const pressure =
    (xg * 0.55) +
    (onTarget * 0.10) +
    (shots * 0.015) +
    (corners * 0.025) +
    (bigChances * 0.18);

  const perMinuteIntensity =
    0.006 + (pressure / elapsed) * 0.80;

  const lambda = Math.max(
    0.001,
    perMinuteIntensity * remaining
  );

  let probability = 1 - Math.exp(-lambda);

  probability = Math.max(0.01, Math.min(0.90, probability));

  return {
    available: true,
    rawProbability: probability,
    remainingMinutes: remaining,
    elapsedMinutes: elapsed,
    statsUsed: stats,
    method: 'experimental-live-stats-v4',
    calibrated: false
  };
}

async function getCalibration(half, rawProbability) {
  if (!supabaseReady()) {
    return {
      probability: rawProbability,
      calibrated: false,
      sampleCount: 0
    };
  }

  try {
    const path =
      `goal_radar_prediction_snapshots` +
      `?select=p_raw,actual_goal_after` +
      `&half=eq.${half}` +
      `&resolved=eq.true` +
      `&order=created_at.desc` +
      `&limit=1000`;

    const rows = await supabaseRequest(path);

    if (!Array.isArray(rows)) {
      return {
        probability: rawProbability,
        calibrated: false,
        sampleCount: 0
      };
    }

    const bucket = Math.floor(rawProbability * 10);

    const relevant = rows.filter(row => {
      const p = Number(row.p_raw);
      return Number.isFinite(p) && Math.floor(p * 10) === bucket;
    });

    if (relevant.length < 30) {
      return {
        probability: rawProbability,
        calibrated: false,
        sampleCount: relevant.length
      };
    }

    const yesCount = relevant.filter(
      row => row.actual_goal_after === true
    ).length;

    // Laplace düzeltmesi: küçük örneklemde aşırı uç değerleri yumuşatır.
    const calibratedProbability =
      (yesCount + 1) / (relevant.length + 2);

    return {
      probability: Math.max(
        0.01,
        Math.min(0.90, calibratedProbability)
      ),
      calibrated: true,
      sampleCount: relevant.length
    };
  } catch (error) {
    console.error('Kalibrasyon okuma hatası:', error.message);

    return {
      probability: rawProbability,
      calibrated: false,
      sampleCount: 0
    };
  }
}

function countHalfGoals(events, half) {
  if (!Array.isArray(events)) return null;

  return events.filter(event => {
    const type = normKey(event.type || event.event_type || '');
    const minute = Number(event.minute);

    if (!Number.isFinite(minute)) return false;

    const isGoal = type === 'goal' || type === 'owngoal';
    if (!isGoal) return false;

    if (half === 1) return minute <= 45;
    if (half === 2) return minute > 45 && minute <= 120;

    return false;
  }).length;
}

async function savePredictionSnapshot(matchId, half, clock, goalsSoFar, raw, final) {
  if (!supabaseReady()) return;

  try {
    const row = {
      match_id: matchId,
      half,
      minute: clock.minute,
      added_minute: clock.added,
      goals_so_far: goalsSoFar,
      p_raw: Number(raw.toFixed(5)),
      p_final: Number(final.toFixed(5)),
      resolved: false,
      actual_goal_after: null
    };

    await supabaseRequest(
      'goal_radar_prediction_snapshots?on_conflict=match_id,half,minute,added_minute',
      {
        method: 'POST',
        body: row,
        prefer: 'resolution=merge-duplicates,return=minimal'
      }
    );
  } catch (error) {
    console.error('Tahmin kaydetme hatası:', error.message);
  }
}

async function resolveHalf(matchId, half, finalGoals) {
  if (!supabaseReady() || finalGoals === null) return;

  try {
    const path =
      `goal_radar_prediction_snapshots` +
      `?select=id,goals_so_far` +
      `&match_id=eq.${encodeURIComponent(matchId)}` +
      `&half=eq.${half}` +
      `&resolved=eq.false`;

    const rows = await supabaseRequest(path);

    if (!Array.isArray(rows) || rows.length === 0) return;

    const yesIds = [];
    const noIds = [];

    for (const row of rows) {
      const happened = finalGoals > Number(row.goals_so_far || 0);
      (happened ? yesIds : noIds).push(row.id);
    }

    if (yesIds.length) {
      await supabaseRequest(
        `goal_radar_prediction_snapshots?id=in.(${yesIds.join(',')})`,
        {
          method: 'PATCH',
          body: {
            resolved: true,
            actual_goal_after: true
          }
        }
      );
    }

    if (noIds.length) {
      await supabaseRequest(
        `goal_radar_prediction_snapshots?id=in.(${noIds.join(',')})`,
        {
          method: 'PATCH',
          body: {
            resolved: true,
            actual_goal_after: false
          }
        }
      );
    }
  } catch (error) {
    console.error('Tahmin sonucu kaydetme hatası:', error.message);
  }
}

function makePrediction(probability, details) {
  const yes = Math.round(probability * 100);
  const no = 100 - yes;

  return {
    available: true,
    olur: yes,
    olmaz: no,
    yesPercent: yes,
    noPercent: no,
    goalProbability: yes,
    noGoalProbability: no,
    label: yes >= 50 ? 'OLUR' : 'OLMAZ',
    remainingMinutes: details.remainingMinutes,
    statsUsed: details.statsUsed,
    method: details.method,
    calibrated: details.calibrated,
    calibrationSamples: details.calibrationSamples || 0
  };
}

function unavailablePrediction(reason) {
  return {
    available: false,
    olur: null,
    olmaz: null,
    yesPercent: null,
    noPercent: null,
    goalProbability: null,
    noGoalProbability: null,
    label: 'VERİ BEKLENİYOR',
    reason
  };
}

async function buildPrediction(match, live) {
  const clock = getClock(live);
  const events = live?.events || [];

  if (!clock) {
    return {
      currentHalf: null,
      firstHalf: null,
      remainingMatch: null,
      reason: 'Canlı maç saati henüz alınamadı.'
    };
  }

  // İlk yarı kapandıysa ikinci yarıya ait istatistikler ayrı değerlendirilir.
  if (clock.half === 2) {
    const firstGoals = countHalfGoals(events, 1);
    await resolveHalf(match.providerId, 1, firstGoals);
  }

  if (normalStatus(live.status) === 'finished') {
    const firstGoals = countHalfGoals(events, 1);
    const secondGoals = countHalfGoals(events, 2);

    await resolveHalf(match.providerId, 1, firstGoals);
    await resolveHalf(match.providerId, 2, secondGoals);

    return {
      currentHalf: null,
      firstHalf: null,
      remainingMatch: null,
      reason: 'Maç tamamlandı.'
    };
  }

  if (!clock.half) {
    return {
      currentHalf: null,
      firstHalf: null,
      remainingMatch: null,
      reason: 'Devre arası veya uzatma bölümü. Yeni yarı bekleniyor.'
    };
  }

  const halfStats = live.stats_halves
    ? (clock.half === 1
      ? live.stats_halves.first
      : live.stats_halves.second)
    : null;

  const stats = collectHalfStats(halfStats);

  const rawResult = calculateRawProbability(stats, clock);

  if (!rawResult.available) {
    const unavailable = unavailablePrediction(rawResult.reason);

    return {
      currentHalf: unavailable,
      firstHalf: clock.half === 1 ? unavailable : null,
      remainingMatch: clock.half === 2 ? unavailable : null,
      reason: rawResult.reason
    };
  }

  const calibration = await getCalibration(
    clock.half,
    rawResult.rawProbability
  );

  const goalsSoFar = countHalfGoals(events, clock.half);

  if (goalsSoFar !== null) {
    await savePredictionSnapshot(
      match.providerId,
      clock.half,
      clock,
      goalsSoFar,
      rawResult.rawProbability,
      calibration.probability
    );
  }

  const details = {
    remainingMinutes: rawResult.remainingMinutes,
    statsUsed: rawResult.statsUsed,
    method: rawResult.method,
    calibrated: calibration.calibrated,
    calibrationSamples: calibration.sampleCount
  };

  const prediction = makePrediction(
    calibration.probability,
    details
  );

  return {
    currentHalf: prediction,
    firstHalf: clock.half === 1 ? prediction : null,
    remainingMatch: clock.half === 2 ? prediction : null,
    reason: null
  };
}

async function refreshLiveMatches() {
  if (liveRefreshRunning) return;
  liveRefreshRunning = true;

  try {
    const candidates = [...matches.values()].filter(isLiveCandidate);

    for (const match of candidates) {
      try {
        const live = await pitchGet(
          `/matches/${encodeURIComponent(match.providerId)}/live`
        );

        if (!live || live.live === false) {
          if (normalStatus(live?.status) === 'finished') {
            matches.delete(match.id);
          }
          continue;
        }

        const clock = getClock(live);

        match.status = normalStatus(live.status);
        match.minute = clock?.minute ?? null;
        match.addedMinute = clock?.added ?? 0;
        match.minuteDisplay = clock?.display ?? null;
        match.homeScore = live.score_home ?? match.homeScore;
        match.awayScore = live.score_away ?? match.awayScore;
        match.updatedAt = new Date().toISOString();

        const predictions = await buildPrediction(match, live);

        match.predictions = predictions;
        match.statistics = clock?.half
          ? collectHalfStats(
              clock.half === 1
                ? live.stats_halves?.first
                : live.stats_halves?.second
            )
          : null;

        match.liveData = {
          stale: live.stale ?? false,
          ageSeconds: live.age_seconds ?? null,
          fetchedAt: live.fetched_at ?? null,
          period: live.clock?.period ?? null
        };

        liveSnapshots.set(match.id, live);

        if (normalStatus(live.status) === 'finished') {
          matches.delete(match.id);
          liveSnapshots.delete(match.id);
        }
      } catch (error) {
        console.error(
          `Canlı maç hatası (${match.home} - ${match.away}):`,
          error.message
        );

        if (error.status === 429) {
          console.warn('PitchAPI 429: Retry-After:', error.retryAfter);
        }
      }

      await sleep(300);
    }

    lastLiveRefresh = Date.now();
  } catch (error) {
    lastRefreshError = error.message;
    console.error('Canlı maç yenileme hatası:', error.message);
  } finally {
    liveRefreshRunning = false;
  }
}

async function refreshAll() {
  await refreshFixtures();
  await refreshLiveMatches();
}

function activeMatches() {
  return [...matches.values()]
    .filter(match => !isFinishedStatus(match.status))
    .sort((a, b) => {
      if (a.status === 'live' && b.status !== 'live') return -1;
      if (b.status === 'live' && a.status !== 'live') return 1;
      return String(a.timeUtc || '').localeCompare(String(b.timeUtc || ''));
    });
}

function sourceStatus() {
  return {
    PitchAPI: {
      configured: Boolean(PITCH_KEY),
      role: 'primary',
      active: Boolean(PITCH_KEY)
    },
    GoalAPI: {
      configured: Boolean(process.env.GOALAPI_KEY || process.env.GOAL_API_KEY),
      role: 'disabled',
      active: false,
      note: 'Bu sürümde aktif veri kaynağı olarak kullanılmıyor.'
    },
    SportAPI: {
      configured: Boolean(process.env.SPORTAPI_KEY || process.env.SPORT_API_KEY),
      role: 'disabled',
      active: false,
      note: 'Bu sürümde aktif veri kaynağı olarak kullanılmıyor.'
    },
    Supabase: {
      configured: supabaseReady(),
      role: 'calibration-storage',
      active: supabaseReady()
    }
  };
}

function healthData() {
  const list = activeMatches();

  return {
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    matchCount: list.length,
    activeMatchCount: list.length,
    liveMatchCount: list.filter(m => m.status === 'live').length,
    lastFixtureRefresh,
    lastLiveRefresh,
    lastRefreshError,
    sources: sourceStatus()
  };
}

// --------------------------------------------------
// API ROUTES
// --------------------------------------------------

app.get('/', (req, res) => {
  res.send(`
    <html lang="tr">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Goal Radar</title>
        <style>
          body{font-family:Arial;background:#101820;color:#fff;padding:24px}
          a{color:#65d68a} .card{background:#1d2b36;padding:16px;
          border-radius:12px;margin:12px 0}
        </style>
      </head>
      <body>
        <h1>Goal Radar aktif</h1>
        <p>Canlı maç analiz sunucusu çalışıyor.</p>
        <div class="card"><a href="/health">Sunucu sağlık durumu</a></div>
        <div class="card"><a href="/api/matches">Maç listesi</a></div>
        <div class="card"><a href="/api/analysis">Canlı analiz</a></div>
        <div class="card"><a href="/dashboard">Yönetim ekranı</a></div>
      </body>
    </html>
  `);
});

app.get('/health', (req, res) => {
  res.json(healthData());
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    ...healthData(),
    note: 'Eski uygulama uyumluluk adresi. Aktif ana kaynak PitchAPI.'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: sourceStatus()
  });
});

app.get('/api/matches', (req, res) => {
  const list = activeMatches();

  res.json({
    success: true,
    total: list.length,
    matches: list
  });
});

app.get('/api/matches/today', (req, res) => {
  const list = activeMatches();

  res.json({
    success: true,
    total: list.length,
    matches: list
  });
});

app.get('/api/analysis', (req, res) => {
  const list = activeMatches().filter(m => m.status === 'live');

  res.json({
    success: true,
    total: list.length,
    matches: list,
    updatedAt: new Date().toISOString()
  });
});

app.get('/api/matches/:id', (req, res) => {
  const id = req.params.id;
  const match = matches.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı veya tamamlanmış.'
    });
  }

  res.json({
    success: true,
    match,
    live: liveSnapshots.get(id) || null
  });
});

app.get('/dashboard', (req, res) => {
  res.send(`
    <!doctype html>
    <html lang="tr">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Goal Radar Dashboard</title>
      <style>
        body{font-family:Arial;background:#101820;color:#fff;margin:0;padding:18px}
        h1{font-size:24px}
        .box{background:#1c2b36;border-radius:12px;padding:14px;margin:12px 0}
        .match{border-bottom:1px solid #394b57;padding:12px 0}
        .green{color:#50d890}.red{color:#ff7777}
        .muted{color:#aab8c2;font-size:13px}
        a{color:#7ddda4}
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <div class="box" id="health">Sunucu bilgileri yükleniyor...</div>
      <div class="box">
        <h3>Canlı maçlar</h3>
        <div id="matches">Maçlar yükleniyor...</div>
      </div>
      <p><a href="/api/analysis">API analiz verisi</a></p>
      <script>
        async function load(){
          try{
            const h=await fetch('/health').then(r=>r.json());
            document.getElementById('health').innerHTML =
              '<b>Sunucu:</b> '+h.status+
              '<br><b>Toplam aktif maç:</b> '+h.activeMatchCount+
              '<br><b>Canlı maç:</b> '+h.liveMatchCount+
              '<br><b>Supabase:</b> '+(h.sources.Supabase.active?'Bağlı':'Bağlı değil')+
              '<br><b>Son hata:</b> '+(h.lastRefreshError||'Yok');

            const data=await fetch('/api/analysis').then(r=>r.json());
            const target=document.getElementById('matches');

            if(!data.matches.length){
              target.textContent='Şu anda canlı maç bulunmuyor.';
              return;
            }

            target.innerHTML=data.matches.map(m=>{
              const p=m.predictions?.currentHalf;
              const prediction=p && p.available
                ? '<span class="'+(p.olur>=50?'green':'red')+'">'+
                  'OLUR %'+p.olur+' / OLMAZ %'+p.olmaz+'</span>'
                : '<span class="muted">'+
                  (p?.reason||m.predictions?.reason||'Tahmin verisi bekleniyor')+
                  '</span>';

              return '<div class="match"><b>'+m.home+' '+m.homeScore+
                ' - '+m.awayScore+' '+m.away+'</b>'+
                '<br><span class="muted">'+m.league+' · '+
                (m.minuteDisplay||'Canlı')+'</span><br>'+prediction+'</div>';
            }).join('');
          }catch(e){
            document.getElementById('health').textContent=e.message;
          }
        }
        load();
        setInterval(load,30000);
      </script>
    </body>
    </html>
  `);
});

// --------------------------------------------------
// START
// --------------------------------------------------

app.listen(PORT, async () => {
  console.log(`Goal Radar aktif. Port: ${PORT}`);
  console.log(`PitchAPI anahtarı: ${PITCH_KEY ? 'AYARLI' : 'EKSIK'}`);
  console.log(`Supabase: ${supabaseReady() ? 'AYARLI' : 'EKSIK'}`);

  await refreshAll();

  setInterval(refreshFixtures, FIXTURE_REFRESH_MS);
  setInterval(refreshLiveMatches, LIVE_REFRESH_MS);
});
