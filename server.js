
'use strict';

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 3000);

const API_KEY = String(
  process.env.PITCHAPI_KEY ||
  process.env.PITCHAPI_API_KEY ||
  ''
).trim();

const API_BASE = 'https://api.pitchapi.dev/v1';

const FIXTURE_REFRESH_MS = 180000;
const LIVE_REFRESH_MS = 75000;
const REQUEST_TIMEOUT_MS = 15000;
const REQUEST_GAP_MS = 1100;

// Başlama saatinden 10 dakika önce canlı kontrolü başlar.
// Başlama saatinden 5 saat sonrasına kadar gecikmiş maç kontrol edilir.
const CANDIDATE_BEFORE_MS = 10 * 60 * 1000;
const CANDIDATE_AFTER_MS = 5 * 60 * 60 * 1000;

let matches = [];
let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastError = null;

let isRefreshingFixtures = false;
let isRefreshingLive = false;
let lastRequestAt = 0;

const liveCache = new Map();
const predictionCache = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function firstValue(obj, keys, fallback = null) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return fallback;
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function unwrapData(body) {
  if (body && body.data !== undefined) return body.data;
  return body;
}

function extractMatchList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];

  if (Array.isArray(data.matches)) return data.matches;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.fixtures)) return data.fixtures;
  if (Array.isArray(data.results)) return data.results;

  return [];
}

async function pitchGet(path) {
  if (!API_KEY) {
    throw new Error(
      'PITCHAPI_KEY veya PITCHAPI_API_KEY Render ortam değişkeninde bulunamadı.'
    );
  }

  const wait = Math.max(
    0,
    REQUEST_GAP_MS - (Date.now() - lastRequestAt)
  );

  if (wait > 0) await sleep(wait);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    lastRequestAt = Date.now();

    const response = await fetch(`${API_BASE}${path}`, {
      method: 'GET',
      headers: {
        'X-API-KEY': API_KEY,
        'Accept': 'application/json'
      },
      signal: controller.signal
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
      const message =
        body?.error?.message ||
        body?.message ||
        `PitchAPI HTTP ${response.status}`;

      const error = new Error(message);
      error.status = response.status;
      error.retryAfter = response.headers.get('retry-after');
      throw error;
    }

    if (body && body.error) {
      throw new Error(
        body.error.message || 'PitchAPI hata döndürdü.'
      );
    }

    return unwrapData(body);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const home =
    raw.home_team ||
    raw.home ||
    raw.homeTeam ||
    {};

  const away =
    raw.away_team ||
    raw.away ||
    raw.awayTeam ||
    {};

  const league =
    raw.league ||
    raw.competition ||
    {};

  const id = raw.id || raw.match_id;

  if (!id) return null;

  const status = String(raw.status || '').toLowerCase();

  const kickoff =
    raw.time_utc ||
    raw.kickoff ||
    raw.start_time ||
    raw.date ||
    null;

  return {
    id: String(id),

    league:
      typeof league === 'string'
        ? league
        : (league.name || raw.league_name || ''),

    leagueId:
      typeof league === 'object'
        ? league.id || null
        : null,

    leagueImage:
      typeof league === 'object'
        ? league.image_url || null
        : null,

    home:
      typeof home === 'string'
        ? home
        : (home.name || ''),

    away:
      typeof away === 'string'
        ? away
        : (away.name || ''),

    homeId:
      typeof home === 'object'
        ? home.id || null
        : null,

    awayId:
      typeof away === 'object'
        ? away.id || null
        : null,

    homeImage:
      typeof home === 'object'
        ? home.image_url || null
        : null,

    awayImage:
      typeof away === 'object'
        ? away.image_url || null
        : null,

    homeScore: firstValue(
      raw,
      ['score_home', 'home_score'],
      null
    ),

    awayScore: firstValue(
      raw,
      ['score_away', 'away_score'],
      null
    ),

    status,
    sourceStatus: status,

    minute: asNumber(
      raw.minute ??
      raw.clock?.minute ??
      raw.elapsed,
      0
    ),

    addedMinute: asNumber(
      raw.added_minute ??
      raw.clock?.added_minute,
      0
    ),

    kickoff,
    live: raw.live === true,
    raw
  };
}

function isFinished(match) {
  const s = String(
    match?.status || match?.sourceStatus || ''
  ).toLowerCase();

  return [
    'finished',
    'ft',
    'full_time',
    'fulltime',
    'after_extra_time',
    'after_penalties',
    'cancelled',
    'canceled',
    'abandoned',
    'postponed'
  ].includes(s);
}

function isLive(match) {
  if (!match || isFinished(match)) return false;

  const s = String(
    match.status || match.sourceStatus || ''
  ).toLowerCase();

  return (
    match.live === true ||
    [
      'started',
      'live',
      '1h',
      '2h',
      'first_half',
      'second_half',
      'firsthalf',
      'secondhalf',
      'halftime',
      'half_time',
      'in_play',
      'inplay',
      'in_progress'
    ].includes(s)
  );
}

function kickoffTime(match) {
  if (!match?.kickoff) return null;

  const value = new Date(match.kickoff).getTime();

  return Number.isFinite(value) ? value : null;
}

function isLiveCandidate(match) {
  if (!match || isFinished(match)) return false;
  if (isLive(match)) return true;

  const start = kickoffTime(match);
  if (!start) return false;

  const now = Date.now();

  return (
    start >= now - CANDIDATE_AFTER_MS &&
    start <= now + CANDIDATE_BEFORE_MS
  );
}

function shouldRemoveOldUnstarted(match) {
  if (!match || isFinished(match)) return true;
  if (isLive(match)) return false;

  const start = kickoffTime(match);
  if (!start) return false;

  return Date.now() - start > CANDIDATE_AFTER_MS;
}

function findArraysByPeriod(root, wanted) {
  const found = [];
  const seen = new Set();

  function walk(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) {
      return;
    }

    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }

    const period = String(
      node.period ||
      node.half ||
      node.name ||
      node.label ||
      node.type ||
      ''
    ).toLowerCase().replace(/[\s_-]/g, '');

    if (
      period.includes(wanted) &&
      (
        Array.isArray(node.stats) ||
        Array.isArray(node.statistics) ||
        Array.isArray(node.groups) ||
        Array.isArray(node.home) ||
        Array.isArray(node.away)
      )
    ) {
      found.push(node);
    }

    for (const value of Object.values(node)) {
      walk(value, depth + 1);
    }
  }

  walk(root);
  return found;
}

