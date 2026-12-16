'use strict';
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const env = process.env;
const PORT = Number(env.PORT || 3000);
const API_KEY = String(env.PITCHAPI_KEY || env.PITCHAPI_API_KEY || '').trim();
const API_BASE = 'https://api.pitchapi.dev/v1';
const SB_URL = String(env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = env.SUPABASE_SERVICE_ROLE_KEY || '';
const SB_ON = Boolean(SB_URL && SB_KEY);
const APP_KEY = env.APP_KEY || '';      // uygulamanın cihaz kaydı için
const ADMIN_KEY = env.ADMIN_KEY || '';  // debug uçları için

const FIXTURE_MS = 180000, LIVE_MS = 75000, GAP_MS = 1100;
const BEFORE_MS = 10 * 60000, AFTER_MS = 5 * 3600000;

const FINISHED = ['finished', 'ft', 'full_time', 'fulltime', 'after_extra_time', 'after_penalties'];
const DEAD = ['cancelled', 'canceled', 'abandoned', 'postponed'];
const LIVE = ['live', 'started', 'in_play', 'inplay', 'in_progress', '1h', '2h',
  'first_half', 'second_half', 'firsthalf', 'secondhalf', 'halftime', 'half_time', 'ht'];

const matches = new Map();
const predictions = new Map();
const done = new Set();          // bitmiş / iptal maçlar
const pending = new Set();       // sonucu bekleyen tahmini olan maçlar
const lastSaved = new Map();
const lastScore = new Map();
const devices = new Map();
const sentLocal = new Set();
const state = { fixtureAt: null, liveAt: null, apiError: null, dbError: null,
  fcmError: null, pausedUntil: 0 };
let factor = 1;

const now = () => new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pick = (...v) => v.find(x => x !== undefined && x !== null) ?? null;
const norm = s => String(s ?? '').toLowerCase().replace(/[\s-]+/g, '_');
const squash = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const total = (h, a) => (h === null || a === null) ? null : Number(h) + Number(a);
const enc = encodeURIComponent;

/* ---------- PitchAPI: tek sıra, aralıklı, 429 beklemeli ---------- */
let chain = Promise.resolve();
let lastRequest = 0;

function pitchGet(path) {
  const run = chain.then(() => request(path));
  chain = run.catch(() => {});
  return run;
}

async function request(path) {
  if (!API_KEY) throw new Error('PITCHAPI_KEY eksik');
  if (Date.now() < state.pausedUntil) {
    throw Object.assign(new Error('API kota beklemesinde'), { status: 429 });
  }
  await sleep(Math.max(0, GAP_MS - (Date.now() - lastRequest)));
  lastRequest = Date.now();
  const res = await fetch(API_BASE + path, {
    headers: { 'X-API-KEY': API_KEY, Accept: 'application/json' },
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => null);
  if (res.status === 429) {
    const header = res.headers.get('retry-after');
    const seconds = Number(header) || (Date.parse(header) - Date.now()) / 1000 || 60;
    state.pausedUntil = Date.now() + Math.max(10, seconds) * 1000;
  }
  if (!res.ok || !body || body.error) {
    const msg = body?.error?.message || body?.message || `PitchAPI HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return body.data !== undefined ? body.data : body;
}

/* ---------- Supabase ---------- */
async function db(path, { method = 'GET', body, prefer } = {}) {
  if (!SB_ON) return null;
  try {
    const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
      method,
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
        'Content-Type': 'application/json', ...(prefer && { Prefer: prefer }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${text.slice(0, 200)}`);
    state.dbError = null;
    return text ? JSON.parse(text) : [];
  } catch (e) {
    state.dbError = e.message;
    console.error(e.message);
    return null;
  }
}

/* ---------- Maç normalizasyonu ---------- */
function normalizeMatch(raw) {
  const id = raw?.id ?? raw?.match_id;
  if (!id) return null;
  const home = raw.home_team || raw.home || raw.homeTeam || {};
  const away = raw.away_team || raw.away || raw.awayTeam || {};
  const league = raw.league || raw.competition || {};
  const name = x => typeof x === 'string' ? x : (x.name || '');
  return {
    id: String(id), league: name(league) || raw.league_name || '',
    home: name(home), away: name(away),
    homeImage: home.image_url || null, awayImage: away.image_url || null,
    homeScore: pick(raw.score_home, raw.home_score),
    awayScore: pick(raw.score_away, raw.away_score),
    status: norm(raw.status), live: raw.live === true,
    minute: Number(pick(raw.clock?.minute, raw.minute, raw.elapsed)) || 0,
    addedMinute: Number(pick(raw.clock?.added_minute, raw.added_minute)) || 0,
    kickoff: raw.time_utc || raw.kickoff || raw.start_time || raw.date || null
  };
}

const isOver = m => FINISHED.includes(m.status) || DEAD.includes(m.status);
const isLive = m => !isOver(m) && (m.live || LIVE.includes(m.status));
const startOf = m => Date.parse(m.kickoff) || null;

function isCandidate(m) {
  if (isOver(m)) return false;
  if (isLive(m)) return true;
  const s = startOf(m);
  return s !== null && s >= Date.now() - AFTER_MS && s <= Date.now() + BEFORE_MS;
}

/* ---------- İstatistik: iki takımın toplamı ---------- */
const STAT_NAMES = {
  shots: ['totalshots', 'shotstotal', 'shots'],
  shotsOnTarget: ['shotsontarget', 'shotsongoal', 'ontarget'],
  xg: ['expectedgoals', 'expectedgoalsxg', 'xg']
};
const HALF_RE = { 1: /^(firsthalf|1h|1sthalf|period1)$/, 2: /^(secondhalf|2h|2ndhalf|period2)$/ };
const ANY_HALF = /^(firsthalf|secondhalf|1h|2h|1sthalf|2ndhalf|period1|period2)$/;

function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return null;
  const m = v.match(/\d+(?:[.,]\d+)?/);
  return m ? Number(m[0].replace(',', '.')) : null;
}

