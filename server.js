'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const env = process.env;
const PORT = Number(env.PORT || 10000);
const BUILD_ID = 'gp-2026-12-18-live-stats-v5';
const API_KEY = String(env.PITCHAPI_KEY || env.PITCHAPI_API_KEY || '').trim();
const API_BASE = 'https://api.pitchapi.dev/v1'; // PitchAPI'nin resmi v1 adresi; Render ortam değişkenindeki hatalı base URL 404 üretmesin.
const GOAL_API_KEY = String(env.GOAL_API_KEY || '').trim();
const SPORTAPI_KEY = String(env.SPORTAPI_KEY || '').trim();
const ADMIN_KEY = String(env.ADMIN_KEY || '').trim();
const SUPABASE_URL = String(
  env.SUPABASE_URL || 'https://tqbkdafqozioabjfdutc.supabase.co'
).replace(/\/$/, '');
const SUPABASE_SERVICE_ROLE_KEY = String(
  env.SUPABASE_SERVICE_ROLE_KEY || ''
).trim();


const FIXTURE_MS = 180000;
// Canlı skor/gol kontrolü: her turdan sonra en fazla 15 sn bekle.
// Çok sayıda canlı maçta PitchAPI istek limiti nedeniyle tur daha uzun sürebilir.
const LIVE_MS = 15000;
const PREMATCH_MS = 900000;
const REQUEST_GAP_MS = 1100;
const HISTORY_LIMIT = 5000;

const FINISHED = [
  'finished', 'ft', 'full_time', 'fulltime',
  'after_extra_time', 'after_penalties'
];

const DEAD = ['cancelled', 'canceled', 'abandoned', 'postponed'];

const LIVE = [
  'live', 'started', 'in_play', 'inplay', 'in_progress', 'inprogress',
  '1h', '2h', 'first_half', 'second_half',
  'firsthalf', 'secondhalf', 'first_half_in_progress',
  'second_half_in_progress', 'halftime', 'half_time',
  'ht', 'break', 'extra_time', 'extra_time_first_half',
  'extra_time_second_half', 'et', 'penalties', 'penalty',
  'penalty_shootout'
];

const matches = new Map();
// PitchAPI Free live snapshots are capped at 60 requests/minute.
// Keep a rolling safety budget below the provider limit.
const liveRequestTimestamps = [];
const analyses = new Map();
const completed = new Map();
const preMatchAnalyses = new Map();
const predictionHistory = [];
const resultHistory = [];
const notificationEvents = [];
const notificationTokens = new Map();
const lastScore = new Map();
const lastSnapshot = new Map();
const halfTimeGoals = new Map();
const halfTimeScores = new Map();
const halfTimeStats = new Map();
const lastPeriod = new Map();
const sportApiStatsCache = new Map();
const pitchApiStatsCache = new Map();
const goalApiStatsCache = new Map();
const matchDetailsCache = new Map();
const goalLeagueLookupCache = new Map();
const goalLeagueDetailsCache = new Map();
const pitchLeagueSeasonCache = new Map();
const pitchLeagueTableCache = new Map();
let goalLeaguesCache = { at: 0, rows: [] };
let goalApiStatsDay = new Date().toISOString().slice(0, 10);
let goalApiStatsCalls = 0;
let sportApiStatsDay = new Date().toISOString().slice(0, 10);
let sportApiStatsCalls = 0;

const providerPollAt = { goal: 0, sport: 0 };
const providerStatus = { goal: 'not_checked', sportapi: 'not_checked', pitchStats: 'not_checked', pitchStatsOk: 0, pitchStatsErrors: 0, pitchStatsEmpty: 0, pitchFixtures: { status: 'not_checked', lastAttemptAt: null, successfulDates: 0, emptyDates: 0, matchCount: 0, error: null }, snapshotWrites: 0, snapshotWriteErrors: 0 };

const state = {
  fixtureAt: null,
  liveAt: null,
  apiError: null,
  pausedUntil: 0,
  lastFixtureError: null,
  lastLiveError: null,
  lastRefreshStarted: null
};

let requestChain = Promise.resolve();
let lastRequestAt = 0;
let refreshBusy = false;
let firebaseAccessToken = null;
let firebaseAccessTokenExpiresAt = 0;
let supabaseReady = false;

function supabaseConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}

function persistenceMode() {
  if (supabaseReady) return 'supabase';
  return supabaseConfigured() ? 'supabase_setup_required' : 'memory_only';
}

async function supabaseRequest(path, options = {}) {
  if (!supabaseConfigured()) return null;

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY,
    accept: 'application/json'
  };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (options.prefer) headers.prefer = options.prefer;

  const response = await fetch(SUPABASE_URL + '/rest/v1/' + path, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const message = await response.text().catch(() => '');
    throw new Error('Supabase HTTP ' + response.status + ': ' + message.slice(0, 300));
  }

  if (response.status === 204) return null;
  return response.json().catch(() => null);
}

function snapshotToDatabase(row) {
  return {
    id: row.id,
    match_id: row.matchId,
    home: row.home,
    away: row.away,
    league: row.league,
    half: row.half,
    prediction_type: row.predictionType,
    minute: row.minute,
    added_minute: row.addedMinute,
    score: row.score,
    goals_so_far: row.goalsSoFar,
    probability: row.probability,
    outcome: row.outcome,
    created_at: row.createdAt,
    resolved_at: row.resolvedAt || null
  };
}

function snapshotFromDatabase(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    home: row.home,
    away: row.away,
    league: row.league,
    half: row.half,
    predictionType: row.prediction_type,
    minute: row.minute,
    addedMinute: row.added_minute,
    score: row.score,
    goalsSoFar: row.goals_so_far,
    probability: Number(row.probability),
    outcome: row.outcome,
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {})
  };
}

const snapshotWriteChains = new Map();

function persistSnapshot(row) {
  if (!supabaseConfigured()) return Promise.resolve();

  // Aynı tahmin satırının ilk kaydı ve sonuç güncellemesi,
  // ağ gecikmesi nedeniyle ters sırada veritabanına yazılmamalı.
  const previous = snapshotWriteChains.get(row.id) || Promise.resolve();
  const write = previous
    .catch(() => {})
    .then(() => supabaseRequest(
      'goal_radar_prediction_snapshots?on_conflict=id',
      {
        method: 'POST',
        body: [snapshotToDatabase(row)],
        prefer: 'resolution=merge-duplicates,return=minimal'
      }
    ))
    .then(() => {
      providerStatus.snapshotWrites += 1;
    })
    .catch(error => {
      providerStatus.snapshotWriteErrors += 1;
      console.warn('Tahmin Supabase kaydı başarısız:', error.message);
    });

  snapshotWriteChains.set(row.id, write);
  return write.finally(() => {
    if (snapshotWriteChains.get(row.id) === write) {
      snapshotWriteChains.delete(row.id);
    }
  });
}

async function restorePersistentState() {
  if (!supabaseConfigured()) return false;

  try {
    const [predictions, results, devices] = await Promise.all([
      supabaseRequest('goal_radar_prediction_snapshots?select=*&order=created_at.desc&limit=5000'),
      supabaseRequest('goal_radar_results?select=*&order=finished_at.desc&limit=1000'),
      supabaseRequest('goal_radar_notification_devices?select=token,enabled&limit=1000')
    ]);

    predictionHistory.splice(
      0,
      predictionHistory.length,
      ...(Array.isArray(predictions) ? predictions.map(snapshotFromDatabase).reverse() : [])
    );

    for (const row of predictionHistory) {
      const minute = Math.max(0, Number(row.minute || 0));
      const added = Math.max(0, Number(row.addedMinute || 0));
      const minuteBucket = Math.floor((minute + added / 10) / 5);
      const key = `${row.matchId}:${row.predictionType}:${minuteBucket}:${row.score}`;
      const timestamp = Date.parse(row.createdAt || '');
      if (Number.isFinite(timestamp)) {
        lastSnapshot.set(key, Math.max(lastSnapshot.get(key) || 0, timestamp));
      }
    }

    if (Array.isArray(results)) {
      for (const row of [...results].reverse()) {
        const result = {
          matchId: row.match_id,
          home: row.home,
          away: row.away,
          homeScore: row.home_score,
          awayScore: row.away_score,
          status: row.status,
          statistics: row.statistics || null,
          finishedAt: row.finished_at
        };
        resultHistory.push(result);
        completed.set(result.matchId, result);
      }
    }

    if (Array.isArray(devices)) {
      for (const row of devices) {
        if (row.token) notificationTokens.set(row.token, row.enabled !== false);
      }
    }

    supabaseReady = true;
    console.log(
      'Supabase geri yüklendi:',
      predictionHistory.length,
      'tahmin,',
      resultHistory.length,
      'sonuç,',
      notificationTokens.size,
      'cihaz'
    );
    return true;
  } catch (error) {
    supabaseReady = false;
    console.error('Supabase geri yükleme başarısız:', error.message);
    return false;
  }
}

async function persistResult(result) {
  if (!supabaseConfigured()) return;
  try {
    await supabaseRequest('goal_radar_results?on_conflict=match_id', {
      method: 'POST',
      body: [{
        match_id: result.matchId,
        home: result.home,
        away: result.away,
        home_score: result.homeScore,
        away_score: result.awayScore,
        status: result.status,
        statistics: result.statistics || null,
        finished_at: result.finishedAt
      }],
      prefer: 'resolution=merge-duplicates,return=minimal'
    });
  } catch (error) {
    console.warn('Maç sonucu Supabase kaydı başarısız:', error.message);
  }
}


const now = () => new Date().toISOString();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pick = (...values) =>
  values.find(v => v !== undefined && v !== null) ?? null;
const norm = value =>
  String(value ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
const squash = value =>
  String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const enc = encodeURIComponent;

function unwrap(data) {
  if (data && data.data !== undefined) return data.data;
  return data;
}

function unwrapList(data) {
  // PitchAPI list responses are normally { data: { matches: [] } }.
  // Accept the documented envelope plus harmless wrapper variations.
  const queue = [data];
  const seen = new Set();

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      if (current.length === 0) continue;
      if (current.some(item => item && typeof item === 'object' &&
          (item.id != null || item.match_id != null || item.fixture_id != null))) {
        return current;
      }
      for (const item of current) {
        if (item && typeof item === 'object') queue.push(item);
      }
      continue;
    }

    for (const key of ['matches', 'items', 'fixtures', 'results', 'leagues', 'standings', 'teams', 'players']) {
      if (Array.isArray(current[key])) return current[key];
    }

    for (const key of ['data', 'result', 'response', 'payload']) {
      if (current[key] && typeof current[key] === 'object') {
        queue.push(current[key]);
      }
    }
  }

  return [];
}

function unwrapEvents(data) {
  const queue = [data];
  const seen = new Set();

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      return current.filter(item => item && typeof item === 'object');
    }

    for (const key of ['events', 'incidents', 'timeline', 'match_events']) {
      if (Array.isArray(current[key])) return current[key];
    }

    for (const key of ['data', 'result', 'response', 'payload', 'match']) {
      if (current[key] && typeof current[key] === 'object') {
        queue.push(current[key]);
      }
    }
  }

  return [];
}

function retrySeconds(header) {
  if (!header) return 60;

  const n = Number(header);
  if (Number.isFinite(n) && n > 0) {
    return Math.min(900, Math.max(10, n));
  }

  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.min(
      900,
      Math.max(10, Math.ceil((date - Date.now()) / 1000))
    );
  }

  return 60;
}

async function pitchRequest(path) {
  if (!API_KEY) {
    throw new Error('PITCHAPI_KEY ortam değişkeni eksik.');
  }

  if (Date.now() < state.pausedUntil) {
    const error = new Error(
      `PitchAPI kota beklemesinde (${Math.ceil(
        (state.pausedUntil - Date.now()) / 1000
      )} sn)`
    );
    error.status = 429;
    throw error;
  }

  await sleep(
    Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestAt))
  );

  lastRequestAt = Date.now();

  const response = await fetch(API_BASE + path, {
    headers: {
      'X-API-KEY': API_KEY,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(15000)
  });

  const body = await response.json().catch(() => null);

  if (response.status === 429) {
    state.pausedUntil =
      Date.now() + retrySeconds(response.headers.get('retry-after')) * 1000;
  }

  if (!response.ok || !body || body.error) {
    const error = new Error(
      body?.error?.message ||
      body?.message ||
      `PitchAPI HTTP ${response.status}`
    );

    error.status = response.status;
    throw error;
  }

  return unwrap(body);
}

function pitchGet(path) {
  const run = requestChain.then(() => pitchRequest(path));
  requestChain = run.catch(() => {});
  return run;
}

function teamName(value) {
  if (typeof value === 'string') return value;
  return value?.name || value?.title || '';
}

function parseClock(value) {
  if (value == null) return { minute: 0, added: 0 };

  const text = String(value).trim();
  const match = text.match(/^(\d+)(?:\s*\+\s*(\d+))?$/);

  if (match) {
    return {
      minute: Number(match[1]),
      added: Number(match[2] || 0)
    };
  }

  const number = Number(text);

  return {
    minute: Number.isFinite(number) ? number : 0,
    added: 0
  };
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = pick(raw.id, raw.match_id, raw.fixture_id);
  if (id == null) return null;

  const home = pick(raw.home_team, raw.home, raw.homeTeam, raw.homeTeamName, {});
  const away = pick(raw.away_team, raw.away, raw.awayTeam, raw.awayTeamName, {});
  const league = pick(raw.league, raw.competition, raw.leagueName, raw.competition_name, {});
  const competition = pick(raw.competition, raw.tournament, {});
  const country = pick(
    raw.country,
    league?.country,
    competition?.country,
    {}
  );
  const countryName = teamName(country) ||
    pick(
      raw.country_name,
      raw.countryName,
      raw.country_label,
      league?.country_name,
      league?.countryName,
      competition?.country_name,
      competition?.countryName,
      ''
    );
  const countryCode = pick(
    country?.code,
    country?.iso2,
    country?.iso,
    country?.alpha2,
    country?.countryCode,
    country?.country_code,
    raw.country_code,
    raw.countryCode,
    raw.country_iso2,
    raw.country_iso,
    raw.country_code_iso2,
    league?.country_code,
    league?.countryCode,
    league?.country_iso2,
    competition?.country_code,
    competition?.countryCode,
    competition?.country_iso2,
    ''
  );
  const clock = raw.clock || {};

  const providerName = raw.__provider || 'pitchapi';
  const leagueId = pick(league?.id, competition?.id, raw.league_id, raw.competition_id, null);
  const homeId = pick(home?.id, raw.home_team_id, raw.homeTeamId, null);
  const awayId = pick(away?.id, raw.away_team_id, raw.awayTeamId, null);

  const homeScore = pick(
    raw.score_home,
    raw.home_score,
    raw.homeScore,
    raw.homeTeamScore,
    raw.scores?.home
  );

  const awayScore = pick(
    raw.score_away,
    raw.away_score,
    raw.awayScore,
    raw.awayTeamScore,
    raw.scores?.away
  );

  const parsed = parseClock(
    pick(clock.minute, raw.minute, raw.elapsed, raw.matchElapsed, raw.elapsedTime, 0)
  );

  return {
    id: String(id),
    league: teamName(league) ||
      raw.league_name ||
      raw.leagueName ||
      raw.competition_name ||
      '',
    country: countryName,
    countryCode: typeof countryCode === 'string'
      ? countryCode
      : String(countryCode || ''),
    home: teamName(home),
    away: teamName(away),
    homeImage: home?.image_url || home?.image || raw.home_image || null,
    awayImage: away?.image_url || away?.image || raw.away_image || null,
    homeScore: homeScore == null ? null : Number(homeScore),
    awayScore: awayScore == null ? null : Number(awayScore),
    status: norm(pick(raw.status, raw.matchStatus, clock.period, raw.period, raw.matchPeriod, 'scheduled')),
    live: raw.live === true || LIVE.includes(norm(pick(raw.status, raw.matchStatus, clock.period, raw.period, raw.matchPeriod, 'scheduled'))),
    minute: Math.max(0, parsed.minute),
    addedMinute: Math.max(
      0,
      Number(pick(
        clock.added,
        clock.added_minute,
        raw.added,
        raw.added_minute,
        raw.matchExtra,
        parsed.added,
        0
      )) || 0
    ),
    kickoff: pick(raw.time_utc, raw.kickoff_utc, raw.kickoffUtc, raw.kickoff, raw.start_time, raw.datetime, raw.date, raw.matchDate, null),
    season: pick(raw.season, league?.season, competition?.season, raw.season_name, raw.seasonName, null),
    provider: providerName,
    providerMatchId: String(id),
    providerMatchIds: { [providerName]: String(id) },
    providerLeagueIds: leagueId == null ? {} : { [providerName]: String(leagueId) },
    providerTeamIds: {
      [providerName]: {
        ...(homeId == null ? {} : { home: String(homeId) }),
        ...(awayId == null ? {} : { away: String(awayId) })
      }
    },
    // Preserve provider-supplied match incidents when present; never synthesize events.
    events: pick(raw.events, raw.incidents, raw.timeline, raw.match_events, null),
    sources: [providerName],
    updatedAt: now()
  };
}

const isOver = m =>
  FINISHED.includes(norm(m.status)) || DEAD.includes(norm(m.status));

const isLive = m =>
  !isOver(m) && (m.live === true || LIVE.includes(norm(m.status)));

function startOf(m) {
  const t = Date.parse(m.kickoff || '');
  return Number.isFinite(t) ? t : null;
}

function isCandidate(m) {
  if (isOver(m)) return false;
  if (isLive(m)) return true;

  // A fixture feed may still label a match as scheduled after kickoff.
  // Keep recently started fixtures eligible so refreshLive can discover
  // the provider's actual live status instead of missing the match.
  const start = startOf(m);
  // Fikstür saatleri gecikebilir; bazı maçlar veri sağlayıcıya geç yansır.
  // Son 24 saatte başlaması planlanan ve önümüzdeki 2 saatte başlayacak
  // maçları da tarayarak canlı keşfinin dar bir zaman penceresine takılmasını önle.
  // Canlı snapshot çağrıları ayrıca dakika başına güvenli istek bütçesiyle sınırlıdır.
  return start !== null &&
    start >= Date.now() - 24 * 60 * 60 * 1000 &&
    start <= Date.now() + 2 * 60 * 60 * 1000;
}

function hasReliableHalfTimeBoundary(half, previousHalf) {
  // İlk yarı skoru yalnızca devre arası gerçekten gözlemlendiyse
  // güvenilir kabul edilir. 1H -> 2H atlamasında 2H skoru,
  // yanlışlıkla ilk yarı sonucu olarak kullanılmamalıdır.
  return half === 0 || (half === 2 && previousHalf === 0);
}

function currentHalf(m, live) {
  const clock = live?.clock || {};
  const rawPeriod = pick(
    clock.period,
    live?.period,
    live?.matchPeriod,
    live?.status,
    live?.matchStatus,
    m.status
  );

  const p = squash(rawPeriod);

  if (
    p.includes('penalt') ||
    p.includes('extra') ||
    p === 'et'
  ) return -1;

  if (
    p === 'ht' ||
    p.includes('halftime') ||
    p === 'halftimebreak' ||
    p === 'break'
  ) return 0;

  if (
    p.includes('second') ||
    p === '2h' ||
    p === '2ndhalf' ||
    p === 'period2'
  ) return 2;

  if (
    p.includes('first') ||
    p === '1h' ||
    p === '1sthalf' ||
    p === 'period1'
  ) return 1;

  if (m.minute >= 46) return 2;

  return 1;
}

const STAT_NAMES = {
  shots: ['totalshots', 'shotstotal', 'shots', 'totalshot'],
  shotsOnTarget: ['shotsontarget', 'shotsongoal', 'ontarget'],
  possession: ['possession', 'ballpossession', 'possessionpercentage'],
  corners: ['corners', 'cornerkicks', 'totalcorners'],
  attacks: ['attacks', 'totalattacks'],
  dangerousAttacks: ['dangerousattacks', 'dangerousattack'],
  yellowCards: ['yellowcards', 'yellowcard'],
  redCards: ['redcards', 'redcard'],
  fouls: ['fouls', 'totalfouls'],
  saves: ['saves', 'goalkeepersaves', 'keepersaves'],
  xg: ['expectedgoals', 'expectedgoalsxg', 'xg']
};

const HALF_KEYS = {
  1: [
    'first',
    'first_half',
    'firstHalf',
    '1h',
    'period1',
    'first_period'
  ],
  2: [
    'second',
    'second_half',
    'secondHalf',
    '2h',
    'period2',
    'second_period'
  ]
};

function toNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value !== 'string') return null;

  const match = value.match(/-?\d+(?:[.,]\d+)?/);

  return match
    ? Number(match[0].replace(',', '.'))
    : null;
}

