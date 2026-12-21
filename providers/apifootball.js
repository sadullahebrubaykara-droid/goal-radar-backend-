'use strict';

// Isolated API-Football adapter for controlled free-plan testing.
// Deliberately not imported by server.js: no production traffic or predictions.
function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeFixture(row, fetchedAt = new Date().toISOString()) {
  const fixture = row?.fixture || {};
  const home = row?.teams?.home;
  const away = row?.teams?.away;
  if (fixture.id === null || fixture.id === undefined ||
      !String(fixture.id).trim() ||
      typeof home?.name !== 'string' || !home.name.trim() ||
      typeof away?.name !== 'string' || !away.name.trim()) return null;

  const statusCode = String(fixture.status?.short || '').toUpperCase();
  const finished = ['FT', 'AET', 'PEN'].includes(statusCode);
  const postponed = ['PST', 'CANC', 'ABD', 'AWD', 'WO'].includes(statusCode);
  const scheduled = ['NS', 'TBD'].includes(statusCode);
  const liveStatus = ['1H', 'HT', '2H', 'ET', 'BT', 'P', 'SUSP', 'INT', 'LIVE'].includes(statusCode);
  const status = finished ? 'finished' : postponed ? 'postponed' :
    scheduled ? 'scheduled' : liveStatus ? 'live' : 'unknown';
  const elapsed = numberOrNull(fixture.status?.elapsed);
  const extra = numberOrNull(fixture.status?.extra);
  const minute = status === 'live' && elapsed !== null ? elapsed + (extra || 0) : null;

  return {
    id: 'apifootball:' + String(fixture.id),
    sourceId: String(fixture.id),
    source: 'apifootball',
    home: home.name.trim(),
    away: away.name.trim(),
    league: row?.league?.name || 'Bilinmeyen Lig',
    country: row?.league?.country || '',
    kickoff: fixture.date && Number.isFinite(Date.parse(fixture.date))
      ? new Date(fixture.date).toISOString() : null,
    status,
    minute,
    minuteLabel: status === 'live' && elapsed !== null
      ? String(elapsed) + (extra ? '+' + extra : '') : null,
    homeScore: numberOrNull(row?.goals?.home),
    awayScore: numberOrNull(row?.goals?.away),
    stats: null,
    live: status === 'live',
    stale: true,
    backupOnly: true,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    fetchedAt
  };
}

function normalizeFixtures(payload, fetchedAt) {
  const rows = Array.isArray(payload?.response) ? payload.response : [];
  const seen = new Set();
  return rows.map(row => normalizeFixture(row, fetchedAt))
    .filter(row => row && !seen.has(row.sourceId) && seen.add(row.sourceId));
}

function normalizeEvents(payload) {
  const rows = Array.isArray(payload?.response) ? payload.response : [];
  return rows.filter(row => row && typeof row.type === 'string' && row.type.trim())
    .map(row => {
      const elapsed = numberOrNull(row.time?.elapsed);
      const extra = numberOrNull(row.time?.extra);
      return {
        id: row.id ?? null,
        team: row.team?.name || null,
        minute: elapsed === null ? null : elapsed + (extra || 0),
        minuteLabel: elapsed === null ? null : String(elapsed) + (extra ? '+' + extra : ''),
        type: String(row.type).trim().toLowerCase(),
        detail: row.detail || null,
        player: row.player?.name || null,
        assist: row.assist?.name || null
      };
    });
}

function normalizeStatistics(payload, teamIds = {}) {
  const teams = Array.isArray(payload?.response) ? payload.response : [];
  const result = {};
  for (const side of ['home', 'away']) {
    const expectedId = teamIds[side];
    // Never infer home/away from response order. Without a fixture-derived
    // team ID, that side is intentionally left unavailable.
    const team = expectedId === null || expectedId === undefined
      ? null
      : teams.find(item => item?.team?.id !== undefined &&
          String(item.team.id) === String(expectedId));
    const stats = Array.isArray(team?.statistics) ? team.statistics : [];
    const get = (...names) => {
      const item = stats.find(stat => names.includes(String(stat?.type || '').toLowerCase()));
      if (!item) return null;
      if (typeof item.value === 'string' && item.value.endsWith('%')) {
        return numberOrNull(item.value.slice(0, -1));
      }
      return numberOrNull(item.value);
    };
    result[side + 'Shots'] = get('total shots');
    result[side + 'ShotsOnTarget'] = get('shots on goal');
    result[side + 'Corners'] = get('corner kicks');
    result[side + 'Possession'] = get('ball possession');
    // Accept xG only when explicitly supplied by the provider.
    result[side + 'Xg'] = get('expected_goals', 'expected goals', 'xg');
    result[side + 'DangerousAttacks'] = null;
  }
  return Object.values(result).some(value => value !== null) ? result : null;
}

