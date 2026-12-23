'use strict';

const BASE_URL = 'https://raw.githubusercontent.com/openfootball/football.json/master';
const ALLOWED_LEAGUES = new Set(['tr.1']);
const SEASON_PATTERN = /^20(\d{2})-(\d{2})$/;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 12;
const cache = new Map();

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTeam(value) {
  return cleanText(value).toLocaleLowerCase('en').replace(/[^a-z0-9]+/g, ' ').trim();
}

function validScore(value) {
  return Array.isArray(value) && value.length === 2 &&
    value.every(item => item !== null && item !== undefined && String(item).trim() !== '' &&
      Number.isSafeInteger(Number(item)) && Number(item) >= 0);
}

function normalizeOpenFootballPayload(payload, league, season) {
  if (!payload || !Array.isArray(payload.matches)) {
    throw new Error('OpenFootball yanıtında matches dizisi bulunamadı.');
  }
  const seen = new Set();
  const matches = [];
  for (const item of payload.matches) {
    const date = cleanText(item?.date);
    const home = cleanText(item?.team1);
    const away = cleanText(item?.team2);
    const ft = item?.score?.ft;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !home || !away || !validScore(ft)) continue;
    const homeScore = Number(ft[0]);
    const awayScore = Number(ft[1]);
    const key = [date, normalizeTeam(home), normalizeTeam(away)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({
      source: 'openfootball',
      sourceLicense: 'CC0-1.0',
      league,
      season,
      date,
      home,
      away,
      homeScore,
      awayScore,
      status: 'finished',
      halfTimeScore: validScore(item?.score?.ht)
        ? { home: Number(item.score.ht[0]), away: Number(item.score.ht[1]) }
        : null,
      round: cleanText(item?.round) || null
    });
  }
  matches.sort((a, b) => a.date.localeCompare(b.date) ||
    a.home.localeCompare(b.home) || a.away.localeCompare(b.away));
  return matches;
}

async function loadOpenFootballMatches({ league = 'tr.1', season = '2025-26', fetchImpl = fetch, now = Date.now() } = {}) {
  if (!ALLOWED_LEAGUES.has(league)) {
    const error = new Error('Bu lig kodu henüz izin verilen listede değil.');
    error.statusCode = 400;
    throw error;
  }
  const seasonMatch = season.match(SEASON_PATTERN);
  const seasonStart = seasonMatch ? 2000 + Number(seasonMatch[1]) : null;
  const seasonEnd = seasonMatch ? Number(seasonMatch[2]) : null;
  if (!seasonMatch || seasonEnd !== (seasonStart + 1) % 100 ||
      seasonStart < 2000 || seasonStart > new Date(now).getUTCFullYear() + 1) {
    const error = new Error('Sezon YYYY-YY biçiminde olmalı.');
    error.statusCode = 400;
    throw error;
  }
  const key = league + ':' + season;
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return { matches: cached.matches, cached: true, fetchedAt: cached.fetchedAt };
  }
  const url = BASE_URL + '/' + encodeURIComponent(season) + '/' + encodeURIComponent(league) + '.json';
  const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    const error = new Error('OpenFootball veri kaynağı HTTP ' + response.status);
    error.statusCode = 502;
    throw error;
  }
  const payload = await response.json();
  const matches = normalizeOpenFootballPayload(payload, league, season);
  const fetchedAt = new Date(now).toISOString();
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, { at: now, fetchedAt, matches });
  return { matches, cached: false, fetchedAt };
}

function clearOpenFootballCache() {
  cache.clear();
}

module.exports = { loadOpenFootballMatches, normalizeOpenFootballPayload, clearOpenFootballCache };
