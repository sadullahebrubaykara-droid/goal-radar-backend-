require("dotenv").config({ path: __dirname + "/.env" });
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const { analyzeMatch } = require("./Analysis");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({ system: "GOAL RADAR", status: "ACTIVE" });
});

async function refreshMatches() {
  try {
    const key = process.env.SPORTAPI_KEY;
    if (!key) throw new Error("SPORTAPI_KEY bulunamadi");

    const date = new Date().toISOString().slice(0, 10);
    const response = await fetch(
      `https://sportapi.ai/api/fixtures/date/${date}`,
      { headers: { "X-Api-Key": key } }
    );

    if (!response.ok) throw new Error("API HTTP " + response.status);

    const data = await response.json();
    fs.writeFileSync(__dirname + "/matches.json", JSON.stringify(data, null, 2));
    console.log("GOAL RADAR: MACLAR YENILENDI");
  } catch (error) {
    console.log("YENILEME HATASI:", error.message);
  }
}

app.get("/api/matches/today", (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(__dirname + "/matches.json", "utf8"));
    res.json(data);
  } catch {
    res.status(503).json({ error: "Mac verisi henuz hazir degil" });
  }
});

app.get("/ap./Analysis", (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(__dirname + "/matches.json", "utf8"));
    const matches = data.data || [];
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});
    const analyzed = matches.map(match => ({
      id: match.id,
      status: match.status,
      minute: match.elapsed,
      home_score: match.home_score,
      away_score: match.away_score,
      analysis: analyzeMatch(match)
    }));
    res.json({ total_matches: analyzed.length, matches: analyzed });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("GOAL RADAR BACKEND AKTIF - PORT " + PORT);
  refreshMatches();
  setInterval(refreshMatches, 30000);

});