function createApiFootballAdapter(options = {}) {
  const baseUrl = String(options.baseUrl || 'https://v3.football.api-sports.io').replace(/\/$/, '');
  const apiKey = String(options.apiKey || '').trim();
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 10000));
  const cacheMs = Math.max(0, Number(options.cacheMs ?? 15000));
  const cache = new Map();
  const requestTimestamps = [];
  let requestDay = new Date().toISOString().slice(0, 10);
  let requestsToday = 0;
  const maxRequestsPerDay = Math.min(100, Math.max(1, Number(options.maxRequestsPerDay || 90)));
  const maxRequestsPerMinute = Math.min(10, Math.max(1, Number(options.maxRequestsPerMinute || 9)));

  async function get(path, params = {}) {
    if (!apiKey) throw new Error('APIFOOTBALL_API_KEY is not configured');
    const url = new URL(path, baseUrl + '/');
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const cacheKey = url.toString();
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheMs) return cached.payload;
    if (cached) cache.delete(cacheKey);

    // Keep a safety margin below the provider's published free-plan limits.
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== requestDay) { requestDay = today; requestsToday = 0; }
    while (requestTimestamps.length && now - requestTimestamps[0] >= 60000) requestTimestamps.shift();
    if (requestsToday >= maxRequestsPerDay) throw new Error('API-Football local daily safety limit reached');
    if (requestTimestamps.length >= maxRequestsPerMinute) throw new Error('API-Football local per-minute safety limit reached');
    requestsToday += 1;
    requestTimestamps.push(now);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json', 'x-apisports-key': apiKey },
        signal: controller.signal
      });
      if (!response.ok) {
        const error = new Error('API-Football HTTP ' + response.status);
        error.status = response.status;
        throw error;
      }
      const payload = await response.json();
      if (payload?.errors && Object.keys(payload.errors).length) {
        const details = Object.entries(payload.errors).map(([name, value]) => {
          const safeValue = String(typeof value === 'string' ? value : JSON.stringify(value));
          return name + ': ' + safeValue.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').slice(0, 300);
        }).join('; ').slice(0, 1200);
        const error = new Error('API-Football provider error: ' + details);
        error.providerErrors = true;
        throw error;
      }
      const value = { payload, fetchedAt: new Date().toISOString() };
      if (cacheMs) cache.set(cacheKey, { at: Date.now(), payload: value });
      return value;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async getStatus() {
      const result = await get('/status', {});
      const data = result.payload?.response || {};
      return {
        requests: {
          current: data.requests?.current ?? null,
          limitDay: data.requests?.limit_day ?? null
        },
        subscription: {
          plan: data.subscription?.plan ?? null,
          active: data.subscription?.active ?? null,
          end: data.subscription?.end ?? null
        }
      };
    },
    async getLeagues(country = 'Turkey', season) {
      const result = await get('/leagues', { country, season });
      return Array.isArray(result.payload?.response) ? result.payload.response : [];
    },
    async getLiveFixtures() {
      const result = await get('/fixtures', { live: 'all' });
      return normalizeFixtures(result.payload, result.fetchedAt);
    },
    async getFixtures(date, timezone = 'Europe/Istanbul') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new TypeError('date must be YYYY-MM-DD');
      const result = await get('/fixtures', { date, timezone });
      return normalizeFixtures(result.payload, result.fetchedAt);
    },
    async getEvents(fixtureId) {
      if (fixtureId === null || fixtureId === undefined || String(fixtureId).trim() === '') {
        throw new TypeError('fixtureId is required');
      }
      const result = await get('/fixtures/events', { fixture: fixtureId });
      return normalizeEvents(result.payload);
    },
    async getStatistics(fixtureId) {
      if (fixtureId === null || fixtureId === undefined || String(fixtureId).trim() === '') {
        throw new TypeError('fixtureId is required');
      }
      // Resolve canonical home/away IDs from the fixture before reading stats.
      // This costs one additional provider request but prevents side inversion.
      const fixtureResult = await get('/fixtures', { id: fixtureId });
      const fixture = Array.isArray(fixtureResult.payload?.response)
        ? fixtureResult.payload.response.find(row =>
            String(row?.fixture?.id) === String(fixtureId))
        : null;
      const teamIds = {
        home: fixture?.teams?.home?.id ?? null,
        away: fixture?.teams?.away?.id ?? null
      };
      if (teamIds.home === null || teamIds.away === null) return null;
      const result = await get('/fixtures/statistics', { fixture: fixtureId });
      return normalizeStatistics(result.payload, teamIds);
    }
  };
}

module.exports = { createApiFootballAdapter, normalizeFixture, normalizeFixtures, normalizeEvents, normalizeStatistics };
