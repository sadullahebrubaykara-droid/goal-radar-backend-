
'use strict';

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.PITCHAPI_API_KEY || '').trim();
const API_BASE = 'https://api.pitchapi.dev/v1';

const FIXTURE_REFRESH_MS = 180000;
const LIVE_REFRESH_MS = 75000;
const REQUEST_TIMEOUT_MS = 15000;

let matches = [];
let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastError = null;
let isRefreshingFixtures = false;
let isRefreshingLive = false;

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

async function pitchGet(path) {
  if (!API_KEY) {
    throw new Error('PITCHAPI_API_KEY Render ortam değişkeninde bulunamadı.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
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
      throw new Error(body.error.message || 'PitchAPI hata döndürdü.');
    }

    return body?.data ?? body;
  } finally {
    clearTimeout(timer);
  }
}

function firstValue(obj, keys, fallback = null) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return fallback;
}

function normalizeMatch(raw) {
  const home = raw.home_team || raw.home || {};
  const away = raw.away_team || raw.away || {};

  const id = raw.id || raw.match_id;

  if (!id) return null;

  const status = String(raw.status || '').toLowerCase();

  return {
    id: String(id),
    league: raw.competition?.name ||
            raw.league?.name ||
            raw.competition_name ||
            raw.league_name ||
            '',
    home: typeof home === 'string' ? home : (home.name || ''),
    away: typeof away === 'string' ? away : (away.name || ''),
    homeScore: firstValue(raw, ['score_home', 'home_score'], null),
    awayScore: firstValue(raw, ['score_away', 'away_score'], null),
    status,
    minute: Number(
      raw.minute ??
      raw.clock?.minute ??
      raw.elapsed ??
      0
    ),
    addedMinute: Number(
      raw.added_minute ??
      raw.clock?.added_minute ??
      0
    ),
    kickoff: raw.time_utc || raw.kickoff || raw.date || null,
    live: raw.live === true || status === 'started' || status === 'live',
    raw
  };
}

function isFinished(match) {
  const s = String(match.status || '').toLowerCase();

  return (
    s === 'finished' ||
    s === 'ft' ||
    s === 'after_extra_time' ||
    s === 'after_penalties' ||
    s === 'cancelled' ||
    s === 'abandoned'
  );
}

function isLive(match) {
  if (isFinished(match)) return false;

  const s = String(match.status || '').toLowerCase();

  return (
    match.live === true ||
    s === 'started' ||
    s === 'live' ||
    s === '1h' ||
    s === '2h' ||
    s === 'halftime' ||
    s === 'half_time' ||
    s === 'in_play'
  );
}

function findArraysByPeriod(root, wanted) {
  const found = [];
  const seen = new Set();

  function walk(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return;

    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const period = String(
      node.period ||
      node.half ||
      node.name ||
      node.label ||
      ''
    ).toLowerCase();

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
    for (const item of node) flattenStats(item, output);
    return output;
  }

  const key = String(
    node.key ||
    node.name ||
    node.label ||
    node.type ||
    ''
  ).toLowerCase();

  const value = node.value ?? node.home ?? node.total ?? node.display_value;

  if (key && value !== undefined && value !== null) {
    output.push({
      key,
      value: String(value),
      format: node.format_type || ''
    });
  }

  for (const [k, v] of Object.entries(node)) {
    if (k !== 'value') flattenStats(v, output);
  }

  return output;
}

function numericStat(stats, patterns) {
  for (const stat of stats) {
    if (patterns.some(p => stat.key.includes(p))) {
      const match = String(stat.value).match(/-?\d+(?:[.,]\d+)?/);
      if (match) {
        const value = Number(match[0].replace(',', '.'));
        if (Number.isFinite(value)) return value;
      }
    }
  }

  return null;
}