function flattenStats(node, output = []) {
  if (!node || typeof node !== 'object') return output;

  if (Array.isArray(node)) {
    for (const item of node) {
      flattenStats(item, output);
    }
    return output;
  }

  const key = String(
    node.key ||
    node.name ||
    node.label ||
    node.type ||
    ''
  ).toLowerCase().replace(/[\s_-]/g, '');

  const value =
    node.value ??
    node.home ??
    node.total ??
    node.display_value;

  if (
    key &&
    value !== undefined &&
    value !== null &&
    typeof value !== 'object'
  ) {
    output.push({
      key,
      value: String(value)
    });
  }

  for (const [k, v] of Object.entries(node)) {
    if (k !== 'value') {
      flattenStats(v, output);
    }
  }

  return output;
}

function numericStat(stats, patterns) {
  for (const stat of stats) {
    if (patterns.some(p => stat.key.includes(p))) {
      const match = String(stat.value).match(
        /-?\d+(?:[.,]\d+)?/
      );

      if (match) {
        const value = Number(
          match[0].replace(',', '.')
        );

        if (Number.isFinite(value)) return value;
      }
    }
  }

  return null;
}

function extractHalfStats(liveData, fullStats, halfNumber) {
  const wanted = halfNumber === 1
    ? 'firsthalf'
    : 'secondhalf';

  const sources = [
    liveData?.team_stats,
    liveData?.stats,
    liveData?.statistics,
    liveData?.periods,
    liveData,
    fullStats?.team_stats,
    fullStats?.stats,
    fullStats?.statistics,
    fullStats?.periods,
    fullStats
  ].filter(Boolean);

  const candidates = [];

  for (const source of sources) {
    candidates.push(
      ...findArraysByPeriod(source, wanted)
    );
  }

  if (!candidates.length) {
    return {
      available: false,
      reason: 'Bu yarıya ait istatistik bulunamadı.'
    };
  }

  const flattened = candidates.flatMap(
    item => flattenStats(item)
  );

  const unique = [];
  const seen = new Set();

  for (const item of flattened) {
    const key = `${item.key}:${item.value}`;

    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }

  const shots = numericStat(
    unique,
    ['totalshots', 'shots']
  );

  const shotsOnTarget = numericStat(
    unique,
    ['shotson target', 'shotsontarget', 'ontarget']
  );

  const xg = numericStat(
    unique,
    ['expectedgoals', 'xg']
  );

  if (
    shots === null &&
    shotsOnTarget === null &&
    xg === null
  ) {
    return {
      available: false,
      reason: 'Tahmin için yeterli yarı istatistiği bulunamadı.'
    };
  }

  return {
    available: true,
    shots,
    shotsOnTarget,
    xg,
    raw: unique
  };
}

