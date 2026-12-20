'use strict';

// Isolated adapter for a privately hosted omkarcloud/flashscore-scraper service.
// This module is deliberately NOT imported by server.js yet: enabling a
// scraper-backed source requires a separate, access-controlled scraper host
// and an explicit integration change after live-data validation.

function asNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(String(value).replace(',', '.').replace('%', '').trim().split(' ')[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonNegativeNumber(value) {
  const parsed = asNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function parseMinute(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') {
    const elapsed = asNumber(value.elapsed ?? value.minute ?? value.current);
    const extra = asNumber(value.extra ?? value.added);
    return elapsed === null ? null : elapsed + (extra || 0);
  }
  const match = String(value).match(/(\d+)\s*(?:\+\s*(\d+))?/);
  return match ? Number(match[1]) + Number(match[2] || 0) : asNumber(value);
}

function formatMinuteLabel(value) {
  if (value === null || value === undefined || value === '') return null;
  return String(value).trim().replace(/[′']/g, '');
}

function normalizeStatus(raw) {
  // The pinned upstream scraper uses numeric status buckets:
  // 1 = scheduled, 2 = live, 3 = finished.
  if (raw === 1 || raw === '1') return 'scheduled';
  if (raw === 2 || raw === '2') return 'live';
  if (raw === 3 || raw === '3') return 'finished';

  const value = String(raw || '').toLowerCase();
  if (/finished|complete|ended|full.?time/.test(value)) return 'finished';
  if (/half.?time|\bht\b|break/.test(value)) return 'halftime';
  if (/live|in.?play|playing|1st.?half|2nd.?half|1h|2h|extra.?time|penalt/.test(value)) return 'live';
  if (/postpon|cancel|abandon|suspend/.test(value)) return 'postponed';
  return 'scheduled';
}
function flattenMatches(payload) {
  const root = payload?.data ?? payload;
  if (Array.isArray(root)) return root;
  if (Array.isArray(root?.matches)) return root.matches;
  if (Array.isArray(root?.competitions)) {
    return root.competitions.flatMap(group =>
      (group?.matches || []).map(match => ({
        ...match,
        competition: match.competition || group.competition
      }))
    );
  }
  return [];
}

function normalizeMatches(payload) {
  const fetchedAt = payload?.__adapterFetchedAt || new Date().toISOString();
  const seenIds = new Set();
  const matches = [];

  for (const raw of flattenMatches(payload)) {
    const match = normalizeMatch(raw, fetchedAt);
    if (!match || seenIds.has(match.sourceId)) continue;
    seenIds.add(match.sourceId);
    matches.push(match);
  }

  return matches;
}

function normalizeMatch(raw, fetchedAt = new Date().toISOString()) {
  const home = raw?.home?.name || raw?.home_team?.name;
  const away = raw?.away?.name || raw?.away_team?.name;
  const id = raw?.id;
  const validText = value => typeof value === 'string' && value.trim().length > 0;
  if (id === null || id === undefined || String(id).trim() === '' ||
      !validText(home) || !validText(away)) return null;

  const kickoffRaw = raw.start_time || raw.kickoff || raw.date;
  const kickoffDate = kickoffRaw ? new Date(kickoffRaw) : null;
  const kickoff = kickoffDate && Number.isFinite(kickoffDate.getTime())
    ? kickoffDate.toISOString()
    : null;
  const status = normalizeStatus(raw.status || raw.stage);
  const rawMinute = raw.minute ?? raw.clock;
  const minute = parseMinute(rawMinute);

  return {
    id: `flashscore:${String(id)}`,
    sourceId: String(id),
    source: 'flashscore',
    home: home.trim(),
    away: away.trim(),
    league: raw.competition?.name || raw.tournament?.name || 'Bilinmeyen Lig',
    country: raw.competition?.country?.name || raw.country?.name || '',
    kickoff,
    status,
    minute,
    minuteLabel: formatMinuteLabel(rawMinute),
    homeScore: nonNegativeNumber(raw.home_score),
    awayScore: nonNegativeNumber(raw.away_score),
    stats: null,
    live: status === 'live',
    stale: true,
    backupOnly: true,
    firstHalfPrediction: null,
    remainingMatchPrediction: null,
    // This is adapter fetch time, not an upstream source-update timestamp.
    fetchedAt
  };
}

const STAT_ALIASES = {
  homeXg: ['xg', 'expected goals', 'expected_goals', 'expected goals (xg)'],
  awayXg: ['xg', 'expected goals', 'expected_goals', 'expected goals (xg)'],
  homeShots: ['total shots', 'shots', 'total_shots'],
  awayShots: ['total shots', 'shots', 'total_shots'],
  homeShotsOnTarget: ['shots on target', 'shots_on_target'],
  awayShotsOnTarget: ['shots on target', 'shots_on_target'],
  homeCorners: ['corner kicks', 'corners', 'corner_kicks'],
  awayCorners: ['corner kicks', 'corners', 'corner_kicks'],
  homePossession: ['ball possession', 'possession', 'ball_possession'],
  awayPossession: ['ball possession', 'possession', 'ball_possession'],
  homeDangerousAttacks: ['dangerous attacks', 'dangerous_attacks'],
  awayDangerousAttacks: ['dangerous attacks', 'dangerous_attacks']
};

function normalizeStatistics(payload) {
  const periods = payload?.periods || payload?.data?.periods || [];
  const stats = {};

  const normalizeLabel = value => String(value || '')
    .toLowerCase()
    .replace(/[_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Prefer an explicit whole-match aggregate. With multiple periods and no
  // unique aggregate, avoid silently using first-half figures as full-match data.
  let selectedPeriods = periods;
  const aggregateLabels = new Set(['match', 'full time', 'full match', 'all']);
  const periodLabels = periods.map(period => normalizeLabel(period?.period || period?.name));
  const aggregatePeriods = periods.filter(period =>
    aggregateLabels.has(normalizeLabel(period?.period || period?.name))
  );

  if (periods.length > 1) {
    if (aggregatePeriods.length !== 1) return null;
    selectedPeriods = aggregatePeriods;
  } else if (periodLabels.some(label => /^(1st|first|2nd|second) half$/.test(label))) {
    // A lone half-period is still not a full-match aggregate.
    return null;
  }

  const all = [];
  for (const period of selectedPeriods) {
    for (const group of period?.groups || []) {
      for (const item of group?.statistics || []) all.push(item);
    }
  }

  for (const [key, aliases] of Object.entries(STAT_ALIASES)) {
    const side = key.startsWith('home') ? 'home' : 'away';
    const accepted = new Set(aliases.map(normalizeLabel));
    const match = all.find(item => accepted.has(normalizeLabel(item.name)));
    stats[key] = match ? asNumber(match[side] ?? match[`${side}_value`]) : null;
  }

  return Object.values(stats).some(value => value !== null) ? stats : null;
}
function normalizeIncidents(payload) {
  // The upstream /matches/summary endpoint returns an object with periods;
  // also accept compatible summary-array and direct-incident response shapes.
  const root = payload?.data ?? payload;
  const periods = Array.isArray(root)
    ? root
    : (root?.summary || root?.periods || []);
  const rows = periods.flatMap(period =>
    Array.isArray(period?.incidents)
      ? period.incidents.map(event => ({
          ...event,
          period: event.period || period.period || null
        }))
      : []
  );

  // Also accept a direct incident list without a period wrapper.
  const incidents = rows.length
    ? rows
    : (Array.isArray(root?.incidents) ? root.incidents : []);

  return incidents.filter(event =>
    typeof event?.type === 'string' && event.type.trim().length > 0
  ).map(event => {
    const rawMinute = event.minute ?? event.minute_number;
    return {
      id: event.id || null,
      team: event.team === 'home' || event.team === 'away' ? event.team : null,
      minute: parseMinute(rawMinute),
      minuteLabel: formatMinuteLabel(rawMinute),
      type: String(event.type).trim().toLowerCase(),
      reason: event.reason ? String(event.reason) : null,
      description: event.description ? String(event.description) : null,
      period: event.period ? String(event.period) : null,
      player: event.player?.name || null,
      assist: event.assist_player?.name || null,
      homeScore: asNumber(event.home_score),
      awayScore: asNumber(event.away_score)
    };
  });
}

function createFlashscoreAdapter(options = {}) {
  const baseUrl = String(options.baseUrl || '').replace(/\/$/, '');
  const apiKey = options.apiKey || '';
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || 10000));
  const cacheMs = Math.max(0, Number(options.cacheMs ?? 20000));
  const maxCacheEntries = Math.max(1, Number(options.maxCacheEntries ?? 100));
  const cache = new Map();

  async function get(path, params = {}) {
    if (!baseUrl) throw new Error('FLASHSCORE_BASE_URL is not configured');
    if (!apiKey) throw new Error('FLASHSCORE_API_KEY is not configured');
    const url = new URL(path, `${baseUrl}/`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const cacheKey = url.toString();
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheMs) return cached.value;
    if (cached) cache.delete(cacheKey);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const response = await fetch(url, { headers, signal: controller.signal });
      if (!response.ok) {
        const error = new Error(`Flashscore scraper HTTP ${response.status}`);
        error.status = response.status;
        error.retryAfter = response.headers.get('retry-after');
        throw error;
      }
      const value = await response.json();
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // Preserve the original network-fetch time when this payload is served from cache.
        Object.defineProperty(value, '__adapterFetchedAt', {
          value: new Date().toISOString(),
          enumerable: false,
          configurable: true
        });
      }
      if (cacheMs) {
        // Bound memory use when match IDs rotate throughout a long-running process.
        for (const [key, entry] of cache) {
          if (Date.now() - entry.at >= cacheMs) cache.delete(key);
        }
        if (!cache.has(cacheKey) && cache.size >= maxCacheEntries) {
          cache.delete(cache.keys().next().value);
        }
        cache.set(cacheKey, { at: Date.now(), value });
      }
      return value;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async getLiveMatches() {
      const payload = await get('/matches/live', { sport: 'football' });
      return normalizeMatches(payload);
    },
    async getLiveUpdates() {
      return get('/matches/live-updates', { sport: 'football' });
    },
    async getStatistics(matchId) {
      if (matchId === null || matchId === undefined || String(matchId).trim() === '') {
        throw new TypeError('matchId is required');
      }
      const payload = await get('/matches/statistics', { match: matchId });
      return normalizeStatistics(payload);
    },
    async getSummary(matchId) {
      if (matchId === null || matchId === undefined || String(matchId).trim() === '') {
        throw new TypeError('matchId is required');
      }
      const payload = await get('/matches/summary', { match: matchId });
      return normalizeIncidents(payload);
    }
  };
}

module.exports = {
  createFlashscoreAdapter,
  flattenMatches,
  normalizeMatches,
  normalizeMatch,
  normalizeStatistics,
  normalizeIncidents,
  parseMinute,
  formatMinuteLabel,
  normalizeStatus
};