function findHalfNode(node, half, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;

  // PitchAPI live snapshot: stats_halves.first / stats_halves.second.
  const liveHalves = node.stats_halves;
  if (liveHalves && typeof liveHalves === 'object') {
    const livePeriod = half === 1 ? liveHalves.first : liveHalves.second;
    if (Array.isArray(livePeriod)) return livePeriod;
  }

  // PitchAPI match stats: periods[] entries use FirstHalf / SecondHalf.
  if (typeof node.period === 'string') {
    const period = squash(node.period);
    if (
      (half === 1 && ['firsthalf', '1h', 'firstperiod'].includes(period)) ||
      (half === 2 && ['secondhalf', '2h', 'secondperiod'].includes(period))
    ) return node;
  }

  for (const key of HALF_KEYS[half]) {
    if (node[key] && typeof node[key] === 'object') {
      return node[key];
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (
      squash(key) ===
      (half === 1 ? 'firsthalf' : 'secondhalf')
    ) {
      return value;
    }

    if (value && typeof value === 'object') {
      const found = findHalfNode(value, half, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

function extractStats(node, out, side = '', depth = 0, match = null) {
  if (!node || typeof node !== 'object' || depth > 14) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      extractStats(item, out, side, depth + 1, match);
    }
    return;
  }

  let currentSide = norm(pick(node.side, node.team_side, side));
  const team = node.team || node.participant || node.club || null;
  const teamLabel = typeof team === 'string'
    ? team
    : team?.name || team?.title || node.teamName || node.team_name || '';
  if (match && teamLabel) {
    const key = teamMatchKey(teamLabel);
    if (key && key === teamMatchKey(match.home)) currentSide = 'home';
    else if (key && key === teamMatchKey(match.away)) currentSide = 'away';
  }

  const label = squash(pick(
    node.key,
    node.stat_name,
    node.type,
    node.name,
    node.label,
    ''
  ));

  for (const stat of Object.keys(STAT_NAMES)) {
    if (!STAT_NAMES[stat].includes(label)) continue;

    if (node.home != null || node.away != null) {
      const home = toNumber(node.home);
      const away = toNumber(node.away);

      if (home != null) out[stat + 'Home'] = home;
      if (away != null) out[stat + 'Away'] = away;
    } else {
      const value = toNumber(pick(node.value, node.total, node.amount));

      if (value != null) {
        if (currentSide.includes('home')) {
          out[stat + 'Home'] = value;
        } else if (currentSide.includes('away')) {
          out[stat + 'Away'] = value;
        } else if (out[stat] == null) {
          out[stat] = value;
        }
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (
      ['home', 'away'].includes(norm(key)) &&
      value &&
      typeof value === 'object'
    ) {
      extractStats(value, out, norm(key), depth + 1, match);
    } else if (typeof value === 'object' && value !== null) {
      extractStats(value, out, currentSide, depth + 1, match);
    } else {
      const stat = Object.keys(STAT_NAMES).find(
        s => STAT_NAMES[s].includes(squash(key))
      );

      const number = toNumber(value);

      if (stat && number != null) {
        if (currentSide.includes('home')) {
          out[stat + 'Home'] = number;
        } else if (currentSide.includes('away')) {
          out[stat + 'Away'] = number;
        } else if (out[stat] == null) {
          out[stat] = number;
        }
      }
    }
  }
}


function summarizeMatchStats(sources, match = null) {
  const result = {};

  for (const source of sources) {
    if (!source) continue;

    const found = {};

    // PitchAPI live snapshots expose match totals in stats[] and
    // separate period values in stats_halves. Do not mix the two.
    if (Array.isArray(source.stats)) {
      extractStats(source.stats, found, '', 0, match);
    } else if (Array.isArray(source.periods)) {
      const overall = source.periods.find(period => {
        const name = squash(period?.period);
        return !['firsthalf', 'secondhalf', '1h', '2h', 'firstperiod', 'secondperiod'].includes(name);
      });

      if (overall) {
        extractStats(overall, found, '', 0, match);
      } else {
        const first = halfStats([source], 1);
        const second = halfStats([source], 2);

        for (const stat of Object.keys(STAT_NAMES)) {
          if (result[stat] != null) continue;
          const a = first[stat];
          const b = second[stat];
          if (a != null || b != null) {
            result[stat] = a != null && b != null ? a + b : (a ?? b);
          }
        }
        continue;
      }
    } else {
      extractStats(source, found, '', 0, match);
    }

    for (const stat of Object.keys(STAT_NAMES)) {
      const home = found[stat + 'Home'];
      const away = found[stat + 'Away'];
      const total = home != null || away != null
        ? (home || 0) + (away || 0)
        : found[stat];

      // Merge missing team splits from later providers even when an earlier
      // source already supplied a match total (e.g. PitchAPI + SportAPI).
      if (result[stat] == null && total != null) result[stat] = total;
      if (result[stat + 'Home'] == null && home != null) result[stat + 'Home'] = home;
      if (result[stat + 'Away'] == null && away != null) result[stat + 'Away'] = away;
      if (result[stat] == null &&
          (result[stat + 'Home'] != null || result[stat + 'Away'] != null)) {
        result[stat] = (result[stat + 'Home'] || 0) + (result[stat + 'Away'] || 0);
      }
    }
  }

  return result;
}

function halfStats(sources, half, match = null) {
  const out = {
    shots: null, shotsHome: null, shotsAway: null,
    shotsOnTarget: null, shotsOnTargetHome: null, shotsOnTargetAway: null,
    xg: null, xgHome: null, xgAway: null,
    dangerousAttacks: null, dangerousAttacksHome: null, dangerousAttacksAway: null,
    attacks: null, attacksHome: null, attacksAway: null,
    possession: null, possessionHome: null, possessionAway: null,
    corners: null, cornersHome: null, cornersAway: null,
    yellowCards: null, yellowCardsHome: null, yellowCardsAway: null,
    redCards: null, redCardsHome: null, redCardsAway: null
  };

  for (const source of sources) {
    if (!source) continue;

    const node = findHalfNode(source, half);

    // Yalnızca ilgili devreye ait açık veri varsa kullan.
    // Toplam maç istatistiğini ikinci yarı verisi gibi göstermiyoruz.
    if (!node) continue;

    const found = {};
    extractStats(node, found, '', 0, match);

    for (const stat of [
      'shots', 'shotsOnTarget', 'xg', 'dangerousAttacks', 'attacks',
      'possession', 'corners', 'yellowCards', 'redCards'
    ]) {
      const home = found[stat + 'Home'];
      const away = found[stat + 'Away'];
      if (home != null) out[stat + 'Home'] = home;
      if (away != null) out[stat + 'Away'] = away;
      const value = home != null || away != null
        ? (home || 0) + (away || 0)
        : found[stat];
      if (value != null) out[stat] = value;
    }
  }

  return out;
}


function marketStatsForHalf(sources, match, half) {
  const result = halfStats(sources, half, match);
  const overall = summarizeMatchStats(sources, match);

  // İlk yarıda maç geneli istatistik aynı zamanda ilk yarı istatistiğidir.
  // Böylece sağlayıcı devre kırılımı göndermese de gerçek canlı veriden
  // toplam gol olasılığı hesaplanabilir.
  if (half === 1) {
    for (const key of ['shots', 'shotsHome', 'shotsAway',
      'shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway',
      'xg', 'xgHome', 'xgAway',
      'dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway',
      'attacks', 'attacksHome', 'attacksAway',
      'possession', 'possessionHome', 'possessionAway',
      'corners', 'cornersHome', 'cornersAway',
      'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
      'redCards', 'redCardsHome', 'redCardsAway']) {
      if (result[key] == null && overall[key] != null) {
        result[key] = overall[key];
      }
    }
  }

  // İkinci yarıda maç geneli toplamını doğrudan kullanmak hatalı olur.
  // Devre arasında kaydedilen kümülatif değer çıkarılarak yalnızca
  // ikinci yarıda üretilen istatistik elde edilir.
  if (half === 2) {
    const atHalfTime = halfTimeStats.get(match.id);
    if (atHalfTime) {
      for (const key of ['shots', 'shotsHome', 'shotsAway',
        'shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway',
        'xg', 'xgHome', 'xgAway',
        'dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway',
        'attacks', 'attacksHome', 'attacksAway',
        'possession', 'possessionHome', 'possessionAway',
      'corners', 'cornersHome', 'cornersAway',
      'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
      'redCards', 'redCardsHome', 'redCardsAway']) {
        if (result[key] == null &&
            overall[key] != null &&
            atHalfTime[key] != null) {
          result[key] = Math.max(0, overall[key] - atHalfTime[key]);
        }
      }
    }
  }

  return result;
}

function combineMatchStats(sources) {
  const first = halfStats(sources, 1);
  const second = halfStats(sources, 2);
  const overall = summarizeMatchStats(sources);
  const combined = {};

  for (const key of ['shots', 'shotsOnTarget', 'xg']) {
    const a = first[key];
    const b = second[key];

    // Prefer explicit first/second-half totals. If the provider only
    // supplies match-level statistics, use those rather than hiding
    // a usable remaining-match estimate.
    combined[key] = a != null && b != null
      ? a + b
      : (overall[key] ?? (a ?? b ?? null));
  }

  return combined;
}

function predictRemainingMatch(stats, m) {
  const hasXg = stats.xg != null;
  const hasShotsOnTarget = stats.shotsOnTarget != null;
  const hasShots = stats.shots != null;

  if (!hasXg && !hasShotsOnTarget && !hasShots) {
    return {
      available: false,
      reason: 'Maçın kalan süresi için yeterli maç istatistiği henüz gelmedi.'
    };
  }

  const xg = hasXg
    ? Math.max(0, stats.xg)
    : hasShotsOnTarget
      ? Math.max(0, stats.shotsOnTarget) * 0.30
      : Math.max(0, stats.shots) * 0.10;

  const minute = Math.max(0, Number(m.minute || 0));
  const added = Math.max(0, Number(m.addedMinute || 0));
  const elapsed = minute + added;
  // Maç 90+ uzatmadayken canlı statüsü sürdüğü müddetçe
  // tahmini kısa bir ek pencere açık tut; FT statüsü geldiğinde
  // finishMatch tahmini kapatır.
  const expectedEnd = minute >= 90 ? 90 + added + 2 : 95;
  const remaining = Math.max(0, expectedEnd - elapsed);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Normal maç süresi tamamlandı.'
    };
  }

  // Geçici Poisson modeli; geçmiş maçlarla kalibre edilmemiştir.
  const prior = 1.3;
  const rate = (xg + prior * 15 / 45) / (elapsed + 15);
  const probability = Math.max(
    0.01,
    Math.min(0.99, 1 - Math.exp(-rate * remaining))
  );
  const olur = Math.round(probability * 1000) / 10;

  return {
    available: true,
    period: 'REMAINING_MATCH',
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    raw: probability,
    remainingMinutes: remaining,
    method: hasXg ? 'maç geneli xG' : 'maç geneli şut temelli geçici model',
    provisional: true,
    calibrated: false
  };
}

function predict(stats, m, half) {
  const hasXg = stats.xg != null;
  const hasShotsOnTarget = stats.shotsOnTarget != null;
  const hasShots = stats.shots != null;

  if (!hasXg && !hasShotsOnTarget && !hasShots) {
    return {
      available: false,
      reason: 'Bu devreye ait gerçek istatistik henüz gelmedi.'
    };
  }

  const xg = hasXg
    ? Math.max(0, stats.xg)
    : hasShotsOnTarget
      ? Math.max(0, stats.shotsOnTarget) * 0.30
      : Math.max(0, stats.shots) * 0.10;

  const elapsed = half === 1
    ? Math.max(1, m.minute + m.addedMinute)
    : Math.max(1, m.minute - 45 + m.addedMinute);

  const halfLength = half === 1
    ? (m.minute >= 45 ? 45 + m.addedMinute + 2 : 47)
    : (m.minute >= 90 ? 45 + m.addedMinute + 2 : 50);
  const remaining = Math.max(0, halfLength - elapsed);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu devrenin süresi tamamlandı.'
    };
  }

  // Geçici Poisson modeli; geçmiş maçlarla kalibre edilmemiştir.
  const prior = 1.3;
  const rate = (xg + prior * 15 / 45) / (elapsed + 15);
  const probability = Math.max(
    0.01,
    Math.min(0.99, 1 - Math.exp(-rate * remaining))
  );

  const olur = Math.round(probability * 1000) / 10;

  return {
    available: true,
    half,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    raw: probability,
    remainingMinutes: remaining,
    method: hasXg
      ? 'xG'
      : 'şut temelli geçici model',
    provisional: true,
    calibrated: false
  };
}

function poissonGoalProbability(xg, elapsed, remaining) {
  if (remaining <= 0) return 0;
  const rate = (Math.max(0, xg) + 0.18) / (Math.max(1, elapsed) + 12);
  return Math.max(0.01, Math.min(0.99, 1 - Math.exp(-rate * remaining)));
}

function predictHalfMarkets(stats, m, half) {
  const minute = Number(m.minute || 0);
  const added = Number(m.addedMinute || 0);
  const elapsed = half === 1
    ? Math.max(1, minute + added)
    : Math.max(1, minute - 45 + added);
  const expectedEnd = minute >= (half === 1 ? 45 : 90)
    ? 45 + added + 2
    : 47;
  const remaining = Math.max(0, expectedEnd - elapsed);
  const unavailable = reason => ({ available: false, reason });

  if (remaining <= 0) {
    const closed = unavailable('Bu yarının süresi tamamlandı.');
    return { total: closed, home: closed, away: closed };
  }

  const finiteNonNegative = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : null;
  };
  const homeXg = finiteNonNegative(stats.xgHome);
  const awayXg = finiteNonNegative(stats.xgAway);
  const splitShotsOnTargetHome = finiteNonNegative(stats.shotsOnTargetHome);
  const splitShotsOnTargetAway = finiteNonNegative(stats.shotsOnTargetAway);
  const splitShotsHome = finiteNonNegative(stats.shotsHome);
  const splitShotsAway = finiteNonNegative(stats.shotsAway);
  const splitShotsOnTarget =
    splitShotsOnTargetHome != null && splitShotsOnTargetAway != null
      ? splitShotsOnTargetHome + splitShotsOnTargetAway
      : null;
  const splitShots =
    splitShotsHome != null && splitShotsAway != null
      ? splitShotsHome + splitShotsAway
      : null;
  const shotsOnTarget = finiteNonNegative(stats.shotsOnTarget) ?? splitShotsOnTarget;
  const shots = finiteNonNegative(stats.shots) ?? splitShots;

  const totalXg = finiteNonNegative(stats.xg) ??
    (homeXg != null && awayXg != null
      ? homeXg + awayXg
      : shotsOnTarget != null
        ? shotsOnTarget * 0.30
        : shots != null
          ? shots * 0.10
          : null);

  const totalProbability = totalXg == null
    ? null
    : poissonGoalProbability(totalXg, elapsed, remaining);
  const total = totalProbability == null
    ? unavailable('Bu devre için gerçek şut/xG verisi yok.')
    : (() => {
        const olur = Math.round(totalProbability * 1000) / 10;
        return {
          available: true,
          half,
          olur,
          olmaz: Math.round((100 - olur) * 10) / 10,
          raw: totalProbability,
          remainingMinutes: remaining,
          method: 'Devre toplam xG/şut',
          provisional: true,
          calibrated: false
        };
      })();

  // Aynı maç için iki bağımsız takım gol pazarı üret. Eski modeldeki
  // ağırlıklar aynen korunur; baskı/atak verileri takımın toplam gol
  // yoğunluğundaki payını belirler. Toplam gol yoğunluğu bu paya bölünür.
  const metrics = [
    ['xg', 0.50],
    ['shotsOnTarget', 0.25],
    ['shots', 0.15],
    ['dangerousAttacks', 0.07],
    ['attacks', 0.02],
    ['possession', 0.01]
  ];
  let weightedHome = 0;
  let weightTotal = 0;
  const usedMetrics = [];

  for (const [metric, weight] of metrics) {
    const rawHome = stats[metric + 'Home'];
    const rawAway = stats[metric + 'Away'];
    // Eksik takım verisini Number(null) ile sıfıra çevirmeyin.
    if (rawHome == null || rawHome === '' || rawAway == null || rawAway === '') continue;
    const homeValue = Number(rawHome);
    const awayValue = Number(rawAway);
    if (!Number.isFinite(homeValue) || !Number.isFinite(awayValue) ||
        homeValue < 0 || awayValue < 0 || homeValue + awayValue <= 0) continue;
    weightedHome += (homeValue / (homeValue + awayValue)) * weight;
    weightTotal += weight;
    usedMetrics.push(metric);
  }

  let home = unavailable('Ev sahibi için eşleşen xG, şut veya baskı verisi bekleniyor.');
  let away = unavailable('Deplasman için eşleşen xG, şut veya baskı verisi bekleniyor.');

  if (totalProbability != null && weightTotal > 0) {
    const baseHomeShare = Math.max(0, Math.min(1, weightedHome / weightTotal));
    // Existing six weights remain the base. Live event context is a separate,
    // tightly bounded adjustment and never invents missing event values.
    const eventAdjustment = liveEventShareAdjustment(stats);
    const homeShare = Math.max(0, Math.min(1, baseHomeShare + eventAdjustment));
    const totalHazard = -Math.log(Math.max(1e-9, 1 - totalProbability));
    const homeProbability = 1 - Math.exp(-totalHazard * homeShare);
    const awayProbability = 1 - Math.exp(-totalHazard * (1 - homeShare));
    const method = usedMetrics.map(key => ({
      xg: 'xG',
      shotsOnTarget: 'isabetli şut',
      shots: 'şut',
      dangerousAttacks: 'tehlikeli atak',
      attacks: 'atak',
      possession: 'topa sahip olma'
    })[key]).join(' + ');

    const makeMarket = (probability, sideLabel) => {
      const olur = Math.round(probability * 1000) / 10;
      return {
        available: true,
        half,
        olur,
        olmaz: Math.round((100 - olur) * 10) / 10,
        remainingMinutes: remaining,
        method: sideLabel + ' • ' + method +
          (eventAdjustment !== 0 ? ' + canlı olay düzeltmesi' : ''),
        eventAdjustment: Math.round(eventAdjustment * 1000) / 1000,
        independentMarket: true,
        provisional: true,
        calibrated: false
      };
    };

    home = makeMarket(homeProbability, 'Ev sahibi');
    away = makeMarket(awayProbability, 'Deplasman');
  }

  return { total, home, away };
}

function leagueStrengthShareAdjustment(standings, homeName, awayName) {
  if (!Array.isArray(standings) || standings.length < 2) return 0;
  const homeKey = teamMatchKey(homeName);
  const awayKey = teamMatchKey(awayName);
  const find = key => standings.find(row =>
    teamMatchKey(row?.team?.name || row?.team_name || row?.name) === key
  );
  const home = find(homeKey);
  const away = find(awayKey);
  if (!home || !away) return 0;

  const homePosition = Number(home.position ?? home.overallLeaguePosition);
  const awayPosition = Number(away.position ?? away.overallLeaguePosition);
  const positionValid = Number.isFinite(homePosition) &&
    Number.isFinite(awayPosition) && homePosition > 0 && awayPosition > 0;
  const tableSize = standings.length;
  let adjustment = positionValid && tableSize > 1
    ? ((awayPosition - homePosition) / (tableSize - 1)) * 0.025
    : 0;

  const formScore = value => {
    const form = String(value || '').toUpperCase().replace(/[^WDL]/g, '').slice(-5);
    if (!form) return null;
    return [...form].reduce((sum, result) =>
      sum + (result === 'W' ? 1 : result === 'D' ? 0.5 : 0), 0) / form.length;
  };
  const homeForm = formScore(home.formGuide || home.form || home.recent_form);
  const awayForm = formScore(away.formGuide || away.form || away.recent_form);
  if (homeForm != null && awayForm != null) {
    adjustment += (homeForm - awayForm) * 0.02;
  }
  return Math.max(-0.04, Math.min(0.04, adjustment));
}

function liveEventShareAdjustment(stats) {
  const finite = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  let adjustment = 0;
  const leagueAdjustment = finite(stats.leagueStrengthShareAdjustment);
  if (leagueAdjustment != null) {
    adjustment += Math.max(-0.04, Math.min(0.04, leagueAdjustment));
  }
  const homeCorners = finite(stats.cornersHome);
  const awayCorners = finite(stats.cornersAway);
  if (homeCorners != null && awayCorners != null) {
    adjustment += Math.max(-5, Math.min(5, homeCorners - awayCorners)) * 0.008;
  }
  const homeYellow = finite(stats.yellowCardsHome);
  const awayYellow = finite(stats.yellowCardsAway);
  if (homeYellow != null && awayYellow != null) {
    adjustment -= Math.max(-3, Math.min(3, homeYellow - awayYellow)) * 0.004;
  }
  const homeRed = finite(stats.redCardsHome);
  const awayRed = finite(stats.redCardsAway);
  if (homeRed != null && awayRed != null) {
    adjustment -= Math.max(-1, Math.min(1, homeRed - awayRed)) * 0.12;
  }
  return Math.max(-0.15, Math.min(0.15, adjustment));
}

function calibratePrediction(pred, predictionType, league = null) {
  if (!pred?.available) return pred;

  const resolved = predictionHistory.filter(row =>
    row.predictionType === predictionType &&
    row.outcome !== null &&
    Number.isFinite(Number(row.probability))
  );
  const nearby = resolved.filter(row =>
    Math.abs(Number(row.probability) - Number(pred.olur)) <= 10
  );
  const leagueKey = norm(league || '');
  const leagueNearby = leagueKey
    ? nearby.filter(row => norm(row.league || '') === leagueKey)
    : [];

  // Lig özelinde yeterli örnek yoksa global havuza dön; küçük lig
  // örneklemi olasılığı tek başına sürüklemesin.
  const useLeague = leagueNearby.length >= 20;
  const calibrationRows = useLeague ? leagueNearby : nearby;

  if (calibrationRows.length < 20) {
    return {
      ...pred,
      calibrated: false,
      calibrationSamples: calibrationRows.length,
      calibrationScope: useLeague ? 'league' : 'global',
      calibrationNotice: 'Kalibrasyon için en az 20 benzer sonuç bekleniyor.'
    };
  }

  const observed = calibrationRows.filter(row => row.outcome).length /
    calibrationRows.length * 100;
  const weight = calibrationRows.length / (calibrationRows.length + 30);
  const calibrated = Math.max(1, Math.min(99,
    Number(pred.olur) * (1 - weight) + observed * weight
  ));
  const olur = Math.round(calibrated * 10) / 10;

  return {
    ...pred,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    calibrated: true,
    calibrationSamples: calibrationRows.length,
    calibrationScope: useLeague ? 'league' : 'global',
    observedRate: Math.round(observed * 10) / 10
  };
}

function calibrationSummary() {
  const marketTypes = [
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'
  ];
  const rows = predictionHistory.filter(row =>
    row.outcome !== null &&
    marketTypes.includes(row.predictionType) &&
    Number.isFinite(Number(row.probability))
  );
  const byMatch = new Map();
  const byMarket = {};
  for (const type of marketTypes) {
    const marketRows = rows.filter(row => row.predictionType === type);
    const correct = marketRows.filter(row =>
      (Number(row.probability) >= 50) === Boolean(row.outcome)
    ).length;
    const brier = marketRows.length
      ? marketRows.reduce((sum, row) =>
          sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
        ) / marketRows.length
      : null;
    byMarket[type] = {
      resolved: marketRows.length,
      correct,
      accuracy: marketRows.length
        ? Math.round(correct / marketRows.length * 1000) / 10
        : null,
      brier
    };
  }
  for (const row of rows) {
    if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
    byMatch.get(row.matchId).push(row);
  }
  const evaluated = [...byMatch.values()].filter(group => group.length > 0);
  const correctMatches = evaluated.filter(group =>
    group.every(row => (Number(row.probability) >= 50) === Boolean(row.outcome))
  ).length;
  const brier = rows.length
    ? rows.reduce((sum, row) =>
        sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
      ) / rows.length
    : null;

  return {
    enabled: true,
    targetAccuracy: 90,
    targetAccuracyIsGuarantee: false,
    evaluatedMatches: evaluated.length,
    correctMatches,
    measuredAccuracy: evaluated.length
      ? Math.round(correctMatches / evaluated.length * 1000) / 10
      : null,
    resolvedMarkets: rows.length,
    byMarket,
    brier,
    minimumSamplesPerBand: 20,
    note: '90% hedef değerdir, garanti değildir. Her pazar ayrı kalibre edilir; yeterli örnek oluşmadan model olasılıkları zorla değiştirilmez.'
  };
}

function pushBounded(list, item, limit = HISTORY_LIMIT) {
  list.push(item);

  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function saveSnapshot(m, predictionType, pred, baseline = null) {
  if (!pred?.available) return;
  const half = predictionType.startsWith('first_half') ? 1
    : predictionType.startsWith('second_half') ? 2 : 3;
  const goals = baseline == null ? totalGoals(m) : baseline;
  if (goals == null || !Number.isFinite(Number(goals))) return;

  // Record a fresh forecast every five match-minutes and immediately after
  // any score change. This gives calibration a sequence of real forecasts,
  // rather than permanently retaining only the first forecast per half.
  const minute = Math.max(0, Number(m.minute || 0));
  const added = Math.max(0, Number(m.addedMinute || 0));
  const minuteBucket = Math.floor((minute + added / 10) / 5);
  const score = `${m.homeScore}-${m.awayScore}`;
  const key = `${m.id}:${predictionType}:${minuteBucket}:${score}`;
  if (lastSnapshot.has(key)) return;

  const row = {
    id: `${m.id}:${predictionType}:${crypto.randomUUID()}`,
    matchId: m.id,
    home: m.home,
    away: m.away,
    league: m.league,
    half,
    predictionType,
    minute,
    addedMinute: added,
    score,
    goalsSoFar: goals,
    probability: pred.olur,
    outcome: null,
    createdAt: now()
  };

  pushBounded(predictionHistory, row);
  lastSnapshot.set(key, Date.now());
  persistSnapshot(row);
}

function resolvePredictions(matchId, predictionType, finalTotalGoals) {
  for (const row of predictionHistory) {
    if (
      row.matchId !== matchId ||
      row.predictionType !== predictionType ||
      row.outcome !== null
    ) continue;

    // Her tahmin, tahmin anındaki toplam skor ile ilgili dönemin
    // sonundaki toplam skoru karşılaştırır.
    row.outcome = finalTotalGoals > row.goalsSoFar;
    row.resolvedAt = now();
    persistSnapshot(row);
  }
}

function totalGoals(m) {
  if (m.homeScore == null || m.awayScore == null) return null;

  const parseScore = value => {
    if (typeof value === 'string' && value.trim() === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };

  const home = parseScore(m.homeScore);
  const away = parseScore(m.awayScore);

  if (home == null || away == null) return null;
  return home + away;
}

function finishMatch(m) {
  // Aynı maç sağlayıcıdan birden fazla kez FT gelirse sonuç ve maç sonu
  // istatistikleri ikinci kez kalibrasyon geçmişine yazılmaz.
  if (completed.has(m.id)) return;

  const goals = totalGoals(m);
  const finalAnalysis = analyses.get(m.id) || null;
  const finalStatistics = finalAnalysis?.statistics
    ? { ...finalAnalysis.statistics }
    : null;

  completed.set(m.id, {
    ...m,
    finalStatistics,
    finishedAt: now()
  });

  if (goals != null) {
    const ht = halfTimeScores.get(m.id);
    if (ht) {
      resolvePredictions(m.id, 'first_half_total', ht.total);
      resolvePredictions(m.id, 'first_half_home', ht.home);
      resolvePredictions(m.id, 'first_half_away', ht.away);
      resolvePredictions(m.id, 'second_half_total', goals - ht.total);
      resolvePredictions(m.id, 'second_half_home', Number(m.homeScore) - ht.home);
      resolvePredictions(m.id, 'second_half_away', Number(m.awayScore) - ht.away);
    }
  }

  const result = {
    matchId: m.id,
    home: m.home,
    away: m.away,
    homeScore: m.homeScore,
    awayScore: m.awayScore,
    status: m.status,
    // Maçın genel istatistikleri maç sonunda tek bir final kaydıdır.
    statistics: finalStatistics,
    finishedAt: now()
  };

  if (!resultHistory.some(r => r.matchId === m.id)) {
    pushBounded(resultHistory, result, 1000);
  }
  persistResult(result);

  matches.delete(m.id);
  analyses.delete(m.id);
  lastScore.delete(m.id);
  lastPeriod.delete(m.id);
  halfTimeGoals.delete(m.id);
  halfTimeScores.delete(m.id);
  halfTimeStats.delete(m.id);
  for (const key of lastSnapshot.keys()) {
    if (key.startsWith(m.id + ':')) lastSnapshot.delete(key);
  }
}

async function getFirebaseAccessToken() {
  const raw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;

  const serviceAccount = JSON.parse(raw);
  if (!serviceAccount.client_email || !serviceAccount.private_key || !serviceAccount.project_id) {
    throw new Error('Firebase service account JSON eksik alan içeriyor.');
  }

  if (firebaseAccessToken && Date.now() < firebaseAccessTokenExpiresAt - 60000) {
    return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
  }

  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: issuedAt,
    exp: issuedAt + 3600
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const assertion = unsigned + '.' + signer.sign(serviceAccount.private_key, 'base64url');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error('Firebase OAuth token alınamadı: ' + (payload.error_description || response.status));
  }

  firebaseAccessToken = payload.access_token;
  firebaseAccessTokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
}

async function sendPushNotification(title, body, data = {}) {
  if (notificationTokens.size === 0) return { sent: 0, skipped: true };

  const auth = await getFirebaseAccessToken();
  if (!auth) return { sent: 0, skipped: true, reason: 'Firebase service account yapılandırılmadı.' };

  let sent = 0;
  for (const [token, enabled] of [...notificationTokens.entries()]) {
    if (!enabled) continue;
    const response = await fetch(
      'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(auth.projectId) + '/messages:send',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + auth.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
            android: { priority: 'HIGH' }
          }
        })
      }
    );

    const result = await response.json().catch(() => ({}));
    if (response.ok) {
      sent += 1;
    } else {
      const errorText = JSON.stringify(result);
      if (response.status === 404 || errorText.includes('UNREGISTERED')) {
        notificationTokens.delete(token);
      }
      console.warn('FCM gönderimi başarısız:', response.status, result.error?.status || 'UNKNOWN');
    }
  }

  return { sent, registered: notificationTokens.size };
}

