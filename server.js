'use strict';

require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// -----------------------------------------------------------------------------
// CONFIGURATION
// -----------------------------------------------------------------------------
const PORT = Number(process.env.PORT || 10000);
const PITCH_KEY = process.env.PITCHAPI_API_KEY || process.env.PITCH_API_KEY || process.env.PITCHAPI_KEY || process.env.PITCH_KEY || '';
const GOAL_KEY = process.env.GOALAPI_API_KEY || process.env.GOAL_API_KEY || process.env.GOALAPI_KEY || process.env.GOALAPI || '';
const SPORT_KEY = process.env.SPORTAPI_API_KEY || process.env.SPORT_API_KEY || process.env.SPORTAPI_KEY || process.env.SPORTAPI || '';
const PITCH_BASE = (process.env.PITCHAPI_BASE_URL || 'https://api.pitchapi.dev').replace(/\/$/, '');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_KEY || '';
const FIXTURE_INTERVAL_MS = Math.max(120000, Number(process.env.FIXTURE_INTERVAL_MS || 180000));
const LIVE_SCAN_INTERVAL_MS = Math.max(60000, Number(process.env.LIVE_SCAN_INTERVAL_MS || 75000));
const LIVE_REQUEST_GAP_MS = Math.max(1000, Number(process.env.LIVE_REQUEST_GAP_MS || 1100));
const MAX_LIVE_REQUESTS_PER_SCAN = Math.min(50, Math.max(1, Number(process.env.MAX_LIVE_REQUESTS_PER_SCAN || 45)));
const KICKOFF_GRACE_MS = Math.max(90, Number(process.env.KICKOFF_GRACE_MINUTES || 240)) * 60000;
const REQUEST_TIMEOUT_MS = Math.max(5000, Number(process.env.REQUEST_TIMEOUT_MS || 15000));
const CALIBRATION_MIN_SAMPLES = Math.max(30, Number(process.env.CALIBRATION_MIN_SAMPLES || 30));
const LANG_DEFAULT = (process.env.DEFAULT_LANGUAGE || 'tr').toLowerCase() === 'en' ? 'en' : 'tr';

const matches = new Map();
const liveSnapshots = new Map();
const sourceStats = {
  PitchAPI: { configured: Boolean(PITCH_KEY), active: false, successes: 0, errors: 0, lastSuccess: null, lastError: null },
  GoalAPI: { configured: Boolean(GOAL_KEY), active: false, successes: 0, errors: 0, lastSuccess: null, lastError: 'Bu sürümde devre dışı; mevcut anahtar daha önce 403 döndürdü.' },
  SportAPI: { configured: Boolean(SPORT_KEY), active: false, successes: 0, errors: 0, lastSuccess: null, lastError: 'Anahtar korunuyor; sağlayıcının doğrulanmış API adresi/yanıt şeması olmadan çağrı yapılmıyor.' },
  Supabase: { configured: Boolean(SUPABASE_URL && SUPABASE_KEY), active: false, successes: 0, errors: 0, lastSuccess: null, lastError: null }
};

let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastRefreshError = null;
let fixtureBusy = false;
let liveBusy = false;
let lastLiveRequestAt = 0;
let shuttingDown = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const first = (...values) => values.find(v => v !== undefined && v !== null && v !== '');
const asArray = value => Array.isArray(value) ? value : [];

