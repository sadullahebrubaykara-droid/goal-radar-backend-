'use strict';

/*
 * GOAL RADAR / GOL PUSULA
 * Backend: Express + PitchAPI + optional Supabase
 * Node.js 18+
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 3000);

const API_KEY = String(
  process.env.PITCHAPI_KEY ||
  process.env.PITCHAPI_API_KEY ||
  ''
).trim();

const API_BASE = String(
  process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev'
).trim().replace(/\/+$/, '') + '/v1';

const SUPABASE_URL = String(process.env.SUPABASE_URL || '')
  .trim().replace(/\/+$/, '');

const SUPABASE_KEY = String(
  process.env.SUPABASE_SERVICE_ROLE_KEY || ''
).trim();

const SNAPSHOT_TABLE = 'goal_radar_prediction_snapshots';

const FIXTURE_REFRESH_MS = 180000;
const LIVE_REFRESH_MS = 30000;
const LIVE_REQUEST_GAP_MS = 1100;
const REQUEST_TIMEOUT_MS = 15000;

const matches = new Map();
const liveSnapshots = new Map();
const notificationEvents = [];

let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastError = null;
let lastFixtureCount = 0;
let lastLiveCount = 0;
let fixtureRefreshRunning = false;
let liveRefreshRunning = false;
let lastFixtureAttempt = 0;
let lastLiveAttempt = 0;

const startedAt = Date.now();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isoNow() {
  return new Date().toISOString();
}

function cleanText(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  return String(value).trim() || fallback;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function unwrap(payload) {
  if (payload && payload.data !== undefined) return payload.data;
  return payload;
}

function arrayFrom(payload) {
  const data = unwrap(payload);

  if (Array.isArray(data)) return data;

  if (data && typeof data === 'object') {
    for (const key of ['matches', 'fixtures', 'results', 'items']) {
      if (Array.isArray(data[key])) return data[key];
    }
  }

  return [];
}

function getStatus(raw) {
  const value = cleanText(
    raw.status ||
    raw.match_status ||
    raw.state ||
    raw.fixture_status,
    'unknown'
  ).toLowerCase();

  if (
    ['finished', 'ft', 'full_time', 'after_extra_time',
      'after_penalties', 'aet', 'pen'].includes(value)
  ) return 'finished';

  if (
    ['not_started', 'upcoming', 'scheduled', 'NS',
      'timed', 'fixture'].includes(value)
  ) return 'scheduled';

  if (
    ['live', 'in_play', 'started', '1h', '2h', 'ht',
      'half_time', 'extra_time', 'et', 'break'].includes(value)
  ) return 'live';

  if (raw.live === true || raw.is_live === true) return 'live';

  return 'unknown';
}

function getTeamName(team, fallback) {
  if (typeof team === 'string') return team;

  if (team && typeof team === 'object') {
    return cleanText(
      team.name || team.team_name || team.title || team.isim,
      fallback
    );
  }

  return fallback;
}

function getTeamId(team) {
  if (team && typeof team === 'object') {
    return team.id ?? team.team_id ?? null;
  }
  return null;
}

function normalizeMatch(raw) {
  const home = raw.home_team || raw.home || raw.homeTeam ||
    raw.ev_takimi || raw.ev_sahibi || {};

  const away = raw.away_team || raw.away || raw.awayTeam ||
    raw.deplasman_takimi || raw.deplasman || {};

  const league = raw.league || raw.competition || raw.tournament ||
    raw.lig || {};

  const id = raw.id ?? raw.match_id ?? raw.fixture_id ?? raw.event_id;

  if (id === null || id === undefined) return null;

  const status = getStatus(raw);

  const scoreHome = numberOrNull(
    raw.score_home ?? raw.home_score ?? raw.goals_home ??
    raw.ev_skor ?? raw.home_goals
  );

  const scoreAway = numberOrNull(
    raw.score_away ?? raw.away_score ?? raw.goals_away ??
    raw.deplasman_skor ?? raw.away_goals
  );

  return {
    id: String(id),
    home_team: getTeamName(home, 'Ev sahibi'),
    away_team: getTeamName(away, 'Deplasman'),
    home_team_id: getTeamId(home),
    away_team_id: getTeamId(away),
    league: getTeamName(league, 'Lig bilgisi yok'),
    league_id: league && typeof league === 'object'
      ? league.id ?? league.league_id ?? null
      : null,
    league_image: league && typeof league === 'object'
      ? league.image_url || league.logo || null
      : null,
    home_image: home && typeof home === 'object'
      ? home.image_url || home.logo || null
      : null,
    away_image: away && typeof away === 'object'
      ? away.image_url || away.logo || null
      : null,
    time_utc: raw.time_utc || raw.date || raw.start_time ||
      raw.match_date || null,
    status,
    source_status: cleanText(raw.status, 'unknown'),
    minute: null,
    added_minute: 0,
    score_home: scoreHome,
    score_away: scoreAway,
    total_goals: (scoreHome ?? 0) + (scoreAway ?? 0),
    raw
  };
}

async function pitchRequest(path) {
  if (!API_KEY) {
    throw new Error('PitchAPI anahtarı bulunamadı. Render ortam değişkenlerini kontrol et.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  let response;

  try {
    response = await fetch(API_BASE + path, {
      method: 'GET',
      headers: {
        'X-API-KEY': API_KEY,
        'Accept': 'application/json'
      },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  let body;

  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`PitchAPI geçersiz JSON döndürdü. HTTP ${response.status}`);
  }

  if (!response.ok) {
    const message = body?.error?.message ||
      body?.message ||
      `PitchAPI HTTP ${response.status}`;

    const error = new Error(message);
    error.status = response.status;

    const retryAfter = response.headers.get('retry-after');
    error.retryAfter = retryAfter ? Number(retryAfter) : null;

    throw error;
  }

  return unwrap(body);
}

function utcDate(offsetDays = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);

  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');

  return `${year}-${month}-${day}`;
}

async function refreshFixtures(force = false) {
  if (fixtureRefreshRunning) return;

  if (!force && Date.now() - lastFixtureAttempt < FIXTURE_REFRESH_MS) {
    return;
  }

  fixtureRefreshRunning = true;
  lastFixtureAttempt = Date.now();

  try {
    const dateOffsets = [-1, 0, 1];
    const all = new Map();

    for (const offset of dateOffsets) {
      const date = utcDate(offset);
      const result = await pitchRequest(
        `/date/${date}?status=all`
      );

      for (const raw of arrayFrom(result)) {
        const match = normalizeMatch(raw);
        if (match) all.set(match.id, match);
      }
    }

    for (const [id, match] of all) {
      const previous = matches.get(id);

      if (previous) {
        match.minute = previous.minute;
        match.added_minute = previous.added_minute;
      }

      matches.set(id, match);
    }

    // Bitmiş maçları aktif listeden kaldır.
    for (const [id, match] of matches) {
      if (match.status === 'finished') {
        matches.delete(id);
        liveSnapshots.delete(id);
      }
    }

    lastFixtureCount = matches.size;
    lastFixtureRefresh = isoNow();
    lastError = null;
  } catch (error) {
    lastError = error.message;
    console.error('Fixture yenileme hatası:', error.message);
  } finally {
    fixtureRefreshRunning = false;
  }
}

function parseClock(snapshot) {
  const clock = snapshot.clock || snapshot.time || snapshot.elapsed ||
    snapshot.match_clock || {};

  let minute = null;
  let added = 0;

  if (typeof clock === 'number' || typeof clock === 'string') {
    const match = String(clock).match(/(\d+)(?:\+(\d+))?/);
    if (match) {
      minute = Number(match[1]);
      added = Number(match[2] || 0);
    }
  } else if (clock && typeof clock === 'object') {
    minute = numberOrNull(
      clock.minute ?? clock.elapsed ?? clock.elapsed_minutes
    );

    added = numberOrNull(
      clock.added ?? clock.added_time ?? clock.extra_minute
    ) || 0;
  }

  if (minute === null) {
    minute = numberOrNull(
      snapshot.minute ?? snapshot.elapsed ?? snapshot.elapsed_minute
    );
  }

  return {
    minute,
    added_minute: added
  };
}

function getHalfNumber(snapshot, match) {
  const period = cleanText(
    snapshot.period ||
    snapshot.current_period ||
    snapshot.match_period ||
    snapshot.status,
    ''
  ).toLowerCase();

  if (
    period.includes('2h') ||
    period.includes('second') ||
    period.includes('2nd') ||
    period.includes('second_half')
  ) return 2;

  if (
    period.includes('1h') ||
    period.includes('first') ||
    period.includes('1st') ||
    period.includes('first_half')
  ) return 1;

  const clock = parseClock(snapshot);

  if (period.includes('half_time') || period === 'ht') return 0;

  if (clock.minute !== null && clock.minute <= 45) return 1;
  if (clock.minute !== null && clock.minute > 45) return 2;

  return null;
}

function findHalfObject(snapshot, half) {
  const candidates = half === 1
    ? [
        snapshot.first_half,
        snapshot.firstHalf,
        snapshot.half_1,
        snapshot.periods?.first_half,
        snapshot.periods?.['1'],
        snapshot.statistics?.first_half
      ]
    : [
        snapshot.second_half,
        snapshot.secondHalf,
        snapshot.half_2,
        snapshot.periods?.second_half,
        snapshot.periods?.['2'],
        snapshot.statistics?.second_half
      ];

  return candidates.find(x => x && typeof x === 'object') || null;
}

function parseStatNumber(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'object') {
    return parseStatNumber(
      value.value ?? value.total ?? value.amount ?? value.stat
    );
  }

  const text = String(value).trim();
  if (!text || text === '-') return null;

  const percent = text.match(/-?\d+(?:[.,]\d+)?/);
  if (!percent) return null;

  const n = Number(percent[0].replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function statName(stat) {
  return cleanText(
    stat.name || stat.type || stat.label || stat.key,
    ''
  ).toLowerCase().replace(/[\s_-]+/g, '');
}

function extractXgFromObject(obj) {
  if (!obj || typeof obj !== 'object') return null;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const name = statName(item);
      if (name === 'xg' || name.includes('expectedgoals')) {
        const value = parseStatNumber(
          item.value ?? item.home ?? item.total
        );
        if (value !== null) return value;
      }
    }
  }

  for (const [key, value] of Object.entries(obj)) {
    const normalized = key.toLowerCase().replace(/[\s_-]+/g, '');

    if (normalized === 'xg' || normalized.includes('expectedgoals')) {
      const parsed = parseStatNumber(value);
      if (parsed !== null) return parsed;
    }

    if (value && typeof value === 'object') {
      const nested = extractXgFromObject(value);
      if (nested !== null) return nested;
    }
  }

  return null;
}

function getHalfStats(snapshot, half) {
  const halfObject = findHalfObject(snapshot, half);

  // Sadece ilgili devre verisi kullanılır.
  // Genel maç toplamı, devre verisi gibi kabul edilmez.
  if (!halfObject) return null;

  const homeXg = extractXgFromObject(
    halfObject.home || halfObject.home_team ||
    halfObject.teams?.home || halfObject
  );

  const awayXg = extractXgFromObject(
    halfObject.away || halfObject.away_team ||
    halfObject.teams?.away || halfObject
  );

  let totalXg = null;

  if (homeXg !== null && awayXg !== null) {
    totalXg = homeXg + awayXg;
  } else if (halfObject.total_xg !== undefined) {
    totalXg = parseStatNumber(halfObject.total_xg);
  }

  return {
    home_xg: homeXg,
    away_xg: awayXg,
    total_xg: totalXg,
    source: 'half_specific',
    raw: halfObject
  };
}

function poissonGoalProbability(expectedGoals) {
  if (!Number.isFinite(expectedGoals) || expectedGoals < 0) {
    return null;
  }

  return 1 - Math.exp(-expectedGoals);
}

function makePrediction(match, snapshot, half) {
  const clock = parseClock(snapshot);
  const stats = getHalfStats(snapshot, half);

  const minute = clock.minute;
  const added = clock.added_minute;

  const startMinute = half === 1 ? 0 : 45;
  const endMinute = half === 1 ? 45 : 90;

  if (minute === null || !stats || stats.total_xg === null) {
    return {
      available: false,
      reason: 'Bu devre için yeterli xG verisi bulunamadı.',
      half,
      minute,
      added_minute: added,
      olur: null,
      olmaz: null,
      stats
    };
  }

  const elapsed = Math.max(1, minute - startMinute);
  const remaining = Math.max(0, endMinute - minute);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu devrenin normal süresi tamamlandı.',
      half,
      minute,
      added_minute: added,
      olur: null,
      olmaz: null,
      stats
    };
  }

  /*
   * Bu basit başlangıç modeli, ilgili devredeki xG hızını
   * kalan dakikaya taşır. Kalibre edilmiş model değildir.
   * Uzatma dakikaları için 5 dakikalık sabit varsayım eklenmez.
   */
  const xgRate = stats.total_xg / elapsed;
  const expectedRemainingXg = xgRate * remaining;
  const rawProbability = poissonGoalProbability(expectedRemainingXg);

  if (rawProbability === null) {
    return {
      available: false,
      reason: 'Tahmin hesaplanamadı.',
      half,
      minute,
      added_minute: added,
      olur: null,
      olmaz: null,
      stats
    };
  }

  const olur = Math.round(
    Math.max(0, Math.min(1, rawProbability)) * 100
  );

  return {
    available: true,
    half,
    minute,
    added_minute: added,
    expected_remaining_xg: Number(expectedRemainingXg.toFixed(3)),
    olur,
    olmaz: 100 - olur,
    label_olur: 'OLUR',
    label_olmaz: 'OLMAZ',
    color_olur: 'green',
    color_olmaz: 'red',
    bar_olur: olur,
    bar_olmaz: 100 - olur,
    model: 'provisional_xg_rate_poisson',
    calibrated: false,
    stats: {
      home_xg: stats.home_xg,
      away_xg: stats.away_xg,
      total_xg: stats.total_xg
    }
  };
}

