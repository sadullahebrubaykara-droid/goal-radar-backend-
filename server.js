
"use strict";

/*
 * GOAL RADAR / GOL PUSULA
 * Complete backend - PitchAPI integration
 *
 * Node.js 18+
 * Dependencies: express, cors, dotenv
 *
 * Primary: PitchAPI
 * Secondary: GoalAPI (configuration required)
 * Fallback: SportAPI (configuration required)
 */

require("dotenv").config();

const express = require("express");
const cors = require("cors");

const app = express();

app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// ==================================================
// CONFIGURATION
// ==================================================

const PORT = Number(process.env.PORT || 10000);

const CONFIG = {
  pitchApi: {
    baseUrl: "https://api.pitchapi.dev",
    key: process.env.PITCHAPI_API_KEY || ""
  },

  goalApi: {
    baseUrl: process.env.GOAL_API_URL || "",
    key: process.env.GOAL_API_KEY || ""
  },

  sportApi: {
    baseUrl: process.env.SPORTAPI_URL || "",
    key: process.env.SPORTAPI_KEY || ""
  },

  fixtureRefreshMs: Math.max(
    120000,
    Number(process.env.FIXTURE_REFRESH_MS || 300000)
  ),

  liveRefreshMs: Math.max(
    30000,
    Number(process.env.LIVE_REFRESH_MS || 60000)
  ),

  requestTimeoutMs: Math.max(
    5000,
    Number(process.env.REQUEST_TIMEOUT_MS || 15000)
  ),

  maxLiveRequestsPerCycle: Math.max(
    1,
    Number(process.env.MAX_LIVE_REQUESTS || 2)
  ),

  maxStoredMatches: Math.max(
    100,
    Number(process.env.MAX_STORED_MATCHES || 5000)
  )
};

// ==================================================
// APPLICATION STATE
// ==================================================

const matches = new Map();

const sourceHealth = {
  pitchapi: {
    successes: 0,
    errors: 0,
    rateLimitedUntil: 0,
    lastError: null,
    lastSuccess: null
  },

  goalapi: {
    successes: 0,
    errors: 0,
    rateLimitedUntil: 0,
    lastError: null,
    lastSuccess: null
  },

  sportapi: {
    successes: 0,
    errors: 0,
    rateLimitedUntil: 0,
    lastError: null,
    lastSuccess: null
  }
};

let lastFixtureRefresh = 0;
let lastLiveRefresh = 0;
let refreshRunning = false;
let liveCursor = 0;
let lastRefreshError = null;
let lastFixtureError = null;

// ==================================================
// GENERAL HELPERS
// ==================================================

function now() {
  return Date.now();
}

function isoNow() {
  return new Date().toISOString();
}

function safeNumber(value, fallback = null) {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return fallback;
  }

  if (typeof value === "object") {
    if (value.value !== undefined) {
      return safeNumber(value.value, fallback);
    }

    return fallback;
  }

  const cleaned = String(value)
    .replace(/%/g, "")
    .replace(/,/g, ".")
    .trim();

  const parsed = Number(cleaned);

  return Number.isFinite(parsed) ? parsed : fallback;
}

function safeText(value, fallback = "") {
  if (value === null || value === undefined) {
    return fallback;
  }

  return String(value).trim() || fallback;
}

function firstDefined(...values) {
  for (const value of values) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      return value;
    }
  }

  return null;
}

function unwrapData(json) {
  if (!json || typeof json !== "object") {
    return null;
  }

  return json.data ?? json;
}

function getMatchesArray(json) {
  const data = unwrapData(json);

  if (Array.isArray(data)) {
    return data;
  }

  if (Array.isArray(data?.matches)) {
    return data.matches;
  }

  if (Array.isArray(data?.fixtures)) {
    return data.fixtures;
  }

  if (Array.isArray(data?.items)) {
    return data.items;
  }

  if (Array.isArray(json?.matches)) {
    return json.matches;
  }

  return [];
}

function getTeamName(team) {
  if (typeof team === "string") {
    return team;
  }

  return safeText(
    firstDefined(
      team?.name,
      team?.display_name,
      team?.short_name,
      team?.team_name
    ),
    "Bilinmiyor"
  );
}

function getStatus(raw) {
  const value = safeText(
    firstDefined(
      raw?.status,
      raw?.state,
      raw?.match_status
    ),
    "unknown"
  ).toLowerCase();

  if (
    [
      "finished",
      "ft",
      "full_time",
      "ended",
      "complete"
    ].includes(value)
  ) {
    return "FT";
  }

  if (
    [
      "half_time",
      "halftime",
      "ht",
      "break"
    ].includes(value)
  ) {
    return "HT";
  }

  if (
    [
      "not_started",
      "scheduled",
      "upcoming",
      "ns"
    ].includes(value)
  ) {
    return "NS";
  }

  if (
    [
      "live",
      "in_play",
      "started",
      "1h",
      "2h",
      "et",
      "penalties"
    ].includes(value)
  ) {
    return "LIVE";
  }

  return value.toUpperCase();
}

