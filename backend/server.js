/**
 * GOAL RADAR / GOL PUSULA BACKEND
 * Node.js 20/22 + Express
 *
 * Render:
 *   Root Directory: (blank)
 *   Build Command: npm install
 *   Start Command: node backend/server.js
 *
 * Environment:
 *   GOAL_API_KEY      (recommended primary source)
 *   SPORTAPI_KEY      (secondary source)
 *   APP_TIMEZONE      (optional, default Europe/Istanbul)
 *   REFRESH_MS        (optional, default 120000)
 *
 * Important: This backend does not invent first-half / remaining-goal
 * probabilities. Those predictions stay unavailable until verified
 * historical team/half-time data is collected and validated.
 */

"use strict";

const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 10000);
const TIMEZONE = process.env.APP_TIMEZONE || "Europe/Istanbul";
const REFRESH_MS = Math.max(60000, Number(process.env.REFRESH_MS || 120000));
const GOAL_API_KEY = process.env.GOAL_API_KEY || "";
const SPORTAPI_KEY = process.env.SPORTAPI_KEY || "";
const GOAL_BASE = "https://api.goal-api.com/v1";
const SPORT_BASE = "https://sportapi.ai/api";
const REQUEST_TIMEOUT_MS = 12000;
const MAX_GOAL_PAGES = 10;
const PAGE_SIZE = 100;
const MAX_LIVE_ENRICH_PER_REFRESH = 8;

let matches = [];
let lastRefreshAt = null;
let lastRefreshError = null;
let sourceState = {
  goalApi: { ok: false, count: 0, status: null, error: null },
  sportApi: { ok: false, count: 0, status: null, error: null }
};
let refreshInProgress = false;
const detailCache = new Map();

// Takım geçmişi: 6 saatlik önbellek
const teamHistoryCache = new Map();
const TEAM_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
const TEAM_HISTORY_ERROR_TTL_MS = 5 * 60 * 1000;
const MAX_HISTORY_TEAMS_PER_REFRESH = 8;

async function getTeamHistory(teamId) {
  if (!teamId || !GOAL_API_KEY) {
    return { available: false, matches: [], stats: null };
  }

  const id = String(teamId);
  const cached = teamHistoryCache.get(id);

  if (cached && Date.now() - cached.at < cached.ttl) {
    return cached.value;
  }

  try {
    const payload = await requestJson(
      `${GOAL_BASE}/teams/${encodeURIComponent(id)}/results?limit=10&offset=0`,
      { Authorization: `Bearer ${GOAL_API_KEY}` }
    );

    const historyMatches = asArray(payload).slice(0, 10);
    const stats = firstDefined(
      payload?.stats,
      payload?.statistics,
      payload?.data?.stats,
      null
    );

    const result = {
      available: historyMatches.length > 0,
      teamId: id,
      count: historyMatches.length,
      stats,
      matches: historyMatches,
      fetchedAt: new Date().toISOString()
    };

    teamHistoryCache.set(id, {
      at: Date.now(),
      ttl: TEAM_HISTORY_TTL_MS,
      value: result
    });

    return result;
  } catch (error) {
    const result = {
      available: false,
      teamId: id,
      matches: [],
      stats: null,
      error: error.message
    };

    teamHistoryCache.set(id, {
      at: Date.now(),
      ttl: TEAM_HISTORY_ERROR_TTL_MS,
      value: result
    });

    console.error("TAKIM GEÇMİŞİ:", id, error.message);
    return result;
  }
}

