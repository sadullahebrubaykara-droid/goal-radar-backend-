
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = process.env.PORT || 10000;
const PITCH_KEY = process.env.PITCHAPI_API_KEY;
const PITCH_BASE = 'https://api.pitchapi.dev/v1';

const FIXTURE_REFRESH_MS = 180000;
const LIVE_REFRESH_MS = 75000;
const STATS_REFRESH_MS = 180000;
const REQUEST_GAP_MS = 1100;
const CACHE_TTL_MS = 30000;

let lastRequestAt = 0;
let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastError = null;

let matches = [];
let liveMatches = [];

const liveCache = new Map();
const statsCache = new Map();
const detailCache = new Map();

let sourceCounters = {
  pitchSuccesses: 0,
  pitchErrors: 0,
  lastSuccess: null,
  lastError: null
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function unwrap(result) {
  if (result && result.data !== undefined) {
    return result.data;
  }
  return result;
}

async function pitchRequest(path, options = {}) {
  if (!PITCH_KEY) {
    throw new Error('PITCHAPI_API_KEY Render ortamında tanımlı değil.');
  }

  const wait = Math.max(
    0,
    REQUEST_GAP_MS - (Date.now() - lastRequestAt)
  );

  if (wait) await sleep(wait);

  lastRequestAt = Date.now();

  const response = await fetch(`${PITCH_BASE}${path}`, {
    method: 'GET',
    headers: {
      'X-API-KEY': PITCH_KEY,
      'Accept': 'application/json'
    },
    signal: AbortSignal.timeout(20000)
  });

  const text = await response.text();

  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error('PitchAPI geçerli JSON döndürmedi.');
  }

  if (!response.ok) {
    const message =
      json?.error?.message ||
      json?.message ||
      `PitchAPI HTTP ${response.status}`;

    const error = new Error(message);
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('retry-after')) || 0;

    sourceCounters.pitchErrors++;
    sourceCounters.lastError = message;

    throw error;
  }

  sourceCounters.pitchSuccesses++;
  sourceCounters.lastSuccess = new Date().toISOString();

  return json;
}

function utcDate(offsetDays = 0) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

function getArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.matches)) return data.matches;
  if (Array.isArray(data?.fixtures)) return data.fixtures;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.results)) return data.results;
  return [];
}

function teamName(team) {
  if (typeof team === 'string') return team;
  return team?.name || team?.short_name || team?.display_name || null;
}

function normalizeMatch(m) {
  const home = m.home_team || m.home || {};
  const away = m.away_team || m.away || {};

  return {
    id: String(m.id || m.match_id || ''),
    league: m.competition?.name ||
      m.league?.name ||
      m.competition_name ||
      m.league_name ||
      null,

    homeTeam: teamName(home),
    awayTeam: teamName(away),

    homeScore: m.score_home ?? m.home_score ?? null,
    awayScore: m.score_away ?? m.away_score ?? null,

    status: m.status || null,
    timeUtc: m.time_utc || m.date || null,

    raw: m
  };
}

function isStarted(match) {
  const status = String(match.status || '').toLowerCase();

  return [
    'started',
    'live',
    'in_play',
    'inplay',
    '1h',
    '2h',
    'half_time',
    'halftime',
    'extra_time',
    'penalties'
  ].includes(status);
}

function isFinished(match) {
  const status = String(match.status || '').toLowerCase();

  return [
    'finished',
    'ft',
    'full_time',
    'ended',
    'after_extra_time',
    'after_penalties'
  ].includes(status);
}

async function refreshFixtures() {
  const today = utcDate();

  const [yesterday, current, tomorrow] = await Promise.all([
    pitchRequest(`/date/${utcDate(-1)}?status=all`),
    pitchRequest(`/date/${today}?status=all`),
    pitchRequest(`/date/${utcDate(1)}?status=all`)
  ]);

  const all = [
    ...getArray(unwrap(yesterday)),
    ...getArray(unwrap(current)),
    ...getArray(unwrap(tomorrow))
  ];

  const unique = new Map();

  for (const item of all) {
    const normalized = normalizeMatch(item);
    if (normalized.id) unique.set(normalized.id, normalized);
  }

  matches = [...unique.values()].filter(m => !isFinished(m));

  lastFixtureRefresh = new Date().toISOString();
  lastError = null;

  return matches;
}