function extractHalfStats(liveData, fullStats, halfNumber) {
  const wanted = halfNumber === 1 ? 'firsthalf' : 'secondhalf';

  const sources = [
    liveData?.team_stats,
    liveData?.stats,
    liveData?.statistics,
    liveData,
    fullStats?.team_stats,
    fullStats?.stats,
    fullStats
  ].filter(Boolean);

  let candidates = [];

  for (const source of sources) {
    candidates.push(...findArraysByPeriod(source, wanted));
  }

  if (!candidates.length) {
    return {
      available: false,
      reason: 'Bu maç için yarıya özel takım istatistiği bulunamadı.'
    };
  }

  const flattened = candidates.flatMap(item => flattenStats(item));

  const unique = [];
  const seen = new Set();

  for (const item of flattened) {
    const k = `${item.key}:${item.value}`;
    if (!seen.has(k)) {
      seen.add(k);
      unique.push(item);
    }
  }

  const shots = numericStat(unique, ['total_shots', 'shots']);
  const shotsOnTarget = numericStat(unique, ['shots_on_target', 'on_target']);
  const xg = numericStat(unique, ['expected_goals', 'xg']);

  if (shots === null && shotsOnTarget === null && xg === null) {
    return {
      available: false,
      reason: 'Yarıya özel gol tahmini için yeterli istatistik bulunamadı.'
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
  if (!Number.isFinite(rate) || rate < 0 || remainingMinutes <= 0) {
    return null;
  }

  const expected = rate * remainingMinutes;
  return 1 - Math.exp(-expected);
}

function calculatePrediction(stats, elapsed, half) {
  if (!stats || !stats.available) {
    return {
      available: false,
      reason: stats?.reason || 'İstatistik yok.'
    };
  }

  const halfLength = 45;
  const remaining = Math.max(0, halfLength - elapsed);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu yarının normal süresi tamamlandı.'
    };
  }

  let rate = null;
  let method = '';

  if (stats.xg !== null && stats.xg !== undefined) {
    rate = Math.max(0, stats.xg / Math.max(elapsed, 1));
    method = 'yarı xG / geçen dakika';
  } else if (
    stats.shotsOnTarget !== null &&
    stats.shotsOnTarget !== undefined
  ) {
    // Geçici gösterge: isabetli şut başına sabit gol dönüşüm varsayımı.
    // Gerçek kalibrasyon yapılana kadar kesin olasılık olarak sunulmaz.
    const estimatedXg = stats.shotsOnTarget * 0.30;
    rate = estimatedXg / Math.max(elapsed, 1);
    method = 'geçici isabetli şut modeli';
  }

  if (rate === null) {
    return {
      available: false,
      reason: 'Tahmin için kullanılabilir veri yok.'
    };
  }

  const pGoal = poissonGoalProbability(rate, remaining);

  if (pGoal === null) {
    return {
      available: false,
      reason: 'Olasılık hesaplanamadı.'
    };
  }

  const olur = Math.max(0, Math.min(100, pGoal * 100));

  return {
    available: true,
    half,
    remainingMinutes: remaining,
    olur: Number(olur.toFixed(1)),
    olmaz: Number((100 - olur).toFixed(1)),
    method,
    provisional: true,
    warning: 'Bu model henüz geçmiş maçlarla kalibre edilmemiştir.'
  };
}

function currentHalf(match, live) {
  const period = String(
    live?.clock?.period ||
    live?.period ||
    live?.status ||
    match.status ||
    ''
  ).toLowerCase();

  if (
    period.includes('second') ||
    period === '2h' ||
    period.includes('secondhalf')
  ) return 2;

  if (
    period.includes('first') ||
    period === '1h' ||
    period.includes('firsthalf')
  ) return 1;

  const minute = Number(
    live?.clock?.minute ??
    live?.minute ??
    match.minute ??
    0
  );

  if (period.includes('half') && period.includes('time')) return 2;

  if (minute > 45) return 2;
  return 1;
}

async function analyzeMatch(match) {
  const live = await pitchGet(`/matches/${encodeURIComponent(match.id)}/live`);

  const half = currentHalf(match, live);

  const stats = await pitchGet(
    `/matches/${encodeURIComponent(match.id)}/stats`
  ).catch(() => null);

  const firstHalf = extractHalfStats(live, stats, 1);
  const secondHalf = extractHalfStats(live, stats, 2);

  const minute = Number(
    live?.clock?.minute ??
    live?.minute ??
    match.minute ??
    0
  );

  const added = Number(
    live?.clock?.added_minute ??
    live?.added_minute ??
    match.addedMinute ??
    0
  );

  const firstElapsed = Math.min(45, minute + added);
  const secondElapsed = Math.max(0, Math.min(45, minute - 45 + added));

  const firstPrediction = half === 1
    ? calculatePrediction(firstHalf, firstElapsed, 1)
    : {
        available: false,
        reason: 'İlk yarı sona erdi.'
      };

  const secondPrediction = half === 2
    ? calculatePrediction(secondHalf, secondElapsed, 2)
    : {
        available: false,
        reason: 'İkinci yarı henüz başlamadı.'
      };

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
    const dates = [utcDate(-1), utcDate(0), utcDate(1)];
    const all = [];

    for (const date of dates) {
      const data = await pitchGet(
        `/date/${date}?status=all`
      );

      const list = Array.isArray(data)
        ? data
        : (data.matches || data.items || []);

      for (const item of list) {
        const match = normalizeMatch(item);
        if (match) all.push(match);
      }

      await sleep(300);
    }

    const unique = new Map();
    for (const match of all) unique.set(match.id, match);

    matches = [...unique.values()].filter(m => !isFinished(m));
    lastFixtureRefresh = new Date().toISOString();
    lastError = null;
  } catch (error) {
    lastError = error.message;
    console.error('Fixture refresh error:', error.message);
  } finally {
    isRefreshingFixtures = false;
  }
}

