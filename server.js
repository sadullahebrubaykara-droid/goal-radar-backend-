
'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = Number(process.env.PORT || 10000);

const PITCH_API_KEY =
  process.env.PITCH_API_KEY ||
  process.env.PITCHAPI_KEY ||
  process.env.PITCH_KEY ||
  '';

const GOAL_API_KEY =
  process.env.GOAL_API_KEY ||
  process.env.GOALAPI_KEY ||
  process.env.GOALAPI ||
  '';

const SPORT_API_KEY =
  process.env.SPORT_API_KEY ||
  process.env.SPORTAPI_KEY ||
  process.env.SPORTAPI ||
  '';

const PITCH_BASE = 'https://api.pitchapi.dev';
const GOAL_BASE =
  process.env.GOAL_API_BASE || 'https://goalapi.net/api/v1';

const FIXTURE_INTERVAL = 3 * 60 * 1000;
const LIVE_INTERVAL = 90 * 1000;
const DETAIL_INTERVAL = 2 * 60 * 1000;
const LIVE_REQUEST_GAP = 1100;
const REQUEST_TIMEOUT = 15000;
const MATCH_START_GRACE = 180 * 60 * 1000;

const matches = new Map();

const sourceStats = {
  PitchAPI: {
    successes: 0,
    errors: 0,
    lastError: null,
    lastSuccess: null,
    cooldownUntil: null
  },
  GoalAPI: {
    successes: 0,
    errors: 0,
    lastError: null,
    lastSuccess: null,
    cooldownUntil: null
  },
  SportAPI: {
    configured: Boolean(SPORT_API_KEY),
    implemented: false,
    successes: 0,
    errors: 0,
    lastError: null,
    lastSuccess: null
  }
};

let lastFixtureRefresh = null;
let lastLiveRefresh = null;
let lastRefreshError = null;
let fixtureBusy = false;
let liveBusy = false;
let liveCandidateCount = 0;
let shuttingDown = false;

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function first(...values) {
  return values.find(value =>
    value !== undefined &&
    value !== null &&
    value !== ''
  );
}

function number(value, fallback = null) {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : fallback;
  }

  const match = String(value)
    .replace(',', '.')
    .match(/-?\d+(?:\.\d+)?/);

  if (!match) return fallback;

  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function timestamp(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (typeof value === 'number') {
    return value < 1000000000000
      ? value * 1000
      : value;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function arrayFrom(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];

  for (const key of [
    'data',
    'matches',
    'fixtures',
    'livescores',
    'results',
    'response'
  ]) {
    if (Array.isArray(value[key])) return value[key];
  }

  if (value.data && typeof value.data === 'object') {
    return arrayFrom(value.data);
  }

  return [];
}

function unwrapObject(json) {
  if (!json || typeof json !== 'object') return null;

  if (json.data && !Array.isArray(json.data)) {
    return json.data;
  }

  if (json.match && typeof json.match === 'object') {
    return json.match;
  }

  return json;
}

function statusText(value) {
  if (value === null || value === undefined) return 'NS';

  const status = String(value)
    .toUpperCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if ([
    'LIVE', 'STARTED', 'IN_PLAY', 'IN-PLAY',
    'INPLAY', 'CANLI', '1H', '2H', 'HT',
    'ET', 'P', 'BT', 'FIRSTHALF',
    'SECONDHALF', 'EXTRA_TIME', 'DEVRE_ARASI',
    'ILK_YARI', 'IKINCI_YARI'
  ].includes(status)) {
    if ([
      'STARTED', 'IN_PLAY', 'IN-PLAY',
      'INPLAY', 'CANLI'
    ].includes(status)) return 'LIVE';

    if (status === 'ILK_YARI') return '1H';
    if (status === 'IKINCI_YARI') return '2H';
    if (status === 'DEVRE_ARASI') return 'HT';

    return status;
  }

  if ([
    'FT', 'AET', 'PEN', 'FINISHED',
    'ENDED', 'FULL_TIME', 'TAMAMLANDI',
    'BITTI'
  ].includes(status)) return 'FT';

  if ([
    'CANC', 'CANCELLED', 'POSTP',
    'POSTPONED', 'ABD', 'ABANDONED',
    'IPTAL'
  ].includes(status)) return 'CANCELLED';

  if ([
    'NS', 'SCHEDULED', 'NOT_STARTED',
    'TIMED', 'UPCOMING', 'BASLAMADI'
  ].includes(status)) return 'NS';

  return status || 'NS';
}

function isLiveStatus(status) {
  return [
    'LIVE', '1H', '2H', 'HT', 'ET', 'P', 'BT'
  ].includes(statusText(status));
}

function isFinished(status) {
  return statusText(status) === 'FT';
}

function extractTeams(raw) {
  const home = raw.home || raw.home_team || raw.team_home || {};
  const away = raw.away || raw.away_team || raw.team_away || {};

  return {
    home: first(
      raw.home_name,
      raw.homeTeam,
      raw.localteam_name,
      home.name,
      home.team_name,
      raw.team1
    ),
    away: first(
      raw.away_name,
      raw.awayTeam,
      raw.visitorteam_name,
      away.name,
      away.team_name,
      raw.team2
    )
  };
}

function normalizePitchMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const teams = extractTeams(raw);
  const id = first(
    raw.id,
    raw.match_id,
    raw.fixture_id,
    raw.matchId
  );

  if (!id || !teams.home || !teams.away) return null;

  const clock = raw.clock || raw.time || {};
  const score = raw.score || {};

  const status = statusText(first(
    raw.status,
    raw.status_short,
    raw.status_code,
    raw.status_group,
    raw.live === true ? 'LIVE' : null
  ));

  return {
    id: `pitch_${id}`,
    provider: 'PitchAPI',
    providerId: String(id),

    league: first(
      raw.league_name,
      raw.competition_name,
      raw.league?.name,
      raw.competition?.name,
      'Bilinmeyen Lig'
    ),

    country: first(
      raw.country_name,
      raw.country,
      raw.league?.country,
      ''
    ),

    home: String(teams.home),
    away: String(teams.away),

    homeId: first(
      raw.home_id,
      raw.home?.id,
      raw.home_team?.id
    ),

    awayId: first(
      raw.away_id,
      raw.away?.id,
      raw.away_team?.id
    ),

    kickoff: timestamp(first(
      raw.time_utc,
      raw.kickoff,
      raw.kickoff_at,
      raw.start_time,
      raw.match_timestamp,
      raw.date,
      raw.match_date
    )),

    status,

    minute: number(first(
      clock.minute,
      raw.minute,
      raw.elapsed,
      raw.time_elapsed
    )),

    addedMinute: number(first(
      clock.added,
      clock.minute_added,
      raw.minute_added,
      raw.added_time
    )),

    homeScore: number(first(
      raw.score_home,
      score.home,
      raw.home_score,
      raw.goals_home
    ), 0),

    awayScore: number(first(
      raw.score_away,
      score.away,
      raw.away_score,
      raw.goals_away
    ), 0),

    events: Array.isArray(raw.events) ? raw.events : [],

    statistics: first(
      raw.statistics,
      raw.stats,
      null
    ),

    liveConfirmed: isLiveStatus(status),
    predictions: null,
    sourceRaw: raw,
    updatedAt: Date.now()
  };
}

function normalizeGoalMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const home = first(raw.home_name, raw.home_team, raw.home);
  const away = first(raw.away_name, raw.away_team, raw.away);

  const id = first(
    raw.match_id,
    raw.id,
    raw.fixture_id
  );

  if (!id || !home || !away) return null;

  const clock = raw.clock || raw.time || {};

  const status = statusText(first(
    raw.status_group,
    raw.status,
    raw.status_text
  ));

  return {
    id: `goal_${id}`,
    provider: 'GoalAPI',
    providerId: String(id),

    league: first(
      raw.league_name,
      raw.league?.name,
      raw.league,
      'Bilinmeyen Lig'
    ),

    country: first(
      raw.country_name,
      raw.country,
      ''
    ),

    home: typeof home === 'object'
      ? first(home.name, home.team_name)
      : String(home),

    away: typeof away === 'object'
      ? first(away.name, away.team_name)
      : String(away),

    homeId: first(raw.home_id, raw.home?.id),
    awayId: first(raw.away_id, raw.away?.id),

    kickoff: timestamp(first(
      raw.match_timestamp,
      raw.kickoff,
      raw.start_time,
      raw.match_date,
      raw.date
    )),

    status,

    minute: number(first(
      clock.minute,
      raw.minute,
      raw.elapsed
    )),

    addedMinute: number(first(
      clock.added,
      raw.minute_added,
      raw.overtime
    )),

    homeScore: number(first(
      raw.home_score,
      raw.score_home
    ), 0),

    awayScore: number(first(
      raw.away_score,
      raw.score_away
    ), 0),

    events: Array.isArray(raw.events) ? raw.events : [],

    statistics: first(
      raw.stats,
      raw.statistics,
      null
    ),

    liveConfirmed: isLiveStatus(status),
    predictions: null,
    sourceRaw: raw,
    updatedAt: Date.now()
  };
}

function sameTeam(a, b) {
  const normalize = value =>
    String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase('tr')
      .replace(/[^a-z0-9]/g, '');

  return normalize(a) === normalize(b);
}

function sameFixture(a, b) {
  if (!a || !b) return false;

  if (
    sameTeam(a.home, b.home) &&
    sameTeam(a.away, b.away)
  ) {
    if (!a.kickoff || !b.kickoff) return true;

    return Math.abs(a.kickoff - b.kickoff) <
      6 * 60 * 60 * 1000;
  }

  return false;
}