function num(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function utcDate(offset = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function unwrap(json) {
  if (json && Object.prototype.hasOwnProperty.call(json, 'data')) return json.data;
  return json;
}

function norm(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

// PitchAPI status is commonly `started` while other providers may say `live`, `1H`, etc.
function statusCode(raw) {
  if (raw && typeof raw === 'object') {
    raw = first(raw.code, raw.short, raw.name, raw.status, raw.type, raw.description);
  }
  const s = norm(raw);
  if (['started', 'live', 'inplay', '1h', '2h', 'ht', 'halftime', 'extratime', 'et', 'penalties', 'penaltyshootout', 'breaktime', 'bt'].includes(s)) return 'live';
  if (['finished', 'ft', 'fulltime', 'ended', 'aet', 'afterextratime', 'pen'].includes(s)) return 'finished';
  if (['postponed', 'postp', 'cancelled', 'canceled', 'abandoned', 'suspended'].includes(s)) return 'stopped';
  if (['scheduled', 'notstarted', 'ns', 'timed', 'upcoming', 'tbd'].includes(s)) return 'scheduled';
  return s ? 'unknown' : 'scheduled';
}

function extractStatus(raw) {
  return first(raw?.status, raw?.status_short, raw?.status_code, raw?.status_group, raw?.state, raw?.match_status, raw?.live === true ? 'started' : undefined);
}

function extractTeams(raw) {
  const h = first(raw?.home, raw?.home_team, raw?.team_home, raw?.localteam, {});
  const a = first(raw?.away, raw?.away_team, raw?.team_away, raw?.visitorteam, {});
  return {
    home: first(raw?.home_name, raw?.home_team_name, raw?.localteam_name, h?.name, h?.team_name, typeof h === 'string' ? h : null, raw?.team1),
    away: first(raw?.away_name, raw?.away_team_name, raw?.visitorteam_name, a?.name, a?.team_name, typeof a === 'string' ? a : null, raw?.team2)
  };
}

function normalizeFixture(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const teams = extractTeams(raw);
  const id = first(raw.id, raw.match_id, raw.fixture_id, raw.matchId);
  if (!id || !teams.home || !teams.away) return null;
  const clock = first(raw.clock, raw.time, {}) || {};
  const score = first(raw.score, {}) || {};
  const kickoff = toMs(first(raw.time_utc, raw.kickoff, raw.kickoff_at, raw.start_time, raw.match_timestamp, raw.date, raw.match_date));
  const originalStatus = extractStatus(raw);
  const state = statusCode(originalStatus);
  return {
    id: `pitch_${id}`,
    provider: 'PitchAPI',
    providerId: String(id),
    league: first(raw.league_name, raw.competition_name, raw.league?.name, raw.competition?.name, 'Unknown league'),
    country: first(raw.country_name, raw.country, raw.league?.country, ''),
    home: teams.home,
    away: teams.away,
    homeId: first(raw.home_id, raw.home?.id, raw.home_team?.id),
    awayId: first(raw.away_id, raw.away?.id, raw.away_team?.id),
    kickoff,
    providerStatus: String(typeof originalStatus === 'object' ? first(originalStatus.code, originalStatus.short, originalStatus.name) : first(originalStatus, 'unknown')),
    status: state,
    minute: num(first(clock.minute, raw.minute, raw.elapsed, raw.time_elapsed)),
    addedMinute: num(first(clock.added, clock.minute_added, raw.minute_added), 0),
    homeScore: num(first(raw.score_home, score.home, raw.home_score, raw.goals_home)),
    awayScore: num(first(raw.score_away, score.away, raw.away_score, raw.goals_away)),
    events: asArray(raw.events),
    statistics: first(raw.statistics, raw.stats, null),
    updatedAt: Date.now(),
    liveConfirmed: false,
    predictions: null
  };
}

function activeFixtureWindow(match) {
  if (match.status === 'finished' || match.status === 'stopped') return false;
  if (match.status === 'live') return true;
  if (!match.kickoff) return true;
  const now = Date.now();
  return match.kickoff >= now - KICKOFF_GRACE_MS && match.kickoff <= now + 48 * 3600000;
}

function isLiveCandidate(match) {
  if (!match || !match.providerId || match.status === 'finished' || match.status === 'stopped') return false;
  if (match.status === 'live') return true;
  // Critical fallback: do not rely solely on provider status. Scan matches whose kickoff has passed recently.
  return Boolean(match.kickoff && match.kickoff <= Date.now() && Date.now() - match.kickoff <= KICKOFF_GRACE_MS);
}

function mergeFixture(incoming) {
  const old = matches.get(incoming.id);
  if (!old) {
    matches.set(incoming.id, incoming);
    return;
  }
  const keepFresh = old.liveConfirmed && !incoming.liveConfirmed;
  matches.set(incoming.id, {
    ...old, ...incoming,
    status: keepFresh ? old.status : incoming.status,
    minute: keepFresh ? old.minute : first(incoming.minute, old.minute),
    addedMinute: keepFresh ? old.addedMinute : first(incoming.addedMinute, old.addedMinute, 0),
    homeScore: keepFresh ? old.homeScore : first(incoming.homeScore, old.homeScore),
    awayScore: keepFresh ? old.awayScore : first(incoming.awayScore, old.awayScore),
    events: keepFresh && old.events?.length ? old.events : (incoming.events?.length ? incoming.events : old.events || []),
    statistics: keepFresh && old.statistics ? old.statistics : first(incoming.statistics, old.statistics),
    predictions: old.predictions || null,
    liveConfirmed: old.liveConfirmed || incoming.liveConfirmed,
    updatedAt: Date.now()
  });
}

function publicMatch(match, lang = LANG_DEFAULT) {
  const out = { ...match };
  delete out.sourceRaw;
  if (lang === 'en') {
    out.statusText = ({ live: 'LIVE', scheduled: 'SCHEDULED', finished: 'FINISHED', stopped: 'STOPPED' })[out.status] || 'UNKNOWN';
    const p = out.predictions;
    if (p) for (const key of ['currentHalf', 'firstHalf', 'remainingMatch']) {
      if (p[key]?.label === 'OLUR') p[key].label = 'YES';
      else if (p[key]?.label === 'OLMAZ') p[key].label = 'NO';
      else if (p[key]?.label === 'VERİ BEKLENİYOR') p[key].label = 'WAITING FOR DATA';
    }
  } else {
    out.statusText = ({ live: 'CANLI', scheduled: 'BAŞLAMADI', finished: 'TAMAMLANDI', stopped: 'DURDURULDU' })[out.status] || 'BİLİNMİYOR';
  }
  return out;
}

function activeMatches() {
  return [...matches.values()].filter(activeFixtureWindow).sort((a, b) => {
    if (a.status === 'live' && b.status !== 'live') return -1;
    if (b.status === 'live' && a.status !== 'live') return 1;
    return (a.kickoff || 0) - (b.kickoff || 0);
  });
}

async function fetchJson(url, headers = {}, source = 'PitchAPI') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: controller.signal
    });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') || 30);
      const e = new Error(`${source} HTTP 429 rate limit; retry after ${retryAfter}s`);
      e.status = 429;
      e.retryAfter = retryAfter;
      throw e;
    }
    const body = await response.text();
    let json;
    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      throw new Error(`${source} geçersiz JSON yanıtı: ${body.slice(0, 180)}`);
    }
    if (!response.ok) {
      const detail = json?.error ? JSON.stringify(json.error) : body;
      const e = new Error(`${source} HTTP ${response.status}: ${String(detail).slice(0, 240)}`);
      e.status = response.status;
      throw e;
    }
    if (json?.error && !json?.data) throw new Error(`${source}: ${JSON.stringify(json.error).slice(0, 240)}`);
    sourceStats[source].successes++;
    sourceStats[source].active = true;
    sourceStats[source].lastSuccess = new Date().toISOString();
    sourceStats[source].lastError = null;
    return unwrap(json);
  } catch (error) {
    sourceStats[source].errors++;
    sourceStats[source].lastError = error.message;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function pitchGet(path) {
  if (!PITCH_KEY) throw new Error('PitchAPI anahtarı eksik.');
  return fetchJson(`${PITCH_BASE}/v1${path}`, { 'X-API-KEY': PITCH_KEY }, 'PitchAPI');
}

// -----------------------------------------------------------------------------
// SUPABASE: server-side only. Never expose service role key to Android.
// -----------------------------------------------------------------------------
function supabaseReady() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

async function supabaseRequest(path, options = {}) {
  if (!supabaseReady()) throw new Error('Supabase URL veya service role key eksik.');
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(options.prefer ? { Prefer: options.prefer } : {})
  };
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const text = await response.text();
  if (!response.ok) {
    sourceStats.Supabase.errors++;
    sourceStats.Supabase.lastError = `HTTP ${response.status}: ${text.slice(0, 220)}`;
    throw new Error(`Supabase HTTP ${response.status}: ${text.slice(0, 220)}`);
  }
  sourceStats.Supabase.successes++;
  sourceStats.Supabase.active = true;
  sourceStats.Supabase.lastSuccess = new Date().toISOString();
  sourceStats.Supabase.lastError = null;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
// -----------------------------------------------------------------------------
// FIXTURE REFRESH
// -----------------------------------------------------------------------------
async function refreshFixtures() {
  if (fixtureBusy || shuttingDown || !PITCH_KEY) return;
  fixtureBusy = true;
  try {
    const found = new Map();
    for (const date of [utcDate(-1), utcDate(0), utcDate(1)]) {
      try {
        const data = await pitchGet(`/date/${date}?status=all`);
        const list = asArray(data?.matches || data?.fixtures || data);
        for (const raw of list) {
          const match = normalizeFixture(raw);
          if (!match || !activeFixtureWindow(match)) continue;
          found.set(match.id, match);
        }
      } catch (error) {
        console.error(`PitchAPI fikstür ${date}: ${error.message}`);
        lastRefreshError = error.message;
      }
    }
    for (const match of found.values()) mergeFixture(match);

    // Remove completed/stopped fixtures; retain future and recently kicked-off games.
    for (const [id, match] of matches.entries()) {
      if (match.status === 'finished' || match.status === 'stopped' || !activeFixtureWindow(match)) {
        matches.delete(id);
        liveSnapshots.delete(id);
      }
    }
    lastFixtureRefresh = Date.now();
  } catch (error) {
    lastRefreshError = error.message;
    console.error('Fikstür yenileme:', error.message);
  } finally {
    fixtureBusy = false;
  }
}

// -----------------------------------------------------------------------------
// LIVE SNAPSHOT NORMALIZATION + HALF-SPECIFIC PREDICTION
// -----------------------------------------------------------------------------
function unwrapLive(raw) {
  let data = unwrap(raw);
  if (data?.match && !data?.clock) data = data.match;
  if (data?.live && typeof data.live === 'object' && !data?.clock && !data?.stats_halves) {
    data = { ...data.live, ...data };
  }
  return data || {};
}

function getClock(live, fixture) {
  const clock = first(live?.clock, live?.time, live?.match_clock, {}) || {};
  const statusRaw = extractStatus(live) || extractStatus(fixture) || live?.status;
  const status = statusCode(statusRaw);
  let minute = num(first(clock.minute, clock.elapsed, live?.minute, live?.elapsed, live?.time_elapsed));
  const period = norm(first(clock.period, clock.half, clock.phase, live?.period, live?.half, statusRaw));
  let half = null;

  if (['1h', 'firsthalf', 'first', '1sthalf'].includes(period)) half = 1;
  else if (['2h', 'secondhalf', 'second', '2ndhalf'].includes(period)) half = 2;
  else if (['ht', 'halftime', 'half time'].includes(period)) half = 1;
  else if (['et', 'extratime', 'extratime1', 'extratime2'].includes(period)) half = minute !== null && minute <= 105 ? 1 : 2;
  else if (minute !== null) half = minute <= 45 ? 1 : 2;

  const added = num(first(clock.added, clock.added_minute, clock.minute_added, live?.added_minute), 0);
  if (minute === null && half === 1 && status === 'live') minute = 1;

  return minute === null ? null : { minute, added, half, status };
}

function halfStats(live, half) {
  const candidates = [
    live?.stats_halves,
    live?.statistics_halves,
    live?.halves_stats,
    live?.statistics?.halves,
    live?.stats?.halves
  ];

  for (const root of candidates) {
    if (!root) continue;
    const direct = half === 1
      ? first(root.first, root.first_half, root.h1, root['1'])
      : first(root.second, root.second_half, root.h2, root['2']);

    if (direct && typeof direct === 'object') return direct;

    if (Array.isArray(root)) {
      const item = root.find(x => Number(first(x.half, x.period, x.number)) === half);
      if (item) return item.stats || item.statistics || item;
    }
  }
  return null;
}

function statValue(stats, names) {
  if (!stats) return null;
  for (const name of names) {
    const value = stats[name];
    if (value !== undefined && value !== null && value !== '') {
      if (typeof value === 'object') {
        return num(first(value.total, value.value, value.home, value.team1));
      }
      return num(value);
    }
  }
  return null;
}

function goalEvents(events, half) {
  if (!Array.isArray(events)) return null;
  let count = 0;

  for (const event of events) {
    const type = norm(first(event.type, event.event_type, event.detail, event.name));
    const minuteRaw = first(event.minute, event.time?.minute, event.clock?.minute, event.elapsed);
    const minute = num(minuteRaw);

    if (!['goal', 'owngoal', 'own goal', 'penaltygoal'].includes(type) || minute === null) continue;
    if (half === 1 && minute <= 45) count++;
    if (half === 2 && minute > 45 && minute <= 120) count++;
  }
  return count;
}

function makeUnavailable(reason, lang) {
  return {
    available: false,
    olur: null,
    olmaz: null,
    yesPercent: null,
    noPercent: null,
    label: lang === 'en' ? 'WAITING FOR DATA' : 'VERİ BEKLENİYOR',
    reason
  };
}

function poissonProbability(lambda) {
  return Math.max(0.01, Math.min(0.99, 1 - Math.exp(-Math.max(0, lambda))));
}

function rawProbability(stats, remainingMinutes) {
  const shots = statValue(stats, ['shots', 'total_shots', 'totalShots']);
  const onTarget = statValue(stats, ['shots_on_target', 'shotsOnTarget', 'on_target', 'shots_on_goal']);
  const corners = statValue(stats, ['corners', 'corner_kicks']);
  const dangerous = statValue(stats, ['dangerous_attacks', 'dangerousAttacks']);
  const possession = statValue(stats, ['possession', 'possession_pct']);

  const evidence = [shots, onTarget, corners, dangerous].some(v => v !== null);
  if (!evidence) return null;

  // Conservative heuristic, not a trained model. Only current-half stats are accepted.
  const rate =
    (onTarget ?? 0) * 0.115 +
    Math.max(0, (shots ?? 0) - (onTarget ?? 0)) * 0.027 +
    (corners ?? 0) * 0.018 +
    (dangerous ?? 0) * 0.0007;

  const possessionFactor = possession === null
    ? 1
    : Math.max(0.85, Math.min(1.15, 0.85 + possession / 200));

  const timeFactor = Math.max(0.12, Math.min(1.35, remainingMinutes / 45));
  return poissonProbability((0.025 + rate) * timeFactor * possessionFactor);
}

async function getCalibration(half, pRaw) {
  if (!supabaseReady()) {
    return { probability: pRaw, calibrated: false, sampleCount: 0 };
  }

  try {
    const rows = await supabaseRequest(
      `goal_radar_prediction_snapshots?select=p_raw,actual_goal_after&half=eq.${half}&resolved=eq.true&order=created_at.desc&limit=1000`
    );

    const valid = asArray(rows).filter(r =>
      Number.isFinite(Number(r.p_raw)) &&
      typeof r.actual_goal_after === 'boolean'
    );

    const bucket = valid.filter(r => Math.abs(Number(r.p_raw) - pRaw) <= 0.10);

    if (bucket.length < CALIBRATION_MIN_SAMPLES) {
      return { probability: pRaw, calibrated: false, sampleCount: bucket.length };
    }

    const observed = bucket.reduce(
      (sum, r) => sum + (r.actual_goal_after ? 1 : 0), 0
    ) / bucket.length;

    // Blend observed frequency with raw model probability to avoid overreacting to a narrow bucket.
    const weight = Math.min(0.65, bucket.length / (bucket.length + 50));

    return {
      probability: Math.max(0.01, Math.min(0.99, pRaw * (1 - weight) + observed * weight)),
      calibrated: true,
      sampleCount: bucket.length
    };
  } catch (error) {
    console.error('Kalibrasyon okuma:', error.message);
    return { probability: pRaw, calibrated: false, sampleCount: 0 };
  }
}

async function saveSnapshot(matchId, half, clock, goalsSoFar, raw, final) {
  if (!supabaseReady()) return;

  try {
    await supabaseRequest(
      'goal_radar_prediction_snapshots?on_conflict=match_id,half,minute,added_minute',
      {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
          match_id: matchId,
          half,
          minute: clock.minute,
          added_minute: clock.added || 0,
          goals_so_far: goalsSoFar,
          p_raw: Number(raw.toFixed(5)),
          p_final: Number(final.toFixed(5)),
          resolved: false,
          actual_goal_after: null
        }
      }
    );
  } catch (error) {
    console.error('Tahmin kaydı:', error.message);
  }
}