async function analyze(m, live) {
  let stats = null;
  let sportStats = null;
  let goalStats = null;
  const provider = m.provider || 'pitchapi';
  // A fixture can be displayed through a backup provider while still carrying
  // its verified PitchAPI fixture ID. Query PitchAPI by that ID as well;
  // never fall back to a GOAL/SportAPI ID for a PitchAPI request.
  const pitchApiProviderId = m.providerMatchIds?.pitchapi ||
    (provider === 'pitchapi' ? (m.providerMatchId || m.id) : null);
  if (!m.backupOnly && pitchApiProviderId) {
    stats = await fetchPitchApiStats({
      ...m,
      providerMatchIds: {
        ...(m.providerMatchIds || {}),
        pitchapi: String(pitchApiProviderId)
      }
    });
  }

  // Multi-provider merge: PitchAPI remains first priority. SportAPI and
  // GOAL API are also queried when this same fixture has matching provider IDs,
  // even if PitchAPI already supplied xG/shots. This lets later sources fill
  // individual missing fields such as possession, corners, attacks or cards.
  // Per-provider caches and daily request caps prevent excessive API usage.
  let sources = [live, stats];

  if (SPORTAPI_KEY &&
      (provider === 'sportapi' || m.providerMatchIds?.sportapi)) {
    sportStats = await fetchSportApiStats(m);
    if (sportStats) sources = [...sources, sportStats];
  }

  if (GOAL_API_KEY &&
      (provider === 'goal' || m.providerMatchIds?.goal)) {
    goalStats = await fetchGoalApiStats(m);
    if (goalStats) sources = [...sources, goalStats];
  }

  const half = currentHalf(m, live);
  // Use only already-fetched, cached details. Never fan out extra provider
  // requests from the live analysis loop.
  const cachedDetails = matchDetailsCache.get(m.id)?.data;
  const leagueAdjustment = leagueStrengthShareAdjustment(
    cachedDetails?.standings, m.home, m.away
  );

  const unavailable = reason => ({
    available: false,
    reason
  });

  const closedMarket = reason => ({
    total: unavailable(reason), home: unavailable(reason), away: unavailable(reason)
  });
  const firstHalfStats = marketStatsForHalf(sources, m, 1);
  const secondHalfStats = marketStatsForHalf(sources, m, 2);
  firstHalfStats.leagueStrengthShareAdjustment = leagueAdjustment;
  secondHalfStats.leagueStrengthShareAdjustment = leagueAdjustment;
  const firstMarkets = half === 1
    ? predictHalfMarkets(firstHalfStats, m, 1)
    : closedMarket('İlk yarı tahmin dönemi kapandı.');
  const secondMarkets = half === 2
    ? predictHalfMarkets(secondHalfStats, m, 2)
    : closedMarket(half === 0 ? 'İkinci yarı başlamadı.' : 'İkinci yarı verisi bekleniyor.');

  const calibratedFirstHalf = {
    total: calibratePrediction(firstMarkets.total, 'first_half_total', m.league),
    home: calibratePrediction(firstMarkets.home, 'first_half_home', m.league),
    away: calibratePrediction(firstMarkets.away, 'first_half_away', m.league)
  };
  const calibratedSecondHalf = {
    total: calibratePrediction(secondMarkets.total, 'second_half_total', m.league),
    home: calibratePrediction(secondMarkets.home, 'second_half_home', m.league),
    away: calibratePrediction(secondMarkets.away, 'second_half_away', m.league)
  };

  const goals = totalGoals(m);
  const previousGoals = lastScore.get(m.id);
  const previousHalf = lastPeriod.get(m.id);

  const scoreChanged =
    goals != null &&
    previousGoals != null &&
    goals !== previousGoals;

  const periodChanged =
    previousHalf != null &&
    previousHalf !== half;

  if (goals != null && scoreChanged) {
    pushBounded(notificationEvents, {
      type: 'goal',
      matchId: m.id,
      score: `${m.homeScore}-${m.awayScore}`,
      minute: m.minute,
      createdAt: now()
    }, 1000);
  }

  const halftimeBoundaryObserved =
    hasReliableHalfTimeBoundary(half, previousHalf);

  if (halftimeBoundaryObserved && !halfTimeStats.has(m.id)) {
    halfTimeStats.set(m.id, summarizeMatchStats(sources, m));
  }

  if (goals != null && halftimeBoundaryObserved) {
    if (!halfTimeGoals.has(m.id)) {
      halfTimeGoals.set(m.id, goals);
      halfTimeScores.set(m.id, {
        total: goals,
        home: Number(m.homeScore || 0),
        away: Number(m.awayScore || 0)
      });
    }
    const ht = halfTimeScores.get(m.id);
    resolvePredictions(m.id, 'first_half_total', ht.total);
    resolvePredictions(m.id, 'first_half_home', ht.home);
    resolvePredictions(m.id, 'first_half_away', ht.away);
  }

  const analysis = {
    matchId: m.id,
    currentHalf: half,
    firstHalf: calibratedFirstHalf,
    secondHalf: calibratedSecondHalf,
    remainingMatch: unavailable('Tahminler ilk ve ikinci yarı olarak ayrı hesaplanır.'),
    statistics: summarizeMatchStats(sources, m),
    updatedAt: now(),
    dataFreshness: live?.stale === true
      ? 'provider_stale'
      : 'current',
    scoreChanged,
    periodChanged,
    modelNotice:
      'İlk ve ikinci yarı toplam gol olasılığı ayrı hesaplanır. Ev sahibi gol atar/atamaz ve deplasman gol atar/atamaz pazarları birbirinden bağımsız hesaplanır; takımın gol atma payı değildir.'
  };

  analyses.set(m.id, analysis);

  if (goals != null) {
    lastScore.set(m.id, goals);
  }

  lastPeriod.set(m.id, half);

  const ht = halfTimeScores.get(m.id);
  if (half === 1) {
    saveSnapshot(m, 'first_half_total', calibratedFirstHalf.total, totalGoals(m));
    saveSnapshot(m, 'first_half_home', calibratedFirstHalf.home, m.homeScore);
    saveSnapshot(m, 'first_half_away', calibratedFirstHalf.away, m.awayScore);
  }
  if (half === 2 && ht) {
    saveSnapshot(m, 'second_half_total', calibratedSecondHalf.total, totalGoals(m) - ht.total);
    saveSnapshot(m, 'second_half_home', calibratedSecondHalf.home, Number(m.homeScore) - ht.home);
    saveSnapshot(m, 'second_half_away', calibratedSecondHalf.away, Number(m.awayScore) - ht.away);
  }
  const activePrediction = half === 1 ? calibratedFirstHalf.total
    : half === 2 ? calibratedSecondHalf.total : null;
  const notificationPrediction = activePrediction?.available ? activePrediction : null;

  if (
    notificationPrediction &&
    (scoreChanged || periodChanged || previousHalf == null)
  ) {
    pushBounded(notificationEvents, {
      type: 'prediction_update',
      matchId: m.id,
      half,
      probability: notificationPrediction.olur,
      minute: m.minute,
      createdAt: now()
    }, 1000);

    const title = scoreChanged
      ? 'Gol oldu — tahmin yenilendi'
      : previousHalf == null
        ? 'Yeni canlı maç tahmini'
        : 'Yeni dönem tahmini';
    const periodLabel = half === 1
      ? 'İlk yarı'
      : half === 2
        ? 'İkinci yarı'
        : 'Maçın kalanı';
    const remainingText = '';

    const body = m.home + ' ' + m.homeScore + '-' + m.awayScore + ' ' +
      m.away + ' • ' + m.minute + '’ • ' + periodLabel + ': %' +
      notificationPrediction.olur + remainingText;

    sendPushNotification(title, body, {
      type: scoreChanged ? 'goal_prediction_update' : 'prediction_update',
      matchId: m.id,
      probability: notificationPrediction.olur,
      minute: m.minute
    }).catch(error => {
      console.warn('FCM bildirim gönderilemedi:', error.message);
    });
  }
}