function periodNodes(node, re, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return out;
  if (!Array.isArray(node) && re.test(squash(pick(node.period, node.half, node.name, node.label)))) {
    out.push(node);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (re.test(squash(k)) && v && typeof v === 'object') out.push(v);
    else periodNodes(v, re, out, depth + 1);
  }
  return out;
}

// found: "istatistik|taraf" -> değer. Aynı veri iki kez gelirse iki kez sayılmaz.
function collect(node, found, side = '', skipHalves = false, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (!Array.isArray(node)) {
    if (skipHalves && ANY_HALF.test(squash(pick(node.period, node.half, node.name)))) return;
    side = String(pick(node.side, node.team_id, node.team?.id, side));
    const label = squash(pick(node.key, node.stat_name, node.type, node.name, node.label));
    const put = (stat, s, v) => {
      const n = toNumber(v);
      if (label && n !== null && STAT_NAMES[stat].includes(label)) found.set(`${stat}|${s}`, n);
    };
    for (const stat of Object.keys(STAT_NAMES)) {
      put(stat, 'home', node.home);
      put(stat, 'away', node.away);
      put(stat, side, pick(node.value, node.total));
    }
  }
  for (const [k, v] of Object.entries(node)) {
    const key = squash(k);
    if (skipHalves && ANY_HALF.test(key)) continue;
    const stat = Object.keys(STAT_NAMES).find(s => STAT_NAMES[s].includes(key));
    const n = toNumber(v);
    if (stat && n !== null) found.set(`${stat}|${side}`, n);
    else collect(v, found, /^(home|away)/.test(key) ? key.slice(0, 4) : side, skipHalves, depth + 1);
  }
}

function halfStats(sources, half) {
  const found = new Map();
  for (const src of sources) for (const n of periodNodes(src, HALF_RE[half])) collect(n, found);
  // İlk yarı oynanırken maç toplamı = ilk yarı istatistiği
  if (!found.size && half === 1) for (const src of sources) collect(src, found, '', true);
  const out = {};
  for (const stat of Object.keys(STAT_NAMES)) {
    const entries = [...found].filter(([k]) => k.startsWith(stat + '|'));
    const sided = entries.filter(([k]) => !k.endsWith('|'));
    const use = sided.length ? sided : entries;
    out[stat] = use.length ? use.reduce((a, [, v]) => a + v, 0) : null;
  }
  return out;
}

/* ---------- Model ---------- */
function currentHalf(m, live) {
  const p = squash(pick(live.clock?.period, live.period, live.status, m.status));
  if (p.includes('extra') || p.includes('penalt')) return -1;
  if (p === 'ht' || p.includes('halftime')) return 0;
  if (p.includes('second') || p === '2h') return 2;
  if (p.includes('first') || p === '1h') return 1;
  return m.minute > 45 ? 2 : 1;
}