function mergeMatch(incoming) {
  if (!incoming) return;

  let existing = matches.get(incoming.id);

  if (!existing) {
    existing = [...matches.values()].find(
      item => sameFixture(item, incoming)
    );
  }

  if (!existing) {
    matches.set(incoming.id, incoming);
    return;
  }

  const incomingIsLive =
    incoming.liveConfirmed || isLiveStatus(incoming.status);

  const existingIsLive =
    existing.liveConfirmed || isLiveStatus(existing.status);

  const preferred = incomingIsLive || !existingIsLive
    ? incoming
    : existing;

  const other = preferred === incoming
    ? existing
    : incoming;

  const merged = {
    ...other,
    ...preferred,

    id: existing.id,
    provider: preferred.provider,
    providerId: preferred.providerId,

    kickoff: preferred.kickoff ?? other.kickoff,
    minute: preferred.minute ?? other.minute,
    addedMinute: preferred.addedMinute ?? other.addedMinute,

    homeScore: preferred.homeScore ?? other.homeScore,
    awayScore: preferred.awayScore ?? other.awayScore,

    events: preferred.events?.length
      ? preferred.events
      : other.events,

    statistics: preferred.statistics || other.statistics,

    liveConfirmed: Boolean(
      incoming.liveConfirmed || existing.liveConfirmed
    ),

    predictions: existing.predictions || null,
    updatedAt: Date.now()
  };

  if (existing.id !== incoming.id) {
    matches.delete(existing.id);
  }

  matches.set(merged.id, merged);
}

function publicMatch(match) {
  const { sourceRaw, ...safe } = match;
  return safe;
}

function setCooldown(source, error) {
  const state = sourceStats[source];
  if (!state) return;

  let duration = 0;

  if (error.status === 429) {
    duration = error.retryAfter || 2 * 60 * 1000;
  } else if (error.status === 403) {
    duration = 15 * 60 * 1000;
  }

  if (duration > 0) {
    state.cooldownUntil = Date.now() + duration;
  }
}

async function requestJson(
  url,
  options = {},
  source = 'PitchAPI'
) {
  const state = sourceStats[source];

  if (
    state?.cooldownUntil &&
    Date.now() < state.cooldownUntil
  ) {
    const error = new Error(`${source} geçici beklemede.`);
    error.status = 429;
    throw error;
  }

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(options.headers || {})
      }
    });

    if (response.status === 429) {
      const retry = number(
        response.headers.get('retry-after'),
        120
      );

      const error = new Error(
        `${source} kota sınırı: HTTP 429`
      );

      error.status = 429;
      error.retryAfter = Math.max(30, retry) * 1000;
      setCooldown(source, error);
      throw error;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');

      const error = new Error(
        `${source} HTTP ${response.status}: ${body.slice(0, 200)}`
      );

      error.status = response.status;
      setCooldown(source, error);
      throw error;
    }

    const json = await response.json();

    if (json?.error && !json?.data) {
      throw new Error(
        `${source}: ${JSON.stringify(json.error).slice(0, 200)}`
      );
    }

    if (state) {
      state.successes++;
      state.lastSuccess = new Date().toISOString();
      state.lastError = null;
      state.cooldownUntil = null;
    }

    return json;

  } catch (error) {
    if (state) {
      state.errors++;
      state.lastError = error.message;
    }

    if (error.name === 'AbortError') {
      throw new Error(`${source} isteği zaman aşımına uğradı.`);
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

async function pitchGet(path) {
  if (!PITCH_API_KEY) {
    throw new Error('PITCH_API_KEY tanımlı değil.');
  }

  return requestJson(
    `${PITCH_BASE}${path}`,
    {
      headers: {
        'X-API-KEY': PITCH_API_KEY
      }
    },
    'PitchAPI'
  );
}

async function goalGet(action, params = {}) {
  if (!GOAL_API_KEY) {
    throw new Error('GOAL_API_KEY tanımlı değil.');
  }

  const query = new URLSearchParams({
    action,
    key: GOAL_API_KEY,
    ...Object.fromEntries(
      Object.entries(params).map(([key, value]) => [
        key,
        String(value)
      ])
    )
  });

  return requestJson(
    `${GOAL_BASE}?${query.toString()}`,
    {},
    'GoalAPI'
  );
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

async function fetchPitchFixtures() {
  const json = await pitchGet(
    `/v1/date/${todayUtc()}?status=all`
  );

  return arrayFrom(json)
    .map(normalizePitchMatch)
    .filter(Boolean);
}

async function fetchGoalFixtures() {
  const json = await goalGet('matches', {
    date: todayUtc(),
    status: 'all'
  });

  return arrayFrom(json)
    .map(normalizeGoalMatch)
    .filter(Boolean);
}

async function fetchGoalLivescores() {
  const json = await goalGet('livescores');

  return arrayFrom(json)
    .map(normalizeGoalMatch)
    .filter(Boolean);
}

async function fetchPitchLive(match) {
  const json = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.providerId)}/live`
  );

  return unwrapObject(json);
}

async function fetchPitchStats(match) {
  const json = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.providerId)}/stats`
  );

  return first(
    json?.data,
    json?.statistics,
    json?.stats,
    json
  );
}