async function backupRequest(url, headers, label) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.success === false || body.error) {
    const error = new Error(body?.message || body?.error?.message ||
      body?.error || `${label} HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function fetchPitchApiStats(match) {
  const providerId = String(match.providerMatchIds?.pitchapi || match.providerMatchId || match.id);
  if (!providerId) return null;
  const cached = pitchApiStatsCache.get(providerId);
  if (cached && Date.now() - cached.at < 30 * 1000) return cached.data;
  try {
    const data = await pitchGet('/matches/' + enc(providerId) + '/stats');
    pitchApiStatsCache.set(providerId, { at: Date.now(), data });
    const hasRows = Array.isArray(data?.stats) && data.stats.length > 0;
    const hasPeriods = Array.isArray(data?.periods) && data.periods.length > 0;
    const halfStats = data?.stats_halves;
    const hasHalfStats = Boolean(halfStats && typeof halfStats === 'object' &&
      Object.values(halfStats).some(value =>
        Array.isArray(value) ? value.length > 0 :
          Boolean(value && typeof value === 'object' && Object.keys(value).length > 0)
      ));
    if (hasRows || hasPeriods || hasHalfStats) {
      providerStatus.pitchStats = 'ok';
      providerStatus.pitchStatsOk += 1;
    } else {
      providerStatus.pitchStats = 'empty_response';
      providerStatus.pitchStatsEmpty += 1;
    }
    return data;
  } catch (error) {
    state.apiError = error.message;
    providerStatus.pitchStats = error.status
      ? 'http_' + error.status
      : 'error';
    providerStatus.pitchStatsErrors += 1;
    console.warn('PitchAPI maç istatistiği alınamadı:', providerId,
      error.status || 'network_error', error.message);
    return cached?.data || null;
  }
}

function normalizeGoalApiStats(payload, match, requestedHalf = 0) {
  const rows = [];
  const homeKey = teamMatchKey(match.home);
  const awayKey = teamMatchKey(match.away);
  const homeId = String(match.providerTeamIds?.goal?.home || '');
  const awayId = String(match.providerTeamIds?.goal?.away || '');

  const matchData = payload?.match || payload || {};
  const fullTime = matchData.fullTime || matchData.full_time ||
    payload?.fullTime || payload?.full_time;
  const firstHalf = matchData.firstHalf || matchData.first_half ||
    payload?.firstHalf || payload?.first_half;
  const secondHalf = matchData.secondHalf || matchData.second_half ||
    payload?.secondHalf || payload?.second_half;

  function pairRows(list) {
    const output = [];
    if (!Array.isArray(list)) return output;
    for (const stat of list) {
      const type = typeof stat.type === 'object' && stat.type
        ? pick(stat.type.name, stat.type.label, stat.type.type, stat.type.key)
        : stat.type;
      const label = pick(stat.key, stat.stat_name, type, stat.name, stat.label);
      const homeValue = pick(
        stat.home?.value, stat.home?.total, stat.home,
        stat.homeValue, stat.home_value
      );
      const awayValue = pick(
        stat.away?.value, stat.away?.total, stat.away,
        stat.awayValue, stat.away_value
      );
      if (label == null) continue;
      if (homeValue != null) output.push({ key: String(label), value: homeValue, side: 'home' });
      if (awayValue != null) output.push({ key: String(label), value: awayValue, side: 'away' });
    }
    return output;
  }

  const selectedHalfRows = requestedHalf === 1
    ? pairRows(firstHalf).length ? pairRows(firstHalf) : pairRows(fullTime)
    : requestedHalf === 2
      ? pairRows(secondHalf).length ? pairRows(secondHalf) : pairRows(fullTime)
      : [];
  if (requestedHalf === 1 || requestedHalf === 2) {
    const period = requestedHalf === 1 ? 'FirstHalf' : 'SecondHalf';
    return {
      stats: selectedHalfRows,
      periods: [{ period, stats: selectedHalfRows }]
    };
  }

  const overallRows = pairRows(fullTime);
  const periods = [];
  const firstRows = pairRows(firstHalf);
  const secondRows = pairRows(secondHalf);
  if (firstRows.length) periods.push({ period: 'FirstHalf', stats: firstRows });
  if (secondRows.length) periods.push({ period: 'SecondHalf', stats: secondRows });
  if (overallRows.length) {
    return { stats: overallRows, periods };
  }

  function walk(node, inheritedSide = '', depth = 0) {
    if (!node || typeof node !== 'object' || depth > 14) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inheritedSide, depth + 1);
      return;
    }

    let side = inheritedSide;
    const team = node.team || node.participant || node.club || null;
    const teamId = String(
      (typeof team === 'object' && team ? team.id : '') ||
      node.team_id || node.teamId || node.participant_id || ''
    );
    const teamNameValue = typeof team === 'string'
      ? team
      : team?.name || team?.title || node.teamName || node.team_name || '';
    if (teamId && homeId && teamId === homeId) side = 'home';
    else if (teamId && awayId && teamId === awayId) side = 'away';
    else if (teamNameValue) {
      const key = teamMatchKey(teamNameValue);
      if (key && key === homeKey) side = 'home';
      else if (key && key === awayKey) side = 'away';
    }
    if (node.side || node.team_side) {
      const explicit = norm(node.side || node.team_side);
      if (explicit.includes('home')) side = 'home';
      else if (explicit.includes('away')) side = 'away';
    }

    const rawType = typeof node.type === 'object' && node.type
      ? pick(node.type.name, node.type.label, node.type.type, node.type.key)
      : node.type;
    const label = pick(node.key, rawType, node.stat_name, node.name, node.label);
    const homeValue = pick(node.home?.value, node.home?.total, node.home, node.home_value);
    const awayValue = pick(node.away?.value, node.away?.total, node.away, node.away_value);
    if (label != null && homeValue != null && awayValue != null) {
      rows.push({ key: String(label), value: homeValue, side: 'home' });
      rows.push({ key: String(label), value: awayValue, side: 'away' });
    } else {
      const value = pick(node.value, node.total, node.amount);
      if (side && label != null && value != null) {
        rows.push({ key: String(label), value, side });
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'team' || key === 'participant' || key === 'club') continue;
      if (child && typeof child === 'object') {
        const normalizedKey = norm(key);
        const childSide = normalizedKey === 'home' ? 'home'
          : normalizedKey === 'away' ? 'away' : side;
        walk(child, childSide, depth + 1);
      }
    }
  }

  walk(payload);
  return { stats: rows };
}

async function fetchGoalApiStats(match) {
  const providerId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');
  if (!providerId || !GOAL_API_KEY) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (goalApiStatsDay !== today) { goalApiStatsDay = today; goalApiStatsCalls = 0; }
  const half = currentHalf(match, match);
  const halfParam = half === 1 ? '1half' : half === 2 ? '2half' : '';
  const cacheKey = providerId + ':' + (halfParam || 'full');
  const cached = goalApiStatsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.data;
  // GOAL API free allowance is reserved primarily for live fixtures and
  // team detail requests. Stats are supplemental and capped per day.
  if (goalApiStatsCalls >= 150) {
    providerStatus.goalStats = 'daily_cap';
    return cached?.data || null;
  }
  goalApiStatsCalls++;
  try {
    const query = halfParam ? '?half=' + halfParam : '';
    const body = await backupRequest(
      'https://api.goal-api.com/v1/fixtures/' + enc(providerId) + '/statistics' + query,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API statistics'
    );
    const data = normalizeGoalApiStats(unwrap(body), match, half);
    goalApiStatsCache.set(cacheKey, { at: Date.now(), data });
    providerStatus.goalStats = data?.stats?.length ? 'ok' : 'not_available_for_fixture';
    return data;
  } catch (error) {
    providerStatus.goalStats = 'error';
    providerStatus.goalStatsError = error.message;
    console.warn('GOAL API maç istatistiği alınamadı:', providerId, error.message);
    return cached?.data || null;
  }
}

async function fetchSportApiStats(match) {
  const providerId = String(match.providerMatchIds?.sportapi || match.providerMatchId ||
    String(match.id).replace(/^sportapi:/, ''));
  if (!providerId || !SPORTAPI_KEY) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (sportApiStatsDay !== today) { sportApiStatsDay = today; sportApiStatsCalls = 0; }
  const cached = sportApiStatsCache.get(providerId);
  if (cached && Date.now() - cached.at < 15 * 60 * 1000) return cached.data;
  // SportAPI free allowance: 1,000/day and 7,000/month. Reserve requests
  // for fixture refresh and avoid rapid polling of the stats endpoint.
  if (sportApiStatsCalls >= 500) return cached?.data || null;
  sportApiStatsCalls++;
  try {
    const body = await backupRequest(
      'https://sportapi.ai/api/fixtures/' + encodeURIComponent(providerId) + '/stats',
      { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI stats'
    );
    const data = body?.available === false ? null : body;
    sportApiStatsCache.set(providerId, { at: Date.now(), data });
    providerStatus.sportapiStats = data ? 'ok' : 'not_available_for_fixture';
    return data;
  } catch (error) {
    providerStatus.sportapiStats = error.status === 429 ? 'rate_limited' : 'error:' + error.message;
    sportApiStatsCache.set(providerId, { at: Date.now() - 10 * 60 * 1000, data: null });
    return null;
  }
}

function teamMatchKey(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\\b(football club|fc|cf|sc|afc|club|calcio|fk|sk)\\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function sameFixtureTeams(a, b) {
  const ah = teamMatchKey(a.home), aa = teamMatchKey(a.away);
  const bh = teamMatchKey(b.home), ba = teamMatchKey(b.away);
  if (!ah || !aa || !bh || !ba) return false;
  return ah === bh && aa === ba;
}

function mergeBackupMatch(raw, provider) {
  const normalized = normalizeMatch({ ...raw, __provider: provider });
  if (!normalized || !normalized.home || !normalized.away) return null;
  const providerId = String(pick(raw.id, raw.match_id, raw.fixture_id));
  normalized.provider = provider;
  normalized.providerMatchId = providerId;
  normalized.providerMatchIds = { ...(normalized.providerMatchIds || {}), [provider]: providerId };
  normalized.providerLeagueIds = { ...(normalized.providerLeagueIds || {}) };
  normalized.providerTeamIds = { ...(normalized.providerTeamIds || {}) };
  normalized.sources = [provider];
  const start = startOf(normalized);
  let old = null;
  for (const candidate of matches.values()) {
    if (!sameFixtureTeams(candidate, normalized)) continue;
    const oldStart = startOf(candidate);
    if (start != null && oldStart != null && Math.abs(start - oldStart) > 6 * 60 * 60 * 1000) continue;
    if (start == null && oldStart != null && Math.abs(Date.now() - oldStart) > 24 * 60 * 60 * 1000) continue;
    old = candidate;
    break;
  }
  if (old) {
    const sources = [...new Set([...(old.sources || [old.provider || 'pitchapi']), provider])];
    const providerMatchIds = { ...(old.providerMatchIds || {}), [provider]: providerId };
    const hasPitchPrimary = (old.sources || []).includes('pitchapi') || old.provider === 'pitchapi';
    const oldProvider = old.provider || 'pitchapi';
    const takeBackupLiveState = isLive(normalized) &&
      (!isLive(old) || (provider === 'goal' && !old.lastBackupLiveAt));
    // PitchAPI kimliği ana fikstür kimliği olarak korunur; GOAL ve
    // SportAPI kimlikleri aynı maçın eksik istatistiklerini tamamlamak içindir.
    const merged = takeBackupLiveState ? { ...old, ...normalized } : { ...old };
    matches.set(old.id, {
      ...merged,
      id: old.id,
      home: old.home,
      away: old.away,
      sources,
      providerMatchIds,
      providerLeagueIds: { ...(old.providerLeagueIds || {}), ...(normalized.providerLeagueIds || {}) },
      providerTeamIds: { ...(old.providerTeamIds || {}), ...(normalized.providerTeamIds || {}) },
      provider: hasPitchPrimary ? 'pitchapi' : (oldProvider === 'goal' && provider === 'sportapi' ? 'sportapi' : oldProvider),
      providerMatchId: hasPitchPrimary ? old.providerMatchId : (takeBackupLiveState ? providerId : old.providerMatchId),
      backupOnly: hasPitchPrimary ? false : old.backupOnly === true,
      lastBackupLiveAt: takeBackupLiveState ? now() : old.lastBackupLiveAt,
      lastProviderCheckAt: now()
    });
    return old.id;
  }
  normalized.id = provider + ':' + normalized.id;
  normalized.backupOnly = true;
  normalized.lastProviderCheckAt = now();
  matches.set(normalized.id, normalized);
  return normalized.id;
}

async function refreshBackupProviders() {
  const time = Date.now();
  const date = new Date().toISOString().slice(0, 10);
  const errors = [];

  if (GOAL_API_KEY && time-providerPollAt.goal >= 300000) {
    providerPollAt.goal = time;
    try {
      const body = await backupRequest('https://api.goal-api.com/v1/fixtures/live',
        { Authorization: 'Bearer ' + GOAL_API_KEY }, 'GOAL API');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'goal');
        const match = internalId ? matches.get(internalId) : null;
        // GOAL-only live fixtures must also be analyzed; PitchAPI-primary
        // fixtures receive GOAL stats through the merged provider ID.
        if (match && isLive(match)) {
          await analyze(match, item).catch(error =>
            console.warn('GOAL API canlı analiz hatası:', error.message)
          );
        }
      }
      providerStatus.goal = 'ok:' + list.length;
    } catch (error) {
      providerStatus.goal = 'error:' + error.message;
      errors.push('GOAL API: ' + error.message);
    }
  } else if (!GOAL_API_KEY) providerStatus.goal = 'missing_key';

  // Fifteen-minute fixture polling uses about 96 requests/day; detailed stats
  // use a separate cached per-fixture endpoint.
  if (SPORTAPI_KEY && time-providerPollAt.sport >= 900000) {
    providerPollAt.sport = time;
    try {
      const body = await backupRequest('https://sportapi.ai/api/fixtures/date/' + date,
        { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'sportapi');
        const match = internalId ? matches.get(internalId) : null;
        if (match && isLive(match) && match.provider === 'sportapi') await analyze(match, item).catch(error => console.warn('SportAPI analiz hatası:', error.message));
      }
      providerStatus.sportapi = 'ok:' + list.length;
    } catch (error) {
      providerStatus.sportapi = 'error:' + error.message;
      errors.push('SportAPI: ' + error.message);
    }
  } else if (!SPORTAPI_KEY) providerStatus.sportapi = 'missing_key';

  return errors;
}

async function refreshFixtures() {
  const found = new Map();
  const dates = [-1, 0, 1].map(offset =>
    new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  );
  const failures = [];
  let successfulDates = 0;
  let emptyDates = 0;
  let primaryMatchCount = 0;
  providerStatus.pitchFixtures = {
    status: 'checking',
    lastAttemptAt: now(),
    successfulDates: 0,
    emptyDates: 0,
    matchCount: 0,
    error: null
  };

  for (const date of dates) {
    try {
      const data = await pitchGet(`/date/${date}?status=all`);
      const dayMatches = unwrapList(data);
      successfulDates++;
      primaryMatchCount += dayMatches.length;
      if (dayMatches.length === 0) emptyDates++;

      for (const raw of dayMatches) {
        const match = normalizeMatch(raw);
        if (match) found.set(match.id, match);
      }
    } catch (error) {
      failures.push(date + ': ' + error.message);
      console.warn('PitchAPI fikstür günü alınamadı:', date, error.message);
      // 429 means the provider asked us to back off; do not spend more calls.
      if (error.status === 429) break;
    }
  }

  // Supplement the primary feed with the two configured fallback providers.
  const backupErrors = await refreshBackupProviders();
  if (backupErrors.length) console.warn('Yedek API uyarısı:', backupErrors.join(' | '));

  // Never erase a previously loaded fixture list because every date request
  // failed (bad key, provider outage, quota, or network problem).
  providerStatus.pitchFixtures = {
    status: successfulDates === 0 ? 'error' : primaryMatchCount > 0 ? 'ok' : 'empty_response',
    lastAttemptAt: providerStatus.pitchFixtures.lastAttemptAt,
    successfulDates,
    emptyDates,
    matchCount: primaryMatchCount,
    error: failures.length ? failures.join(' | ') : null
  };

  if (successfulDates === 0) {
    const message = failures.join(' | ') || 'PitchAPI fixture requests failed.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    const error = new Error(message);
    error.status = failures.some(item => item.includes('429')) ? 429 : undefined;
    throw error;
  }

  if (primaryMatchCount === 0) {
    const message = 'PitchAPI returned HTTP success but zero fixtures for the requested UTC dates.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    console.warn('PitchAPI fikstür yanıtları boş:', JSON.stringify(providerStatus.pitchFixtures));
  }

  for (const match of found.values()) {
    if (isOver(match)) {
      finishMatch(match);
      continue;
    }

    let old = matches.get(match.id);
    if (!old) {
      const duplicate = [...matches.values()].find(candidate => {
        if (!candidate.backupOnly || !sameFixtureTeams(candidate, match)) return false;
        const a = startOf(candidate), b = startOf(match);
        return a == null || b == null || Math.abs(a - b) <= 6 * 60 * 60 * 1000;
      });
      if (duplicate) {
        const providerMatchIds = { ...(duplicate.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) };
        const providerLeagueIds = { ...(duplicate.providerLeagueIds || {}), ...(match.providerLeagueIds || {}) };
        const providerTeamIds = { ...(duplicate.providerTeamIds || {}), ...(match.providerTeamIds || {}) };
        const sources = [...new Set([...(duplicate.sources || [duplicate.provider || 'backup']), 'pitchapi'])];
        old = isLive(duplicate)
          ? { ...match, ...duplicate, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false }
          : { ...duplicate, ...match, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false };
        matches.delete(duplicate.id);
      }
    }
    const primary = {
      ...(old && isLive(old) ? old : match), id: match.id, provider: 'pitchapi',
      providerMatchId: String(match.providerMatchId || match.id),
      providerMatchIds: { ...(old?.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) },
      sources: [...new Set([...(old?.sources || []), 'pitchapi'])], backupOnly: false
    };
    matches.set(match.id, primary);
  }

  // Delete missing scheduled fixtures only after all requested dates loaded.
  // A partial provider response must not wipe matches from the app.
  if (failures.length === 0) {
    for (const [id, match] of matches) {
      const start = startOf(match);
      const expired =
        !isLive(match) &&
        start != null &&
        Date.now() - start > 5 * 60 * 60 * 1000;

      if (expired || (!found.has(id) && !isLive(match) && !match.backupOnly)) {
        matches.delete(id);
        analyses.delete(id);
      }
    }
  }

  state.fixtureAt = now();
  state.lastFixtureError = failures.length ? failures.join(' | ') : null;
  if (failures.length) {
    state.apiError = state.lastFixtureError;
  } else if (Date.now() >= state.pausedUntil) {
    state.apiError = null;
  }
}
async function refreshPreMatch() {
  const horizon = Date.now() + 24 * 60 * 60 * 1000;
  const candidates = [...matches.values()].filter(m => {
    const start = startOf(m);
    return !isOver(m) && !isLive(m) && start != null &&
      start >= Date.now() - 10 * 60 * 1000 && start <= horizon;
  });

  for (const match of candidates) {
    const cached = preMatchAnalyses.get(match.id);
    const cachedAt = Date.parse(cached?.updatedAt || '');
    const cacheWindow = cached?.available ? 6 * 60 * 60 * 1000 : 30 * 60 * 1000;
    if (Number.isFinite(cachedAt) && Date.now() - cachedAt < cacheWindow) continue;

    try {
      if (match.provider !== 'pitchapi' || match.backupOnly) continue;
      const raw = await pitchGet('/matches/' + enc(match.providerMatchIds?.pitchapi || match.providerMatchId || match.id) + '/h2h');
      const recent = Array.isArray(raw?.recent_matches)
        ? raw.recent_matches.filter(item =>
            item?.finished === true &&
            item.score_home != null &&
            item.score_away != null
          )
        : [];

      const goals = recent.map(item =>
        Number(item.score_home) + Number(item.score_away)
      ).filter(Number.isFinite);
      const count = goals.length;
      const over15 = goals.filter(value => value >= 2).length;
      const over25 = goals.filter(value => value >= 3).length;
      const bothScored = recent.filter(item =>
        Number(item.score_home) > 0 && Number(item.score_away) > 0
      ).length;
      const total = Number(raw?.total_matches || count);
      const homeWins = Number(raw?.home_wins || 0);
      const draws = Number(raw?.draws || 0);
      const awayWins = Number(raw?.away_wins || 0);

      preMatchAnalyses.set(match.id, {
        available: count > 0,
        sampleSize: count,
        totalMeetings: total,
        homeWins,
        draws,
        awayWins,
        averageGoals: count
          ? Math.round(goals.reduce((sum, value) => sum + value, 0) / count * 100) / 100
          : null,
        over15Percent: count ? Math.round(over15 / count * 1000) / 10 : null,
        over25Percent: count ? Math.round(over25 / count * 1000) / 10 : null,
        bothTeamsScoredPercent: count ? Math.round(bothScored / count * 1000) / 10 : null,
        calibrated: false,
        updatedAt: now()
      });
    } catch (error) {
      preMatchAnalyses.set(match.id, {
        available: false,
        reason: 'Geçmiş karşılaşma verisi alınamadı: ' + error.message,
        updatedAt: now()
      });
      if (error.status === 429) break;
    }
  }
}

async function refreshLive() {
  if (refreshBusy) return;

  refreshBusy = true;
  state.lastRefreshStarted = now();

  let hadError = false;

  try {
    const backupErrors = await refreshBackupProviders();
    if (backupErrors.length) console.warn('Yedek canlı veri uyarısı:', backupErrors.join(' | '));
    const checkStartedAt = Date.now();
    const activeLiveCount = [...matches.values()].filter(isLive).length;
    const perMatchLiveInterval = Math.max(
      10000,
      Math.ceil(Math.max(1, activeLiveCount) / 45 * 60000)
    );
    const candidates = [...matches.values()]
      .filter(match => {
        if (match.backupOnly) return false;
        if (!isCandidate(match)) return false;
        const lastCheck = Date.parse(match.lastProviderCheckAt || '');
        const interval = isLive(match) ? perMatchLiveInterval : 180000;
        return !Number.isFinite(lastCheck) || checkStartedAt - lastCheck >= interval;
      })
      .sort((a, b) => Number(isLive(b)) - Number(isLive(a)));

    for (const previous of candidates) {
      const alreadyLive = isLive(previous);
      const kickoff = startOf(previous);
      const kickoffPassed = kickoff !== null && kickoff <= Date.now();

      try {
        // PitchAPI'nin dokümante ettiği akış: önce maç özetinden status=started
        // teyit edilir; yalnızca başlamış maç için /live snapshot çağrılır.
        // Eski kod kickoff saati geçer geçmez /live çağırıyordu. Sağlayıcı
        // henüz maçı başlatmadıysa endpoint live:false döndürüp maçın
        // "başlamadı" durumunda takılı kalmasına neden olabiliyordu.
        let summary = null;
        let summaryStatus = previous.status;
        let confirmedStarted = alreadyLive;

        if (!alreadyLive) {
          summary = await pitchGet(`/matches/${enc(previous.id)}`);
          summaryStatus = norm(pick(
            summary?.status,
            summary?.clock?.period,
            summary?.period,
            previous.status
          ));

          const summaryMatch = {
            ...previous,
            status: summaryStatus,
            homeScore: pick(summary?.score_home, summary?.home_score,
              summary?.homeScore, previous.homeScore),
            awayScore: pick(summary?.score_away, summary?.away_score,
              summary?.awayScore, previous.awayScore)
          };

          if (isOver(summaryMatch) || DEAD.includes(summaryStatus)) {
            finishMatch({
              ...summaryMatch,
              live: false,
              updatedAt: now(),
              lastProviderCheckAt: now()
            });
            continue;
          }

          confirmedStarted = summary?.live === true ||
            LIVE.includes(summaryStatus);

          if (!confirmedStarted && !kickoffPassed) {
            matches.set(previous.id, {
              ...summaryMatch,
              live: false,
              lastProviderCheckAt: now(),
              lastProviderStatus: summaryStatus,
              lastProviderLive: summary?.live === true,
              providerStale: false
            });
            continue;
          }
          // Fikstür özeti gecikmiş olabilir. Başlangıç saati geçtiyse canlı
          // snapshot'ı da dene; gerçek live:true bilgisi varsa maçı kaçırma.
        }

        const cutoff = Date.now() - 60000;
        while (liveRequestTimestamps.length &&
          liveRequestTimestamps[0] < cutoff) {
          liveRequestTimestamps.shift();
        }
        // PitchAPI Free live snapshot limiti 60/dk; 45/dk güvenlik payı.
        if (liveRequestTimestamps.length >= 45) break;
        liveRequestTimestamps.push(Date.now());

        const live = await pitchGet(`/matches/${enc(previous.id)}/live`);
        const status = norm(pick(
          live?.status,
          live?.clock?.period,
          live?.period,
          summaryStatus,
          previous.status
        ));
        const rawMinute = pick(
          live?.clock?.minute,
          live?.minute,
          live?.elapsed,
          summary?.clock?.minute,
          previous.minute
        );
        const parsed = parseClock(rawMinute);

        const next = {
          ...(summary || {}),
          ...previous,
          status,
          live: live?.live === true || LIVE.includes(status) ||
            confirmedStarted || parsed.minute > 0,
          minute: Math.max(0, parsed.minute),
          addedMinute: Math.max(0, Number(pick(
            live?.clock?.added,
            live?.clock?.added_minute,
            live?.added,
            live?.added_minute,
            parsed.added,
            previous.addedMinute
          )) || 0),
          homeScore: pick(
            live?.score_home, live?.home_score, live?.homeScore,
            summary?.score_home, summary?.home_score, previous.homeScore
          ),
          awayScore: pick(
            live?.score_away, live?.away_score, live?.awayScore,
            summary?.score_away, summary?.away_score, previous.awayScore
          ),
          // Live snapshots already carry the match timeline. Preserve it on
          // the fixture so details remain useful even if /events is delayed.
          events: unwrapEvents(live?.events).length
            ? unwrapEvents(live.events)
            : previous.events,
          updatedAt: now(),
          lastProviderCheckAt: now(),
          providerStale: live?.stale === true,
          lastProviderStatus: status,
          lastProviderLive: live?.live === true,
          lastProviderMinute: parsed.minute
        };

        if (isOver(next)) {
          finishMatch(next);
          continue;
        }

        if (live?.stale === true) {
          // Maç özeti başladı diyorsa canlı statüyü kaybetme; son snapshot
          // kullanılabilir olsa da verinin eski olduğunu Android'e bildir.
          matches.set(previous.id, {
            ...next,
            providerStale: true
          });
          continue;
        }

        if (next.live) {
          matches.set(previous.id, next);
          try {
            await analyze(next, live);
          } catch (error) {
            hadError = true;
            state.apiError = `${previous.id}: ${error.message}`;
          }
        } else {
          matches.set(previous.id, next);
          analyses.delete(previous.id);
        }
      } catch (error) {
        hadError = true;
        state.apiError = `${previous.id}: ${error.message}`;
        matches.set(previous.id, {
          ...previous,
          lastProviderCheckAt: now()
        });
        if (error.status === 429) break;
      }
    }

    if (!hadError) {
      state.liveAt = now();
      state.lastLiveError = null;

      if (Date.now() >= state.pausedUntil) {
        state.apiError = null;
      }
    } else {
      state.lastLiveError = state.apiError;
    }
  } finally {
    refreshBusy = false;
  }
}

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) {
    return res.status(503).json({
      success: false,
      error: 'ADMIN_KEY ayarlanmamış.'
    });
  }

  if (req.get('x-api-key') !== ADMIN_KEY) {
    return res.status(401).json({
      success: false,
      error: 'Yetkisiz.'
    });
  }

  next();
}

const app = express();

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '16kb' }));

app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const rateHits = new Map();
const aiRequestWindows = new Map();

setInterval(() => rateHits.clear(), 60000).unref();

app.use((req, res, next) => {
  const count = (rateHits.get(req.ip) || 0) + 1;
  rateHits.set(req.ip, count);

  if (count > 180) {
    return res.status(429).json({
      success: false,
      error: 'Çok fazla istek; bir dakika sonra tekrar deneyin.'
    });
  }

  next();
});

function matchView(m) {
  return {
    ...m,
    analysis: analyses.get(m.id) || null,
    preMatchAnalysis: preMatchAnalyses.get(m.id) || null
  };
}

function hasUsableMarkets(analysis) {
  return Boolean(
    analysis?.firstHalf?.total?.available ||
    analysis?.firstHalf?.home?.available ||
    analysis?.firstHalf?.away?.available ||
    analysis?.secondHalf?.total?.available ||
    analysis?.secondHalf?.home?.available ||
    analysis?.secondHalf?.away?.available ||
    analysis?.remainingMatch?.available
  );
}

app.get('/health', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  const usable = liveList.filter(m =>
    hasUsableMarkets(analyses.get(m.id))
  );

  const liveRefreshOld =
    liveList.length > 0 &&
    (!state.liveAt ||
      Date.now() - Date.parse(state.liveAt) > 5 * LIVE_MS);

  res.json({
    success: true,
    status: state.apiError || liveRefreshOld
      ? 'degraded'
      : 'healthy',
    build_id: BUILD_ID,
    build_sha: process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || null,
    uptime: Math.round(process.uptime()),
    match_count: list.length,
    live_count: liveList.length,
    live_discovery: {
      candidate_count: [...matches.values()].filter(isCandidate).length,
      scheduled_candidates: [...matches.values()].filter(m => isCandidate(m) && !isLive(m)).length,
      live_candidates: [...matches.values()].filter(isLive).length,
      recently_checked: [...matches.values()].filter(m => m.lastProviderCheckAt && Date.now() - Date.parse(m.lastProviderCheckAt) < 5 * 60 * 1000).length,
      sample: [...matches.values()].filter(isCandidate).slice(0, 12).map(m => ({
        id: m.id,
        home: m.home,
        away: m.away,
        status: m.status,
        live: m.live,
        minute: m.minute,
        kickoff: m.kickoff,
        lastProviderCheckAt: m.lastProviderCheckAt || null,
        lastProviderStatus: m.lastProviderStatus || null,
        lastProviderLive: m.lastProviderLive ?? null,
        lastProviderMinute: m.lastProviderMinute ?? null,
        providerStale: m.providerStale === true
      }))
    },
    analyzed_count: analyses.size,
    usable_prediction_count: usable.length,
    prediction_history_count: predictionHistory.length,
    completed_count: completed.size,
    completed_statistics_count: resultHistory.filter(row => row.statistics && Object.keys(row.statistics).length > 0).length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    api_paused_seconds: Math.max(
      0,
      Math.ceil((state.pausedUntil - Date.now()) / 1000)
    ),
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    providers: {
      pitchapi: API_KEY ? 'configured' : 'missing_key',
      goal_api: providerStatus.goal,
      sportapi: providerStatus.sportapi,
      goal_api_stats: providerStatus.goalStats || 'not_checked',
      goal_api_stats_error: providerStatus.goalStatsError || null,
      sportapi_stats_calls_today: sportApiStatsCalls,
      goal_api_stats_calls_today: goalApiStatsCalls
    },
    persistence: persistenceMode(),
    notifications: env.FIREBASE_SERVICE_ACCOUNT_JSON
      ? 'FCM_HTTP_V1_configured'
      : 'FCM_tokens_registered_but_sending_not_configured',
    notification_device_count: notificationTokens.size,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});

app.get('/api/matches', (req, res) => {
  const list = [...matches.values()].sort(
    (a, b) => (startOf(a) || 0) - (startOf(b) || 0)
  );

  res.json({
    success: true,
    total: list.length,
    live: list.filter(isLive).length,
    matches: list.map(matchView)
  });
});

app.get('/api/matches/today', (req, res) => {
  let timeZone = String(req.query.tz || 'UTC');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  } catch {
    timeZone = 'UTC';
  }

  const localDate = value => {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || '';
    return part('year') + '-' + part('month') + '-' + part('day');
  };
  const today = localDate(Date.now());

  const list = [...matches.values()].filter(
    m => !m.kickoff || localDate(m.kickoff) === today
  );

  res.json({
    success: true,
    total: list.length,
    time_zone: timeZone,
    local_date: today,
    matches: list.map(matchView)
  });
});

app.get('/api/analysis', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .map(matchView);

  const analyzed = list.filter(m => hasUsableMarkets(m.analysis)).length;

  res.json({
    success: true,
    total: list.length,
    live_total: list.length,
    analyzed_total: analyzed,
    updated_at: state.liveAt,
    matches: list
  });
});

// Canlı maçlar: parametreli /api/matches/:id rotasından ÖNCE tanımlanmalı.
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

app.get('/api/matches/:id', (req, res) => {
  const m = matches.get(req.params.id);

  if (!m) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: matchView(m)
  });
});

app.get('/api/completed', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  const list = [...completed.values()].slice(-limit).reverse();

  res.json({
    success: true,
    total: completed.size,
    matches: list
  });
});

app.get('/api/history', (req, res) => {
  const limit = Math.min(
    500,
    Math.max(1, Number(req.query.limit) || 100)
  );

  res.json({
    success: true,
    persistence: persistenceMode(),
    predictions: predictionHistory.slice(-limit).reverse(),
    results: resultHistory.slice(-limit).reverse()
  });
});

app.get('/api/calibration', (req, res) => {
  res.json({ success: true, calibration: calibrationSummary() });
});

app.get('/api/performance', (req, res) => {
  const rows = predictionHistory.filter(r =>
    r.outcome !== null &&
    ['first_half_total', 'second_half_total'].includes(r.predictionType)
  );
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.matchId)) grouped.set(row.matchId, []);
    grouped.get(row.matchId).push(row);
  }
  const matchRows = [...grouped.values()].map(group => ({
    probability: group.reduce((sum, row) => sum + Number(row.probability || 0), 0) / group.length,
    success: group.every(row =>
      (Number(row.probability) >= 50) === Boolean(row.outcome)
    ),
    brier: group.reduce((sum, row) =>
      sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
    ) / group.length
  }));

  const buckets = [0, 20, 40, 60, 80].map(from => {
    const bucket = matchRows.filter(row =>
      row.probability >= from &&
      (from === 80 ? row.probability <= 100 : row.probability < from + 20)
    );
    return {
      range: `${from}-${from + 20}`,
      count: bucket.length,
      actual_percent: bucket.length
        ? Math.round(1000 * bucket.filter(row => row.success).length / bucket.length) / 10
        : null
    };
  });

  const brier = matchRows.length
    ? matchRows.reduce((sum, row) => sum + row.brier, 0) / matchRows.length
    : null;

  res.json({
    success: true,
    count: matchRows.length,
    resolvedMarkets: rows.length,
    brier,
    buckets,
    persistence: persistenceMode()
  });
});

// Yapay zekâ servis durumunu Android uygulamasına bildirir.
function localAiReply(message, match, analysis) {
  const question = String(message || '').toLocaleLowerCase('tr-TR');
  if (!match) {
    return 'Yapay zekâ çevrimiçi servisine şu anda ulaşılamıyor. Yerel yardımcı mod yalnızca sunucuda güncel verisi bulunan seçili maçları yorumlayabilir; bir maç açıp skor, dakika ve mevcut istatistiklerini sorabilirsin.';
  }

  const stats = analysis?.statistics || {};
  const half = Number(analysis?.currentHalf || 0);
  const market = half === 1 ? analysis?.firstHalf : half === 2 ? analysis?.secondHalf : null;
  const total = market?.total;
  const home = market?.home;
  const away = market?.away;
  const statLabels = [
    ['Şut', 'shotsHome', 'shotsAway'],
    ['İsabetli şut', 'shotsOnTargetHome', 'shotsOnTargetAway'],
    ['Topa sahip olma', 'possessionHome', 'possessionAway'],
    ['Korner', 'cornersHome', 'cornersAway'],
    ['Tehlikeli atak', 'dangerousAttacksHome', 'dangerousAttacksAway'],
    ['xG', 'xgHome', 'xgAway']
  ];
  const availableStats = statLabels
    .filter(([, h, a]) => stats[h] != null || stats[a] != null)
    .map(([label, h, a]) => label + ': ev ' +
      (stats[h] == null ? '—' : stats[h]) + ' / dep ' +
      (stats[a] == null ? '—' : stats[a]))
    .slice(0, 6);
  const period = half === 1 ? 'İlk yarı' : half === 2 ? 'İkinci yarı' : 'devre arası / maç öncesi';
  const score = String(match.homeScore ?? '-') + '-' + String(match.awayScore ?? '-');
  const lines = [
    'Yapay zekâ servisine şu anda erişilemiyor; bu yanıt yerel yardımcı modda yalnızca sunucudaki gerçek maç verileriyle hazırlandı.',
    match.home + ' - ' + match.away + ' | ' + score + ' | ' +
      (match.minute ? match.minute + (match.addedMinute ? '+' + match.addedMinute : '') + '’' : match.status || 'Saat bekleniyor'),
    'Aktif dönem: ' + period + '.'
  ];
  if (availableStats.length) lines.push('İstatistikler: ' + availableStats.join('; ') + '.');
  else lines.push('Bu maç için ev/deplasman istatistikleri henüz sunucuya ulaşmadı.');
  if (total?.available) lines.push(period + ' kalan sürede gol olur: %' + total.olur + ' / olmaz: %' + total.olmaz + '.');
  if (home?.available && away?.available) {
    lines.push('Bir gol olursa takım payı: ev sahibi %' + home.olur +
      ', deplasman %' + away.olur + '. Bu yüzdeler golün hangi takımdan gelmesinin daha olası olduğunu gösterir; toplam gol olasılığı değildir.');
  }
  if (/tahmin|gol|yüzde|istatistik|baskı|xg/.test(question) && !total?.available) {
    lines.push('Gerçek istatistik oluşmadan gol yüzdesi üretmiyorum; veri geldiğinde tahmin motoru otomatik hesaplayacak.');
  }
  return lines.join('\\n');
}

app.get('/api/ai/health', (req, res) => {
  res.json({
    success: true,
    service: 'gol-pusula-backend',
    api_version: 2,
    endpoint: '/api/ai/chat',
    configured: Boolean(String(env.OPENAI_API_KEY || '').trim()),
    fallback: true,
    mode: String(env.OPENAI_API_KEY || '').trim() ? 'openai' : 'local_fallback',
    model: String(env.OPENAI_MODEL || 'gpt-6.1-terra').trim()
  });
});

app.post('/api/ai/chat', async (req, res) => {
  const message = typeof req.body?.message === 'string'
    ? req.body.message.trim()
    : '';
  const greeting = /^(selam|merhaba|slm|hello|hi|hey|günaydın|iyi akşamlar|iyi günler)[!.\s]*$/i;
  if (greeting.test(message)) {
    return res.json({
      success: true,
      answer: 'Merhaba! Gol Pusula’ya hoş geldin. ⚽ Sana maçlar, canlı istatistikler ve tahminlerin nasıl hesaplandığı konusunda yardımcı olabilirim.'
    });
  }

  const aiNow = Date.now();
  const aiWindow = aiRequestWindows.get(req.ip) || [];
  const recentAiRequests = aiWindow.filter(time => aiNow - time < 60000);
  if (recentAiRequests.length >= 20) {
    return res.status(429).json({
      success: false,
      error: 'Yapay zekâ için kısa süreli istek sınırına ulaşıldı. Biraz sonra tekrar dene.'
    });
  }
  recentAiRequests.push(aiNow);
  aiRequestWindows.set(req.ip, recentAiRequests);

  const apiKey = String(env.OPENAI_API_KEY || '').trim();
  const model = String(env.OPENAI_MODEL || 'gpt-6.1-terra').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history : [];
  const requestedMatchId = String(req.body?.matchId || '').trim();
  const selectedMatch = requestedMatchId
    ? matches.get(requestedMatchId)
    : null;
  const selectedAnalysis = requestedMatchId
    ? analyses.get(requestedMatchId)
    : null;
  const matchContext = selectedMatch ? {
    id: selectedMatch.id,
    home: selectedMatch.home,
    away: selectedMatch.away,
    league: selectedMatch.league,
    status: selectedMatch.status,
    live: isLive(selectedMatch),
    minute: selectedMatch.minute,
    addedMinute: selectedMatch.addedMinute,
    score: {
      home: selectedMatch.homeScore,
      away: selectedMatch.awayScore
    },
    providerStale: selectedMatch.providerStale === true,
    updatedAt: selectedMatch.updatedAt,
    analysis: selectedAnalysis ? {
      currentHalf: selectedAnalysis.currentHalf,
      firstHalf: selectedAnalysis.firstHalf,
      secondHalf: selectedAnalysis.secondHalf,
      statistics: selectedAnalysis.statistics,
      dataFreshness: selectedAnalysis.dataFreshness,
      updatedAt: selectedAnalysis.updatedAt
    } : null
  } : null;

  if (!message) {
    return res.status(400).json({
      success: false,
      error: 'Lütfen bir mesaj yaz.'
    });
  }
  if (message.length > 4000 || history.length > 12) {
    return res.status(413).json({
      success: false,
      error: 'Mesaj veya sohbet geçmişi izin verilen sınırı aşıyor.'
    });
  }
  if (!apiKey) {
    return res.json({
      success: true,
      mode: 'local_fallback',
      answer: localAiReply(message, selectedMatch, selectedAnalysis),
      notice: 'OpenAI anahtarı yapılandırılmadı; yerel yardımcı kullanıldı.'
    });
  }

  const input = [];
  for (const item of history) {
    if (!item || !['user', 'assistant'].includes(item.role) ||
        typeof item.content !== 'string' || !item.content.trim()) continue;
    input.push({
      role: item.role,
      content: item.content.trim().slice(0, 4000)
    });
  }
  input.push({ role: 'user', content: message });

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + apiKey,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        model,
        instructions:
          'Sen Gol Pusula uygulamasının Türkçe futbol yardımcısısın. ' +
          'Maç istatistiklerini ve tahmin olasılıklarını açıklarken kesin sonuç ' +
          'veya kazanç garantisi verme. Sadece aşağıda verilen sunucu verisini ' +
          'kullan; eksik istatistik, yüzde, skor veya dakika uydurma. Olasılıkları ' +
          'model çıktısı olarak açıkla, kendi başına yeni yüzde üretme. Veri eskiyse ' +
          'bunu açıkça belirt. Kullanıcı genel futbol sorusu sorarsa genel bilgi ver. ' +
          'Kısa, anlaşılır ve dürüst cevap ver.' +
          (requestedMatchId
            ? '\nSeçili maçın güncel sunucu bağlamı (JSON): ' +
              JSON.stringify(matchContext || {
                found: false,
                reason: 'Bu maç sunucunun aktif maç belleğinde bulunamadı.'
              })
            : ''),
        input,
        max_output_tokens: 700,
        store: false
      }),
      signal: AbortSignal.timeout(45000)
    });

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const providerCode = String(data?.error?.code || '');
      const providerType = String(data?.error?.type || '');
      const requestId = response.headers.get('x-request-id') || null;

      console.error('OpenAI Responses API hatası:', JSON.stringify({
        status: response.status,
        code: providerCode,
        type: providerType,
        requestId,
        message: data?.error?.message || 'Ayrıntı yok'
      }));

      const billingCodes = new Set([
        'insufficient_quota',
        'credit_balance_exhausted',
        'organization_usage_limit_exceeded',
        'organization_spend_limit_exceeded',
        'project_spend_limit_exceeded',
        'api_key_spend_limit_exceeded'
      ]);
      const isBillingLimit =
        billingCodes.has(providerCode) || billingCodes.has(providerType);

      const reason = response.status === 429 && isBillingLimit
        ? 'OpenAI API kredi veya harcama limiti dolu.'
        : response.status === 429
          ? 'OpenAI API istek sınırına ulaşıldı.'
          : 'OpenAI API şu anda yanıt veremiyor.';
      console.warn('Yerel AI yardımcı moda geçildi:', reason);
      return res.json({
        success: true,
        mode: 'local_fallback',
        answer: localAiReply(message, selectedMatch, selectedAnalysis),
        notice: reason
      });
    }

    const answer = (data?.output || [])
      .filter(item => item.type === 'message')
      .flatMap(item => item.content || [])
      .filter(item => item.type === 'output_text' && typeof item.text === 'string')
      .map(item => item.text)
      .join('\n')
      .trim();

    if (!answer) {
      return res.status(502).json({
        success: false,
        error: 'Yapay zekâ boş yanıt döndürdü. Lütfen tekrar dene.'
      });
    }

    return res.json({ success: true, answer, mode: 'openai' });
  } catch (error) {
    console.error('Yapay zekâ isteği başarısız:', error.message);
    return res.json({
      success: true,
      mode: 'local_fallback',
      answer: localAiReply(message, selectedMatch, selectedAnalysis),
      notice: 'OpenAI bağlantısı kurulamadı; yerel yardımcı kullanıldı.'
    });
  }
});

app.post('/api/support', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = String(req.body?.subject || '').trim();
  const message = String(req.body?.message || '').trim();
  const matchId = String(req.body?.matchId || '').trim() || null;

  if (!name || !email || !subject || !message) {
    return res.status(400).json({
      success: false,
      error: 'Ad, e-posta, konu ve mesaj zorunludur.'
    });
  }
  if (!/^[A-Za-z0-9+_.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: 'Geçerli bir e-posta adresi girin.'
    });
  }
  if (name.length > 120 || email.length > 254 ||
      subject.length > 180 || message.length > 10000 ||
      (matchId && matchId.length > 128)) {
    return res.status(413).json({
      success: false,
      error: 'Destek talebi izin verilen uzunluğu aşıyor.'
    });
  }
  if (!supabaseReady) {
    return res.status(503).json({
      success: false,
      error: 'Destek sistemi henüz hazır değil. Kalıcı veritabanı bağlantısını kontrol edin.'
    });
  }

  const ticketId = crypto.randomUUID();
  try {
    await supabaseRequest('goal_radar_support_tickets', {
      method: 'POST',
      body: [{
        id: ticketId,
        name,
        email,
        subject,
        message,
        match_id: matchId,
        status: 'open',
        created_at: now()
      }],
      prefer: 'return=minimal'
    });
    return res.status(201).json({
      success: true,
      ticketId,
      message: 'Destek talebiniz alındı.'
    });
  } catch (error) {
    console.error('Destek talebi kaydedilemedi:', error.message);
    return res.status(502).json({
      success: false,
      error: 'Destek talebi şu anda kaydedilemedi.'
    });
  }
});

app.post('/api/notifications/register', (req, res) => {
  const token = String(req.body?.token || '').trim();

  if (!token || token.length < 40 || token.length > 4096) {
    return res.status(400).json({
      success: false,
      error: 'Geçersiz Firebase cihaz tokenı.'
    });
  }

  const enabled = req.body?.enabled !== false;
  notificationTokens.set(token, enabled);
  if (supabaseConfigured()) {
    supabaseRequest('goal_radar_notification_devices?on_conflict=token', {
      method: 'POST',
      body: [{ token, enabled, updated_at: now() }],
      prefer: 'resolution=merge-duplicates,return=minimal'
    }).catch(error => console.warn('Cihaz tercihi Supabase kaydı başarısız:', error.message));
  }

  res.json({
    success: true,
    registered: true,
    enabled,
    device_count: notificationTokens.size,
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'fcm_http_v1_configured' : 'pending_firebase_admin_setup'
  });
});

app.get('/api/notifications', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  res.json({
    success: true,
    total: notificationEvents.length,
    events: notificationEvents.slice(-limit).reverse(),
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'FCM HTTP v1 enabled' : 'service_account_required'
  });
});

app.post('/api/refresh', requireAdmin, async (req, res) => {
  try {
    await refreshFixtures();
    await refreshLive();

    res.json({
      success: true,
      fixtureAt: state.fixtureAt,
      liveAt: state.liveAt
    });
  } catch (error) {
    res.status(502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/debug/pitch/:id', requireAdmin, async (req, res) => {
  const id = enc(req.params.id);

  const [live, stats] = await Promise.all([
    pitchGet(`/matches/${id}/live`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    })),
    pitchGet(`/matches/${id}/stats`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    }))
  ]);

  res.json({ live, stats });
});
// ============================================
// GOL PUSULA - ANDROID API UYUMLULUK KATMANI
// Mevcut PitchAPI ve tahmin sistemini değiştirmez.
// ============================================

// Sağlık kontrolü için Android uyumluluğu
app.get('/health/sportmonks', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  res.json({
    success: true,
    status: state.apiError ? 'degraded' : 'healthy',
    provider: 'multi_provider',
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    pitchapi_stats: {
      status: providerStatus.pitchStats,
      successful_responses: providerStatus.pitchStatsOk,
      empty_responses: providerStatus.pitchStatsEmpty,
      errors: providerStatus.pitchStatsErrors
    },
    prediction_snapshot_writes: {
      successful: providerStatus.snapshotWrites,
      errors: providerStatus.snapshotWriteErrors
    },
    goal_api_status: providerStatus.goal,
    sportapi_status: providerStatus.sportapi,
    match_count: list.length,
    live_count: liveList.length,
    analyzed_count: analyses.size,
    completed_count: completed.size,
    prediction_history_count: predictionHistory.length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});

// Canlı maçlar
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

// Tek maçın analizi
async function fetchGoalLeagues() {
  if (goalLeaguesCache.at &&
      Date.now() - goalLeaguesCache.at < 24 * 60 * 60 * 1000) {
    return goalLeaguesCache.rows;
  }

  const rows = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const body = await backupRequest(
      'https://api.goal-api.com/v1/leagues?limit=100&offset=' + offset,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API league catalogue'
    );
    const pageRows = unwrapList(body);
    if (!pageRows.length) break;
    for (const row of pageRows) {
      const id = String(row.id || row.league_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    const pagination = body?.pagination || body?.data?.pagination || {};
    if (pagination.hasMore !== true || rows.length >= 1000) break;
    offset += pageRows.length;
  }

  goalLeaguesCache = { at: Date.now(), rows };
  return rows;
}

async function resolveGoalLeagueId(match) {
  const known = match.providerLeagueIds?.goal;
  if (known) return String(known);
  if (!GOAL_API_KEY || !match.league) return null;

  const cacheKey = (match.country + '|' + match.league).toLocaleLowerCase('tr-TR');
  const cached = goalLeagueLookupCache.get(cacheKey);
  if (cached && Date.now() - cached.at < (cached.id ? 24 : 6) * 60 * 60 * 1000) return cached.id;

  try {
    const rows = await fetchGoalLeagues();
    const targetName = norm(match.league);
    const targetCountry = norm(match.country);
    const exact = rows.find(row =>
      norm(row.name || row.league?.name) === targetName &&
      (!targetCountry || !row.country?.name || norm(row.country.name) === targetCountry)
    ) || rows.find(row => norm(row.name || row.league?.name) === targetName) ||
      (rows.length === 1 ? rows[0] : null);
    const id = exact?.id == null ? null : String(exact.id);
    goalLeagueLookupCache.set(cacheKey, { at: Date.now(), id });
    return id;
  } catch (error) {
    console.warn('GOAL API lig eşleştirmesi yapılamadı:', match.league, error.message);
    return null;
  }
}

function buildPitchApiTable(fixtures) {
  const teams = new Map();
  const getTeam = (id, name) => {
    const key = id ? 'id:' + id : 'name:' + teamMatchKey(name);
    if (!key || key === 'name:') return null;
    if (!teams.has(key)) {
      teams.set(key, {
        id: id ? String(id) : null,
        name: name || 'Takım',
        played: 0, wins: 0, draws: 0, losses: 0,
        goalsFor: 0, goalsAgainst: 0, points: 0, results: []
      });
    }
    return teams.get(key);
  };

  for (const raw of Array.isArray(fixtures) ? fixtures : []) {
    const match = normalizeMatch({ ...raw, __provider: 'pitchapi' });
    if (!match || match.homeScore == null || match.awayScore == null) continue;
    const home = getTeam(match.providerTeamIds?.pitchapi?.home, match.home);
    const away = getTeam(match.providerTeamIds?.pitchapi?.away, match.away);
    if (!home || !away) continue;

    home.played++;
    away.played++;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;

    let homeResult = 'D';
    let awayResult = 'D';
    if (match.homeScore > match.awayScore) {
      home.wins++; away.losses++;
      home.points += 3;
      homeResult = 'W'; awayResult = 'L';
    } else if (match.homeScore < match.awayScore) {
      away.wins++; home.losses++;
      away.points += 3;
      homeResult = 'L'; awayResult = 'W';
    } else {
      home.draws++; away.draws++;
      home.points++; away.points++;
    }
    const date = Date.parse(match.kickoff || '') || 0;
    home.results.push({ date, result: homeResult });
    away.results.push({ date, result: awayResult });
  }

  const ordered = [...teams.values()].sort((a, b) =>
    b.points - a.points ||
    (b.goalsFor - b.goalsAgainst) - (a.goalsFor - a.goalsAgainst) ||
    b.goalsFor - a.goalsFor ||
    b.wins - a.wins ||
    a.name.localeCompare(b.name)
  );

  return ordered.map((team, index) => ({
    position: index + 1,
    team: { id: team.id, name: team.name },
    overallLeaguePosition: index + 1,
    overallLeaguePlayed: team.played,
    overallLeagueWon: team.wins,
    overallLeagueDraw: team.draws,
    overallLeagueLost: team.losses,
    overallLeagueGF: team.goalsFor,
    overallLeagueGA: team.goalsAgainst,
    overallLeagueGD: team.goalsFor - team.goalsAgainst,
    overallLeaguePTS: team.points,
    points: team.points,
    played: team.played,
    formGuide: team.results
      .sort((a, b) => a.date - b.date)
      .slice(-5)
      .map(item => item.result)
      .join('')
  }));
}

async function fetchPitchApiStandings(match) {
  const leagueId = String(match.providerLeagueIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerLeagueId : '') || '');
  if (!leagueId || !API_KEY) return null;

  let season = match.season;
  if (season && typeof season === 'object') {
    season = pick(season.name, season.label, season.year, null);
  }
  const seasonCache = pitchLeagueSeasonCache.get(leagueId);
  if (!season && seasonCache && Date.now() - seasonCache.at < 24 * 60 * 60 * 1000) {
    season = seasonCache.season;
  }
  if (!season) {
    try {
      const league = unwrap(await pitchGet('/leagues/' + enc(leagueId)));
      const seasons = Array.isArray(league?.seasons) ? league.seasons : [];
      const currentSeason = seasons.find(item =>
        item?.is_current === true || item?.isCurrent === true || item?.current === true
      ) || seasons[0];
      const value = pick(
        league?.current_season,
        league?.currentSeason,
        league?.season,
        currentSeason?.season,
        currentSeason?.name,
        currentSeason?.label,
        currentSeason?.year,
        null
      );
      season = value && typeof value === 'object'
        ? pick(value.name, value.label, value.year, null)
        : value;
      if (season) pitchLeagueSeasonCache.set(leagueId, { at: Date.now(), season: String(season) });
    } catch (error) {
      console.warn('PitchAPI lig sezonu alınamadı:', leagueId, error.message);
      return null;
    }
  }
  if (!season) return null;

  const cacheKey = leagueId + ':' + String(season);
  const cached = pitchLeagueTableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.rows;

  try {
    const body = await pitchGet(
      '/leagues/' + enc(leagueId) + '/matches?season=' + enc(season)
    );
    const fixtures = unwrapList(body);
    const rows = buildPitchApiTable(fixtures);
    pitchLeagueTableCache.set(cacheKey, { at: Date.now(), rows });
    return rows.length ? rows : null;
  } catch (error) {
    console.warn('PitchAPI lig puan durumu alınamadı:', leagueId, error.message);
    return null;
  }
}

async function buildMatchDetails(match) {
  const cached = matchDetailsCache.get(match.id);
  if (cached) {
    // Live event timelines must refresh quickly; pre-match squad/table data
    // can remain cached for longer to avoid unnecessary provider requests.
    const ttl = isLive(match)
      ? 30 * 1000
      : cached.data.lineups ? 30 * 60 * 1000 : 15 * 60 * 1000;
    if (Date.now() - cached.at < ttl) return cached.data;
  }

  const pitchId = String(match.providerMatchIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerMatchId : '') || '');
  const goalId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');

  let lineups = null;
  let lineupSource = null;
  let playerStats = null;
  let events = unwrapEvents(match.events);
  if (pitchId) {
    try {
      const eventBody = await pitchGet('/matches/' + enc(pitchId) + '/events');
      const fetchedEvents = unwrapEvents(eventBody);
      // Keep incidents already present on the fixture if the events endpoint
      // responds with an empty or differently wrapped payload.
      if (fetchedEvents.length) events = fetchedEvents;
    } catch (error) {
      console.warn('PitchAPI maç olayları alınamadı:', match.id, error.message);
    }
    try {
      lineups = unwrap(await pitchGet('/matches/' + enc(pitchId) + '/lineups'));
      lineupSource = 'PitchAPI';
    } catch (error) {
      console.warn('PitchAPI ilk 11 verisi alınamadı:', match.id, error.message);
    }
    try {
      playerStats = unwrap(await pitchGet('/matches/' + enc(pitchId) + '/players'));
    } catch (error) {
      console.warn('PitchAPI oyuncu istatistikleri alınamadı:', match.id, error.message);
    }
  }

  if (!lineups && goalId && GOAL_API_KEY) {
    try {
      const body = await backupRequest(
        'https://api.goal-api.com/v1/fixtures/' + enc(goalId) + '/lineups',
        { Authorization: 'Bearer ' + GOAL_API_KEY },
        'GOAL API lineups'
      );
      lineups = unwrap(body);
      lineupSource = 'GOAL API';
    } catch (error) {
      console.warn('GOAL API ilk 11 verisi alınamadı:', match.id, error.message);
    }
  }

  let standings = null;
  let form = null;
  let standingsSource = null;
  if (GOAL_API_KEY) {
    const leagueId = await resolveGoalLeagueId(match);
    if (leagueId) {
      const leagueCache = goalLeagueDetailsCache.get(leagueId);
      if (leagueCache && Date.now() - leagueCache.at < 24 * 60 * 60 * 1000) {
        standings = leagueCache.data.standings;
        form = leagueCache.data.form;
        standingsSource = 'GOAL API (önbellek)';
      } else {
        const auth = { Authorization: 'Bearer ' + GOAL_API_KEY };
        const [tableResult, formResult] = await Promise.allSettled([
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId), auth, 'GOAL API standings'),
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId) + '/form', auth, 'GOAL API form')
        ]);
        if (tableResult.status === 'fulfilled') standings = unwrap(tableResult.value);
        if (formResult.status === 'fulfilled') form = unwrap(formResult.value);
        if (standings || form) {
          standingsSource = 'GOAL API';
          goalLeagueDetailsCache.set(leagueId, {
            at: Date.now(),
            data: { standings, form }
          });
        }
      }
    }
  }

  if (!standings) {
    const pitchTable = await fetchPitchApiStandings(match);
    if (pitchTable) {
      standings = pitchTable;
      if (!form) form = pitchTable;
      standingsSource = standingsSource
        ? standingsSource + ' + PitchAPI'
        : 'PitchAPI (hesaplanan puan durumu)';
    }
  }

  const data = {
    success: true,
    matchId: match.id,
    lineups,
    lineupSource,
    playerStats,
    events,
    standings,
    form,
    standingsSource,
    providerTeamIds: match.providerTeamIds || {},
    updatedAt: now()
  };
  matchDetailsCache.set(match.id, { at: Date.now(), data });
  return data;
}

app.get('/api/matches/:matchId/details', async (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  if (!match) {
    return res.status(404).json({ success: false, error: 'Maç bulunamadı.' });
  }
  try {
    const details = await buildMatchDetails(match);
    return res.json(details);
  } catch (error) {
    console.error('Maç detay verileri alınamadı:', id, error.message);
    return res.json({
      success: true,
      matchId: id,
      lineups: null,
      playerStats: null,
      standings: null,
      form: null,
      updatedAt: now(),
      warning: 'Bazı takım veya kadro verileri şu anda sağlayıcıdan alınamadı.'
    });
  }
});

app.get('/api/analysis/:matchId', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  const analysis = analyses.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || null,
    firstHalfPrediction: analysis?.firstHalf || null,
    remainingMatchPrediction: analysis?.remainingMatch || null,
    preMatchAnalysis: preMatchAnalyses.get(id) || null,
    updatedAt: analysis?.updatedAt || null
  });
});

// Maç istatistikleri
app.get('/api/matches/:matchId/statistics', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  const analysis = analyses.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || {},
    updatedAt: analysis?.updatedAt || null
  });
});

// Tahmin geçmişi
app.get('/api/predictions/history', (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const grouped = new Map();
  for (const row of predictionHistory) {
    if (!grouped.has(row.matchId)) grouped.set(row.matchId, {
      matchId: row.matchId, home: row.home, away: row.away,
      league: row.league, createdAt: row.createdAt, predictions: []
    });
    grouped.get(row.matchId).predictions.push(row);
  }
  const matches = [...grouped.values()]
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
    .slice(0, limit);
  res.json({
    success: true, persistence: persistenceMode(),
    total: matches.length, matches, predictions: matches
  });
});
const PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:system-ui,sans-serif;max-width:620px;margin:auto;padding:16px;background:#10151d;color:#f3f5f7}
details{border:1px solid #394352;border-radius:10px;padding:12px;margin:10px 0}
summary{cursor:pointer;font-weight:700}
.bar{height:10px;background:#bd4545;border-radius:8px;overflow:hidden;margin:6px 0 12px}
.bar i{display:block;height:100%;background:#21a366}
.green{color:#36c982}
.red{color:#ff7777}
.muted{color:#aab4c2;font-size:13px}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<p id="status">Maçlar yükleniyor…</p>
<div id="list"></div>
<script>
const esc=v=>String(v??'-').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function prediction(label,p){
  if(!p||!p.available)return '<p>'+label+': '+esc(p?.reason||'Veri bekleniyor')+'</p>';
  return '<p>'+label+': <b class="green">OLUR %'+esc(p.olur)+'</b> · <b class="red">OLMAZ %'+esc(p.olmaz)+'</b></p><div class="bar"><i style="width:'+Math.max(0,Math.min(100,Number(p.olur)||0))+'%"></i></div>';
}
async function load(){
  try{
    const r=await fetch('/api/analysis',{cache:'no-store'});
    const d=await r.json();
    const opened=new Set([...document.querySelectorAll('details[open]')].map(x=>x.id));
    document.getElementById('status').textContent=d.live_total+' canlı maç';
    document.getElementById('list').innerHTML=(d.matches||[]).map(m=>{
      const a=m.analysis||{};
      const id='m'+esc(m.id);
      return '<details id="'+id+'"><summary>'+esc(m.home)+' '+esc(m.homeScore)+' - '+esc(m.awayScore)+' '+esc(m.away)+' ('+esc(m.minute)+'’'+(m.addedMinute?'+'+esc(m.addedMinute):'')+')</summary><p>'+esc(m.league)+'</p>'+prediction('İlk yarı',a.firstHalf)+prediction('Maçın kalanında',a.remainingMatch||a.secondHalf)+'<p class="muted">'+esc(a.modelNotice||'')+'</p></details>';
    }).join('')||'<p>Şu an canlı maç yok.</p>';
    opened.forEach(id=>{
      const el=document.getElementById(id);
      if(el)el.open=true;
    });
  }catch(e){
    document.getElementById('status').textContent='Bağlantı kurulamadı; tekrar denenecek.';
  }
}
load();
setInterval(load,30000);
</script>
</body>
</html>`;

app.get(['/', '/dashboard'], (req, res) => {
  res.type('html').send(PAGE);
});

async function runLoop(task, interval, label) {
  try {
    await task();
  } catch (error) {
    state.apiError = error.message;

    if (label === 'fixtures') {
      state.lastFixtureError = error.message;
    }

    if (label === 'live') {
      state.lastLiveError = error.message;
    }

    console.error(`${label}:`, error.message);
  } finally {
    setTimeout(
      () => runLoop(task, interval, label),
      interval
    ).unref();
  }
}

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
  });

  if (!API_KEY) console.error('PitchAPI anahtarı eksik.');
  if (!GOAL_API_KEY) console.warn('GOAL_API_KEY yedek kaynağı yapılandırılmamış.');
  if (!SPORTAPI_KEY) console.warn('SPORTAPI_KEY yedek kaynağı yapılandırılmamış.');

  await restorePersistentState();
  await runLoop(refreshFixtures, FIXTURE_MS, 'fixtures');
  await runLoop(refreshLive, LIVE_MS, 'live');
  await runLoop(refreshPreMatch, PREMATCH_MS, 'prematch');
}