async function refreshLive() {
  if (isRefreshingLive) return;
  isRefreshingLive = true;

  try {
    const active = matches.filter(isLive);

    for (const match of active) {
      try {
        await analyzeMatch(match);
      } catch (error) {
        lastError = error.message;
        console.error(`Live analysis ${match.id}:`, error.message);

        if (error.status === 429) {
          const seconds = Number(error.retryAfter || 15);
          await sleep(Math.max(10, seconds) * 1000);
        }
      }

      await sleep(1100);
    }

    lastLiveRefresh = new Date().toISOString();
  } finally {
    isRefreshingLive = false;
  }
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar API',
    status: 'running',
    version: '1.0.0'
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    match_count: matches.length,
    live_count: matches.filter(isLive).length,
    last_fixture_refresh: lastFixtureRefresh,
    last_live_refresh: lastLiveRefresh,
    last_error: lastError,
    pitchapi_configured: Boolean(API_KEY)
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    provider: 'PitchAPI',
    configured: Boolean(API_KEY),
    match_count: matches.length,
    live_count: matches.filter(isLive).length,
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
  res.json({
    total: matches.length,
    live: matches.filter(isLive).length,
    matches
  });
});

app.get('/api/matches/today', (req, res) => {
  const today = utcDate(0);

  const result = matches.filter(match => {
    if (!match.kickoff) return true;
    return String(match.kickoff).slice(0, 10) === today;
  });

  res.json({
    total: result.length,
    matches: result
  });
});

app.get('/api/analysis', (req, res) => {
  const result = matches
    .filter(isLive)
    .map(match => ({
      ...match,
      analysis: predictionCache.get(match.id) || null
    }));

  res.json({
    total: result.length,
    matches: result
  });
});

app.get('/api/matches/:id', async (req, res) => {
  const match = matches.find(m => m.id === req.params.id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    match,
    analysis: predictionCache.get(match.id) || null
  });
});

app.get('/api/debug/pitch/:id/stats', async (req, res) => {
  try {
    const data = await pitchGet(
      `/matches/${encodeURIComponent(req.params.id)}/live`
    );

    res.json(data);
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
body{font-family:Arial;background:#101827;color:#fff;padding:18px}
.card{background:#1d293b;padding:16px;margin:12px 0;border-radius:12px}
.green{color:#38d982}.red{color:#ff6262}
.small{color:#aab6c8;font-size:13px}
</style>
</head>
<body>
<h2>Goal Radar</h2>
<div id="status">Maçlar yükleniyor...</div>
<div id="matches"></div>
<script>
async function load(){
 try{
  const r=await fetch('/api/analysis');
  const d=await r.json();
  document.getElementById('status').textContent=
    'Canlı maç: '+d.total;
  document.getElementById('matches').innerHTML=d.matches.map(m=>{
   const a=m.analysis||{};
   function block(title,p){
    if(!p||!p.available)return '<p>'+title+': Veri bekleniyor</p>';
    return '<p>'+title+' — <span class="green">OLUR '+p.olur+'%</span> / <span class="red">OLMAZ '+p.olmaz+'%</span></p>';
   }
   return '<div class="card"><b>'+m.home+' - '+m.away+'</b>'+
    '<p>'+m.homeScore+' - '+m.awayScore+' | '+m.minute+'’</p>'+
    block('İlk yarı',a.firstHalf)+
    block('İkinci yarı',a.secondHalf)+
    '<p class="small">Tahminler geçicidir; kalibrasyon yapılmamıştır.</p>'+
    '</div>';
  }).join('');
 }catch(e){
  document.getElementById('status').textContent='Bağlantı hatası';
 }
}
load();
setInterval(load,30000);
</script>
</body>
</html>
  `);
});

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
    console.log(`PitchAPI key: ${API_KEY ? 'configured' : 'MISSING'}`);
  });

  await refreshFixtures();
  await refreshLive();

  setInterval(refreshFixtures, FIXTURE_REFRESH_MS);
  setInterval(refreshLive, LIVE_REFRESH_MS);
}

start().catch(error => {
  console.error('Startup error:', error);
  process.exit(1);
});
