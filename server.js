
require("dotenv").config({ path: __dirname + "/.env" });

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, "matches.json");

app.use(cors());
app.use(express.json());

let matchesData = {
  success: true,
  total: 0,
  data: [],
  last_update: null
};

let refreshing = false;
let lastError = null;

try {
  if (fs.existsSync(DATA_FILE)) {
    matchesData = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
} catch (error) {
  console.log("Kayıtlı maç verisi okunamadı:", error.message);
}

function pick(...values) {
  return values.find(v => v !== undefined && v !== null && v !== "");
}

function teamName(value) {
  if (typeof value === "object" && value !== null) {
    return pick(value.name, value.title, value.team_name, "");
  }
  return value || "";
}

function normalizeMatch(m) {
  const status = String(pick(m.status, m.durum, "")).toLowerCase();

  const liveFlag = pick(m.is_live, m.isLive, m.canli, m["canlı"]);

  const isLive =
    liveFlag === true ||
    liveFlag === 1 ||
    ["live", "inplay", "in_play", "1st half", "2nd half",
     "canlı", "devam ediyor"].includes(status);

  return {
    ...m,
    id: pick(m.id, m.fixture_id, m.match_id),
    home_name: teamName(pick(
      m.home_name, m.home_team, m.home,
      m.ev_takımı, m.ev_takimi, m.ev
    )),
    away_name: teamName(pick(
      m.away_name, m.away_team, m.away,
      m.deplasman_takımı, m.deplasman_takimi, m.deplasman
    )),
    home_score: pick(
      m.home_score, m.home_goals, m.ev_skor, m.ev_skoru, 0
    ),
    away_score: pick(
      m.away_score, m.away_goals, m.deplasman_skor,
      m.deplasman_skoru, 0
    ),
    minute: pick(m.minute, m.elapsed, m.dakika, 0),
    status: pick(m.status, m.durum, ""),
    is_live: isLive,
    league: pick(m.league, m.league_name, m.lig, ""),
    start_time: pick(
      m.start_time, m.starting_at, m.baslangic,
      m["başlangıç_seviyesi"], m.date
    )
  };
}

app.get("/", (req, res) => {
  res.json({ system: "CANLI RADAR", status: "ACTIVE" });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
    total: matchesData.data.length,
    last_update: matchesData.last_update,
    last_error: lastError
  });
});

app.get("/api/matches/today", (req, res) => {
  res.json(matchesData);
});

app.get("/api/matches", (req, res) => {
  res.json(matchesData);
});

app.get("/api/analysis", (req, res) => {
  res.json(matchesData);
});

async function refreshMatches() {
  if (refreshing) return;

  refreshing = true;

  try {
    const key = process.env.SPORTAPI_KEY;

    if (!key) {
      throw new Error("SPORTAPI_KEY bulunamadı");
    }

    const date = new Date().toISOString().slice(0, 10);

    const response = await fetch(
      `https://sportapi.ai/api/fixtures/date/${date}`,
      {
        headers: {
          "X-Api-Key": key
        }
      }
    );

    if (!response.ok) {
      throw new Error("SportAPI HTTP " + response.status);
    }

    const result = await response.json();

    const rawMatches = Array.isArray(result)
      ? result
      : (result.data || result.veri || result.matches || result.maçlar || []);

    const normalized = rawMatches.map(normalizeMatch);

    matchesData = {
      success: true,
      total: normalized.length,
      data: normalized,
      last_update: new Date().toISOString()
    };

    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify(matchesData, null, 2)
    );

    lastError = null;
    console.log("CANLI RADAR: " + normalized.length + " maç yenilendi");

  } catch (error) {
    lastError = error.message;
    console.log("YENİLEME HATASI:", error.message);

  } finally {
    refreshing = false;
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log("CANLI RADAR BACKEND AKTİF - PORT " + PORT);

  refreshMatches();
  setInterval(refreshMatches, 120000);
});
