const express = require("express");
const cors = require("cors");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.SPORTAPI_KEY;

let matches = [];
let lastUpdate = null;
let lastError = null;
let refreshing = false;

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function refreshMatches() {
  if (refreshing) return;
  refreshing = true;

  try {
    if (!API_KEY) throw new Error("SPORTAPI_KEY bulunamadi");

    const response = await fetch(
      `https://sportapi.ai/api/fixtures/date/${today()}`,
      {
        headers: { "X-Api-Key": API_KEY }
      }
    );

    if (!response.ok) {
      throw new Error(`SportAPI HTTP ${response.status}`);
    }

    const result = await response.json();

    if (!result.success || !Array.isArray(result.data)) {
      throw new Error("SportAPI veri formati beklenenden farkli");
    }

    matches = result.data;
    lastUpdate = new Date().toISOString();
    lastError = null;

    console.log(`GOAL RADAR YENI SURUM: ${matches.length} MAC`);
  } catch (error) {
    lastError = error.message;
    console.error("MAC YENILEME HATASI:", lastError);
  } finally {
    refreshing = false;
  }
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Goal Radar yeni backend aktif"
  });
});

app.get("/health/sportmonks", (req, res) => {
  res.json({
    success: true,
    api_key: Boolean(API_KEY),
    last_update: lastUpdate,
    error: lastError
  });
  app.get("/health", (req, res) => {
      res.json({
          success: true,
              status: "ok",
                  api_key: Boolean(API_KEY),
                      last_update: lastUpdate,
                          error: lastError
                            });
                            });
  })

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

app.get("/api/analysis", (req, res) => {
  res.json({
    success: true,
    total: matches.length,
    matches
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    refreshing,
    total: matches.length,
    lastUpdate,
    lastError
  });
});

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "Endpoint bulunamadi"
  });
});

app.listen(PORT, () => {
  console.log(`GOAL RADAR YENI BACKEND AKTIF: ${PORT}`);
  refreshMatches();
  setInterval(refreshMatches, 120000);
});