function findValue(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;

  const wanted = names.map(x => x.toLowerCase());

  for (const [key, value] of Object.entries(obj)) {
    if (wanted.includes(key.toLowerCase())) return value;
  }

  return undefined;
}

function findMinute(data) {
  const candidates = [
    data?.clock?.minute,
    data?.minute,
    data?.time?.minute,
    data?.elapsed,
    data?.clock?.elapsed
  ];

  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0 && n <= 150) return n;
  }

  return null;
}

function findHalf(data, match) {
  const period = String(
    data?.clock?.period ||
    data?.period ||
    data?.status ||
    match?.status ||
    ''
  ).toLowerCase();

  if (
    period.includes('1h') ||
    period.includes('first') ||
    period.includes('1st')
  ) return 1;

  if (
    period.includes('2h') ||
    period.includes('second') ||
    period.includes('2nd')
  ) return 2;

  const minute = findMinute(data);

  if (minute !== null) {
    if (minute <= 45) return 1;
    if (minute > 45) return 2;
  }

  return null;
}

function parseNumber(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string') {
    const cleaned = value
      .replace(',', '.')
      .replace('%', '')
      .trim();

    const match = cleaned.match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
  }

  if (typeof value === 'object') {
    return parseNumber(
      value.value ??
      value.display ??
      value.total ??
      value.count
    );
  }

  return null;
}

function halfAliases(half) {
  if (half === 1) {
    return [
      'first',
      'first_half',
      'firstHalf',
      'half_1',
      'half1',
      '1h',
      'period_1',
      'period1'
    ];
  }

  return [
    'second',
    'second_half',
    'secondHalf',
    'half_2',
    'half2',
    '2h',
    'period_2',
    'period2'
  ];
}