function buildAnalysis(match, snapshot) {
  if (match.status !== 'live' || !snapshot) {
    return {
      available: false,
      reason: match.status === 'scheduled'
        ? 'Maç henüz başlamadı.'
        : 'Canlı maç verisi bekleniyor.',
      first_half: null,
      second_half: null
    };
  }

  const half = getHalfNumber(snapshot, match);

  if (half === 0) {
    return {
      available: true,
      phase: 'halftime',
      reason: 'Devre arası. İkinci yarı başlayınca yeni analiz yapılacak.',
      first_half: null,
      second_half: null
    };
  }

  if (half === 1) {
    return {
      available: true,
      phase: 'first_half',
      first_half: makePrediction(match, snapshot, 1),
      second_half: {
        available: false,
        reason: 'İkinci yarı henüz başlamadı.'
      }
    };
  }

  if (half === 2) {
    return {
      available: true,
      phase: 'second_half',
      first_half: {
        available: false,
        reason: 'İlk yarı tamamlandı.'
      },
      second_half: makePrediction(match, snapshot, 2)
    };
  }

  return {
    available: false,
    reason: 'Maçın hangi devrede olduğu belirlenemedi.',
    first_half: null,
    second_half: null
  };
}

async function savePrediction(match, prediction) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  if (!prediction || !prediction.available) return;

  const half = prediction.half;
  const minute = prediction.minute;
  const added = prediction.added_minute || 0;

  const row = {
    match_id: String(match.id),
    half,
    minute,
    added_minute: added,
    goals_so_far: match.total_goals || 0,
    p_raw: prediction.olur / 100,
    p_final: prediction.olur / 100,
    resolved: false,
    actual_goal_after: null
  };

  try {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/${SNAPSHOT_TABLE}`,
      {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=ignore-duplicates'
        },
        body: JSON.stringify(row)
      }
    );

    if (!response.ok) {
      const message = await response.text();
      if (!message.includes('duplicate')) {
        console.error('Supabase kayıt hatası:', message);
      }
    }
  } catch (error) {
    console.error('Supabase bağlantı hatası:', error.message);
  }
}

async function fetchLiveMatch(match) {
  const result = await pitchRequest(
    `/matches/${encodeURIComponent(match.id)}/live`
  );

  if (!result || typeof result !== 'object') return null;

  return result;
}

async function refreshLive(force = false) {
  if (liveRefreshRunning) return;

  if (!force && Date.now() - lastLiveAttempt < LIVE_REFRESH_MS) {
    return;
  }

  liveRefreshRunning = true;
  lastLiveAttempt = Date.now();

  try {
    const liveMatches = [...matches.values()]
      .filter(match => match.status === 'live');

    for (const match of liveMatches) {
      try {
        const snapshot = await fetchLiveMatch(match);

        if (snapshot) {
          const clock = parseClock(snapshot);

          match.minute = clock.minute;
          match.added_minute = clock.added_minute;

          const scoreHome = numberOrNull(
            snapshot.score_home ?? snapshot.home_score ??
            snapshot.score?.home
          );

          const scoreAway = numberOrNull(
            snapshot.score_away ?? snapshot.away_score ??
            snapshot.score?.away
          );

          if (scoreHome !== null) match.score_home = scoreHome;
          if (scoreAway !== null) match.score_away = scoreAway;

          match.total_goals =
            (match.score_home ?? 0) + (match.score_away ?? 0);

          const previous = liveSnapshots.get(match.id);

          const oldGoals = previous
            ? (previous.score_home ?? 0) + (previous.score_away ?? 0)
            : match.total_goals;

          if (previous && match.total_goals > oldGoals) {
            notificationEvents.unshift({
              id: `${match.id}-${Date.now()}`,
              type: 'goal',
              match_id: match.id,
              home_team: match.home_team,
              away_team: match.away_team,
              score_home: match.score_home,
              score_away: match.score_away,
              minute: match.minute,
              created_at: isoNow()
            });
          }

          liveSnapshots.set(match.id, {
            ...snapshot,
            score_home: match.score_home,
            score_away: match.score_away,
            fetched_at: isoNow()
          });

          const analysis = buildAnalysis(
            match,
            liveSnapshots.get(match.id)
          );

          if (analysis.first_half?.available) {
            await savePrediction(match, analysis.first_half);
          }

          if (analysis.second_half?.available) {
            await savePrediction(match, analysis.second_half);
          }

          // Canlı kaynaktan maçın bittiği bildirildiyse aktif listeden çıkar.
          const liveStatus = getStatus(snapshot);

          if (
            snapshot.live === false ||
            liveStatus === 'finished' ||
            cleanText(snapshot.status).toLowerCase() === 'finished'
          ) {
            match.status = 'finished';
            matches.delete(match.id);
            liveSnapshots.delete(match.id);
          }
        }

        await sleep(LIVE_REQUEST_GAP_MS);
      } catch (error) {
        if (error.status === 429) {
          const waitSeconds = error.retryAfter && error.retryAfter > 0
            ? error.retryAfter
            : 30;

          console.warn(
            `PitchAPI 429: canlı istekler ${waitSeconds} saniye bekletiliyor.`
          );

          await sleep(Math.min(waitSeconds, 120) * 1000);
          break;
        }

        console.error(
          `Canlı maç ${match.id} alınamadı:`,
          error.message
        );
      }
    }

    lastLiveCount = [...matches.values()]
      .filter(match => match.status === 'live').length;

    lastLiveRefresh = isoNow();
    lastError = null;
  } catch (error) {
    lastError = error.message;
    console.error('Canlı yenileme hatası:', error.message);
  } finally {
    liveRefreshRunning = false;
  }
}

function activeMatches() {
  return [...matches.values()].filter(
    match => match.status !== 'finished'
  );
}

function publicMatch(match) {
  const snapshot = liveSnapshots.get(match.id) || null;

  return {
    id: match.id,
    home_team: match.home_team,
    away_team: match.away_team,
    home_team_id: match.home_team_id,
    away_team_id: match.away_team_id,
    league: match.league,
    league_id: match.league_id,
    league_image: match.league_image,
    home_image: match.home_image,
    away_image: match.away_image,
    time_utc: match.time_utc,
    status: match.status,
    source_status: match.source_status,
    minute: match.minute,
    added_minute: match.added_minute,
    score_home: match.score_home,
    score_away: match.score_away,
    total_goals: match.total_goals,
    live_data_updated_at: snapshot?.fetched_at || null
  };
}

/* -------------------- API ROUTES -------------------- */

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'running',
    version: '5.0.0',
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/sources',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/matches/:id',
      '/api/notifications',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  const active = activeMatches();

  res.json({
    success: true,
    status: 'healthy',
    uptime: (Date.now() - startedAt) / 1000,
    match_count: active.length,
    live_count: active.filter(m => m.status === 'live').length,
    scheduled_count: active.filter(m => m.status === 'scheduled').length,
    last_fixture_refresh: lastFixtureRefresh,
    last_live_refresh: lastLiveRefresh,
    last_error: lastError,
    pitchapi_configured: Boolean(API_KEY),
    supabase_configured: Boolean(SUPABASE_URL && SUPABASE_KEY)
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    provider: 'PitchAPI',
    pitchapi_configured: Boolean(API_KEY),
    status: API_KEY ? 'configured' : 'missing'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    primary: 'PitchAPI',
    primary_configured: Boolean(API_KEY),
    history_storage: 'Supabase',
    history_storage_configured: Boolean(SUPABASE_URL && SUPABASE_KEY),
    prediction_model: 'provisional_xg_rate_poisson',
    calibration_enabled: false,
    note: 'Kalibrasyon, yeterli geçmiş tahmin sonucu kaydedilmeden etkin kabul edilmez.'
  });
});

app.get('/api/matches', async (req, res) => {
  await refreshFixtures();

  const list = activeMatches().map(publicMatch);

  res.json({
    success: true,
    toplam: list.length,
    canlı: list.filter(m => m.status === 'live').length,
    başlamamış: list.filter(m => m.status === 'scheduled').length,
    maçlar: list
  });
});

app.get('/api/matches/today', async (req, res) => {
  await refreshFixtures();

  const today = utcDate(0);

  const list = activeMatches()
    .filter(match => {
      if (!match.time_utc) return true;
      return String(match.time_utc).startsWith(today);
    })
    .map(publicMatch);

  res.json({
    success: true,
    date_utc: today,
    total: list.length,
    matches: list
  });
});

app.get('/api/analysis', async (req, res) => {
  await refreshFixtures();

  const list = activeMatches().map(match => {
    const snapshot = liveSnapshots.get(match.id) || null;

    return {
      ...publicMatch(match),
      analysis: buildAnalysis(match, snapshot)
    };
  });

  res.json({
    success: true,
    total: list.length,
    live_total: list.filter(m => m.status === 'live').length,
    analyzed_total: list.filter(m => m.analysis?.available).length,
    matches: list
  });
});

app.get('/api/matches/:id', async (req, res) => {
  await refreshFixtures();

  const match = matches.get(String(req.params.id));

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı veya tamamlanmış.'
    });
  }

  const snapshot = liveSnapshots.get(match.id) || null;

  res.json({
    success: true,
    match: publicMatch(match),
    live: snapshot,
    analysis: buildAnalysis(match, snapshot)
  });
});

app.get('/api/notifications', (req, res) => {
  res.json({
    success: true,
    total: notificationEvents.length,
    events: notificationEvents.slice(0, 100)
  });
});

app.get('/dashboard', async (req, res) => {
  await refreshFixtures();

  const list = activeMatches();

  const rows = list.map(match => {
    const snapshot = liveSnapshots.get(match.id) || null;
    const analysis = buildAnalysis(match, snapshot);

    const first = analysis.first_half;
    const second = analysis.second_half;

    return `
      <tr>
        <td>${escapeHtml(match.home_team)} - ${escapeHtml(match.away_team)}</td>
        <td>${escapeHtml(match.league)}</td>
        <td>${escapeHtml(match.status)}</td>
        <td>${match.minute ?? '-'}${match.added_minute ? '+' + match.added_minute : ''}</td>
        <td>${match.score_home ?? '-'} - ${match.score_away ?? '-'}</td>
        <td>${first?.available ? first.olur + '% / ' + first.olmaz + '%' : '-'}</td>
        <td>${second?.available ? second.olur + '% / ' + second.olmaz + '%' : '-'}</td>
      </tr>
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
        body{font-family:Arial,sans-serif;background:#101827;color:#fff;padding:20px}
        h1{color:#55d68b}
        .box{background:#1d293b;padding:14px;border-radius:10px;margin-bottom:14px}
        table{width:100%;border-collapse:collapse;background:#1d293b}
        th,td{padding:10px;border-bottom:1px solid #39465a;text-align:left}
        th{color:#9fb2ca}
        .small{color:#aab8ca}
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <div class="box">
        <b>Aktif maç:</b> ${list.length}
        &nbsp; <b>Canlı:</b> ${list.filter(m => m.status === 'live').length}
        &nbsp; <b>Başlamamış:</b> ${list.filter(m => m.status === 'scheduled').length}
        <p class="small">Son maç yenileme: ${lastFixtureRefresh || '-'}</p>
        <p class="small">Son canlı yenileme: ${lastLiveRefresh || '-'}</p>
        <p class="small">Hata: ${escapeHtml(lastError || 'Yok')}</p>
      </div>
      <table>
        <thead>
          <tr><th>Maç</th><th>Lig</th><th>Durum</th><th>Dakika</th><th>Skor</th><th>İlk yarı OLUR/OLMAZ</th><th>İkinci yarı OLUR/OLMAZ</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </body>
    </html>
  `);
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

/* -------------------- STARTUP -------------------- */

app.listen(PORT, async () => {
  console.log(`Goal Radar listening on ${PORT}`);
  console.log(`PitchAPI key: ${API_KEY ? 'configured' : 'MISSING'}`);
  console.log(`Supabase: ${SUPABASE_URL && SUPABASE_KEY ? 'configured' : 'MISSING'}`);

  await refreshFixtures(true);
  await refreshLive(true);

  setInterval(() => {
    refreshFixtures().catch(error => {
      console.error('Fixture timer:', error.message);
    });
  }, FIXTURE_REFRESH_MS);

  setInterval(() => {
    refreshLive().catch(error => {
      console.error('Live timer:', error.message);
    });
  }, LIVE_REFRESH_MS);
});