async function resolveHalf(matchId, half, finalGoals) {
  if (!supabaseReady() || finalGoals === null || finalGoals === undefined) return;

  try {
    const rows = await supabaseRequest(
      `goal_radar_prediction_snapshots?select=id,goals_so_far&match_id=eq.${encodeURIComponent(matchId)}&half=eq.${half}&resolved=eq.false&limit=1000`
    );

    for (const row of asArray(rows)) {
      const happened = finalGoals > Number(row.goals_so_far || 0);
      await supabaseRequest(
        `goal_radar_prediction_snapshots?id=eq.${row.id}`,
        {
          method: 'PATCH',
          body: { resolved: true, actual_goal_after: happened }
        }
      );
    }
  } catch (error) {
    console.error('Tahmin sonucu çözümleme:', error.message);
  }
}

function formatPrediction(p, lang, details) {
  const yes = Math.round(p * 100);
  return {
    available: true,
    olur: yes,
    olmaz: 100 - yes,
    yesPercent: yes,
    noPercent: 100 - yes,
    goalProbability: yes,
    noGoalProbability: 100 - yes,
    label: yes >= 50
      ? (lang === 'en' ? 'YES' : 'OLUR')
      : (lang === 'en' ? 'NO' : 'OLMAZ'),
    remainingMinutes: details.remainingMinutes,
    statsUsed: details.statsUsed,
    method: 'experimental-half-specific-poisson',
    calibrated: details.calibrated,
    calibrationSamples: details.calibrationSamples
  };
      }
