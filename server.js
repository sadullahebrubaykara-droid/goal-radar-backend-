
const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;

const SPORTAPI_KEY = process.env.SPORTAPI_KEY;
const GOAL_API_KEY = process.env.GOAL_API_KEY;

const SPORT_BASE = "https://sportapi.ai/api";
const GOAL_BASE = "https://api.goal-api.com/v1";

const REFRESH_INTERVAL = 120000;
const ENRICH_INTERVAL = 120000;

let matches = [];
let lastUpdate = null;
let lastError = null;
let sourceErrors = { sportapi: null, goalapi: null };
let enriching = false;
let enrichIndex = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function getArray(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  if (Array.isArray(value?.results)) return value.results;
  if (Array.isArray(value?.fixtures)) return value.fixtures;
  if (Array.isArray(value?.response)) return value.response;
  return [];
}

function isLiveStatus(value) {
  const s = String(value || "").toUpperCase();
  return [
    "LIVE", "1H", "2H", "HT", "ET", "P",
    "FIRST_HALF", "SECOND_HALF", "HALF_TIME",
    "INPLAY", "IN_PLAY", "PLAYING"
  ].includes(s);
}

function getMinute(obj) {
  const values = [
    obj?.matchElapsed,
    obj?.elapsed,
    obj?.minute,
    obj?.matchMinute,
    obj?.time?.elapsed,
    obj?.status?.elapsed
  ];

  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return 0;
}

function normalizeSportMatch(m) {
  const home = m.home_team || m.homeTeam || m.home?.name ||
    m.teams?.home?.name || m.homeTeamName || "Ev sahibi";

  const away = m.away_team || m.awayTeam || m.away?.name ||
    m.teams?.away?.name || m.awayTeamName || "Deplasman";

  const id = String(m.id || m.fixture_id || m.fixture?.id || "");

  const status = m.status || m.fixture?.status?.short ||
    m.fixture?.status || m.matchStatus || "";

  const minute = getMinute(m);

  return {
    id,
    sportapi_id: id || null,
    goalapi_id: null,
    source: "sportapi",
    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,
    home_score: Number(m.home_score ?? m.goals?.home ?? m.score?.home ?? 0),
    away_score: Number(m.away_score ?? m.goals?.away ?? m.score?.away ?? 0),
    minute,
    status,
    period: m.matchPeriod || m.period || "",
    is_live: isLiveStatus(status) || m.is_live === true,
    date: m.date || m.fixture?.date || m.kickoffUtc || null,
    stats: null,
    events: null,
    analysis: { available: false }
  };
}

function normalizeGoalMatch(m) {
  const home = m.homeTeam?.name || m.homeTeamName ||
    m.home_team || m.home?.name || "Ev sahibi";

  const away = m.awayTeam?.name || m.awayTeamName ||
    m.away_team || m.away?.name || "Deplasman";

  const id = String(m.id || m.fixtureId || m.fixture_id || "");

  const status = m.matchStatus || m.status ||
    m.fixture?.status || "";

  const minute = getMinute(m);

  const homeScore = m.homeScore ?? m.homeTeam?.score ??
    m.score?.home ?? m.goals?.home ?? 0;

  const awayScore = m.awayScore ?? m.awayTeam?.score ??
    m.score?.away ?? m.goals?.away ?? 0;

  return {
    id: "goal_" + id,
    sportapi_id: null,
    goalapi_id: id || null,
    source: "goalapi",
    home_team: typeof home === "string" ? home : home.name,
    away_team: typeof away === "string" ? away : away.name,
    home_score: Number(homeScore || 0),
    away_score: Number(awayScore || 0),
    minute,
    status,
    period: m.matchPeriod || m.period || "",
    is_live: isLiveStatus(status) || m.isLive === true || m.is_live === true,
    date: m.kickoffUtc || m.date || m.startTime || null,
    stats: null,
    events: null,
    analysis: { available: false }
  };
}

