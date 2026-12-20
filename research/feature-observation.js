'use strict';

const { createHash } = require('node:crypto');

const FEATURE_SCHEMA_VERSION = 'live-features-v1';
const BASE_FEATURES = [
  'xg', 'shotsOnTarget', 'shots', 'dangerousAttacks', 'attacks', 'possession'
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
  let number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && value.trim()) {
    number = Number(value.trim());
  } else {
    return null;
  }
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

function cleanForecastInput(input = {}) {
  const output = cleanFeatures(input);
  // These bounded league-context adjustments are consumed by the live model
  // but are not raw provider metrics. Preserve them separately from the
  // six-factor feature vector so a stored observation can explain the exact
  // forecast inputs without silently dropping derived model context.
  for (const key of ['leagueStrengthShareAdjustment', 'leagueStrengthTotalAdjustment']) {
    const value = input[key];
    const number = value == null || value === '' ? null : Number(value);
    output[key] = Number.isFinite(number) ? number : null;
  }
  return output;
}

function buildFeatureProvenance(features = {}, sources = []) {
  const keys = [...BASE_FEATURES, ...SIDE_FEATURES, ...CONTEXT_FEATURES];
  const provenance = {};
  for (const key of keys) {
    const finalValue = finiteMetric(features[key], key);
    if (finalValue == null) {
      provenance[key] = null;
      continue;
    }
    // A merged value may be present in multiple providers. Prefer a fresh
    // exact-value source, then the youngest known stats age; preserve input
    // order only as the final tie-breaker (normally primary-provider priority).
    const matches = sources.filter(source => {
      const sourceValue = finiteMetric(source?.features?.[key], key);
      return sourceValue != null && sourceValue === finalValue;
    });
    matches.sort((a, b) => {
      const staleOrder = Number(a?.stale === true) - Number(b?.stale === true);
      if (staleOrder !== 0) return staleOrder;
      const ageA = Number.isFinite(Number(a?.statsAgeMs)) && Number(a.statsAgeMs) >= 0
        ? Number(a.statsAgeMs) : Infinity;
      const ageB = Number.isFinite(Number(b?.statsAgeMs)) && Number(b.statsAgeMs) >= 0
        ? Number(b.statsAgeMs) : Infinity;
      return ageA - ageB;
    });
    const match = matches[0];
    const updatedAt = typeof match?.updatedAt === 'string' &&
      Number.isFinite(Date.parse(match.updatedAt))
      ? new Date(Date.parse(match.updatedAt)).toISOString() : null;
    const statsAgeMs = match?.statsAgeMs != null &&
      Number.isFinite(Number(match.statsAgeMs)) && Number(match.statsAgeMs) >= 0
      ? Number(match.statsAgeMs) : null;
    provenance[key] = match ? {
      provider: typeof match.provider === 'string' ? match.provider : null,
      updatedAt,
      stale: match.stale === true,
      statsAgeMs
    } : null;
  }
  return provenance;
}

function cleanForecastContext(input = {}) {
  const numberOrNull = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const read = (market, keys) => {
    const source = market && typeof market === 'object' ? market : {};
    return Object.fromEntries(keys.map(key => [key, numberOrNull(source[key])]));
  };
  const period = value => {
    const source = value && typeof value === 'object' ? value : {};
    return {
      total: read(source.total, [
        'momentumAdjustment', 'momentumWindowMinutes', 'remainingMinutes', 'metricCoverage'
      ]),
      home: read(source.home, [
        'eventAdjustment', 'leagueShareAdjustment', 'metricCoverage'
      ]),
      away: read(source.away, [
        'eventAdjustment', 'leagueShareAdjustment', 'metricCoverage'
      ])
    };
  };
  return {
    firstHalf: period(input.firstHalf),
    secondHalf: period(input.secondHalf)
  };
}

function probabilityPercent(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100
    ? Math.round(number * 10) / 10 : null;
}

function buildForecastTrace(input = {}) {
  const trace = {};
  for (const [market, stages] of Object.entries(input)) {
    if (!stages || typeof stages !== 'object' || Array.isArray(stages)) continue;
    trace[market] = {
      rawProbability: probabilityPercent(stages.rawProbability),
      calibratedProbability: probabilityPercent(stages.calibratedProbability),
      displayedProbability: probabilityPercent(stages.displayedProbability)
    };
  }
  return trace;
}


function stableJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Canonical JSON cannot contain non-finite numbers.');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new TypeError('Canonical JSON contains an unsupported value.');
  }
  if (ancestors.has(value)) throw new TypeError('Canonical JSON cannot contain circular references.');
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Canonical JSON accepts only plain objects and arrays.');
    }
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return '[' + value.map(item => stableJson(item, ancestors)).join(',') + ']';
    }
    const keys = Object.keys(value).sort();
    return '{' + keys.map(key =>
      JSON.stringify(key) + ':' + stableJson(value[key], ancestors)
    ).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