async function fetchGoalMatchDetail(match) {
  const json = await goalGet('match', {
    id: match.providerId
  });

  return unwrapObject(json);
}

function cleanupFinishedMatches() {
  for (const [id, match] of matches) {
    if (isFinished(match.status)) {
      matches.delete(id);
    }
  }
}

async function refreshFixtures() {
  if (fixtureBusy || shuttingDown) return;

  fixtureBusy = true;

  try {
    let pitchResults = [];
    let goalResults = [];

    if (PITCH_API_KEY) {
      try {
        pitchResults = await fetchPitchFixtures();
        pitchResults.forEach(mergeMatch);
      } catch (error) {
        lastRefreshError = `PitchAPI fikstür: ${error.message}`;
        console.error(lastRefreshError);
      }
    }

    if (GOAL_API_KEY) {
      try {
        goalResults = await fetchGoalFixtures();
        goalResults.forEach(mergeMatch);
      } catch (error) {
        lastRefreshError = `GoalAPI fikstür: ${error.message}`;
        console.error(lastRefreshError);
      }
    }

    if (pitchResults.length || goalResults.length) {
      lastFixtureRefresh = Date.now();
      lastRefreshError = null;
    }

    cleanupFinishedMatches();

    console.log(
      `Fikstür yenilendi: PitchAPI ${pitchResults.length}, ` +
      `GoalAPI ${goalResults.length}, toplam ${matches.size}`
    );

  } finally {
    fixtureBusy = false;
  }
}

function isLiveCandidate(match) {
  if (!match || isFinished(match.status)) return false;

  if (isLiveStatus(match.status) || match.liveConfirmed) {
    return true;
  }

  if (!match.kickoff) return false;

  const now = Date.now();

  return (
    match.kickoff <= now + 15 * 60 * 1000 &&
    match.kickoff >= now - MATCH_START_GRACE
  );
}

function updateFromLive(match, data, provider) {
  if (!data || typeof data !== 'object') return false;

  const clock = data.clock || data.time || {};
  const score = data.score || {};

  const status = statusText(first(
    data.status,
    data.status_group,
    data.status_text,
    data.status_short,
    data.live === true ? 'LIVE' : null
  ));

  if (data.live === false && !isFinished(status)) {
    match.lastLiveCheck = Date.now();
    return false;
  }

  const oldScore =
    `${match.homeScore}-${match.awayScore}`;

  const homeScore = number(first(
    data.score_home,
    data.home_score,
    score.home,
    data.goals?.home
  ));

  const awayScore = number(first(
    data.score_away,
    data.away_score,
    score.away,
    data.goals?.away
  ));

  if (homeScore !== null) match.homeScore = homeScore;
  if (awayScore !== null) match.awayScore = awayScore;

  match.status = status;

  match.minute = number(first(
    clock.minute,
    data.minute,
    data.elapsed,
    data.time_elapsed
  ), match.minute);

  match.addedMinute = number(first(
    clock.added,
    clock.minute_added,
    data.minute_added,
    data.added_time
  ), match.addedMinute);

  if (Array.isArray(data.events)) {
    match.events = data.events;
  }

  if (data.statistics || data.stats) {
    match.statistics = data.statistics || data.stats;
  }

  match.liveConfirmed =
    data.live === true ||
    data.is_live === true ||
    isLiveStatus(status);

  match.lastLiveCheck = Date.now();
  match.liveProvider = provider;
  match.updatedAt = Date.now();

  const newScore =
    `${match.homeScore}-${match.awayScore}`;

  if (oldScore !== newScore) {
    match.lastScoreChangeAt = Date.now();
    match.scoreChanged = true;
    match.predictions = null;
  } else {
    match.scoreChanged = false;
  }

  return match.liveConfirmed || isFinished(status);
}

