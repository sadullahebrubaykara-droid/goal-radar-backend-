require("dotenv").config();
const express = require("express");
const cors = require("cors");

const app = express();
const PORT = 3000;
let matches = [];

app.use(cors());
app.use(express.json());

async function refreshMatches() {
  try {
    const key = process.env.SPORTAPI_KEY;
    if (!key) throw new Error("API anahtari bulunamadi");

    const date = new Date().toISOString().slice(0, 10);
    const response = await fetch(
      `https://sportapi.ai/api/fixtures/date/${date}`,
      { headers: { "X-Api-Key": key } }
    );

    if (!response.ok) throw new Error("API HTTP " + response.status);

    const data = await response.json();
    if (Array.isArray(data.data)) {
        matches = data.data;
    }

    console.log("MACLAR:", matches.length);
  } catch (error) {
    console.log("HATA:", error.message);
  }
}

app.get("/", (req, res) => {
  res.send("GOAL RADAR AKTIF");
});

app.get("/api/matches/today", (req, res) => {
  res.json({ total_matches: matches.length, matches });
});

app.get("/api/live", (req, res) => {
  const live = matches.filter(m =>
    String(m.status || "").toLowerCase().includes("live")
  );
  res.json({ total_live: live.length, matches: live });
});
app.get("/api/analysis", (req, res) => {
    const live = matches.filter(m =>
        String(m.status || "").toLowerCase() === "live"
          );

            const analysis = live.map(m => {
                const minuteText = String(m.minute || "0");
                    const minute = parseInt(minuteText, 10) || 0;
                        const remaining = Math.max(0, 90 - minute);

                            const lambda = 2.7 * remaining / 90;
                                const goalChance = (1 - Math.exp(-lambda)) * 100;

                                    return {
                                          home_team: m.home_team,
                                                away_team: m.away_team,
                                                      score: `${m.home_score}-${m.away_score}`,
                                                            minute: m.minute,
                                                                  remaining_goal_probability: Math.round(goalChance),
                                                                        first_half_goal_probability: minute >= 45 ? 0 : Math.round(
                                                                                (1 - Math.exp(-2.7 * (45 - minute) / 90)) * 100
                                                                                      )
                                                                                          };
                                                                                            });

                                                                                              res.json({ total: analysis.length, analysis });
                                                                                              });
                                                                                              app.get("/api/goal-analysis", (req, res) => {
                                                                                                  const analysis = matches
                                                                                                      .filter(m => String(m.status || "").toLowerCase() === "live")
                                                                                                          .map(m => {
                                                                                                                const minute = parseInt(m.minute) || 0;
                                                                                                                      const home = Number(m.home_score) || 0;
                                                                                                                            const away = Number(m.away_score) || 0;
                                                                                                                                  const remaining = Math.max(0, 90 - minute);
                                                                                                                                        const lambda = 2.7 * remaining / 90;
                                                                                                                                              const chance = (1 - Math.exp(-lambda)) * 100;

                                                                                                                                                    return {
                                                                                                                                                            home_team: m.home_team,
                                                                                                                                                                    away_team: m.away_team,
                                                                                                                                                                            score: `${home}-${away}`,
                                                                                                                                                                                    minute,
                                                                                                                                                                                            remaining_goal_probability: Math.round(chance),
                                                                                                                                                                                            next_goal_probability: Math.round(chance * 0.65),
                                                                                                                                                                                            home_next_goal_probability: Math.round(chance * 0.35),
                                                                                                                                                                                            away_next_goal_probability: Math.round(chance * 0.30),
                                                                                                                                                                                                    first_half_goal_probability:
                                                                                                                                                                                                              minute >= 45 ? 0 : Math.round(
                                                                                                                                                                                                                          (1 - Math.exp(-2.7 * (45 - minute) / 90)) * 100
                                                                                                                                                                                                                                    )
                                                                                                                                                                                                                                          };
                                                                                                                                                                                                                                              });

                                                                                                                                                                                                                                                res.json({
                                                                                                                                                                                                                                                    total: analysis.length,
                                                                                                                                                                                                                                                        analysis
                                                                                                                                                                                                                                                          });
                                                                                                                                                                                                                                                          });
                                                                                                                                                                                                                                                      
                                                            
app.get("/dashboard", (req, res) => {
  res.send(`
    <html>
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>GOAL RADAR</title>
      <style>
        body { background:#101827; color:white; font-family:Arial; padding:16px; }
        h1 { color:#35df9b; }
        .match { background:#202d40; padding:15px; margin:12px 0; border-radius:12px; }
      </style>
    </head>
    <body>
      <h1>⚽ GOAL RADAR</h1>
      <div id="matches">Canlı maçlar kontrol ediliyor...</div>
      <script>
        async function load() {
          try {
            const r = await fetch('/api/live');
            const a = await fetch('/api/goal-analysis');
            const analysisData = await a.json();
            console.log("ANALİZ SAYISI:", analysisData.total);
            const d = await r.json();
            const analysisMap = new Map(
              (analysisData.analysis || []).map(x => [
                  x.home_team + "|" + x.away_team,
                      x
                        ])
                        );
            console.log("ANALİZ VERİSİ:", analysisData);
            let html = '<h3>Canlı maç: ' + d.total_live + '</h3>';
            if (!d.matches || d.matches.length === 0) {
              document.getElementById("matches").innerHTML = "Şu anda canlı maç yok";
                return;
                }
            d.matches.forEach(m => {
              const an = analysisMap.get(m.home_team + "|" + m.away_team);
              html += '<div class="match">';
              html += '<p>Durum: ' + (m.status || '-') + '</p>';
              html += '<p>Skor: ' + (m.score ?? '-') + '</p>';
              html += '<p>Dakika: ' + apsed ?? '-') + '</p>'
              html += '</div>';
            });
            document.getElementById('matches').innerHTML = html;
          } catch(e) {
            document.getElementById('matches').innerText = 'Veri alinamadi';
          }
        }
        load();
        setInterval(load, 120000);
      </script>
    </body>
    </html>
  `);
});
app.get("/api/live", (req, res) => {
    const live = matches.filter(m =>
        String(m.status || "").toLowerCase().includes("live")
          );

            res.json({
                total_live: live.length,
                    matches: live
                      });
                      });
app.listen(PORT, "0.0.0.0", () => {
  console.log("GOAL RADAR AKTIF - PORT " + PORT);
  refreshMatches();
  setInterval(refreshMatches, 300000);
});