if (require.main === module) {
  start();
}

module.exports = {
  normalizeMatch,
  normalizeGoalApiStats,
  buildPitchApiTable,
  localAiReply,
  predictHalfMarkets,
  liveEventShareAdjustment,
  leagueStrengthShareAdjustment,
  calibratePrediction,
  summarizeMatchStats,
  currentHalf,
  hasReliableHalfTimeBoundary,
  halfStats,
  predict,
  predictRemainingMatch,
  combineMatchStats,
  saveSnapshot,
  resolvePredictions,
  totalGoals,
  predictionHistory,
  lastSnapshot,
  refreshFixtures,
  refreshLive,
  refreshPreMatch
};

  const finite = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  let adjustment = 0;
  const homeCorners = finite(stats.cornersHome);
  const awayCorners = finite(stats.cornersAway);
  if (homeCorners != null && awayCorners != null) {
    adjustment += Math.max(-5, Math.min(5, homeCorners - awayCorners)) * 0.008;
  }
  const homeYellow = finite(stats.yellowCardsHome);
  const awayYellow = finite(stats.yellowCardsAway);
  if (homeYellow != null && awayYellow != null) {
    adjustment -= Math.max(-3, Math.min(3, homeYellow - awayYellow)) * 0.004;
  }
  const homeRed = finite(stats.redCardsHome);
  const awayRed = finite(stats.redCardsAway);
  if (homeRed != null && awayRed != null) {
    adjustment -= Math.max(-1, Math.min(1, homeRed - awayRed)) * 0.12;
  }
  return Math.max(-0.15, Math.min(0.15, adjustment));
}

function calibratePrediction(pred, predictionType) {
  if (!pred?.available) return pred;

  const resolved = predictionHistory.filter(row =>
    row.predictionType === predictionType &&
    row.outcome !== null &&
    Number.isFinite(Number(row.probability))
  );
  const nearby = resolved.filter(row =>
    Math.abs(Number(row.probability) - Number(pred.olur)) <= 10
  );

  // Az örneklemle modeli aşırı oynatma: en az 20 tamamlanmış örnek gerekir.
  if (nearby.length < 20) {
    return {
      ...pred,
      calibrated: false,
      calibrationSamples: nearby.length,
      calibrationNotice: 'Kalibrasyon için en az 20 benzer sonuç bekleniyor.'
    };
  }

  const observed = nearby.filter(row => row.outcome).length / nearby.length * 100;
  const weight = nearby.length / (nearby.length + 30);
  const calibrated = Math.max(1, Math.min(99,
    Number(pred.olur) * (1 - weight) + observed * weight
  ));
  const olur = Math.round(calibrated * 10) / 10;

  return {
    ...pred,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    calibrated: true,
    calibrationSamples: nearby.length,
    observedRate: Math.round(observed * 10) / 10
  };
}

function calibrationSummary() {
  const marketTypes = [
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'
  ];
  const rows = predictionHistory.filter(row =>
    row.outcome !== null &&
    marketTypes.includes(row.predictionType) &&
    Number.isFinite(Number(row.probability))
  );
  const byMatch = new Map();
  const byMarket = {};
  for (const type of marketTypes) {
    const marketRows = rows.filter(row => row.predictionType === type);
    const correct = marketRows.filter(row =>
      (Number(row.probability) >= 50) === Boolean(row.outcome)
    ).length;
    const brier = marketRows.length
      ? marketRows.reduce((sum, row) =>
          sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
        ) / marketRows.length
      : null;
    byMarket[type] = {
      resolved: marketRows.length,
      correct,
      accuracy: marketRows.length
        ? Math.round(correct / marketRows.length * 1000) / 10
        : null,
      brier
    };
  }
  for (const row of rows) {
    if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
    byMatch.get(row.matchId).push(row);
  }
  const evaluated = [...byMatch.values()].filter(group => group.length > 0);
  const correctMatches = evaluated.filter(group =>
    group.every(row => (Number(row.probability) >= 50) === Boolean(row.outcome))
  ).length;
  const brier = rows.length
    ? rows.reduce((sum, row) =>
        sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
      ) / rows.length
    : null;

  return {
    enabled: true,
    targetAccuracy: 90,
    targetAccuracyIsGuarantee: false,
    evaluatedMatches: evaluated.length,
    correctMatches,
    measuredAccuracy: evaluated.length
      ? Math.round(correctMatches / evaluated.length * 1000) / 10
      : null,
    resolvedMarkets: rows.length,
    byMarket,
    brier,
    minimumSamplesPerBand: 20,
    note: '90% hedef değerdir, garanti değildir. Her pazar ayrı kalibre edilir; yeterli örnek oluşmadan model olasılıkları zorla değiştirilmez.'
  };
}