function calculateHistoryMetrics(history) {
  const games = Array.isArray(history?.matches)
    ? history.matches
    : [];

  let firstHalfGoals = 0;
  let firstHalfKnown = 0;
  let firstHalfWithGoal = 0;

  let fullTimeGoals = 0;
  let fullTimeKnown = 0;
  let fullTimeWithGoal = 0;

  for (const game of games) {
    const htHome = numberOrNull(firstDefined(
      game.homeTeamHalftimeScore,
      game.home_team_halftime_score,
      game.halftime?.home
    ));

    const htAway = numberOrNull(firstDefined(
      game.awayTeamHalftimeScore,
      game.away_team_halftime_score,
      game.halftime?.away
    ));

    if (htHome !== null && htAway !== null) {
      const total = htHome + htAway;
      firstHalfGoals += total;
      firstHalfKnown++;
      if (total > 0) firstHalfWithGoal++;
    }

    const ftHome = numberOrNull(firstDefined(
      game.homeTeamFtScore,
      game.home_team_ft_score,
      game.homeTeamScore,
      game.home_score
    ));

    const ftAway = numberOrNull(firstDefined(
      game.awayTeamFtScore,
      game.away_team_ft_score,
      game.awayTeamScore,
      game.away_score
    ));

    if (ftHome !== null && ftAway !== null) {
      const total = ftHome + ftAway;
      fullTimeGoals += total;
      fullTimeKnown++;
      if (total > 0) fullTimeWithGoal++;
    }
  }

  return {
    sampleSize: games.length,
    firstHalf: {
      sampleSize: firstHalfKnown,
      matchesWithGoal: firstHalfWithGoal,
      averageGoals: firstHalfKnown
        ? firstHalfGoals / firstHalfKnown
        : null,
      goalRate: firstHalfKnown
        ? firstHalfWithGoal / firstHalfKnown
        : null
    },
    fullTime: {
      sampleSize: fullTimeKnown,
      matchesWithGoal: fullTimeWithGoal,
      averageGoals: fullTimeKnown
        ? fullTimeGoals / fullTimeKnown
        : null,
      goalRate: fullTimeKnown
        ? fullTimeWithGoal / fullTimeKnown
        : null
    }
  };
}

async function enrichTeamHistory(list) {
  const eligible = list.filter(m =>
    ["LIVE", "SCHEDULED"].includes(m.status) &&
    m.providerIds?.goalApi &&
    m.homeTeamId &&
    m.awayTeamId
  );

  const teamIds = new Set();

  for (const m of eligible) {
    teamIds.add(String(m.homeTeamId));
    teamIds.add(String(m.awayTeamId));
  }

  const selectedIds = [...teamIds].slice(
    0,
    MAX_HISTORY_TEAMS_PER_REFRESH
  );

  const histories = new Map();

  for (const id of selectedIds) {
    histories.set(id, await getTeamHistory(id));
  }

  for (const m of eligible) {
    const homeId = String(m.homeTeamId);
    const awayId = String(m.awayTeamId);

    m.teamHistory = {
      home: histories.get(homeId) || {
        available: false, matches: [], stats: null
      },
      away: histories.get(awayId) || {
        available: false, matches: [], stats: null
      }
    };

    m.teamHistoryMetrics = {
      home: calculateHistoryMetrics(m.teamHistory.home),
      away: calculateHistoryMetrics(m.teamHistory.away)
    };
  }
}
  