async function request(url, headers = {}) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      ...headers
    },
    signal: AbortSignal.timeout(20000)
  });

  const text = await response.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("JSON yanıtı okunamadı: HTTP " + response.status);
  }

  if (!response.ok) {
    throw new Error("HTTP " + response.status + ": " +
      JSON.stringify(json).slice(0, 300));
  }

  if (json?.success === false) {
    throw new Error(json.message || "API success=false döndürdü");
  }

  return json;
}

async function sportGet(path) {
  if (!SPORTAPI_KEY) throw new Error("SPORTAPI_KEY bulunamadı");

  return request(SPORT_BASE + path, {
    "X-Api-Key": SPORTAPI_KEY
  });
}

async function goalGet(path) {
  if (!GOAL_API_KEY) throw new Error("GOAL_API_KEY bulunamadı");

  return request(GOAL_BASE + path, {
    Authorization: "Bearer " + GOAL_API_KEY
  });
}

function matchKey(m) {
  return cleanText(m.home_team) + "_" + cleanText(m.away_team);
}

function mergeMatches(sportList, goalList) {
  const result = [];
  const used = new Set();

  for (const s of sportList) {
    const key = matchKey(s);
    const g = goalList.find(x =>
      !used.has(x.goalapi_id) && matchKey(x) === key
    );

    if (g) {
      used.add(g.goalapi_id);

      result.push({
        ...s,
        goalapi_id: g.goalapi_id,
        source: "sportapi+goalapi",
        home_score: g.home_score ?? s.home_score,
        away_score: g.away_score ?? s.away_score,
        minute: Math.max(s.minute || 0, g.minute || 0),
        is_live: s.is_live || g.is_live
      });
    } else {
      result.push(s);
    }
  }

  for (const g of goalList) {
    if (!used.has(g.goalapi_id)) result.push(g);
  }

  return result;
}

async function refreshMatches() {
  const date = today();
  let sportList = [];
  let goalList = [];

  try {
    const data = await sportGet("/fixtures/date/" + date);
    sportList = getArray(data).map(normalizeSportMatch);
    sourceErrors.sportapi = null;
    console.log("SPORTAPI MAC SAYISI:", sportList.length);
  } catch (e) {
    sourceErrors.sportapi = e.message;
    console.log("SPORTAPI HATA:", e.message);
  }

  try {
    const data = await goalGet(
      "/fixtures/date/" + date + "?limit=100&offset=0"
    );
    goalList = getArray(data).map(normalizeGoalMatch);
    sourceErrors.goalapi = null;
    console.log("GOAL API MAC SAYISI:", goalList.length);
  } catch (e) {
    sourceErrors.goalapi = e.message;
    console.log("GOAL API HATA:", e.message);
  }

  matches = mergeMatches(sportList, goalList);
  lastUpdate = new Date().toISOString();

  lastError = sportList.length || goalList.length
    ? null
    : "İki veri kaynağından da maç alınamadı.";

  console.log("TOPLAM MAC:", matches.length);
  console.log("CANLI MAC:", matches.filter(m => m.is_live).length);
}

function findRows(value, depth = 0) {
  if (depth > 6 || value == null) return [];

  if (Array.isArray(value)) {
    if (value.length && value.some(x =>
      x && typeof x === "object" &&
      (x.type || x.name || x.statistic || x.label)
    )) return value;

    for (const item of value) {
      const found = findRows(item, depth + 1);
      if (found.length) return found;
    }
  }

  if (typeof value === "object") {
    for (const key of [
      "statistics", "stats", "data", "results",
      "fixtureStatistics", "teamStatistics"
    ]) {
      if (value[key] != null) {
        const found = findRows(value[key], depth + 1);
        if (found.length) return found;
      }
    }
  }

  return [];
}