function predict(stats, m, half) {
  const xg = stats.xg ?? (stats.shotsOnTarget !== null ? stats.shotsOnTarget * 0.3
    : stats.shots !== null ? stats.shots * 0.1 : null);
  if (xg === null) return { available: false, reason: 'Yeterli istatistik yok.' };
  const elapsed = Math.max(1, m.minute - (half === 2 ? 45 : 0) + m.addedMinute);
  const remaining = Math.max(1, 45 + (half === 1 ? 2 : 5) - elapsed);
  // İlk dakikalardaki aşırı sıçramayı yumuşatmak için 15 dk'lık ortalama (varsayım)
  const rate = (xg + 1.3 * 15 / 45) / (elapsed + 15);
  const raw = 1 - Math.exp(-rate * remaining);
  const p = Math.max(0.01, Math.min(0.99, raw * factor));
  const olur = Math.round(p * 1000) / 10;
  return { available: true, half, olur, olmaz: Math.round((100 - olur) * 10) / 10,
    raw, remainingMinutes: remaining, calibrated: factor !== 1,
    method: stats.xg !== null ? 'xG' : 'şut tahmini' };
}

/* ---------- Sonuçlar ve kalibrasyon ---------- */
const openRows = (id, half, extra = '') =>
  `gr_predictions?match_id=eq.${enc(id)}&half=eq.${half}&resolved=eq.false${extra}`;
const mark = (path, goal) => db(path, { method: 'PATCH', body: { resolved: true, goal_after: goal } });

async function closeHalf(id, half, goals) {
  const a = await mark(openRows(id, half, `&goals_so_far=lt.${goals}`), true);
  const b = await mark(openRows(id, half), false);
  return a !== null && b !== null;
}

async function finishMatch(m) {
  done.add(m.id);
  predictions.delete(m.id);
  lastScore.delete(m.id);
  if (!SB_ON) return;
  const goals = total(m.homeScore, m.awayScore);
  if (FINISHED.includes(m.status) && goals !== null) {
    await db('gr_results?on_conflict=match_id', { method: 'POST',
      prefer: 'resolution=ignore-duplicates',
      body: { match_id: m.id, home: m.home, away: m.away,
        home_score: m.homeScore, away_score: m.awayScore } });
    // Uzatmaya giden maçta 90 dk skoru bilinmediği için 2. yarı etiketlenmez
    if (m.status === 'finished' || ['ft', 'full_time', 'fulltime'].includes(m.status)) {
      if (await closeHalf(m.id, 2, goals)) pending.delete(m.id);
      // Devre arası kaçırıldıysa 1. yarı kayıtları belirsizdir, silinir
      await db(openRows(m.id, 1), { method: 'DELETE' });
      return;
    }
  }
  if (await db(`gr_predictions?match_id=eq.${enc(m.id)}&resolved=eq.false`, { method: 'DELETE' })) {
    pending.delete(m.id);
  }
}

async function track(m, half, pred) {
  const goals = total(m.homeScore, m.awayScore);
  if (!SB_ON || goals === null || half < 0) return;
  if (half === 0) { await closeHalf(m.id, 1, goals); return; }
  if (half === 2) {
    await mark(openRows(m.id, 1, `&goals_so_far=eq.${goals}`), false);
    await db(openRows(m.id, 1), { method: 'DELETE' });
  }
  await mark(openRows(m.id, half, `&goals_so_far=lt.${goals}`), true);
  const key = `${m.id}:${half}`;
  if (!pred?.available || Date.now() - (lastSaved.get(key) || 0) < 120000) return;
  const ok = await db('gr_predictions', { method: 'POST', body: {
    match_id: m.id, half, minute: m.minute, goals_so_far: goals,
    p_raw: pred.raw, p_final: pred.olur / 100 } });
  if (ok) { lastSaved.set(key, Date.now()); pending.add(m.id); }
}

async function calibrate() {
  const rows = await db('gr_predictions?resolved=eq.true&select=p_raw,goal_after&order=id.desc&limit=1000');
  if (!rows || rows.length < 200) return;
  const expected = rows.reduce((s, r) => s + r.p_raw, 0);
  const actual = rows.filter(r => r.goal_after).length;
  if (expected > 0) factor = Math.max(0.5, Math.min(1.5, actual / expected));
}

// Listeden düşen veya yeniden başlatmada yarım kalan maçları kapat
async function settle() {
  let checked = 0;
  for (const id of pending) {
    const known = matches.get(id);
    if (known && isCandidate(known)) continue;
    if (checked++ >= 5) break;
    try {
      const d = await pitchGet(`/matches/${enc(id)}`);
      const m = normalizeMatch(d.match || d);
      if (m && isOver(m)) await finishMatch(m);
      else { pending.delete(id); pending.add(id); }
    } catch (e) {
      state.apiError = e.message;
      if (e.status === 429) break;
    }
  }
}