function getMinute(raw) {
  const direct = firstDefined(
    raw?.minute,
    raw?.clock?.minute,
    raw?.time?.minute,
    raw?.elapsed
  );

  if (typeof direct === "number") {
    return direct;
  }

  if (typeof direct === "string") {
    const parsed = direct.match(/\d+/);

    if (parsed) {
      return Number(parsed[0]);
    }
  }

  return null;
}

function getExtraMinute(raw) {
  return safeNumber(
    firstDefined(
      raw?.clock?.added,
      raw?.clock?.added_time,
      raw?.extra_minute,
      raw?.minute_added,
      raw?.added_time
    ),
    0
  );
}

function getPeriod(raw) {
  return safeText(
    firstDefined(
      raw?.clock?.period,
      raw?.period
    ),
    ""
  );
}

function isLiveStatus(status) {
  return ["LIVE", "HT"].includes(status);
}

function isFinishedStatus(status) {
  return [
    "FT",
    "AET",
    "PEN",
    "CANCELLED",
    "POSTPONED",
    "ABANDONED"
  ].includes(status);
}

// ==================================================
// HTTP REQUEST HELPER
// ==================================================

async function requestJson(
  url,
  options = {},
  source = "pitchapi"
) {
  const health = sourceHealth[source];

  if (
    health &&
    health.rateLimitedUntil > now()
  ) {
    throw new Error(
      source.toUpperCase() + " rate limit bekleniyor."
    );
  }

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    CONFIG.requestTimeoutMs
  );

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,

      headers: {
        Accept: "application/json",
        ...(options.headers || {})
      }
    });

    if (response.status === 429) {
      const retryAfter = safeNumber(
        response.headers.get("retry-after"),
        60
      );

      if (health) {
        health.rateLimitedUntil =
          now() + Math.max(10, retryAfter) * 1000;
      }

      throw new Error(
        source.toUpperCase() + " HTTP 429"
      );
    }

    if (!response.ok) {
      throw new Error(
        source.toUpperCase() +
        " HTTP " +
        response.status
      );
    }

    const json = await response.json();

    if (json?.error) {
      throw new Error(
        safeText(
          json.error.message,
          "API hata cevabı"
        )
      );
    }

    if (health) {
      health.successes++;
      health.lastSuccess = isoNow();
      health.lastError = null;
    }

    return json;

  } catch (error) {
    if (health) {
      health.errors++;
      health.lastError = error.message;
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

// ==================================================
// PITCHAPI
// ==================================================

function pitchHeaders() {
  return {
    "X-API-KEY": CONFIG.pitchApi.key
  };
}

function pitchUrl(path) {
  return (
    CONFIG.pitchApi.baseUrl +
    path
  );
}

async function fetchPitchFixtures(date) {
  if (!CONFIG.pitchApi.key) {
    throw new Error(
      "PITCHAPI_API_KEY tanımlı değil."
    );
  }

  const url = pitchUrl(
    "/v1/date/" +
    encodeURIComponent(date) +
    "?status=all"
  );

  const json = await requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );

  return getMatchesArray(json);
}

async function fetchPitchLive(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/live"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

async function fetchPitchStats(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/stats"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

async function fetchPitchEvents(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/events"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

async function fetchPitchShots(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/shots"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

async function fetchPitchPlayers(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/players"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

async function fetchPitchH2H(matchId) {
  const url = pitchUrl(
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/h2h"
  );

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

// ==================================================
// MATCH NORMALIZATION
// ==================================================

function normalizePitchMatch(raw) {
  const home = getTeamName(
    firstDefined(
      raw?.home_team,
      raw?.home,
      raw?.teams?.home
    )
  );

  const away = getTeamName(
    firstDefined(
      raw?.away_team,
      raw?.away,
      raw?.teams?.away
    )
  );

  const sourceId = safeText(raw?.id);

  if (
    !sourceId ||
    home === "Bilinmiyor" ||
    away === "Bilinmiyor"
  ) {
    return null;
  }

  return {
    id: "pitchapi:" + sourceId,
    sourceId,
    source: "pitchapi",

    home,
    away,

    homeTeamId: firstDefined(
      raw?.home_team?.id,
      raw?.home?.id,
      raw?.teams?.home?.id
    ),

    awayTeamId: firstDefined(
      raw?.away_team?.id,
      raw?.away?.id,
      raw?.teams?.away?.id
    ),

    league: safeText(
      firstDefined(
        raw?.league?.name,
        raw?.competition?.name
      ),
      "Bilinmeyen Lig"
    ),

    country: safeText(
      firstDefined(
        raw?.league?.country,
        raw?.country
      ),
      ""
    ),

    kickoff: firstDefined(
      raw?.time_utc,
      raw?.kickoff,
      raw?.date
    ),

    status: getStatus(raw),
    minute: getMinute(raw),
    extraMinute: getExtraMinute(raw),
    period: getPeriod(raw),

    homeScore: safeNumber(
      firstDefined(
        raw?.score_home,
        raw?.home_score,
        raw?.scores?.home
      )
    ),

    awayScore: safeNumber(
      firstDefined(
        raw?.score_away,
        raw?.away_score,
        raw?.scores?.away
      )
    ),

    stats: null,
    events: [],
    shots: null,
    players: null,
    h2h: null,

    firstHalfPrediction: null,
    remainingMatchPrediction: null,

    goalDetected: false,
    lastGoalSignature: null,
    lastGoalAt: null,

    live: false,
    stale: false,

    liveDataUpdatedAt: null,
    updatedAt: isoNow()
  };
}

// ==================================================
// FIXTURE DATE HELPERS
// ==================================================

function utcDateOffset(offset) {
  const date = new Date();

  date.setUTCDate(
    date.getUTCDate() + offset
  );

  return date.toISOString().slice(0, 10);
}

// ==================================================
// MERGE MATCHES
// ==================================================

function mergeMatch(incoming) {
  if (!incoming) return;

  const existing = matches.get(incoming.id);

  if (!existing) {
    matches.set(incoming.id, incoming);
    return;
  }

  const merged = {
    ...existing,
    ...incoming
  };

  if (
    existing.liveDataUpdatedAt &&
    !incoming.liveDataUpdatedAt
  ) {
    merged.stats = existing.stats;
    merged.events = existing.events;
    merged.shots = existing.shots;
    merged.players = existing.players;
    merged.h2h = existing.h2h;

    merged.minute = existing.minute;
    merged.extraMinute = existing.extraMinute;
    merged.period = existing.period;
    merged.homeScore = existing.homeScore;
    merged.awayScore = existing.awayScore;
    merged.status = existing.status;
    merged.live = existing.live;

    merged.firstHalfPrediction =
      existing.firstHalfPrediction;

    merged.remainingMatchPrediction =
      existing.remainingMatchPrediction;

    merged.lastGoalSignature =
      existing.lastGoalSignature;

    merged.lastGoalAt = existing.lastGoalAt;

    merged.liveDataUpdatedAt =
      existing.liveDataUpdatedAt;
  }

  matches.set(incoming.id, merged);
}

// ==================================================
// STATISTICS EXTRACTION
// ==================================================

function normalizeStatKey(value) {
  return safeText(value, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function parseStatValue(stat) {
  if (
    stat === null ||
    stat === undefined
  ) {
    return null;
  }

  if (typeof stat === "number") {
    return stat;
  }

  if (typeof stat === "string") {
    return safeNumber(stat);
  }

  if (typeof stat === "object") {
    if (stat.type === "boolean") {
      return null;
    }

    if (stat.value !== undefined) {
      return safeNumber(stat.value);
    }

    if (stat.display_value !== undefined) {
      return safeNumber(stat.display_value);
    }

    if (stat.total !== undefined) {
      return safeNumber(stat.total);
    }
  }

  return null;
}

function walkObjects(value, output = []) {
  if (!value || typeof value !== "object") {
    return output;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      walkObjects(item, output);
    }

    return output;
  }

  output.push(value);

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      walkObjects(child, output);
    }
  }

  return output;
}

function findStat(objects, aliases) {
  const normalizedAliases = aliases.map(
    normalizeStatKey
  );

  for (const object of objects) {
    if (!object || typeof object !== "object") {
      continue;
    }

    const key = normalizeStatKey(
      firstDefined(
        object.key,
        object.name,
        object.type,
        object.stat_name
      )
    );

    if (
      normalizedAliases.includes(key)
    ) {
      const value = parseStatValue(object);

      if (value !== null) {
        return value;
      }
    }

    for (const [field, value] of Object.entries(object)) {
      if (
        normalizedAliases.includes(
          normalizeStatKey(field)
        )
      ) {
        const parsed = parseStatValue(value);

        if (parsed !== null) {
          return parsed;
        }
      }
    }
  }

  return null;
}

function findSideObjects(raw, side) {
  const data = unwrapData(raw);

  if (!data) return [];

  const candidates = [
    data?.[side],
    data?.[side + "_team"],
    data?.teams?.[side],
    data?.statistics?.[side],
    data?.stats?.[side],
    data?.team_stats?.[side]
  ];

  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object") {
      return walkObjects(candidate);
    }
  }

  return walkObjects(data);
}

function extractTeamStats(raw, side) {
  const objects = findSideObjects(raw, side);

  return {
    shots: findStat(objects, [
      "shots",
      "total_shots",
      "totalShots"
    ]),

    shotsOnTarget: findStat(objects, [
      "shots_on_target",
      "shotsOnTarget",
      "on_target"
    ]),

    shotsOffTarget: findStat(objects, [
      "shots_off_target",
      "shotsOffTarget",
      "off_target"
    ]),

    corners: findStat(objects, [
      "corners",
      "corner_kicks",
      "cornerKicks"
    ]),

    attacks: findStat(objects, [
      "attacks",
      "total_attacks",
      "totalAttacks"
    ]),

    dangerousAttacks: findStat(objects, [
      "dangerous_attacks",
      "dangerousAttacks"
    ]),

    possession: findStat(objects, [
      "possession",
      "possession_percentage",
      "ball_possession"
    ]),

    passes: findStat(objects, [
      "passes",
      "total_passes"
    ]),

    fouls: findStat(objects, [
      "fouls",
      "total_fouls"
    ]),

    yellowCards: findStat(objects, [
      "yellow_cards",
      "yellowCards"
    ]),

    redCards: findStat(objects, [
      "red_cards",
      "redCards"
    ])
  };
}

function extractStats(raw) {
  const home = extractTeamStats(raw, "home");
  const away = extractTeamStats(raw, "away");

  const total = (key) => {
    if (
      home[key] === null &&
      away[key] === null
    ) {
      return null;
    }

    return (
      (home[key] || 0) +
      (away[key] || 0)
    );
  };

  return {
    home,
    away,

    totalShots: total("shots"),
    totalShotsOnTarget: total("shotsOnTarget"),
    totalCorners: total("corners"),
    totalAttacks: total("attacks"),
    totalDangerousAttacks: total("dangerousAttacks"),

    updatedAt: isoNow()
  };
}

function hasUsefulStats(stats) {
  if (!stats) return false;

  const values = [
    stats.totalShots,
    stats.totalShotsOnTarget,
    stats.totalCorners,
    stats.totalDangerousAttacks
  ];

  return values.filter(
    value => Number.isFinite(value)
  ).length >= 2;
}

// ==================================================
// EVENT EXTRACTION
// ==================================================

function extractEvents(raw) {
  const data = unwrapData(raw);

  const events =
    data?.events ??
    data?.match_events ??
    raw?.events ??
    [];

  if (!Array.isArray(events)) {
    return [];
  }

  return events.map((event, index) => ({
    id: safeText(
      firstDefined(
        event?.id,
        event?.event_id
      ),
      [
        event?.event_type,
        event?.minute,
        event?.player?.id,
        index
      ].join("_")
    ),

    type: safeText(
      firstDefined(
        event?.type,
        event?.event_type
      ),
      "unknown"
    ).toLowerCase(),

    minute: safeNumber(
      firstDefined(
        event?.minute,
        event?.time?.minute,
        event?.elapsed
      )
    ),

    addedMinute: safeNumber(
      firstDefined(
        event?.minute_added,
        event?.added_minute
      ),
      0
    ),

    period: safeText(
      event?.period,
      ""
    ),

    teamId: safeText(
      event?.team_id,
      ""
    ),

    team: safeText(
      firstDefined(
        event?.team?.name,
        event?.team_name,
        event?.team
      ),
      ""
    ),

    player: safeText(
      firstDefined(
        event?.player?.name,
        event?.player_name
      ),
      ""
    ),

    playerId: safeText(
      event?.player?.id,
      ""
    ),

    subInPlayer: safeText(
      event?.sub_in_player?.name,
      ""
    ),

    scoreHome: safeNumber(
      event?.score_home
    ),

    scoreAway: safeNumber(
      event?.score_away
    ),

    ownGoal: event?.is_own_goal === true,
    penalty: event?.is_penalty === true
  })).sort((a, b) => {
    return (
      (a.minute || 0) -
      (b.minute || 0)
    );
  });
}

function getGoalSignature(match, events) {
  const goals = events.filter(event => {
    return (
      event.type.includes("goal") ||
      event.type === "score"
    );
  });

  if (goals.length > 0) {
    return goals.map(goal => {
      return [
        goal.id,
        goal.minute,
        goal.teamId,
        goal.player,
        goal.scoreHome,
        goal.scoreAway
      ].join(":");
    }).join("|");
  }

  return (
    String(match.homeScore) +
    "-" +
    String(match.awayScore)
  );
}

// ==================================================
// LIVE SNAPSHOT NORMALIZATION
// ==================================================

function normalizeLiveSnapshot(raw, match) {
  const data = unwrapData(raw);

  if (
    !data ||
    typeof data !== "object"
  ) {
    return null;
  }

  const homeScore = safeNumber(
    data.score_home,
    match.homeScore
  );

  const awayScore = safeNumber(
    data.score_away,
    match.awayScore
  );

  const status = getStatus(data);

  return {
    status:
      status === "UNKNOWN"
        ? match.status
        : status,

    live:
      typeof data.live === "boolean"
        ? data.live
        : isLiveStatus(status),

    minute:
      safeNumber(
        data.clock?.minute,
        getMinute(data)
      ),

    extraMinute:
      safeNumber(
        data.clock?.added,
        getExtraMinute(data)
      ),

    period: getPeriod(data),

    homeScore,
    awayScore,

    stale: data.stale === true,

    fetchedAt: data.fetched_at || null,
    ageSeconds: safeNumber(data.age_seconds)
  };
}

// ==================================================
// MATCH TIME CALCULATION
// ==================================================

function getElapsedMinute(match) {
  const minute = safeNumber(match.minute, 0);
  const extra = safeNumber(match.extraMinute, 0);

  return minute + extra;
}

function getRemainingFirstHalf(match) {
  if (
    match.status === "HT" ||
    isFinishedStatus(match.status)
  ) {
    return 0;
  }

  if (match.period === "2H") {
    return 0;
  }

  return Math.max(
    0,
    45 - getElapsedMinute(match)
  );
}

function getRemainingMatch(match) {
  if (isFinishedStatus(match.status)) {
    return 0;
  }

  if (match.status === "HT") {
    return 45;
  }

  return Math.max(
    0,
    90 - getElapsedMinute(match)
  );
}

// ==================================================
// PREDICTION ENGINE
// ==================================================

function clamp(value, min, max) {
  return Math.max(
    min,
    Math.min(max, value)
  );
}

function calculateAttackPressure(stats) {
  if (!hasUsefulStats(stats)) {
    return null;
  }

  const shots = safeNumber(
    stats.totalShots,
    0
  );

  const onTarget = safeNumber(
    stats.totalShotsOnTarget,
    0
  );

  const corners = safeNumber(
    stats.totalCorners,
    0
  );

  const dangerous = safeNumber(
    stats.totalDangerousAttacks,
    0
  );

  const pressure =
    shots * 1.2 +
    onTarget * 3.0 +
    corners * 1.1 +
    dangerous * 0.12;

  return clamp(pressure, 0, 100);
}

function calculateGoalProbability(
  match,
  remainingMinutes
) {
  if (
    remainingMinutes <= 0 ||
    !match.stats ||
    !hasUsefulStats(match.stats)
  ) {
    return null;
  }

  const pressure = calculateAttackPressure(
    match.stats
  );

  if (pressure === null) {
    return null;
  }

  const elapsed = Math.max(
    1,
    getElapsedMinute(match)
  );

  const pressureRate = pressure / elapsed;

  const baseIntensity =
    0.006 +
    pressureRate * 0.018;

  const intensity = clamp(
    baseIntensity,
    0.001,
    0.08
  );

  const probability =
    1 - Math.exp(
      -intensity * remainingMinutes
    );

  return Math.round(
    clamp(probability * 100, 1, 99)
  );
}

function makePrediction(probability) {
  if (probability === null) {
    return null;
  }

  const olur = clamp(
    probability,
    0,
    100
  );

  return {
    olur,
    olmaz: 100 - olur,
    status: "available",
    updatedAt: isoNow(),
    model: "heuristic_v1"
  };
}

function updatePredictions(match) {
  if (isFinishedStatus(match.status)) {
    match.firstHalfPrediction =
      makePrediction(0);

    match.remainingMatchPrediction =
      makePrediction(0);

    return;
  }

  if (match.status === "NS") {
    match.firstHalfPrediction = null;
    match.remainingMatchPrediction = null;
    return;
  }

  const firstHalfMinutes =
    getRemainingFirstHalf(match);

  const matchMinutes =
    getRemainingMatch(match);

  if (
    match.status === "HT" ||
    match.period === "2H"
  ) {
    match.firstHalfPrediction =
      makePrediction(0);
  } else {
    match.firstHalfPrediction =
      makePrediction(
        calculateGoalProbability(
          match,
          firstHalfMinutes
        )
      );
  }

  match.remainingMatchPrediction =
    makePrediction(
      calculateGoalProbability(
        match,
        matchMinutes
      )
    );
}

// ==================================================
// GOAL DETECTION
// ==================================================

function applyLiveUpdate(match, snapshot) {
  if (!snapshot) return;

  const previousHome = safeNumber(
    match.homeScore,
    0
  );

  const previousAway = safeNumber(
    match.awayScore,
    0
  );

  const nextHome = safeNumber(
    snapshot.homeScore,
    previousHome
  );

  const nextAway = safeNumber(
    snapshot.awayScore,
    previousAway
  );

  const scoreChanged =
    nextHome !== previousHome ||
    nextAway !== previousAway;

  match.status = snapshot.status;
  match.live = snapshot.live;

  match.minute = snapshot.minute;
  match.extraMinute = snapshot.extraMinute;
  match.period = snapshot.period;

  match.homeScore = nextHome;
  match.awayScore = nextAway;

  match.stale = snapshot.stale;

  match.fetchedAt = snapshot.fetchedAt;
  match.ageSeconds = snapshot.ageSeconds;

  match.liveDataUpdatedAt = isoNow();
  match.updatedAt = isoNow();

  if (scoreChanged) {
    match.goalDetected = true;
    match.lastGoalAt = isoNow();
  }

  updatePredictions(match);
}

// ==================================================
// LIVE MATCH UPDATING
// ==================================================

async function updateOneLiveMatch(match) {
  if (
    !match ||
    !isLiveStatus(match.status) ||
    match.source !== "pitchapi"
  ) {
    return;
  }

  try {
    const liveRaw = await fetchPitchLive(
      match.sourceId
    );

    const snapshot = normalizeLiveSnapshot(
      liveRaw,
      match
    );

    if (snapshot) {
      applyLiveUpdate(match, snapshot);
    }

    if (
      snapshot &&
      snapshot.status === "FT"
    ) {
      match.live = false;
      updatePredictions(match);
      return;
    }

    const [statsResult, eventsResult] =
      await Promise.allSettled([
        fetchPitchStats(match.sourceId),
        fetchPitchEvents(match.sourceId)
      ]);

    if (statsResult.status === "fulfilled") {
      const stats = extractStats(
        statsResult.value
      );

      if (hasUsefulStats(stats)) {
        match.stats = stats;
      }
    }

    if (eventsResult.status === "fulfilled") {
      const events = extractEvents(
        eventsResult.value
      );

      if (events.length > 0) {
        match.events = events;
      }
    }

    const signature = getGoalSignature(
      match,
      match.events || []
    );

    if (
      match.lastGoalSignature &&
      match.lastGoalSignature !== signature
    ) {
      match.goalDetected = true;
      match.lastGoalAt = isoNow();
    }

    match.lastGoalSignature = signature;

    updatePredictions(match);

    match.liveDataUpdatedAt = isoNow();
    match.updatedAt = isoNow();

  } catch (error) {
    console.error(
      "Canlı maç güncelleme hatası:",
      match.id,
      error.message
    );
  }
}

// ==================================================
// FIXTURE REFRESH
// ==================================================

async function refreshFixtures() {
  if (!CONFIG.pitchApi.key) {
    lastFixtureError =
      "PITCHAPI_API_KEY tanımlı değil.";

    return;
  }

  const dates = [
    utcDateOffset(-1),
    utcDateOffset(0),
    utcDateOffset(1)
  ];

  let successCount = 0;

  for (const date of dates) {
    try {
      const rawMatches =
        await fetchPitchFixtures(date);

      for (const raw of rawMatches) {
        const normalized =
          normalizePitchMatch(raw);

        if (normalized) {
          mergeMatch(normalized);
        }
      }

      successCount++;

    } catch (error) {
      lastFixtureError = error.message;

      console.error(
        "Fikstür yenileme hatası:",
        date,
        error.message
      );
    }
  }

  if (successCount > 0) {
    lastFixtureRefresh = now();
    lastFixtureError = null;
    lastRefreshError = null;
  }

  trimMatchStore();
}

// ==================================================
// LIVE REFRESH
// ==================================================

async function refreshLiveMatches() {
  if (refreshRunning) return;

  refreshRunning = true;

  try {
    const liveMatches = Array.from(
      matches.values()
    ).filter(match => {
      return (
        isLiveStatus(match.status) &&
        match.source === "pitchapi"
      );
    });

    if (liveMatches.length === 0) {
      lastLiveRefresh = now();
      return;
    }

    const max =
      CONFIG.maxLiveRequestsPerCycle;

    const selected = [];

    for (
      let i = 0;
      i < Math.min(max, liveMatches.length);
      i++
    ) {
      const index =
        (liveCursor + i) % liveMatches.length;

      selected.push(liveMatches[index]);
    }

    liveCursor =
      (liveCursor + selected.length) %
      liveMatches.length;

    for (const match of selected) {
      await updateOneLiveMatch(match);
    }

    lastLiveRefresh = now();

  } catch (error) {
    lastRefreshError = error.message;

    console.error(
      "Canlı yenileme hatası:",
      error.message
    );

  } finally {
    refreshRunning = false;
  }
}

// ==================================================
// STORE MANAGEMENT
// ==================================================

function trimMatchStore() {
  if (
    matches.size <= CONFIG.maxStoredMatches
  ) {
    return;
  }

  const sorted = Array.from(
    matches.values()
  ).sort((a, b) => {
    return (
      new Date(a.kickoff || 0) -
      new Date(b.kickoff || 0)
    );
  });

  while (
    matches.size > CONFIG.maxStoredMatches &&
    sorted.length > 0
  ) {
    const match = sorted.shift();

    if (!isLiveStatus(match.status)) {
      matches.delete(match.id);
    } else {
      break;
    }
  }
}

function getActiveMatches() {
  return Array.from(
    matches.values()
  ).filter(match => {
    return !isFinishedStatus(match.status);
  });
}

function sortMatches(list) {
  return list.sort((a, b) => {
    const aLive = isLiveStatus(a.status);
    const bLive = isLiveStatus(b.status);

    if (aLive && !bLive) return -1;
    if (!aLive && bLive) return 1;

    return (
      new Date(a.kickoff || 0) -
      new Date(b.kickoff || 0)
    );
  });
}

// ==================================================
// API RESPONSE HELPERS
// ==================================================

function publicMatch(match) {
  return {
    id: match.id,
    source: match.source,

    home: match.home,
    away: match.away,

    league: match.league,
    country: match.country,

    kickoff: match.kickoff,

    status: match.status,
    live: match.live,

    minute: match.minute,
    extraMinute: match.extraMinute,
    period: match.period,

    homeScore: match.homeScore,
    awayScore: match.awayScore,

    stats: match.stats,
    events: match.events,

    firstHalfPrediction:
      match.firstHalfPrediction,

    remainingMatchPrediction:
      match.remainingMatchPrediction,

    goalDetected: match.goalDetected,
    lastGoalAt: match.lastGoalAt,

    stale: match.stale,
    liveDataUpdatedAt:
      match.liveDataUpdatedAt,

    updatedAt: match.updatedAt
  };
}

// ==================================================
// HEALTH ENDPOINTS
// ==================================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    name: "Goal Radar",
    status: "running",
    version: "2.0.0"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",

    uptime: process.uptime(),

    matchCount: matches.size,
    activeMatchCount: getActiveMatches().length,

    liveMatchCount:
      getActiveMatches().filter(
        match => isLiveStatus(match.status)
      ).length,

    lastFixtureRefresh,
    lastLiveRefresh,

    lastRefreshError,
    lastFixtureError
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    primarySource: "pitchapi",
    pitchapiConfigured: Boolean(
      CONFIG.pitchApi.key
    )
  });
});