function pushBounded(list, item, limit = HISTORY_LIMIT) {
  list.push(item);

  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function saveSnapshot(m, predictionType, pred, baseline = null) {
  if (!pred?.available) return;
  const half = predictionType.startsWith('first_half') ? 1
    : predictionType.startsWith('second_half') ? 2 : 3;
  const goals = baseline == null ? totalGoals(m) : baseline;
  if (goals == null || !Number.isFinite(Number(goals))) return;

  // Record a fresh forecast every five match-minutes and immediately after
  // any score change. This gives calibration a sequence of real forecasts,
  // rather than permanently retaining only the first forecast per half.
  const minute = Math.max(0, Number(m.minute || 0));
  const added = Math.max(0, Number(m.addedMinute || 0));
  const minuteBucket = Math.floor((minute + added / 10) / 5);
  const score = `${m.homeScore}-${m.awayScore}`;
  const key = `${m.id}:${predictionType}:${minuteBucket}:${score}`;
  if (lastSnapshot.has(key)) return;

  const row = {
    id: `${m.id}:${predictionType}:${crypto.randomUUID()}`,
    matchId: m.id,
    home: m.home,
    away: m.away,
    league: m.league,
    half,
    predictionType,
    minute,
    addedMinute: added,
    score,
    goalsSoFar: goals,
    probability: pred.olur,
    outcome: null,
    createdAt: now()
  };

  pushBounded(predictionHistory, row);
  lastSnapshot.set(key, Date.now());
  persistSnapshot(row);
}

function resolvePredictions(matchId, predictionType, finalTotalGoals) {
  for (const row of predictionHistory) {
    if (
      row.matchId !== matchId ||
      row.predictionType !== predictionType ||
      row.outcome !== null
    ) continue;

    // Her tahmin, tahmin anındaki toplam skor ile ilgili dönemin
    // sonundaki toplam skoru karşılaştırır.
    row.outcome = finalTotalGoals > row.goalsSoFar;
    row.resolvedAt = now();
    persistSnapshot(row);
  }
}

function totalGoals(m) {
  if (m.homeScore == null || m.awayScore == null) return null;

  const parseScore = value => {
    if (typeof value === 'string' && value.trim() === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };

  const home = parseScore(m.homeScore);
  const away = parseScore(m.awayScore);

  if (home == null || away == null) return null;
  return home + away;
}

function finishMatch(m) {
  // Aynı maç sağlayıcıdan birden fazla kez FT gelirse sonuç ve maç sonu
  // istatistikleri ikinci kez kalibrasyon geçmişine yazılmaz.
  if (completed.has(m.id)) return;

  const goals = totalGoals(m);
  const finalAnalysis = analyses.get(m.id) || null;
  const finalStatistics = finalAnalysis?.statistics
    ? { ...finalAnalysis.statistics }
    : null;

  completed.set(m.id, {
    ...m,
    finalStatistics,
    finishedAt: now()
  });

  if (goals != null) {
    const ht = halfTimeScores.get(m.id);
    if (ht) {
      resolvePredictions(m.id, 'first_half_total', ht.total);
      resolvePredictions(m.id, 'first_half_home', ht.home);
      resolvePredictions(m.id, 'first_half_away', ht.away);
      resolvePredictions(m.id, 'second_half_total', goals - ht.total);
      resolvePredictions(m.id, 'second_half_home', Number(m.homeScore) - ht.home);
      resolvePredictions(m.id, 'second_half_away', Number(m.awayScore) - ht.away);
    }
  }

  const result = {
    matchId: m.id,
    home: m.home,
    away: m.away,
    homeScore: m.homeScore,
    awayScore: m.awayScore,
    status: m.status,
    // Maçın genel istatistikleri maç sonunda tek bir final kaydıdır.
    statistics: finalStatistics,
    finishedAt: now()
  };

  if (!resultHistory.some(r => r.matchId === m.id)) {
    pushBounded(resultHistory, result, 1000);
  }
  persistResult(result);

  matches.delete(m.id);
  analyses.delete(m.id);
  lastScore.delete(m.id);
  lastPeriod.delete(m.id);
  halfTimeGoals.delete(m.id);
  halfTimeScores.delete(m.id);
  halfTimeStats.delete(m.id);
  for (const key of lastSnapshot.keys()) {
    if (key.startsWith(m.id + ':')) lastSnapshot.delete(key);
  }
}

async function getFirebaseAccessToken() {
  const raw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;

  const serviceAccount = JSON.parse(raw);
  if (!serviceAccount.client_email || !serviceAccount.private_key || !serviceAccount.project_id) {
    throw new Error('Firebase service account JSON eksik alan içeriyor.');
  }

  if (firebaseAccessToken && Date.now() < firebaseAccessTokenExpiresAt - 60000) {
    return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
  }

  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: issuedAt,
    exp: issuedAt + 3600
  });
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const assertion = unsigned + '.' + signer.sign(serviceAccount.private_key, 'base64url');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error('Firebase OAuth token alınamadı: ' + (payload.error_description || response.status));
  }

  firebaseAccessToken = payload.access_token;
  firebaseAccessTokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
}

async function sendPushNotification(title, body, data = {}) {
  if (notificationTokens.size === 0) return { sent: 0, skipped: true };

  const auth = await getFirebaseAccessToken();
  if (!auth) return { sent: 0, skipped: true, reason: 'Firebase service account yapılandırılmadı.' };

  let sent = 0;
  for (const [token, enabled] of [...notificationTokens.entries()]) {
    if (!enabled) continue;
    const response = await fetch(
      'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(auth.projectId) + '/messages:send',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + auth.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
            android: { priority: 'HIGH' }
          }
        })
      }
    );

    const result = await response.json().catch(() => ({}));
    if (response.ok) {
      sent += 1;
    } else {
      const errorText = JSON.stringify(result);
      if (response.status === 404 || errorText.includes('UNREGISTERED')) {
        notificationTokens.delete(token);
      }
      console.warn('FCM gönderimi başarısız:', response.status, result.error?.status || 'UNKNOWN');
    }
  }

  return { sent, registered: notificationTokens.size };
}

async function analyze(m, live) {
  let stats = null;
  let sportStats = null;
  let goalStats = null;
  const provider = m.provider || 'pitchapi';
  // A fixture can be displayed through a backup provider while still carrying
  // its verified PitchAPI fixture ID. Query PitchAPI by that ID as well;
  // never fall back to a GOAL/SportAPI ID for a PitchAPI request.
  const pitchApiProviderId = m.providerMatchIds?.pitchapi ||
    (provider === 'pitchapi' ? (m.providerMatchId || m.id) : null);
  if (!m.backupOnly && pitchApiProviderId) {
    stats = await fetchPitchApiStats({
      ...m,
      providerMatchIds: {
        ...(m.providerMatchIds || {}),
        pitchapi: String(pitchApiProviderId)
      }
    });
  }

  // Multi-provider merge: PitchAPI remains first priority. SportAPI and
  // GOAL API are also queried when this same fixture has matching provider IDs,
  // even if PitchAPI already supplied xG/shots. This lets later sources fill
  // individual missing fields such as possession, corners, attacks or cards.
  // Per-provider caches and daily request caps prevent excessive API usage.
  let sources = [live, stats];

  if (SPORTAPI_KEY &&
      (provider === 'sportapi' || m.providerMatchIds?.sportapi)) {
    sportStats = await fetchSportApiStats(m);
    if (sportStats) sources = [...sources, sportStats];
  }

  if (GOAL_API_KEY &&
      (provider === 'goal' || m.providerMatchIds?.goal)) {
    goalStats = await fetchGoalApiStats(m);
    if (goalStats) sources = [...sources, goalStats];
  }

  const half = currentHalf(m, live);

  const unavailable = reason => ({
    available: false,
    reason
  });

  const closedMarket = reason => ({
    total: unavailable(reason), home: unavailable(reason), away: unavailable(reason)
  });
  const firstMarkets = half === 1
    ? predictHalfMarkets(marketStatsForHalf(sources, m, 1), m, 1)
    : closedMarket('İlk yarı tahmin dönemi kapandı.');
  const secondMarkets = half === 2
    ? predictHalfMarkets(marketStatsForHalf(sources, m, 2), m, 2)
    : closedMarket(half === 0 ? 'İkinci yarı başlamadı.' : 'İkinci yarı verisi bekleniyor.');

  const calibratedFirstHalf = {
    total: calibratePrediction(firstMarkets.total, 'first_half_total', m.league),
    home: calibratePrediction(firstMarkets.home, 'first_half_home', m.league),
    away: calibratePrediction(firstMarkets.away, 'first_half_away', m.league)
  };
  const calibratedSecondHalf = {
    total: calibratePrediction(secondMarkets.total, 'second_half_total', m.league),
    home: calibratePrediction(secondMarkets.home, 'second_half_home', m.league),
    away: calibratePrediction(secondMarkets.away, 'second_half_away', m.league)
  };

  const goals = totalGoals(m);
  const previousGoals = lastScore.get(m.id);
  const previousHalf = lastPeriod.get(m.id);

  const scoreChanged =
    goals != null &&
    previousGoals != null &&
    goals !== previousGoals;

  const periodChanged =
    previousHalf != null &&
    previousHalf !== half;

  if (goals != null && scoreChanged) {
    pushBounded(notificationEvents, {
      type: 'goal',
      matchId: m.id,
      score: `${m.homeScore}-${m.awayScore}`,
      minute: m.minute,
      createdAt: now()
    }, 1000);
  }

  const halftimeBoundaryObserved =
    hasReliableHalfTimeBoundary(half, previousHalf);

  if (halftimeBoundaryObserved && !halfTimeStats.has(m.id)) {
    halfTimeStats.set(m.id, summarizeMatchStats(sources, m));
  }

  if (goals != null && halftimeBoundaryObserved) {
    if (!halfTimeGoals.has(m.id)) {
      halfTimeGoals.set(m.id, goals);
      halfTimeScores.set(m.id, {
        total: goals,
        home: Number(m.homeScore || 0),
        away: Number(m.awayScore || 0)
      });
    }
    const ht = halfTimeScores.get(m.id);
    resolvePredictions(m.id, 'first_half_total', ht.total);
    resolvePredictions(m.id, 'first_half_home', ht.home);
    resolvePredictions(m.id, 'first_half_away', ht.away);
  }

  const analysis = {
    matchId: m.id,
    currentHalf: half,
    firstHalf: calibratedFirstHalf,
    secondHalf: calibratedSecondHalf,
    remainingMatch: unavailable('Tahminler ilk ve ikinci yarı olarak ayrı hesaplanır.'),
    statistics: summarizeMatchStats(sources, m),
    updatedAt: now(),
    dataFreshness: live?.stale === true
      ? 'provider_stale'
      : 'current',
    scoreChanged,
    periodChanged,
    modelNotice:
      'İlk ve ikinci yarı toplam gol olasılığı ayrı hesaplanır. Ev sahibi gol atar/atamaz ve deplasman gol atar/atamaz pazarları birbirinden bağımsız hesaplanır; takımın gol atma payı değildir.'
  };

  analyses.set(m.id, analysis);

  if (goals != null) {
    lastScore.set(m.id, goals);
  }

  lastPeriod.set(m.id, half);

  const ht = halfTimeScores.get(m.id);
  if (half === 1) {
    saveSnapshot(m, 'first_half_total', calibratedFirstHalf.total, totalGoals(m));
    saveSnapshot(m, 'first_half_home', calibratedFirstHalf.home, m.homeScore);
    saveSnapshot(m, 'first_half_away', calibratedFirstHalf.away, m.awayScore);
  }
  if (half === 2 && ht) {
    saveSnapshot(m, 'second_half_total', calibratedSecondHalf.total, totalGoals(m) - ht.total);
    saveSnapshot(m, 'second_half_home', calibratedSecondHalf.home, Number(m.homeScore) - ht.home);
    saveSnapshot(m, 'second_half_away', calibratedSecondHalf.away, Number(m.awayScore) - ht.away);
  }
  const activePrediction = half === 1 ? calibratedFirstHalf.total
    : half === 2 ? calibratedSecondHalf.total : null;
  const notificationPrediction = activePrediction?.available ? activePrediction : null;

  if (
    notificationPrediction &&
    (scoreChanged || periodChanged || previousHalf == null)
  ) {
    pushBounded(notificationEvents, {
      type: 'prediction_update',
      matchId: m.id,
      half,
      probability: notificationPrediction.olur,
      minute: m.minute,
      createdAt: now()
    }, 1000);

    const title = scoreChanged
      ? 'Gol oldu — tahmin yenilendi'
      : previousHalf == null
        ? 'Yeni canlı maç tahmini'
        : 'Yeni dönem tahmini';
    const periodLabel = half === 1
      ? 'İlk yarı'
      : half === 2
        ? 'İkinci yarı'
        : 'Maçın kalanı';
    const remainingText = '';

    const body = m.home + ' ' + m.homeScore + '-' + m.awayScore + ' ' +
      m.away + ' • ' + m.minute + '’ • ' + periodLabel + ': %' +
      notificationPrediction.olur + remainingText;

    sendPushNotification(title, body, {
      type: scoreChanged ? 'goal_prediction_update' : 'prediction_update',
      matchId: m.id,
      probability: notificationPrediction.olur,
      minute: m.minute
    }).catch(error => {
      console.warn('FCM bildirim gönderilemedi:', error.message);
    });
  }
}