function locateHalfNode(root, half, depth = 0) {
  if (!root || typeof root !== 'object' || depth > 12) {
    return null;
  }

  const aliases = halfAliases(half);

  for (const [key, value] of Object.entries(root)) {
    if (
      aliases.includes(key.toLowerCase()) &&
      value &&
      typeof value === 'object'
    ) {
      return value;
    }
  }

  if (Array.isArray(root)) {
    for (const item of root) {
      const period = String(
        item?.period ??
        item?.half ??
        item?.name ??
        item?.type ??
        ''
      ).toLowerCase();

      const first = ['1', '1h', 'first', 'first_half', 'first half'];
      const second = ['2', '2h', 'second', 'second_half', 'second half'];

      if (
        (half === 1 && first.includes(period)) ||
        (half === 2 && second.includes(period))
      ) {
        return item;
      }
    }
  }

  for (const value of Object.values(root)) {
    if (value && typeof value === 'object') {
      const found = locateHalfNode(value, half, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

function flattenStats(node, output = {}, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) {
    return output;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      flattenStats(item, output, depth + 1);
    }
    return output;
  }

  const name =
    node.name ||
    node.label ||
    node.statistic ||
    node.metric ||
    node.type;

  const home =
    node.home ??
    node.home_value ??
    node.value_home ??
    node.team_home;

  const away =
    node.away ??
    node.away_value ??
    node.value_away ??
    node.team_away;

  if (name && (home !== undefined || away !== undefined)) {
    output[String(name).toLowerCase()] = {
      home: parseNumber(home),
      away: parseNumber(away)
    };
  }

  for (const [key, value] of Object.entries(node)) {
    if (
      key.toLowerCase() === 'home' ||
      key.toLowerCase() === 'away'
    ) {
      if (value && typeof value === 'object') {
        flattenSideStats(value, key.toLowerCase(), output);
      }
    } else if (value && typeof value === 'object') {
      flattenStats(value, output, depth + 1);
    }
  }

  return output;
}

function flattenSideStats(sideData, side, output, prefix = '') {
  if (!sideData || typeof sideData !== 'object') return;

  if (Array.isArray(sideData)) {
    for (const item of sideData) {
      flattenSideStats(item, side, output, prefix);
    }
    return;
  }

  for (const [key, value] of Object.entries(sideData)) {
    if (value && typeof value === 'object') {
      const label =
        value.name ||
        value.label ||
        value.metric ||
        key;

      const number = parseNumber(
        value.value ??
        value.display ??
        value.total ??
        value.count
      );

      if (number !== null) {
        const statName = String(label).toLowerCase();
        output[statName] ||= { home: null, away: null };
        output[statName][side] = number;
      } else {
        flattenSideStats(value, side, output, key);
      }
    } else {
      const number = parseNumber(value);

      if (number !== null) {
        const statName = String(
          prefix ? `${prefix} ${key}` : key
        ).toLowerCase();

        output[statName] ||= { home: null, away: null };
        output[statName][side] = number;
      }
    }
  }
}

function extractHalfStats(rawStats, half) {
  const data = unwrap(rawStats);
  const node = locateHalfNode(data, half);

  if (!node) {
    return {
      available: false,
      reason: 'PitchAPI yanıtında bu yarının istatistik bölümü bulunamadı.',
      stats: {},
      rawHalf: null
    };
  }

  const stats = flattenStats(node);

  const hasValues = Object.values(stats).some(
    s => s.home !== null || s.away !== null
  );

  return {
    available: hasValues,
    reason: hasValues ? null : 'Yarı istatistikleri çözümlenemedi.',
    stats,
    rawHalf: node
  };
}

function metric(stats, pattern) {
  for (const [name, values] of Object.entries(stats || {})) {
    if (pattern.test(name)) {
      const h = values.home;
      const a = values.away;

      if (h !== null || a !== null) {
        return {
          home: h || 0,
          away: a || 0
        };
      }
    }
  }

  return null;
}

function calculatePrediction(halfData, minute, half) {
  if (!halfData?.available) {
    return {
      available: false,
      label: 'VERİ BEKLENİYOR',
      reason: halfData?.reason || 'Yarı istatistikleri yok.',
      olur: null,
      olmaz: null,
      yesPercent: null,
      noPercent: null
    };
  }

  const xg = metric(halfData.stats, /\bxg\b|expected goals/i);
  const shotsOnTarget = metric(
    halfData.stats,
    /shots on target|on target|isabetli şut/i
  );

  if (!xg && !shotsOnTarget) {
    return {
      available: false,
      label: 'VERİ BEKLENİYOR',
      reason: 'Yarı bazlı xG veya isabetli şut verisi bulunamadı.',
      olur: null,
      olmaz: null,
      yesPercent: null,
      noPercent: null
    };
  }

  const currentMinute = minute ?? (half === 1 ? 1 : 46);
  const halfStart = half === 1 ? 0 : 45;
  const halfEnd = half === 1 ? 45 : 90;

  const elapsed = Math.max(1, currentMinute - halfStart);
  const remaining = Math.max(0, halfEnd - currentMinute);

  let ratePerMinute = null;

  if (xg) {
    const totalXg = (xg.home || 0) + (xg.away || 0);
    ratePerMinute = totalXg / elapsed;
  } else if (shotsOnTarget) {
    const totalShots =
      (shotsOnTarget.home || 0) +
      (shotsOnTarget.away || 0);

    // Bu katsayı geçici tahmin modelidir; kalibrasyon verisi
    // birikince yeniden değerlendirilecektir.
    ratePerMinute = (totalShots * 0.12) / elapsed;
  }

  const expectedRemaining = Math.max(
    0,
    Math.min(5, ratePerMinute * remaining)
  );

  const yes = 1 - Math.exp(-expectedRemaining);
  const yesPercent = Math.round(yes * 100);
  const noPercent = 100 - yesPercent;

  return {
    available: true,
    label: 'TAHMİN',
    method: xg ? 'half_xg_rate' : 'half_shots_on_target_rate',
    olur: yesPercent,
    olmaz: noPercent,
    yesPercent,
    noPercent,
    remainingMinutes: remaining,
    expectedRemainingGoals: Number(expectedRemaining.toFixed(3))
  };
}

async function getLive(matchId) {
  const cached = liveCache.get(matchId);

  if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
    return cached.data;
  }

  const result = await pitchRequest(
    `/matches/${encodeURIComponent(matchId)}/live`
  );

  const data = unwrap(result);

  liveCache.set(matchId, {
    time: Date.now(),
    data
  });

  return data;
}

async function getStats(matchId) {
  const cached = statsCache.get(matchId);

  if (cached && Date.now() - cached.time < STATS_REFRESH_MS) {
    return cached.data;
  }

  const result = await pitchRequest(
    `/matches/${encodeURIComponent(matchId)}/stats`
  );

  const data = unwrap(result);

  statsCache.set(matchId, {
    time: Date.now(),
    data
  });

  return data;
}

async function analyzeMatch(match) {
  const [liveResult, statsResult] = await Promise.allSettled([
    getLive(match.id),
    getStats(match.id)
  ]);

  if (liveResult.status !== 'fulfilled') {
    return {
      ...match,
      liveData: null,
      predictions: {
        available: false,
        reason: liveResult.reason.message
      }
    };
  }

  const live = liveResult.value;
  const stats = statsResult.status === 'fulfilled'
    ? statsResult.value
    : null;

  const minute = findMinute(live);
  const half = findHalf(live, match);

  const firstHalf = stats
    ? extractHalfStats(stats, 1)
    : { available: false, reason: 'Stats isteği başarısız.', stats: {} };

  const secondHalf = stats
    ? extractHalfStats(stats, 2)
    : { available: false, reason: 'Stats isteği başarısız.', stats: {} };

  const currentHalfStats =
    half === 1 ? firstHalf :
    half === 2 ? secondHalf :
    null;

  const currentPrediction = currentHalfStats
    ? calculatePrediction(currentHalfStats, minute, half)
    : {
        available: false,
        label: 'VERİ BEKLENİYOR',
        reason: 'Maçın hangi yarıda olduğu belirlenemedi.',
        olur: null,
        olmaz: null,
        yesPercent: null,
        noPercent: null
      };

  const result = {
    ...match,

    homeScore: live.score_home ?? match.homeScore,
    awayScore: live.score_away ?? match.awayScore,

    liveData: {
      minute,
      half,
      period: live.clock?.period || live.period || null,
      clock: live.clock || null,
      stale: live.stale ?? null,
      fetchedAt: live.fetched_at || live.fetchedAt || null,
      ageSeconds: live.age_seconds ?? live.ageSeconds ?? null,
      events: live.events || [],
      raw: live
    },

    halfStatistics: {
      first: {
        available: firstHalf.available,
        reason: firstHalf.reason,
        stats: firstHalf.stats
      },
      second: {
        available: secondHalf.available,
        reason: secondHalf.reason,
        stats: secondHalf.stats
      }
    },

    predictions: {
      currentHalfNumber: half,
      currentHalf: currentPrediction,
      firstHalf: half === 1 ? currentPrediction : null,
      secondHalf: half === 2 ? currentPrediction : null,
      remainingMatch: currentPrediction
    }
  };

  detailCache.set(match.id, {
    time: Date.now(),
    data: result
  });

  return result;
}

async function refreshLive() {
  const candidates = matches.filter(isStarted);

  const results = [];

  for (const match of candidates) {
    try {
      const analysis = await analyzeMatch(match);

      if (
        analysis.liveData &&
        analysis.liveData.period !== 'finished'
      ) {
        results.push(analysis);
      }
    } catch (error) {
      lastError = error.message;
    }
  }

  liveMatches = results;
  lastLiveRefresh = new Date().toISOString();

  return liveMatches;
}

async function ensureFixtures() {
  if (
    !lastFixtureRefresh ||
    Date.now() - new Date(lastFixtureRefresh).getTime() >
      FIXTURE_REFRESH_MS
  ) {
    await refreshFixtures();
  }
}

async function ensureLive() {
  await ensureFixtures();

  if (
    !lastLiveRefresh ||
    Date.now() - new Date(lastLiveRefresh).getTime() >
      LIVE_REFRESH_MS
  ) {
    await refreshLive();
  }
}

app.get('/', (req, res) => {
  res.json({
    app: 'Goal Radar',
    status: 'active',
    message: 'Goal Radar backend çalışıyor.',
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/sources',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/matches/:id',
      '/api/debug/pitch/:id/stats',
      '/dashboard'
    ]
  });
});