app.get("/api/sources", (req, res) => {
  res.json({
    success: true,

    sources: {
      pitchapi: CONFIG.pitchApi.key
        ? "configured"
        : "not_configured",

      goalapi: CONFIG.goalApi.key
        ? "configured"
        : "not_configured",

      sportapi: CONFIG.sportApi.key
        ? "configured"
        : "not_configured"
    },

    configured: {
      pitchapi: Boolean(CONFIG.pitchApi.key),
      goalapi: Boolean(CONFIG.goalApi.key),
      sportapi: Boolean(CONFIG.sportApi.key)
    },

    apiHealth: sourceHealth
  });
});

// ==================================================
// MATCH ENDPOINTS
// ==================================================

app.get("/api/matches", (req, res) => {
  const list = sortMatches(
    getActiveMatches()
  );

  res.json({
    success: true,
    total: list.length,
    matches: list.map(publicMatch)
  });
});

app.get("/api/matches/today", (req, res) => {
  const today = utcDateOffset(0);

  const list = sortMatches(
    getActiveMatches().filter(match => {
      if (!match.kickoff) return false;

      return String(match.kickoff).slice(0, 10) === today;
    })
  );

  res.json({
    success: true,
    total: list.length,
    matches: list.map(publicMatch)
  });
});

app.get("/api/analysis", (req, res) => {
  const list = sortMatches(
    getActiveMatches()
  );

  const live = list.filter(
    match => isLiveStatus(match.status)
  );

  res.json({
    success: true,

    total: list.length,
    live: live.length,

    matches: list.map(publicMatch)
  });
});

