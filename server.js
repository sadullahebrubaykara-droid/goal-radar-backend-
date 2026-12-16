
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
const LIVE_INTERVAL = 30 * 1000;
const DETAIL_INTERVAL = 60 * 1000;
const LIVE_REQUEST_GAP = 1100;
const MATCH_START_GRACE = 180 * 60 * 1000;

const matches = new Map();

const sourceStats = {
  PitchAPI: {
    successes: 0,
    errors: 0,
    lastError: null,
    lastSuccess: null
  },
  GoalAPI: {
    successes: 0,
    errors: 0,
    lastError: null,
    lastSuccess: null
  },
  SportAPI: {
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

function number(value, fallback = null) {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function first(...values) {
  return values.find(
    v => v !== undefined && v !== null && v !== ''
  );
}

function arrayFrom(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  if (Array.isArray(value?.matches)) return value.matches;
  if (Array.isArray(value?.fixtures)) return value.fixtures;
  if (Array.isArray(value?.livescores)) return value.livescores;
  if (Array.isArray(value?.results)) return value.results;
  if (Array.isArray(value?.response)) return value.response;
  return [];
}

function timestamp(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (typeof value === 'number') {
    return value < 1000000000000 ? value * 1000 : value;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function statusText(value) {
  if (value === null || value === undefined) return 'NS';

  const s = String(value).toUpperCase().trim();

  if (
    [
      'LIVE',
      'STARTED',
      'IN_PLAY',
      'IN-PLAY',
      'INPLAY',
      '1H',
      '2H',
      'HT',
      'ET',
      'P',
      'BT',
      'FIRSTHALF',
      'SECONDHALF',
      'EXTRA_TIME'
    ].includes(s)
  ) {
    if (
      ['STARTED', 'IN_PLAY', 'IN-PLAY', 'INPLAY'].includes(s)
    ) {
      return 'LIVE';
    }

    return s;
  }

  if (
    [
      'FT',
      'AET',
      'PEN',
      'FINISHED',
      'ENDED',
      'FULL_TIME'
    ].includes(s)
  ) {
    return 'FT';
  }

  if (
    [
      'CANC',
      'CANCELLED',
      'POSTP',
      'POSTPONED',
      'ABD',
      'ABANDONED'
    ].includes(s)
  ) {
    return 'CANCELLED';
  }

  if (
    [
      'NS',
      'SCHEDULED',
      'NOT_STARTED',
      'TIMED',
      'UPCOMING'
    ].includes(s)
  ) {
    return 'NS';
  }

  return s || 'NS';
}

function isLiveStatus(status) {
  return [
    'LIVE',
    '1H',
    '2H',
    'HT',
    'ET',
    'P',
    'BT'
  ].includes(statusText(status));
}

function isFinished(status) {
  return statusText(status) === 'FT';
}

function extractTeams(raw) {
  const home =
    raw.home ||
    raw.home_team ||
    raw.team_home ||
    {};

  const away =
    raw.away ||
    raw.away_team ||
    raw.team_away ||
    {};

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

  // PitchAPI fikstür saatinin doğru alanı time_utc'dir.
  const kickoff = timestamp(first(
    raw.time_utc,
    raw.kickoff,
    raw.kickoff_at,
    raw.start_time,
    raw.match_timestamp,
    raw.date,
    raw.match_date
  ));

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

    home: teams.home,
    away: teams.away,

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

    kickoff,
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
      raw.minute_added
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

    statistics:
      raw.statistics ||
      raw.stats ||
      null,

    sourceRaw: raw,
    updatedAt: Date.now()
  };
}

function normalizeGoalMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const home = first(
    raw.home_name,
    raw.home_team,
    raw.home
  );

  const away = first(
    raw.away_name,
    raw.away_team,
    raw.away
  );

  const id = first(
    raw.match_id,
    raw.id,
    raw.fixture_id
  );

  if (!id || !home || !away) return null;

  const kickoff = timestamp(first(
    raw.match_timestamp,
    raw.kickoff,
    raw.start_time,
    raw.match_date,
    raw.date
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
      : home,

    away: typeof away === 'object'
      ? first(away.name, away.team_name)
      : away,

    homeId: first(raw.home_id, raw.home?.id),
    awayId: first(raw.away_id, raw.away?.id),

    kickoff,

    status: statusText(first(
      raw.status_group,
      raw.status,
      raw.status_text
    )),

    minute: number(first(
      raw.minute,
      raw.elapsed
    )),

    addedMinute: number(first(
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

    statistics:
      raw.stats ||
      raw.statistics ||
      null,

    sourceRaw: raw,
    updatedAt: Date.now()
  };
}

function mergeMatch(incoming) {
  if (!incoming) return;

  const existing = matches.get(incoming.id);

  if (!existing) {
    matches.set(incoming.id, incoming);
    return;
  }

  const merged = {
    ...existing,
    ...incoming,

    kickoff: incoming.kickoff ?? existing.kickoff,

    minute: incoming.minute ?? existing.minute,

    addedMinute:
      incoming.addedMinute ?? existing.addedMinute,

    homeScore:
      incoming.homeScore ?? existing.homeScore,

    awayScore:
      incoming.awayScore ?? existing.awayScore,

    events:
      incoming.events?.length
        ? incoming.events
        : existing.events,

    statistics:
      incoming.statistics || existing.statistics,

    predictions: existing.predictions || null,

    liveConfirmed:
      existing.liveConfirmed || incoming.liveConfirmed || false,

    updatedAt: Date.now()
  };

  matches.set(incoming.id, merged);
}

function publicMatch(match) {
  const { sourceRaw, ...safe } = match;
  return safe;
}

async function requestJson(
  url,
  options = {},
  source = 'PitchAPI'
) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    15000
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
      const retry = Number(
        response.headers.get('retry-after') || 30
      );

      const error = new Error(
        `${source} kota sınırı: HTTP 429`
      );

      error.status = 429;
      error.retryAfter = Math.max(10, retry) * 1000;

      throw error;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');

      const error = new Error(
        `${source} HTTP ${response.status}: ${body.slice(0, 250)}`
      );

      error.status = response.status;
      throw error;
    }

    const json = await response.json();

    if (json && json.error && !json.data) {
      throw new Error(
        `${source}: ${JSON.stringify(json.error).slice(0, 250)}`
      );
    }

    sourceStats[source].successes++;
    sourceStats[source].lastSuccess =
      new Date().toISOString();

    sourceStats[source].lastError = null;

    return json;

  } catch (error) {
    sourceStats[source].errors++;
    sourceStats[source].lastError = error.message;
    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

async function pitchGet(path) {
  if (!PITCH_API_KEY) {
    throw new Error('PITCH_API_KEY tanımlı değil');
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
    throw new Error('GOAL_API_KEY tanımlı değil');
  }

  const query = new URLSearchParams({
    action,
    key: GOAL_API_KEY,

    ...Object.fromEntries(
      Object.entries(params).map(([k, v]) => [
        k,
        String(v)
      ])
    )
  });

  return requestJson(
    `${GOAL_BASE}?${query.toString()}`,
    {},
    'GoalAPI'
  );
}

function unwrapData(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json?.data?.matches)) {
    return json.data.matches;
  }
  if (Array.isArray(json?.matches)) return json.matches;
  if (Array.isArray(json?.fixtures)) return json.fixtures;
  if (Array.isArray(json?.response)) return json.response;
  if (Array.isArray(json?.data?.fixtures)) {
    return json.data.fixtures;
  }

  return [];
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

async function fetchPitchFixtures() {
  const date = todayUtc();

  const json = await pitchGet(
    `/v1/date/${date}?status=all`
  );

  return unwrapData(json)
    .map(normalizePitchMatch)
    .filter(Boolean);
}

async function fetchGoalFixtures() {
  const json = await goalGet('matches', {
    date: todayUtc(),
    status: 'all'
  });

  return unwrapData(json)
    .map(normalizeGoalMatch)
    .filter(Boolean);
}

async function fetchGoalLivescores() {
  const json = await goalGet('livescores');

  return unwrapData(json)
    .map(normalizeGoalMatch)
    .filter(Boolean);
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
        lastRefreshError =
          `PitchAPI fikstür: ${error.message}`;

        console.error(lastRefreshError);
      }
    }

    if (GOAL_API_KEY) {
      try {
        goalResults = await fetchGoalFixtures();
        goalResults.forEach(mergeMatch);

      } catch (error) {
        lastRefreshError =
          `GoalAPI fikstür: ${error.message}`;

        console.error(lastRefreshError);
      }
    }

    if (pitchResults.length || goalResults.length) {
      lastFixtureRefresh = Date.now();
      lastRefreshError = null;
    } else if (!PITCH_API_KEY && !GOAL_API_KEY) {
      lastRefreshError =
        'PitchAPI ve GoalAPI anahtarları tanımlı değil.';
    }

    const cutoff =
      Date.now() - 36 * 60 * 60 * 1000;

    for (const [id, match] of matches) {
      if (
        match.kickoff &&
        match.kickoff < cutoff &&
        isFinished(match.status)
      ) {
        matches.delete(id);
      }
    }

    console.log(
      `Fikstür yenilendi: PitchAPI ${pitchResults.length}, GoalAPI ${goalResults.length}, toplam ${matches.size}`
    );

  } finally {
    fixtureBusy = false;
  }
}

function isLiveCandidate(match) {
  if (!match || isFinished(match.status)) {
    return false;
  }

  // Saat bilgisi olmasa bile kaynak maçı canlı diyorsa kontrol et.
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

async function fetchPitchLive(match) {
  const json = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.providerId)}/live`
  );

  return json?.data || json?.match || json;
}

async function fetchPitchStats(match) {
  const json = await pitchGet(
    `/v1/matches/${encodeURIComponent(match.providerId)}/stats`
  );

  return json?.data || json?.statistics || json?.stats || json;
}

async function fetchGoalMatchDetail(match) {
  const json = await goalGet('match', {
    id: match.providerId
  });

  return json?.data || json?.match || json;
}

function updateFromLive(match, data, provider) {
  if (!data || typeof data !== 'object') {
    return false;
  }

  const clock = data.clock || data.time || {};
  const score = data.score || {};

  const status = statusText(first(
    data.status,
    data.status_group,
    data.status_text,
    data.live === true ? 'LIVE' : null
  ));

  const liveFlag =
    data.live === true ||
    data.is_live === true ||
    isLiveStatus(status);

  if (
    data.live === false &&
    !isFinished(status)
  ) {
    match.lastLiveCheck = Date.now();
    match.liveConfirmed = false;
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

  if (homeScore !== null) {
    match.homeScore = homeScore;
  }

  if (awayScore !== null) {
    match.awayScore = awayScore;
  }

  const newScore =
    `${match.homeScore}-${match.awayScore}`;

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
    match.statistics =
      data.statistics || data.stats;
  }

  match.liveConfirmed = liveFlag;
  match.lastLiveCheck = Date.now();
  match.liveProvider = provider;
  match.updatedAt = Date.now();

  if (oldScore !== newScore) {
    match.lastScoreChangeAt = Date.now();
    match.scoreChanged = true;
    match.predictions = null;
  } else {
    match.scoreChanged = false;
  }

  return liveFlag || isFinished(status);
}

function sameTeam(a, b) {
  return String(a || '').trim().toLowerCase() ===
    String(b || '').trim().toLowerCase();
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

      if (
        match.liveConfirmed ||
        isFinished(match.status)
      ) {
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

      if (error.status === 429) {
        await sleep(error.retryAfter || 30000);
      }
    }
  }

  if (GOAL_API_KEY) {
    const found = goalLives.find(item =>
      sameTeam(item.home, match.home) &&
      sameTeam(item.away, match.away)
    );

    if (found) {
      const oldScore =
        `${match.homeScore}-${match.awayScore}`;

      match.status = found.status;
      match.minute = found.minute;
      match.addedMinute = found.addedMinute;
      match.homeScore = found.homeScore;
      match.awayScore = found.awayScore;
      match.liveConfirmed = true;
      match.liveProvider = 'GoalAPI';
      match.lastLiveCheck = Date.now();
      match.updatedAt = Date.now();

      const newScore =
        `${match.homeScore}-${match.awayScore}`;

      if (oldScore !== newScore) {
        match.lastScoreChangeAt = Date.now();
        match.predictions = null;
        match.scoreChanged = true;
      }

      if (
        !match.lastDetailFetch ||
        Date.now() - match.lastDetailFetch > DETAIL_INTERVAL
      ) {
        try {
          const detail =
            await fetchGoalMatchDetail(found);

          if (Array.isArray(detail?.events)) {
            match.events = detail.events;
          }

          if (detail?.stats || detail?.statistics) {
            match.statistics =
              detail.stats || detail.statistics;
          }

          match.lastDetailFetch = Date.now();

        } catch (error) {
          match.lastDetailError = error.message;
        }
      }

    } else {
      match.lastLiveCheck = Date.now();
    }
  }
}

async function refreshLiveMatches() {
  if (liveBusy || shuttingDown) return;

  liveBusy = true;

  try {
    const candidates =
      [...matches.values()].filter(isLiveCandidate);

    liveCandidateCount = candidates.length;

    let goalLives = [];

    if (GOAL_API_KEY && candidates.length) {
      try {
        goalLives = await fetchGoalLivescores();

      } catch (error) {
        console.error(
          'GoalAPI canlı liste:',
          error.message
        );

        if (error.status === 429) {
          await sleep(error.retryAfter || 30000);
        }
      }
    }

    for (const match of candidates) {
      if (shuttingDown) break;
      await checkOneMatch(match, goalLives);
    }

    lastLiveRefresh = Date.now();

    console.log(
      `Canlı kontrol: ${liveCandidateCount} aday, ${
        [...matches.values()].filter(
          m => m.liveConfirmed && isLiveStatus(m.status)
        ).length
      } doğrulanmış canlı maç.`
    );

  } catch (error) {
    lastRefreshError =
      `Canlı kontrol: ${error.message}`;

    console.error(lastRefreshError);

  } finally {
    liveBusy = false;
  }
}

function findStatValue(obj, patterns, depth = 0) {
  if (
    !obj ||
    typeof obj !== 'object' ||
    depth > 6
  ) {
    return null;
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found =
        findStatValue(item, patterns, depth + 1);

      if (found !== null) return found;
    }

    return null;
  }

  for (const [key, value] of Object.entries(obj)) {
    const normalized =
      key.toLowerCase().replace(/[^a-z0-9]/g, '');

    if (
      patterns.some(pattern =>
        normalized.includes(pattern)
      )
    ) {
      if (
        typeof value === 'number' ||
        typeof value === 'string'
      ) {
        const parsed = number(
          String(value).replace('%', '').trim()
        );

        if (parsed !== null) return parsed;
      }

      if (value && typeof value === 'object') {
        const nested = first(
          value.home,
          value.total,
          value.value,
          value.away
        );

        const parsed = number(nested);

        if (parsed !== null) return parsed;
      }
    }
  }

  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      const found =
        findStatValue(value, patterns, depth + 1);

      if (found !== null) return found;
    }
  }

  return null;
}

function calculatePredictions(match) {
  const minute = number(match.minute);
  const stats = match.statistics;
  const status = statusText(match.status);

  if (
    minute === null ||
    !stats ||
    (!isLiveStatus(status) && !match.liveConfirmed)
  ) {
    return null;
  }

  const shots = findStatValue(
    stats,
    ['totalshots', 'shots']
  );

  const shotsOnTarget = findStatValue(
    stats,
    ['shotsontarget', 'ontarget']
  );

  const corners = findStatValue(
    stats,
    ['corners']
  );

  const dangerous = findStatValue(
    stats,
    ['dangerousattacks']
  );

  const possession = findStatValue(
    stats,
    ['possession']
  );

  // Gerçek şut verisi yoksa tahmin üretme.
  if (
    shots === null &&
    shotsOnTarget === null
  ) {
    return null;
  }

  const totalShots = Math.max(0, shots || 0);
  const onTarget = Math.max(0, shotsOnTarget || 0);
  const cornerCount = Math.max(0, corners || 0);
  const dangerousCount = Math.max(0, dangerous || 0);

  const elapsed = Math.min(
    120,
    Math.max(1, minute)
  );

  const remaining = Math.max(
    0,
    90 - elapsed
  );

  const intensity =
    totalShots * 0.055 +
    onTarget * 0.16 +
    cornerCount * 0.035 +
    dangerousCount * 0.0015;

  const scoreImpact =
    (match.homeScore || 0) +
    (match.awayScore || 0);

  const ratePerMinute = Math.max(
    0.001,
    (
      intensity +
      scoreImpact * 0.025
    ) / Math.max(15, elapsed)
  );

  const remainingMatchProbability =
    1 - Math.exp(
      -ratePerMinute * remaining
    );

  const isFirstHalf =
    minute <= 45 &&
    !['HT', '2H', 'ET', 'P'].includes(status);

  const firstHalfRemaining = isFirstHalf
    ? Math.max(0, 45 - minute)
    : 0;

  const firstHalfProbability = isFirstHalf
    ? 1 - Math.exp(
        -ratePerMinute * firstHalfRemaining
      )
    : 0;

  function result(probability) {
    const yes = Math.max(
      0,
      Math.min(100, Math.round(probability * 100))
    );

    const no = 100 - yes;

    return {
      olas: yes,
      olmaz: no,
      prediction: yes >= 50 ? 'OLUR' : 'OLMAZ'
    };
  }

  const firstHalf = result(
    firstHalfProbability
  );

  const remainingMatch = result(
    remainingMatchProbability
  );

  return {
    firstHalf: {
      ...firstHalf,
      available: isFirstHalf,
      remainingMinutes: firstHalfRemaining
    },

    remainingMatch: {
      ...remainingMatch,
      available: true,
      remainingMinutes: remaining
    },

    minute,
    addedMinute: match.addedMinute || 0,

    model: 'statistics-based-v1',

    statsUsed: {
      shots: totalShots,
      shotsOnTarget: onTarget,
      corners: cornerCount,
      dangerousAttacks: dangerousCount,
      possession
    },

    calculatedAt: new Date().toISOString()
  };
}

function updatePredictions() {
  for (const match of matches.values()) {
    if (
      match.liveConfirmed &&
      isLiveStatus(match.status)
    ) {
      match.predictions =
        calculatePredictions(match);
    } else if (isFinished(match.status)) {
      match.predictions = null;
    }
  }
}

function getActiveMatches() {
  return [...matches.values()]
    .filter(match => !isFinished(match.status))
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
      isLiveStatus(match.status)
    )
    .map(publicMatch);
}

app.get('/', (req, res) => {
  res.json({
    name: 'Goal Radar',
    status: 'active',
    message: 'Goal Radar backend çalışıyor.',
    endpoints: [
      '/health',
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

    activeMatchCount:
      getActiveMatches().length,

    liveMatchCount:
      getLiveMatches().length,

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
        configured: Boolean(SPORT_API_KEY),
        ...sourceStats.SportAPI
      }
    }
  });
});

app.get('/api/matches', (req, res) => {
  updatePredictions();

  const all = getActiveMatches()
    .map(publicMatch);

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

  const all = getActiveMatches()
    .map(publicMatch);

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

  if (!match) {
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
    10000
  );

  fixtureTimer.unref?.();
  liveTimer.unref?.();
  predictionTimer.unref?.();

  console.log('Goal Radar zamanlayıcıları başlatıldı.');
}

const server = app.listen(PORT, () => {
  console.log(
    `Goal Radar ${PORT} portunda çalışıyor.`
  );

  startBackgroundJobs().catch(error => {
    lastRefreshError = error.message;
    console.error('Başlatma hatası:', error);
  });
});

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
