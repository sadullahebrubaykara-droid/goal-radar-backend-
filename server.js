
"use strict";

/*
 * GOAL RADAR / GOL PUSULA
 * Backend - Yeni temel sürüm
 *
 * Node.js 18+
 * Dependencies: express, cors, dotenv
 *
 * Primary: PitchAPI
 * Secondary: GoalAPI (when configured)
 * Fallback: SportAPI (when configured)
 */

require("dotenv").config();

const express = require("express");
const cors = require("cors");

const app = express();

app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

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
    Number(process.env.MAX_LIVE_REQUESTS || 4)
  )
};

// --------------------------------------------------
// APPLICATION STATE
// --------------------------------------------------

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

// --------------------------------------------------
// GENERAL HELPERS
// --------------------------------------------------

function now() {
  return Date.now();
}

function safeNumber(value, fallback = null) {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number(
    String(value).replace("%", "").replace(",", ".")
  );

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
    if (value !== undefined && value !== null && value !== "") {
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

  if (Array.isArray(json?.matches)) {
    return json.matches;
  }

  if (Array.isArray(data?.fixtures)) {
    return data.fixtures;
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
    ["finished", "ft", "full_time", "ended", "complete"].includes(value)
  ) {
    return "FT";
  }

  if (
    ["half_time", "halftime", "ht", "break"].includes(value)
  ) {
    return "HT";
  }

  if (
    ["not_started", "scheduled", "upcoming", "ns"].includes(value)
  ) {
    return "NS";
  }

  if (
    ["live", "in_play", "started", "1h", "2h", "et", "penalties"].includes(value)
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
    if (parsed) return Number(parsed[0]);
  }

  return null;
}

function getExtraMinute(raw) {
  return safeNumber(
    firstDefined(
      raw?.extra_minute,
      raw?.added_time,
      raw?.clock?.added_time
    )
  );
}

function isLiveStatus(status) {
  return ["LIVE", "HT"].includes(status);
}

function isFinishedStatus(status) {
  return ["FT", "AET", "PEN", "CANCELLED", "POSTPONED"].includes(status);
}

// --------------------------------------------------
// HTTP REQUEST HELPER
// --------------------------------------------------

async function requestJson(url, options = {}, source = "pitchapi") {
  const health = sourceHealth[source];

  if (health && health.rateLimitedUntil > now()) {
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
        safeText(json.error.message, "API hata cevabı")
      );
    }

    if (health) {
      health.successes++;
      health.lastSuccess = new Date().toISOString();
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

// --------------------------------------------------
// PITCHAPI
// --------------------------------------------------

function pitchHeaders() {
  return {
    "X-API-KEY": CONFIG.pitchApi.key
  };
}

async function fetchPitchFixtures(date) {
  if (!CONFIG.pitchApi.key) {
    throw new Error("PITCHAPI_API_KEY tanımlı değil.");
  }

  const url =
    CONFIG.pitchApi.baseUrl +
    "/v1/date/" +
    encodeURIComponent(date) +
    "?status=all";

  const json = await requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );

  return getMatchesArray(json);
}

async function fetchPitchLive(matchId) {
  if (!CONFIG.pitchApi.key) {
    throw new Error("PitchAPI anahtarı bulunamadı.");
  }

  const url =
    CONFIG.pitchApi.baseUrl +
    "/v1/matches/" +
    encodeURIComponent(matchId) +
    "/live";

  return requestJson(
    url,
    { headers: pitchHeaders() },
    "pitchapi"
  );
}

// --------------------------------------------------
// MATCH NORMALIZATION
// --------------------------------------------------

function normalizePitchMatch(raw) {
  const home = getTeamName(
    firstDefined(raw?.home_team, raw?.home, raw?.teams?.home)
  );

  const away = getTeamName(
    firstDefined(raw?.away_team, raw?.away, raw?.teams?.away)
  );

  const sourceId = safeText(raw?.id);

  if (!sourceId || home === "Bilinmiyor" || away === "Bilinmiyor") {
    return null;
  }

  const status = getStatus(raw);

  const scoreHome = safeNumber(
    firstDefined(raw?.score_home, raw?.home_score, raw?.scores?.home)
  );

  const scoreAway = safeNumber(
    firstDefined(raw?.score_away, raw?.away_score, raw?.scores?.away)
  );

  return {
    id: "pitchapi:" + sourceId,
    sourceId,
    source: "pitchapi",

    home,
    away,

    league: safeText(
      firstDefined(raw?.league?.name, raw?.competition?.name),
      "Bilinmeyen Lig"
    ),

    country: safeText(
      firstDefined(raw?.league?.country, raw?.country),
      ""
    ),

    kickoff: firstDefined(
      raw?.time_utc,
      raw?.kickoff,
      raw?.date
    ),

    status,
    minute: getMinute(raw),
    extraMinute: getExtraMinute(raw),

    homeScore: scoreHome,
    awayScore: scoreAway,

    stats: null,
    events: [],

    firstHalfPrediction: null,
    remainingMatchPrediction: null,

    goalDetected: false,
    lastGoalSignature: null,

    liveDataUpdatedAt: null,
    updatedAt: new Date().toISOString()
  };
}

// --------------------------------------------------
// FIXTURE DATE HELPERS
// --------------------------------------------------

function utcDateOffset(offset) {
  const date = new Date();

  date.setUTCDate(date.getUTCDate() + offset);

  return date.toISOString().slice(0, 10);
}

// --------------------------------------------------
// MERGE MATCHES
// --------------------------------------------------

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

  // Fixture refresh must not erase fresher live data.
  if (
    existing.liveDataUpdatedAt &&
    !incoming.liveDataUpdatedAt
  ) {
    merged.stats = existing.stats;
    merged.events = existing.events;
    merged.minute = existing.minute;
    merged.extraMinute = existing.extraMinute;
    merged.homeScore = existing.homeScore;
    merged.awayScore = existing.awayScore;
    merged.firstHalfPrediction = existing.firstHalfPrediction;
    merged.remainingMatchPrediction =
      existing.remainingMatchPrediction;
    merged.lastGoalSignature = existing.lastGoalSignature;
    merged.liveDataUpdatedAt = existing.liveDataUpdatedAt;
  }

  matches.set(incoming.id, merged);
}

