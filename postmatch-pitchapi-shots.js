'use strict';

const FINAL_STATUSES = new Set([
  'finished', 'ft', 'fulltime', 'aet', 'afterextratime', 'afterpenalties'
]);

function normalizeStatus(status) {
  return String(status || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function validScore(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return false;
  return Number.isSafeInteger(Number(value));
}

/**
 * Rebuild only a verified PitchAPI match context from a persisted final result.
 * Never guess provider IDs from the app's internal match ID or team names.
 */
function buildPitchApiPostMatchContext(result) {
  if (!result || typeof result !== 'object') return null;
  if (!FINAL_STATUSES.has(normalizeStatus(result.status))) return null;
  if (!validScore(result.homeScore) || !validScore(result.awayScore)) return null;

  const identity = result.statistics?._fixtureIdentity;
  if (!identity || typeof identity !== 'object') return null;

  const matchIds = identity.providerMatchIds && typeof identity.providerMatchIds === 'object'
    ? identity.providerMatchIds : {};
  const teamProviders = identity.providerTeamIds && typeof identity.providerTeamIds === 'object'
    ? identity.providerTeamIds : {};
  const pitchTeams = teamProviders.pitchapi;
  if (!pitchTeams || typeof pitchTeams !== 'object') return null;

  // An explicit PitchAPI match ID is authoritative. The legacy providerMatchId
  // fallback is allowed only when the recorded primary provider is PitchAPI.
  const providerId = matchIds.pitchapi != null && String(matchIds.pitchapi).trim()
    ? String(matchIds.pitchapi).trim()
    : identity.provider === 'pitchapi' && identity.providerMatchId != null &&
      String(identity.providerMatchId).trim() !== String(result.matchId || '').trim()
      ? String(identity.providerMatchId).trim() : '';
  const homeTeamId = pitchTeams.home == null ? '' : String(pitchTeams.home).trim();
  const awayTeamId = pitchTeams.away == null ? '' : String(pitchTeams.away).trim();
  if (!providerId || !homeTeamId || !awayTeamId || homeTeamId === awayTeamId) return null;

  return {
    id: String(result.matchId || ''),
    provider: 'pitchapi',
    providerMatchId: providerId,
    providerMatchIds: { pitchapi: providerId },
    providerTeamIds: { pitchapi: { home: homeTeamId, away: awayTeamId } },
    home: result.home || '',
    away: result.away || '',
    status: result.status,
    homeScore: Number(result.homeScore),
    awayScore: Number(result.awayScore),
    finishedAt: result.finishedAt || null
  };
}


const POST_MATCH_INITIAL_DELAY_MS = 30 * 60 * 1000;

/**
 * Decide whether a completed fixture is eligible for another post-match
 * attempt. The caller persists nextAttemptAt in result.statistics metadata.
 * Empty responses are deliberately not treated as permanent no-data.
 */
function getPostMatchShotRetryPlan(result, nowMs = Date.now()) {
  if (!buildPitchApiPostMatchContext(result)) return null;
  const state = result.statistics?._postMatchShotIngestion;
  if (state?.status === 'complete') {
    return { due: false, reason: 'complete', nextAttemptAt: null };
  }

  const explicitNext = state?.nextAttemptAt ? Date.parse(state.nextAttemptAt) : NaN;
  const finishedAt = Date.parse(result.finishedAt || '');
  if (!Number.isFinite(finishedAt) || !Number.isFinite(nowMs)) return null;

  const firstEligibleAt = finishedAt + POST_MATCH_INITIAL_DELAY_MS;
  const nextAttemptAt = Number.isFinite(explicitNext)
    ? Math.max(firstEligibleAt, explicitNext) : firstEligibleAt;

  return {
    due: nowMs >= nextAttemptAt,
    reason: nowMs < firstEligibleAt ? 'post_match_ingestion_wait' :
      nowMs < nextAttemptAt ? 'retry_backoff' : 'eligible',
    nextAttemptAt: new Date(nextAttemptAt).toISOString()
  };
}

function schedulePostMatchShotRetry({ finishedAt, attempts = 0, outcome = 'empty', nowMs = Date.now() }) {
  const finished = Date.parse(finishedAt || '');
  if (!Number.isFinite(finished) || !Number.isFinite(nowMs)) return null;
  const safeAttempts = Number.isInteger(attempts) && attempts >= 0 ? attempts : 0;
  const multiplier = Math.pow(2, Math.min(safeAttempts, 5));
  const baseDelay = outcome === 'rate_limit' ? 30 * 60 * 1000 :
    outcome === 'error' ? 5 * 60 * 1000 : POST_MATCH_INITIAL_DELAY_MS;
  const delay = Math.min(24 * 60 * 60 * 1000, baseDelay * multiplier);
  return new Date(Math.max(nowMs + delay, finished + POST_MATCH_INITIAL_DELAY_MS)).toISOString();
}

function isValidShotXg(value) {
  return !!value && value.schemaVersion === 1 &&
    value.source === 'pitchapi_shots' &&
    Number.isFinite(value.homeXg) && value.homeXg >= 0 &&
    Number.isFinite(value.awayXg) && value.awayXg >= 0 &&
    Number.isFinite(value.totalXg) && value.totalXg >= 0 &&
    Number.isInteger(value.homeShotsWithXg) && value.homeShotsWithXg >= 0 &&
    Number.isInteger(value.awayShotsWithXg) && value.awayShotsWithXg >= 0;
}

/**
 * Add verified shot data to the shadow namespace without touching score,
 * events, model features, or any existing statistics.
 */
function mergePostMatchShotXg(result, shotXg, fetchedAt = new Date().toISOString()) {
  if (!buildPitchApiPostMatchContext(result) || !isValidShotXg(shotXg)) return null;
  const statistics = result.statistics && typeof result.statistics === 'object'
    ? result.statistics : {};
  const shadow = statistics.shadow && typeof statistics.shadow === 'object'
    ? statistics.shadow : {};
  return {
    ...result,
    statistics: {
      ...statistics,
      shadow: {
        ...shadow,
        shotXg: { ...shotXg, fetchedAt: shotXg.fetchedAt || fetchedAt }
      }
    }
  };
}


/**
 * Attach post-match shot xG to a historical snapshot as retrospective-only
 * evidence. It must never be mistaken for data available to the live model.
 */
function mergeRetrospectiveShotXgIntoModelFeatures(modelFeatures, shotXg) {
  if (!isValidShotXg(shotXg)) return null;
  const features = modelFeatures && typeof modelFeatures === 'object' &&
    !Array.isArray(modelFeatures) ? modelFeatures : {};
  const shadow = features.shadow && typeof features.shadow === 'object' &&
    !Array.isArray(features.shadow) ? features.shadow : {};
  return {
    ...features,
    shadow: {
      ...shadow,
      shotXg: {
        ...shotXg,
        retrospectiveOnly: true,
        availableAtPredictionTime: false
      }
    }
  };
}

module.exports = {
  buildPitchApiPostMatchContext,
  mergePostMatchShotXg,
  mergeRetrospectiveShotXgIntoModelFeatures,
  isValidShotXg,
  getPostMatchShotRetryPlan,
  schedulePostMatchShotRetry
};