async function buildPrediction(match, live, lang) {
  const clock = getClock(live, match);

  if (!clock) {
    return {
      currentHalf: makeUnavailable(
        lang === 'en' ? 'Live clock is not available.' : 'Canlı dakika bilgisi alınamadı.',
        lang
      ),
      firstHalf: null,
      remainingMatch: null,
      reason: 'clock_missing'
    };
  }

  const events = asArray(live.events || live.match_events);

  if (clock.status === 'finished' || statusCode(extractStatus(live)) === 'finished') {
    const g1 = goalEvents(events, 1);
    const g2 = goalEvents(events, 2);

    if (g1 !== null) await resolveHalf(match.providerId, 1, g1);
    if (g2 !== null) await resolveHalf(match.providerId, 2, g2);

    return {
      currentHalf: null,
      firstHalf: null,
      remainingMatch: null,
      reason: lang === 'en' ? 'Match finished.' : 'Maç tamamlandı.'
    };
  }

  const half = clock.half;

  if (half !== 1 && half !== 2) {
    return {
      currentHalf: makeUnavailable(
        lang === 'en' ? 'Current half is unknown.' : 'Oynanan devre belirlenemedi.',
        lang
      ),
      firstHalf: null,
      remainingMatch: null
    };
  }

  if (half === 2) {
    const firstGoals = goalEvents(events, 1);
    if (firstGoals !== null) {
      await resolveHalf(match.providerId, 1, firstGoals);
    }
  }

  const stats = halfStats(live, half);

  if (!stats) {
    return {
      currentHalf: makeUnavailable(
        lang === 'en'
          ? 'Current-half statistics are not available.'
          : 'Oynanan devreye ait istatistikler henüz gelmedi.',
        lang
      ),
      firstHalf: null,
      remainingMatch: null,
      currentHalfNumber: half
    };
  }

  const halfEnd = half === 1 ? 45 : 90;
  const remaining = Math.max(0, halfEnd - clock.minute) + Math.max(0, clock.added);

  if (remaining <= 0) {
    return {
      currentHalf: makeUnavailable(
        lang === 'en' ? 'No remaining regular time.' : 'Bu devrede kalan süre yok.',
        lang
      ),
      firstHalf: null,
      remainingMatch: null,
      currentHalfNumber: half
    };
  }

  const raw = rawProbability(stats, remaining);

  if (raw === null) {
    return {
      currentHalf: makeUnavailable(
        lang === 'en'
          ? 'Insufficient current-half statistics.'
          : 'Tahmin için yeterli devre istatistiği bulunamadı.',
        lang
      ),
      firstHalf: null,
      remainingMatch: null,
      currentHalfNumber: half
    };
  }

  const calibration = await getCalibration(half, raw);
  const goals = goalEvents(events, half);

  if (goals !== null) {
    await saveSnapshot(
      match.providerId,
      half,
      clock,
      goals,
      raw,
      calibration.probability
    );
  }

  const used = {
    shots: statValue(stats, ['shots', 'total_shots', 'totalShots']),
    shotsOnTarget: statValue(stats, ['shots_on_target', 'shotsOnTarget', 'on_target', 'shots_on_goal']),
    corners: statValue(stats, ['corners', 'corner_kicks']),
    dangerousAttacks: statValue(stats, ['dangerous_attacks', 'dangerousAttacks']),
    possession: statValue(stats, ['possession', 'possession_pct'])
  };

  const prediction = formatPrediction(
    calibration.probability,
    lang,
    {
      remainingMinutes: remaining,
      statsUsed: used,
      calibrated: calibration.calibrated,
      calibrationSamples: calibration.sampleCount
    }
  );

  return {
    currentHalf: prediction,
    firstHalf: half === 1 ? prediction : null,
    remainingMatch: half === 2 ? prediction : null,
    currentHalfNumber: half
  };
}

