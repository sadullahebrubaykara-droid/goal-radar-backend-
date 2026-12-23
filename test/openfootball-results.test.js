'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadOpenFootballMatches, normalizeOpenFootballPayload, clearOpenFootballCache } = require('../openfootball-results');

test('normalizes only completed score rows and removes duplicate fixtures', () => {
  const rows = normalizeOpenFootballPayload({ matches: [
    { date: '2025-08-01', team1: 'Galatasaray', team2: 'Fenerbahce', score: { ft: [2, 1], ht: [1, 0] } },
    { date: '2025-08-01', team1: 'Galatasaray', team2: 'Fenerbahce', score: { ft: [2, 1] } },
    { date: '2025-08-02', team1: 'Besiktas', team2: 'Trabzonspor', score: {} },
    { date: 'bad-date', team1: 'A', team2: 'B', score: { ft: [1, 0] } }
  ] }, 'tr.1', '2025-26');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].halfTimeScore, { home: 1, away: 0 });
  assert.equal(rows[0].status, 'finished');
  assert.equal(rows[0].sourceLicense, 'CC0-1.0');
});

test('validates league and season before fetching', async () => {
  await assert.rejects(
    loadOpenFootballMatches({ league: 'unknown', season: '2025-26' }),
    error => error.statusCode === 400
  );
  await assert.rejects(
    loadOpenFootballMatches({ league: 'tr.1', season: '../../main' }),
    error => error.statusCode === 400
  );
});

test('fetches and caches a season response', async () => {
  clearOpenFootballCache();
  let calls = 0;
  const fetchImpl = async url => {
    calls += 1;
    assert.match(url, /2025-26\/tr\.1\.json$/);
    return { ok: true, json: async () => ({ matches: [
      { date: '2025-08-01', team1: 'A', team2: 'B', score: { ft: [1, 0] } }
    ] }) };
  };
  const first = await loadOpenFootballMatches({ league: 'tr.1', season: '2025-26', fetchImpl, now: Date.parse('2026-01-01T00:00:00Z') });
  const second = await loadOpenFootballMatches({ league: 'tr.1', season: '2025-26', fetchImpl, now: Date.parse('2026-01-01T00:00:01Z') });
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(calls, 1);
});