function dateInZone(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function addDays(dateText, days) {
  const d = new Date(`${dateText}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function firstDefined(...values) {
  return values.find(v => v !== undefined && v !== null && v !== "");
}

function asArray(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ["data", "fixtures", "matches", "results", "items"]) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  if (Array.isArray(payload?.data?.data)) return payload.data.data;
  return [];
}

function teamName(team, fallback) {
  if (typeof team === "string") return team;
  return firstDefined(team?.name, team?.shortName, team?.displayName, fallback, "Bilinmiyor");
}

function normalizeStatus(raw) {
  const s = String(raw || "").toUpperCase().replace(/[\s_-]/g, "");
  if (["FT", "AET", "PENS", "FINISHED", "FULLTIME", "AFTEREXTRATIME"].includes(s)) return "FT";
  if (["LIVE", "1H", "2H", "HT", "ET", "INPLAY", "INPROGRESS", "FIRSTHALF", "SECONDHALF"].includes(s)) return "LIVE";
  if (["POSTPONED", "CANCELLED", "CANCELED", "SUSPENDED", "ABANDONED"].includes(s)) return s;
  return "SCHEDULED";
}

function normalizeGoalMatch(m) {
  const home = firstDefined(m.homeTeam, m.home, m.home_team, {});
  const away = firstDefined(m.awayTeam, m.away, m.away_team, {});
  const id = firstDefined(m.id, m.fixtureId, m.matchId);
  return {
    id: String(id ?? ""),
    providerIds: { goalApi: id == null ? null : String(id), sportApi: null },
    source: "GOAL_API",
    league: firstDefined(m.league?.name, m.leagueName, m.competition?.name, m.league_name, "Lig"),
    leagueId: firstDefined(m.league?.id, m.leagueId, m.league_id, null),
    country: firstDefined(m.country?.name, m.countryName, m.country, ""),
    homeTeam: teamName(home, firstDefined(m.homeTeamName, m.home_team)),
    awayTeam: teamName(away, firstDefined(m.awayTeamName, m.away_team)),
    homeTeamId: firstDefined(home?.id, m.homeTeamId, m.home_team_id, null),
    awayTeamId: firstDefined(away?.id, m.awayTeamId, m.away_team_id, null),
    homeLogo: firstDefined(home?.logo, home?.image, m.homeTeamLogo, m.home_logo, null),
    awayLogo: firstDefined(away?.logo, away?.image, m.awayTeamLogo, m.away_logo, null),
    kickoffUtc: firstDefined(m.kickoffUtc, m.kickoff_utc, m.dateTime, m.datetime, null),
    date: firstDefined(m.matchDate, m.date, null),
    minute: firstDefined(m.matchElapsed, m.minute, m.elapsed, null),
    status: normalizeStatus(firstDefined(m.matchStatus, m.status, m.fixture?.status)),
    homeScore: numberOrNull(firstDefined(m.homeTeamScore, m.home_score, m.goals?.home, m.score?.home)),
    awayScore: numberOrNull(firstDefined(m.awayTeamScore, m.away_score, m.goals?.away, m.score?.away)),
    events: [],
    statistics: null,
    analysis: { available: false, message: "Doğrulanmış tahmin verisi bekleniyor.", predictions: [] }
  };
}

function normalizeSportMatch(m) {
  const id = firstDefined(m.id, m.fixture_id);
  return {
    id: `sport-${id ?? ""}`,
    providerIds: { goalApi: null, sportApi: id == null ? null : String(id) },
    source: "SPORT_API",
    league: firstDefined(m.league_name, m.league?.name, m.competition, "Lig"),
    leagueId: firstDefined(m.league_id, m.league?.id, null),
    country: firstDefined(m.league_zone, m.country, ""),
    homeTeam: teamName(m.home_team, m.homeTeam),
    awayTeam: teamName(m.away_team, m.awayTeam),
    homeTeamId: firstDefined(m.home_id, m.home_team_id, null),
    awayTeamId: firstDefined(m.away_id, m.away_team_id, null),
    homeLogo: firstDefined(m.home_logo, null),
    awayLogo: firstDefined(m.away_logo, null),
    kickoffUtc: firstDefined(m.kickoff_utc, m.datetime, m.date, null),
    date: firstDefined(m.date, null),
    minute: firstDefined(m.minute, null),
    status: normalizeStatus(m.status),
    homeScore: numberOrNull(firstDefined(m.home_score, m.goals?.home)),
    awayScore: numberOrNull(firstDefined(m.away_score, m.goals?.away)),
    events: [],
    statistics: null,
    analysis: { available: false, message: "Doğrulanmış tahmin verisi bekleniyor.", predictions: [] }
  };
}

function numberOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function requestJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: controller.signal
    });
    const raw = await response.text();
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoalFixtures(date) {
  if (!GOAL_API_KEY) {
    sourceState.goalApi = { ok: false, count: 0, status: null, error: "GOAL_API_KEY tanımlı değil" };
    return [];
  }
  const all = [];
  try {
    for (let page = 0; page < MAX_GOAL_PAGES; page++) {
      const offset = page * PAGE_SIZE;
      const url = `${GOAL_BASE}/fixtures/date/${date}?limit=${PAGE_SIZE}&offset=${offset}`;
      const payload = await requestJson(url, { Authorization: `Bearer ${GOAL_API_KEY}` });
      const batch = asArray(payload);
      all.push(...batch);
      const pagination = payload.pagination || {};
      const hasMore = Boolean(pagination.hasMore) || batch.length === PAGE_SIZE;
      if (!hasMore || batch.length === 0) break;
    }
    sourceState.goalApi = { ok: true, count: all.length, status: 200, error: null };
    return all.map(normalizeGoalMatch).filter(m => m.id);
  } catch (error) {
    sourceState.goalApi = { ok: false, count: all.length, status: error.status || null, error: error.message };
    console.error("GOAL API:", error.message);
    return all.map(normalizeGoalMatch).filter(m => m.id);
  }
}

async function fetchSportFixtures(date) {
  if (!SPORTAPI_KEY) {
    sourceState.sportApi = { ok: false, count: 0, status: null, error: "SPORTAPI_KEY tanımlı değil" };
    return [];
  }
  try {
    const payload = await requestJson(`${SPORT_BASE}/fixtures/date/${date}`, {
      "X-Api-Key": SPORTAPI_KEY
    });
    const list = asArray(payload);
    sourceState.sportApi = { ok: true, count: list.length, status: 200, error: null };
    return list.map(normalizeSportMatch).filter(m => m.providerIds.sportApi);
  } catch (error) {
    sourceState.sportApi = { ok: false, count: 0, status: error.status || null, error: error.message };
    console.error("SPORT API:", error.message);
    return [];
  }
}

function matchKey(m) {
  const a = String(m.homeTeam || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const b = String(m.awayTeam || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const t = String(m.kickoffUtc || m.date || "").slice(0, 13);
  return `${a}|${b}|${t}`;
}

function mergeFixtures(goalList, sportList) {
  const merged = new Map();
  for (const m of goalList) merged.set(matchKey(m), m);
  for (const s of sportList) {
    const key = matchKey(s);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, s);
      continue;
    }
    existing.providerIds.sportApi = s.providerIds.sportApi;
    existing.source = "GOAL_API+SPORT_API";
    existing.homeLogo ||= s.homeLogo;
    existing.awayLogo ||= s.awayLogo;
    existing.minute ??= s.minute;
    if (existing.homeScore == null) existing.homeScore = s.homeScore;
    if (existing.awayScore == null) existing.awayScore = s.awayScore;
    if (existing.status === "SCHEDULED" && s.status !== "SCHEDULED") existing.status = s.status;
  }
  return [...merged.values()].sort((a, b) => {
    const live = Number(b.status === "LIVE") - Number(a.status === "LIVE");
    if (live) return live;
    return String(a.kickoffUtc || "").localeCompare(String(b.kickoffUtc || ""));
  });
}

async function cachedDetail(key, fetcher, ttlMs = 90000) {
  const old = detailCache.get(key);
  if (old && Date.now() - old.at < ttlMs) return old.value;
  const value = await fetcher();
  detailCache.set(key, { at: Date.now(), value });
  return value;
}

async function enrichLiveMatches(list) {
  const live = list.filter(m => m.status === "LIVE").slice(0, MAX_LIVE_ENRICH_PER_REFRESH);
  for (const m of live) {
    try {
      if (m.providerIds.goalApi && GOAL_API_KEY) {
        const id = encodeURIComponent(m.providerIds.goalApi);
        const [events, stats] = await Promise.all([
          cachedDetail(`goal-events-${id}`, () => requestJson(`${GOAL_BASE}/fixtures/${id}/events`, {
            Authorization: `Bearer ${GOAL_API_KEY}`
          })),
          cachedDetail(`goal-stats-${id}`, () => requestJson(`${GOAL_BASE}/fixtures/${id}/statistics`, {
            Authorization: `Bearer ${GOAL_API_KEY}`
          }))
        ]);
        m.events = asArray(events);
        m.statistics = firstDefined(stats.data, stats.statistics, null);
        m.enrichmentSource = "GOAL_API";
      } else if (m.providerIds.sportApi && SPORTAPI_KEY) {
        const id = encodeURIComponent(m.providerIds.sportApi);
        const [events, stats] = await Promise.all([
          cachedDetail(`sport-events-${id}`, () => requestJson(`${SPORT_BASE}/fixtures/${id}/events`, {
            "X-Api-Key": SPORTAPI_KEY
          })),
          cachedDetail(`sport-stats-${id}`, () => requestJson(`${SPORT_BASE}/fixtures/${id}/stats`, {
            "X-Api-Key": SPORTAPI_KEY
          }))
        ]);
        m.events = asArray(events);
        m.statistics = firstDefined(stats.data, stats.statistics, null);
        m.enrichmentSource = "SPORT_API";
      }
      // No made-up probability: live events/statistics are exposed as raw evidence.
      m.analysis = {
        available: false,
        message: "Maç verileri alındı; doğrulanmış tahmin modeli henüz hazır değil.",
        predictions: []
      };
    } catch (error) {
      m.enrichmentError = error.message;
      console.error(`CANLI DETAY ${m.homeTeam} - ${m.awayTeam}:`, error.message);
    }
  }
}

async function refreshMatches() {
  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    const today = dateInZone();
    const dates = [today, addDays(today, 1)];
    const goalAll = [];
    const sportAll = [];
    for (const date of dates) {
      const [g, s] = await Promise.all([
        fetchGoalFixtures(date),
        fetchSportFixtures(date)
      ]);
      goalAll.push(...g);
      sportAll.push(...s);
    }
    // Goal API is primary; SportAPI fills missing fixtures and missing basic fields.
    const next = mergeFixtures(goalAll, sportAll);
    await enrichLiveMatches(next);
    await enrichTeamHistory(next);
    matches = next.filter(m => !["FT", "AET", "PENS", "POSTPONED", "CANCELLED", "CANCELED", "ABANDONED"].includes(m.status));
    lastRefreshAt = new Date().toISOString();
    lastRefreshError = null;
    console.log("MAC YENİLENDİ:", matches.length,
      "| CANLI:", matches.filter(m => m.status === "LIVE").length,
      "| GOAL:", sourceState.goalApi.count,
      "| SPORT:", sourceState.sportApi.count);
  } catch (error) {
    lastRefreshError = error.message;
    console.error("YENİLEME HATASI:", error.message);
  } finally {
    refreshInProgress = false;
  }
}

function buildAnalysisPayload(list) {
  return {
    success: true,
    available: false,
    message: "Tahminler, doğrulanmış takım geçmişi ve ilk yarı verileri tamamlanınca açılacak. Şu anda olasılık üretilmiyor.",
    total: list.length,
    matches: list.map(m => ({
      id: m.id,
      homeTeam: m.homeTeam,
      awayTeam: m.awayTeam,
      status: m.status,
      analysis: m.analysis,
teamHistoryMetrics: m.teamHistoryMetrics || null
    }))
  };
}

app.get("/", (_req, res) => res.json({
  name: "Gol Pusula / Goal Radar Backend",
  status: "active",
  timezone: TIMEZONE,
  endpoints: ["/health", "/health/sportmonks", "/api/matches", "/api/matches/today", "/api/analysis", "/dashboard"]
}));

app.get("/health", (_req, res) => res.json({
  success: true,
  status: "active",
  lastRefreshAt,
  refreshing: refreshInProgress,
  matches: matches.length,
  live: matches.filter(m => m.status === "LIVE").length,
  sources: sourceState,
  lastRefreshError
}));

// Retained for compatibility with the existing Android app / previous backend checks.
app.get("/health/sportmonks", (_req, res) => res.json({
  success: true,
  status: "active",
  primary: "GOAL_API",
  secondary: "SPORT_API",
  sources: sourceState
}));

app.get("/api/matches", (_req, res) => res.json({
  success: true,
  total: matches.length,
  live: matches.filter(m => m.status === "LIVE").length,
  matches,
  updatedAt: lastRefreshAt
}));

app.get("/api/matches/today", (_req, res) => {
  const today = dateInZone();
  const todayMatches = matches.filter(m => String(m.date || m.kickoffUtc || "").slice(0, 10) === today);
  res.json({
    success: true,
    total: todayMatches.length,
    live: todayMatches.filter(m => m.status === "LIVE").length,
    matches: todayMatches,
    updatedAt: lastRefreshAt
  });
});

app.get("/api/analysis", (_req, res) => res.json(buildAnalysisPayload(matches)));

app.get("/api/analysis/:id", (req, res) => {
  const found = matches.find(m => m.id === req.params.id);
  if (!found) return res.status(404).json({ success: false, error: "Maç bulunamadı" });
  return res.json({
    success: true,
    match: found,
    analysis: found.analysis
  });
});

app.get("/dashboard", (_req, res) => {
  const live = matches.filter(m => m.status === "LIVE");
  const upcoming = matches.filter(m => m.status === "SCHEDULED");
  res.type("html").send(`<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gol Pusula Backend</title>
<style>
body{font:15px system-ui;background:#10151d;color:#eef2f7;margin:0;padding:20px}
main{max-width:900px;margin:auto}h1{color:#8be0a3}.box{background:#1b2430;padding:16px;border-radius:12px;margin:12px 0}
small{color:#aab6c5}.ok{color:#8be0a3}.bad{color:#ff8c8c}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px;border-bottom:1px solid #344052}
</style></head><body><main>
<h1>GOL PUSULA — Backend aktif</h1>
<div class="box"><b>Toplam:</b> ${matches.length} &nbsp; <b>Canlı:</b> ${live.length} &nbsp; <b>Yaklaşan:</b> ${upcoming.length}<br>
<small>Son yenileme: ${lastRefreshAt || "Henüz yok"} | Bölge: ${TIMEZONE}</small></div>
<div class="box"><h3>Veri kaynakları</h3>
<p>GOAL API: <span class="${sourceState.goalApi.ok ? "ok" : "bad"}">${sourceState.goalApi.ok ? "Bağlı" : "Bağlantı yok"}</span> — ${sourceState.goalApi.count} maç</p>
<p>SportAPI: <span class="${sourceState.sportApi.ok ? "ok" : "bad"}">${sourceState.sportApi.ok ? "Bağlı" : "Bağlantı yok"}</span> — ${sourceState.sportApi.count} maç</p>
<p><small>Hata: ${escapeHtml(lastRefreshError || "Yok")}</small></p></div>
<div class="box"><h3>Canlı maçlar</h3><table><tr><th>Lig</th><th>Maç</th><th>Skor</th><th>Dakika</th></tr>
${live.map(m => `<tr><td>${escapeHtml(m.league)}</td><td>${escapeHtml(m.homeTeam)} - ${escapeHtml(m.awayTeam)}</td><td>${m.homeScore ?? "-"} : ${m.awayScore ?? "-"}</td><td>${escapeHtml(m.minute ?? "-")}</td></tr>`).join("") || "<tr><td colspan='4'>Şu anda canlı maç yok</td></tr>"}
</table></div><small>API: /health · /api/matches · /api/matches/today · /api/analysis</small>
</main></body></html>`);
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

app.use((err, _req, res, _next) => {
  console.error("EXPRESS HATASI:", err);
  res.status(500).json({ success: false, error: "Sunucu hatası" });
});
app.get("/api/test/team-results/:teamId", async (req, res) => {
  try {
    const teamId = req.params.teamId;

    const response = await fetch(
      `${GOAL_BASE}/teams/${encodeURIComponent(teamId)}/results?limit=10`,
      {
        headers: {
          Authorization: `Bearer ${GOAL_API_KEY}`
        }
      }
    );

    const data = await response.json();

    res.status(response.status).json({
      success: response.ok,
      teamId,
      result: data
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
app.listen(PORT, () => {
  console.log(`GOAL RADAR BACKEND AKTİF: ${PORT}`);
  console.log("GOAL API KEY:", Boolean(GOAL_API_KEY));
  console.log("SPORTAPI KEY:", Boolean(SPORTAPI_KEY));
  refreshMatches();
  setInterval(refreshMatches, REFRESH_MS);
});