/* ---------- Firebase bildirimleri ---------- */
let messaging = null;
if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    const { initializeApp, cert } = require('firebase-admin/app');
    initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
    messaging = require('firebase-admin/messaging').getMessaging();
  } catch (e) { state.fcmError = e.message; }
}

// Aynı anahtar ikinci kez gönderilmez (Supabase varsa yeniden başlatmada da)
async function claim(key) {
  if (sentLocal.has(key)) return false;
  sentLocal.add(key);
  if (sentLocal.size > 5000) sentLocal.delete(sentLocal.values().next().value);
  if (!SB_ON) return true;
  const rows = await db('gr_sent?on_conflict=key', { method: 'POST',
    prefer: 'resolution=ignore-duplicates,return=representation', body: { key } });
  if (rows === null) sentLocal.delete(key);
  return Boolean(rows?.length);
}

async function notify(prefix, wants, title, body, matchId) {
  if (!messaging) return;
  for (const [token, d] of devices) {
    if (!d.enabled || !wants(d)) continue;
    const id = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
    if (!await claim(`${prefix}:${id}`)) continue;
    try {
      await messaging.send({ token, notification: { title, body }, data: { matchId } });
    } catch (e) {
      state.fcmError = e.message;
      if (e.code === 'messaging/registration-token-not-registered') {
        devices.delete(token);
        await db(`gr_devices?token=eq.${enc(token)}`, { method: 'DELETE' });
      }
    }
  }
}

/* ---------- Canlı analiz ---------- */
async function analyze(m, live) {
  const stats = await pitchGet(`/matches/${enc(m.id)}/stats`).catch(e => {
    state.apiError = e.message; return null;
  });
  const half = currentHalf(m, live);
  const sources = [live, stats].filter(Boolean);
  const off = reason => ({ available: false, reason });
  const firstHalf = half === 1 ? predict(halfStats(sources, 1), m, 1)
    : off(half === 0 ? 'Devre arası.' : 'İlk yarı sona erdi.');
  const secondHalf = half === 2 ? predict(halfStats(sources, 2), m, 2)
    : off(half < 0 ? 'Normal süre bitti.' : 'İkinci yarı henüz başlamadı.');
  predictions.set(m.id, { matchId: m.id, currentHalf: half, firstHalf, secondHalf,
    updatedAt: now() });

  const goals = total(m.homeScore, m.awayScore);
  const title = `${m.home} - ${m.away}`;
  const score = `${m.homeScore}-${m.awayScore}, ${m.minute}'`;
  if (goals !== null) {
    if (lastScore.has(m.id) && goals > lastScore.get(m.id)) {
      await notify(`goal:${m.id}:${goals}`, d => d.goals, `Gol! ${title}`, score, m.id);
    }
    lastScore.set(m.id, goals);
  }
  const pred = half === 1 ? firstHalf : secondHalf;
  if (pred.available) {
    await notify(`pred:${m.id}:${half}`, d => pred.olur >= d.threshold, title,
      `${score} | Bu yarıda gol olasılığı %${pred.olur}`, m.id);
  }
  await track(m, half, pred);
}

async function refreshFixtures() {
  const found = new Map();
  for (const offset of [-1, 0, 1]) {
    const date = new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const data = await pitchGet(`/date/${date}?status=all`);
    const list = Array.isArray(data) ? data
      : data.matches || data.items || data.fixtures || data.results || [];
    for (const raw of list) {
      const m = normalizeMatch(raw);
      if (m) found.set(m.id, m);
    }
  }
  for (const m of found.values()) {
    if (isOver(m)) {
      if (pending.has(m.id)) await finishMatch(m);
      done.add(m.id);
      matches.delete(m.id);
      predictions.delete(m.id);
    } else if (!done.has(m.id)) {
      const old = matches.get(m.id);
      // Fikstür verisi daha yavaş güncellenir; canlı bilgiyi ezme
      matches.set(m.id, old && isLive(old) ? old : m);
    }
  }
  for (const [id, m] of matches) {
    const stale = !isLive(m) && startOf(m) && Date.now() - startOf(m) > AFTER_MS;
    if (stale || (!found.has(id) && !isLive(m))) { matches.delete(id); predictions.delete(id); }
  }
  state.fixtureAt = now();
}