async function backupRequest(url, headers, label) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.success === false || body.error) {
    const error = new Error(body?.message || body?.error?.message ||
      body?.error || `${label} HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function fetchPitchApiStats(match) {
  const providerId = String(match.providerMatchIds?.pitchapi || match.providerMatchId || match.id);
  if (!providerId) return null;
  const cached = pitchApiStatsCache.get(providerId);
  if (cached && Date.now() - cached.at < 30 * 1000) return cached.data;
  try {
    const data = await pitchGet('/matches/' + enc(providerId) + '/stats');
    pitchApiStatsCache.set(providerId, { at: Date.now(), data });
    const hasRows = Array.isArray(data?.stats) && data.stats.length > 0;
    const hasPeriods = Array.isArray(data?.periods) && data.periods.length > 0;
    const halfStats = data?.stats_halves;
    const hasHalfStats = Boolean(halfStats && typeof halfStats === 'object' &&
      Object.values(halfStats).some(value =>
        Array.isArray(value) ? value.length > 0 :
          Boolean(value && typeof value === 'object' && Object.keys(value).length > 0)
      ));
    if (hasRows || hasPeriods || hasHalfStats) {
      providerStatus.pitchStats = 'ok';
      providerStatus.pitchStatsOk += 1;
    } else {
      providerStatus.pitchStats = 'empty_response';
      providerStatus.pitchStatsEmpty += 1;
    }
    return data;
  } catch (error) {
    state.apiError = error.message;
    providerStatus.pitchStats = error.status
      ? 'http_' + error.status
      : 'error';
    providerStatus.pitchStatsErrors += 1;
    console.warn('PitchAPI maç istatistiği alınamadı:', providerId,
      error.status || 'network_error', error.message);
    return cached?.data || null;
  }
}

function normalizeGoalApiStats(payload, match, requestedHalf = 0) {
  const rows = [];
  const homeKey = teamMatchKey(match.home);
  const awayKey = teamMatchKey(match.away);
  const homeId = String(match.providerTeamIds?.goal?.home || '');
  const awayId = String(match.providerTeamIds?.goal?.away || '');

  const matchData = payload?.match || payload || {};
  const fullTime = matchData.fullTime || matchData.full_time ||
    payload?.fullTime || payload?.full_time;
  const firstHalf = matchData.firstHalf || matchData.first_half ||
    payload?.firstHalf || payload?.first_half;
  const secondHalf = matchData.secondHalf || matchData.second_half ||
    payload?.secondHalf || payload?.second_half;

  function pairRows(list) {
    const output = [];
    if (!Array.isArray(list)) return output;
    for (const stat of list) {
      const type = typeof stat.type === 'object' && stat.type
        ? pick(stat.type.name, stat.type.label, stat.type.type, stat.type.key)
        : stat.type;
      const label = pick(stat.key, stat.stat_name, type, stat.name, stat.label);
      const homeValue = pick(
        stat.home?.value, stat.home?.total, stat.home,
        stat.homeValue, stat.home_value
      );
      const awayValue = pick(
        stat.away?.value, stat.away?.total, stat.away,
        stat.awayValue, stat.away_value
      );
      if (label == null) continue;
      if (homeValue != null) output.push({ key: String(label), value: homeValue, side: 'home' });
      if (awayValue != null) output.push({ key: String(label), value: awayValue, side: 'away' });
    }
    return output;
  }

  const selectedHalfRows = requestedHalf === 1
    ? pairRows(firstHalf).length ? pairRows(firstHalf) : pairRows(fullTime)
    : requestedHalf === 2
      ? pairRows(secondHalf).length ? pairRows(secondHalf) : pairRows(fullTime)
      : [];
  if (requestedHalf === 1 || requestedHalf === 2) {
    const period = requestedHalf === 1 ? 'FirstHalf' : 'SecondHalf';
    return {
      stats: selectedHalfRows,
      periods: [{ period, stats: selectedHalfRows }]
    };
  }

  const overallRows = pairRows(fullTime);
  const periods = [];
  const firstRows = pairRows(firstHalf);
  const secondRows = pairRows(secondHalf);
  if (firstRows.length) periods.push({ period: 'FirstHalf', stats: firstRows });
  if (secondRows.length) periods.push({ period: 'SecondHalf', stats: secondRows });
  if (overallRows.length) {
    return { stats: overallRows, periods };
  }

  function walk(node, inheritedSide = '', depth = 0) {
    if (!node || typeof node !== 'object' || depth > 14) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inheritedSide, depth + 1);
      return;
    }

    let side = inheritedSide;
    const team = node.team || node.participant || node.club || null;
    const teamId = String(
      (typeof team === 'object' && team ? team.id : '') ||
      node.team_id || node.teamId || node.participant_id || ''
    );
    const teamNameValue = typeof team === 'string'
      ? team
      : team?.name || team?.title || node.teamName || node.team_name || '';
    if (teamId && homeId && teamId === homeId) side = 'home';
    else if (teamId && awayId && teamId === awayId) side = 'away';
    else if (teamNameValue) {
      const key = teamMatchKey(teamNameValue);
      if (key && key === homeKey) side = 'home';
      else if (key && key === awayKey) side = 'away';
    }
    if (node.side || node.team_side) {
      const explicit = norm(node.side || node.team_side);
      if (explicit.includes('home')) side = 'home';
      else if (explicit.includes('away')) side = 'away';
    }

    const rawType = typeof node.type === 'object' && node.type
      ? pick(node.type.name, node.type.label, node.type.type, node.type.key)
      : node.type;
    const label = pick(node.key, rawType, node.stat_name, node.name, node.label);
    const homeValue = pick(node.home?.value, node.home?.total, node.home, node.home_value);
    const awayValue = pick(node.away?.value, node.away?.total, node.away, node.away_value);
    if (label != null && homeValue != null && awayValue != null) {
      rows.push({ key: String(label), value: homeValue, side: 'home' });
      rows.push({ key: String(label), value: awayValue, side: 'away' });
    } else {
      const value = pick(node.value, node.total, node.amount);
      if (side && label != null && value != null) {
        rows.push({ key: String(label), value, side });
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'team' || key === 'participant' || key === 'club') continue;
      if (child && typeof child === 'object') {
        const normalizedKey = norm(key);
        const childSide = normalizedKey === 'home' ? 'home'
          : normalizedKey === 'away' ? 'away' : side;
        walk(child, childSide, depth + 1);
      }
    }
  }

  walk(payload);
  return { stats: rows };
}

async function fetchGoalApiStats(match) {
  const providerId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');
  if (!providerId || !GOAL_API_KEY) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (goalApiStatsDay !== today) { goalApiStatsDay = today; goalApiStatsCalls = 0; }
  const half = currentHalf(match, match);
  const halfParam = half === 1 ? '1half' : half === 2 ? '2half' : '';
  const cacheKey = providerId + ':' + (halfParam || 'full');
  const cached = goalApiStatsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.data;
  // GOAL API free allowance is reserved primarily for live fixtures and
  // team detail requests. Stats are supplemental and capped per day.
  if (goalApiStatsCalls >= 150) {
    providerStatus.goalStats = 'daily_cap';
    return cached?.data || null;
  }
  goalApiStatsCalls++;
  try {
    const query = halfParam ? '?half=' + halfParam : '';
    const body = await backupRequest(
      'https://api.goal-api.com/v1/fixtures/' + enc(providerId) + '/statistics' + query,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API statistics'
    );
    const data = normalizeGoalApiStats(unwrap(body), match, half);
    goalApiStatsCache.set(cacheKey, { at: Date.now(), data });
    providerStatus.goalStats = data?.stats?.length ? 'ok' : 'not_available_for_fixture';
    return data;
  } catch (error) {
    providerStatus.goalStats = 'error';
    providerStatus.goalStatsError = error.message;
    console.warn('GOAL API maç istatistiği alınamadı:', providerId, error.message);
    return cached?.data || null;
  }
}

async function fetchSportApiStats(match) {
  const providerId = String(match.providerMatchIds?.sportapi || match.providerMatchId ||
    String(match.id).replace(/^sportapi:/, ''));
  if (!providerId || !SPORTAPI_KEY) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (sportApiStatsDay !== today) { sportApiStatsDay = today; sportApiStatsCalls = 0; }
  const cached = sportApiStatsCache.get(providerId);
  if (cached && Date.now() - cached.at < 15 * 60 * 1000) return cached.data;
  // SportAPI free allowance: 1,000/day and 7,000/month. Reserve requests
  // for fixture refresh and avoid rapid polling of the stats endpoint.
  if (sportApiStatsCalls >= 500) return cached?.data || null;
  sportApiStatsCalls++;
  try {
    const body = await backupRequest(
      'https://sportapi.ai/api/fixtures/' + encodeURIComponent(providerId) + '/stats',
      { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI stats'
    );
    const data = body?.available === false ? null : body;
    sportApiStatsCache.set(providerId, { at: Date.now(), data });
    providerStatus.sportapiStats = data ? 'ok' : 'not_available_for_fixture';
    return data;
  } catch (error) {
    providerStatus.sportapiStats = error.status === 429 ? 'rate_limited' : 'error:' + error.message;
    sportApiStatsCache.set(providerId, { at: Date.now() - 10 * 60 * 1000, data: null });
    return null;
  }
}

function teamMatchKey(value) {
  return String(value || '')
    .normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\\b(football club|fc|cf|sc|afc|club|calcio|fk|sk)\\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function sameFixtureTeams(a, b) {
  const ah = teamMatchKey(a.home), aa = teamMatchKey(a.away);
  const bh = teamMatchKey(b.home), ba = teamMatchKey(b.away);
  if (!ah || !aa || !bh || !ba) return false;
  return ah === bh && aa === ba;
}

function mergeBackupMatch(raw, provider) {
  const normalized = normalizeMatch({ ...raw, __provider: provider });
  if (!normalized || !normalized.home || !normalized.away) return null;
  const providerId = String(pick(raw.id, raw.match_id, raw.fixture_id));
  normalized.provider = provider;
  normalized.providerMatchId = providerId;
  normalized.providerMatchIds = { ...(normalized.providerMatchIds || {}), [provider]: providerId };
  normalized.providerLeagueIds = { ...(normalized.providerLeagueIds || {}) };
  normalized.providerTeamIds = { ...(normalized.providerTeamIds || {}) };
  normalized.sources = [provider];
  const start = startOf(normalized);
  let old = null;
  for (const candidate of matches.values()) {
    if (!sameFixtureTeams(candidate, normalized)) continue;
    const oldStart = startOf(candidate);
    if (start != null && oldStart != null && Math.abs(start - oldStart) > 6 * 60 * 60 * 1000) continue;
    if (start == null && oldStart != null && Math.abs(Date.now() - oldStart) > 24 * 60 * 60 * 1000) continue;
    old = candidate;
    break;
  }
  if (old) {
    const sources = [...new Set([...(old.sources || [old.provider || 'pitchapi']), provider])];
    const providerMatchIds = { ...(old.providerMatchIds || {}), [provider]: providerId };
    const hasPitchPrimary = (old.sources || []).includes('pitchapi') || old.provider === 'pitchapi';
    const oldProvider = old.provider || 'pitchapi';
    const takeBackupLiveState = isLive(normalized) &&
      (!isLive(old) || (provider === 'goal' && !old.lastBackupLiveAt));
    // PitchAPI kimliği ana fikstür kimliği olarak korunur; GOAL ve
    // SportAPI kimlikleri aynı maçın eksik istatistiklerini tamamlamak içindir.
    const merged = takeBackupLiveState ? { ...old, ...normalized } : { ...old };
    matches.set(old.id, {
      ...merged,
      id: old.id,
      home: old.home,
      away: old.away,
      sources,
      providerMatchIds,
      providerLeagueIds: { ...(old.providerLeagueIds || {}), ...(normalized.providerLeagueIds || {}) },
      providerTeamIds: { ...(old.providerTeamIds || {}), ...(normalized.providerTeamIds || {}) },
      provider: hasPitchPrimary ? 'pitchapi' : (oldProvider === 'goal' && provider === 'sportapi' ? 'sportapi' : oldProvider),
      providerMatchId: hasPitchPrimary ? old.providerMatchId : (takeBackupLiveState ? providerId : old.providerMatchId),
      backupOnly: hasPitchPrimary ? false : old.backupOnly === true,
      lastBackupLiveAt: takeBackupLiveState ? now() : old.lastBackupLiveAt,
      lastProviderCheckAt: now()
    });
    return old.id;
  }
  normalized.id = provider + ':' + normalized.id;
  normalized.backupOnly = true;
  normalized.lastProviderCheckAt = now();
  matches.set(normalized.id, normalized);
  return normalized.id;
}

async function refreshBackupProviders() {
  const time = Date.now();
  const date = new Date().toISOString().slice(0, 10);
  const errors = [];

  if (GOAL_API_KEY && time-providerPollAt.goal >= 300000) {
    providerPollAt.goal = time;
    try {
      const body = await backupRequest('https://api.goal-api.com/v1/fixtures/live',
        { Authorization: 'Bearer ' + GOAL_API_KEY }, 'GOAL API');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'goal');
        const match = internalId ? matches.get(internalId) : null;
        // GOAL-only live fixtures must also be analyzed; PitchAPI-primary
        // fixtures receive GOAL stats through the merged provider ID.
        if (match && isLive(match)) {
          await analyze(match, item).catch(error =>
            console.warn('GOAL API canlı analiz hatası:', error.message)
          );
        }
      }
      providerStatus.goal = 'ok:' + list.length;
    } catch (error) {
      providerStatus.goal = 'error:' + error.message;
      errors.push('GOAL API: ' + error.message);
    }
  } else if (!GOAL_API_KEY) providerStatus.goal = 'missing_key';

  // Fifteen-minute fixture polling uses about 96 requests/day; detailed stats
  // use a separate cached per-fixture endpoint.
  if (SPORTAPI_KEY && time-providerPollAt.sport >= 900000) {
    providerPollAt.sport = time;
    try {
      const body = await backupRequest('https://sportapi.ai/api/fixtures/date/' + date,
        { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'sportapi');
        const match = internalId ? matches.get(internalId) : null;
        if (match && isLive(match) && match.provider === 'sportapi') await analyze(match, item).catch(error => console.warn('SportAPI analiz hatası:', error.message));
      }
      providerStatus.sportapi = 'ok:' + list.length;
    } catch (error) {
      providerStatus.sportapi = 'error:' + error.message;
      errors.push('SportAPI: ' + error.message);
    }
  } else if (!SPORTAPI_KEY) providerStatus.sportapi = 'missing_key';

  return errors;
}

async function refreshFixtures() {
  const found = new Map();
  const dates = [-1, 0, 1].map(offset =>
    new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  );
  const failures = [];
  let successfulDates = 0;
  let emptyDates = 0;
  let primaryMatchCount = 0;
  providerStatus.pitchFixtures = {
    status: 'checking',
    lastAttemptAt: now(),
    successfulDates: 0,
    emptyDates: 0,
    matchCount: 0,
    error: null
  };

  for (const date of dates) {
    try {
      const data = await pitchGet(`/date/${date}?status=all`);
      const dayMatches = unwrapList(data);
      successfulDates++;
      primaryMatchCount += dayMatches.length;
      if (dayMatches.length === 0) emptyDates++;

      for (const raw of dayMatches) {
        const match = normalizeMatch(raw);
        if (match) found.set(match.id, match);
      }
    } catch (error) {
      failures.push(date + ': ' + error.message);
      console.warn('PitchAPI fikstür günü alınamadı:', date, error.message);
      // 429 means the provider asked us to back off; do not spend more calls.
      if (error.status === 429) break;
    }
  }

  // Supplement the primary feed with the two configured fallback providers.
  const backupErrors = await refreshBackupProviders();
  if (backupErrors.length) console.warn('Yedek API uyarısı:', backupErrors.join(' | '));

  // Never erase a previously loaded fixture list because every date request
  // failed (bad key, provider outage, quota, or network problem).
  providerStatus.pitchFixtures = {
    status: successfulDates === 0 ? 'error' : primaryMatchCount > 0 ? 'ok' : 'empty_response',
    lastAttemptAt: providerStatus.pitchFixtures.lastAttemptAt,
    successfulDates,
    emptyDates,
    matchCount: primaryMatchCount,
    error: failures.length ? failures.join(' | ') : null
  };

  if (successfulDates === 0) {
    const message = failures.join(' | ') || 'PitchAPI fixture requests failed.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    const error = new Error(message);
    error.status = failures.some(item => item.includes('429')) ? 429 : undefined;
    throw error;
  }

  if (primaryMatchCount === 0) {
    const message = 'PitchAPI returned HTTP success but zero fixtures for the requested UTC dates.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    console.warn('PitchAPI fikstür yanıtları boş:', JSON.stringify(providerStatus.pitchFixtures));
  }

  for (const match of found.values()) {
    if (isOver(match)) {
      finishMatch(match);
      continue;
    }

    let old = matches.get(match.id);
    if (!old) {
      const duplicate = [...matches.values()].find(candidate => {
        if (!candidate.backupOnly || !sameFixtureTeams(candidate, match)) return false;
        const a = startOf(candidate), b = startOf(match);
        return a == null || b == null || Math.abs(a - b) <= 6 * 60 * 60 * 1000;
      });
      if (duplicate) {
        const providerMatchIds = { ...(duplicate.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) };
        const providerLeagueIds = { ...(duplicate.providerLeagueIds || {}), ...(match.providerLeagueIds || {}) };
        const providerTeamIds = { ...(duplicate.providerTeamIds || {}), ...(match.providerTeamIds || {}) };
        const sources = [...new Set([...(duplicate.sources || [duplicate.provider || 'backup']), 'pitchapi'])];
        old = isLive(duplicate)
          ? { ...match, ...duplicate, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false }
          : { ...duplicate, ...match, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false };
        matches.delete(duplicate.id);
      }
    }
    const primary = {
      ...(old && isLive(old) ? old : match), id: match.id, provider: 'pitchapi',
      providerMatchId: String(match.providerMatchId || match.id),
      providerMatchIds: { ...(old?.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) },
      sources: [...new Set([...(old?.sources || []), 'pitchapi'])], backupOnly: false
    };
    matches.set(match.id, primary);
  }

  // Delete missing scheduled fixtures only after all requested dates loaded.
  // A partial provider response must not wipe matches from the app.
  if (failures.length === 0) {
    for (const [id, match] of matches) {
      const start = startOf(match);
      const expired =
        !isLive(match) &&
        start != null &&
        Date.now() - start > 5 * 60 * 60 * 1000;

      if (expired || (!found.has(id) && !isLive(match) && !match.backupOnly)) {
        matches.delete(id);
        analyses.delete(id);
      }
    }
  }

  state.fixtureAt = now();
  state.lastFixtureError = failures.length ? failures.join(' | ') : null;
  if (failures.length) {
    state.apiError = state.lastFixtureError;
  } else if (Date.now() >= state.pausedUntil) {
    state.apiError = null;
  }
}
async function refreshPreMatch() {
  const horizon = Date.now() + 24 * 60 * 60 * 1000;
  const candidates = [...matches.values()].filter(m => {
    const start = startOf(m);
    return !isOver(m) && !isLive(m) && start != null &&
      start >= Date.now() - 10 * 60 * 1000 && start <= horizon;
  });

  for (const match of candidates) {
    const cached = preMatchAnalyses.get(match.id);
    const cachedAt = Date.parse(cached?.updatedAt || '');
    const cacheWindow = cached?.available ? 6 * 60 * 60 * 1000 : 30 * 60 * 1000;
    if (Number.isFinite(cachedAt) && Date.now() - cachedAt < cacheWindow) continue;

    try {
      if (match.provider !== 'pitchapi' || match.backupOnly) continue;
      const raw = await pitchGet('/matches/' + enc(match.providerMatchIds?.pitchapi || match.providerMatchId || match.id) + '/h2h');
      const recent = Array.isArray(raw?.recent_matches)
        ? raw.recent_matches.filter(item =>
            item?.finished === true &&
            item.score_home != null &&
            item.score_away != null
          )
        : [];

      const goals = recent.map(item =>
        Number(item.score_home) + Number(item.score_away)
      ).filter(Number.isFinite);
      const count = goals.length;
      const over15 = goals.filter(value => value >= 2).length;
      const over25 = goals.filter(value => value >= 3).length;
      const bothScored = recent.filter(item =>
        Number(item.score_home) > 0 && Number(item.score_away) > 0
      ).length;
      const total = Number(raw?.total_matches || count);
      const homeWins = Number(raw?.home_wins || 0);
      const draws = Number(raw?.draws || 0);
      const awayWins = Number(raw?.away_wins || 0);

      preMatchAnalyses.set(match.id, {
        available: count > 0,
        sampleSize: count,
        totalMeetings: total,
        homeWins,
        draws,
        awayWins,
        averageGoals: count
          ? Math.round(goals.reduce((sum, value) => sum + value, 0) / count * 100) / 100
          : null,
        over15Percent: count ? Math.round(over15 / count * 1000) / 10 : null,
        over25Percent: count ? Math.round(over25 / count * 1000) / 10 : null,
        bothTeamsScoredPercent: count ? Math.round(bothScored / count * 1000) / 10 : null,
        calibrated: false,
        updatedAt: now()
      });
    } catch (error) {
      preMatchAnalyses.set(match.id, {
        available: false,
        reason: 'Geçmiş karşılaşma verisi alınamadı: ' + error.message,
        updatedAt: now()
      });
      if (error.status === 429) break;
    }
  }
}

async function refreshLive() {
  if (refreshBusy) return;

  refreshBusy = true;
  state.lastRefreshStarted = now();

  let hadError = false;

  try {
    const backupErrors = await refreshBackupProviders();
    if (backupErrors.length) console.warn('Yedek canlı veri uyarısı:', backupErrors.join(' | '));
    const checkStartedAt = Date.now();
    const activeLiveCount = [...matches.values()].filter(isLive).length;
    const perMatchLiveInterval = Math.max(
      10000,
      Math.ceil(Math.max(1, activeLiveCount) / 45 * 60000)
    );
    const candidates = [...matches.values()]
      .filter(match => {
        if (match.backupOnly) return false;
        if (!isCandidate(match)) return false;
        const lastCheck = Date.parse(match.lastProviderCheckAt || '');
        const interval = isLive(match) ? perMatchLiveInterval : 180000;
        return !Number.isFinite(lastCheck) || checkStartedAt - lastCheck >= interval;
      })
      .sort((a, b) => Number(isLive(b)) - Number(isLive(a)));

    for (const previous of candidates) {
      const alreadyLive = isLive(previous);
      const kickoff = startOf(previous);
      const kickoffPassed = kickoff !== null && kickoff <= Date.now();

      try {
        // PitchAPI'nin dokümante ettiği akış: önce maç özetinden status=started
        // teyit edilir; yalnızca başlamış maç için /live snapshot çağrılır.
        // Eski kod kickoff saati geçer geçmez /live çağırıyordu. Sağlayıcı
        // henüz maçı başlatmadıysa endpoint live:false döndürüp maçın
        // "başlamadı" durumunda takılı kalmasına neden olabiliyordu.
        let summary = null;
        let summaryStatus = previous.status;
        let confirmedStarted = alreadyLive;

        if (!alreadyLive) {
          summary = await pitchGet(`/matches/${enc(previous.id)}`);
          summaryStatus = norm(pick(
            summary?.status,
            summary?.clock?.period,
            summary?.period,
            previous.status
          ));

          const summaryMatch = {
            ...previous,
            status: summaryStatus,
            homeScore: pick(summary?.score_home, summary?.home_score,
              summary?.homeScore, previous.homeScore),
            awayScore: pick(summary?.score_away, summary?.away_score,
              summary?.awayScore, previous.awayScore)
          };

          if (isOver(summaryMatch) || DEAD.includes(summaryStatus)) {
            finishMatch({
              ...summaryMatch,
              live: false,
              updatedAt: now(),
              lastProviderCheckAt: now()
            });
            continue;
          }

          confirmedStarted = summary?.live === true ||
            LIVE.includes(summaryStatus);

          if (!confirmedStarted && !kickoffPassed) {
            matches.set(previous.id, {
              ...summaryMatch,
              live: false,
              lastProviderCheckAt: now(),
              lastProviderStatus: summaryStatus,
              lastProviderLive: summary?.live === true,
              providerStale: false
            });
            continue;
          }
          // Fikstür özeti gecikmiş olabilir. Başlangıç saati geçtiyse canlı
          // snapshot'ı da dene; gerçek live:true bilgisi varsa maçı kaçırma.
        }

        const cutoff = Date.now() - 60000;
        while (liveRequestTimestamps.length &&
          liveRequestTimestamps[0] < cutoff) {
          liveRequestTimestamps.shift();
        }
        // PitchAPI Free live snapshot limiti 60/dk; 45/dk güvenlik payı.
        if (liveRequestTimestamps.length >= 45) break;
        liveRequestTimestamps.push(Date.now());

        const live = await pitchGet(`/matches/${enc(previous.id)}/live`);
        const status = norm(pick(
          live?.status,
          live?.clock?.period,
          live?.period,
          summaryStatus,
          previous.status
        ));
        const rawMinute = pick(
          live?.clock?.minute,
          live?.minute,
          live?.elapsed,
          summary?.clock?.minute,
          previous.minute
        );
        const parsed = parseClock(rawMinute);

        const next = {
          ...(summary || {}),
          ...previous,
          status,
          live: live?.live === true || LIVE.includes(status) ||
            confirmedStarted || parsed.minute > 0,
          minute: Math.max(0, parsed.minute),
          addedMinute: Math.max(0, Number(pick(
            live?.clock?.added,
            live?.clock?.added_minute,
            live?.added,
            live?.added_minute,
            parsed.added,
            previous.addedMinute
          )) || 0),
          homeScore: pick(
            live?.score_home, live?.home_score, live?.homeScore,
            summary?.score_home, summary?.home_score, previous.homeScore
          ),
          awayScore: pick(
            live?.score_away, live?.away_score, live?.awayScore,
            summary?.score_away, summary?.away_score, previous.awayScore
          ),
          // Live snapshots already carry the match timeline. Preserve it on
          // the fixture so details remain useful even if /events is delayed.
          events: unwrapEvents(live?.events).length
            ? unwrapEvents(live.events)
            : previous.events,
          updatedAt: now(),
          lastProviderCheckAt: now(),
          providerStale: live?.stale === true,
          lastProviderStatus: status,
          lastProviderLive: live?.live === true,
          lastProviderMinute: parsed.minute
        };

        if (isOver(next)) {
          finishMatch(next);
          continue;
        }

        if (live?.stale === true) {
          // Maç özeti başladı diyorsa canlı statüyü kaybetme; son snapshot
          // kullanılabilir olsa da verinin eski olduğunu Android'e bildir.
          matches.set(previous.id, {
            ...next,
            providerStale: true
          });
          continue;
        }

        if (next.live) {
          matches.set(previous.id, next);
          try {
            await analyze(next, live);
          } catch (error) {
            hadError = true;
            state.apiError = `${previous.id}: ${error.message}`;
          }
        } else {
          matches.set(previous.id, next);
          analyses.delete(previous.id);
        }
      } catch (error) {
        hadError = true;
        state.apiError = `${previous.id}: ${error.message}`;
        matches.set(previous.id, {
          ...previous,
          lastProviderCheckAt: now()
        });
        if (error.status === 429) break;
      }
    }

    if (!hadError) {
      state.liveAt = now();
      state.lastLiveError = null;

      if (Date.now() >= state.pausedUntil) {
        state.apiError = null;
      }
    } else {
      state.lastLiveError = state.apiError;
    }
  } finally {
    refreshBusy = false;
  }
}

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) {
    return res.status(503).json({
      success: false,
      error: 'ADMIN_KEY ayarlanmamış.'
    });
  }

  if (req.get('x-api-key') !== ADMIN_KEY) {
    return res.status(401).json({
      success: false,
      error: 'Yetkisiz.'
    });
  }

  next();
}

const app = express();

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '16kb' }));

app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const rateHits = new Map();
const aiRequestWindows = new Map();

setInterval(() => rateHits.clear(), 60000).unref();

app.use((req, res, next) => {
  const count = (rateHits.get(req.ip) || 0) + 1;
  rateHits.set(req.ip, count);

  if (count > 180) {
    return res.status(429).json({
      success: false,
      error: 'Çok fazla istek; bir dakika sonra tekrar deneyin.'
    });
  }

  next();
});

function matchView(m) {
  return {
    ...m,
    analysis: analyses.get(m.id) || null,
    preMatchAnalysis: preMatchAnalyses.get(m.id) || null
  };
}

function hasUsableMarkets(analysis) {
  return Boolean(
    analysis?.firstHalf?.total?.available ||
    analysis?.firstHalf?.home?.available ||
    analysis?.firstHalf?.away?.available ||
    analysis?.secondHalf?.total?.available ||
    analysis?.secondHalf?.home?.available ||
    analysis?.secondHalf?.away?.available ||
    analysis?.remainingMatch?.available
  );
}

app.get('/health', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  const usable = liveList.filter(m =>
    hasUsableMarkets(analyses.get(m.id))
  );

  const liveRefreshOld =
    liveList.length > 0 &&
    (!state.liveAt ||
      Date.now() - Date.parse(state.liveAt) > 5 * LIVE_MS);

  res.json({
    success: true,
    status: state.apiError || liveRefreshOld
      ? 'degraded'
      : 'healthy',
    build_id: BUILD_ID,
    build_sha: process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || null,
    uptime: Math.round(process.uptime()),
    match_count: list.length,
    live_count: liveList.length,
    live_discovery: {
      candidate_count: [...matches.values()].filter(isCandidate).length,
      scheduled_candidates: [...matches.values()].filter(m => isCandidate(m) && !isLive(m)).length,
      live_candidates: [...matches.values()].filter(isLive).length,
      recently_checked: [...matches.values()].filter(m => m.lastProviderCheckAt && Date.now() - Date.parse(m.lastProviderCheckAt) < 5 * 60 * 1000).length,
      sample: [...matches.values()].filter(isCandidate).slice(0, 12).map(m => ({
        id: m.id,
        home: m.home,
        away: m.away,
        status: m.status,
        live: m.live,
        minute: m.minute,
        kickoff: m.kickoff,
        lastProviderCheckAt: m.lastProviderCheckAt || null,
        lastProviderStatus: m.lastProviderStatus || null,
        lastProviderLive: m.lastProviderLive ?? null,
        lastProviderMinute: m.lastProviderMinute ?? null,
        providerStale: m.providerStale === true
      }))
    },
    analyzed_count: analyses.size,
    usable_prediction_count: usable.length,
    prediction_history_count: predictionHistory.length,
    completed_count: completed.size,
    completed_statistics_count: resultHistory.filter(row => row.statistics && Object.keys(row.statistics).length > 0).length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    api_paused_seconds: Math.max(
      0,
      Math.ceil((state.pausedUntil - Date.now()) / 1000)
    ),
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    providers: {
      pitchapi: API_KEY ? 'configured' : 'missing_key',
      goal_api: providerStatus.goal,
      sportapi: providerStatus.sportapi,
      goal_api_stats: providerStatus.goalStats || 'not_checked',
      goal_api_stats_error: providerStatus.goalStatsError || null,
      sportapi_stats_calls_today: sportApiStatsCalls,
      goal_api_stats_calls_today: goalApiStatsCalls
    },
    persistence: persistenceMode(),
    notifications: env.FIREBASE_SERVICE_ACCOUNT_JSON
      ? 'FCM_HTTP_V1_configured'
      : 'FCM_tokens_registered_but_sending_not_configured',
    notification_device_count: notificationTokens.size,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});

app.get('/api/matches', (req, res) => {
  const list = [...matches.values()].sort(
    (a, b) => (startOf(a) || 0) - (startOf(b) || 0)
  );

  res.json({
    success: true,
    total: list.length,
    live: list.filter(isLive).length,
    matches: list.map(matchView)
  });
});

app.get('/api/matches/today', (req, res) => {
  let timeZone = String(req.query.tz || 'UTC');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  } catch {
    timeZone = 'UTC';
  }

  const localDate = value => {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || '';
    return part('year') + '-' + part('month') + '-' + part('day');
  };
  const today = localDate(Date.now());

  const list = [...matches.values()].filter(
    m => !m.kickoff || localDate(m.kickoff) === today
  );

  res.json({
    success: true,
    total: list.length,
    time_zone: timeZone,
    local_date: today,
    matches: list.map(matchView)
  });
});

app.get('/api/analysis', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .map(matchView);

  const analyzed = list.filter(m => hasUsableMarkets(m.analysis)).length;

  res.json({
    success: true,
    total: list.length,
    live_total: list.length,
    analyzed_total: analyzed,
    updated_at: state.liveAt,
    matches: list
  });
});

// Canlı maçlar: parametreli /api/matches/:id rotasından ÖNCE tanımlanmalı.
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

app.get('/api/matches/:id', (req, res) => {
  const m = matches.get(req.params.id);

  if (!m) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: matchView(m)
  });
});

app.get('/api/completed', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  const list = [...completed.values()].slice(-limit).reverse();

  res.json({
    success: true,
    total: completed.size,
    matches: list
  });
});

app.get('/api/history', (req, res) => {
  const limit = Math.min(
    500,
    Math.max(1, Number(req.query.limit) || 100)
  );

  res.json({
    success: true,
    persistence: persistenceMode(),
    predictions: predictionHistory.slice(-limit).reverse(),
    results: resultHistory.slice(-limit).reverse()
  });
});

app.get('/api/calibration', (req, res) => {
  res.json({ success: true, calibration: calibrationSummary() });
});

app.get('/api/performance', (req, res) => {
  const rows = predictionHistory.filter(r =>
    r.outcome !== null &&
    ['first_half_total', 'second_half_total'].includes(r.predictionType)
  );
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.matchId)) grouped.set(row.matchId, []);
    grouped.get(row.matchId).push(row);
  }
  const matchRows = [...grouped.values()].map(group => ({
    probability: group.reduce((sum, row) => sum + Number(row.probability || 0), 0) / group.length,
    success: group.every(row =>
      (Number(row.probability) >= 50) === Boolean(row.outcome)
    ),
    brier: group.reduce((sum, row) =>
      sum + ((Number(row.probability) / 100) - (row.outcome ? 1 : 0)) ** 2, 0
    ) / group.length
  }));

  const buckets = [0, 20, 40, 60, 80].map(from => {
    const bucket = matchRows.filter(row =>
      row.probability >= from &&
      (from === 80 ? row.probability <= 100 : row.probability < from + 20)
    );
    return {
      range: `${from}-${from + 20}`,
      count: bucket.length,
      actual_percent: bucket.length
        ? Math.round(1000 * bucket.filter(row => row.success).length / bucket.length) / 10
        : null
    };
  });

  const brier = matchRows.length
    ? matchRows.reduce((sum, row) => sum + row.brier, 0) / matchRows.length
    : null;

  res.json({
    success: true,
    count: matchRows.length,
    resolvedMarkets: rows.length,
    brier,
    buckets,
    persistence: persistenceMode()
  });
});

// Yapay zekâ servis durumunu Android uygulamasına bildirir.
function localAiReply(message, match, analysis) {
  const question = String(message || '').toLocaleLowerCase('tr-TR');
  if (!match) {
    return 'Yapay zekâ çevrimiçi servisine şu anda ulaşılamıyor. Yerel yardımcı mod yalnızca sunucuda güncel verisi bulunan seçili maçları yorumlayabilir; bir maç açıp skor, dakika ve mevcut istatistiklerini sorabilirsin.';
  }

  const stats = analysis?.statistics || {};
  const half = Number(analysis?.currentHalf || 0);
  const market = half === 1 ? analysis?.firstHalf : half === 2 ? analysis?.secondHalf : null;
  const total = market?.total;
  const home = market?.home;
  const away = market?.away;
  const statLabels = [
    ['Şut', 'shotsHome', 'shotsAway'],
    ['İsabetli şut', 'shotsOnTargetHome', 'shotsOnTargetAway'],
    ['Topa sahip olma', 'possessionHome', 'possessionAway'],
    ['Korner', 'cornersHome', 'cornersAway'],
    ['Tehlikeli atak', 'dangerousAttacksHome', 'dangerousAttacksAway'],
    ['xG', 'xgHome', 'xgAway']
  ];
  const availableStats = statLabels
    .filter(([, h, a]) => stats[h] != null || stats[a] != null)
    .map(([label, h, a]) => label + ': ev ' +
      (stats[h] == null ? '—' : stats[h]) + ' / dep ' +
      (stats[a] == null ? '—' : stats[a]))
    .slice(0, 6);
  const period = half === 1 ? 'İlk yarı' : half === 2 ? 'İkinci yarı' : 'devre arası / maç öncesi';
  const score = String(match.homeScore ?? '-') + '-' + String(match.awayScore ?? '-');
  const lines = [
    'Yapay zekâ servisine şu anda erişilemiyor; bu yanıt yerel yardımcı modda yalnızca sunucudaki gerçek maç verileriyle hazırlandı.',
    match.home + ' - ' + match.away + ' | ' + score + ' | ' +
      (match.minute ? match.minute + (match.addedMinute ? '+' + match.addedMinute : '') + '’' : match.status || 'Saat bekleniyor'),
    'Aktif dönem: ' + period + '.'
  ];
  if (availableStats.length) lines.push('İstatistikler: ' + availableStats.join('; ') + '.');
  else lines.push('Bu maç için ev/deplasman istatistikleri henüz sunucuya ulaşmadı.');
  if (total?.available) lines.push(period + ' kalan sürede gol olur: %' + total.olur + ' / olmaz: %' + total.olmaz + '.');
  if (home?.available && away?.available) {
    lines.push('Bir gol olursa takım payı: ev sahibi %' + home.olur +
      ', deplasman %' + away.olur + '. Bu yüzdeler golün hangi takımdan gelmesinin daha olası olduğunu gösterir; toplam gol olasılığı değildir.');
  }
  if (/tahmin|gol|yüzde|istatistik|baskı|xg/.test(question) && !total?.available) {
    lines.push('Gerçek istatistik oluşmadan gol yüzdesi üretmiyorum; veri geldiğinde tahmin motoru otomatik hesaplayacak.');
  }
  return lines.join('\\n');
}

app.get('/api/ai/health', (req, res) => {
  res.json({
    success: true,
    service: 'gol-pusula-backend',
    api_version: 2,
    endpoint: '/api/ai/chat',
    configured: Boolean(String(env.OPENAI_API_KEY || '').trim()),
    fallback: true,
    mode: String(env.OPENAI_API_KEY || '').trim() ? 'openai' : 'local_fallback',
    model: String(env.OPENAI_MODEL || 'gpt-6.1-terra').trim()
  });
});

app.post('/api/ai/chat', async (req, res) => {
  const message = typeof req.body?.message === 'string'
    ? req.body.message.trim()
    : '';
  const greeting = /^(selam|merhaba|slm|hello|hi|hey|günaydın|iyi akşamlar|iyi günler)[!.\s]*$/i;
  if (greeting.test(message)) {
    return res.json({
      success: true,
      answer: 'Merhaba! Gol Pusula’ya hoş geldin. ⚽ Sana maçlar, canlı istatistikler ve tahminlerin nasıl hesaplandığı konusunda yardımcı olabilirim.'
    });
  }

  const aiNow = Date.now();
  const aiWindow = aiRequestWindows.get(req.ip) || [];
  const recentAiRequests = aiWindow.filter(time => aiNow - time < 60000);
  if (recentAiRequests.length >= 20) {
    return res.status(429).json({
      success: false,
      error: 'Yapay zekâ için kısa süreli istek sınırına ulaşıldı. Biraz sonra tekrar dene.'
    });
  }
  recentAiRequests.push(aiNow);
  aiRequestWindows.set(req.ip, recentAiRequests);

  const apiKey = String(env.OPENAI_API_KEY || '').trim();
  const model = String(env.OPENAI_MODEL || 'gpt-6.1-terra').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history : [];
  const requestedMatchId = String(req.body?.matchId || '').trim();
  const selectedMatch = requestedMatchId
    ? matches.get(requestedMatchId)
    : null;
  const selectedAnalysis = requestedMatchId
    ? analyses.get(requestedMatchId)
    : null;
  const matchContext = selectedMatch ? {
    id: selectedMatch.id,
    home: selectedMatch.home,
    away: selectedMatch.away,
    league: selectedMatch.league,
    status: selectedMatch.status,
    live: isLive(selectedMatch),
    minute: selectedMatch.minute,
    addedMinute: selectedMatch.addedMinute,
    score: {
      home: selectedMatch.homeScore,
      away: selectedMatch.awayScore
    },
    providerStale: selectedMatch.providerStale === true,
    updatedAt: selectedMatch.updatedAt,
    analysis: selectedAnalysis ? {
      currentHalf: selectedAnalysis.currentHalf,
      firstHalf: selectedAnalysis.firstHalf,
      secondHalf: selectedAnalysis.secondHalf,
      statistics: selectedAnalysis.statistics,
      dataFreshness: selectedAnalysis.dataFreshness,
      updatedAt: selectedAnalysis.updatedAt
    } : null
  } : null;

  if (!message) {
    return res.status(400).json({
      success: false,
      error: 'Lütfen bir mesaj yaz.'
    });
  }
  if (message.length > 4000 || history.length > 12) {
    return res.status(413).json({
      success: false,
      error: 'Mesaj veya sohbet geçmişi izin verilen sınırı aşıyor.'
    });
  }
  if (!apiKey) {
    return res.json({
      success: true,
      mode: 'local_fallback',
      answer: localAiReply(message, selectedMatch, selectedAnalysis),
      notice: 'OpenAI anahtarı yapılandırılmadı; yerel yardımcı kullanıldı.'
    });
  }

  const input = [];
  for (const item of history) {
    if (!item || !['user', 'assistant'].includes(item.role) ||
        typeof item.content !== 'string' || !item.content.trim()) continue;
    input.push({
      role: item.role,
      content: item.content.trim().slice(0, 4000)
    });
  }
  input.push({ role: 'user', content: message });

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + apiKey,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: JSON.stringify({
        model,
        instructions:
          'Sen Gol Pusula uygulamasının Türkçe futbol yardımcısısın. ' +
          'Maç istatistiklerini ve tahmin olasılıklarını açıklarken kesin sonuç ' +
          'veya kazanç garantisi verme. Sadece aşağıda verilen sunucu verisini ' +
          'kullan; eksik istatistik, yüzde, skor veya dakika uydurma. Olasılıkları ' +
          'model çıktısı olarak açıkla, kendi başına yeni yüzde üretme. Veri eskiyse ' +
          'bunu açıkça belirt. Kullanıcı genel futbol sorusu sorarsa genel bilgi ver. ' +
          'Kısa, anlaşılır ve dürüst cevap ver.' +
          (requestedMatchId
            ? '\nSeçili maçın güncel sunucu bağlamı (JSON): ' +
              JSON.stringify(matchContext || {
                found: false,
                reason: 'Bu maç sunucunun aktif maç belleğinde bulunamadı.'
              })
            : ''),
        input,
        max_output_tokens: 700,
        store: false
      }),
      signal: AbortSignal.timeout(45000)
    });

    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const providerCode = String(data?.error?.code || '');
      const providerType = String(data?.error?.type || '');
      const requestId = response.headers.get('x-request-id') || null;

      console.error('OpenAI Responses API hatası:', JSON.stringify({
        status: response.status,
        code: providerCode,
        type: providerType,
        requestId,
        message: data?.error?.message || 'Ayrıntı yok'
      }));

      const billingCodes = new Set([
        'insufficient_quota',
        'credit_balance_exhausted',
        'organization_usage_limit_exceeded',
        'organization_spend_limit_exceeded',
        'project_spend_limit_exceeded',
        'api_key_spend_limit_exceeded'
      ]);
      const isBillingLimit =
        billingCodes.has(providerCode) || billingCodes.has(providerType);

      const reason = response.status === 429 && isBillingLimit
        ? 'OpenAI API kredi veya harcama limiti dolu.'
        : response.status === 429
          ? 'OpenAI API istek sınırına ulaşıldı.'
          : 'OpenAI API şu anda yanıt veremiyor.';
      console.warn('Yerel AI yardımcı moda geçildi:', reason);
      return res.json({
        success: true,
        mode: 'local_fallback',
        answer: localAiReply(message, selectedMatch, selectedAnalysis),
        notice: reason
      });
    }

    const answer = (data?.output || [])
      .filter(item => item.type === 'message')
      .flatMap(item => item.content || [])
      .filter(item => item.type === 'output_text' && typeof item.text === 'string')
      .map(item => item.text)
      .join('\n')
      .trim();

    if (!answer) {
      return res.status(502).json({
        success: false,
        error: 'Yapay zekâ boş yanıt döndürdü. Lütfen tekrar dene.'
      });
    }

    return res.json({ success: true, answer, mode: 'openai' });
  } catch (error) {
    console.error('Yapay zekâ isteği başarısız:', error.message);
    return res.json({
      success: true,
      mode: 'local_fallback',
      answer: localAiReply(message, selectedMatch, selectedAnalysis),
      notice: 'OpenAI bağlantısı kurulamadı; yerel yardımcı kullanıldı.'
    });
  }
});

app.post('/api/support', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = String(req.body?.subject || '').trim();
  const message = String(req.body?.message || '').trim();
  const matchId = String(req.body?.matchId || '').trim() || null;

  if (!name || !email || !subject || !message) {
    return res.status(400).json({
      success: false,
      error: 'Ad, e-posta, konu ve mesaj zorunludur.'
    });
  }
  if (!/^[A-Za-z0-9+_.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: 'Geçerli bir e-posta adresi girin.'
    });
  }
  if (name.length > 120 || email.length > 254 ||
      subject.length > 180 || message.length > 10000 ||
      (matchId && matchId.length > 128)) {
    return res.status(413).json({
      success: false,
      error: 'Destek talebi izin verilen uzunluğu aşıyor.'
    });
  }
  if (!supabaseReady) {
    return res.status(503).json({
      success: false,
      error: 'Destek sistemi henüz hazır değil. Kalıcı veritabanı bağlantısını kontrol edin.'
    });
  }

  const ticketId = crypto.randomUUID();
  try {
    await supabaseRequest('goal_radar_support_tickets', {
      method: 'POST',
      body: [{
        id: ticketId,
        name,
        email,
        subject,
        message,
        match_id: matchId,
        status: 'open',
        created_at: now()
      }],
      prefer: 'return=minimal'
    });
    return res.status(201).json({
      success: true,
      ticketId,
      message: 'Destek talebiniz alındı.'
    });
  } catch (error) {
    console.error('Destek talebi kaydedilemedi:', error.message);
    return res.status(502).json({
      success: false,
      error: 'Destek talebi şu anda kaydedilemedi.'
    });
  }
});

app.post('/api/notifications/register', (req, res) => {
  const token = String(req.body?.token || '').trim();

  if (!token || token.length < 40 || token.length > 4096) {
    return res.status(400).json({
      success: false,
      error: 'Geçersiz Firebase cihaz tokenı.'
    });
  }

  const enabled = req.body?.enabled !== false;
  notificationTokens.set(token, enabled);
  if (supabaseConfigured()) {
    supabaseRequest('goal_radar_notification_devices?on_conflict=token', {
      method: 'POST',
      body: [{ token, enabled, updated_at: now() }],
      prefer: 'resolution=merge-duplicates,return=minimal'
    }).catch(error => console.warn('Cihaz tercihi Supabase kaydı başarısız:', error.message));
  }

  res.json({
    success: true,
    registered: true,
    enabled,
    device_count: notificationTokens.size,
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'fcm_http_v1_configured' : 'pending_firebase_admin_setup'
  });
});

app.get('/api/notifications', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  res.json({
    success: true,
    total: notificationEvents.length,
    events: notificationEvents.slice(-limit).reverse(),
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'FCM HTTP v1 enabled' : 'service_account_required'
  });
});

app.post('/api/refresh', requireAdmin, async (req, res) => {
  try {
    await refreshFixtures();
    await refreshLive();

    res.json({
      success: true,
      fixtureAt: state.fixtureAt,
      liveAt: state.liveAt
    });
  } catch (error) {
    res.status(502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/debug/pitch/:id', requireAdmin, async (req, res) => {
  const id = enc(req.params.id);

  const [live, stats] = await Promise.all([
    pitchGet(`/matches/${id}/live`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    })),
    pitchGet(`/matches/${id}/stats`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    }))
  ]);

  res.json({ live, stats });
});
// ============================================
// GOL PUSULA - ANDROID API UYUMLULUK KATMANI
// Mevcut PitchAPI ve tahmin sistemini değiştirmez.
// ============================================

// Sağlık kontrolü için Android uyumluluğu
app.get('/health/sportmonks', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  res.json({
    success: true,
    status: state.apiError ? 'degraded' : 'healthy',
    provider: 'multi_provider',
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    pitchapi_stats: {
      status: providerStatus.pitchStats,
      successful_responses: providerStatus.pitchStatsOk,
      empty_responses: providerStatus.pitchStatsEmpty,
      errors: providerStatus.pitchStatsErrors
    },
    prediction_snapshot_writes: {
      successful: providerStatus.snapshotWrites,
      errors: providerStatus.snapshotWriteErrors
    },
    goal_api_status: providerStatus.goal,
    sportapi_status: providerStatus.sportapi,
    match_count: list.length,
    live_count: liveList.length,
    analyzed_count: analyses.size,
    completed_count: completed.size,
    prediction_history_count: predictionHistory.length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});

// Canlı maçlar
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

// Tek maçın analizi
async function fetchGoalLeagues() {
  if (goalLeaguesCache.at &&
      Date.now() - goalLeaguesCache.at < 24 * 60 * 60 * 1000) {
    return goalLeaguesCache.rows;
  }

  const rows = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const body = await backupRequest(
      'https://api.goal-api.com/v1/leagues?limit=100&offset=' + offset,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API league catalogue'
    );
    const pageRows = unwrapList(body);
    if (!pageRows.length) break;
    for (const row of pageRows) {
      const id = String(row.id || row.league_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    const pagination = body?.pagination || body?.data?.pagination || {};
    if (pagination.hasMore !== true || rows.length >= 1000) break;
    offset += pageRows.length;
  }

  goalLeaguesCache = { at: Date.now(), rows };
  return rows;
}

async function resolveGoalLeagueId(match) {
  const known = match.providerLeagueIds?.goal;
  if (known) return String(known);
  if (!GOAL_API_KEY || !match.league) return null;

  const cacheKey = (match.country + '|' + match.league).toLocaleLowerCase('tr-TR');
  const cached = goalLeagueLookupCache.get(cacheKey);
  if (cached && Date.now() - cached.at < (cached.id ? 24 : 6) * 60 * 60 * 1000) return cached.id;

  try {
    const rows = await fetchGoalLeagues();
    const targetName = norm(match.league);
    const targetCountry = norm(match.country);
    const exact = rows.find(row =>
      norm(row.name || row.league?.name) === targetName &&
      (!targetCountry || !row.country?.name || norm(row.country.name) === targetCountry)
    ) || rows.find(row => norm(row.name || row.league?.name) === targetName) ||
      (rows.length === 1 ? rows[0] : null);
    const id = exact?.id == null ? null : String(exact.id);
    goalLeagueLookupCache.set(cacheKey, { at: Date.now(), id });
    return id;
  } catch (error) {
    console.warn('GOAL API lig eşleştirmesi yapılamadı:', match.league, error.message);
    return null;
  }
}

function buildPitchApiTable(fixtures) {
  const teams = new Map();
  const getTeam = (id, name) => {
    const key = id ? 'id:' + id : 'name:' + teamMatchKey(name);
    if (!key || key === 'name:') return null;
    if (!teams.has(key)) {
      teams.set(key, {
        id: id ? String(id) : null,
        name: name || 'Takım',
        played: 0, wins: 0, draws: 0, losses: 0,
        goalsFor: 0, goalsAgainst: 0, points: 0, results: []
      });
    }
    return teams.get(key);
  };

  for (const raw of Array.isArray(fixtures) ? fixtures : []) {
    const match = normalizeMatch({ ...raw, __provider: 'pitchapi' });
    if (!match || match.homeScore == null || match.awayScore == null) continue;
    const home = getTeam(match.providerTeamIds?.pitchapi?.home, match.home);
    const away = getTeam(match.providerTeamIds?.pitchapi?.away, match.away);
    if (!home || !away) continue;

    home.played++;
    away.played++;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;

    let homeResult = 'D';
    let awayResult = 'D';
    if (match.homeScore > match.awayScore) {
      home.wins++; away.losses++;
      home.points += 3;
      homeResult = 'W'; awayResult = 'L';
    } else if (match.homeScore < match.awayScore) {
      away.wins++; home.losses++;
      away.points += 3;
      homeResult = 'L'; awayResult = 'W';
    } else {
      home.draws++; away.draws++;
      home.points++; away.points++;
    }
    const date = Date.parse(match.kickoff || '') || 0;
    home.results.push({ date, result: homeResult });
    away.results.push({ date, result: awayResult });
  }

  const ordered = [...teams.values()].sort((a, b) =>
    b.points - a.points ||
    (b.goalsFor - b.goalsAgainst) - (a.goalsFor - a.goalsAgainst) ||
    b.goalsFor - a.goalsFor ||
    b.wins - a.wins ||
    a.name.localeCompare(b.name)
  );

  return ordered.map((team, index) => ({
    position: index + 1,
    team: { id: team.id, name: team.name },
    overallLeaguePosition: index + 1,
    overallLeaguePlayed: team.played,
    overallLeagueWon: team.wins,
    overallLeagueDraw: team.draws,
    overallLeagueLost: team.losses,
    overallLeagueGF: team.goalsFor,
    overallLeagueGA: team.goalsAgainst,
    overallLeagueGD: team.goalsFor - team.goalsAgainst,
    overallLeaguePTS: team.points,
    points: team.points,
    played: team.played,
    formGuide: team.results
      .sort((a, b) => a.date - b.date)
      .slice(-5)
      .map(item => item.result)
      .join('')
  }));
}

async function fetchPitchApiStandings(match) {
  const leagueId = String(match.providerLeagueIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerLeagueId : '') || '');
  if (!leagueId || !API_KEY) return null;

  let season = match.season;
  if (season && typeof season === 'object') {
    season = pick(season.name, season.label, season.year, null);
  }
  const seasonCache = pitchLeagueSeasonCache.get(leagueId);
  if (!season && seasonCache && Date.now() - seasonCache.at < 24 * 60 * 60 * 1000) {
    season = seasonCache.season;
  }
  if (!season) {
    try {
      const league = unwrap(await pitchGet('/leagues/' + enc(leagueId)));
      const seasons = Array.isArray(league?.seasons) ? league.seasons : [];
      const currentSeason = seasons.find(item =>
        item?.is_current === true || item?.isCurrent === true || item?.current === true
      ) || seasons[0];
      const value = pick(
        league?.current_season,
        league?.currentSeason,
        league?.season,
        currentSeason?.season,
        currentSeason?.name,
        currentSeason?.label,
        currentSeason?.year,
        null
      );
      season = value && typeof value === 'object'
        ? pick(value.name, value.label, value.year, null)
        : value;
      if (season) pitchLeagueSeasonCache.set(leagueId, { at: Date.now(), season: String(season) });
    } catch (error) {
      console.warn('PitchAPI lig sezonu alınamadı:', leagueId, error.message);
      return null;
    }
  }
  if (!season) return null;

  const cacheKey = leagueId + ':' + String(season);
  const cached = pitchLeagueTableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.rows;

  try {
    const body = await pitchGet(
      '/leagues/' + enc(leagueId) + '/matches?season=' + enc(season)
    );
    const fixtures = unwrapList(body);
    const rows = buildPitchApiTable(fixtures);
    pitchLeagueTableCache.set(cacheKey, { at: Date.now(), rows });
    return rows.length ? rows : null;
  } catch (error) {
    console.warn('PitchAPI lig puan durumu alınamadı:', leagueId, error.message);
    return null;
  }
}

async function buildMatchDetails(match) {
  const cached = matchDetailsCache.get(match.id);
  if (cached) {
    // Live event timelines must refresh quickly; pre-match squad/table data
    // can remain cached for longer to avoid unnecessary provider requests.
    const ttl = isLive(match)
      ? 30 * 1000
      : cached.data.lineups ? 30 * 60 * 1000 : 15 * 60 * 1000;
    if (Date.now() - cached.at < ttl) return cached.data;
  }

  const pitchId = String(match.providerMatchIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerMatchId : '') || '');
  const goalId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');

  let lineups = null;
  let lineupSource = null;
  let playerStats = null;
  let events = unwrapEvents(match.events);
  if (pitchId) {
    try {
      const eventBody = await pitchGet('/matches/' + enc(pitchId) + '/events');
      const fetchedEvents = unwrapEvents(eventBody);
      // Keep incidents already present on the fixture if the events endpoint
      // responds with an empty or differently wrapped payload.
      if (fetchedEvents.length) events = fetchedEvents;
    } catch (error) {
      console.warn('PitchAPI maç olayları alınamadı:', match.id, error.message);
    }
    try {
      lineups = unwrap(await pitchGet('/matches/' + enc(pitchId) + '/lineups'));
      lineupSource = 'PitchAPI';
    } catch (error) {
      console.warn('PitchAPI ilk 11 verisi alınamadı:', match.id, error.message);
    }
    try {
      playerStats = unwrap(await pitchGet('/matches/' + enc(pitchId) + '/players'));
    } catch (error) {
      console.warn('PitchAPI oyuncu istatistikleri alınamadı:', match.id, error.message);
    }
  }

  if (!lineups && goalId && GOAL_API_KEY) {
    try {
      const body = await backupRequest(
        'https://api.goal-api.com/v1/fixtures/' + enc(goalId) + '/lineups',
        { Authorization: 'Bearer ' + GOAL_API_KEY },
        'GOAL API lineups'
      );
      lineups = unwrap(body);
      lineupSource = 'GOAL API';
    } catch (error) {
      console.warn('GOAL API ilk 11 verisi alınamadı:', match.id, error.message);
    }
  }

  let standings = null;
  let form = null;
  let standingsSource = null;
  if (GOAL_API_KEY) {
    const leagueId = await resolveGoalLeagueId(match);
    if (leagueId) {
      const leagueCache = goalLeagueDetailsCache.get(leagueId);
      if (leagueCache && Date.now() - leagueCache.at < 24 * 60 * 60 * 1000) {
        standings = leagueCache.data.standings;
        form = leagueCache.data.form;
        standingsSource = 'GOAL API (önbellek)';
      } else {
        const auth = { Authorization: 'Bearer ' + GOAL_API_KEY };
        const [tableResult, formResult] = await Promise.allSettled([
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId), auth, 'GOAL API standings'),
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId) + '/form', auth, 'GOAL API form')
        ]);
        if (tableResult.status === 'fulfilled') standings = unwrap(tableResult.value);
        if (formResult.status === 'fulfilled') form = unwrap(formResult.value);
        if (standings || form) {
          standingsSource = 'GOAL API';
          goalLeagueDetailsCache.set(leagueId, {
            at: Date.now(),
            data: { standings, form }
          });
        }
      }
    }
  }

  if (!standings) {
    const pitchTable = await fetchPitchApiStandings(match);
    if (pitchTable) {
      standings = pitchTable;
      if (!form) form = pitchTable;
      standingsSource = standingsSource
        ? standingsSource + ' + PitchAPI'
        : 'PitchAPI (hesaplanan puan durumu)';
    }
  }

  const data = {
    success: true,
    matchId: match.id,
    lineups,
    lineupSource,
    playerStats,
    events,
    standings,
    form,
    standingsSource,
    providerTeamIds: match.providerTeamIds || {},
    updatedAt: now()
  };
  matchDetailsCache.set(match.id, { at: Date.now(), data });
  return data;
}

app.get('/api/matches/:matchId/details', async (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  if (!match) {
    return res.status(404).json({ success: false, error: 'Maç bulunamadı.' });
  }
  try {
    const details = await buildMatchDetails(match);
    return res.json(details);
  } catch (error) {
    console.error('Maç detay verileri alınamadı:', id, error.message);
    return res.json({
      success: true,
      matchId: id,
      lineups: null,
      playerStats: null,
      standings: null,
      form: null,
      updatedAt: now(),
      warning: 'Bazı takım veya kadro verileri şu anda sağlayıcıdan alınamadı.'
    });
  }
});

app.get('/api/analysis/:matchId', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  const analysis = analyses.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || null,
    firstHalfPrediction: analysis?.firstHalf || null,
    remainingMatchPrediction: analysis?.remainingMatch || null,
    preMatchAnalysis: preMatchAnalyses.get(id) || null,
    updatedAt: analysis?.updatedAt || null
  });
});

// Maç istatistikleri
app.get('/api/matches/:matchId/statistics', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  const analysis = analyses.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || {},
    updatedAt: analysis?.updatedAt || null
  });
});

// Tahmin geçmişi
app.get('/api/predictions/history', (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const grouped = new Map();
  for (const row of predictionHistory) {
    if (!grouped.has(row.matchId)) grouped.set(row.matchId, {
      matchId: row.matchId, home: row.home, away: row.away,
      league: row.league, createdAt: row.createdAt, predictions: []
    });
    grouped.get(row.matchId).predictions.push(row);
  }
  const matches = [...grouped.values()]
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
    .slice(0, limit);
  res.json({
    success: true, persistence: persistenceMode(),
    total: matches.length, matches, predictions: matches
  });
});
const PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:system-ui,sans-serif;max-width:620px;margin:auto;padding:16px;background:#10151d;color:#f3f5f7}
details{border:1px solid #394352;border-radius:10px;padding:12px;margin:10px 0}
summary{cursor:pointer;font-weight:700}
.bar{height:10px;background:#bd4545;border-radius:8px;overflow:hidden;margin:6px 0 12px}
.bar i{display:block;height:100%;background:#21a366}
.green{color:#36c982}
.red{color:#ff7777}
.muted{color:#aab4c2;font-size:13px}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<p id="status">Maçlar yükleniyor…</p>
<div id="list"></div>
<script>
const esc=v=>String(v??'-').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function prediction(label,p){
  if(!p||!p.available)return '<p>'+label+': '+esc(p?.reason||'Veri bekleniyor')+'</p>';
  return '<p>'+label+': <b class="green">OLUR %'+esc(p.olur)+'</b> · <b class="red">OLMAZ %'+esc(p.olmaz)+'</b></p><div class="bar"><i style="width:'+Math.max(0,Math.min(100,Number(p.olur)||0))+'%"></i></div>';
}
async function load(){
  try{
    const r=await fetch('/api/analysis',{cache:'no-store'});
    const d=await r.json();
    const opened=new Set([...document.querySelectorAll('details[open]')].map(x=>x.id));
    document.getElementById('status').textContent=d.live_total+' canlı maç';
    document.getElementById('list').innerHTML=(d.matches||[]).map(m=>{
      const a=m.analysis||{};
      const id='m'+esc(m.id);
      return '<details id="'+id+'"><summary>'+esc(m.home)+' '+esc(m.homeScore)+' - '+esc(m.awayScore)+' '+esc(m.away)+' ('+esc(m.minute)+'’'+(m.addedMinute?'+'+esc(m.addedMinute):'')+')</summary><p>'+esc(m.league)+'</p>'+prediction('İlk yarı',a.firstHalf)+prediction('Maçın kalanında',a.remainingMatch||a.secondHalf)+'<p class="muted">'+esc(a.modelNotice||'')+'</p></details>';
    }).join('')||'<p>Şu an canlı maç yok.</p>';
    opened.forEach(id=>{
      const el=document.getElementById(id);
      if(el)el.open=true;
    });
  }catch(e){
    document.getElementById('status').textContent='Bağlantı kurulamadı; tekrar denenecek.';
  }
}
load();
setInterval(load,30000);
</script>
</body>
</html>`;

app.get(['/', '/dashboard'], (req, res) => {
  res.type('html').send(PAGE);
});

async function runLoop(task, interval, label) {
  try {
    await task();
  } catch (error) {
    state.apiError = error.message;

    if (label === 'fixtures') {
      state.lastFixtureError = error.message;
    }

    if (label === 'live') {
      state.lastLiveError = error.message;
    }

    console.error(`${label}:`, error.message);
  } finally {
    setTimeout(
      () => runLoop(task, interval, label),
      interval
    ).unref();
  }
}

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
  });

  if (!API_KEY) console.error('PitchAPI anahtarı eksik.');
  if (!GOAL_API_KEY) console.warn('GOAL_API_KEY yedek kaynağı yapılandırılmamış.');
  if (!SPORTAPI_KEY) console.warn('SPORTAPI_KEY yedek kaynağı yapılandırılmamış.');

  await restorePersistentState();
  await runLoop(refreshFixtures, FIXTURE_MS, 'fixtures');
  await runLoop(refreshLive, LIVE_MS, 'live');
  await runLoop(refreshPreMatch, PREMATCH_MS, 'prematch');
}

if (require.main === module) {
  start();
}

module.exports = {
  normalizeMatch,
  normalizeGoalApiStats,
  buildPitchApiTable,
  localAiReply,
  predictHalfMarkets,
  liveEventShareAdjustment,
  summarizeMatchStats,
  currentHalf,
  hasReliableHalfTimeBoundary,
  halfStats,
  predict,
  predictRemainingMatch,
  combineMatchStats,
  saveSnapshot,
  resolvePredictions,
  totalGoals,
  predictionHistory,
  lastSnapshot,
  refreshFixtures,
  refreshLive,
  refreshPreMatch
};