// --------------------------------------------------
// END OF PART 1
// --------------------------------------------------
// --------------------------------------------------
// STATISTICS EXTRACTION
// --------------------------------------------------

function findNumber(objects, keys) {
  for (const object of objects) {
    if (!object || typeof object !== "object") continue;

    for (const key of keys) {
      const value = object[key];

      if (value !== undefined && value !== null) {
        const parsed = safeNumber(value);

        if (parsed !== null) return parsed;
      }
    }
  }

  return null;
}

function extractTeamStats(raw, side) {
  const stats = raw?.statistics ??
    raw?.stats ??
    raw?.match_statistics ??
    {};

  const team = raw?.teams?.[side] ??
    raw?.[side + "_team"] ??
    {};

  const sources = [
    stats?.[side],
    stats?.teams?.[side],
    stats?.[side + "_team"],
    team?.statistics,
    team?.stats,
    raw?.statistics?.[side],
    raw?.stats?.[side],
    raw
  ];

  return {
    shots: findNumber(sources, [
      "shots",
      "total_shots",
      "totalShots"
    ]),

    shotsOnTarget: findNumber(sources, [
      "shots_on_target",
      "shotsOnTarget",
      "on_target"
    ]),

    corners: findNumber(sources, [
      "corners",
      "corner_kicks",
      "cornerKicks"
    ]),

    attacks: findNumber(sources, [
      "attacks",
      "total_attacks",
      "totalAttacks"
    ]),

    dangerousAttacks: findNumber(sources, [
      "dangerous_attacks",
      "dangerousAttacks"
    ]),

    possession: findNumber(sources, [
      "possession",
      "possession_percentage",
      "ball_possession"
    ])
  };
}