async function refreshLive() {
  let failed = false;
  for (const m of [...matches.values()].filter(isCandidate)) {
    try {
      const live = await pitchGet(`/matches/${enc(m.id)}/live`);
      const status = norm(pick(live.status, live.clock?.period, live.period));
      const next = {
        ...m, status,
        minute: Number(pick(live.clock?.minute, live.minute, m.minute)) || 0,
        addedMinute: Number(pick(live.clock?.added_minute, live.added_minute)) || 0,
        homeScore: pick(live.score_home, m.homeScore),
        awayScore: pick(live.score_away, m.awayScore),
        updatedAt: now()
      };
      if (isOver(next)) {
        await finishMatch(next);
        matches.delete(m.id);
      } else if (live.live === true && live.stale !== true) {
        next.live = true;
        next.status = LIVE.includes(status) ? status : 'live';
        matches.set(m.id, next);
        await analyze(next, live);
      } else {
        predictions.delete(m.id);
        if (live.live === false) matches.set(m.id, { ...m, live: false, status: status || 'scheduled' });
      }
    } catch (e) {
      failed = true;
      state.apiError = `${m.id}: ${e.message}`;
      console.error(state.apiError);
      if (e.status === 429) break;
    }
  }
  await settle();
  if (!failed) { state.liveAt = now(); state.apiError = null; }
}