app.get('/health', async (req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    matchCount: matches.length,
    activeMatchCount: matches.length,
    liveMatchCount: liveMatches.length,
    lastFixtureRefresh,
    lastLiveRefresh,
    lastError,
    intervals: {
      fixturesMs: FIXTURE_REFRESH_MS,
      liveScanMs: LIVE_REFRESH_MS,
      statsMs: STATS_REFRESH_MS,
      requestGapMs: REQUEST_GAP_MS
    },
    pitchAPI: {
      configured: Boolean(PITCH_KEY),
      successes: sourceCounters.pitchSuccesses,
      errors: sourceCounters.pitchErrors,
      lastSuccess: sourceCounters.lastSuccess,
      lastError: sourceCounters.lastError
    }
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    provider: 'PitchAPI',
    configured: Boolean(PITCH_KEY),
    active: Boolean(PITCH_KEY),
    message: 'Bu sürümde birincil veri kaynağı PitchAPI.'
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    primary: {
      name: 'PitchAPI',
      configured: Boolean(PITCH_KEY),
      active: Boolean(PITCH_KEY),
      successes: sourceCounters.pitchSuccesses,
      errors: sourceCounters.pitchErrors,
      lastSuccess: sourceCounters.lastSuccess,
      lastError: sourceCounters.lastError
    },
    goalAPI: {
      configured: Boolean(process.env.GOALAPI_API_KEY),
      active: false,
      reason: 'Bu sürümde devre dışı.'
    },
    sportAPI: {
      configured: Boolean(process.env.SPORTAPI_API_KEY),
      active: false,
      reason: 'API sözleşmesi doğrulanmadan çağrılmıyor.'
    },
    supabase: {
      configured: Boolean(
        process.env.SUPABASE_URL &&
        process.env.SUPABASE_SERVICE_ROLE_KEY
      ),
      active: false,
      reason: 'Kalibrasyon kayıt entegrasyonu henüz bu dosyada etkin değil.'
    }
  });
});