function poissonGoalProbability(rate, remainingMinutes) {
  if (
    !Number.isFinite(rate) ||
    rate < 0 ||
    remainingMinutes <= 0
  ) {
    return null;
  }

  const expected = rate * remainingMinutes;

  return 1 - Math.exp(-expected);
}

function calculatePrediction(stats, elapsed, half) {
  if (!stats || !stats.available) {
    return {
      available: false,
      reason: stats?.reason || 'İstatistik bulunamadı.'
    };
  }

  const remaining = Math.max(
    0,
    45 - elapsed
  );

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu yarının normal süresi tamamlandı.'
    };
  }

  let rate = null;
  let method = '';

  if (
    stats.xg !== null &&
    stats.xg !== undefined
  ) {
    rate = Math.max(
      0,
      stats.xg / Math.max(elapsed, 1)
    );

    method = 'Yarı xG / geçen dakika';
  } else if (
    stats.shotsOnTarget !== null &&
    stats.shotsOnTarget !== undefined
  ) {
    const estimatedXg =
      stats.shotsOnTarget * 0.30;

    rate = estimatedXg / Math.max(elapsed, 1);
    method = 'Geçici isabetli şut modeli';
  }

  if (rate === null) {
    return {
      available: false,
      reason: 'Kullanılabilir tahmin verisi yok.'
    };
  }

  const probability = poissonGoalProbability(
    rate,
    remaining
  );

  if (probability === null) {
    return {
      available: false,
      reason: 'Olasılık hesaplanamadı.'
    };
  }

  const olur = Math.max(
    0,
    Math.min(100, probability * 100)
  );

  return {
    available: true,
    half,
    remainingMinutes: remaining,
    olur: Number(olur.toFixed(1)),
    olmaz: Number((100 - olur).toFixed(1)),
    method,
    provisional: true,
    warning:
      'Bu model henüz geçmiş maç sonuçlarıyla kalibre edilmemiştir.'
  };
}

function currentHalf(match, live) {
  const period = String(
    live?.clock?.period ||
    live?.period ||
    live?.status ||
    match.status ||
    ''
  ).toLowerCase().replace(/[\s_-]/g, '');

  if (
    period.includes('halftime') ||
    period === 'ht'
  ) {
    return 0;
  }

  if (
    period.includes('second') ||
    period === '2h' ||
    period.includes('secondhalf')
  ) {
    return 2;
  }

  if (
    period.includes('first') ||
    period === '1h' ||
    period.includes('firsthalf')
  ) {
    return 1;
  }

  const minute = asNumber(
    live?.clock?.minute ??
    live?.minute ??
    match.minute,
    0
  );

  return minute > 45 ? 2 : 1;
}