async function checkOneMatch(match, goalLives = []) {
  if (!isLiveCandidate(match)) return;

  await sleep(LIVE_REQUEST_GAP);

  if (
    match.provider === 'PitchAPI' &&
    PITCH_API_KEY
  ) {
    try {
      const data = await fetchPitchLive(match);

      updateFromLive(match, data, 'PitchAPI');

      if (match.liveConfirmed || isFinished(match.status)) {
        if (
          !match.lastDetailFetch ||
          Date.now() - match.lastDetailFetch > DETAIL_INTERVAL
        ) {
          try {
            const stats = await fetchPitchStats(match);

            if (stats) {
              match.statistics = stats;
              match.lastDetailFetch = Date.now();
              match.updatedAt = Date.now();
            }
          } catch (error) {
            match.lastStatsError = error.message;
          }
        }

        return;
      }

    } catch (error) {
      match.lastLiveError = error.message;
    }
  }

  if (GOAL_API_KEY) {
    const found = goalLives.find(item =>
      sameTeam(item.home, match.home) &&
      sameTeam(item.away, match.away)
    );

    if (!found) return;

    const oldScore =
      `${match.homeScore}-${match.awayScore}`;

    match.status = found.status;
    match.minute = found.minute;
    match.addedMinute = found.addedMinute;
    match.homeScore = found.homeScore;
    match.awayScore = found.awayScore;
    match.liveConfirmed = true;
    match.liveProvider = 'GoalAPI';

    if (oldScore !== `${match.homeScore}-${match.awayScore}`) {
      match.lastScoreChangeAt = Date.now();
      match.predictions = null;
    }

    match.lastLiveCheck = Date.now();

    if (
      !match.lastGoalDetailFetch ||
      Date.now() - match.lastGoalDetailFetch > DETAIL_INTERVAL
    ) {
      try {
        const detail = await fetchGoalMatchDetail(found);

        if (detail?.statistics || detail?.stats) {
          match.statistics =
            detail.statistics || detail.stats;
        }

        match.lastGoalDetailFetch = Date.now();
      } catch (error) {
        match.lastDetailError = error.message;
      }
    }
  }
}

async function refreshLiveMatches() {
  if (liveBusy || shuttingDown) return;

  liveBusy = true;

  try {
    let goalLives = [];

    if (GOAL_API_KEY) {
      try {
        goalLives = await fetchGoalLivescores();
        goalLives.forEach(mergeMatch);
      } catch (error) {
        console.error('GoalAPI canlı kontrol:', error.message);
      }
    }

    const candidates = [...matches.values()]
      .filter(isLiveCandidate);

    liveCandidateCount = candidates.length;

    for (const match of candidates) {
      if (shuttingDown) break;

      await checkOneMatch(match, goalLives);
    }

    updatePredictions();
    cleanupFinishedMatches();

    lastLiveRefresh = Date.now();

    console.log(
      `Canlı kontrol tamamlandı: ${candidates.length} aday, ` +
      `${getLiveMatches().length} canlı maç`
    );

  } finally {
    liveBusy = false;
  }
}

// -----------------------------------------------------
// ISTATISTIK OKUMA
// Türkçe ve İngilizce alan isimlerini destekler.
// -----------------------------------------------------

function normalizeStatLabel(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

function labelMatches(label, aliases) {
  const normalized = normalizeStatLabel(label);
  if (!normalized) return false;

  return aliases.some(alias => {
    const target = normalizeStatLabel(alias);

    return normalized === target ||
      normalized.includes(target) ||
      target.includes(normalized);
  });
}

function statNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (typeof value === 'object') return null;

  const parsed = number(value);
  return parsed === null ? null : parsed;
}

const STAT_ALIASES = {
  shots: [
    'totalshots', 'totalshot', 'shots',
    'shotstotal', 'total_shots',
    'toplamsutlar', 'toplamsut',
    'sutlar', 'sut', 'şutlar', 'şut',
    'toplam şut', 'toplam şutlar'
  ],

  shotsOnTarget: [
    'shotsontarget', 'shotson',
    'ontarget', 'shotsongoal',
    'targetshots', 'isabetlisutlar',
    'isabetlisut', 'hedefesutlar',
    'isabetli şutlar', 'isabetli şut',
    'kaleyegiden sutlar'
  ],

  corners: [
    'corners', 'cornerkicks',
    'corner', 'korner', 'kornerler'
  ],

  dangerousAttacks: [
    'dangerousattacks', 'dangerousattack',
    'tehlikelisaldirilar',
    'tehlikelisaldiri',
    'tehlikeli ataklar',
    'tehlikeli atak'
  ],

  possession: [
    'possession', 'ballpossession',
    'topay', 'topasahipolma',
    'topa sahip olma', 'topa sahip olma yüzdesi'
  ],

  bigChances: [
    'bigchances', 'bigchance',
    'netpozisyon', 'netpozisyonlar',
    'buyukfirsatlar', 'buyukfirsat',
    'büyük fırsatlar'
  ],

  saves: [
    'saves', 'goalkeepersaves',
    'kalecikurtaris', 'kalecikurtarislari'
  ],

  blockedShots: [
    'blockedshots', 'blockedshot',
    'engellensutlar', 'bloklanansutlar'
  ],

  shotsOffTarget: [
    'shotsofftarget', 'offtarget',
    'isabetsizsutlar', 'isabetsizsut'
  ]
};