app.get("/api/performance", (req, res) => {
  const list = Array.from(
    matches.values()
  );

  const completed = list.filter(
    match => isFinishedStatus(match.status)
  );

  const live = list.filter(
    match => isLiveStatus(match.status)
  );

  const withStats = list.filter(
    match => hasUsefulStats(match.stats)
  );

  res.json({
    success: true,

    totals: {
      stored: list.length,
      completed: completed.length,
      live: live.length,
      withStats: withStats.length
    },

    sources: sourceHealth
  });
});

// ==================================================
// INDIVIDUAL MATCH DATA
// ==================================================

app.get("/api/matches/:id", (req, res) => {
  const match = matches.get(req.params.id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: "Maç bulunamadı."
    });
  }

  res.json({
    success: true,
    match: publicMatch(match)
  });
});

app.get(
  "/api/matches/:id/shots",
  async (req, res) => {
    const match = matches.get(req.params.id);

    if (!match || match.source !== "pitchapi") {
      return res.status(404).json({
        success: false,
        error: "PitchAPI maçı bulunamadı."
      });
    }

    try {
      const data = await fetchPitchShots(
        match.sourceId
      );

      match.shots = unwrapData(data);

      res.json({
        success: true,
        shots: match.shots
      });

    } catch (error) {
      res.status(502).json({
        success: false,
        error: error.message
      });
    }
  }
);