function numberValue(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = parseFloat(v.replace("%", "").replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  if (v && typeof v === "object") {
    return numberValue(v.value ?? v.total ?? v.count);
  }
  return null;
}

function normalizeStats(raw) {
  const rows = findRows(raw);
  if (!rows.length) return null;

  const result = {
    home: {},
    away: {},
    raw_keys: Object.keys(raw || {})
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;

    const name = cleanText(
      row.type || row.name || row.statistic || row.label || row.key
    );

    const home = numberValue(
      row.home ?? row.homeValue ?? row.homeTeam ?? row.value?.home
    );

    const away = numberValue(
      row.away ?? row.awayValue ?? row.awayTeam ?? row.value?.away
    );

    const aliases = {
      totalshots: "shots",
      shots: "shots",
      shotsontarget: "shots_on_target",
      ontarget: "shots_on_target",
      corners: "corners",
      cornerkicks: "corners",
      possession: "possession",
      ballpossession: "possession",
      dangerousattacks: "dangerous_attacks",
      attacks: "attacks",
      yellowcards: "yellow_cards",
      redcards: "red_cards"
    };

    const key = aliases[name];

    if (key && home !== null && away !== null) {
      result.home[key] = home;
      result.away[key] = away;
    }
  }

  const recognized = Object.keys(result.home).length > 0 &&
    Object.keys(result.away).length > 0;

  return recognized ? result : null;
}

function normalizeEvents(raw) {
  const list = getArray(raw);
  if (list.length) return list;

  if (Array.isArray(raw?.data?.events)) return raw.data.events;
  if (Array.isArray(raw?.events)) return raw.events;

  return null;
}

function calculateAnalysis(match) {
  const stats = match.stats;
  const events = match.events;

  if (!stats || !stats.home || !stats.away || !events) {
    return {
      available: false,
      message: "İstatistik veya olay verisi henüz hazır değil."
    };
  }

  const h = stats.home;
  const a = stats.away;
  const minute = Number(match.minute || 0);

  if (minute <= 0) {
    return {
      available: false,
      message: "Maç dakikası henüz alınamadı."
    };
  }

  const shots = (h.shots || 0) + (a.shots || 0);
  const target = (h.shots_on_target || 0) +
    (a.shots_on_target || 0);
  const corners = (h.corners || 0) + (a.corners || 0);

  if (
    h.shots === undefined && a.shots === undefined &&
    h.shots_on_target === undefined &&
    a.shots_on_target === undefined
  ) {
    return {
      available: false,
      message: "İstatistik alanları henüz tanınmadı."
    };
  }

  const pressure = target * 5 + shots * 1.5 + corners * 2;
  const minuteFactor = Math.max(0.2, (90 - minute) / 90);
  const score = pressure * minuteFactor;

  const probability = Math.max(
    5,
    Math.min(95, Math.round(15 + score))
  );

  const goalYes = probability >= 50;

  return {
    available: true,
    minute,
    remaining_goal_probability: probability,
    remaining_goal: goalYes,
    remaining_goal_text: goalYes ? "OLUR" : "OLMAZ",
    color: goalYes ? "green" : "red",
    first_half_goal: minute < 45 ? null : false,
    stats,
    event_count: events.length,
    updated_at: new Date().toISOString()
  };
}

async function getGoalEnrichment(match) {
  const id = match.goalapi_id;
  if (!id) return null;

  const [statsRaw, eventsRaw] = await Promise.all([
    goalGet("/fixtures/" + encodeURIComponent(id) + "/statistics"),
    goalGet("/fixtures/" + encodeURIComponent(id) + "/events")
  ]);

  const stats = normalizeStats(statsRaw);
  const events = normalizeEvents(eventsRaw);

  console.log("GOAL API ISTATISTIK:", id, {
    top_keys: Object.keys(statsRaw || {}),
    recognized: Boolean(stats),
    event_count: events ? events.length : null
  });

  return { stats, events };
}

async function getSportEnrichment(match) {
  const id = match.sportapi_id;
  if (!id) return null;

  const [statsRaw, eventsRaw] = await Promise.all([
    sportGet("/fixtures/" + encodeURIComponent(id) + "/stats"),
    sportGet("/fixtures/" + encodeURIComponent(id) + "/events")
  ]);

  const stats = normalizeStats(statsRaw);
  const events = normalizeEvents(eventsRaw);

  console.log("SPORTAPI ISTATISTIK:", id, {
    top_keys: Object.keys(statsRaw || {}),
    recognized: Boolean(stats),
    event_count: events ? events.length : null
  });

  return { stats, events };
}

async function enrichOneLiveMatch() {
  if (enriching) return;

  const live = matches.filter(m => m.is_live);
  if (!live.length) return;

  enriching = true;

  try {
    const match = live[enrichIndex % live.length];
    enrichIndex++;

    let result = null;

    if (match.goalapi_id) {
      try {
        result = await getGoalEnrichment(match);
      } catch (e) {
        console.log("GOAL API ISTATISTIK HATASI:", e.message);
      }
    }

    if (
      (!result || !result.stats || !result.events) &&
      match.sportapi_id
    ) {
      try {
        const backup = await getSportEnrichment(match);
        if (backup) {
          result = {
            stats: result?.stats || backup.stats,
            events: result?.events || backup.events
          };
        }
      } catch (e) {
        console.log("SPORTAPI YEDEK HATASI:", e.message);
      }
    }

    if (result) {
      match.stats = result.stats;
      match.events = result.events;
      match.analysis = calculateAnalysis(match);
      match.enriched_at = new Date().toISOString();

      console.log("ANALIZ SONUCU:", match.id,
        JSON.stringify(match.analysis));
    }
  } catch (e) {
    console.log("ANALIZ HATASI:", e.message);
  } finally {
    enriching = false;
  }
}

app.get("/", (req, res) => {
  res.json({
    name: "Goal Radar Backend",
    status: "active",
    version: "2.0"
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: !lastError,
    api_key: Boolean(SPORTAPI_KEY),
    sportapi_key: Boolean(SPORTAPI_KEY),
    goalapi_key: Boolean(GOAL_API_KEY),
    last_update: lastUpdate,
    errors: sourceErrors,
    error: lastError
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    message: "Goal Radar backend aktif",
    last_update: lastUpdate
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    total_live: matches.filter(m => m.is_live).length,
    last_update: lastUpdate,
    errors: sourceErrors
  });
});

app.get("/api/matches", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches
  });
});

