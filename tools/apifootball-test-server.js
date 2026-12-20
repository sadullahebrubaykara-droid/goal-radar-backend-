'use strict';

 // Private, read-only HTTP harness for the isolated API-Football adapter.
 // Not imported by production server.js. Set TEST_GATE_KEY and APIFOOTBALL_API_KEY
 // in the dedicated Render test service before using /test/* routes.
const express = require('express');
const crypto = require('crypto');
const { createApiFootballAdapter } = require('../providers/apifootball');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

const PORT = Number(process.env.PORT || 10000);
const gateKey = String(process.env.TEST_GATE_KEY || '').trim();
const apiKey = String(process.env.APIFOOTBALL_API_KEY || '').trim();
const adapter = createApiFootballAdapter({ apiKey });

function authorized(req) {
  if (!gateKey) return false;
  const supplied = String(req.get('x-test-gate-key') || '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(gateKey);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'apifootball-private-test', apiKeyConfigured: Boolean(apiKey) });
});

// A small same-origin console lets the owner run read-only checks without
// putting either secret in a URL, source code, or chat. The gate key stays
// in page memory only and is sent as a request header.
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Gol Pusula · API-Football Test</title>
<style>
body{font:16px system-ui,sans-serif;background:#101820;color:#f2f7f4;margin:0;padding:20px}
main{max-width:760px;margin:auto}section{background:#1b2933;border-radius:14px;padding:16px;margin:14px 0}
input,button{font:inherit;border-radius:9px;padding:11px;margin:5px 3px;border:1px solid #52616b}
input{background:#0e171d;color:#fff;width:min(92%,420px)}button{background:#16c784;color:#07140f;font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0b1217;padding:12px;border-radius:9px;max-height:50vh;overflow:auto}
small{color:#a8b4be}
</style></head><body><main>
<h2>API-Football · Güvenli test alanı</h2>
<p>Bu sayfa yalnızca ayrı test servisini sorgular. Üretim Gol Pusula sistemine bağlı değildir.</p>
<section><label>TEST_GATE_KEY<br><input id="gate" type="password" autocomplete="off" placeholder="Render'daki TEST_GATE_KEY değerini gir"></label>
<p><small>API-Football API anahtarını buraya yazma. Güvenlik anahtarı sayfada saklanmaz; yalnızca istek başlığında kullanılır.</small></p>
<button type="button" onclick="run('/test/coverage/turkey?season=2024')">Anahtarı doğrula ve Türkiye lig kapsamını getir</button></section>
<section>
<button onclick="run('/health')">Sunucu kontrolü</button>
<button onclick="run('/test/status')">Hesap / kota durumu</button>
<button onclick="run('/test/coverage/turkey?season=2024')">Türkiye lig kapsamı</button>
<button onclick="run('/test/live')">Canlı maçlar</button>
<button onclick="run('/test/fixtures?date='+new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()))">Bugünün maçları</button>
<p>Maç olayları / istatistikleri için fixture ID:</p>
<input id="fixture" type="text" inputmode="numeric" placeholder="API-Football fixture ID">
<button onclick="run('/test/events/'+encodeURIComponent(document.getElementById('fixture').value))">Olaylar</button>
<button onclick="run('/test/statistics/'+encodeURIComponent(document.getElementById('fixture').value))">İstatistikler</button>
</section>
<section><b>Test sonucu</b><pre id="out">Henüz test çalıştırılmadı.</pre></section>
<script>
async function run(path){
 const key=document.getElementById('gate').value;
 const out=document.getElementById('out');
 if(path.startsWith('/test/')&&!key){out.textContent='Önce TEST_GATE_KEY gir.';return;}
 out.textContent='İstek gönderiliyor…';
 try{
  const r=await fetch(path,{headers:key?{'x-test-gate-key':key}:{}});
  const body=await r.text();
  let parsed;try{parsed=JSON.parse(body)}catch(_){parsed=body}
  out.textContent='HTTP '+r.status+'\\n'+(typeof parsed==='string'?parsed:JSON.stringify(parsed,null,2));
 }catch(e){out.textContent='Bağlantı hatası: '+e.message;}
}
document.getElementById('gate').addEventListener('keydown',event=>{
 if(event.key==='Enter'){event.preventDefault();run('/test/coverage/turkey?season=2024');}
});
</script></main></body></html>`);
});

app.use('/test', (req, res, next) => {
  if (!gateKey) return res.status(503).json({ error: 'TEST_GATE_KEY is not configured' });
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!apiKey) return res.status(503).json({ error: 'APIFOOTBALL_API_KEY is not configured' });
  next();
});

app.get('/test/status', async (_req, res) => {
  try {
    const status = await adapter.getStatus();
    res.json({ ok: true, ...status });
  } catch (error) {
    res.status(502).json({ error: error.message, providerStatus: error.status || null });
  }
});

app.get('/test/coverage/turkey', async (req, res) => {
  try {
    const season = Number(req.query.season || new Date().getUTCFullYear());
    if (!Number.isInteger(season) || season < 2000 || season > 2100) {
      return res.status(400).json({ error: 'season must be a valid year' });
    }
    const rows = await adapter.getLeagues('Turkey', season);
    res.json({
      country: 'Turkey',
      season,
      count: rows.length,
      leagues: rows.map(row => ({
        id: row.league?.id ?? null,
        name: row.league?.name ?? null,
        type: row.league?.type ?? null,
        season: row.seasons?.find(item => Number(item.year) === season) || null
      }))
    });
  } catch (error) {
    res.status(502).json({ error: error.message, providerStatus: error.status || null });
  }
});

app.get('/test/live', async (_req, res) => {
  try {
    const matches = await adapter.getLiveFixtures();
    res.json({ count: matches.length, matches });
  } catch (error) {
    res.status(502).json({ error: error.message, providerStatus: error.status || null });
  }
});

app.get('/test/fixtures', async (req, res) => {
  try {
    const date = String(req.query.date || '');
    const matches = await adapter.getFixtures(date, 'Europe/Istanbul');
    res.json({ date, count: matches.length, matches });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/test/events/:fixtureId', async (req, res) => {
  try {
    const events = await adapter.getEvents(req.params.fixtureId);
    res.json({ fixtureId: req.params.fixtureId, count: events.length, events });
  } catch (error) {
    res.status(502).json({ error: error.message, providerStatus: error.status || null });
  }
});

app.get('/test/statistics/:fixtureId', async (req, res) => {
  try {
    const statistics = await adapter.getStatistics(req.params.fixtureId);
    res.json({ fixtureId: req.params.fixtureId, statistics });
  } catch (error) {
    res.status(502).json({ error: error.message, providerStatus: error.status || null });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  // Never print API keys or gate keys.
  process.stdout.write('API-Football private test harness listening on port ' + PORT + '\\n');
});

module.exports = { app, authorized };