app.get(
  "/api/matches/:id/players",
  async (req, res) => {
    const match = matches.get(req.params.id);

    if (!match || match.source !== "pitchapi") {
      return res.status(404).json({
        success: false,
        error: "PitchAPI maçı bulunamadı."
      });
    }

    try {
      const data = await fetchPitchPlayers(
        match.sourceId
      );

      match.players = unwrapData(data);

      res.json({
        success: true,
        players: match.players
      });

    } catch (error) {
      res.status(502).json({
        success: false,
        error: error.message
      });
    }
  }
);

app.get(
  "/api/matches/:id/h2h",
  async (req, res) => {
    const match = matches.get(req.params.id);

    if (!match || match.source !== "pitchapi") {
      return res.status(404).json({
        success: false,
        error: "PitchAPI maçı bulunamadı."
      });
    }

    try {
      const data = await fetchPitchH2H(
        match.sourceId
      );

      match.h2h = unwrapData(data);

      res.json({
        success: true,
        h2h: match.h2h
      });

    } catch (error) {
      res.status(502).json({
        success: false,
        error: error.message
      });
    }
  }
);

// ==================================================
// MANUAL REFRESH
// ==================================================

app.post("/api/refresh", async (req, res) => {
  try {
    await refreshFixtures();
    await refreshLiveMatches();

    res.json({
      success: true,
      message: "Yenileme işlemi tamamlandı.",
      lastFixtureRefresh,
      lastLiveRefresh
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ==================================================
// DASHBOARD
// ==================================================

app.get("/dashboard", (req, res) => {
  const list = sortMatches(
    getActiveMatches()
  );

  const live = list.filter(
    match => isLiveStatus(match.status)
  );

  const html = `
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
  color: #f4f7fb;
  padding: 20px;
}
h1 { color: #56d68b; }
.card {
  background: #1c293b;
  padding: 15px;
  margin: 10px 0;
  border-radius: 10px;
}
.live { color: #56d68b; }
.muted { color: #aab6c7; }
</style>
</head>
<body>
<h1>Goal Radar</h1>
<p class="muted">Canlı maç analiz paneli</p>

<div class="card">
  <h3>Toplam aktif maç</h3>
  <strong>${list.length}</strong>
</div>

<div class="card">
  <h3>Canlı maç</h3>
  <strong class="live">${live.length}</strong>
</div>

<div class="card">
  <h3>PitchAPI</h3>
  <strong>${CONFIG.pitchApi.key ? "Bağlı" : "Anahtar yok"}</strong>
</div>

<h2>Maçlar</h2>

${list.map(match => `
<div class="card">
  <strong>${match.home} - ${match.away}</strong>
  <p>${match.league}</p>
  <p>
    ${match.status}
    ${match.minute !== null ? match.minute + "'" : ""}
  </p>
  <p>
    ${match.homeScore ?? "-"} :
    ${match.awayScore ?? "-"}
  </p>
</div>
`).join("")}

<p class="muted">
Son fikstür yenileme:
${lastFixtureRefresh ? new Date(lastFixtureRefresh).toISOString() : "Henüz yok"}
</p>

</body>
</html>
`;

  res.type("html").send(html);
});

// ==================================================
// NOT FOUND / ERROR HANDLING
// ==================================================

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "Endpoint bulunamadı.",
    path: req.path
  });
});

app.use((error, req, res, next) => {
  console.error(
    "Sunucu hatası:",
    error.message
  );

  res.status(500).json({
    success: false,
    error: "Sunucu hatası."
  });
});

// ==================================================
// BACKGROUND JOBS
// ==================================================

async function startup() {
  console.log("Goal Radar başlatılıyor...");

  if (!CONFIG.pitchApi.key) {
    console.error(
      "UYARI: PITCHAPI_API_KEY tanımlı değil."
    );
  } else {
    await refreshFixtures();
  }

  await refreshLiveMatches();

  setInterval(() => {
    refreshFixtures().catch(error => {
      console.error(
        "Fikstür zamanlayıcı hatası:",
        error.message
      );
    });
  }, CONFIG.fixtureRefreshMs);

  setInterval(() => {
    refreshLiveMatches().catch(error => {
      console.error(
        "Canlı zamanlayıcı hatası:",
        error.message
      );
    });
  }, CONFIG.liveRefreshMs);

  console.log(
    "Goal Radar zamanlayıcıları başlatıldı."
  );
}

const server = app.listen(PORT, () => {
  console.log(
    "Goal Radar " + PORT +
    " portunda çalışıyor."
  );

  startup().catch(error => {
    console.error(
      "Başlangıç hatası:",
      error.message
    );
  });
});

// ==================================================
// GRACEFUL SHUTDOWN
// ==================================================

function shutdown() {
  console.log(
    "Goal Radar kapatılıyor..."
  );

  server.close(() => {
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