function extractStats(raw) {
  const home = extractTeamStats(raw, "home");
  const away = extractTeamStats(raw, "away");

  const total = (key) => {
    if (home[key] === null && away[key] === null) {
      return null;
    }

    return (home[key] || 0) + (away[key] || 0);
  };

  return {
    home,
    away,

    totalShots: total("shots"),
    totalShotsOnTarget: total("shotsOnTarget"),
    totalCorners: total("corners"),
    totalAttacks: total("attacks"),
    totalDangerousAttacks: total("dangerousAttacks"),

    updatedAt: new Date().toISOString()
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

// --------------------------------------------------
// EVENT EXTRACTION
// --------------------------------------------------

function extractEvents(raw) {
  const data = unwrapData(raw);

  const events =
    data?.events ??
    data?.match_events ??
    raw?.events ??
    [];

  if (!Array.isArray(events)) return [];

  return events.map(event => ({
    id: safeText(
      firstDefined(event?.id, event?.event_id),
      ""
    ),

    type: safeText(
      firstDefined(event?.type, event?.event_type),
      "unknown"
    ).toLowerCase(),

    minute: safeNumber(
      firstDefined(
        event?.minute,
        event?.time?.minute,
        event?.elapsed
      )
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
    )
  }));
}

function getGoalSignature(match, events) {
  const goals = events.filter(event => {
    const type = event.type;

    return (
      type.includes("goal") ||
      type === "score"
    );
  });

  if (goals.length > 0) {
    return goals
      .map(goal =>
        [
          goal.minute,
          goal.team,
          goal.player
        ].join(":")
      )
      .join("|");
  }

  return (
    String(match.homeScore) +
    "-" +
    String(match.awayScore)
  );
}

// --------------------------------------------------
// LIVE SNAPSHOT NORMALIZATION
// --------------------------------------------------

function normalizeLiveSnapshot(raw, match) {
  const data = unwrapData(raw);

  if (!data || typeof data !== "object") {
    return null;
  }

  const score = data.score ?? data.scores ?? {};

  const homeScore = safeNumber(
    firstDefined(
      data.home_score,
      score.home,
      score.home_score,
      data.home?.score
    ),
    match.homeScore
  );

  const awayScore = safeNumber(
    firstDefined(
      data.away_score,
      score.away,
      score.away_score,
      data.away?.score
    ),
    match.awayScore
  );

  const status = getStatus(data);

  const minute = getMinute(data);
  const extraMinute = getExtraMinute(data);

  const stats = extractStats(data);
  const events = extractEvents(data);

  return {
    status:
      status === "UNKNOWN"
        ? match.status
        : status,

    minute:
      minute === null
        ? match.minute
        : minute,

    extraMinute:
      extraMinute === null
        ? match.extraMinute
        : extraMinute,

    homeScore,
    awayScore,

    stats: hasUsefulStats(stats)
      ? stats
      : match.stats,

    events:
      events.length > 0
        ? events
        : match.events,

    stale: data.stale === true
  };
}

// --------------------------------------------------
// MATCH TIME CALCULATION
// --------------------------------------------------

function getElapsedMinute(match) {
  const minute = safeNumber(match.minute, 0);
  const extra = safeNumber(match.extraMinute, 0);

  return minute + extra;
}

function getRemainingFirstHalf(match) {
  if (match.status === "HT" || match.status === "FT") {
    return 0;
  }

  const elapsed = getElapsedMinute(match);

  // Normal first half ends at 45 minutes.
  // Added time is included when provided by the API.
  return Math.max(0, 45 - elapsed);
}

function getRemainingMatch(match) {
  if (isFinishedStatus(match.status)) {
    return 0;
  }

  if (match.status === "HT") {
    return 45;
  }

  const elapsed = getElapsedMinute(match);

  // Regulation match time.
  // Extra time is not assumed unless explicitly reported.
  return Math.max(0, 90 - elapsed);
}

// --------------------------------------------------
// PREDICTION ENGINE
// --------------------------------------------------

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function calculateAttackPressure(stats) {
  if (!hasUsefulStats(stats)) {
    return null;
  }

  const shots = safeNumber(stats.totalShots, 0);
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

  // These are observed match statistics, not fabricated values.
  // The weighting is a heuristic and must be validated against
  // historical match outcomes before production use.

  const pressure =
    shots * 1.2 +
    onTarget * 3.0 +
    corners * 1.1 +
    dangerous * 0.12;

  return clamp(pressure, 0, 100);
}

function calculateGoalProbability(match, remainingMinutes) {
  if (remainingMinutes <= 0) {
    return null;
  }

  if (!match.stats || !hasUsefulStats(match.stats)) {
    return null;
  }

  const pressure = calculateAttackPressure(match.stats);

  if (pressure === null) {
    return null;
  }

  const elapsed = Math.max(
    1,
    getElapsedMinute(match)
  );

  const matchGoals =
    safeNumber(match.homeScore, 0) +
    safeNumber(match.awayScore, 0);

  // Estimate observed pressure per played minute.
  const pressureRate = pressure / elapsed;

  // A conservative heuristic intensity.
  // It is not a trained or independently validated model.
  const baseIntensity =
    0.006 +
    pressureRate * 0.018;

  const scoreAdjustment =
    matchGoals === 0
      ? 1
      : matchGoals === 1
        ? 1.05
        : 1.1;

  const intensity =
    clamp(
      baseIntensity * scoreAdjustment,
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

  const olur = clamp(probability, 0, 100);
  const olmaz = 100 - olur;

  return {
    olur,
    olmaz,
    status: "available",
    updatedAt: new Date().toISOString()
  };
}

function updatePredictions(match) {
  if (isFinishedStatus(match.status)) {
    match.firstHalfPrediction = makePrediction(0);
    match.remainingMatchPrediction = makePrediction(0);
    return;
  }

  const firstHalfMinutes =
    getRemainingFirstHalf(match);

  const matchMinutes =
    getRemainingMatch(match);

  if (match.status === "HT") {
    match.firstHalfPrediction = makePrediction(0);
  } else {
    const firstHalfProbability =
      calculateGoalProbability(
        match,
        firstHalfMinutes
      );

    match.firstHalfPrediction =
      makePrediction(firstHalfProbability);
  }

  const matchProbability =
    calculateGoalProbability(
      match,
      matchMinutes
    );

  match.remainingMatchPrediction =
    makePrediction(matchProbability);
}

// --------------------------------------------------
// GOAL DETECTION AND RESET
// --------------------------------------------------

function applyLiveUpdate(match, snapshot) {
  if (!snapshot) return;

  const previousHome = safeNumber(match.homeScore, 0);
  const previousAway = safeNumber(match.awayScore, 0);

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
  match.minute = snapshot.minute;
  match.extraMinute = snapshot.extraMinute;

  match.homeScore = nextHome;
  match.awayScore = nextAway;

  match.stats = snapshot.stats;
  match.events = snapshot.events;

  match.liveDataUpdatedAt =
    new Date().toISOString();

  match.updatedAt =
    new Date().toISOString();

  if (scoreChanged) {
    match.goalDetected = true;

    // A goal changes the match state.
    // Recalculate both predictions using the new score,
    // current minute and latest available statistics.
    match.firstHalfPrediction = null;
    match.remainingMatchPrediction = null;
  }

  updatePredictions(match);
}

// --------------------------------------------------
// LIVE MATCH UPDATE
// --------------------------------------------------

async function updateOneLiveMatch(match) {
  if (!match || !isLiveStatus(match.status)) {
    return;
  }

  if (match.source !== "pitchapi") {
    return;
  }

  try {
    const raw = await fetchPitchLive(match.sourceId);

    const snapshot =
      normalizeLiveSnapshot(raw, match);

    if (!snapshot) {
      return;
    }

    applyLiveUpdate(match, snapshot);

  } catch (error) {
    // Do not erase existing match data on API failure.
    // Rate limits and temporary provider failures are
    // recorded by requestJson.
    console.error(
      "Canlı maç güncelleme hatası:",
      match.id,
      error.message
    );
  }
}

// --------------------------------------------------
// LIVE MATCH BATCH
// --------------------------------------------------

async function refreshLiveMatches() {
  if (refreshRunning) return;

  refreshRunning = true;

  try {
    const liveMatches = Array.from(matches.values())
      .filter(match =>
        isLiveStatus(match.status) &&
        match.source === "pitchapi"
      );

    if (liveMatches.length === 0) {
      lastLiveRefresh = now();
      return;
    }

    const max =
      CONFIG.maxLiveRequestsPerCycle;

    const selected = [];

    for (let i = 0; i < Math.min(max, liveMatches.length); i++) {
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

  } finally {
    refreshRunning = false;
  }
}

// --------------------------------------------------
// END OF PART 2
// --------------------------------------------------
  
// --------------------------------------------------
// OPTIONAL BACKUP SOURCES
// --------------------------------------------------

async function fetchGoalFixtures(date) {
  if (!CONFIG.goalApi.baseUrl || !CONFIG.goalApi.key) {
    return [];
  }

  const url = CONFIG.goalApi.baseUrl.replace(/\/+$/, "");

  const json = await requestJson(
    url + (url.includes("?") ? "&" : "?") +
      "date=" + encodeURIComponent(date),
    {
      headers: {
        "X-API-KEY": CONFIG.goalApi.key
      }
    },
    "goalapi"
  );

  return getMatchesArray(json);
}

async function fetchSportFixtures(date) {
  if (!CONFIG.sportApi.baseUrl || !CONFIG.sportApi.key) {
    return [];
  }

  const base = CONFIG.sportApi.baseUrl.replace(/\/+$/, "");

  const json = await requestJson(
    base + "/fixtures/date/" + encodeURIComponent(date),
    {
      headers: {
        "Authorization": "Bearer " + CONFIG.sportApi.key
      }
    },
    "sportapi"
  );

  return getMatchesArray(json);
}

function normalizeBackupMatch(raw, source) {
  const home = getTeamName(
    firstDefined(raw?.home_team, raw?.home, raw?.teams?.home)
  );

  const away = getTeamName(
    firstDefined(raw?.away_team, raw?.away, raw?.teams?.away)
  );

  const sourceId = safeText(
    firstDefined(raw?.id, raw?.fixture_id)
  );

  if (!sourceId || home === "Bilinmiyor" || away === "Bilinmiyor") {
    return null;
  }

  return {
    id: source + ":" + sourceId,
    sourceId,
    source,
    home,
    away,
    league: safeText(
      firstDefined(raw?.league?.name, raw?.competition?.name),
      "Bilinmeyen Lig"
    ),
    country: safeText(raw?.country, ""),
    kickoff: firstDefined(raw?.kickoff, raw?.date, raw?.time_utc),
    status: getStatus(raw),
    minute: getMinute(raw),
    extraMinute: getExtraMinute(raw),
    homeScore: safeNumber(
      firstDefined(raw?.home_score, raw?.score_home, raw?.scores?.home)
    ),
    awayScore: safeNumber(
      firstDefined(raw?.away_score, raw?.score_away, raw?.scores?.away)
    ),
    stats: null,
    events: [],
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    goalDetected: false,
    lastGoalSignature: null,
    liveDataUpdatedAt: null,
    updatedAt: new Date().toISOString()
  };
}

// --------------------------------------------------
// FIXTURE REFRESH
// --------------------------------------------------

async function refreshFixtures() {
  const dates = [
    utcDateOffset(-1),
    utcDateOffset(0),
    utcDateOffset(1),
    utcDateOffset(2)
  ];

  let pitchCount = 0;
  let goalCount = 0;
  let sportCount = 0;

  for (const date of dates) {
    try {
      const data = await fetchPitchFixtures(date);

      for (const raw of data) {
        const match = normalizePitchMatch(raw);

        if (match) {
          mergeMatch(match);
          pitchCount++;
        }
      }
    } catch (error) {
      console.error("PitchAPI fikstür:", error.message);
    }

    if (CONFIG.goalApi.baseUrl && CONFIG.goalApi.key) {
      try {
        const data = await fetchGoalFixtures(date);

        for (const raw of data) {
          const match = normalizeBackupMatch(raw, "goalapi");

          if (match) {
            mergeMatch(match);
            goalCount++;
          }
        }
      } catch (error) {
        console.error("GoalAPI fikstür:", error.message);
      }
    }

    if (CONFIG.sportApi.baseUrl && CONFIG.sportApi.key) {
      try {
        const data = await fetchSportFixtures(date);

        for (const raw of data) {
          const match = normalizeBackupMatch(raw, "sportapi");

          if (match) {
            mergeMatch(match);
            sportCount++;
          }
        }
      } catch (error) {
        console.error("SportAPI fikstür:", error.message);
      }
    }
  }

  lastFixtureRefresh = now();
  lastRefreshError = null;

  console.log(
    "Maç listesi yenilendi:",
    "PitchAPI:", pitchCount,
    "GoalAPI:", goalCount,
    "SportAPI:", sportCount
  );

  return {
    pitchapi: pitchCount,
    goalapi: goalCount,
    sportapi: sportCount
  };
}

// --------------------------------------------------
// MATCH RESPONSE
// --------------------------------------------------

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
    minute: match.minute,
    extraMinute: match.extraMinute,
    homeScore: match.homeScore,
    awayScore: match.awayScore,
    stats: match.stats,
    events: match.events,
    firstHalfPrediction: match.firstHalfPrediction,
    remainingMatchPrediction: match.remainingMatchPrediction,
    goalDetected: match.goalDetected,
    updatedAt: match.updatedAt,
    liveDataUpdatedAt: match.liveDataUpdatedAt
  };
}

function getSortedMatches() {
  return Array.from(matches.values())
    .filter(match => !isFinishedStatus(match.status))
    .sort((a, b) => {
      const aLive = isLiveStatus(a.status) ? 0 : 1;
      const bLive = isLiveStatus(b.status) ? 0 : 1;

      if (aLive !== bLive) return aLive - bLive;

      return String(a.kickoff || "")
        .localeCompare(String(b.kickoff || ""));
    });
}

// --------------------------------------------------
// HEALTH AND SOURCES
// --------------------------------------------------

function getSourceStatus(source) {
  const configured =
    source === "pitchapi"
      ? Boolean(CONFIG.pitchApi.key)
      : source === "goalapi"
        ? Boolean(CONFIG.goalApi.baseUrl && CONFIG.goalApi.key)
        : Boolean(CONFIG.sportApi.baseUrl && CONFIG.sportApi.key);

  const health = sourceHealth[source];

  return {
    status: !configured
      ? "not_configured"
      : health.rateLimitedUntil > now()
        ? "rate_limited"
        : health.lastError
          ? "error"
          : health.lastSuccess
            ? "ok"
            : "configured",

    configured,
    successes: health.successes,
    errors: health.errors,
    rateLimitedUntil: health.rateLimitedUntil,
    lastError: health.lastError,
    lastSuccess: health.lastSuccess
  };
}

app.get("/", (req, res) => {
  res.json({
    name: "Goal Radar",
    status: "active",
    message: "Goal Radar backend çalışıyor.",
    dashboard: "/dashboard",
    matches: "/api/matches/today",
    health: "/health"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    uptime: process.uptime(),
    matchCount: matches.size,
    lastFixtureRefresh,
    lastLiveRefresh,
    lastRefreshError
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    status: "active",
    provider: "PitchAPI",
    pitchapi: getSourceStatus("pitchapi")
  });
});

app.get("/api/sources", (req, res) => {
  const sources = {
    pitchapi: getSourceStatus("pitchapi"),
    goalapi: getSourceStatus("goalapi"),
    sportapi: getSourceStatus("sportapi")
  };

  res.json({
    success: true,
    sources: {
      pitchapi: sources.pitchapi.status,
      goalapi: sources.goalapi.status,
      sportapi: sources.sportapi.status
    },
    configured: {
      pitchapi: sources.pitchapi.configured,
      goalapi: sources.goalapi.configured,
      sportapi: sources.sportapi.configured
    },
    apiHealth: {
      pitchapi: sourceHealth.pitchapi,
      goalapi: sourceHealth.goalapi,
      sportapi: sourceHealth.sportapi
    }
  });
});

// --------------------------------------------------
// MATCH API ROUTES
// --------------------------------------------------

app.get("/api/matches", (req, res) => {
  const result = getSortedMatches();

  res.json({
    success: true,
    total: result.length,
    matches: result.map(publicMatch)
  });
});

app.get("/api/matches/today", (req, res) => {
  const result = getSortedMatches();

  res.json({
    success: true,
    total: result.length,
    matches: result.map(publicMatch)
  });
});
app.get("/api/sources", (req, res) => {
  res.json({
    success: true,
    sources: {
      pitchapi: {
        configured: Boolean(CONFIG.pitchApi.key),
        ...sourceHealth.pitchapi
      },
      goalapi: {
        configured: Boolean(CONFIG.goalApi.key && CONFIG.goalApi.baseUrl),
        ...sourceHealth.goalapi
      },
      sportapi: {
        configured: Boolean(CONFIG.sportApi.key && CONFIG.sportApi.baseUrl),
        ...sourceHealth.sportapi
      }
    }
  });
});
app.get("/api/analysis", (req, res) => {
  const result = getSortedMatches();

  res.json({
    success: true,
    total: result.length,
    live: result.filter(match => isLiveStatus(match.status)).length,
    matches: result.map(publicMatch)
  });
});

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

// --------------------------------------------------
// MANUAL REFRESH
// --------------------------------------------------

app.post("/api/refresh", async (req, res) => {
  try {
    const result = await refreshFixtures();

    await refreshLiveMatches();

    res.json({
      success: true,
      message: "Maçlar yenilendi.",
      result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// --------------------------------------------------
// DASHBOARD
// --------------------------------------------------

app.get("/dashboard", (req, res) => {
  const all = getSortedMatches();

  const live = all.filter(match =>
    isLiveStatus(match.status)
  );

  const html = `
  <!DOCTYPE html>
  <html lang="tr">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Goal Radar</title>
    <style>
      body {
        background: #10151d;
        color: #f2f4f8;
        font-family: Arial, sans-serif;
        padding: 20px;
      }
      h1 { color: #43d17d; }
      .card {
        background: #1c2633;
        padding: 14px;
        margin: 10px 0;
        border-radius: 10px;
      }
      .muted { color: #aab5c2; }
      .green { color: #43d17d; }
      .red { color: #ff6262; }
    </style>
  </head>
  <body>
    <h1>GOAL RADAR</h1>
    <p>Backend aktif</p>
    <p>Toplam maç: ${all.length}</p>
    <p>Canlı maç: ${live.length}</p>
    <div id="matches"></div>
    <script>
      async function load() {
        const response = await fetch("/api/matches/today");
        const data = await response.json();

        document.getElementById("matches").innerHTML =
          (data.matches || []).map(match => {
            const first = match.firstHalfPrediction;
            const remaining = match.remainingMatchPrediction;

            return \`
              <div class="card">
                <b>\${match.home} - \${match.away}</b>
                <p class="muted">
                  \${match.league} |
                  \${match.status} |
                  \${match.minute ?? "-"}'
                </p>
                <p>Skor: \${match.homeScore ?? "-"} - \${match.awayScore ?? "-"}</p>
                <p>İlk yarı:
                  \${first ? first.olur + "% OLUR / " + first.olmaz + "% OLMAZ" : "Veri bekleniyor"}
                </p>
                <p>Maçın kalanı:
                  \${remaining ? remaining.olur + "% OLUR / " + remaining.olmaz + "% OLMAZ" : "Veri bekleniyor"}
                </p>
              </div>
            \`;
          }).join("");
      }

      load();
      setInterval(load, 30000);
    </script>
  </body>
  </html>
  `;

  res.type("html").send(html);
});

// --------------------------------------------------
// AUTOMATIC REFRESH
// --------------------------------------------------

async function startupRefresh() {
  try {
    await refreshFixtures();
    await refreshLiveMatches();
  } catch (error) {
    lastRefreshError = error.message;
    console.error("Başlangıç yenileme hatası:", error.message);
  }
}

setInterval(async () => {
  if (now() - lastFixtureRefresh >= CONFIG.fixtureRefreshMs) {
    try {
      await refreshFixtures();
    } catch (error) {
      lastRefreshError = error.message;
      console.error("Fikstür yenileme hatası:", error.message);
    }
  }
}, 15000);

setInterval(async () => {
  if (now() - lastLiveRefresh >= CONFIG.liveRefreshMs) {
    try {
      await refreshLiveMatches();
    } catch (error) {
      console.error("Canlı yenileme hatası:", error.message);
    }
  }
}, 10000);

// --------------------------------------------------
// SERVER START
// --------------------------------------------------

app.listen(PORT, () => {
  console.log("Goal Radar", PORT, "portunda çalışıyor.");
  startupRefresh();
});

// --------------------------------------------------
// END OF PART 3
// --------------------------------------------------
    