function buildObservationEnvelope(observationKey, observation) {
  if (typeof observationKey !== 'string' || !observationKey.trim() ||
      !observation || typeof observation !== 'object' || Array.isArray(observation)) {
    return { available: false, reason: 'Observation key and object payload are required.' };
  }

  // Capture time records first observation, not a semantic feature revision.
  // Excluding it makes retries of unchanged data idempotent across polling cycles.
  const { capturedAt, ...revisionContent } = observation;
  const canonicalPayload = stableJson(revisionContent);
  const payloadHash = createHash('sha256').update(canonicalPayload).digest('hex');

  return {
    available: true,
    observationKey,
    payloadHash,
    capturedAt: typeof capturedAt === 'string' ? capturedAt : null,
    revisionContent,
    canonicalPayload
  };
}

function latestValidProviderTimestamp(sources = []) {
  let latestMs = -Infinity;
  let latestIso = null;
  for (const source of Array.isArray(sources) ? sources : []) {
    if (typeof source?.updatedAt !== 'string') continue;
    const timestampMs = Date.parse(source.updatedAt);
    if (!Number.isFinite(timestampMs) || timestampMs <= latestMs) continue;
    latestMs = timestampMs;
    latestIso = new Date(timestampMs).toISOString();
  }
  return latestIso;
}

function buildFeatureObservation(input = {}) {
  const match = input.match || {};
  const requiredInteger = value => {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) ? value : null;
    }
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    if (!normalized || !/^\d+$/.test(normalized)) return null;
    const number = Number(normalized);
    return Number.isSafeInteger(number) ? number : null;
  };
  const period = requiredInteger(input.period);
  const minute = requiredInteger(match.minute);
  const addedMinute = match.addedMinute == null || match.addedMinute === ''
    ? 0 : requiredInteger(match.addedMinute);
  const homeScore = requiredInteger(match.homeScore);
  const awayScore = requiredInteger(match.awayScore);
  const capturedMs = Date.parse(input.capturedAt || '');
  const providerUpdatedMs = typeof input.providerUpdatedAt === 'string'
    ? Date.parse(input.providerUpdatedAt) : NaN;
  const providerUpdatedAt = Number.isFinite(providerUpdatedMs)
    ? new Date(providerUpdatedMs).toISOString() : null;

  if (!match.id || ![1, 2].includes(period) ||
      !Number.isInteger(minute) || minute < 0 ||
      !Number.isInteger(addedMinute) || addedMinute < 0 ||
      !Number.isInteger(homeScore) || homeScore < 0 ||
      !Number.isInteger(awayScore) || awayScore < 0 ||
      !Number.isFinite(capturedMs)) {
    return {
      available: false,
      reason: 'Unverified match clock, period, score, or capture timestamp.'
    };
  }

  const features = cleanFeatures(input.features);
  const forecastInputs = input.forecastInputs && typeof input.forecastInputs === 'object'
    ? {
        firstHalf: cleanForecastInput(input.forecastInputs.firstHalf),
        secondHalf: cleanForecastInput(input.forecastInputs.secondHalf)
      }
    : null;
  const provenance = buildFeatureProvenance(features, input.featureSources);
  const forecastTrace = buildForecastTrace(input.forecastTrace);
  const forecastContext = cleanForecastContext(input.forecastContext);
  const availableBaseFeatures = BASE_FEATURES.filter(key => features[key] != null);
  const sources = Array.isArray(input.sources) ? input.sources.map(source => ({
    provider: typeof source?.provider === 'string' ? source.provider : null,
    updatedAt: typeof source?.updatedAt === 'string' ? source.updatedAt : null,
    stale: source?.stale === true
  })) : [];

  const minuteBucket = Math.floor((minute + addedMinute) / 5);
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
      providerUpdatedAt,
      isStale: input.isStale === true || sources.some(source => source.stale),
      metricCoverage: availableBaseFeatures.length / BASE_FEATURES.length,
      availableBaseFeatures,
      features,
      forecastInputs,
      forecastContext,
      featureProvenance: provenance,
      forecastTrace,
      sources
    }
  };
}

module.exports = {
  FEATURE_SCHEMA_VERSION,
  BASE_FEATURES,
  buildFeatureObservation,
  buildFeatureProvenance,
  buildForecastTrace,
  buildObservationEnvelope,
  latestValidProviderTimestamp,
  stableJson
};