// -----------------------------------------------------------------------------
// LIVE MATCH REFRESH
// -----------------------------------------------------------------------------
async function refreshLiveMatches() {
  if (liveBusy || shuttingDown || !PITCH_KEY) return;
  liveBusy = true;

  try {
    const candidates = [...matches.values()]
      .filter(isLiveCandidate)
      .sort((a, b) => {
        if (a.status === 'live' && b.status !== 'live') return -1;
        if (b.status === 'live' && a.status !== 'live') return 1;
        return (a.kickoff || 0) - (b.kickoff || 0);
      })
      .slice(0, MAX_LIVE_REQUESTS_PER_SCAN);

    for (const fixture of candidates) {
      if (shuttingDown) break;

      const wait = LIVE_REQUEST_GAP_MS - (Date.now() - lastLiveRequestAt);
      if (wait > 0) await sleep(wait);

      lastLiveRequestAt = Date.now();

      try {
        const raw = await pitchGet(
          `/matches/${encodeURIComponent(fixture.providerId)}/live`
        );

        const live = unwrapLive(raw);
        const liveFlag = live.live;
        const liveStatus = statusCode(
          extractStatus(live) || fixture.providerStatus
        );
        const clock = getClock(live, fixture);

        const isActuallyLive =
          liveFlag === true ||
          (
            liveFlag !== false &&
            (
              liveStatus === 'live' ||
              (
                clock &&
                clock.minute !== null &&
                liveStatus !== 'finished'
              )
            )
          );

        if (liveFlag === false && liveStatus === 'finished') {
          matches.delete(fixture.id);
          liveSnapshots.delete(fixture.id);

          const g1 = goalEvents(asArray(live.events), 1);
          const g2 = goalEvents(asArray(live.events), 2);

          if (g1 !== null) await resolveHalf(fixture.providerId, 1, g1);
          if (g2 !== null) await resolveHalf(fixture.providerId, 2, g2);

          continue;
        }

        if (!isActuallyLive) {
          // Preserve scheduled state, but keep retrying during kickoff grace period.
          continue;
        }

        const score = first(live.score, {}) || {};
        const events = asArray(live.events || live.match_events);

        const normalized = {
          ...fixture,
          status: 'live',
          providerStatus: String(
            first(extractStatus(live), fixture.providerStatus, 'started')
          ),
          minute: num(
            first(
              live.clock?.minute,
              live.time?.minute,
              live.minute,
              live.elapsed,
              clock?.minute
            ),
            fixture.minute
          ),
          addedMinute: num(
            first(
              live.clock?.added,
              live.clock?.added_minute,
              live.added_minute
            ),
            fixture.addedMinute || 0
          ),
          homeScore: num(
            first(live.score_home, score.home, live.home_score),
            fixture.homeScore
          ),
          awayScore: num(
            first(live.score_away, score.away, live.away_score),
            fixture.awayScore
          ),
          events,
          statistics: first(live.statistics, live.stats, fixture.statistics),
          liveConfirmed: true,
          liveUpdatedAt: Date.now()
        };

        const prediction = await buildPrediction(
          normalized,
          live,
          LANG_DEFAULT
        );

        normalized.predictions = prediction;
        normalized.updatedAt = Date.now();

        matches.set(fixture.id, normalized);

        liveSnapshots.set(fixture.id, {
          fetchedAt: first(
            live.fetched_at,
            live.fetchedAt,
            new Date().toISOString()
          ),
          ageSeconds: num(live.age_seconds),
          stale: Boolean(live.stale),
          status: live.status,
          clock: live.clock || live.time || null
        });

      } catch (error) {
        console.error(
          `Canlı veri ${fixture.home} - ${fixture.away}: ${error.message}`
        );

        lastRefreshError = error.message;

        if (error.status === 429) break;
      }
    }

    lastLiveRefresh = Date.now();

  } catch (error) {
    lastRefreshError = error.message;
    console.error('Canlı maç taraması:', error.message);

  } finally {
    liveBusy = false;
  }
}