function findStatValue(statistics, aliases) {
  if (!statistics) return null;

  const rows = [];

  function collect(value, depth = 0) {
    if (
      !value ||
      typeof value !== 'object' ||
      depth > 9
    ) return;

    if (Array.isArray(value)) {
      for (const item of value) {
        collect(item, depth + 1);
      }
      return;
    }

    rows.push(value);

    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') {
        collect(child, depth + 1);
      }
    }
  }

  collect(statistics);

  const labelKeys = [
    'key', 'title', 'name', 'type', 'label',
    'statistic', 'anahtar', 'baslik',
    'ad', 'etiket', 'stat_name'
  ];

  const homeKeys = [
    'home', 'local', 'home_value',
    'team_home', 'home_team', 'ev',
    'ev_sahibi', 'ev_takimi',
    'evde', 'homevalue'
  ];

  const awayKeys = [
    'away', 'visitor', 'away_value',
    'team_away', 'away_team', 'deplasman',
    'deplasman_takimi', 'awayvalue'
  ];

  const totalKeys = [
    'total', 'value', 'total_value',
    'count', 'toplam'
  ];

  for (const row of rows) {
    const label = first(
      ...labelKeys.map(key => row[key])
    );

    if (!labelMatches(label, aliases)) continue;

    const direct = first(
      ...totalKeys.map(key => row[key])
    );

    const directNumber = statNumber(direct);
    if (directNumber !== null) return directNumber;

    const home = statNumber(first(
      ...homeKeys.map(key => row[key])
    ));

    const away = statNumber(first(
      ...awayKeys.map(key => row[key])
    ));

    if (home !== null && away !== null) {
      return home + away;
    }

    if (home !== null) return home;
    if (away !== null) return away;
  }

  // Bazı servisler istatistikleri doğrudan nesne alanı olarak döndürür.
  function searchObject(value, depth = 0) {
    if (
      !value ||
      typeof value !== 'object' ||
      depth > 8
    ) return null;

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = searchObject(item, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }

    for (const [key, child] of Object.entries(value)) {
      if (labelMatches(key, aliases)) {
        if (child && typeof child === 'object') {
          const home = statNumber(first(
            child.home,
            child.local,
            child.ev
          ));

          const away = statNumber(first(
            child.away,
            child.visitor,
            child.deplasman
          ));

          if (home !== null && away !== null) {
            return home + away;
          }

          const total = statNumber(first(
            child.total,
            child.value,
            child.home,
            child.away,
            child.ev,
            child.deplasman
          ));

          if (total !== null) return total;
        }

        const parsed = statNumber(child);
        if (parsed !== null) return parsed;
      }

      if (child && typeof child === 'object') {
        const found = searchObject(child, depth + 1);
        if (found !== null) return found;
      }
    }

    return null;
  }

  return searchObject(statistics);
}

// -----------------------------------------------------
// TAHMIN HESAPLAMA
// -----------------------------------------------------