/* ---------- HTTP ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '16kb' }));

const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
app.use((req, res, next) => {
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > 120) return res.status(429).json({ success: false, error: 'Çok fazla istek' });
  next();
});

const guard = key => (req, res, next) =>
  key && req.get('x-api-key') === key ? next()
    : res.status(401).json({ success: false, error: 'Yetkisiz' });
const view = m => ({ ...m, analysis: predictions.get(m.id) || null });

app.get('/health', (req, res) => {
  const list = [...matches.values()];
  const stuck = !state.liveAt || Date.now() - Date.parse(state.liveAt) > 5 * LIVE_MS;
  res.json({
    success: true, status: stuck || state.apiError || state.dbError ? 'degraded' : 'healthy',
    uptime: Math.round(process.uptime()),
    match_count: list.length, live_count: list.filter(isLive).length,
    analyzed_count: predictions.size, pending_results: pending.size,
    last_fixture_refresh: state.fixtureAt, last_live_refresh: state.liveAt,
    api_paused_seconds: Math.max(0, Math.ceil((state.pausedUntil - Date.now()) / 1000)),
    pitchapi_configured: Boolean(API_KEY), supabase_configured: SB_ON,
    fcm_configured: Boolean(messaging), devices: devices.size,
    calibration_factor: factor,
    errors: { api: state.apiError, supabase: state.dbError, fcm: state.fcmError }
  });
});

app.get('/api/matches', (req, res) => {
  const list = [...matches.values()];
  res.json({ success: true, total: list.length, live: list.filter(isLive).length, matches: list });
});

app.get('/api/analysis', (req, res) => {
  const list = [...matches.values()].filter(isLive).map(view);
  const analyzed = list.filter(m =>
    m.analysis?.firstHalf.available || m.analysis?.secondHalf.available).length;
  res.json({ success: true, total: list.length, live_total: list.length,
    analyzed_total: analyzed, updated_at: state.liveAt, matches: list });
});

app.get('/api/matches/:id', (req, res) => {
  const m = matches.get(req.params.id);
  if (!m) return res.status(404).json({ success: false, error: 'Maç bulunamadı' });
  res.json({ success: true, match: view(m) });
});

app.get('/api/history', async (req, res) => {
  const rows = await db('gr_predictions?select=*&order=id.desc&limit=100');
  const results = await db('gr_results?select=*&order=finished_at.desc&limit=50');
  res.status(rows && results ? 200 : 503).json({ success: Boolean(rows && results),
    predictions: rows || [], results: results || [] });
});

app.get('/api/performance', async (req, res) => {
  const rows = await db('gr_predictions?resolved=eq.true&select=p_final,goal_after&order=id.desc&limit=1000');
  if (!rows) return res.status(503).json({ success: false, error: 'Supabase yok' });
  const buckets = [0, 20, 40, 60, 80].map(from => {
    const b = rows.filter(r => r.p_final * 100 >= from && (from === 80 || r.p_final * 100 < from + 20));
    return { range: `${from}-${from + 20}`, count: b.length,
      actual_percent: b.length ? Math.round(100 * b.filter(r => r.goal_after).length / b.length) : null };
  });
  const brier = rows.length ? rows.reduce((s, r) => s + (r.p_final - Number(r.goal_after)) ** 2, 0) / rows.length : null;
  res.json({ success: true, count: rows.length, brier, buckets });
});

app.post('/api/devices', guard(APP_KEY), async (req, res) => {
  const { token, enabled = true, goals = true, threshold = 70 } = req.body || {};
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096 ||
      typeof enabled !== 'boolean' || typeof goals !== 'boolean' ||
      !Number.isInteger(threshold) || threshold < 1 || threshold > 99) {
    return res.status(400).json({ success: false, error: 'Geçersiz veri' });
  }
  if (!devices.has(token) && devices.size >= 1000) {
    return res.status(429).json({ success: false, error: 'Cihaz sınırı doldu' });
  }
  devices.set(token, { enabled, goals, threshold });
  if (SB_ON) {
    const ok = await db('gr_devices?on_conflict=token', { method: 'POST',
      prefer: 'resolution=merge-duplicates', body: { token, enabled, goals, threshold } });
    if (!ok) return res.status(503).json({ success: false, error: 'Kaydedilemedi' });
  }
  res.json({ success: true });
});

app.get('/api/debug/pitch/:id', guard(ADMIN_KEY), async (req, res) => {
  const id = enc(req.params.id);
  const get = p => pitchGet(p).catch(e => ({ debug_error: e.message }));
  res.json({ live: await get(`/matches/${id}/live`), stats: await get(`/matches/${id}/stats`) });
});

app.get(['/', '/dashboard'], (req, res) => res.type('html').send(PAGE));

const PAGE = `<!doctype html><html lang="tr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Goal Radar</title>
<style>
:root{color-scheme:light dark}body{font-family:system-ui,sans-serif;max-width:560px;margin:auto;padding:16px}
details{border-bottom:1px solid #8886;padding:12px 0}summary{cursor:pointer;font-weight:600}
.bar{display:flex;height:10px;background:#d64545;border-radius:5px;overflow:hidden}.bar i{background:#1f9d5b}
.g{color:#1f9d5b}.r{color:#d64545}
</style>
<h1>Goal Radar</h1><p id="s">Maçlar yükleniyor…</p><div id="list"></div>
<script>
const esc=v=>String(v??'-').replace(/[&<>"]/g,c=>'&#'+c.charCodeAt(0)+';');
function block(t,p){
 if(!p||!p.available)return '<p>'+t+': '+esc(p?p.reason:'Veri bekleniyor')+'</p>';
 return '<p>'+t+': <b class="g">OLUR %'+p.olur+'</b> <b class="r">OLMAZ %'+p.olmaz+
  '</b></p><div class="bar"><i style="width:'+p.olur+'%"></i></div>';}
async function load(){
 try{
  const d=await (await fetch('/api/analysis')).json();
  const open=new Set([...document.querySelectorAll('details[open]')].map(e=>e.id));
  s.textContent=d.live_total?d.live_total+' canlı maç':'Şu an canlı maç yok.';
  list.innerHTML=d.matches.map(m=>{const a=m.analysis||{};
   return '<details id="m'+esc(m.id)+'"><summary>'+esc(m.home)+' '+esc(m.homeScore)+' - '+
    esc(m.awayScore)+' '+esc(m.away)+' ('+m.minute+'\\u2019)</summary><p>'+esc(m.league)+'</p>'+
    block('İlk yarı',a.firstHalf)+block('İkinci yarı',a.secondHalf)+'</details>';}).join('');
  open.forEach(id=>{const e=document.getElementById(id);if(e)e.open=true;});
 }catch(e){s.textContent='Bağlantı kurulamadı, 30 saniye sonra tekrar denenecek.';}
}
load();setInterval(load,30000);
</script></html>`;

/* ---------- Başlatma ---------- */
async function loop(task, ms) {
  try { await task(); }
  catch (e) { state.apiError = e.message; console.error(e.message); }
  setTimeout(() => loop(task, ms), ms);
}

async function start() {
  app.listen(PORT, () => console.log(`Goal Radar ${PORT}`));
  for (const d of await db('gr_devices?select=*') || []) devices.set(d.token, d);
  for (const r of await db('gr_predictions?resolved=eq.false&select=match_id&limit=1000') || []) {
    pending.add(r.match_id);
  }
  await loop(calibrate, 1800000);
  await loop(refreshFixtures, FIXTURE_MS);
  await loop(refreshLive, LIVE_MS);
}

if (require.main === module) start();
module.exports = { halfStats, predict, normalizeMatch };