app.get("/api/matches/today", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    data: matches
  });
});

app.get("/api/matches/live", (req, res) => {
  const data = matches.filter(m => m.is_live);

  res.json({
    success: true,
    total: data.length,
    total_live: data.length,
    data
  });
});

app.get("/api/matches/upcoming", (req, res) => {
  const data = matches.filter(m => !m.is_live &&
    !["FT", "AET", "PEN", "FINISHED"].includes(
      String(m.status).toUpperCase()
    ));

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get("/api/analysis", (req, res) => {
  const data = matches.map(m => ({
    ...m,
    analysis: m.analysis || { available: false }
  }));

  res.json({
    success: true,
    total: data.length,
    data
  });
});

app.get("/api/analysis/:id", (req, res) => {
  const match = matches.find(m =>
    String(m.id) === String(req.params.id) ||
    String(m.sportapi_id) === String(req.params.id) ||
    String(m.goalapi_id) === String(req.params.id)
  );

  if (!match) {
    return res.status(404).json({
      success: false,
      message: "Maç bulunamadı"
    });
  }

  res.json({
    success: true,
    data: match,
    analysis: match.analysis || { available: false }
  });
});

app.listen(PORT, () => {
  console.log("GOAL RADAR BACKEND AKTIF:", PORT);

  refreshMatches();

  setInterval(refreshMatches, REFRESH_INTERVAL);
  setInterval(enrichOneLiveMatch, ENRICH_INTERVAL);
});