function calculatePredictions(match) {
  const minute = number(match.minute);
  const stats = match.statistics;
  const status = statusText(match.status);

  if (
    minute === null ||
    !stats ||
    (!isLiveStatus(status) && !match.liveConfirmed) ||
    isFinished(status)
  ) {
    return null;
  }

  const shots = findStatValue(stats, STAT_ALIASES.shots);
  const shotsOnTarget = findStatValue(
    stats,
    STAT_ALIASES.shotsOnTarget
  );

  const corners = findStatValue(
    stats,
    STAT_ALIASES.corners
  );

  const dangerous = findStatValue(
    stats,
    STAT_ALIASES.dangerousAttacks
  );

  const possession = findStatValue(
    stats,
    STAT_ALIASES.possession
  );

  const bigChances = findStatValue(
    stats,
    STAT_ALIASES.bigChances
  );

  const saves = findStatValue(
    stats,
    STAT_ALIASES.saves
  );

  const blockedShots = findStatValue(
    stats,
    STAT_ALIASES.blockedShots
  );

  const shotsOffTarget = findStatValue(
    stats,
    STAT_ALIASES.shotsOffTarget
  );

  // En az bir gerçek şut verisi bulunmalı.
  if (shots === null && shotsOnTarget === null) {
    return null;
  }

  const totalShots = Math.max(0, shots || 0);
  const onTarget = Math.max(0, shotsOnTarget || 0);
  const cornerCount = Math.max(0, corners || 0);
  const dangerousCount = Math.max(0, dangerous || 0);
  const bigChanceCount = Math.max(0, bigChances || 0);

  const elapsed = Math.max(1, minute);
  const added = Math.max(0, number(match.addedMinute, 0));

  const isFirstHalf =
    minute <= 45 &&
    !['HT', '2H', 'ET', 'P', 'BT'].includes(status);

  const firstHalfRemaining = isFirstHalf
    ? Math.max(0, 45 + added - minute)
    : 0;

  let remainingMatch;

  if (minute < 45) {
    remainingMatch = 90 - minute + added;
  } else if (minute < 90) {
    remainingMatch = 90 - minute + added;
  } else {
    remainingMatch = added;
  }

  if (status === 'HT') {
    remainingMatch = Math.max(0, 90 - minute) + added;
  }

  remainingMatch = Math.max(0, remainingMatch);

  const scoreImpact =
    Math.max(0, number(match.homeScore, 0)) +
    Math.max(0, number(match.awayScore, 0));

  // Deneysel istatistik yoğunluğu modeli.
  // Bu katsayılar doğrulanmış lig ortalamaları değildir.
  const intensity =
    totalShots * 0.055 +
    onTarget * 0.16 +
    cornerCount * 0.035 +
    dangerousCount * 0.0015 +
    bigChanceCount * 0.12 +
    scoreImpact * 0.025;

  const ratePerMinute = Math.max(
    0.0005,
    intensity / Math.max(15, elapsed)
  );

  function probabilityFor(minutes) {
    const probability =
      1 - Math.exp(
        -ratePerMinute * Math.max(0, minutes)
      );

    return Math.max(0, Math.min(1, probability));
  }

  function result(probability) {
    const yes = Math.max(
      0,
      Math.min(100, Math.round(probability * 100))
    );

    return {
      olas: yes,
      olmaz: 100 - yes,
      prediction: yes >= 50 ? 'OLUR' : 'OLMAZ'
    };
  }

  const firstHalf = result(
    probabilityFor(firstHalfRemaining)
  );

  const remaining = result(
    probabilityFor(remainingMatch)
  );

  return {
    firstHalf: {
      ...firstHalf,
      available: isFirstHalf,
      remainingMinutes: firstHalfRemaining
    },

    remainingMatch: {
      ...remaining,
      available: true,
      remainingMinutes: remainingMatch
    },

    minute,
    addedMinute: added,

    model: 'experimental-live-stats-v3',
    modelNote:
      'Canlı maç istatistiklerinden hesaplanan deneysel tahmindir; ' +
      'doğrulanmış olasılık değildir.',

    statsUsed: {
      shots: totalShots,
      shotsOnTarget: onTarget,
      corners: cornerCount,
      dangerousAttacks: dangerous,
      bigChances,
      possession,
      saves,
      blockedShots,
      shotsOffTarget
    },

    calculatedAt: new Date().toISOString()
  };
}

function updatePredictions() {
  for (const match of matches.values()) {
    if (isFinished(match.status)) {
      match.predictions = null;
      continue;
    }

    if (
      match.liveConfirmed ||
      isLiveStatus(match.status)
    ) {
      match.predictions = calculatePredictions(match);
    }
  }
}

function getActiveMatches() {
  return [...matches.values()]
    .filter(match =>
      !isFinished(match.status) &&
      statusText(match.status) !== 'CANCELLED'
    )
    .sort((a, b) => {
      if (a.liveConfirmed && !b.liveConfirmed) return -1;
      if (!a.liveConfirmed && b.liveConfirmed) return 1;

      return (a.kickoff || 0) - (b.kickoff || 0);
    });
}

function getLiveMatches() {
  return [...matches.values()]
    .filter(match =>
      match.liveConfirmed &&
      isLiveStatus(match.status) &&
      !isFinished(match.status)
    )
    .map(publicMatch);
}

// -----------------------------------------------------
// API ROUTES
// -----------------------------------------------------

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar',
    status: 'active',
    message: 'Goal Radar backend çalışıyor.',
    endpoints: [
      '/health',
      '/health/sportmonks',
      '/api/sources',
      '/api/matches',
      '/api/matches/today',
      '/api/analysis',
      '/dashboard'
    ]
  });
});

app.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    matchCount: matches.size,
    activeMatchCount: getActiveMatches().length,
    liveMatchCount: getLiveMatches().length,
    liveCandidateCount,
    lastFixtureRefresh,
    lastLiveRefresh,
    lastRefreshError,

    sources: {
      PitchAPI: Boolean(PITCH_API_KEY),
      GoalAPI: Boolean(GOAL_API_KEY),
      SportAPI: Boolean(SPORT_API_KEY)
    }
  });
});

app.get('/health/sportmonks', (req, res) => {
  res.json({
    success: true,
    message: 'Goal Radar backend aktif.',
    sources: {
      PitchAPI: Boolean(PITCH_API_KEY),
      GoalAPI: Boolean(GOAL_API_KEY),
      SportAPI: Boolean(SPORT_API_KEY)
    }
  });
});

