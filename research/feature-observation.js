'use strict';

const FEATURE_SCHEMA_VERSION = 'live-features-v1';
const BASE_FEATURES = [
  'xg',
  'shotsOnTarget',
  'shots',
  'dangerousAttacks',
  'attacks',
  'possession'
];
const SIDE_FEATURES = [
  'xgHome', 'xgAway',
  'shotsOnTargetHome', 'shotsOnTargetAway',
  'shotsHome', 'shotsAway',
  'dangerousAttacksHome', 'dangerousAttacksAway',
  'attacksHome', 'attacksAway',
  'possessionHome', 'possessionAway'
];
const CONTEXT_FEATURES = [
  'corners', 'cornersHome', 'cornersAway',
  'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
  'redCards', 'redCardsHome', 'redCardsAway',
  'bigChances', 'bigChancesHome', 'bigChancesAway'
];

function finiteMetric(value, key) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  if (key.toLowerCase().includes('possession') && number > 100) return null;
  return number;
}

function cleanFeatures(input = {}) {
  const output = {};
  for (const key of [...BASE_FEATURES, ...SIDE_FEATURES, ...CONTEXT_FEATURES]) {
    output[key] = finiteMetric(input[key], key);
  }
  return output;
}

function buildFeatureObservation(input) {
  const match = input?.match || {};
  const period = Number(input?.period);
  const minute = Number(match.minute);
  const addedMinute = Number(match.addedMinute || 0);
  const homeScore = Number(match.homeScore);
  const awayScore = Number(match.awayScore);
  const capturedAt = input?.capturedAt;
  const capturedMs = Date.parse(capturedAt || '');

  if (!match.id || ![1, 2].includes(period) ||
      !Number.isInteger(minute) || minute < 0 ||
      !Number.isInteger(addedMinute) || addedMinute < 0 ||
      !Number.isInteger(homeScore) || homeScore < 0 ||
      !Number.isInteger(awayScore) || awayScore < 0 ||
      !Number.isFinite(capturedMs)) {
    return { available: false, reason: 'Unverified match clock, period, score, or capture timestamp.' };
  }

  const features = cleanFeatures(input.features);
  const availableBaseFeatures = BASE_FEATURES.filter(key => features[key] != null);
  const sources = Array.isArray(input.sources) ? input.sources.map(source => ({
    provider: typeof source?.provider === 'string' ? source.provider : null,
    updatedAt: typeof source?.updatedAt === 'string' ? source.updatedAt : null,
    stale: source?.stale === true
  })) : [];

  const minuteBucket = Math.floor((minute + addedMinute / 10) / 5);
  const score = `${homeScore}-${awayScore}`;
  const observationKey = [
    match.id, period, minuteBucket, score, FEATURE_SCHEMA_VERSION
  ].join(':');

  return {
    available: true,
    observationKey,
    observation: {
      matchId: String(match.id),
      period,
      minute,
      addedMinute,
      homeScore,
      awayScore,
      league: typeof match.league === 'string' && match.league.trim()
        ? match.league.trim() : null,
      featureSchemaVersion: FEATURE_SCHEMA_VERSION,
      capturedAt: new Date(capturedMs).toISOString(),
      providerUpdatedAt: typeof input.providerUpdatedAt === 'string'
        ? input.providerUpdatedAt : null,
      isStale: input.isStale === true || sources.some(source => source.stale),
      metricCoverage: availableBaseFeatures.length / BASE_FEATURES.length,
      availableBaseFeatures,
      features,
      sources
    }
  };
}

module.exports = {
  FEATURE_SCHEMA_VERSION,
  BASE_FEATURES,
  buildFeatureObservation
};