function mergeLiveData(match, live) {
  const clock = live?.clock || {};

  const status = String(
    live?.status ||
    live?.period ||
    match.status ||
    ''
  ).toLowerCase();

  return {
    ...match,

    status:
      live?.live === true
        ? 'live'
        : status || match.status,

    live: live?.live === true,

    minute: asNumber(
      clock.minute ??
      live?.minute ??
      match.minute,
      0
    ),

    addedMinute: asNumber(
      clock.added_minute ??
      live?.added_minute ??
      match.addedMinute,
      0
    ),

    homeScore:
      live?.score_home ??
      match.homeScore,

    awayScore:
      live?.score_away ??
      match.awayScore,

    liveFetchedAt: live?.fetched_at || null,
    liveAgeSeconds: live?.age_seconds ?? null,
    liveStale: live?.stale === true
  };
}

async function analyzeMatch(match, liveData) {
  const live = liveData ||
    await pitchGet(
      `/matches/${encodeURIComponent(match.id)}/live`
    );

  if (
    live?.live !== true ||
    live?.stale === true
  ) {
    return {
      available: false,
      reason: 'Canlı veri güncel veya doğrulanmış değil.'
    };
  }

  const stats = await pitchGet(
    `/matches/${encodeURIComponent(match.id)}/stats`
  ).catch(() => null);

  const half = currentHalf(match, live);

  const firstHalf = extractHalfStats(
    live,
    stats,
    1
  );

  const secondHalf = extractHalfStats(
    live,
    stats,
    2
  );

  const minute = asNumber(
    live?.clock?.minute ??
    live?.minute ??
    match.minute,
    0
  );

  const added = asNumber(
    live?.clock?.added_minute ??
    live?.added_minute ??
    match.addedMinute,
    0
  );

  const firstElapsed = Math.min(
    45,
    minute + added
  );

  const secondElapsed = Math.max(
    0,
    Math.min(45, minute - 45 + added)
  );

  let firstPrediction;
  let secondPrediction;

  if (half === 1) {
    firstPrediction = calculatePrediction(
      firstHalf,
      firstElapsed,
      1
    );

    secondPrediction = {
      available: false,
      reason: 'İkinci yarı henüz başlamadı.'
    };
  } else if (half === 2) {
    firstPrediction = {
      available: false,
      reason: 'İlk yarı sona erdi.'
    };

    secondPrediction = calculatePrediction(
      secondHalf,
      secondElapsed,
      2
    );
  } else {
    firstPrediction = {
      available: false,
      reason: 'Devre arası.'
    };

    secondPrediction = {
      available: false,
      reason: 'İkinci yarı henüz başlamadı.'
    };
  }

  const result = {
    matchId: match.id,
    minute,
    addedMinute: added,
    currentHalf: half,

    score: {
      home: live?.score_home ?? match.homeScore,
      away: live?.score_away ?? match.awayScore
    },

    firstHalf: firstPrediction,
    secondHalf: secondPrediction,

    updatedAt: new Date().toISOString(),
    source: 'PitchAPI'
  };

  predictionCache.set(match.id, result);
  liveCache.set(match.id, live);

  return result;
}

async function refreshFixtures() {
  if (isRefreshingFixtures) return;

  isRefreshingFixtures = true;

  try {
    const dates = [
      utcDate(-1),
      utcDate(0),
      utcDate(1)
    ];

    const all = [];

    for (const date of dates) {
      const data = await pitchGet(
        `/date/${date}?status=all`
      );

      const list = extractMatchList(data);

      for (const item of list) {
        const match = normalizeMatch(item);
        if (match) all.push(match);
      }
    }

    const unique = new Map();

    for (const match of all) {
      unique.set(match.id, match);
    }

    matches = [...unique.values()].filter(
      match => !isFinished(match)
    );

    // Önceki maçın canlı verisi ve tahmini yeni fikstürde
    // bulunmuyorsa bellekte gereksiz yere tutulmasın.
    const ids = new Set(matches.map(m => m.id));

    for (const id of predictionCache.keys()) {
      if (!ids.has(id)) predictionCache.delete(id);
    }

    for (const id of liveCache.keys()) {
      if (!ids.has(id)) liveCache.delete(id);
    }

    lastFixtureRefresh = new Date().toISOString();
    lastError = null;

    console.log(
      `Fixture refresh: ${matches.length} maç alındı.`
    );
  } catch (error) {
    lastError = error.message;
    console.error(
      'Fixture refresh error:',
      error.message
    );
  } finally {
    isRefreshingFixtures = false;
  }
}

