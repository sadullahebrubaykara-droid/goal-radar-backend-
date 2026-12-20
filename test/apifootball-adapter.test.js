'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createApiFootballAdapter, normalizeFixture, normalizeFixtures,
  normalizeEvents, normalizeStatistics
} = require('../providers/apifootball');

test('normalizes API-Football live fixture while remaining backup-only', () => {
  const match = normalizeFixture({
    fixture: { id: 77, date: '2026-12-20T12:00:00+00:00', status: { short: '1H', elapsed: 45, extra: 2 } },
    league: { name: 'Test League', country: 'Türkiye' },
    teams: { home: { name: 'Home FC' }, away: { name: 'Away FC' } },
    goals: { home: 1, away: 0 }
  }, '2026-12-20T12:01:00.000Z');
  assert.equal(match.sourceId, '77');
  assert.equal(match.minute, 47);
  assert.equal(match.minuteLabel, '45+2');
  assert.equal(match.status, 'live');
  assert.equal(match.backupOnly, true);
  assert.equal(match.stale, true);
  assert.equal(match.firstHalfPrediction, null);
});

test('rejects malformed fixtures and deduplicates exact fixture IDs only', () => {
  assert.equal(normalizeFixture({ fixture: { id: 1 }, teams: {} }), null);
  const row = { fixture: { id: 5, status: { short: 'NS' } }, teams: { home: { name: 'A' }, away: { name: 'B' } } };
  assert.equal(normalizeFixtures({ response: [row, row] }).length, 1);
});

test('normalizes event stoppage time and player details', () => {
  const events = normalizeEvents({ response: [{
    id: 9, time: { elapsed: 90, extra: 4 }, team: { name: 'Home FC' },
    type: 'Goal', detail: 'Normal Goal', player: { name: 'Striker' }, assist: { name: 'Winger' }
  }] });
  assert.equal(events[0].minute, 94);
  assert.equal(events[0].minuteLabel, '90+4');
  assert.equal(events[0].player, 'Striker');
  assert.equal(events[0].assist, 'Winger');
});

test('normalizes documented fixture stats and leaves xG unavailable', () => {
  const stats = normalizeStatistics({ response: [
    { team: { id: 1 }, statistics: [
      { type: 'Total Shots', value: 10 }, { type: 'Shots on Goal', value: 4 },
      { type: 'Corner Kicks', value: 3 }, { type: 'Ball Possession', value: '55%' }, { type: 'expected_goals', value: '1.27' }
    ] },
    { team: { id: 2 }, statistics: [
      { type: 'Total Shots', value: 6 }, { type: 'Shots on Goal', value: 2 },
      { type: 'Corner Kicks', value: 1 }, { type: 'Ball Possession', value: '45%' }
    ] }
  ] }, { home: 1, away: 2 });
  assert.equal(stats.homeShots, 10);
  assert.equal(stats.awayShotsOnTarget, 2);
  assert.equal(stats.homePossession, 55);
  assert.equal(stats.homeXg, 1.27);
  assert.equal(stats.awayDangerousAttacks, null);
});

test('fails closed without key and sends API key only in provider header', async () => {
  const missing = createApiFootballAdapter();
  await assert.rejects(() => missing.getLiveFixtures(), /APIFOOTBALL_API_KEY/);

  const originalFetch = global.fetch;
  let captured;
  global.fetch = async (url, options) => {
    captured = { url: String(url), headers: options.headers };
    return { ok: true, json: async () => ({ response: [] }) };
  };
  try {
    const adapter = createApiFootballAdapter({ apiKey: 'test-secret', cacheMs: 0 });
    await adapter.getLiveFixtures();
    assert.match(captured.url, /fixtures\?live=all/);
    assert.equal(captured.headers['x-apisports-key'], 'test-secret');
  } finally {
    global.fetch = originalFetch;
  }
});

test('validates fixture ID and date arguments', async () => {
  const adapter = createApiFootballAdapter({ apiKey: 'test-secret' });
  await assert.rejects(() => adapter.getFixtures('20-12-2026'), /YYYY-MM-DD/);
  await assert.rejects(() => adapter.getEvents(''), /fixtureId/);
  await assert.rejects(() => adapter.getStatistics(null), /fixtureId/);
});

test('unknown fixture status is not mislabeled as live', () => {
  const match = normalizeFixture({
    fixture: { id: 99, date: 'not-a-date', status: { short: 'XYZ', elapsed: null } },
    teams: { home: { name: 'A' }, away: { name: 'B' } }
  });
  assert.equal(match.status, 'unknown');
  assert.equal(match.live, false);
  assert.equal(match.kickoff, null);
  assert.equal(match.minute, null);
});

test('exposes a Turkey league coverage lookup without changing production', async () => {
  const originalFetch = global.fetch;
  let captured;
  global.fetch = async (url) => {
    captured = String(url);
    return { ok: true, json: async () => ({ response: [{ league: { id: 1, name: 'Test' }, seasons: [{ year: 2026, coverage: { fixtures: { events: true } } }] }] }) };
  };
  try {
    const adapter = createApiFootballAdapter({ apiKey: 'test-secret', cacheMs: 0 });
    const rows = await adapter.getLeagues('Turkey', 2026);
    assert.equal(rows.length, 1);
    assert.match(captured, /leagues\?country=Turkey&season=2026/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not invent xG when provider omits expected_goals', () => {
  const stats = normalizeStatistics({ response: [
    { team: { id: 1 }, statistics: [{ type: 'Total Shots', value: 5 }] },
    { team: { id: 2 }, statistics: [{ type: 'Total Shots', value: 4 }] }
  ] }, { home: 1, away: 2 });
  assert.equal(stats.homeXg, null);
  assert.equal(stats.awayXg, null);
});

test('enforces a conservative per-minute free-plan request ceiling', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ response: [] }) });
  try {
    const adapter = createApiFootballAdapter({
      apiKey: 'test-secret', cacheMs: 0,
      maxRequestsPerMinute: 2, maxRequestsPerDay: 5
    });
    await adapter.getLiveFixtures();
    await adapter.getLiveFixtures();
    await assert.rejects(() => adapter.getLiveFixtures(), /per-minute safety limit/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('maps statistics by fixture team IDs even when provider response order is reversed', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async url => {
    const parsed = new URL(String(url));
    requests.push(parsed.pathname + parsed.search);
    if (parsed.pathname === '/fixtures') {
      return { ok: true, json: async () => ({ response: [{
        fixture: { id: 500 },
        teams: { home: { id: 10, name: 'Home FC' }, away: { id: 20, name: 'Away FC' } }
      }] }) };
    }
    return { ok: true, json: async () => ({ response: [
      { team: { id: 20 }, statistics: [{ type: 'Total Shots', value: 3 }] },
      { team: { id: 10 }, statistics: [{ type: 'Total Shots', value: 9 }] }
    ] }) };
  };
  try {
    const adapter = createApiFootballAdapter({ apiKey: 'test-secret', cacheMs: 0 });
    const stats = await adapter.getStatistics(500);
    assert.equal(stats.homeShots, 9);
    assert.equal(stats.awayShots, 3);
    assert.equal(requests.length, 2);
    assert.match(requests[0], /fixtures\?id=500/);
    assert.match(requests[1], /fixtures\/statistics\?fixture=500/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('does not map statistics by array order when fixture team IDs are missing', () => {
  const stats = normalizeStatistics({ response: [
    { team: { id: 1 }, statistics: [{ type: 'Total Shots', value: 5 }] },
    { team: { id: 2 }, statistics: [{ type: 'Total Shots', value: 4 }] }
  ] });
  assert.equal(stats, null);
});
