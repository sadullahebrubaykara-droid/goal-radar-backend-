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

app.use('/test', (req, res, next) => {
  if (!gateKey) return res.status(503).json({ error: 'TEST_GATE_KEY is not configured' });
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (!apiKey) return res.status(503).json({ error: 'APIFOOTBALL_API_KEY is not configured' });
  next();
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
    res.status(502).json({ error: error.message });
  }
});

app.get('/test/live', async (_req, res) => {
  try {
    const matches = await adapter.getLiveFixtures();
    res.json({ count: matches.length, matches });
  } catch (error) {
    res.status(502).json({ error: error.message });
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
    res.status(502).json({ error: error.message });
  }
});

app.get('/test/statistics/:fixtureId', async (req, res) => {
  try {
    const statistics = await adapter.getStatistics(req.params.fixtureId);
    res.json({ fixtureId: req.params.fixtureId, statistics });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  // Never print API keys or gate keys.
  process.stdout.write('API-Football private test harness listening on port ' + PORT + '\n');
});

module.exports = { app, authorized };