async function refreshLive() {
  if (isRefreshingLive) return;

  isRefreshingLive = true;

  try {
    const candidates = matches.filter(
      isLiveCandidate
    );

    for (const original of candidates) {
      try {
        const live = await pitchGet(
          `/matches/${encodeURIComponent(original.id)}/live`
        );

        const sourceStatus = String(
          live?.status ||
          live?.period ||
          ''
        ).toLowerCase();

        const finished =
          [
            'finished',
            'ft',
            'full_time',
            'after_extra_time',
            'after_penalties',
            'cancelled',
            'abandoned'
          ].includes(sourceStatus);

        if (finished) {
          original.status = sourceStatus;
          original.live = false;
          predictionCache.delete(original.id);
          liveCache.delete(original.id);
          continue;
        }

        // Kaynak açıkça canlı demiyorsa canlı kabul etme.
        const confirmedLive =
          live?.live === true &&
          live?.stale !== true;

        if (confirmedLive) {
          const updated = mergeLiveData(
            original,
            live
          );

          updated.status = 'live';
          updated.live = true;

          const index = matches.findIndex(
            m => m.id === original.id
          );

          if (index >= 0) {
            matches[index] = updated;
          }

          await analyzeMatch(updated, live);
        } else {
          // Canlı değilse veya veri eskiyse tahmin üretme.
          if (live?.live === false) {
            original.live = false;
          }

          if (
            live?.live === true &&
            live?.stale === true
          ) {
            console.log(
              `Maç ${original.id}: canlı yanıt eski, tahmin bekletildi.`
            );
          }
        }
      } catch (error) {
        lastError = error.message;

        console.error(
          `Live check ${original.id}:`,
          error.message
        );

        if (error.status === 429) {
          const retry = Number(
            error.retryAfter || 15
          );

          await sleep(
            Math.max(10, retry) * 1000
          );

          // Kota sınırına gelindiyse kalan taramayı
          // bu döngüde zorlamıyoruz.
          break;
        }
      }
    }

    // Çok eski ve hâlâ başlamamış maçları aktif listeden çıkar.
    const before = matches.length;

    matches = matches.filter(
      match => !shouldRemoveOldUnstarted(match)
    );

    if (matches.length !== before) {
      console.log(
        `Eski başlamamış maç temizliği: ${before - matches.length} maç çıkarıldı.`
      );
    }

    lastLiveRefresh = new Date().toISOString();
  } finally {
    isRefreshingLive = false;
  }
}

function getCounts() {
  return {
    match_count: matches.length,

    live_count: matches.filter(
      isLive
    ).length,

    scheduled_count: matches.filter(
      m => !isLive(m) && !isFinished(m)
    ).length,

    analyzed_count: matches.filter(
      m => predictionCache.has(m.id)
    ).length
  };
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'running',
    provider: 'PitchAPI',
    version: '2.0.0'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    ...getCounts(),
    last_fixture_refresh: lastFixtureRefresh,
    last_live_refresh: lastLiveRefresh,
    last_error: lastError,
    pitchapi_configured: Boolean(API_KEY),
    supabase_configured: false,
    fcm_configured: false
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    provider: 'PitchAPI',
    configured: Boolean(API_KEY),
    ...getCounts(),
    last_error: lastError
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    primary: 'PitchAPI',
    configured: Boolean(API_KEY),
    status: API_KEY ? 'configured' : 'missing'
  });
});

app.get('/api/matches', (req, res) => {
  const active = matches.filter(
    m => !isFinished(m)
  );

  res.json({
    success: true,
    total: active.length,
    live: active.filter(isLive).length,
    matches: active
  });
});

app.get('/api/matches/today', (req, res) => {
  const today = utcDate(0);

  const result = matches.filter(match => {
    if (!match.kickoff) return true;

    return (
      String(match.kickoff).slice(0, 10) === today
    );
  });

  res.json({
    success: true,
    total: result.length,
    matches: result
  });
});