app.get('/api/matches', async (req, res) => {
  try {
    await ensureFixtures();

    res.json({
      success: true,
      total: matches.length,
      matches
    });
  } catch (error) {
    lastError = error.message;
    res.status(error.status || 502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/matches/today', async (req, res) => {
  try {
    await ensureFixtures();

    res.json({
      success: true,
      total: matches.length,
      matches
    });
  } catch (error) {
    lastError = error.message;
    res.status(error.status || 502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/analysis', async (req, res) => {
  try {
    await ensureLive();

    res.json({
      success: true,
      total: liveMatches.length,
      matches: liveMatches
    });
  } catch (error) {
    lastError = error.message;
    res.status(error.status || 502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/debug/pitch/:id/stats', async (req, res) => {
  try {
    const id = req.params.id;

    const raw = await pitchRequest(
      `/matches/${encodeURIComponent(id)}/stats`
    );

    const data = unwrap(raw);

    res.json({
      success: true,
      matchId: id,
      firstHalf: extractHalfStats(data, 1),
      secondHalf: extractHalfStats(data, 2),
      raw: data
    });
  } catch (error) {
    res.status(error.status || 502).json({
      success: false,
      error: error.message,
      retryAfter: error.retryAfter || null
    });
  }
});

app.get('/api/matches/:id', async (req, res) => {
  try {
    await ensureFixtures();

    const id = req.params.id;

    const cached = detailCache.get(id);

    if (cached) {
      res.json({
        success: true,
        ...cached.data
      });
      return;
    }

    const match = matches.find(m => m.id === id);

    if (!match) {
      res.status(404).json({
        success: false,
        error: 'Maç bulunamadı.'
      });
      return;
    }

    const result = await analyzeMatch(match);

    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    res.status(error.status || 502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/dashboard', async (req, res) => {
  try {
    await ensureLive();
  } catch (error) {
    lastError = error.message;
  }

  const rows = liveMatches.map(match => {
    const p = match.predictions?.currentHalf;

    return `
      <tr>
        <td>${escapeHtml(match.league || '-')}</td>
        <td>${escapeHtml(match.homeTeam || '-')}</td>
        <td>${match.homeScore ?? '-'} - ${match.awayScore ?? '-'}</td>
        <td>${escapeHtml(match.awayTeam || '-')}</td>
        <td>${match.liveData?.minute ?? '-'}'</td>
        <td>${p?.available ? p.olur + '%' : 'VERİ BEKLENİYOR'}</td>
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
        body{font-family:Arial,sans-serif;background:#101820;color:#fff;padding:20px}
        h1{color:#67e8a5}
        .box{background:#1c2b36;padding:16px;border-radius:12px;margin:12px 0}
        table{width:100%;border-collapse:collapse}
        td,th{padding:10px;border-bottom:1px solid #40515d;text-align:left}
        .green{color:#67e8a5}.red{color:#ff7373}
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>
      <div class="box">
        <p>Durum: Aktif</p>
        <p>Toplam maç: ${matches.length}</p>
        <p>Canlı maç: ${liveMatches.length}</p>
        <p>PitchAPI: ${PITCH_KEY ? 'Bağlı' : 'Anahtar eksik'}</p>
        <p>Son hata: ${escapeHtml(lastError || 'Yok')}</p>
      </div>
      <div class="box">
        <h2>Canlı maçlar</h2>
        <table>
          <thead>
            <tr>
              <th>Lig</th><th>Ev sahibi</th><th>Skor</th>
              <th>Deplasman</th><th>Dakika</th><th>Gol tahmini</th>
            </tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="6">Canlı maç bulunamadı.</td></tr>'}</tbody>
        </table>
      </div>
    </body>
    </html>
  `);
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
    console.log(`PitchAPI key: ${PITCH_KEY ? 'configured' : 'MISSING'}`);
    console.log(
      `Supabase: ${
        process.env.SUPABASE_URL &&
        process.env.SUPABASE_SERVICE_ROLE_KEY
          ? 'configured'
          : 'MISSING (calibration disabled)'
      }`
    );
  });

  if (PITCH_KEY) {
    try {
      await refreshFixtures();
      await refreshLive();
      console.log('Initial match refresh completed.');
    } catch (error) {
      lastError = error.message;
      console.error('Initial refresh error:', error.message);
    }
  }

  setInterval(async () => {
    try {
      await refreshFixtures();
    } catch (error) {
      lastError = error.message;
      console.error('Fixture refresh error:', error.message);

      if (error.status === 429 && error.retryAfter) {
        await sleep(error.retryAfter * 1000);
      }
    }
  }, FIXTURE_REFRESH_MS);

  setInterval(async () => {
    try {
      await refreshLive();
    } catch (error) {
      lastError = error.message;
      console.error('Live refresh error:', error.message);

      if (error.status === 429 && error.retryAfter) {
        await sleep(error.retryAfter * 1000);
      }
    }
  }, LIVE_REFRESH_MS);
}

start().catch(error => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