app.get('/api/sources', (req, res) => {
  res.json({
    success: true,

    sources: {
      PitchAPI: {
        configured: Boolean(PITCH_API_KEY),
        ...sourceStats.PitchAPI
      },

      GoalAPI: {
        configured: Boolean(GOAL_API_KEY),
        ...sourceStats.GoalAPI
      },

      SportAPI: {
        ...sourceStats.SportAPI
      }
    }
  });
});

app.get('/api/matches', (req, res) => {
  updatePredictions();

  const all = getActiveMatches().map(publicMatch);

  const live = all.filter(match =>
    match.liveConfirmed &&
    isLiveStatus(match.status)
  );

  res.json({
    success: true,
    total: all.length,
    total_live: live.length,
    matches: all,
    lastUpdated: new Date().toISOString()
  });
});

app.get('/api/matches/today', (req, res) => {
  updatePredictions();

  const all = getActiveMatches().map(publicMatch);

  res.json({
    success: true,
    total: all.length,

    live: all.filter(match =>
      match.liveConfirmed &&
      isLiveStatus(match.status)
    ).length,

    matches: all
  });
});

app.get('/api/analysis', (req, res) => {
  updatePredictions();

  const live = getLiveMatches();

  res.json({
    success: true,
    total: live.length,

    matches: live.map(match => ({
      id: match.id,
      provider: match.provider,
      league: match.league,
      country: match.country,
      home: match.home,
      away: match.away,
      status: match.status,
      minute: match.minute,
      addedMinute: match.addedMinute,
      homeScore: match.homeScore,
      awayScore: match.awayScore,
      statistics: match.statistics,
      predictions: match.predictions,
      updatedAt: match.updatedAt
    }))
  });
});

app.get('/api/matches/:id', (req, res) => {
  const match = matches.get(req.params.id);

  if (!match || isFinished(match.status)) {
    return res.status(404).json({
      success: false,
      message: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: publicMatch(match)
  });
});

// -----------------------------------------------------
// DASHBOARD
// -----------------------------------------------------

app.get('/dashboard', (req, res) => {
  const liveCount = getLiveMatches().length;
  const activeCount = getActiveMatches().length;

  res.type('html').send(`
    <!DOCTYPE html>
    <html lang="tr">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Goal Radar Dashboard</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #101827;
          color: white;
          padding: 20px;
        }
        .card {
          background: #1e293b;
          padding: 18px;
          border-radius: 12px;
          margin-bottom: 12px;
        }
        a { color: #60a5fa; }
        .green { color: #4ade80; }
      </style>
    </head>
    <body>
      <h1>Goal Radar</h1>

      <div class="card">
        <h2 class="green">Backend aktif</h2>
        <p>Toplam aktif maç: ${activeCount}</p>
        <p>Doğrulanmış canlı maç: ${liveCount}</p>
        <p>Canlı aday: ${liveCandidateCount}</p>
      </div>

      <div class="card">
        <p><a href="/health">Health</a></p>
        <p><a href="/api/sources">API kaynakları</a></p>
        <p><a href="/api/matches">Maçlar</a></p>
        <p><a href="/api/analysis">Analiz</a></p>
      </div>

      <p>Son fikstür yenileme: ${lastFixtureRefresh || 'Henüz yok'}</p>
      <p>Son canlı kontrol: ${lastLiveRefresh || 'Henüz yok'}</p>
      <p>Son hata: ${lastRefreshError || 'Yok'}</p>
    </body>
    </html>
  `);
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Adres bulunamadı.'
  });
});

// -----------------------------------------------------
// BACKGROUND JOBS
// -----------------------------------------------------

async function startBackgroundJobs() {
  console.log('Goal Radar başlatılıyor...');

  await refreshFixtures();
  await refreshLiveMatches();

  const fixtureTimer = setInterval(
    refreshFixtures,
    FIXTURE_INTERVAL
  );

  const liveTimer = setInterval(
    refreshLiveMatches,
    LIVE_INTERVAL
  );

  const predictionTimer = setInterval(
    updatePredictions,
    15000
  );

  fixtureTimer.unref?.();
  liveTimer.unref?.();
  predictionTimer.unref?.();

  console.log('Goal Radar zamanlayıcıları başlatıldı.');
}

const server = app.listen(PORT, () => {
  console.log(`Goal Radar ${PORT} portunda çalışıyor.`);

  startBackgroundJobs().catch(error => {
    lastRefreshError = error.message;
    console.error('Başlatma hatası:', error);
  });
});

// -----------------------------------------------------
// SAFE SHUTDOWN
// -----------------------------------------------------

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;
  console.log(`${signal} alındı. Sunucu kapatılıyor...`);

  server.close(() => {
    console.log('Goal Radar kapatıldı.');
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', error => {
  console.error('İşlenmeyen Promise hatası:', error);
});

process.on('uncaughtException', error => {
  console.error('Beklenmeyen uygulama hatası:', error);
});