app.get('/api/analysis', (req, res) => {
  const liveMatches = matches.filter(isLive);

  const result = liveMatches.map(match => ({
    ...match,
    analysis: predictionCache.get(match.id) || null
  }));

  const analyzed = result.filter(
    m => m.analysis !== null
  );

  res.json({
    success: true,

    // Eski ve yeni uygulama alan adlarıyla uyum.
    total: result.length,
    live_total: liveMatches.length,
    analyzed_total: analyzed.length,

    live_count: liveMatches.length,
    match_count: matches.length,

    matches: result
  });
});

app.get('/api/matches/:id', (req, res) => {
  const match = matches.find(
    m => m.id === req.params.id
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match,
    live: liveCache.get(match.id) || null,
    analysis: predictionCache.get(match.id) || null
  });
});

// PitchAPI canlı yanıtını doğrudan inceleme.
app.get('/api/debug/pitch/:id', async (req, res) => {
  try {
    const id = encodeURIComponent(req.params.id);

    const [detail, live, stats] = await Promise.all([
      pitchGet(`/matches/${id}`).catch(
        error => ({ debug_error: error.message })
      ),

      pitchGet(`/matches/${id}/live`).catch(
        error => ({ debug_error: error.message })
      ),

      pitchGet(`/matches/${id}/stats`).catch(
        error => ({ debug_error: error.message })
      )
    ]);

    res.json({
      success: true,
      id: req.params.id,
      detail,
      live,
      stats
    });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
});

// Eski endpoint yoluyla da canlı yanıtı göster.
app.get('/api/debug/pitch/:id/stats', async (req, res) => {
  try {
    const data = await pitchGet(
      `/matches/${encodeURIComponent(req.params.id)}/live`
    );

    res.json({
      success: true,
      data
    });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/dashboard', (req, res) => {
  res.type('html').send(`
<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body {
  font-family: Arial, sans-serif;
  background: #101827;
  color: #fff;
  padding: 18px;
}
.card {
  background: #1d293b;
  padding: 16px;
  margin: 12px 0;
  border-radius: 12px;
}
.green { color: #38d982; }
.red { color: #ff6262; }
.small { color: #aab6c8; font-size: 13px; }
.bar {
  height: 8px;
  background: #35445a;
  border-radius: 8px;
  overflow: hidden;
}
.fill {
  height: 100%;
  background: #38d982;
}
</style>
</head>
<body>
<h2>Goal Radar</h2>
<div id="status">Maçlar yükleniyor...</div>
<div id="matches"></div>

<script>
async function load() {
  try {
    const r = await fetch('/api/analysis');
    const d = await r.json();

    document.getElementById('status').textContent =
      'Canlı maç: ' + d.live_total +
      ' | Analiz: ' + d.analyzed_total;

    document.getElementById('matches').innerHTML =
      d.matches.map(m => {
        const a = m.analysis || {};

        function block(title, p) {
          if (!p || !p.available) {
            return '<p>' + title + ': Veri bekleniyor</p>';
          }

          return '<p>' + title +
            ' — <span class="green">OLUR ' +
            p.olur + '%</span> / ' +
            '<span class="red">OLMAZ ' +
            p.olmaz + '%</span></p>' +
            '<div class="bar"><div class="fill" style="width:' +
            p.olur + '%"></div></div>';
        }

        return '<div class="card">' +
          '<b>' + m.home + ' - ' + m.away + '</b>' +
          '<p>' + m.homeScore + ' - ' + m.awayScore +
          ' | ' + m.minute + '’</p>' +
          block('İlk yarı', a.firstHalf) +
          block('İkinci yarı', a.secondHalf) +
          '<p class="small">Tahminler geçicidir; model henüz kalibre edilmemiştir.</p>' +
          '</div>';
      }).join('');

  } catch (e) {
    document.getElementById('status').textContent =
      'Bağlantı hatası';
  }
}

load();
setInterval(load, 30000);
</script>
</body>
</html>
  `);
});

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
    console.log(
      `PitchAPI: ${API_KEY ? 'configured' : 'MISSING'}`
    );
    console.log('Supabase: disabled');
    console.log('FCM: disabled');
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

start().catch(error => {
  console.error('Startup error:', error);
  process.exit(1);
});