// -----------------------------------------------------------------------------
// LANGUAGE + API ROUTES
// -----------------------------------------------------------------------------
function getLang(req) {
  const raw = String(
    req.query.lang ||
    req.headers['accept-language'] ||
    LANG_DEFAULT
  ).toLowerCase();

  return raw.startsWith('en') ? 'en' : 'tr';
}

function sourceStatus() {
  return {
    PitchAPI: { ...sourceStats.PitchAPI, role: 'primary' },
    GoalAPI: { ...sourceStats.GoalAPI, role: 'disabled-invalid-key' },
    SportAPI: { ...sourceStats.SportAPI, role: 'configured-not-integrated' },
    Supabase: {
      ...sourceStats.Supabase,
      configured: supabaseReady(),
      active: sourceStats.Supabase.active && supabaseReady(),
      role: 'calibration-storage'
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
    liveCandidateCount: [...matches.values()].filter(isLiveCandidate).length,
    lastFixtureRefresh,
    lastLiveRefresh,
    lastRefreshError,
    intervals: {
      fixturesMs: FIXTURE_INTERVAL_MS,
      liveScanMs: LIVE_SCAN_INTERVAL_MS,
      liveRequestGapMs: LIVE_REQUEST_GAP_MS
    },
    sources: sourceStatus()
  };
}

app.get('/', (req, res) => {
  res.json({
    success: true,
    app: 'Goal Radar',
    status: 'running',
    endpoints: [
      '/health',
      '/api/sources',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/api/matches/:id',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  res.json(healthData());
});

app.get('/health/sportmonks', (req, res) => {
  res.json(healthData());
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,
    sources: sourceStatus()
  });
});

app.get('/api/matches', (req, res) => {
  const lang = getLang(req);
  const list = activeMatches().map(m => publicMatch(m, lang));

  res.json({
    success: true,
    total: list.length,
    matches: list,
    updatedAt: new Date().toISOString()
  });
});

app.get('/api/matches/today', (req, res) => {
  const lang = getLang(req);
  const today = utcDate(0);

  const list = activeMatches()
    .filter(m =>
      m.kickoff &&
      new Date(m.kickoff).toISOString().slice(0, 10) === today
    )
    .map(m => publicMatch(m, lang));

  res.json({
    success: true,
    total: list.length,
    matches: list,
    updatedAt: new Date().toISOString()
  });
});

app.get('/api/analysis', (req, res) => {
  const lang = getLang(req);

  const list = activeMatches()
    .filter(m => m.status === 'live' && m.predictions)
    .map(m => ({
      ...publicMatch(m, lang),
      liveData: liveSnapshots.get(m.id) || null
    }));

  res.json({
    success: true,
    total: list.length,
    matches: list,
    updatedAt: new Date().toISOString()
  });
});

app.get('/api/matches/:id', (req, res) => {
  const lang = getLang(req);
  const match = matches.get(req.params.id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: lang === 'en' ? 'Match not found.' : 'Maç bulunamadı.'
    });
  }

  return res.json({
    success: true,
    match: publicMatch(match, lang),
    live: liveSnapshots.get(match.id) || null
  });
});

