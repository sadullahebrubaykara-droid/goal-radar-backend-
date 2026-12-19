'use strict';

const THRESHOLDS = Object.freeze([65, 70, 75, 80, 85, 90, 95]);
const MARKET_KEYS = Object.freeze([
  'first_half_total_yes',
  'first_half_total_no',
  'first_half_home_yes',
  'first_half_away_yes',
  'second_half_total_yes',
  'second_half_total_no',
  'second_half_home_yes',
  'second_half_away_yes'
]);

function normalizeFollowAlertPreferences(input = {}) {
  const matchId = String(input.matchId || '').trim();
  if (!matchId || matchId.length > 160) {
    return { valid: false, error: 'Geçerli bir maç kimliği gerekli.' };
  }
  if (!Array.isArray(input.markets) || input.markets.length > MARKET_KEYS.length) {
    return { valid: false, error: 'Bildirim seçenekleri geçersiz.' };
  }
  if (!Array.isArray(input.thresholds) || input.thresholds.length > THRESHOLDS.length) {
    return { valid: false, error: 'Bildirim eşikleri geçersiz.' };
  }
  const markets = [...new Set(input.markets.map(value => String(value)))];
  const thresholds = [...new Set(input.thresholds.map(Number))].sort((a, b) => a - b);
  if (markets.some(value => !MARKET_KEYS.includes(value)) ||
      thresholds.some(value => !THRESHOLDS.includes(value))) {
    return { valid: false, error: 'Desteklenmeyen seçenek veya yüzde eşiği.' };
  }
  return {
    valid: true,
    value: {
      match_id: matchId,
      market_keys: markets,
      thresholds,
      enabled: input.enabled !== false && markets.length > 0 && thresholds.length > 0
    }
  };
}

function marketProbability(analysis, marketKey) {
  const match = /^(first|second)_half_(total|home|away)_(yes|no)$/.exec(String(marketKey));
  if (!match || !analysis || analysis.dataFreshness === 'provider_stale') return null;
  const half = match[1] === 'first' ? analysis.firstHalf : analysis.secondHalf;
  const market = half && half[match[2]];
  if (!market || market.available !== true) return null;
  const probability = Number(market.olur);
  if (!Number.isFinite(probability) || probability < 0 || probability > 100) return null;
  return match[3] === 'no' ? Math.round((100 - probability) * 10) / 10 : probability;
}

function crossedThresholds(previous, current, thresholds) {
  if (!Number.isFinite(previous) || !Number.isFinite(current) || current <= previous) return [];
  return thresholds.filter(threshold => previous < threshold && current >= threshold);
}

function describeMarket(marketKey) {
  const labels = {
    first_half_total_yes: 'İlk yarı gol olur',
    first_half_total_no: 'İlk yarı gol olmaz',
    first_half_home_yes: 'İlk yarı ev sahibi gol atar',
    first_half_away_yes: 'İlk yarı deplasman gol atar',
    second_half_total_yes: 'İkinci yarı gol olur',
    second_half_total_no: 'İkinci yarı gol olmaz',
    second_half_home_yes: 'İkinci yarı ev sahibi gol atar',
    second_half_away_yes: 'İkinci yarı deplasman gol atar'
  };
  return labels[marketKey] || 'Maç bildirimi';
}

module.exports = {
  THRESHOLDS,
  MARKET_KEYS,
  normalizeFollowAlertPreferences,
  marketProbability,
  crossedThresholds,
  describeMarket
};