app.get('/dashboard', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:Arial,sans-serif;background:#101827;color:#eef2ff;margin:0;padding:18px}
h1{margin-top:0}
.box{background:#1d293b;padding:14px;border-radius:12px;margin:10px 0}
small{color:#aab6ca}
.good{color:#61d995}
.bad{color:#ff7777}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<div class="box" id="health">Yükleniyor…</div>
<div id="matches"></div>
<script>
async function load(){
 try{
  const h=await fetch('/health').then(r=>r.json());
  document.getElementById('health').innerHTML=
   '<b>Sunucu:</b> '+h.status+
   '<br><b>Aktif maç:</b> '+h.activeMatchCount+
   '<br><b>Canlı:</b> '+h.liveMatchCount+
   '<br><b>Canlı tarama adayı:</b> '+h.liveCandidateCount+
   '<br><b>Supabase:</b> '+(h.sources.Supabase.active?'Bağlı':'Bağlı değil')+
   '<br><b>Son hata:</b> '+(h.lastRefreshError||'Yok');

  const d=await fetch('/api/matches').then(r=>r.json());

  document.getElementById('matches').innerHTML=
   d.matches.map(m=>
    '<div class="box"><b>'+m.home+' - '+m.away+'</b><br>'+
    m.league+'<br>'+
    m.statusText+' '+(m.minute??'')+'<br>'+
    (m.homeScore??'-')+' : '+(m.awayScore??'-')+
    '</div>'
   ).join('')||'<div class="box">Maç bulunamadı</div>';

 }catch(e){
  document.getElementById('health').textContent=e.message;
 }
}
load();
setInterval(load,15000);
</script>
</body>
</html>`);
});

// -----------------------------------------------------------------------------
// START / SHUTDOWN
// -----------------------------------------------------------------------------
const server = app.listen(PORT, async () => {
  console.log(`Goal Radar listening on ${PORT}`);
  console.log(`PitchAPI key: ${PITCH_KEY ? 'configured' : 'MISSING'}`);
  console.log(`Supabase: ${supabaseReady() ? 'configured' : 'MISSING (calibration disabled)'}`);
  console.log(`SportAPI key: ${SPORT_KEY ? 'present but not called (provider contract not verified)' : 'not configured'}`);

  await refreshFixtures();
  await refreshLiveMatches();

  setInterval(refreshFixtures, FIXTURE_INTERVAL_MS);
  setInterval(refreshLiveMatches, LIVE_SCAN_INTERVAL_MS);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
