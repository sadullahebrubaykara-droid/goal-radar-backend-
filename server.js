'use strict';

const { evaluateChronologicalEnsemble, evaluateLiveDecisionPoints } = require('./prediction-ensemble-backtest');
const { calculateVakyrThreat, buildShadowComparison } = require('./vakyr-shadow');
const { loadOpenFootballMatches } = require('./openfootball-results');

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { shouldPruneMissingFixture } = require('./fixture-retention');
const { estimateHistoricalGoalProbability, estimateHistoricalIntervalGoalProbability } = require('./historical-baseline');
const { resolveClockTimestamp, applyEstimatedClock, unwrapLiveSnapshot, extractClock, hasScoreClockContradiction } = require('./live-clock');
const { aggregatePitchShotXg } = require('./pitchapi-shots');
const { MODEL_METRICS, buildWeightedSignal } = require('./goal-model-weights');
const {
  buildPitchApiPostMatchContext,
  mergePostMatchShotXg,
  mergeRetrospectiveShotXgIntoModelFeatures,
  getPostMatchShotRetryPlan,
  schedulePostMatchShotRetry
} = require('./postmatch-pitchapi-shots');

const env = process.env;
const PORT = Number(env.PORT || 10000);
const BUILD_ID = 'gp-2026-12-21-retrospective-shot-xg-link-v1';
const API_KEY = String(env.PITCHAPI_KEY || env.PITCHAPI_API_KEY || '').trim();
const API_BASE = 'https://api.pitchapi.dev/v1'; // PitchAPI'nin resmi v1 adresi; Render ortam değişkenindeki hatalı base URL 404 üretmesin.
const GOAL_API_KEY = String(env.GOAL_API_KEY || '').trim();
const SPORTAPI_KEY = String(env.SPORTAPI_KEY || '').trim();
const BBS_API_KEY = String(env.BBS_API_KEY || '').trim();
const API_FOOTBALL_KEY = String(env.APIFOOTBALL_API_KEY || '').trim();
const ADMIN_KEY = String(env.ADMIN_KEY || '').trim();
const SUPABASE_URL = String(
  env.SUPABASE_URL || 'https://tqbkdafqozioabjfdutc.supabase.co'
).replace(/\/$/, '');
const SUPABASE_SERVICE_ROLE_KEY = String(
  env.SUPABASE_SERVICE_ROLE_KEY || ''
).trim();


const FIXTURE_MS = 180000;
// Canlı akış (SSE) önceliklidir; kontrol döngüsü kısa tutulur.
const LIVE_MS = 5000;
const PREMATCH_MS = 900000;
// Önceki 7 sn global bekleme ve 6/dk canlı kota, maç sayısı arttıkça
// her maçın dakikasını dakikalarca geriden getiriyordu. Sağlayıcı hesabının
// güncel plan limiti esas alınır; canlı akışlarda gereksiz yapay bekleme yoktur.
const REQUEST_GAP_MS = 500;
const LIVE_REQUESTS_PER_MINUTE = 600;
let pitchApiCallsDay = new Date().toISOString().slice(0, 10);
let pitchApiCallsToday = 0;
const HISTORY_LIMIT = 5000;

const FINISHED = [
  'finished', 'ft', 'full_time', 'fulltime',
  'aet', 'after_extra_time', 'after_penalties'
];

const DEAD = ['cancelled', 'canceled', 'abandoned', 'postponed'];

const LIVE = [
  'live', 'started', 'in_play', 'inplay', 'in_progress', 'inprogress',
  '1h', '2h', 'first_half', 'second_half',
  'firsthalf', 'secondhalf', 'first_half_in_progress',
  'second_half_in_progress', 'halftime', 'half_time',
  'ht', 'break', 'extra_time', 'extra_time_first_half',
  'extra_time_second_half', 'et', 'penalties', 'penalty',
  'penalty_shootout'
];

const matches = new Map();
// A single contradictory terminal response must not remove a match that was
// already confirmed live. Require repeated, stable terminal confirmation.
const terminalStatusChecks = new Map();
// Reserve most of the daily quota for fixtures and statistics.
// Live snapshots are capped at six/minute; the global request gap applies to all PitchAPI calls.
const liveRequestTimestamps = [];
const analyses = new Map();
const completed = new Map();
const preMatchAnalyses = new Map();
const predictionHistory = [];
const resultHistory = [];
const notificationEvents = [];
const notificationTokens = new Map();
let lastFcmTestAt = 0;
const sentRedCardNotifications = new Set();
const lastScore = new Map();
const lastSnapshot = new Map();
const halfTimeGoals = new Map();
const halfTimeScores = new Map();
const halfTimeStats = new Map();
const lastPeriod = new Map();
const sportApiStatsCache = new Map();
const pitchApiStatsCache = new Map();
const pitchApiShotXgCache = new Map();
const pitchApiShotXgDiagnostics = {
  attempts: 0, successes: 0, emptyResponses: 0,
  missingMatchIdChecks: 0, missingTeamIdChecks: 0,
  missingIdentityMatchIds: new Set(), errors: 0,
  lastAttemptAt: null, lastSuccessAt: null, lastStatus: 'not_checked'
};
const MAX_TRACKED_MISSING_SHOT_XG_IDENTITIES = 250;
function trackMissingShotXgIdentity(matchId) {
  // Keep diagnostic cardinality bounded on a long-running service.
  if (pitchApiShotXgDiagnostics.missingIdentityMatchIds.size < MAX_TRACKED_MISSING_SHOT_XG_IDENTITIES) {
    pitchApiShotXgDiagnostics.missingIdentityMatchIds.add(String(matchId));
  }
}
const pitchLiveStreams = new Map();
const pitchLiveSnapshots = new Map();
const goalApiStatsCache = new Map();
const goalApiStatsDiagnostics = {
  attempts: 0, successes: 0, emptyResponses: 0, errors: 0,
  lastAttemptAt: null, lastSuccessAt: null, lastStatus: 'not_checked',
  lastHttpStatus: null, lastFixtureId: null, lastResponseKeys: [],
  lastDataType: null, lastDataKeys: [], lastArrayLength: null,
  lastFirstItemKeys: [], lastStatCount: null
};
const matchDetailsCache = new Map();
const matchSquadCache = new Map();
const goalLeagueLookupCache = new Map();
const goalLeagueDetailsCache = new Map();
const pitchLeagueSeasonCache = new Map();
const pitchLeagueTableCache = new Map();
let goalLeaguesCache = { at: 0, rows: [] };
let goalApiStatsDay = new Date().toISOString().slice(0, 10);
let goalApiStatsCalls = 0;
let sportApiStatsDay = new Date().toISOString().slice(0, 10);
let sportApiStatsCalls = 0;

const providerPollAt = { goal: 0, sport: 0, bbs: 0 };

const backupProviderCooldownUntil = { goal: 0, sportapi: 0, bigballsdata: 0 };

function backupProviderCoolingDown(provider, currentTime = Date.now()) {
  return Number(backupProviderCooldownUntil[provider] || 0) > currentTime;
}

function nextUtcMonthStart(currentTime = Date.now()) {
  const date = new Date(currentTime);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

function backupProviderKey(label) {
  const value = String(label || '').toLowerCase();
  if (value.includes('goal api')) return 'goal';
  if (value.includes('sportapi')) return 'sportapi';
  if (value.includes('bigballsdata')) return 'bigballsdata';
  return null;
}

const providerStatus = { goal: 'not_checked', sportapi: 'not_checked', bigballsdata: 'not_checked', pitchStats: 'not_checked', pitchStatsOk: 0, pitchLiveStatsOk: 0, pitchStatsErrors: 0, pitchStatsEmpty: 0, goalStats: 'not_checked', sportapiStats: 'not_checked', pitchFixtures: { status: 'not_checked', lastAttemptAt: null, successfulDates: 0, emptyDates: 0, matchCount: 0, error: null }, pitchFixtureMatching: { checks: 0, lastChecks: [] }, snapshotWrites: 0, snapshotWriteErrors: 0 };

const state = {
  fixtureAt: null,
  liveAt: null,
  apiError: null,
  pausedUntil: 0,
  lastFixtureError: null,
  lastLiveError: null,
  lastRefreshStarted: null
};

let requestChain = Promise.resolve();
let lastRequestAt = 0;
let refreshBusy = false;
let firebaseAccessToken = null;
let firebaseAccessTokenExpiresAt = 0;
// Keep notification failures from retrying on every match event. This cooldown
// applies only to push notifications; admin/moderator Firebase calls can retry.
let fcmNotificationCooldownUntil = 0;
let supabaseReady = false;

function supabaseConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}

function persistenceMode() {
  if (supabaseReady) return 'supabase';
  return supabaseConfigured() ? 'supabase_setup_required' : 'memory_only';
}

async function supabaseRequest(path, options = {}) {
  if (!supabaseConfigured()) return null;

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY,
    accept: 'application/json'
  };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (options.prefer) headers.prefer = options.prefer;

  const response = await fetch(SUPABASE_URL + '/rest/v1/' + path, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const message = await response.text().catch(() => '');
    throw new Error('Supabase HTTP ' + response.status + ': ' + message.slice(0, 300));
  }

  if (response.status === 204) return null;
  return response.json().catch(() => null);
}

function isSnapshotResolved(row) {
  if (typeof row?.resolved === 'boolean') return row.resolved;
  return typeof row?.outcome === 'boolean';
}

function snapshotToDatabase(row) {
  return {
    id: row.id,
    match_id: row.matchId,
    home: row.home,
    away: row.away,
    league: row.league,
    half: row.half,
    prediction_type: row.predictionType,
    minute: row.minute,
    added_minute: row.addedMinute,
    score: row.score,
    goals_so_far: row.goalsSoFar,
    prediction_phase: row.predictionPhase || (Number(row.goalsSoFar || 0) > 0 ? 'post_goal' : 'pre_goal'),
    model_features: row.modelFeatures || null,
    probability: row.probability,
    outcome: row.outcome,
    resolved: isSnapshotResolved(row),
    created_at: row.createdAt,
    resolved_at: row.resolvedAt || null
  };
}

function snapshotFromDatabase(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    home: row.home,
    away: row.away,
    league: row.league,
    half: row.half,
    predictionType: row.prediction_type,
    minute: row.minute,
    addedMinute: row.added_minute,
    score: row.score,
    goalsSoFar: row.goals_so_far,
    predictionPhase: row.prediction_phase ||
      (Number(row.goals_so_far || 0) > 0 ? 'post_goal' : 'pre_goal'),
    ...(row.model_features && typeof row.model_features === 'object'
      ? { modelFeatures: row.model_features } : {}),
    probability: (() => {
      const value = row.probability;
      if (typeof value === 'number') return Number.isFinite(value) ? value : null;
      if (typeof value !== 'string' || !value.trim()) return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    })(),
    outcome: row.outcome,
    resolved: typeof row.resolved === 'boolean'
      ? row.resolved
      : typeof row.outcome === 'boolean',
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {})
  };
}

const snapshotWriteChains = new Map();
let snapshotBatchCollector = null;

function snapshotChunks(rows, size = 50) {
  const chunks = [];
  for (let index = 0; index < rows.length; index += size) {
    chunks.push(rows.slice(index, index + size));
  }
  return chunks;
}

async function persistSnapshotBatch(rows) {
  if (!supabaseConfigured() || !rows.length) return;
  for (const chunk of snapshotChunks(rows, 50)) {
    try {
      await supabaseRequest(
        'goal_radar_prediction_snapshots?on_conflict=id',
        {
          method: 'POST',
          body: chunk.map(snapshotToDatabase),
          prefer: 'resolution=merge-duplicates,return=minimal'
        }
      );
      providerStatus.snapshotWrites += chunk.length;
    } catch (error) {
      providerStatus.snapshotWriteErrors += chunk.length;
      console.warn('Toplu tahmin Supabase kaydı başarısız:', error.message);
    }
  }
}

async function flushSnapshotBatchCollector(collector, persistBatch = persistSnapshotBatch) {
  // Drain writes that started before collection, then repeatedly flush any
  // updates queued while a batch is in flight. This prevents an older
  // single-row upsert from overwriting a newer resolved snapshot.
  while (true) {
    await Promise.all([...snapshotWriteChains.values()]);
    const rows = [...collector.values()];
    collector.clear();
    if (!rows.length) return;
    await persistBatch(rows);
  }
}

function persistSnapshot(row) {
  if (!supabaseConfigured()) return Promise.resolve();
  if (snapshotBatchCollector) {
    snapshotBatchCollector.set(row.id, row);
    return Promise.resolve();
  }

  // Aynı tahmin satırının ilk kaydı ve sonuç güncellemesi,
  // ağ gecikmesi nedeniyle ters sırada veritabanına yazılmamalı.
  const previous = snapshotWriteChains.get(row.id) || Promise.resolve();
  const write = previous
    .catch(() => {})
    .then(() => supabaseRequest(
      'goal_radar_prediction_snapshots?on_conflict=id',
      {
        method: 'POST',
        body: [snapshotToDatabase(row)],
        prefer: 'resolution=merge-duplicates,return=minimal'
      }
    ))
    .then(() => {
      providerStatus.snapshotWrites += 1;
    })
    .catch(error => {
      providerStatus.snapshotWriteErrors += 1;
      console.warn('Tahmin Supabase kaydı başarısız:', error.message);
    });

  snapshotWriteChains.set(row.id, write);
  return write.finally(() => {
    if (snapshotWriteChains.get(row.id) === write) {
      snapshotWriteChains.delete(row.id);
    }
  });
}

async function attachRetrospectiveShotXgToSnapshots(matchId, shotXg) {
  const targetMatchId = String(matchId || '');
  if (!targetMatchId || !Array.isArray(predictionHistory)) return 0;
  let attached = 0;
  for (const row of predictionHistory) {
    if (String(row.matchId || '') !== targetMatchId) continue;
    const merged = mergeRetrospectiveShotXgIntoModelFeatures(
      row.modelFeatures || {},
      shotXg
    );
    if (!merged) continue;
    row.modelFeatures = merged;
    await persistSnapshot(row);
    attached += 1;
  }
  return attached;
}

function isExtraTimeFinalStatus(status) {
  const normalized = String(status || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['aet', 'afterextratime', 'afterpenalties'].includes(normalized);
}

function isFinalResultStatus(status) {
  const normalized = String(status || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['finished', 'ft', 'fulltime', 'aet', 'afterextratime', 'afterpenalties'].includes(normalized);
}

function reconcilePredictionsWithResults(results = resultHistory) {
  let resolvedCount = 0;
  const grouped = new Map();
  for (const result of results) {
    if (!result?.matchId) continue;
    if (!grouped.has(result.matchId)) grouped.set(result.matchId, []);
    grouped.get(result.matchId).push(result);
  }

  for (const [matchId, candidates] of grouped) {
    // Conflicting provider rows must not let a stale FT record override a
    // cancellation, abandonment, or a different final score for the same match.
    if (candidates.some(row => DEAD.includes(norm(row.status)))) continue;
    const finalRows = candidates.filter(row =>
      isFinalResultStatus(row.status) && totalGoals(row) != null
    );
    if (!finalRows.length) continue;
    const scoreKeys = new Set(finalRows.map(row =>
      String(row.homeScore) + '-' + String(row.awayScore)
    ));
    if (scoreKeys.size !== 1) continue;

    const result = finalRows[0];
    const goals = totalGoals(result);
    const before = predictionHistory.filter(row =>
      row.matchId === matchId &&
      row.predictionType === 'remaining_match' &&
      !isSnapshotResolved(row)
    ).length;
    const isAet = finalRows.some(row => isExtraTimeFinalStatus(row.status));
    // remaining_match is a 90-minute market; AET final scores include extra time.
    if (!isAet) {
      resolvePredictions(matchId, 'remaining_match', goals);
      resolvedCount += before;
    }
    const ht = halfTimeScores.get(matchId);
    if (ht) {
      // If any provider confirms extra time, the final score cannot safely resolve 90-minute second-half markets.
      const resolvableHalfMarkets = isAet
        ? ['first_half_total', 'first_half_home', 'first_half_away']
        : ['first_half_total', 'first_half_home', 'first_half_away',
          'second_half_total', 'second_half_home', 'second_half_away'];
      const beforeHalf = predictionHistory.filter(row =>
        row.matchId === matchId &&
        resolvableHalfMarkets.includes(row.predictionType) &&
        !isSnapshotResolved(row)
      ).length;
      if (resolveHalfTimePredictions(matchId, result.homeScore, result.awayScore, ht, {
        includeSecondHalf: !isAet
      })) {
        resolvedCount += beforeHalf;
      }
    }
  }
  return resolvedCount;
}

function restoreResultRows(rows) {
  if (!Array.isArray(rows)) return [];
  // The database query is newest-first. Keep the newest canonical row for
  // each match_id and retain conflicting duplicate payloads as audit entries.
  const canonicalById = new Map();
  for (const row of rows) {
    if (!row?.match_id) continue;
    const matchId = String(row.match_id);
    const result = {
      matchId,
      home: row.home,
      away: row.away,
      league: row.league || row.statistics?._modelMeta?.league || '',
      homeScore: row.home_score,
      awayScore: row.away_score,
      status: row.status,
      statistics: row.statistics && typeof row.statistics === 'object'
        ? { ...row.statistics }
        : null,
      events: Array.isArray(row.events) ? row.events : [],
      finishedAt: row.finished_at
    };
    // Only verified final football scores belong in completed history.
    // Invalid or non-final rows must not occupy the canonical match key.
    if (!isFinalResultStatus(result.status) || totalGoals(result) == null) continue;
    if (!canonicalById.has(matchId)) {
      canonicalById.set(matchId, result);
      continue;
    }
    const canonical = canonicalById.get(matchId);
    const incomingGoals = totalGoals(result);
    // AET final scores include extra time. If any provider's persisted row
    // confirms extra time, retain that conservative status regardless of
    // database ordering so 90-minute markets cannot be resolved from it.
    const canonicalIsAet = isExtraTimeFinalStatus(canonical.status);
    const incomingIsAet = isExtraTimeFinalStatus(result.status);
    if (canonicalIsAet || incomingIsAet) {
      if (!canonicalIsAet) canonical.status = result.status;
      if (norm(canonical.status) !== norm(result.status)) {
        const statistics = canonical.statistics && typeof canonical.statistics === 'object'
          ? { ...canonical.statistics }
          : {};
        const audit = Array.isArray(statistics._resultAudit) ? [...statistics._resultAudit] : [];
        const identity = result.statistics?._fixtureIdentity || {};
        const provider = identity.provider || 'restored_duplicate';
        const key = ['status', norm(result.status), provider].join('|');
        if (!audit.some(item => item.key === key)) {
          audit.push({
            key,
            reportedStatus: result.status,
            canonicalStatus: canonical.status,
            provider,
            sources: [provider],
            observedAt: result.finishedAt || now(),
            reason: 'duplicate_persisted_match_id_extra_time_status_conflict'
          });
          statistics._resultAudit = audit.slice(-10);
          canonical.statistics = statistics;
        }
      }
    }
    const canonicalGoals = totalGoals(canonical);
    if (isFinalResultStatus(result.status) &&
        isFinalResultStatus(canonical.status) &&
        incomingGoals != null && canonicalGoals != null &&
        (parseValidGoalScore(result.homeScore) !== parseValidGoalScore(canonical.homeScore) ||
         parseValidGoalScore(result.awayScore) !== parseValidGoalScore(canonical.awayScore))) {
      const statistics = canonical.statistics && typeof canonical.statistics === 'object'
        ? { ...canonical.statistics }
        : {};
      const audit = Array.isArray(statistics._resultAudit) ? [...statistics._resultAudit] : [];
      const identity = result.statistics?._fixtureIdentity || {};
      const provider = identity.provider || 'restored_duplicate';
      const key = [result.homeScore, result.awayScore, norm(result.status), provider].join('|');
      if (!audit.some(item => item.key === key)) {
        audit.push({
          key,
          reportedHomeScore: result.homeScore,
          reportedAwayScore: result.awayScore,
          reportedStatus: result.status,
          provider,
          sources: [provider],
          observedAt: result.finishedAt || now(),
          reason: 'duplicate_persisted_match_id_score_conflict'
        });
        statistics._resultAudit = audit.slice(-10);
        canonical.statistics = statistics;
      }
    }
  }
  return [...canonicalById.values()].reverse();
}

async function restorePersistentState() {
  if (!supabaseConfigured()) return false;

  try {
    const [predictions, results, devices] = await Promise.all([
      supabaseRequest('goal_radar_prediction_snapshots?select=*&order=created_at.desc&limit=5000'),
      supabaseRequest('goal_radar_results?select=*&order=finished_at.desc&limit=1000'),
      supabaseRequest('goal_radar_notification_devices?select=token,enabled,preferences&limit=1000')
    ]);

    const restoredSnapshots = Array.isArray(predictions)
      ? predictions.map(snapshotFromDatabase).reverse()
      : [];
    for (const row of restoredSnapshots) {
      if (row.predictionType === 'halftime_state') {
        restoreHalfTimeState(row);
      } else {
        predictionHistory.push(row);
      }
    }

    for (const row of predictionHistory) {
      const minute = Math.max(0, Number(row.minute || 0));
      const added = Math.max(0, Number(row.addedMinute || 0));
      const minuteBucket = Math.floor((minute + added) / 5);
      const key = `${row.matchId}:${row.predictionType}:${minuteBucket}:${row.score}`;
      const timestamp = Date.parse(row.createdAt || '');
      if (Number.isFinite(timestamp)) {
        lastSnapshot.set(key, Math.max(lastSnapshot.get(key) || 0, timestamp));
      }
    }

    if (Array.isArray(results)) {
      const restoredResults = restoreResultRows(results);
      for (const result of restoredResults) {
        resultHistory.push(result);
        completed.set(result.matchId, result);
      }
    }

    // Reconcile forecasts after restoring both snapshots and completed results.
    // Collect the resulting updates and persist them in bounded batches instead
    // of firing hundreds of simultaneous single-row requests at Supabase.
    const reconciliationWrites = new Map();
    snapshotBatchCollector = reconciliationWrites;
    try {
      reconcilePredictionsWithResults(resultHistory);
      await flushSnapshotBatchCollector(reconciliationWrites);
    } finally {
      snapshotBatchCollector = null;
    }
    await Promise.all([...snapshotWriteChains.values()]);

    if (Array.isArray(devices)) {
      for (const row of devices) {
        if (row.token) notificationTokens.set(row.token, {
          enabled: row.enabled !== false,
          preferences: row.preferences && typeof row.preferences === 'object' ? row.preferences : {}
        });
      }
    }

    supabaseReady = true;
    console.log(
      'Supabase geri yüklendi:',
      predictionHistory.length,
      'tahmin,',
      resultHistory.length,
      'sonuç,',
      notificationTokens.size,
      'cihaz'
    );
    return true;
  } catch (error) {
    supabaseReady = false;
    console.error('Supabase geri yükleme başarısız:', error.message);
    return false;
  }
}

const resultWriteChains = new Map();

async function persistResult(result) {
  if (!supabaseConfigured() || !result?.matchId) return false;
  const matchId = String(result.matchId);
  const previous = resultWriteChains.get(matchId) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    await supabaseRequest('goal_radar_results?on_conflict=match_id', {
      method: 'POST',
      body: [{
        match_id: result.matchId,
        home: result.home,
        away: result.away,
        home_score: result.homeScore,
        away_score: result.awayScore,
        status: result.status,
        statistics: result.statistics || null,
        events: Array.isArray(result.events) ? result.events : [],
        finished_at: result.finishedAt
      }],
      prefer: 'resolution=merge-duplicates,return=minimal'
    });
  });
  resultWriteChains.set(matchId, write);
  try {
    await write;
    return true;
  } catch (error) {
    console.warn('Maç sonucu Supabase kaydı başarısız:', error.message);
    return false;
  } finally {
    if (resultWriteChains.get(matchId) === write) resultWriteChains.delete(matchId);
  }
}

const now = () => new Date().toISOString();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pick = (...values) =>
  values.find(v => v !== undefined && v !== null) ?? null;
const norm = value =>
  String(value ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
const squash = value =>
  String(value ?? '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i')
    .replace(/[^a-z0-9]/g, '');
const enc = encodeURIComponent;

function unwrap(data) {
  if (data && data.data !== undefined) return data.data;
  return data;
}

function unwrapList(data) {
  // PitchAPI list responses are normally { data: { matches: [] } }.
  // Accept the documented envelope plus harmless wrapper variations.
  const queue = [data];
  const seen = new Set();

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      if (current.length === 0) continue;
      if (current.some(item => item && typeof item === 'object' &&
          (item.id != null || item.match_id != null || item.fixture_id != null))) {
        return current;
      }
      for (const item of current) {
        if (item && typeof item === 'object') queue.push(item);
      }
      continue;
    }

    for (const key of ['matches', 'items', 'fixtures', 'results', 'leagues', 'standings', 'teams', 'players']) {
      if (Array.isArray(current[key])) return current[key];
    }

    for (const key of ['data', 'result', 'response', 'payload']) {
      if (current[key] && typeof current[key] === 'object') {
        queue.push(current[key]);
      }
    }
  }

  return [];
}

function unwrapEvents(data) {
  const queue = [data];
  const seen = new Set();

  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      return current.filter(item => item && typeof item === 'object');
    }

    for (const key of ['events', 'incidents', 'timeline', 'match_events']) {
      if (Array.isArray(current[key])) return current[key];
    }

    for (const key of ['data', 'result', 'response', 'payload', 'match']) {
      if (current[key] && typeof current[key] === 'object') {
        queue.push(current[key]);
      }
    }
  }

  return [];
}

function normalizeMatchEvents(events, match = {}) {
  const homeName = teamMatchKey(match.home || '');
  const awayName = teamMatchKey(match.away || '');
  // Event IDs are only comparable with the provider that supplied the
  // event payload. IDs from another provider can collide and mislabel a
  // goal/card as belonging to the opposite team; fall back to team names
  // when the active provider does not supply its own team IDs.
  const providerTeamIds = match.providerTeamIds?.[match.provider] || {};
  const homeId = String(providerTeamIds.home ?? '');
  const awayId = String(providerTeamIds.away ?? '');

  const rows = unwrapEvents(events).map((event, index) => {
    const team = event.team || event.participant || event.club || {};
    const teamName = typeof team === 'string'
      ? team
      : pick(team.name, team.title, event.team_name, event.teamName,
        event.participant_name, '');
    const teamId = String(pick(
      typeof team === 'object' ? team.id : null,
      event.team_id, event.teamId, event.participant_id, ''
    ));
    const explicitSide = norm(pick(event.side, event.team_side,
      event.teamSide, event.participant_side, ''));
    const side = explicitSide.includes('home') || explicitSide === '1' ||
      (homeId && teamId === homeId) ||
      (homeName && teamMatchKey(teamName) === homeName)
      ? 'home'
      : explicitSide.includes('away') || explicitSide === '2' ||
        (awayId && teamId === awayId) ||
        (awayName && teamMatchKey(teamName) === awayName)
        ? 'away' : null;

    const rawType = event.type && typeof event.type === 'object'
      ? pick(event.type.name, event.type.label, event.type.key,
        event.type.type, '')
      : pick(event.type, event.kind, event.incident, event.event_type,
        event.eventType, event.category, '');
    const detail = pick(
      event.detail, event.description, event.comments, event.sub_type,
      event.subType, event.event_detail, ''
    );
    const player = event.player && typeof event.player === 'object'
      ? event.player
      : { name: pick(event.player_name, event.playerName,
          typeof event.player === 'string' ? event.player : '', '') };
    const assist = event.assist && typeof event.assist === 'object'
      ? event.assist
      : { name: pick(event.assist_name, event.assistName, '') };
    const subInPlayer = event.sub_in_player && typeof event.sub_in_player === 'object'
      ? event.sub_in_player
      : event.subInPlayer && typeof event.subInPlayer === 'object'
        ? event.subInPlayer : null;
    const clock = event.time && typeof event.time === 'object'
      ? event.time : {};
    const minute = pick(
      event.minute, event.elapsed, event.elapsed_time, event.elapsedTime,
      clock.minute, clock.elapsed, null
    );
    const rawAdded = pick(event.added, event.added_time, event.addedTime,
      event.minute_added, event.minuteAdded,
      clock.added, clock.injury_time, null);
    // PitchAPI sends minute_added: 0 for ordinary minutes. Keep the raw
    // provider field, but do not render a misleading "+0" stoppage label.
    const added = rawAdded != null && Number(rawAdded) > 0
      ? rawAdded : null;

    return {
      ...event,
      ...(side ? { side, teamSide: side } : {}),
      ...(teamName ? { team: { ...(typeof team === 'object' ? team : {}), name: teamName } } : {}),
      ...(rawType ? { type: String(rawType) } : {}),
      ...(detail ? { detail: String(detail) } : {}),
      ...(player.name ? { player } : {}),
      ...(assist.name ? { assist } : {}),
      ...(subInPlayer ? { subInPlayer } : {}),
      ...(minute == null ? {} : { minute: String(minute) }),
      ...(added == null ? {} : { addedMinute: String(added) }),
      _eventOrder: index
    };
  });

  return rows.sort((a, b) => {
    const minute = value => {
      const match = String(value.minute || '').match(/\d+/);
      return match ? Number(match[0]) : Number.MAX_SAFE_INTEGER;
    };
    return minute(a) - minute(b) || a._eventOrder - b._eventOrder;
  }).map(({ _eventOrder, ...event }) => event);
}

function retrySeconds(header) {
  if (!header) return 60;

  const n = Number(header);
  if (Number.isFinite(n) && n > 0) {
    return Math.min(900, Math.max(10, n));
  }

  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.min(
      900,
      Math.max(10, Math.ceil((date - Date.now()) / 1000))
    );
  }

  return 60;
}

async function pitchRequest(path) {
  if (!API_KEY) {
    throw new Error('PITCHAPI_KEY ortam değişkeni eksik.');
  }

  if (Date.now() < state.pausedUntil) {
    const error = new Error(
      `PitchAPI kota beklemesinde (${Math.ceil(
        (state.pausedUntil - Date.now()) / 1000
      )} sn)`
    );
    error.status = 429;
    throw error;
  }

  await sleep(
    Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestAt))
  );

  lastRequestAt = Date.now();
  const requestDay = new Date().toISOString().slice(0, 10);
  if (requestDay !== pitchApiCallsDay) {
    pitchApiCallsDay = requestDay;
    pitchApiCallsToday = 0;
  }
  pitchApiCallsToday += 1;

  const response = await fetch(API_BASE + path, {
    headers: {
      'X-API-KEY': API_KEY,
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(15000)
  });

  const body = await response.json().catch(() => null);

  if (response.status === 429) {
    state.pausedUntil =
      Date.now() + retrySeconds(response.headers.get('retry-after')) * 1000;
  }

  if (!response.ok || !body || body.error) {
    const error = new Error(
      body?.error?.message ||
      body?.message ||
      `PitchAPI HTTP ${response.status}`
    );

    error.status = response.status;
    throw error;
  }

  return /\/live(?:\/|$)/.test(path) ? unwrapLiveSnapshot(body) : unwrap(body);
}

function pitchGet(path) {
  const run = requestChain.then(() => pitchRequest(path));
  requestChain = run.catch(() => {});
  return run;
}

function parsePitchSseFrame(frame) {
  let event = 'message';
  const data = [];
  for (const line of String(frame || '').split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value || 'message';
    if (field === 'data') data.push(value);
  }
  return { event, data: data.join('\n') };
}

async function pitchStreamRequest(path, signal) {
  if (!API_KEY) throw new Error('PITCHAPI_KEY ortam değişkeni eksik.');
  const run = requestChain.then(async () => {
    if (signal.aborted) {
      const error = new Error('PitchAPI SSE isteği iptal edildi.');
      error.name = 'AbortError';
      throw error;
    }
    if (Date.now() < state.pausedUntil) {
      const error = new Error('PitchAPI kota beklemesinde.');
      error.status = 429;
      throw error;
    }
    await sleep(Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestAt)));
    if (signal.aborted) {
      const error = new Error('PitchAPI SSE isteği iptal edildi.');
      error.name = 'AbortError';
      throw error;
    }
    lastRequestAt = Date.now();
    const requestDay = new Date().toISOString().slice(0, 10);
    if (requestDay !== pitchApiCallsDay) {
      pitchApiCallsDay = requestDay;
      pitchApiCallsToday = 0;
    }
    pitchApiCallsToday += 1;
    const response = await fetch(API_BASE + path, {
      headers: {
        'X-API-KEY': API_KEY,
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache'
      },
      signal
    });
    if (response.status === 429) {
      state.pausedUntil =
        Date.now() + retrySeconds(response.headers.get('retry-after')) * 1000;
    }
    if (!response.ok || !response.body) {
      let details = null;
      try {
        const raw = await response.text();
        const parsed = JSON.parse(raw);
        details = parsed?.error || parsed;
      } catch (_) {}
      const code = details?.code || '';
      const message = details?.message || '';
      const requestId = details?.request_id || details?.requestId || '';
      const error = new Error([
        'PitchAPI SSE HTTP ' + response.status,
        code,
        message,
        requestId ? 'request_id=' + requestId : ''
      ].filter(Boolean).join(' | '));
      error.status = response.status;
      error.code = code;
      error.requestId = requestId;
      error.retryAfter = response.headers.get('retry-after');
      error.quotaLimit = response.headers.get('x-quota-limit');
      error.quotaRemaining = response.headers.get('x-quota-remaining');
      throw error;
    }
    return response;
  });
  requestChain = run.then(() => {}, () => {});
  return run;
}

function stopPitchLiveStream(matchId) {
  const stream = pitchLiveStreams.get(String(matchId));
  if (!stream) return;
  stream.ended = true;
  stream.controller.abort();
  pitchLiveStreams.delete(String(matchId));
  pitchLiveSnapshots.delete(String(matchId));
}

function ensurePitchLiveStream(matchId) {
  const id = String(matchId);
  const match = matches.get(id);
  const pitchProviderId = match?.providerMatchIds?.pitchapi ||
    (match?.provider === 'pitchapi'
      ? (match.providerMatchId || match.id)
      : null);
  if (!API_KEY || !id || !pitchProviderId) return null;
  const current = pitchLiveStreams.get(id);
  // Keep headroom below PitchAPI's observed 8-stream account ceiling.
  // Remaining live fixtures use the documented REST snapshot endpoint.
  if (!current && pitchLiveStreams.size >= 4) return null;
  if (current && (!current.ended || current.sequence > current.consumedSequence)) {
    return current;
  }
  if (current) pitchLiveStreams.delete(id);
  const stream = {
    controller: new AbortController(),
    connected: false,
    connecting: false,
    ended: false,
    startedAt: Date.now(),
    lastConnectAt: 0,
    lastEventAt: 0,
    lastSnapshot: null,
    sequence: 0,
    consumedSequence: 0,
    retryMs: 3000
  };
  pitchLiveStreams.set(id, stream);
  void pumpPitchLiveStream(id, stream);
  return stream;
}

async function pumpPitchLiveStream(matchId, stream) {
  while (!stream.controller.signal.aborted && !stream.ended) {
    const match = matches.get(matchId);
    const pitchProviderId = match?.providerMatchIds?.pitchapi ||
      (match?.provider === 'pitchapi'
        ? (match.providerMatchId || match.id)
        : null);
    if (!match || !isLive(match) || !pitchProviderId) break;
    try {
      stream.connecting = true;
      stream.lastConnectAt = Date.now();
      const response = await pitchStreamRequest(
        '/matches/' + enc(pitchProviderId) + '/live/stream',
        stream.controller.signal
      );
      stream.connecting = false;
      stream.connected = true;
      stream.retryMs = 3000;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!stream.controller.signal.aborted) {
        const part = await reader.read();
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop() || '';
        for (const frame of frames) {
          const parsed = parsePitchSseFrame(frame);
          if (parsed.event === 'snapshot' && parsed.data) {
            try {
              const snapshot = unwrapLiveSnapshot(JSON.parse(parsed.data));
              if (snapshot && typeof snapshot === 'object') {
                stream.lastSnapshot = snapshot;
                stream.lastEventAt = Date.now();
                stream.sequence += 1;
                pitchLiveSnapshots.set(matchId, stream.sequence);
              }
            } catch (error) {
              console.warn('PitchAPI SSE snapshot JSON geçersiz:', matchId);
            }
          } else if (parsed.event === 'end') {
            stream.ended = true;
            if (parsed.data) {
              try {
                const finalSnapshot = unwrapLiveSnapshot(JSON.parse(parsed.data));
                if (finalSnapshot && typeof finalSnapshot === 'object') {
                  stream.lastSnapshot = finalSnapshot;
                  stream.lastEventAt = Date.now();
                  stream.sequence += 1;
                  pitchLiveSnapshots.set(matchId, stream.sequence);
                }
              } catch (_) {}
            }
            break;
          }
        }
        if (stream.ended) break;
      }
      stream.connected = false;
      if (stream.ended) break;
    } catch (error) {
      stream.connecting = false;
      stream.connected = false;
      if (stream.controller.signal.aborted) break;
      if (error.name !== 'AbortError') {
        console.warn('PitchAPI SSE bağlantısı yenilenecek:', matchId, error.message);
      }
      // A 429 on SSE means the account stream allowance is occupied/exhausted.
      // Release this slot immediately; the live poller falls back to REST.
      if (error.status === 429) {
        stream.ended = true;
        if (pitchLiveStreams.get(matchId) === stream) {
          pitchLiveStreams.delete(matchId);
        }
        break;
      }
    }
    if (stream.controller.signal.aborted || stream.ended) break;
    const retryDelay = Math.max(
      stream.retryMs,
      state.pausedUntil > Date.now() ? state.pausedUntil - Date.now() : 0
    );
    await sleep(retryDelay);
    stream.retryMs = Math.min(30000, stream.retryMs * 2);
  }
  stream.connected = false;
  if (pitchLiveStreams.get(matchId) === stream && !stream.ended) {
    pitchLiveStreams.delete(matchId);
  }
}

function takePitchLiveSnapshot(matchId) {
  const stream = pitchLiveStreams.get(String(matchId));
  if (!stream) return { snapshot: null, waiting: false };
  if (stream.sequence > stream.consumedSequence) {
    stream.consumedSequence = stream.sequence;
    return { snapshot: stream.lastSnapshot, waiting: false };
  }
  const eventAge = Date.now() - stream.lastEventAt;
  const connectAge = Date.now() - (stream.lastConnectAt || stream.startedAt);
  // SSE ilk snapshot olayını beklerken aynı maç için REST /live isteği
  // gönderme. Bu, her canlı maçta gereksiz çift istek ve 429 riskini azaltır.
  if ((stream.connecting || (stream.connected && stream.lastEventAt === 0)) && connectAge < 30000) {
    return { snapshot: null, waiting: true };
  }
  if (stream.connected && stream.lastEventAt > 0 && eventAge < 25000) {
    return { snapshot: null, waiting: true };
  }
  return { snapshot: null, waiting: false };
}


function teamName(value) {
  if (typeof value === 'string') return value;
  return value?.name || value?.title || '';
}

function livePollInterval(activeLiveCount) {
  const count = Math.max(1, Math.floor(Number(activeLiveCount) || 1));
  // Her maç yaklaşık 10 saniyede bir ele alınır; SSE snapshot varsa
  // doğrudan o kullanılır, akış yoksa REST snapshot yedeği devreye girer.
  // PitchAPI Pro live snapshot kotası 600/dk; yine de dokümante edilen
  // en az 10 saniyelik maç başı aralığın altına inme.
  return Math.max(10000, Math.ceil(count / LIVE_REQUESTS_PER_MINUTE * 60000));
}

function parseClock(value) {
  if (value == null) return { minute: 0, added: 0 };

  // Some live feeds return clock as an object instead of a plain number,
  // for example { elapsed: 63, added: 4 } or { minute: { value: 63 } }.
  if (typeof value === 'object') {
    const minuteValue = pick(
      value.minute, value.elapsed, value.value, value.current, value.time
    );
    const parsed = parseClock(minuteValue);
    const rawAdded = pick(
      value.added, value.added_minute, value.addedMinute,
      value.injury_time, value.extra
    );
    const addedNumber = rawAdded == null ? parsed.added : Number(rawAdded);
    return {
      minute: parsed.minute,
      added: Number.isFinite(addedNumber) ? Math.max(0, addedNumber) : parsed.added
    };
  }

  const text = String(value).trim();
  const match = text.match(/^(\d+)(?:\s*\+\s*(\d+))?$/);

  if (match) {
    return {
      minute: Number(match[1]),
      added: Number(match[2] || 0)
    };
  }

  const number = Number(text);

  return {
    minute: Number.isFinite(number) ? Math.max(0, number) : 0,
    added: 0
  };
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = pick(raw.id, raw.match_id, raw.fixture_id);
  if (id == null) return null;

  const home = pick(raw.home_team, raw.home, raw.homeTeam, raw.homeTeamName, {});
  const away = pick(raw.away_team, raw.away, raw.awayTeam, raw.awayTeamName, {});
  const league = pick(raw.league, raw.competition, raw.leagueName, raw.competition_name, {});
  const competition = pick(raw.competition, raw.tournament, {});
  const country = pick(
    raw.country,
    league?.country,
    competition?.country,
    {}
  );
  const countryName = teamName(country) ||
    pick(
      raw.country_name,
      raw.countryName,
      raw.country_label,
      league?.country_name,
      league?.countryName,
      competition?.country_name,
      competition?.countryName,
      ''
    );
  const countryCode = pick(
    country?.code,
    country?.iso2,
    country?.iso,
    country?.alpha2,
    country?.countryCode,
    country?.country_code,
    raw.country_code,
    raw.countryCode,
    raw.country_iso2,
    raw.country_iso,
    raw.country_code_iso2,
    league?.country_code,
    league?.countryCode,
    league?.country_iso2,
    competition?.country_code,
    competition?.countryCode,
    competition?.country_iso2,
    ''
  );
  const clock = raw.clock || {};
  const extractedClock = extractClock(raw);

  const providerName = raw.__provider || 'pitchapi';
  const leagueId = pick(league?.id, competition?.id, raw.league_id, raw.competition_id, null);
  const homeId = pick(home?.id, raw.home_team_id, raw.homeTeamId, null);
  const awayId = pick(away?.id, raw.away_team_id, raw.awayTeamId, null);

  const homeScore = pick(
    raw.score_home,
    raw.home_score,
    raw.homeScore,
    raw.homeTeamScore,
    raw.scores?.home
  );

  const awayScore = pick(
    raw.score_away,
    raw.away_score,
    raw.awayScore,
    raw.awayTeamScore,
    raw.scores?.away
  );

  const parsed = parseClock(pick(extractedClock.minute, 0));

  return {
    id: String(id),
    league: teamName(league) ||
      raw.league_name ||
      raw.leagueName ||
      raw.competition_name ||
      '',
    country: countryName,
    countryCode: typeof countryCode === 'string'
      ? countryCode
      : String(countryCode || ''),
    home: teamName(home),
    away: teamName(away),
    homeImage: pick(
      home?.logo_url, home?.logoUrl, home?.logo, home?.crest_url, home?.crestUrl,
      home?.crest, home?.badge, home?.image_url, home?.image,
      raw.home_logo_url, raw.homeLogoUrl, raw.home_logo, raw.home_image_url,
      raw.home_image, null
    ),
    awayImage: pick(
      away?.logo_url, away?.logoUrl, away?.logo, away?.crest_url, away?.crestUrl,
      away?.crest, away?.badge, away?.image_url, away?.image,
      raw.away_logo_url, raw.awayLogoUrl, raw.away_logo, raw.away_image_url,
      raw.away_image, null
    ),
    homeScore: homeScore == null ? null : Number(homeScore),
    awayScore: awayScore == null ? null : Number(awayScore),
    status: norm(pick(raw.status, raw.matchStatus, clock.period, raw.period, raw.matchPeriod, 'scheduled')),
    live: raw.live === true || LIVE.includes(norm(pick(raw.status, raw.matchStatus, clock.period, raw.period, raw.matchPeriod, 'scheduled'))),
    minute: Math.max(0, parsed.minute),
    addedMinute: Math.max(
      0,
      Number(pick(
        extractedClock.added,
        clock.added,
        clock.added_minute,
        raw.added,
        raw.added_minute,
        raw.matchExtra,
        parsed.added,
        0
      )) || 0
    ),
    kickoff: pick(raw.time_utc, raw.kickoff_utc, raw.kickoffUtc, raw.kickoff, raw.start_time, raw.datetime, raw.date, raw.matchDate, null),
    season: pick(raw.season, league?.season, competition?.season, raw.season_name, raw.seasonName, null),
    provider: providerName,
    providerMatchId: String(id),
    providerMatchIds: { [providerName]: String(id) },
    providerLeagueIds: leagueId == null ? {} : { [providerName]: String(leagueId) },
    providerTeamIds: {
      [providerName]: {
        ...(homeId == null ? {} : { home: String(homeId) }),
        ...(awayId == null ? {} : { away: String(awayId) })
      }
    },
    // Preserve provider-supplied match incidents when present; never synthesize events.
    events: pick(raw.events, raw.incidents, raw.timeline, raw.match_events, null),
    sources: [providerName],
    updatedAt: now()
  };
}

const isOver = m =>
  FINISHED.includes(norm(m.status)) || DEAD.includes(norm(m.status));

const isLive = m =>
  !isOver(m) && (m.live === true || LIVE.includes(norm(m.status)));

function startOf(m) {
  const t = Date.parse(m.kickoff || '');
  return Number.isFinite(t) ? t : null;
}

function isCandidate(m) {
  if (isOver(m)) return false;
  if (isLive(m)) return true;

  // A fixture feed may still label a match as scheduled after kickoff.
  // Keep recently started fixtures eligible so refreshLive can discover
  // the provider's actual live status instead of missing the match.
  const start = startOf(m);
  // Fikstür saatleri gecikebilir; bazı maçlar veri sağlayıcıya geç yansır.
  // Son 24 saatte başlaması planlanan ve önümüzdeki 2 saatte başlayacak
  // maçları da tarayarak canlı keşfinin dar bir zaman penceresine takılmasını önle.
  // Canlı snapshot çağrıları ayrıca dakika başına güvenli istek bütçesiyle sınırlıdır.
  return start !== null &&
    start >= Date.now() - 24 * 60 * 60 * 1000 &&
    start <= Date.now() + 2 * 60 * 60 * 1000;
}

function hasReliableHalfTimeBoundary(half, previousHalf) {
  // İlk yarı skoru yalnızca devre arası gerçekten gözlemlendiyse
  // güvenilir kabul edilir. 1H -> 2H atlamasında 2H skoru,
  // yanlışlıkla ilk yarı sonucu olarak kullanılmamalıdır.
  return half === 0 || (half === 2 && previousHalf === 0);
}

function currentHalf(m, live) {
  const clock = live?.clock || {};
  const rawPeriod = pick(
    clock.period,
    live?.period,
    live?.matchPeriod,
    live?.status,
    live?.matchStatus,
    m.status
  );

  const p = squash(rawPeriod);

  if (
    p.includes('penalt') ||
    p.includes('extra') ||
    p === 'et'
  ) return -1;

  if (
    p === 'ht' ||
    p.includes('halftime') ||
    p === 'halftimebreak' ||
    p === 'break'
  ) return 0;

  if (
    p.includes('second') ||
    p === '2h' ||
    p === '2ndhalf' ||
    p === 'period2'
  ) return 2;

  if (
    p.includes('first') ||
    p === '1h' ||
    p === '1sthalf' ||
    p === 'period1'
  ) return 1;

  if (m.minute >= 46) return 2;

  return 1;
}

const STAT_NAMES = {
  shots: ['totalshots', 'shotstotal', 'shots', 'totalshot'],
  shotsOnTarget: ['shotsontarget', 'shotsongoal', 'ontarget'],
  possession: ['possession', 'ballpossession', 'possessionpercentage'],
  corners: ['corners', 'cornerkicks', 'totalcorners', 'kosevuruslari', 'kosevurus'],

  attacks: ['attacks', 'totalattacks'],
  dangerousAttacks: ['dangerousattacks', 'dangerousattack'],
  yellowCards: ['yellowcards', 'yellowcard'],
  redCards: ['redcards', 'redcard'],
  fouls: ['fouls', 'totalfouls', 'fauller', 'islenenfauller'],

  saves: ['saves', 'goalkeepersaves', 'keepersaves'],
  xg: ['expectedgoals', 'expectedgoalsxg', 'xg'],
  bigChances: ['bigchances', 'bigchance', 'buyuksanslar'],
  // Missed big chances are a separate descriptive counter, never added to
  // created big chances or used as an extra base-model weight.
  bigChancesMissed: ['bigchancemissedtitle', 'bigchancesmissed', 'missedbigchances']
};

const HALF_KEYS = {
  1: [
    'first',
    'first_half',
    'firstHalf',
    '1h',
    'period1',
    'first_period'
  ],
  2: [
    'second',
    'second_half',
    'secondHalf',
    '2h',
    'period2',
    'second_period'
  ]
};

function toNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  // PitchAPI ve bazı yedek sağlayıcılar takım değerlerini
  // { value: 8 }, { total: 8 } veya { value: "57%" } biçiminde döndürür.
  // Nesneyi doğrudan Number'a çevirmek null üretir ve tüm gol pazarlarını kapatır.
  if (value && typeof value === 'object') {
    const nested = pick(value.value, value.total, value.amount, value.raw, value.display);
    return nested == null || nested === value ? null : toNumber(nested);
  }

  if (typeof value !== 'string') return null;

  const match = value.match(/-?\d+(?:[.,]\d+)?/);

  return match
    ? Number(match[0].replace(',', '.'))
    : null;
}

function findHalfNode(node, half, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;

  // PitchAPI live snapshot: stats_halves.first / stats_halves.second.
  const liveHalves = node.stats_halves;
  if (liveHalves && typeof liveHalves === 'object') {
    const livePeriod = half === 1 ? liveHalves.first : liveHalves.second;
    if (Array.isArray(livePeriod)) return livePeriod;
  }

  // PitchAPI match stats: periods[] entries use FirstHalf / SecondHalf.
  if (typeof node.period === 'string') {
    const period = squash(node.period);
    if (
      (half === 1 && ['firsthalf', '1h', 'firstperiod'].includes(period)) ||
      (half === 2 && ['secondhalf', '2h', 'secondperiod'].includes(period))
    ) return node;
  }

  for (const key of HALF_KEYS[half]) {
    if (node[key] && typeof node[key] === 'object') {
      return node[key];
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (
      squash(key) ===
      (half === 1 ? 'firsthalf' : 'secondhalf')
    ) {
      return value;
    }

    if (value && typeof value === 'object') {
      const found = findHalfNode(value, half, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

function extractStats(node, out, side = '', depth = 0, match = null) {
  if (!node || typeof node !== 'object' || depth > 14) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      extractStats(item, out, side, depth + 1, match);
    }
    return;
  }

  let currentSide = norm(pick(node.side, node.team_side, side));
  const team = node.team || node.participant || node.club || null;
  const teamLabel = typeof team === 'string'
    ? team
    : team?.name || team?.title || node.teamName || node.team_name || '';
  if (match && teamLabel) {
    const key = teamMatchKey(teamLabel);
    if (key && key === teamMatchKey(match.home)) currentSide = 'home';
    else if (key && key === teamMatchKey(match.away)) currentSide = 'away';
  }

  // Providers may send a generic key/type alongside the useful label
  // (or put the type name inside an object). Inspect every candidate so an
  // unrecognized first field cannot hide a valid statistic name.
  const typeLabels = node.type && typeof node.type === 'object'
    ? [node.type.key, node.type.name, node.type.label, node.type.type, node.type.title]
    : [node.type];
  const labels = [
    node.key, node.stat_name, ...typeLabels, node.name, node.label, node.title,
    node.statistic, node.description
  ].filter(value => value != null).map(squash);

  for (const stat of Object.keys(STAT_NAMES)) {
    if (!STAT_NAMES[stat].some(alias => labels.includes(alias))) continue;

    if (node.home != null || node.away != null) {
      const home = toNumber(node.home);
      const away = toNumber(node.away);

      if (home != null) out[stat + 'Home'] = home;
      if (away != null) out[stat + 'Away'] = away;
    } else {
      const value = toNumber(pick(node.value, node.total, node.amount));

      if (value != null) {
        if (currentSide.includes('home')) {
          out[stat + 'Home'] = value;
        } else if (currentSide.includes('away')) {
          out[stat + 'Away'] = value;
        } else if (out[stat] == null) {
          out[stat] = value;
        }
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (
      ['home', 'away'].includes(norm(key)) &&
      value &&
      typeof value === 'object'
    ) {
      extractStats(value, out, norm(key), depth + 1, match);
    } else if (typeof value === 'object' && value !== null) {
      extractStats(value, out, currentSide, depth + 1, match);
    } else {
      const stat = Object.keys(STAT_NAMES).find(
        s => STAT_NAMES[s].includes(squash(key))
      );

      const number = toNumber(value);

      if (stat && number != null) {
        if (currentSide.includes('home')) {
          out[stat + 'Home'] = number;
        } else if (currentSide.includes('away')) {
          out[stat + 'Away'] = number;
        } else if (out[stat] == null) {
          out[stat] = number;
        }
      }
    }
  }
}


function summarizeMatchStats(sources, match = null) {
  const result = {};

  for (const source of sources) {
    if (!source) continue;

    const found = {};

    // PitchAPI live snapshots expose match totals in stats[] and
    // separate period values in stats_halves. Do not mix the two.
    if (Array.isArray(source.stats)) {
      extractStats(source.stats, found, '', 0, match);
    } else if (Array.isArray(source.periods)) {
      const overall = source.periods.find(period => {
        const name = squash(period?.period);
        return !['firsthalf', 'secondhalf', '1h', '2h', 'firstperiod', 'secondperiod'].includes(name);
      });

      if (overall) {
        extractStats(overall, found, '', 0, match);
      } else {
        const first = halfStats([source], 1);
        const second = halfStats([source], 2);

        for (const stat of Object.keys(STAT_NAMES)) {
          if (result[stat] != null) continue;
          const a = first[stat];
          const b = second[stat];
          if (a != null || b != null) {
            result[stat] = a != null && b != null ? a + b : (a ?? b);
          }
        }
        continue;
      }
    } else {
      extractStats(source, found, '', 0, match);
    }

    for (const stat of Object.keys(STAT_NAMES)) {
      const home = found[stat + 'Home'];
      const away = found[stat + 'Away'];
      // A single team's split is not a match total. Keep it as a side
      // value, but only derive a total when both sides are present.
      const total = home != null && away != null
        ? home + away
        : found[stat];

      // A provider's team splits may only complement an earlier match
      // total when both sides are present and reconcile to that total.
      // Otherwise we'd combine observations from different snapshots and
      // publish internally contradictory home/away and total values.
      const hasExistingTotal = result[stat] != null;
      const hasCompleteSplit = home != null && away != null;
      const splitTolerance = stat === 'xg' ? 0.05 : 0;
      const splitReconciles = hasCompleteSplit && hasExistingTotal &&
        Math.abs((home + away) - result[stat]) <= splitTolerance + 1e-9;
      if (result[stat] == null && total != null) result[stat] = total;
      if (result[stat + 'Home'] == null && home != null &&
          (!hasExistingTotal || splitReconciles)) result[stat + 'Home'] = home;
      if (result[stat + 'Away'] == null && away != null &&
          (!hasExistingTotal || splitReconciles)) result[stat + 'Away'] = away;
      // A missing opponent split is unknown, not zero. Never synthesize
      // a match total from only the home or away value.
      if (result[stat] == null &&
          result[stat + 'Home'] != null &&
          result[stat + 'Away'] != null) {
        result[stat] = result[stat + 'Home'] + result[stat + 'Away'];
      }
    }
  }

  return result;
}

function halfStats(sources, half, match = null) {
  const out = {
    shots: null, shotsHome: null, shotsAway: null,
    shotsOnTarget: null, shotsOnTargetHome: null, shotsOnTargetAway: null,
    xg: null, xgHome: null, xgAway: null,
    dangerousAttacks: null, dangerousAttacksHome: null, dangerousAttacksAway: null,
    attacks: null, attacksHome: null, attacksAway: null,
    possession: null, possessionHome: null, possessionAway: null,
    corners: null, cornersHome: null, cornersAway: null,
    yellowCards: null, yellowCardsHome: null, yellowCardsAway: null,
    redCards: null, redCardsHome: null, redCardsAway: null,
    bigChances: null, bigChancesHome: null, bigChancesAway: null,
    bigChancesMissed: null, bigChancesMissedHome: null, bigChancesMissedAway: null,
    saves: null, savesHome: null, savesAway: null,
    fouls: null, foulsHome: null, foulsAway: null
  };

  for (const source of sources) {
    if (!source) continue;

    const node = findHalfNode(source, half);

    // Yalnızca ilgili devreye ait açık veri varsa kullan.
    // Toplam maç istatistiğini ikinci yarı verisi gibi göstermiyoruz.
    if (!node) continue;

    const found = {};
    extractStats(node, found, '', 0, match);

    for (const stat of [
      'shots', 'shotsOnTarget', 'xg', 'dangerousAttacks', 'attacks',
      'possession', 'corners', 'yellowCards', 'redCards', 'bigChances',
      'bigChancesMissed', 'saves', 'fouls'
    ]) {
      const home = found[stat + 'Home'];
      const away = found[stat + 'Away'];
      // PitchAPI is the primary source. Backup providers only fill missing
      // values; they must never overwrite a value already supplied by PitchAPI.
      if (home != null && out[stat + 'Home'] == null) out[stat + 'Home'] = home;
      if (away != null && out[stat + 'Away'] == null) out[stat + 'Away'] = away;
      // Do not turn a one-sided half statistic into a full-match-half total.
      const value = home != null && away != null
        ? home + away
        : found[stat];
      if (value != null && out[stat] == null) out[stat] = value;
    }
  }

  return out;
}


function marketStatsForHalf(sources, match, half) {
  const result = halfStats(sources, half, match);
  const overall = summarizeMatchStats(sources, match);

  // İlk yarıda maç geneli istatistik aynı zamanda ilk yarı istatistiğidir.
  // Böylece sağlayıcı devre kırılımı göndermese de gerçek canlı veriden
  // toplam gol olasılığı hesaplanabilir.
  if (half === 1) {
    for (const key of ['shots', 'shotsHome', 'shotsAway',
      'shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway',
      'xg', 'xgHome', 'xgAway',
      'dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway',
      'attacks', 'attacksHome', 'attacksAway',
      'possession', 'possessionHome', 'possessionAway',
      'corners', 'cornersHome', 'cornersAway',
      'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
      'redCards', 'redCardsHome', 'redCardsAway',
      'bigChances', 'bigChancesHome', 'bigChancesAway',
      'bigChancesMissed', 'bigChancesMissedHome', 'bigChancesMissedAway',
      'saves', 'savesHome', 'savesAway',
      'fouls', 'foulsHome', 'foulsAway']) {
      if (result[key] == null && overall[key] != null) {
        result[key] = overall[key];
      }
    }
  }

  // İkinci yarıda maç geneli toplamını doğrudan kullanmak hatalı olur.
  // Devre arasında kaydedilen kümülatif değer çıkarılarak yalnızca
  // ikinci yarıda üretilen istatistik elde edilir.
  if (half === 2) {
    const atHalfTime = halfTimeStats.get(match.id);
    // Possession is a percentage, not a cumulative counter. Never subtract
    // first-half possession from full-match possession; if no explicit
    // second-half value exists, leave it unavailable.
    if (atHalfTime) {
      for (const key of ['shots', 'shotsHome', 'shotsAway',
        'shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway',
        'xg', 'xgHome', 'xgAway',
        'dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway',
        'attacks', 'attacksHome', 'attacksAway',
      'corners', 'cornersHome', 'cornersAway',
      'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
      'redCards', 'redCardsHome', 'redCardsAway',
      'bigChances', 'bigChancesHome', 'bigChancesAway',
      'bigChancesMissed', 'bigChancesMissedHome', 'bigChancesMissedAway',
      'saves', 'savesHome', 'savesAway',
      'fouls', 'foulsHome', 'foulsAway']) {
        if (result[key] == null &&
            overall[key] != null &&
            atHalfTime[key] != null) {
          result[key] = Math.max(0, overall[key] - atHalfTime[key]);
        }
      }
    }
  }

  return result;
}

function combineMatchStats(sources) {
  const first = halfStats(sources, 1);
  const second = halfStats(sources, 2);
  const overall = summarizeMatchStats(sources);
  const combined = {};

  for (const key of ['shots', 'shotsOnTarget', 'xg']) {
    const a = first[key];
    const b = second[key];

    // Prefer explicit first/second-half totals. If the provider only
    // supplies match-level statistics, use those rather than hiding
    // a usable remaining-match estimate.
    combined[key] = a != null && b != null
      ? a + b
      : (overall[key] ?? (a ?? b ?? null));
  }

  return combined;
}

function eventAdjustedMetricValue(metric, value, stats, side = null) {
  if (value == null || !Number.isFinite(Number(value))) return value;
  const suffix = side === 'home' ? 'Home' : side === 'away' ? 'Away' : '';
  const oppositeSuffix = side === 'home' ? 'Away' : side === 'away' ? 'Home' : '';
  const read = (key, useSuffix = suffix) => {
    const raw = stats?.[key + useSuffix];
    if (raw == null || raw === '') return null;
    const number = Number(raw);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  const readEventTotal = key => {
    const direct = read(key, '');
    if (direct != null) return direct;
    const home = read(key, 'Home');
    const away = read(key, 'Away');
    return home != null && away != null ? home + away : null;
  };
  let adjusted = Number(value);
  // Corners, cards and fouls are independent weighted inputs in the
  // nine-factor model below. Do not fold them into attacks/dangerous attacks
  // a second time.
  return Math.max(0, adjusted);
}

function modelMetricValues(stats, match = null) {
  const finiteNonNegative = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  const totalMetric = metric => {
    const direct = finiteNonNegative(stats?.[metric]);
    if (direct != null) return direct;
    const home = finiteNonNegative(stats?.[metric + 'Home']);
    const away = finiteNonNegative(stats?.[metric + 'Away']);
    return home != null && away != null ? home + away : null;
  };
  const partialTotal = metric => {
    const direct = finiteNonNegative(stats?.[metric]);
    if (direct != null) return direct;
    const values = [
      finiteNonNegative(stats?.[metric + 'Home']),
      finiteNonNegative(stats?.[metric + 'Away'])
    ].filter(value => value != null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  };

  const statRedCards = partialTotal('redCards');
  const currentMinute = Math.max(0, Number(match?.minute || 0) +
    Number(match?.addedMinute || 0));
  const eventRedCards = normalizeMatchEvents(match?.events || [], match || {})
    .filter(event => {
      const type = [
        event?.type?.name, event?.type?.key, event?.type,
        event?.kind, event?.incident, event?.detail, event?.description
      ].filter(Boolean).join(' ').toLowerCase();
      if (!/(red[ _-]*card|second[ _-]*yellow|sent[ _-]*off)/.test(type)) return false;
      if (event?.side !== 'home' && event?.side !== 'away') return false;
      const rawMinute = event?.minute ?? event?.elapsed ?? event?.time?.minute;
      const minuteMatch = String(rawMinute ?? '').match(/[0-9]+/);
      return !minuteMatch || Number(minuteMatch[0]) <= currentMinute;
    }).length;
  // If the same dismissal is present in both statistics and the event feed,
  // count it once. Event-only dismissals still contribute to the 3% card factor.
  const redCards = statRedCards == null
    ? eventRedCards
    : Math.max(statRedCards, eventRedCards);
  const yellowCards = partialTotal('yellowCards');
  const hasCardData = statRedCards != null || eventRedCards > 0 || yellowCards != null;
  const cardEffect = !hasCardData
    ? null
    : Math.min(1, redCards * 0.65 + (yellowCards || 0) * 0.08);
  const fouls = totalMetric('fouls');
  const foulPressure = fouls == null
    ? null
    : Math.max(0, 1 - Math.min(30, fouls) / 30);

  return {
    xg: totalMetric('xg'),
    shotsOnTarget: totalMetric('shotsOnTarget'),
    shots: totalMetric('shots'),
    dangerousAttacks: totalMetric('dangerousAttacks'),
    attacks: totalMetric('attacks'),
    possession: totalMetric('possession'),
    corners: totalMetric('corners'),
    cardEffect,
    foulPressure
  };
}

function predictRemainingMatch(stats, m) {
  const finiteNonNegative = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  const totalMetric = metric => {
    const direct = finiteNonNegative(stats[metric]);
    if (direct != null) return direct;
    const home = finiteNonNegative(stats[metric + 'Home']);
    const away = finiteNonNegative(stats[metric + 'Away']);
    return home != null && away != null ? home + away : null;
  };

  const weighted = buildWeightedSignal(modelMetricValues(stats, m));
  const weightedSignal = weighted.value;
  const coverage = weighted.coverage;
  if (weightedSignal == null || coverage < 0.75) {
    return {
      available: false,
      reason: 'Canlı istatistik kapsamı düşük; kalan maç tahmini için daha fazla veri bekleniyor.',
      metricCoverage: Math.round(coverage * 100)
    };
  }

  const minute = Math.max(0, Number(m.minute || 0));
  const added = Math.max(0, Number(m.addedMinute || 0));
  const elapsed = minute + added;
  const expectedEnd = minute >= 90 ? 90 + added + 2 : 95;
  const remaining = Math.max(0, expectedEnd - elapsed);
  if (remaining <= 0) {
    return { available: false, reason: 'Normal maç süresi tamamlandı.' };
  }

  const xgEquivalent = weightedSignal; // xG is redistributed only when real xG is absent
  const rate = (xgEquivalent + 1.3 * 15 / 45) / (elapsed + 15);
  const baseProbability = Math.max(0.01, Math.min(0.99,
    1 - Math.exp(-rate * remaining)
  ));
  const context = contextualTotalGoalAdjustment(stats);
  const hazardMultiplier = Math.max(0.85, Math.min(1.15, 1 + context));
  const probability = 1 - Math.exp(
    -(-Math.log(Math.max(1e-9, 1 - baseProbability))) * hazardMultiplier
  );
  const olur = Math.round(probability * 1000) / 10;

  return {
    available: true,
    period: 'REMAINING_MATCH',
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    raw: probability,
    remainingMinutes: remaining,
    method: 'Dokuz ağırlıklı canlı istatistik modeli' +
      (weighted.redistributedForMissingXg ? ' • xG payı mevcut istatistiklere dağıtıldı' : ''),
    metricCoverage: Math.round(coverage * 100),
    hasRealXg: weighted.hasRealXg,
    redistributedForMissingXg: weighted.redistributedForMissingXg,
    effectiveWeights: weighted.effectiveWeights,
    provisional: true,
    calibrated: false
  };
}

function predict(stats, m, half) {
  const weighted = buildWeightedSignal(modelMetricValues(stats, m));
  if (weighted.value == null || (!weighted.hasRealXg && weighted.coverage < 0.75)) {
    return {
      available: false,
      reason: 'Canlı istatistik kapsamı düşük; devre gol tahmini için daha fazla veri bekleniyor.',
      metricCoverage: Math.round(weighted.coverage * 100),
      hasRealXg: weighted.hasRealXg,
      redistributedForMissingXg: weighted.redistributedForMissingXg
    };
  }
  const xg = weighted.value;

  const minute = Math.max(0, Number(m.minute || 0));
  const addedMinute = Math.max(0, Number(m.addedMinute || 0));
  const elapsed = half === 1
    ? Math.max(1, minute + addedMinute)
    : Math.max(1, minute - 45 + addedMinute);

  const halfLength = half === 1
    ? (minute >= 45 ? 45 + addedMinute + 2 : 47)
    : (minute >= 90 ? 45 + addedMinute + 2 : 50);
  const remaining = Math.max(0, halfLength - elapsed);

  if (remaining <= 0) {
    return {
      available: false,
      reason: 'Bu devrenin süresi tamamlandı.'
    };
  }

  // Provisional Poisson baseline; calibration is not claimed.
  const prior = 1.3;
  const rate = (xg + prior * 15 / 45) / (elapsed + 15);
  const probability = Math.max(
    0.01,
    Math.min(0.99, 1 - Math.exp(-rate * remaining))
  );
  const olur = Math.round(probability * 1000) / 10;

  return {
    available: true,
    half,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    raw: probability,
    remainingMinutes: remaining,
    method: 'Dokuz ağırlıklı canlı istatistik modeli' +
      (weighted.redistributedForMissingXg ? ' • xG payı mevcut istatistiklere dağıtıldı' : ''),
    metricCoverage: Math.round(weighted.coverage * 100),
    hasRealXg: weighted.hasRealXg,
    redistributedForMissingXg: weighted.redistributedForMissingXg,
    provisional: true,
    calibrated: false
  };
}

function poissonGoalProbability(xg, elapsed, remaining) {
  if (remaining <= 0) return 0;
  const rate = (Math.max(0, xg) + 0.18) / (Math.max(1, elapsed) + 12);
  return Math.max(0.01, Math.min(0.99, 1 - Math.exp(-rate * remaining)));
}

function predictHalfMarkets(stats, m, half) {
  const minute = Number(m.minute || 0);
  const added = Number(m.addedMinute || 0);
  const elapsed = half === 1
    ? Math.max(1, minute + added)
    : Math.max(1, minute - 45 + added);
  const expectedEnd = minute >= (half === 1 ? 45 : 90)
    ? 45 + added + 2
    : 47;
  const remaining = Math.max(0, expectedEnd - elapsed);
  const unavailable = reason => ({ available: false, reason });

  if (remaining <= 0) {
    const closed = unavailable('Bu yarının süresi tamamlandı.');
    return {
      total: closed,
      home: closed,
      away: closed,
      diagnostics: {
        half,
        status: 'period_complete',
        reasonCode: 'period_complete',
        minute,
        addedMinute: added,
        remainingMinutes: remaining,
        requiredCoveragePercent: 75,
        metricCoveragePercent: 0,
        availableMetrics: [],
        missingMetrics: ['xg', 'shotsOnTarget', 'shots', 'dangerousAttacks', 'attacks', 'possession', 'corners', 'cardEffect', 'foulPressure'],
        hasRealXg: false,
        redistributedForMissingXg: true
      }
    };
  }

  const finiteNonNegative = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : null;
  };
  const homeXg = finiteNonNegative(stats.xgHome);
  const awayXg = finiteNonNegative(stats.xgAway);
  const splitShotsOnTargetHome = finiteNonNegative(stats.shotsOnTargetHome);
  const splitShotsOnTargetAway = finiteNonNegative(stats.shotsOnTargetAway);
  const splitShotsHome = finiteNonNegative(stats.shotsHome);
  const splitShotsAway = finiteNonNegative(stats.shotsAway);
  const splitShotsOnTarget =
    splitShotsOnTargetHome != null && splitShotsOnTargetAway != null
      ? splitShotsOnTargetHome + splitShotsOnTargetAway
      : null;
  const splitShots =
    splitShotsHome != null && splitShotsAway != null
      ? splitShotsHome + splitShotsAway
      : null;
  const shotsOnTarget = finiteNonNegative(stats.shotsOnTarget) ?? splitShotsOnTarget;
  const shots = finiteNonNegative(stats.shots) ?? splitShots;

  // Total Gol Olur/Olmaz uses the approved nine-factor weighting.
  // If real xG is absent, its 40% is redistributed proportionally across
  // the other available model factors; shots never fabricate xG.
  const weighted = buildWeightedSignal(modelMetricValues(stats, m));
  const hasRealXg = weighted.hasRealXg;
  const weightedGoalValue = weighted.value;
  const metricCoverage = weighted.coverage;
  const availableMetrics = weighted.availableMetrics;
  const missingMetrics = weighted.missingMetrics;

  const baseTotalProbability = weightedGoalValue == null
    ? null
    : poissonGoalProbability(weightedGoalValue, elapsed, remaining);
  const totalContextAdjustment = contextualTotalGoalAdjustment(stats);
  const momentum = liveMomentumAdjustment(stats, m, half);
  // Recent 4-10 minute tempo is a bounded context adjustment, not a seventh
  // base factor. The six fixed weights and their missing-data behavior remain intact.
  const totalHazardMultiplier = Math.max(0.85,
    Math.min(1.15, 1 + totalContextAdjustment + momentum.adjustment));
  const totalProbability = baseTotalProbability == null
    ? null
    : 1 - Math.exp(
        -(-Math.log(Math.max(1e-9, 1 - baseTotalProbability))) *
          totalHazardMultiplier
      );
  const total = metricCoverage < 0.75
      ? unavailable('Canlı istatistik kapsamı düşük; güvenilir tahmin için daha fazla veri bekleniyor.')
      : totalProbability == null
        ? unavailable('Bu devre için yeterli canlı istatistik verisi yok.')
      : (() => {
        const olur = Math.round(totalProbability * 1000) / 10;
        return {
          available: true,
          half,
          olur,
          olmaz: Math.round((100 - olur) * 10) / 10,
          raw: totalProbability,
          remainingMinutes: remaining,
          method: 'Dokuz ağırlıklı canlı istatistik modeli' +
            (weighted.redistributedForMissingXg ? ' • xG payı mevcut istatistiklere dağıtıldı' : '') +
            (momentum.adjustment !== 0 ? ' + son dakika tempo' : ''),
          hasRealXg,
          redistributedForMissingXg: weighted.redistributedForMissingXg,
          effectiveWeights: weighted.effectiveWeights,
          momentumAdjustment: momentum.adjustment,
          momentumWindowMinutes: momentum.windowMinutes,
          provisional: true,
          calibrated: false,
          metricCoverage: Math.round(metricCoverage * 100)
        };
      })();

  // Team-level markets split the same approved nine-factor goal intensity.
  // The effective xG fallback weights are shared with the total Gol Olur/Olmaz model.
  const metrics = MODEL_METRICS.map(metric => [
    metric.key,
    // Team-share coverage intentionally keeps the original (pre-normalized)
    // factor weights; redistribution is only for the total-goal signal.
    weighted.candidateWeights[metric.key]
  ]);
  const sideMetricValue = (metric, side) => {
    const suffix = side === 'home' ? 'Home' : 'Away';
    if (metric === 'cardEffect') {
      const yellow = finiteNonNegative(stats['yellowCards' + suffix]);
      if (yellow == null) return null;
      // Red cards are handled once by the event-time-aware
      // redCardShareAdjustment(); this share feature only reflects yellows.
      return Math.max(0, 1 - Math.min(1, yellow * 0.08));
    }
    if (metric === 'foulPressure') {
      const fouls = finiteNonNegative(stats['fouls' + suffix]);
      return fouls == null ? null : Math.max(0, 1 - Math.min(30, fouls) / 30);
    }
    return finiteNonNegative(stats[metric + suffix]);
  };
  let weightedHome = 0;
  let weightTotal = 0;
  let availableShareWeight = 0;
  const usedMetrics = [];

  for (const [metric, weight] of metrics) {
    if (weight <= 0) continue;
    const rawHome = sideMetricValue(metric, 'home');
    const rawAway = sideMetricValue(metric, 'away');
    // Eksik takım verisini Number(null) ile sıfıra çevirmeyin.
    if (rawHome == null || rawAway == null) {
      weightedHome += 0.5 * weight;
      weightTotal += weight;
      continue;
    }
    const homeValue = metric === 'cardEffect' || metric === 'foulPressure'
      ? rawHome
      : Number(eventAdjustedMetricValue(metric, rawHome, stats, 'home'));
    const awayValue = metric === 'cardEffect' || metric === 'foulPressure'
      ? rawAway
      : Number(eventAdjustedMetricValue(metric, rawAway, stats, 'away'));
    if (!Number.isFinite(homeValue) || !Number.isFinite(awayValue) ||
        homeValue < 0 || awayValue < 0 || homeValue + awayValue <= 0) {
      weightedHome += 0.5 * weight;
      weightTotal += weight;
      continue;
    }
    weightedHome += (homeValue / (homeValue + awayValue)) * weight;
    weightTotal += weight;
    availableShareWeight += weight;
    usedMetrics.push(metric);
  }

  let home = unavailable('Ev sahibi için eşleşen xG, şut veya baskı verisi bekleniyor.');
  let away = unavailable('Deplasman için eşleşen xG, şut veya baskı verisi bekleniyor.');

  const shareCoverage = weightTotal > 0 ? availableShareWeight / weightTotal : 0;
  if (baseTotalProbability != null && weightTotal > 0 && shareCoverage >= 0.25) {
    const baseHomeShare = Math.max(0, Math.min(1, weightedHome / weightTotal));
    // Nine approved weights determine the team share. Live event context is
    // a separate, tightly bounded adjustment and never invents missing values.
    const eventAdjustment = liveEventShareAdjustment(stats) + redCardShareAdjustment(stats, m);
    const leagueShareAdjustment = Number.isFinite(Number(stats.leagueStrengthShareAdjustment))
      ? Math.max(-0.04, Math.min(0.04, Number(stats.leagueStrengthShareAdjustment)))
      : 0;
    const combinedShareAdjustment = Math.max(-0.15, Math.min(
      0.15, eventAdjustment + leagueShareAdjustment
    ));
    const homeShare = Math.max(0, Math.min(1, baseHomeShare + combinedShareAdjustment));
    const totalHazard = -Math.log(Math.max(1e-9, 1 - totalProbability));
    const homeProbability = 1 - Math.exp(-totalHazard * homeShare);
    const awayProbability = 1 - Math.exp(-totalHazard * (1 - homeShare));
    const method = usedMetrics.map(key => ({
      xg: 'xG',
      shotsOnTarget: 'isabetli şut',
      shots: 'şut',
      dangerousAttacks: 'tehlikeli atak',
      attacks: 'atak',
      possession: 'topa sahip olma',
      corners: 'korner',
      cardEffect: 'kart etkisi',
      foulPressure: 'faul etkisi'
    })[key]).join(' + ');

    const makeMarket = (probability, sideLabel) => {
      const olur = Math.round(probability * 1000) / 10;
      return {
        available: true,
        half,
        olur,
        olmaz: Math.round((100 - olur) * 10) / 10,
        raw: probability,
        teamShare: Math.round(homeShare * 10000) / 10000,
        remainingMinutes: remaining,
        method: sideLabel + ' • ' + method +
          (eventAdjustment !== 0 ? ' + canlı olay düzeltmesi' : '') +
          (leagueShareAdjustment !== 0 ? ' + lig durumu düzeltmesi' : ''),
        eventAdjustment: Math.round(eventAdjustment * 1000) / 1000,
        leagueShareAdjustment: Math.round(leagueShareAdjustment * 1000) / 1000,
        independentMarket: true,
        metricCoverage: Math.round(availableShareWeight * 100),
        provisional: true,
        calibrated: false
      };
    };

    home = makeMarket(homeProbability, 'Ev sahibi');
    away = makeMarket(awayProbability, 'Deplasman');
  }

  const reasonCode = metricCoverage < 0.75
    ? 'low_coverage'
    : baseTotalProbability == null
      ? 'insufficient_data'
      : !hasRealXg
        ? 'prediction_created_without_xg'
        : 'prediction_created';
  const diagnostics = {
    half,
    status: reasonCode,
    reasonCode,
    minute,
    addedMinute: added,
    elapsedMinutes: elapsed,
    remainingMinutes: remaining,
    hasRealXg,
    xg: modelMetricValues(stats).xg,
    metricCoveragePercent: Math.round(metricCoverage * 100),
    requiredCoveragePercent: 75,
    redistributedForMissingXg: weighted.redistributedForMissingXg,
    effectiveWeights: weighted.effectiveWeights,
    availableMetrics,
    missingMetrics
  };

  return { total, home, away, diagnostics };
}


function enforceMarketCoherence(markets) {
  if (!markets || typeof markets !== 'object') return markets;
  const total = markets.total;
  if (!total?.available || !Number.isFinite(Number(total.olur))) return markets;

  const round = value => Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
  const probability = value => Math.max(0, Math.min(0.999999, Number(value) / 100));
  const totalYes = round(Number(total.olur));
  const totalProbability = probability(totalYes);
  const totalHazard = -Math.log(1 - totalProbability);
  total.olur = totalYes;
  total.olmaz = round(100 - totalYes);

  const homeAvailable = markets.home?.available &&
    Number.isFinite(Number(markets.home.olur));
  const awayAvailable = markets.away?.available &&
    Number.isFinite(Number(markets.away.olur));

  if (homeAvailable && awayAvailable) {
    // Team markets are calibrated independently for their historical share.
    // Convert those marginals to hazards, preserve their relative share, then
    // rescale them to the calibrated total-goal hazard. This guarantees:
    // P(home scores) <= P(any goal), P(away scores) <= P(any goal), and
    // P(home OR away scores) == P(any goal).
    const homeHazard = -Math.log(1 - probability(markets.home.olur));
    const awayHazard = -Math.log(1 - probability(markets.away.olur));
    const shareDenominator = homeHazard + awayHazard;
    const homeShare = shareDenominator > 0
      ? homeHazard / shareDenominator
      : 0.5;
    const homeYes = round((1 - Math.exp(-totalHazard * homeShare)) * 100);
    const awayYes = round((1 - Math.exp(-totalHazard * (1 - homeShare))) * 100);

    markets.home.coherenceAdjusted =
      Math.abs(homeYes - Number(markets.home.olur)) >= 0.05;
    markets.away.coherenceAdjusted =
      Math.abs(awayYes - Number(markets.away.olur)) >= 0.05;
    markets.home.olur = homeYes;
    markets.home.olmaz = round(100 - homeYes);
    markets.away.olur = awayYes;
    markets.away.olmaz = round(100 - awayYes);
    markets.home.coherenceRule = 'Takım olasılıkları toplam gol olasılığıyla ortak hazard üzerinden tutarlılaştırıldı.';
    markets.away.coherenceRule = 'Takım olasılıkları toplam gol olasılığıyla ortak hazard üzerinden tutarlılaştırıldı.';

    const both = round(Math.max(0, homeYes + awayYes - totalYes));
    const homeOnly = round(Math.max(0, homeYes - both));
    const awayOnly = round(Math.max(0, awayYes - both));
    const noGoal = round(100 - totalYes);
    markets.jointOutcomes = {
      noGoal,
      homeOnly,
      awayOnly,
      both,
      anyGoal: totalYes,
      totalPercent: round(noGoal + homeOnly + awayOnly + both),
      method: 'Coherent calibrated goal-market probabilities'
    };
  } else {
    for (const side of ['home', 'away']) {
      const market = markets[side];
      if (!market?.available || !Number.isFinite(Number(market.olur))) continue;
      const original = round(Number(market.olur));
      const bounded = round(Math.min(original, totalYes));
      market.olur = bounded;
      market.olmaz = round(100 - bounded);
      market.coherenceAdjusted = bounded !== original;
      market.coherenceRule = 'Takımın gol atma olasılığı toplam gol olasılığını aşamaz.';
    }
    markets.jointOutcomes = null;
  }

  return markets;
}

function leagueStrengthShareAdjustment(standings, homeName, awayName) {
  if (!Array.isArray(standings) || standings.length < 2) return 0;
  const homeKey = teamMatchKey(homeName);
  const awayKey = teamMatchKey(awayName);
  const find = key => standings.find(row =>
    teamMatchKey(row?.team?.name || row?.team_name || row?.name) === key
  );
  const home = find(homeKey);
  const away = find(awayKey);
  if (!home || !away) return 0;

  const homePosition = Number(home.position ?? home.overallLeaguePosition);
  const awayPosition = Number(away.position ?? away.overallLeaguePosition);
  const positionValid = Number.isFinite(homePosition) &&
    Number.isFinite(awayPosition) && homePosition > 0 && awayPosition > 0;
  const tableSize = standings.length;
  let adjustment = positionValid && tableSize > 1
    ? ((awayPosition - homePosition) / (tableSize - 1)) * 0.025
    : 0;

  const formScore = value => {
    const form = String(value || '').toUpperCase().replace(/[^WDL]/g, '').slice(-5);
    if (!form) return null;
    return [...form].reduce((sum, result) =>
      sum + (result === 'W' ? 1 : result === 'D' ? 0.5 : 0), 0) / form.length;
  };
  const homeForm = formScore(home.formGuide || home.form || home.recent_form);
  const awayForm = formScore(away.formGuide || away.form || away.recent_form);
  if (homeForm != null && awayForm != null) {
    adjustment += (homeForm - awayForm) * 0.02;
  }
  return Math.max(-0.04, Math.min(0.04, adjustment));
}



const liveMomentumHistory = new Map();

function liveMomentumAdjustment(stats, match, half, currentTime = Date.now()) {
  if (!stats || !match?.id || !Number.isFinite(Number(currentTime))) {
    return { adjustment: 0, windowMinutes: null };
  }

  const finite = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  const total = metric => {
    const direct = finite(stats[metric]);
    if (direct != null) return direct;
    const home = finite(stats[metric + 'Home']);
    const away = finite(stats[metric + 'Away']);
    return home != null && away != null ? home + away : null;
  };

  // xG is required; at least one independent shot/pressure counter must
  // accompany it. Missing provider fields never become zero.
  const xg = total('xg');
  const shotsOnTarget = total('shotsOnTarget');
  const dangerousAttacks = total('dangerousAttacks');
  const bigChances = total('bigChances');
  if (xg == null || (shotsOnTarget == null && dangerousAttacks == null && bigChances == null)) {
    return { adjustment: 0, windowMinutes: null };
  }

  const key = String(match.id) + ':' + String(half);
  const history = liveMomentumHistory.get(key) || [];
  const latest = history[history.length - 1];
  const sample = {
    at: Number(currentTime),
    minute: Math.max(0, Number(match.minute || 0) + Number(match.addedMinute || 0)),
    xg,
    shotsOnTarget,
    dangerousAttacks,
    bigChances
  };

  // Keep at most one sample per minute; this avoids treating rapid polling
  // of an unchanged provider payload as independent evidence.
  if (!latest || sample.at - latest.at >= 60000) {
    const eligible = history.filter(row => {
      const age = sample.at - row.at;
      return age >= 4 * 60000 && age <= 10 * 60000;
    });
    const previous = eligible[eligible.length - 1];
    history.push(sample);
    while (history.length > 12) history.shift();
    liveMomentumHistory.set(key, history);

    if (!previous) return { adjustment: 0, windowMinutes: null };

    const minutes = (sample.at - previous.at) / 60000;
    const xgDelta = xg - previous.xg;
    const sotDelta = shotsOnTarget == null || previous.shotsOnTarget == null
      ? null : shotsOnTarget - previous.shotsOnTarget;
    const dangerDelta = dangerousAttacks == null || previous.dangerousAttacks == null
      ? null : dangerousAttacks - previous.dangerousAttacks;
    const bigChanceDelta = bigChances == null || previous.bigChances == null
      ? null : bigChances - previous.bigChances;

    // A provider counter reset, half switch, or corrected feed invalidates
    // the comparison. Start a new baseline instead of inventing momentum.
    if (xgDelta < -0.02 || (sotDelta != null && sotDelta < 0) ||
        (dangerDelta != null && dangerDelta < 0) ||
        (bigChanceDelta != null && bigChanceDelta < 0)) {
      liveMomentumHistory.set(key, [sample]);
      return { adjustment: 0, windowMinutes: null };
    }

    const xgPerFive = xgDelta / minutes * 5;
    const sotPerFive = sotDelta == null ? null : sotDelta / minutes * 5;
    const dangerPerFive = dangerDelta == null ? null : dangerDelta / minutes * 5;
    const bigChancesInWindow = bigChanceDelta == null ? null : bigChanceDelta;

    let adjustment = 0;
    if (xgPerFive >= 0.20 &&
        ((sotPerFive != null && sotPerFive >= 0.75) ||
         (dangerPerFive != null && dangerPerFive >= 5) ||
         (bigChancesInWindow != null && bigChancesInWindow >= 1))) {
      adjustment = 0.04;
    } else if (xgPerFive >= 0.10 &&
        ((sotPerFive != null && sotPerFive >= 0.5) ||
         (dangerPerFive != null && dangerPerFive >= 3) ||
         (bigChancesInWindow != null && bigChancesInWindow >= 1))) {
      adjustment = 0.025;
    } else if (xgPerFive < 0.03 &&
        (sotPerFive == null || sotPerFive === 0) &&
        (dangerPerFive == null || dangerPerFive < 2)) {
      adjustment = -0.015;
    }

    return {
      adjustment: Math.max(-0.04, Math.min(0.04, adjustment)),
      windowMinutes: Math.round(minutes * 10) / 10
    };
  }

  return { adjustment: 0, windowMinutes: null };
}

function resetLiveMomentumHistory() {
  liveMomentumHistory.clear();
}


function contextualTotalGoalAdjustment(stats) {
  if (!stats || typeof stats !== 'object') return 0;
  const value = stats.leagueStrengthTotalAdjustment == null ||
    stats.leagueStrengthTotalAdjustment === ''
    ? null : Number(stats.leagueStrengthTotalAdjustment);
  return value != null && Number.isFinite(value)
    ? Math.max(-0.04, Math.min(0.04, value))
    : 0;
}

function leagueStrengthTotalAdjustment(standings, homeName, awayName) {
  if (!Array.isArray(standings) || standings.length < 2) return 0;
  const find = name => standings.find(row =>
    teamMatchKey(row?.team?.name || row?.team_name || row?.name) === teamMatchKey(name)
  );
  const home = find(homeName);
  const away = find(awayName);
  if (!home || !away) return 0;

  const formScore = value => {
    const form = String(value || '').toUpperCase().replace(/[^WDL]/g, '').slice(-5);
    if (!form) return null;
    return [...form].reduce((sum, result) =>
      sum + (result === 'W' ? 1 : result === 'D' ? 0.5 : 0), 0) / form.length;
  };
  const forms = [
    formScore(home.formGuide || home.form || home.recent_form),
    formScore(away.formGuide || away.form || away.recent_form)
  ];
  const formAdjustment = forms.every(Number.isFinite)
    ? ((forms[0] + forms[1]) / 2 - 0.5) * 0.04
    : 0;

  const position = row => Number(row.position ?? row.overallLeaguePosition);
  const positions = [position(home), position(away)];
  const positionAdjustment = positions.every(value =>
    Number.isFinite(value) && value > 0
  )
    ? (0.5 - ((positions[0] + positions[1]) / 2 - 1) /
        Math.max(1, standings.length - 1)) * 0.04
    : 0;
  return Math.max(-0.04, Math.min(0.04, formAdjustment + positionAdjustment));
}


function liveEventShareAdjustment() {
  // Corners, card effect and foul pressure are already included in the
  // nine-factor base model. Red-card game-state context is separately bounded
  // below because its team-side and event-time information is more specific.
  return 0;
}

function redCardShareAdjustment(stats, match) {
  if (!stats || !match) return 0;

  const finite = value => {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  };
  const eventRows = normalizeMatchEvents(match.events, match);
  const eventCards = { home: [], away: [] };
  for (const event of eventRows) {
    const type = [
      event?.type?.name, event?.type?.key, event?.type,
      event?.kind, event?.incident, event?.detail, event?.description
    ].filter(Boolean).join(' ').toLowerCase();
    if (!/(red[ _-]*card|second[ _-]*yellow|sent[ _-]*off)/.test(type)) continue;
    const sideText = String(event?.side || event?.teamSide ||
      event?.team_side || '').toLowerCase();
    const side = sideText.includes('home') || sideText === '1'
      ? 'home'
      : sideText.includes('away') || sideText === '2'
        ? 'away' : null;
    if (!side) continue;
    const rawMinute = event?.minute ?? event?.elapsed ??
      event?.time?.minute ?? null;
    const minuteMatch = String(rawMinute ?? '').match(/[0-9]+/);
    eventCards[side].push({
      minute: minuteMatch ? Number(minuteMatch[0]) : null
    });
  }

  const currentMinute = Math.max(0, Number(match.minute || 0) +
    Number(match.addedMinute || 0));
  const statCardsFor = side =>
    finite(stats['redCards' + (side === 'home' ? 'Home' : 'Away')]) ?? 0;
  const cardsFor = side => {
    const eventCount = eventCards[side].filter(card =>
      card.minute == null || card.minute <= currentMinute
    ).length;
    return Math.max(statCardsFor(side), eventCount);
  };
  const homeReds = cardsFor('home');
  const awayReds = cardsFor('away');
  if (homeReds <= 0 && awayReds <= 0) return 0;

  // This is a contextual share adjustment, not a seventh model factor.
  // It uses existing side-split live evidence only to judge whether a
  // dismissed team is still creating enough threat to resist a blanket penalty.
  const pressureMetrics = [
    ['xg', 0.50],
    ['shotsOnTarget', 0.25],
    ['shots', 0.15],
    ['dangerousAttacks', 0.08],
    ['corners', 0.02]
  ];
  const pressureShare = side => {
    let weighted = 0;
    let coverage = 0;
    for (const [metric, weight] of pressureMetrics) {
      const home = finite(stats[metric + 'Home']);
      const away = finite(stats[metric + 'Away']);
      if (home == null || away == null || home + away <= 0) continue;
      const share = side === 'home' ? home / (home + away) : away / (home + away);
      weighted += share * weight;
      coverage += weight;
    }
    return coverage >= 0.25 ? weighted / coverage : null;
  };

  const scoreHome = finite(match.homeScore);
  const scoreAway = finite(match.awayScore);
  if (scoreHome == null || scoreAway == null) return 0;

  const timingFor = side => {
    const eligible = eventCards[side]
      .filter(card => card.minute != null && card.minute <= currentMinute)
      .sort((a, b) => a.minute - b.minute);
    if (eligible.length) {
      return Math.max(0.35, Math.min(1, (90 - eligible[0].minute) / 60));
    }
    // A provider may report a card count without its incident minute.
    if (statCardsFor(side) > 0 || eventCards[side].some(card => card.minute == null)) {
      return 0.70;
    }
    return 0;
  };

  const sideEffect = (side, redCount) => {
    if (redCount <= 0) return 0;
    const trailing = side === 'home'
      ? scoreHome < scoreAway
      : scoreAway < scoreHome;
    const leading = side === 'home'
      ? scoreHome > scoreAway
      : scoreAway > scoreHome;
    const pressure = pressureShare(side);
    const timing = timingFor(side);
    const dismissalPenalty = Math.min(0.05, 0.025 * Math.min(2, redCount));

    // A trailing side may take more risks, but that is not assumed blindly:
    // its own xG/shot/pressure evidence must also be present and meaningful.
    let riskResponse = 0;
    if (trailing && pressure != null && pressure > 0.50) {
      riskResponse = Math.min(0.075, 0.025 + (pressure - 0.50) * 0.18);
    }
    const gameStatePenalty = leading ? 0.008 : 0;
    return timing * (riskResponse - dismissalPenalty - gameStatePenalty);
  };

  const homeEffect = sideEffect('home', homeReds);
  const awayEffect = sideEffect('away', awayReds);
  // Positive values move the share toward the home team; negative toward away.
  return Math.max(-0.10, Math.min(0.10, homeEffect - awayEffect));
}

function wilsonLowerBound(successes, samples, z = 1.96) {
  if (!Number.isFinite(successes) || !Number.isFinite(samples) || samples <= 0) return 0;
  const p = successes / samples;
  const z2 = z * z;
  const denominator = 1 + z2 / samples;
  const center = p + z2 / (2 * samples);
  const margin = z * Math.sqrt((p * (1 - p) / samples) + z2 / (4 * samples * samples));
  return Math.max(0, (center - margin) / denominator);
}

function isValidProbabilityPercent(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && value <= 100;
  }
  if (typeof value !== 'string' || !value.trim()) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100;
}

const SHARED_PHASE_MARKETS = new Set(['first_half_home', 'first_half_away', 'second_half_home', 'second_half_away']);

function calibratePrediction(pred, predictionType, league = null, goalsAtSnapshot = 0, matchContext = null) {
  if (!pred?.available) return pred;
  const predictionPhase = Number(goalsAtSnapshot || 0) > 0
    ? 'post_goal' : 'pre_goal';
  const targetMinute = matchContext && Number.isFinite(Number(matchContext.minute))
    ? Math.max(0, Number(matchContext.minute)) +
      Math.max(0, Number(matchContext.addedMinute || 0)) / 10
    : null;
  const maxMinuteDistance = 7.5;
  const resolved = predictionHistory.filter(row =>
    row.predictionType === predictionType &&
    isSnapshotResolved(row) &&
    isValidProbabilityPercent(row.probability) &&
    (!SHARED_PHASE_MARKETS.has(predictionType) || row.modelFeatures?.calibrationPhaseVersion === 2) &&
    (row.predictionPhase || (Number(row.goalsSoFar || 0) > 0 ? 'post_goal' : 'pre_goal')) === predictionPhase &&
    (!matchContext?.matchId || String(row.matchId || '') !== String(matchContext.matchId))
  );

  // Calibration must compare like with like: a forecast at minute 18 cannot
  // be calibrated against a match's final/latest forecast at minute 83.
  // Select the nearest historical snapshot in match-clock time per match,
  // then apply the probability-neighborhood filter. This avoids mixing
  // different live horizons and excludes the current match from its own cohort.
  const nearestByMatch = new Map();
  for (const row of resolved) {
    const key = String(row.matchId || row.id || '');
    if (!key) continue;
    // Missing historical clock data must not be silently treated as minute 0.
    const rawMinute = row.minute;
    if (targetMinute != null &&
        (rawMinute == null || rawMinute === '' || !Number.isFinite(Number(rawMinute)))) continue;
    const rowMinute = Number(rawMinute ?? 0);
    const rawAddedMinute = row.addedMinute;
    if (targetMinute != null && rawAddedMinute != null &&
        rawAddedMinute !== '' && !Number.isFinite(Number(rawAddedMinute))) continue;
    const minute = Math.max(0, rowMinute) +
      Math.max(0, Number(rawAddedMinute || 0)) / 10;
    const distance = targetMinute == null ? 0 : Math.abs(minute - targetMinute);
    if (targetMinute != null && distance > maxMinuteDistance) continue;
    const parsedTimestamp = Date.parse(row.resolvedAt || row.createdAt || '');
    const timestamp = Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0;
    const previous = nearestByMatch.get(key);
    const rowId = String(row.id || '');
    const previousId = String(previous?.row?.id || '');
    const isBetter = targetMinute == null
      ? (!previous || minute > previous.minute ||
        (minute === previous.minute && timestamp > previous.timestamp) ||
        (minute === previous.minute && timestamp === previous.timestamp &&
          rowId && (!previousId || rowId < previousId)))
      : (!previous || distance < previous.distance ||
        (distance === previous.distance && timestamp > previous.timestamp));
    if (isBetter) {
      nearestByMatch.set(key, { row, minute, distance, timestamp });
    }
  }

  const nearby = [...nearestByMatch.values()]
    .map(item => item.row)
    .filter(row => Math.abs(Number(row.probability) - Number(pred.olur)) <= 5);
  const leagueKey = norm(league || '');
  const leagueNearby = leagueKey
    ? nearby.filter(row => norm(row.league || '') === leagueKey)
    : [];
  const useLeague = leagueNearby.length >= 100;
  const calibrationRows = useLeague ? leagueNearby : nearby;
  const samples = calibrationRows.length;
  const successes = calibrationRows.filter(row => row.outcome).length;
  const observed = samples ? successes / samples * 100 : null;
  const lowerBound = samples ? wilsonLowerBound(successes, samples) * 100 : null;
  const highConfidenceRows = calibrationRows.filter(row =>
    Number(row.probability) >= 90 && Number(row.probability) <= 100
  );
  const highConfidenceSuccesses = highConfidenceRows.filter(row => row.outcome).length;
  const highConfidenceLower95 = highConfidenceRows.length
    ? wilsonLowerBound(highConfidenceSuccesses, highConfidenceRows.length) * 100
    : null;
  const verified90 = Number(pred.olur) >= 90 &&
    highConfidenceRows.length >= 100 &&
    highConfidenceLower95 != null && highConfidenceLower95 >= 90;

  // Fewer than 100 independent, time-aligned matches is not enough to move
  // the displayed probability or claim a high-confidence band is proven.
  if (samples < 100) {
    return {
      ...pred,
      calibrated: false,
      confidenceVerified: false,
      calibrationSamples: samples,
      calibrationScope: useLeague ? 'league' : 'global',
      calibrationPhase: predictionPhase,
      calibrationMinuteAligned: targetMinute != null,
      calibrationMinuteWindow: targetMinute == null ? null : maxMinuteDistance,
      calibrationNotice: 'Bu tahmin dakikası ve pazar için 100 bağımsız maç sonucu bekleniyor; farklı maç dakikaları karıştırılmaz.'
    };
  }

  const weight = samples / (samples + 100);
  const calibrated = Math.max(1, Math.min(99,
    Number(pred.olur) * (1 - weight) + observed * weight
  ));
  const olur = Math.round(calibrated * 10) / 10;
  return {
    ...pred,
    olur,
    olmaz: Math.round((100 - olur) * 10) / 10,
    calibrated: true,
    confidenceVerified: verified90,
    calibrationSamples: samples,
    calibrationScope: useLeague ? 'league' : 'global',
    calibrationPhase: predictionPhase,
    calibrationMinuteAligned: targetMinute != null,
    calibrationMinuteWindow: targetMinute == null ? null : maxMinuteDistance,
    observedRate: Math.round(observed * 10) / 10,
    observedRateLower95: Math.round(lowerBound * 10) / 10,
    highConfidenceSamples: highConfidenceRows.length,
    highConfidenceLower95: highConfidenceLower95 == null ? null : Math.round(highConfidenceLower95 * 10) / 10,
    calibrationNotice: verified90
      ? 'Bu %90+ güven bandı en az 100 bağımsız, aynı dakika aralığındaki maçta %95 Wilson alt sınırıyla doğrulandı.'
      : 'Kalibrasyon uygulanıyor; %90 başarı seviyesi henüz istatistiksel olarak doğrulanmadı.'
  };
}
function calibrationSummary() {
  const marketTypes = [
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away',
    'remaining_match'
  ];
  const resolved = predictionHistory.filter(row =>
    isSnapshotResolved(row) &&
    marketTypes.includes(row.predictionType) &&
    isValidProbabilityPercent(row.probability) &&
    Number(row.probability) >= 0 &&
    Number(row.probability) <= 100 &&
    row.matchId != null
  );

  // Use the first available forecast per match and market. Selecting terminal
  // snapshots can bias results toward near-end decisions and hide early misses.
  const firstByMatchMarket = new Map();
  for (const row of resolved) {
    const key = String(row.matchId) + ':' + row.predictionType;
    const createdAt = Date.parse(row.createdAt || '');
    if (!Number.isFinite(createdAt)) continue;
    const previous = firstByMatchMarket.get(key);
    const rowId = String(row.id || '');
    const previousId = String(previous?.row?.id || '');
    if (!previous || createdAt < previous.timestamp ||
        (createdAt === previous.timestamp && rowId && (!previousId || rowId < previousId))) {
      firstByMatchMarket.set(key, { row, timestamp: createdAt });
    }
  }
  const rows = [...firstByMatchMarket.values()].map(item => item.row);
  const byMatch = new Map();
  const byMarket = {};

  const scoreRows = list => list.map(row => {
    const p = Number(row.probability) / 100;
    const y = row.outcome ? 1 : 0;
    const clipped = Math.max(1e-15, Math.min(1 - 1e-15, p));
    return {
      p: p * 100,
      y,
      correct: (p >= 0.5) === Boolean(y),
      brier: (p - y) ** 2,
      logLoss: -(y * Math.log(clipped) + (1 - y) * Math.log(1 - clipped))
    };
  });
  const metrics = scored => {
    const truePositive = scored.filter(row => row.p >= 50 && row.y === 1).length;
    const falsePositive = scored.filter(row => row.p >= 50 && row.y === 0).length;
    const falseNegative = scored.filter(row => row.p < 50 && row.y === 1).length;
    const trueNegative = scored.filter(row => row.p < 50 && row.y === 0).length;
    const predictedPositive = truePositive + falsePositive;
    const actualPositive = truePositive + falseNegative;
    return {
      resolved: scored.length,
      correct: scored.filter(row => row.correct).length,
      accuracy: scored.length
        ? Math.round(scored.filter(row => row.correct).length / scored.length * 1000) / 10
        : null,
      threshold: 50,
      predictedPositiveCount: predictedPositive,
      actualPositiveCount: actualPositive,
      truePositiveCount: truePositive,
      falsePositiveCount: falsePositive,
      falseNegativeCount: falseNegative,
      trueNegativeCount: trueNegative,
      precision: predictedPositive
        ? Math.round(truePositive / predictedPositive * 1000) / 1000 : null,
      falseDiscoveryRate: predictedPositive
        ? Math.round(falsePositive / predictedPositive * 1000) / 1000 : null,
      falsePositiveRate: falsePositive + trueNegative
        ? Math.round(falsePositive / (falsePositive + trueNegative) * 1000) / 1000 : null,
      recall: actualPositive
        ? Math.round(truePositive / actualPositive * 1000) / 1000 : null,
      brier: scored.length
        ? scored.reduce((sum, row) => sum + row.brier, 0) / scored.length
        : null,
      logLoss: scored.length
        ? scored.reduce((sum, row) => sum + row.logLoss, 0) / scored.length
        : null
    };
  };

  for (const type of marketTypes) {
    byMarket[type] = metrics(scoreRows(rows.filter(row => row.predictionType === type)));
  }
  const scored = scoreRows(rows);
  const reliabilityBuckets = [0, 20, 40, 60, 80, 90].map(from => {
    const upper = from === 80 ? 90 : from === 90 ? 100 : from + 20;
    const bucket = scored.filter(row =>
      row.p >= from && (from === 90 ? row.p <= upper : row.p < upper)
    );
    return {
      range: `${from}-${upper}`,
      count: bucket.length,
      predicted_percent: bucket.length
        ? Math.round(bucket.reduce((sum, row) => sum + row.p, 0) / bucket.length * 10) / 10
        : null,
      actual_percent: bucket.length
        ? Math.round(bucket.reduce((sum, row) => sum + row.y, 0) / bucket.length * 1000) / 10
        : null
    };
  });
  const phaseRows = phase => rows.filter(row =>
    (row.predictionPhase || (Number(row.goalsSoFar || 0) > 0 ? 'post_goal' : 'pre_goal')) === phase
  );
  const byPhase = {
    pre_goal: metrics(scoreRows(phaseRows('pre_goal'))),
    post_goal: metrics(scoreRows(phaseRows('post_goal')))
  };

  for (const row of rows) {
    if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
    byMatch.get(row.matchId).push(row);
  }
  const evaluated = [...byMatch.values()];
  const correctMatches = evaluated.filter(group =>
    group.every(row => (Number(row.probability) >= 50) === Boolean(row.outcome))
  ).length;
  const overall = metrics(scored);

  return {
    enabled: true,
    evaluatedMatches: evaluated.length,
    correctMatches,
    // Main accuracy is market-level: each independently resolved market is one
    // observation. The strict all-markets-per-match score is kept separately.
    measuredAccuracy: overall.accuracy,
    measuredMatchAccuracy: evaluated.length
      ? Math.round(correctMatches / evaluated.length * 1000) / 10
      : null,
    resolvedMarkets: rows.length,
    byMarket,
    byPhase,
    brier: overall.brier,
    logLoss: overall.logLoss,
    reliabilityBuckets,
    minimumSamplesPerBand: 100,
    note: 'Ölçülen doğruluk, son çözümlenmiş her maç/pazar tahmininin ayrı değerlendirilmesiyle hesaplanır. Maç bazlı katı başarı ayrıca gösterilir. Bu ölçüm gelecek tahmin başarısı garantisi değildir.'
  };
}

function performanceSummary(history = predictionHistory) {
  const eligible = history.filter(row =>
    isSnapshotResolved(row) &&
    ['first_half_total', 'first_half_home', 'first_half_away', 'second_half_total', 'second_half_home', 'second_half_away', 'remaining_match'].includes(row.predictionType) &&
    row.matchId != null &&
    isValidProbabilityPercent(row.probability) &&
    Number(row.probability) >= 0 &&
    Number(row.probability) <= 100
  );
  // Match calibrationSummary and the chronological backtest: retain the
  // first available forecast per fixture and market, not the terminal snapshot.
  const first = new Map();
  for (const row of eligible) {
    const key = String(row.matchId) + ':' + row.predictionType;
    const createdAt = Date.parse(row.createdAt || '');
    if (!Number.isFinite(createdAt)) continue;
    const previous = first.get(key);
    const rowId = String(row.id || '');
    const previousId = String(previous?.row?.id || '');
    if (!previous || createdAt < previous.timestamp ||
        (createdAt === previous.timestamp && rowId && (!previousId || rowId < previousId))) {
      first.set(key, { row, timestamp: createdAt });
    }
  }
  const rows = [...first.values()].map(item => item.row);
  const scored = rows.map(row => {
    const probability = Number(row.probability) / 100;
    const outcome = row.outcome ? 1 : 0;
    const epsilon = 1e-15;
    const clipped = Math.max(epsilon, Math.min(1 - epsilon, probability));
    return {
      probability: probability * 100,
      outcome,
      correct: (probability >= 0.5) === Boolean(outcome),
      brier: (probability - outcome) ** 2,
      logLoss: -(outcome * Math.log(clipped) + (1 - outcome) * Math.log(1 - clipped))
    };
  });
  const buckets = [0, 20, 40, 60, 80].map(from => {
    const bucket = scored.filter(row =>
      row.probability >= from &&
      (from === 80 ? row.probability <= 100 : row.probability < from + 20)
    );
    if (!bucket.length) {
      return {
        range: `${from}-${from + 20}`,
        count: 0,
        predicted_percent: null,
        actual_percent: null,
        calibration_error: null,
        threshold_accuracy: null
      };
    }
    const predicted = bucket.reduce((sum, row) => sum + row.probability, 0) / bucket.length;
    const observed = bucket.reduce((sum, row) => sum + row.outcome, 0) / bucket.length * 100;
    const thresholdCorrect = bucket.filter(row => row.correct).length;
    return {
      range: `${from}-${from + 20}`,
      count: bucket.length,
      predicted_percent: Math.round(predicted * 10) / 10,
      actual_percent: Math.round(observed * 10) / 10,
      calibration_error: Math.round(Math.abs(predicted - observed) * 10) / 10,
      threshold_accuracy: Math.round(thresholdCorrect / bucket.length * 1000) / 10
    };
  });

  // Measure the accuracy of the selected side (goal / no goal), not merely
  // whether the raw "goal" probability crossed 50%. A 95% no-goal forecast
  // is therefore evaluated as a no-goal success when the outcome is false.
  const confidenceRows = rows.map(row => {
    const goalProbability = Number(row.probability);
    const predictedGoal = goalProbability >= 50;
    const confidence = Math.max(goalProbability, 100 - goalProbability);
    const correct = predictedGoal === Boolean(row.outcome);
    return { confidence, correct };
  });
  const confidenceBands = [
    { min: 60, max: 70, label: '60-69.9' },
    { min: 70, max: 80, label: '70-79.9' },
    { min: 80, max: 90, label: '80-89.9' },
    { min: 90, max: 100.0001, label: '90-100' }
  ].map(band => {
    const selected = confidenceRows.filter(row =>
      row.confidence >= band.min && row.confidence < band.max
    );
    const correct = selected.filter(row => row.correct).length;
    const count = selected.length;
    const observedAccuracy = count ? correct / count : null;
    const z = 1.96;
    const denominator = count ? 1 + (z * z) / count : null;
    const center = count
      ? observedAccuracy + (z * z) / (2 * count)
      : null;
    const margin = count
      ? z * Math.sqrt(
          observedAccuracy * (1 - observedAccuracy) / count +
          (z * z) / (4 * count * count)
        )
      : null;
    const lower95 = count
      ? Math.max(0, (center - margin) / denominator) * 100
      : null;
    return {
      range: band.label,
      count,
      correct,
      observed_accuracy: observedAccuracy == null
        ? null : Math.round(observedAccuracy * 1000) / 10,
      lower_95_confidence_bound: lower95 == null
        ? null : Math.round(lower95 * 10) / 10,
      verified_90: count >= 100 && lower95 >= 90
    };
  });
  const matches = new Map();
  for (const row of rows) {
    const key = String(row.matchId);
    if (!matches.has(key)) matches.set(key, []);
    matches.get(key).push(row);
  }
  const matchGroups = [...matches.values()];
  const correctMatches = matchGroups.filter(group =>
    group.every(row => (Number(row.probability) >= 50) === Boolean(row.outcome))
  ).length;

  const ninetyBand = confidenceBands.find(band => band.range === '90-100');
  return {
    count: rows.length,
    resolvedMarkets: rows.length,
    evaluatedMatches: matchGroups.length,
    correctMatches,
    measuredMatchAccuracy: matchGroups.length
      ? Math.round(correctMatches / matchGroups.length * 1000) / 10
      : null,
    accuracy: scored.length
      ? Math.round(scored.filter(row => row.correct).length / scored.length * 1000) / 10
      : null,
    brier: scored.length
      ? scored.reduce((sum, row) => sum + row.brier, 0) / scored.length
      : null,
    logLoss: scored.length
      ? scored.reduce((sum, row) => sum + row.logLoss, 0) / scored.length
      : null,
    byMarket: Object.fromEntries(
      [...new Set(rows.map(row => row.predictionType))].sort().map(type => {
        const marketRows = scored.filter((_, index) => rows[index].predictionType === type);
        const correct = marketRows.filter(row => row.correct).length;
        const truePositive = marketRows.filter(row => row.probability >= 50 && row.outcome === 1).length;
        const falsePositive = marketRows.filter(row => row.probability >= 50 && row.outcome === 0).length;
        const falseNegative = marketRows.filter(row => row.probability < 50 && row.outcome === 1).length;
        const trueNegative = marketRows.filter(row => row.probability < 50 && row.outcome === 0).length;
        const predictedPositive = truePositive + falsePositive;
        const actualPositive = truePositive + falseNegative;
        return [type, {
          count: marketRows.length,
          accuracy: marketRows.length
            ? Math.round(correct / marketRows.length * 1000) / 10 : null,
          predictedPositiveCount: predictedPositive,
          actualPositiveCount: actualPositive,
          truePositiveCount: truePositive,
          falsePositiveCount: falsePositive,
          falseNegativeCount: falseNegative,
          trueNegativeCount: trueNegative,
          precision: predictedPositive ? Math.round(truePositive / predictedPositive * 1000) / 1000 : null,
          falseDiscoveryRate: predictedPositive ? Math.round(falsePositive / predictedPositive * 1000) / 1000 : null,
          falsePositiveRate: falsePositive + trueNegative
            ? Math.round(falsePositive / (falsePositive + trueNegative) * 1000) / 1000 : null,
          recall: actualPositive ? Math.round(truePositive / actualPositive * 1000) / 1000 : null,
          brier: marketRows.length
            ? marketRows.reduce((sum, row) => sum + row.brier, 0) / marketRows.length : null,
          logLoss: marketRows.length
            ? marketRows.reduce((sum, row) => sum + row.logLoss, 0) / marketRows.length : null
        }];
      })
    ),
    buckets,
    confidenceBands,
    chronologicalEnsemble: evaluateChronologicalEnsemble(history),
    liveDecisionPoints: evaluateLiveDecisionPoints(history),
    verified90: Boolean(ninetyBand?.verified_90),
    confidencePolicy: {
      minimumSamplesForVerified90: 100,
      confidenceInterval: 'Wilson 95%',
      note: '90% doğruluk etiketi ancak 90-100 güven bandında en az 100 bağımsız maç-pazar sonucu ve Wilson alt güven sınırı en az %90 ise doğrulanır.'
    }
  };
}

function pushBounded(list, item, limit = HISTORY_LIMIT) {
  list.push(item);

  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function parseValidGoalScore(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function createHalfTimeStateSnapshot(m, stats, homeScore, awayScore) {
  const home = parseValidGoalScore(homeScore);
  const away = parseValidGoalScore(awayScore);
  if (home == null || away == null || !m?.id) return null;
  const safeStats = {};
  if (stats && typeof stats === 'object') {
    for (const [key, value] of Object.entries(stats)) {
      if (value == null || value === '') {
        safeStats[key] = null;
        continue;
      }
      const number = Number(value);
      safeStats[key] = Number.isFinite(number) ? number : null;
    }
  }
  const total = home + away;
  return {
    id: 'halftime-state:' + m.id,
    matchId: m.id,
    home: m.home,
    away: m.away,
    league: m.league,
    half: 0,
    predictionType: 'halftime_state',
    minute: 45,
    addedMinute: 0,
    score: JSON.stringify({ home, away, total, stats: safeStats }),
    goalsSoFar: total,
    probability: 0,
    outcome: null,
    createdAt: now()
  };
}

function restoreHalfTimeState(row) {
  if (!row || row.predictionType !== 'halftime_state' || !row.matchId) return false;
  try {
    const state = JSON.parse(row.score || '');
    if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
    const home = parseValidGoalScore(state.home);
    const away = parseValidGoalScore(state.away);
    const total = parseValidGoalScore(state.total);
    if (home == null || away == null || total == null ||
        total !== home + away) return false;
    halfTimeScores.set(row.matchId, { home, away, total });
    halfTimeGoals.set(row.matchId, total);
    if (state.stats && typeof state.stats === 'object') {
      halfTimeStats.set(row.matchId, state.stats);
    }
    return true;
  } catch {
    return false;
  }
}

function predictionPhaseGoals(m, predictionType) {
  const home = parseValidGoalScore(m?.homeScore);
  const away = parseValidGoalScore(m?.awayScore);
  if (home == null || away == null) return null;
  const total = home + away;

  // Calibration phase is shared by all markets within the same half.
  // A home-only or away-only goal must not create different pre/post-goal
  // cohorts for the two team markets.
  if (predictionType.startsWith('first_half_')) return total;

  if (predictionType.startsWith('second_half_')) {
    const halfTime = halfTimeScores.get(m.id);
    if (!halfTime || typeof halfTime !== 'object') return null;
    return Math.max(0, total - Number(halfTime.total || 0));
  }

  return total;
}

function saveSnapshot(m, predictionType, pred, baseline = null, stats = null, shadowShotXg = null) {
  if (!pred?.available) return;
  const half = predictionType.startsWith('first_half') ? 1
    : predictionType.startsWith('second_half') ? 2 : 3;
  const goals = baseline == null ? totalGoals(m) : baseline;
  const phaseGoals = predictionPhaseGoals(m, predictionType) ?? goals;
  if (goals == null || !Number.isFinite(Number(goals))) return;

  // Record a fresh forecast every five match-minutes and immediately after
  // any score change. This gives calibration a sequence of real forecasts,
  // rather than permanently retaining only the first forecast per half.
  // Missing or malformed clock data must not be fabricated as minute zero.
  const rawMinute = m?.minute;
  const rawAddedMinute = m?.addedMinute ?? 0;
  if (rawMinute == null || rawMinute === '' ||
      (typeof rawMinute === 'string' && !rawMinute.trim()) ||
      rawAddedMinute == null || rawAddedMinute === '' ||
      (typeof rawAddedMinute === 'string' && !rawAddedMinute.trim())) return;
  const minute = Number(rawMinute);
  const added = Number(rawAddedMinute);
  if (!Number.isFinite(minute) || !Number.isFinite(added) ||
      minute < 0 || added < 0) return;
  const minuteBucket = Math.floor((minute + added) / 5);
  const score = `${m.homeScore}-${m.awayScore}`;
  const key = `${m.id}:${predictionType}:${minuteBucket}:${score}`;
  if (lastSnapshot.has(key)) return;

  const row = {
    id: `${m.id}:${predictionType}:${crypto.randomUUID()}`,
    matchId: m.id,
    home: m.home,
    away: m.away,
    league: m.league,
    half,
    predictionType,
    minute,
    addedMinute: added,
    score,
    goalsSoFar: goals,
    predictionPhase: Number(phaseGoals) > 0 ? 'post_goal' : 'pre_goal',
    modelFeatures: (() => {
      // Preserve shadow-only shot xG even when the regular stats provider
      // has not returned a usable team-stat object yet.
      const sourceStats = stats && typeof stats === 'object' ? stats : {};
      const featureKeys = [
        'xg', 'xgHome', 'xgAway',
        'shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway',
        'shots', 'shotsHome', 'shotsAway',
        'dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway',
        'attacks', 'attacksHome', 'attacksAway',
        'possession', 'possessionHome', 'possessionAway',
        'bigChances', 'bigChancesHome', 'bigChancesAway',
        'bigChancesMissed', 'bigChancesMissedHome', 'bigChancesMissedAway',
        'corners', 'cornersHome', 'cornersAway',
        'yellowCards', 'yellowCardsHome', 'yellowCardsAway',
        'redCards', 'redCardsHome', 'redCardsAway',
        'saves', 'savesHome', 'savesAway',
        'fouls', 'foulsHome', 'foulsAway',
        'leagueStrengthTotalAdjustment', 'leagueStrengthShareAdjustment'
      ];
      const metrics = {};
      const strictNumber = value => {
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value !== 'string' || !value.trim()) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
      };
      for (const key of featureKeys) {
        const number = strictNumber(sourceStats[key]);
        if (number != null) metrics[key] = number;
      }
      const historical = strictNumber(pred.historicalBaseline?.probability);
      const liveValue = strictNumber(pred.olur);
      const rawValue = strictNumber(pred.raw);
      const momentumValue = strictNumber(pred.momentumAdjustment);
      return {
        schemaVersion: 1,
        calibrationPhaseVersion: 2,
        metrics,
        shadow: (() => {
          const shotXg = shadowShotXg || pitchApiShotXgCache.get(String(
            m.providerMatchIds?.pitchapi ||
            (m.provider === 'pitchapi' ? (m.providerMatchId || m.id) : '')
          ))?.data;
          return shotXg ? { shotXg } : {};
        })(),
        context: (() => {
          // Keep the stored timing identical to the active predictor. The
          // previous metadata used 92 for remaining_match although its model
          // runs to 95, and it omitted the predictors' minimum elapsed minute.
          const elapsedMinute = half === 1
            ? Math.max(1, minute + added)
            : half === 2
              ? Math.max(1, minute > 45 ? minute - 45 + added : added)
              : Math.max(0, minute + added);
          const expectedEnd = half === 1
            ? (minute >= 45 ? 45 + added + 2 : 47)
            : half === 2
              ? (minute >= 90 ? 45 + added + 2 : 47)
              : (minute >= 90 ? 90 + added + 2 : 95);
          return {
            half,
            elapsedMinute,
            remainingMinutes: Math.max(0, expectedEnd - elapsedMinute),
            score,
            predictionType
          };
        })(),
        // Store the final probability shown to users as the live-model
        // benchmark. Keep the pre-calibration raw output separately so the
        // shadow backtest never compares against a different forecast.
        liveModelProbability: liveValue != null &&
          liveValue >= 0 && liveValue <= 100
          ? liveValue : null,
        rawModelProbability: rawValue != null &&
          rawValue >= 0 && rawValue <= 1
          ? rawValue * 100 : null,
        historicalProbability: pred.historicalBaseline?.available &&
          historical != null && Number.isFinite(historical) &&
          historical >= 0 && historical <= 100 ? historical : null,
        historicalSampleCount: strictNumber(pred.historicalBaseline?.distinctMatchCount) != null
          ? Math.max(0, strictNumber(pred.historicalBaseline.distinctMatchCount)) : 0,
        momentumAdjustment: momentumValue
      };
    })(),
    probability: pred.olur,
    outcome: null,
    resolved: false,
    createdAt: now()
  };

  pushBounded(predictionHistory, row);
  lastSnapshot.set(key, Date.now());
  persistSnapshot(row);
}

function resolvePredictions(matchId, predictionType, finalTotalGoals) {
  // Eksik/bozuk bir bitiş skoru "gol olmadı" diye kalibrasyona yazılamaz.
  if (finalTotalGoals == null || finalTotalGoals === '') return;
  const finalGoals = Number(finalTotalGoals);
  if (!Number.isFinite(finalGoals) || finalGoals < 0 ||
      !Number.isInteger(finalGoals)) return;

  for (const row of predictionHistory) {
    if (
      row.matchId !== matchId ||
      row.predictionType !== predictionType
    ) continue;

    const baseline = Number(row.goalsSoFar);
    if (!Number.isFinite(baseline) || baseline < 0) continue;

    // Aynı kanonik bitiş skoru tekrar işlendiğinde gereksiz yazım yapma.
    // Ancak daha önce hatalı/erken bir FT skoru ile çözülmüş kayıt varsa,
    // doğrulanmış yeni sonuçla outcome değerini yeniden hesapla.
    const nextOutcome = finalGoals > baseline;
    if (isSnapshotResolved(row) && row.outcome === nextOutcome) continue;

    // Her tahmin, tahmin anındaki dönem skoruyla o dönemin gerçek
    // bitiş skorunu karşılaştırır; eksik skor asla "olmaz" sayılmaz.
    row.outcome = nextOutcome;
    row.resolved = true;
    row.resolvedAt = now();
    persistSnapshot(row);
  }
}

function resolveHalfTimePredictions(matchId, finalHomeScore, finalAwayScore, halfTime, options = {}) {
  if (!halfTime || typeof halfTime !== 'object' || Array.isArray(halfTime)) return false;
  const home = parseValidGoalScore(finalHomeScore);
  const away = parseValidGoalScore(finalAwayScore);
  const htHome = parseValidGoalScore(halfTime.home);
  const htAway = parseValidGoalScore(halfTime.away);
  const htTotal = parseValidGoalScore(halfTime.total);
  if ([home, away, htHome, htAway, htTotal].some(value => value == null) ||
      htTotal !== htHome + htAway || home < htHome || away < htAway) return false;

  resolvePredictions(matchId, 'first_half_total', htTotal);
  resolvePredictions(matchId, 'first_half_home', htHome);
  resolvePredictions(matchId, 'first_half_away', htAway);

  // AET skoru uzatma gollerini de içerir; 90. dakika skoru olmadan
  // normal ikinci yarı pazarlarını güvenilir biçimde sonuçlandıramayız.
  if (options.includeSecondHalf === false) return true;

  resolvePredictions(matchId, 'second_half_total', (home + away) - htTotal);
  resolvePredictions(matchId, 'second_half_home', home - htHome);
  resolvePredictions(matchId, 'second_half_away', away - htAway);
  return true;
}
function totalGoals(m) {
  if (!m || typeof m !== 'object') return null;
  const home = parseValidGoalScore(m.homeScore);
  const away = parseValidGoalScore(m.awayScore);
  if (home == null || away == null) return null;
  const total = home + away;
  return Number.isSafeInteger(total) ? total : null;
}


function specialMarketStat(result, metric, side) {
  const stats = result?.statistics;
  if (!stats || typeof stats !== 'object') return null;
  const key = metric + (side === 'home' ? 'Home' : 'Away');
  const raw = stats[key];
  if (raw == null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function poissonOverProbability(lambda, line) {
  if (!Number.isFinite(lambda) || lambda < 0) return null;
  const maximum = Math.floor(line);
  let term = Math.exp(-lambda);
  let cumulative = term;
  for (let k = 1; k <= maximum; k += 1) {
    term *= lambda / k;
    cumulative += term;
  }
  return Math.max(0, Math.min(1, 1 - cumulative));
}

function buildSpecialMarketModel(match, metric, history = resultHistory) {
  const isRed = metric === 'redCards';
  const league = norm(match?.league || '');
  const homeKey = teamMatchKey(match?.home || '');
  const awayKey = teamMatchKey(match?.away || '');
  const unavailable = reason => ({
    available: false,
    calibrated: false,
    metric,
    reason,
    samples: { league: 0, homeTeam: 0, awayTeam: 0 },
    markets: []
  });

  if (!league || !homeKey || !awayKey) {
    return unavailable('Lig veya takım bilgisi eksik.');
  }

  const rows = [];
  for (const result of history) {
    const resultLeague = norm(result?.league || result?.statistics?._modelMeta?.league || '');
    if (resultLeague !== league) continue;
    const homeFor = specialMarketStat(result, metric, 'home');
    const awayFor = specialMarketStat(result, metric, 'away');
    if (homeFor == null || awayFor == null) continue;
    rows.push({
      home: teamMatchKey(result.home),
      away: teamMatchKey(result.away),
      homeFor,
      awayFor
    });
  }

  const teamRows = teamKey => rows.flatMap(row => {
    if (row.home === teamKey) return [{ for: row.homeFor, against: row.awayFor }];
    if (row.away === teamKey) return [{ for: row.awayFor, against: row.homeFor }];
    return [];
  });
  const homeRows = teamRows(homeKey);
  const awayRows = teamRows(awayKey);
  const samples = {
    league: rows.length,
    homeTeam: homeRows.length,
    awayTeam: awayRows.length
  };
  const minimumLeague = isRed ? 80 : 30;
  const minimumTeam = isRed ? 15 : 8;

  if (rows.length < minimumLeague ||
      homeRows.length < minimumTeam || awayRows.length < minimumTeam) {
    return {
      ...unavailable('Bağımsız takım ve lig örneklemi henüz yeterli değil.'),
      samples,
      requiredSamples: { league: minimumLeague, eachTeam: minimumTeam }
    };
  }

  const redEvents = rows.reduce((sum, row) => sum + row.homeFor + row.awayFor, 0);
  if (isRed && redEvents < 5) {
    return {
      ...unavailable('Kırmızı kart oranını modellemek için ligde yeterli olay yok.'),
      samples: { ...samples, observedEvents: redEvents },
      requiredSamples: { league: minimumLeague, eachTeam: minimumTeam, events: 5 }
    };
  }

  const leagueSideMean = rows.reduce((sum, row) =>
    sum + row.homeFor + row.awayFor, 0) / (rows.length * 2);
  const shrink = (values, key) => {
    const mean = values.reduce((sum, row) => sum + row[key], 0) / values.length;
    return (mean * values.length + leagueSideMean * 5) / (values.length + 5);
  };
  const homeForMean = shrink(homeRows, 'for');
  const homeAgainstMean = shrink(homeRows, 'against');
  const awayForMean = shrink(awayRows, 'for');
  const awayAgainstMean = shrink(awayRows, 'against');
  const expectedHome = (homeForMean + awayAgainstMean) / 2;
  const expectedAway = (awayForMean + homeAgainstMean) / 2;
  const expectedTotal = expectedHome + expectedAway;
  const lines = isRed ? [0.5, 1.5] : metric === 'corners'
    ? [7.5, 8.5, 9.5, 10.5]
    : [2.5, 3.5, 4.5, 5.5];

  return {
    available: true,
    calibrated: false,
    status: 'experimental',
    metric,
    model: 'league-team-shrunk-poisson-v1',
    expectedTotal: Math.round(expectedTotal * 100) / 100,
    expectedHome: Math.round(expectedHome * 100) / 100,
    expectedAway: Math.round(expectedAway * 100) / 100,
    samples,
    markets: lines.map(line => {
      const over = poissonOverProbability(expectedTotal, line);
      return {
        line,
        over: Math.round(over * 1000) / 10,
        under: Math.round((1 - over) * 1000) / 10
      };
    }),
    notice: 'Bu istatistiksel deneysel tahmindir; geçmiş örneklemle hesaplanır ve henüz bağımsız tahmin geçmişiyle kalibre edilmemiştir.'
  };
}

function buildSpecialMarketModels(match, history = resultHistory) {
  return {
    corners: buildSpecialMarketModel(match, 'corners', history),
    yellowCards: buildSpecialMarketModel(match, 'yellowCards', history),
    redCards: buildSpecialMarketModel(match, 'redCards', history)
  };
}

function finishMatch(m) {
  stopPitchLiveStream(m.id);

  // Canceled, postponed and abandoned fixtures are terminal for list cleanup,
  // but they are not completed football results and must never resolve forecasts.
  if (!isFinalResultStatus(m.status)) {
    matches.delete(m.id);
    analyses.delete(m.id);
    terminalStatusChecks.delete(m.id);
    matchDetailsCache.delete(m.id);
    matchSquadCache.delete(m.id);
    lastScore.delete(m.id);
    lastPeriod.delete(m.id);
    halfTimeGoals.delete(m.id);
    halfTimeScores.delete(m.id);
    halfTimeStats.delete(m.id);
    for (const key of lastSnapshot.keys()) {
      if (key.startsWith(m.id + ':')) lastSnapshot.delete(key);
    }
    return false;
  }

  // Doğrulanmış sonuç tahmin geçmişinin sabit referansıdır. Sonradan gelen
  // farklı FT/AET skoru sessizce kaybolmasın; ana sonucu değiştirmeden denetim
  // notuna ekle. Böylece geçmişte çözümlenen tahminler geriye dönük oynatılmaz.
  const previousCompleted = completed.get(m.id);
  if (previousCompleted && totalGoals(previousCompleted) != null) {
    const previousScore = String(previousCompleted.homeScore) + '-' + String(previousCompleted.awayScore);
    const incomingScore = totalGoals(m) == null ? null : String(m.homeScore) + '-' + String(m.awayScore);
    const existingIndex = resultHistory.findIndex(row => row.matchId === m.id);
    // A completed marker may outlive its bounded history row. Rebuild the
    // canonical result even when the repeated provider score is identical.
    const canonical = existingIndex >= 0
      ? resultHistory[existingIndex]
      : {
          matchId: m.id,
          home: previousCompleted.home,
          away: previousCompleted.away,
          league: previousCompleted.league || '',
          homeScore: previousCompleted.homeScore,
          awayScore: previousCompleted.awayScore,
          status: previousCompleted.status || 'FT',
          statistics: previousCompleted.statistics || previousCompleted.finalStatistics || null,
          events: normalizeMatchEvents(previousCompleted.events, previousCompleted),
          finishedAt: previousCompleted.finishedAt || now()
        };
    if (existingIndex < 0) pushBounded(resultHistory, canonical, 1000);

    if (incomingScore && incomingScore !== previousScore && canonical) {
      const statistics = canonical.statistics && typeof canonical.statistics === 'object'
        ? { ...canonical.statistics }
        : {};
      const audit = Array.isArray(statistics._resultAudit) ? [...statistics._resultAudit] : [];
      const auditKey = [incomingScore, norm(m.status), String(m.provider || '')].join('|');
      if (!audit.some(item => item.key === auditKey)) {
        audit.push({
          key: auditKey,
          reportedHomeScore: m.homeScore,
          reportedAwayScore: m.awayScore,
          reportedStatus: m.status,
          provider: m.provider || null,
          sources: Array.isArray(m.sources) ? m.sources : [],
          observedAt: now(),
          reason: 'final_score_conflicts_with_canonical_result'
        });
        statistics._resultAudit = audit.slice(-10);
        canonical.statistics = statistics;
      }
    }
    // Upsert the canonical copy to repair missing persistence without ever
    // allowing a repeated or conflicting provider row to replace its score.
    persistResult(canonical);
    return;
  }

  const goals = totalGoals(m);
  sendPushNotification('Maç sona erdi',
    m.home + ' ' + m.homeScore + '-' + m.awayScore + ' ' + m.away,
    { type: 'match_finished', matchId: m.id, score: String(m.homeScore) + '-' + String(m.awayScore) }
  ).catch(error => console.warn('Maç sonucu bildirimi gönderilemedi:', error.message));
  const finalAnalysis = analyses.get(m.id) || null;
  const finalStatistics = finalAnalysis?.statistics
    ? { ...finalAnalysis.statistics }
    : null;

  completed.set(m.id, {
    ...m,
    finalStatistics,
    finishedAt: now()
  });

  if (goals != null) {
    const isAet = isExtraTimeFinalStatus(m.status);
    // remaining_match is defined to the end of regular time, not extra time.
    if (!isAet) resolvePredictions(m.id, 'remaining_match', goals);
    const ht = halfTimeScores.get(m.id);
    if (ht) resolveHalfTimePredictions(m.id, m.homeScore, m.awayScore, ht, {
      includeSecondHalf: !isAet
    });
  }

  const result = {
    matchId: m.id,
    home: m.home,
    away: m.away,
    league: m.league || '',
    homeScore: m.homeScore,
    awayScore: m.awayScore,
    status: m.status,
    // Lig bilgisi JSONB içinde saklanır; geçmiş model örnekleri ligden ayrıştırılabilir.
    statistics: {
      ...(finalStatistics && typeof finalStatistics === 'object' ? finalStatistics : {}),
      _modelMeta: { league: m.league || '', capturedAt: now() },
      // Keep provider identity and kickoff context with the canonical result.
      // This enables later cross-provider duplicate audits without guessing
      // from team names or changing the primary match_id key.
      _fixtureIdentity: {
        kickoff: m.kickoff || null,
        country: m.country || '',
        season: m.season == null ? null : String(m.season),
        provider: m.provider || null,
        providerMatchId: m.providerMatchId || String(m.id),
        providerMatchIds: m.providerMatchIds && typeof m.providerMatchIds === 'object'
          ? { ...m.providerMatchIds }
          : {},
        providerLeagueIds: m.providerLeagueIds && typeof m.providerLeagueIds === 'object'
          ? { ...m.providerLeagueIds }
          : {},
        providerTeamIds: m.providerTeamIds && typeof m.providerTeamIds === 'object'
          ? JSON.parse(JSON.stringify(m.providerTeamIds))
          : {}
      }
    },
    events: normalizeMatchEvents(m.events, m),
    finishedAt: now()
  };

  const existingResultIndex = resultHistory.findIndex(r => r.matchId === m.id);
  if (existingResultIndex >= 0) {
    resultHistory[existingResultIndex] = result;
  } else {
    pushBounded(resultHistory, result, 1000);
  }
  persistResult(result);

  matches.delete(m.id);
  analyses.delete(m.id);
  matchDetailsCache.delete(m.id);
  matchSquadCache.delete(m.id);
  lastScore.delete(m.id);
  lastPeriod.delete(m.id);
  halfTimeGoals.delete(m.id);
  // Skor henüz gelmediyse devre arası verisini sakla; düzeltilmiş FT
  // yanıtı geldiğinde ilk/ikinci yarı tahminlerini çözebilmeliyiz.
  if (goals != null) {
    halfTimeScores.delete(m.id);
    halfTimeStats.delete(m.id);
  }
  for (const key of lastSnapshot.keys()) {
    if (key.startsWith(m.id + ':')) lastSnapshot.delete(key);
  }
}

async function getFirebaseAccessToken() {
  const raw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) return null;

  const serviceAccount = JSON.parse(raw);
  if (!serviceAccount.client_email || !serviceAccount.private_key || !serviceAccount.project_id) {
    throw new Error('Firebase service account JSON eksik alan içeriyor.');
  }

  if (firebaseAccessToken && Date.now() < firebaseAccessTokenExpiresAt - 60000) {
    return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
  }

  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issuedAt = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/identitytoolkit',
    aud: 'https://oauth2.googleapis.com/token',
    iat: issuedAt,
    exp: issuedAt + 3600
  });
  // Render env vars may preserve PEM line breaks as literal \\n sequences.
  // Normalize both escaped and real line endings before signing the service-account JWT.
  const privateKey = String(serviceAccount.private_key)
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();

  // Validate the PEM explicitly so a malformed Render secret produces a
  // useful, non-sensitive diagnostic instead of an opaque OpenSSL decoder error.
  let signingKey;
  try {
    signingKey = crypto.createPrivateKey(privateKey);
    if (signingKey.asymmetricKeyType !== 'rsa') {
      throw new Error('Beklenen RSA anahtarı yerine ' + String(signingKey.asymmetricKeyType || 'bilinmeyen') + ' anahtarı bulundu.');
    }
  } catch (error) {
    const firstLine = privateKey.split('\n')[0].slice(0, 48);
    const safeHeader = /^-----BEGIN (?:RSA )?PRIVATE KEY-----$/.test(firstLine)
      ? firstLine
      : 'PEM başlığı tanınmadı';
    throw new Error('Firebase private_key PEM doğrulaması başarısız: ' +
      String(error.code || error.message || 'bilinmeyen anahtar biçimi').slice(0, 180) +
      ' | başlık=' + safeHeader +
      ' | karakter=' + privateKey.length +
      ' | satır=' + privateKey.split('\n').length);
  }

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const assertion = unsigned + '.' + signer.sign(signingKey, 'base64url');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    throw new Error('Firebase OAuth token alınamadı: ' + (payload.error_description || response.status));
  }

  firebaseAccessToken = payload.access_token;
  firebaseAccessTokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return { token: firebaseAccessToken, projectId: serviceAccount.project_id };
}

function isCurrentPredictionNotification(match, analysis, data, currentTime = Date.now(), activeLiveCount = 1) {
  if (!match || !analysis || !data || !isLive(match) ||
      match.providerStale === true) return false;

  // The notification is valid only while the exact forecast that created it
  // remains the current, fresh analysis for the same score and match period.
  const currentAnalysis = analysisForMatch(
    match, analysis, currentTime, activeLiveCount
  );
  const activeMarket = Number(analysis.currentHalf) === 1
    ? analysis.firstHalf?.total
    : Number(analysis.currentHalf) === 2
      ? analysis.secondHalf?.total
      : null;
  if (currentAnalysis !== analysis || analysis.dataFreshness !== 'current' ||
      !activeMarket?.available ||
      String(data.analysisUpdatedAt || '') !== String(analysis.updatedAt || '') ||
      Number(data.half) !== Number(analysis.currentHalf) ||
      Number(data.probability) !== Number(activeMarket.olur) ||
      String(data.score || '') !== `${match.homeScore}-${match.awayScore}` ||
      Number(data.minute) !== Number(applyEstimatedClock(match, currentTime).minute)) return false;

  return true;
}

async function sendPushNotification(title, body, data = {}, targetToken = null) {
  if (notificationTokens.size === 0) return { sent: 0, skipped: true };
  if (fcmNotificationCooldownUntil > Date.now()) {
    return { sent: 0, skipped: true, reason: 'fcm_temporarily_paused' };
  }

  const isPrediction = String(data.type || '').includes('prediction_update');
  const isCurrent = () => {
    if (!isPrediction) return true;
    const match = matches.get(String(data.matchId));
    const activeLiveCount = [...matches.values()].filter(isLive).length;
    return isCurrentPredictionNotification(
      match, analyses.get(String(data.matchId)), data, Date.now(), activeLiveCount
    );
  };
  if (!isCurrent()) {
    return { sent: 0, skipped: true, reason: 'prediction_snapshot_outdated' };
  }

  let auth;
  try {
    auth = await getFirebaseAccessToken();
  } catch (error) {
    // A broken service-account key is not recoverable by retrying for every
    // match. Pause notification attempts for ten minutes and keep match data live.
    fcmNotificationCooldownUntil = Date.now() + 10 * 60 * 1000;
    throw error;
  }
  if (!auth) return { sent: 0, skipped: true, reason: 'Firebase service account yapılandırılmadı.' };
  // OAuth token acquisition may take time; do not send a superseded forecast.
  if (!isCurrent()) {
    return { sent: 0, skipped: true, reason: 'prediction_snapshot_outdated' };
  }

  let sent = 0;
  for (const [token, device] of [...notificationTokens.entries()]) {
    if (targetToken && token !== targetToken) continue;
    if (!isCurrent()) break;
    if (!device?.enabled) continue;
    const type = String(data.type || '');
    const category = type.includes('goal') ? 'goals'
      : type.includes('red_card') ? 'redCards'
      : type.includes('match_started') ? 'matchStart'
      : type.includes('match_finished') ? 'matchFinished'
      : 'matchUpdates';
    if (type !== 'notification_test' && device.preferences?.[category] === false) continue;
    const response = await fetch(
      'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(auth.projectId) + '/messages:send',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + auth.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
            android: { priority: 'HIGH' }
          }
        })
      }
    );

    const result = await response.json().catch(() => ({}));
    if (response.ok) {
      sent += 1;
    } else {
      const errorDetails = Array.isArray(result.error?.details) ? result.error.details : [];
      const fcmError = errorDetails.find(detail =>
        String(detail['@type'] || '').includes('google.firebase.fcm.v1.FcmError')
      );
      const fcmErrorCode = String(fcmError?.errorCode || '');
      // A generic 404 can indicate a project/endpoint problem, not an invalid
      // device token. Remove a token only when FCM explicitly says UNREGISTERED.
      if (fcmErrorCode === 'UNREGISTERED' || result.error?.status === 'UNREGISTERED') {
        notificationTokens.delete(token);
        // Keep the durable device registry in sync; otherwise an app restart
        // restores the same dead token and retries it for every notification.
        if (supabaseConfigured()) {
          try {
            await supabaseRequest(
              'goal_radar_notification_devices?token=eq.' + encodeURIComponent(token),
              { method: 'DELETE', prefer: 'return=minimal' }
            );
          } catch (cleanupError) {
            console.warn('[FCM] Geçersiz cihaz kaydı veritabanından silinemedi:', cleanupError.message);
          }
        }
      }
      const errorMessage = String(result.error?.message || '').slice(0, 180);
      console.warn(
        'FCM gönderimi başarısız:',
        response.status,
        result.error?.status || 'UNKNOWN',
        fcmErrorCode || 'NO_FCM_ERROR_CODE',
        errorMessage
      );
    }
  }

  return { sent, registered: notificationTokens.size };
}

async function analyze(m, live) {
  let stats = null;
  let sportStats = null;
  let goalStats = null;
  const provider = m.provider || 'pitchapi';
  // A fixture can be displayed through a backup provider while still carrying
  // its verified PitchAPI fixture ID. Query PitchAPI by that ID as well;
  // never fall back to a GOAL/SportAPI ID for a PitchAPI request.
  const pitchApiProviderId = verifiedPitchApiMatchId(m);
  // PitchAPI's live snapshot already carries the current team statistics.
  // Use /stats only as a fallback when the live payload has no recognized
  // metrics; repeatedly calling an empty secondary endpoint wastes quota.
  const half = currentHalf(m, live);
  const liveHasStats = hasRecognizedPitchStats(live, m);
  const liveStatsSufficient = hasSufficientPitchStats(live, m, half);
  if (liveHasStats && liveStatsSufficient) {
    providerStatus.pitchLiveStatsOk += 1;
    providerStatus.pitchStats = 'ok_live_snapshot';
  } else if (pitchApiProviderId) {
    // A few recognized fields must not suppress the dedicated stats request.
    // Fetch the fuller PitchAPI payload until the weighted model coverage gate is met;
    // xG may be absent when the other approved factors provide sufficient coverage.
    stats = await fetchPitchApiStats({
      ...m,
      providerMatchIds: {
        ...(m.providerMatchIds || {}),
        pitchapi: String(pitchApiProviderId)
      }
    });
  }

  // Multi-provider merge: PitchAPI remains first priority. SportAPI and
  // GOAL API are also queried when this same fixture has matching provider IDs,
  // even if PitchAPI already supplied xG/shots. This lets later sources fill
  // individual missing fields such as possession, corners, attacks or cards.
  // Per-provider caches and daily request caps prevent excessive API usage.
  let sources = orderPrimaryStatsSourcesByFreshness(
    freshStatsSources([live, stats])
  );

  if (SPORTAPI_KEY &&
      (provider === 'sportapi' || m.providerMatchIds?.sportapi)) {
    sportStats = await fetchSportApiStats(m);
    if (sportStats) sources = [...sources, sportStats];
  }

  if (GOAL_API_KEY &&
      (provider === 'goal' || m.providerMatchIds?.goal)) {
    goalStats = await fetchGoalApiStats(m);
    if (goalStats) sources = [...sources, goalStats];
  }

  // Cached backup-provider statistics are never treated as current live data.
  sources = freshStatsSources(sources);

  // Use only already-fetched, cached details. Never fan out extra provider
  // requests from the live analysis loop.
  const cachedDetails = matchDetailsCache.get(m.id)?.data;
  const leagueAdjustment = leagueStrengthShareAdjustment(
    cachedDetails?.standings, m.home, m.away
  );
  const leagueTotalAdjustment = leagueStrengthTotalAdjustment(
    cachedDetails?.standings, m.home, m.away
  );

  const unavailable = reason => ({
    available: false,
    reason
  });

  const closedMarket = reason => ({
    total: unavailable(reason), home: unavailable(reason), away: unavailable(reason)
  });
  const currentMatchStats = summarizeMatchStats(sources, m);
  // PitchAPI confirms that /shots is a post-match dataset and returns
  // an empty periods array while a fixture is live. Do not poll it from the
  // live analysis loop: live aggregate xG and shots come from /live or SSE.
  // Post-match shot-level ingestion will be added separately; it is not part of this live path.
  const shadowShotXg = null;
  // Backup-only fixtures have no verified PitchAPI clock. Publish their
  // real statistics for the match card, then exit before any prediction,
  // notification, calibration, halftime, or snapshot side effects.
  if (m.backupOnly === true) {
    const previousAnalysis = analyses.get(m.id);
    const hasCurrentStats = Object.values(currentMatchStats).some(value =>
      value != null && Number.isFinite(Number(value))
    );

    if (hasCurrentStats) {
      analyses.set(m.id, createStatsOnlyAnalysis(m.id, currentMatchStats));
    } else {
      // Keep the last genuinely received statistics visible for a limited
      // retention window. Do not refresh its timestamp when no new data arrived.
      const previousStats = previousAnalysis?.statistics || {};
      const previousAt = Date.parse(previousAnalysis?.updatedAt || '');
      const previousAgeMs = Number.isFinite(previousAt)
        ? Math.max(0, Date.now() - previousAt)
        : Infinity;
      const canRetainPrevious = Object.keys(previousStats).length > 0 &&
        previousAgeMs <= 30 * 60 * 1000;

      analyses.set(m.id, canRetainPrevious
        ? createStatsOnlyAnalysis(m.id, previousStats, previousAnalysis.updatedAt, true)
        : createStatsOnlyAnalysis(m.id, currentMatchStats));
    }
    return;
  }
  const remainingRaw = live?.stale === true
    ? unavailable('Canlı istatistik verisi güncel değil; kalan maç tahmini bekletildi.')
    : predictRemainingMatch(currentMatchStats, m);
  const calibrationClock = {
    matchId: m.id,
    minute: m.minute,
    addedMinute: m.addedMinute || 0
  };
  const remainingMatch = calibratePrediction(
    remainingRaw, 'remaining_match', m.league, totalGoals(m) ?? 0, calibrationClock
  );
  const firstHalfStats = marketStatsForHalf(sources, m, 1);
  const secondHalfStats = marketStatsForHalf(sources, m, 2);
  firstHalfStats.leagueStrengthShareAdjustment = leagueAdjustment;
  secondHalfStats.leagueStrengthShareAdjustment = leagueAdjustment;
  firstHalfStats.leagueStrengthTotalAdjustment = leagueTotalAdjustment;
  secondHalfStats.leagueStrengthTotalAdjustment = leagueTotalAdjustment;
  const firstMarkets = half === 1
    ? predictHalfMarkets(firstHalfStats, m, 1)
    : closedMarket('İlk yarı tahmin dönemi kapandı.');
  const secondMarkets = half === 2
    ? predictHalfMarkets(secondHalfStats, m, 2)
    : closedMarket(half === 0 ? 'İkinci yarı başlamadı.' : 'İkinci yarı verisi bekleniyor.');

  const calibratedFirstHalf = enforceMarketCoherence({
    total: calibratePrediction(firstMarkets.total, 'first_half_total', m.league, totalGoals(m) ?? 0, calibrationClock),
    home: calibratePrediction(firstMarkets.home, 'first_half_home', m.league, predictionPhaseGoals(m, 'first_half_home') ?? 0, calibrationClock),
    away: calibratePrediction(firstMarkets.away, 'first_half_away', m.league, predictionPhaseGoals(m, 'first_half_away') ?? 0, calibrationClock)
  });
  const calibratedSecondHalf = enforceMarketCoherence({
    total: calibratePrediction(secondMarkets.total, 'second_half_total', m.league, predictionPhaseGoals(m, 'second_half_total') ?? 0, calibrationClock),
    home: calibratePrediction(secondMarkets.home, 'second_half_home', m.league, predictionPhaseGoals(m, 'second_half_home') ?? 0, calibrationClock),
    away: calibratePrediction(secondMarkets.away, 'second_half_away', m.league, predictionPhaseGoals(m, 'second_half_away') ?? 0, calibrationClock)
  });

  const goals = totalGoals(m);
  const previousGoals = lastScore.get(m.id);
  const previousHalf = lastPeriod.get(m.id);

  const scoreChanged =
    goals != null &&
    previousGoals != null &&
    goals !== previousGoals;

  const periodChanged =
    previousHalf != null &&
    previousHalf !== half;

  if (goals != null && scoreChanged) {
    pushBounded(notificationEvents, {
      type: 'goal',
      matchId: m.id,
      score: `${m.homeScore}-${m.awayScore}`,
      minute: m.minute,
      createdAt: now()
    }, 1000);
  }

  // A first live snapshot at kickoff can produce a single match-start push.
  // Do not infer a start after a backend restart halfway through the match.
  if (previousHalf == null && isLive(m) && Number(m.minute || 0) <= 1) {
    sendPushNotification('Maç başladı', m.home + ' - ' + m.away, {
      type: 'match_started', matchId: m.id, minute: m.minute
    }).catch(error => console.warn('Maç başlangıç bildirimi gönderilemedi:', error.message));
  }

  // Provider event timelines are normalized before analysis. Deduplicate red
  // cards across repeated live snapshots so a single incident notifies once.
  for (const event of Array.isArray(m.events) ? m.events : []) {
    const redCardText = [event.type, event.detail, event.description]
      .filter(Boolean).join(' ').toLowerCase();
    if (!redCardText.includes('red card') && !redCardText.includes('second yellow')) continue;
    const eventKey = String(event.id || [
      event.minute || '', event.addedMinute || '',
      event.side || event.teamSide || '', event.player?.name || '', redCardText
    ].join(':'));
    const notificationKey = m.id + ':' + eventKey;
    if (sentRedCardNotifications.has(notificationKey)) continue;
    sentRedCardNotifications.add(notificationKey);
    if (sentRedCardNotifications.size > 5000) {
      sentRedCardNotifications.delete(sentRedCardNotifications.values().next().value);
    }
    const team = event.team?.name || (event.side === 'home' ? m.home : event.side === 'away' ? m.away : 'Takım');
    sendPushNotification('Kırmızı kart', team + ' kırmızı kart gördü • ' + m.home + ' ' +
      m.homeScore + '-' + m.awayScore + ' ' + m.away, {
      type: 'red_card', matchId: m.id, minute: event.minute || m.minute
    }).catch(error => console.warn('Kırmızı kart bildirimi gönderilemedi:', error.message));
  }

  const halftimeBoundaryObserved =
    hasReliableHalfTimeBoundary(half, previousHalf);

  if (halftimeBoundaryObserved && !halfTimeStats.has(m.id)) {
    halfTimeStats.set(m.id, summarizeMatchStats(sources, m));
  }

  if (goals != null && halftimeBoundaryObserved) {
    if (!halfTimeGoals.has(m.id)) {
      halfTimeGoals.set(m.id, goals);
      halfTimeScores.set(m.id, {
        total: goals,
        home: Number(m.homeScore || 0),
        away: Number(m.awayScore || 0)
      });
      const stateSnapshot = createHalfTimeStateSnapshot(
        m,
        halfTimeStats.get(m.id) || summarizeMatchStats(sources, m),
        m.homeScore,
        m.awayScore
      );
      if (stateSnapshot) persistSnapshot(stateSnapshot);
    }
    const ht = halfTimeScores.get(m.id);
    resolvePredictions(m.id, 'first_half_total', ht.total);
    resolvePredictions(m.id, 'first_half_home', ht.home);
    resolvePredictions(m.id, 'first_half_away', ht.away);
  }

  // Betpractice-inspired NextGoal reference: compare minute + exact score
  // with resolved historical matches, including fixed future time windows.
  // This remains a shadow benchmark until chronological validation proves value.
  const historicalBaselineFor = predictionType => estimateHistoricalGoalProbability({
    observations: predictionHistory,
    results: resultHistory,
    query: {
      matchId: m.id,
      predictionType,
      minute: m.minute,
      addedMinute: m.addedMinute || 0,
      score: `${m.homeScore}-${m.awayScore}`,
      league: m.league,
      asOf: now()
    },
    minDistinctMatches: 100,
    priorStrength: 20
  });
  const activeHistoricalPredictionType = half === 1
    ? 'first_half_total'
    : half === 2
      ? 'second_half_total'
      : 'remaining_match';
  const historicalIntervalFor = intervalMinutes => estimateHistoricalIntervalGoalProbability({
    observations: predictionHistory,
    results: resultHistory,
    query: {
      matchId: m.id,
      predictionType: activeHistoricalPredictionType,
      minute: m.minute,
      addedMinute: m.addedMinute || 0,
      score: `${m.homeScore}-${m.awayScore}`,
      league: m.league,
      asOf: now()
    },
    intervalMinutes,
    minDistinctMatches: 100,
    priorStrength: 20
  });
  const unavailableHistoricalBaseline = reason => ({
    available: false,
    probability: null,
    reason
  });
  const historicalBaseline = {
    model: 'Historical NextGoal minute/score reference',
    minuteBucketWidth: 5,
    predictionHorizon: 'current period end',
    minimumDistinctMatches: 100,
    remainingMatch: historicalBaselineFor('remaining_match'),
    firstHalf: half === 1
      ? {
          total: historicalBaselineFor('first_half_total'),
          home: historicalBaselineFor('first_half_home'),
          away: historicalBaselineFor('first_half_away')
        }
      : {
          total: unavailableHistoricalBaseline('İlk yarı tahmin dönemi etkin değil.'),
          home: unavailableHistoricalBaseline('İlk yarı tahmin dönemi etkin değil.'),
          away: unavailableHistoricalBaseline('İlk yarı tahmin dönemi etkin değil.')
        },
    secondHalf: half === 2
      ? {
          total: historicalBaselineFor('second_half_total'),
          home: historicalBaselineFor('second_half_home'),
          away: historicalBaselineFor('second_half_away')
        }
      : {
          total: unavailableHistoricalBaseline('İkinci yarı tahmin dönemi etkin değil.'),
          home: unavailableHistoricalBaseline('İkinci yarı tahmin dönemi etkin değil.'),
          away: unavailableHistoricalBaseline('İkinci yarı tahmin dönemi etkin değil.')
        },
    nextGoalIntervals: [10, 20, 30].map(intervalMinutes => ({
      ...historicalIntervalFor(intervalMinutes),
      intervalMinutes
    }))
  };
  remainingMatch.historicalBaseline = historicalBaseline.remainingMatch;
  calibratedFirstHalf.total.historicalBaseline = historicalBaseline.firstHalf.total;
  calibratedFirstHalf.home.historicalBaseline = historicalBaseline.firstHalf.home;
  calibratedFirstHalf.away.historicalBaseline = historicalBaseline.firstHalf.away;
  calibratedSecondHalf.total.historicalBaseline = historicalBaseline.secondHalf.total;
  calibratedSecondHalf.home.historicalBaseline = historicalBaseline.secondHalf.home;
  calibratedSecondHalf.away.historicalBaseline = historicalBaseline.secondHalf.away;

  const analysis = {
    matchId: m.id,
    currentHalf: half,
    historicalBaseline,
    shadowModels: buildShadowComparison({
      vakyr: calculateVakyrThreat(currentMatchStats, m),
      betpractice: half === 1
        ? historicalBaseline.firstHalf.total
        : half === 2
          ? historicalBaseline.secondHalf.total
          : historicalBaseline.remainingMatch,
      liveModel: half === 1
        ? calibratedFirstHalf.total
        : half === 2
          ? calibratedSecondHalf.total
          : remainingMatch
    }),
    predictionDiagnostics: {
      firstHalf: firstMarkets.diagnostics || null,
      secondHalf: secondMarkets.diagnostics || null,
      halftimeBaselineAvailable: halfTimeScores.has(m.id),
      halftimeStatsAvailable: Object.keys(halfTimeStats.get(m.id) || {}).length > 0,
      liveDataMarkedStale: live?.stale === true
    },
    firstHalf: calibratedFirstHalf,
    secondHalf: calibratedSecondHalf,
    remainingMatch,
    statistics: currentMatchStats,
    specialMarkets: buildSpecialMarketModels(m),
    updatedAt: now(),
    dataFreshness: live?.stale === true
      ? 'provider_stale'
      : 'current',
    scoreChanged,
    periodChanged,
    modelNotice:
      'İlk ve ikinci yarı toplam gol olasılığı ayrı hesaplanır. Ev sahibi ve deplasman gol olasılıkları toplam gol olasılığını aşamaz. İki takımın da gol atması mümkün olduğundan takım pazarları birbirini dışlamaz; ortak sonuç dağılımı ayrıca hesaplanır.'
  };

  analyses.set(m.id, analysis);

  if (goals != null) {
    lastScore.set(m.id, goals);
  }

  lastPeriod.set(m.id, half);

  const ht = halfTimeScores.get(m.id);
  saveSnapshot(m, 'remaining_match', remainingMatch, totalGoals(m), currentMatchStats, shadowShotXg);
  if (half === 1) {
    saveSnapshot(m, 'first_half_total', calibratedFirstHalf.total, totalGoals(m), firstHalfStats, shadowShotXg);
    saveSnapshot(m, 'first_half_home', calibratedFirstHalf.home, m.homeScore, firstHalfStats, shadowShotXg);
    saveSnapshot(m, 'first_half_away', calibratedFirstHalf.away, m.awayScore, firstHalfStats, shadowShotXg);
  }
  if (half === 2 && ht) {
    saveSnapshot(m, 'second_half_total', calibratedSecondHalf.total, totalGoals(m) - ht.total, secondHalfStats, shadowShotXg);
    saveSnapshot(m, 'second_half_home', calibratedSecondHalf.home, Number(m.homeScore) - ht.home, secondHalfStats, shadowShotXg);
    saveSnapshot(m, 'second_half_away', calibratedSecondHalf.away, Number(m.awayScore) - ht.away, secondHalfStats, shadowShotXg);
  }
  const activePrediction = half === 1 ? calibratedFirstHalf.total
    : half === 2 ? calibratedSecondHalf.total : null;
  const notificationPrediction = activePrediction?.available ? activePrediction : null;

  if (
    notificationPrediction &&
    (scoreChanged || periodChanged || previousHalf == null)
  ) {
    pushBounded(notificationEvents, {
      type: 'prediction_update',
      matchId: m.id,
      half,
      probability: notificationPrediction.olur,
      minute: m.minute,
      createdAt: now()
    }, 1000);

    const title = scoreChanged
      ? 'Gol oldu — tahmin yenilendi'
      : previousHalf == null
        ? 'Yeni canlı maç tahmini'
        : 'Yeni dönem tahmini';
    const periodLabel = half === 1
      ? 'İlk yarı'
      : half === 2
        ? 'İkinci yarı'
        : 'Maçın kalanı';
    const remainingText = '';

    const body = m.home + ' ' + m.homeScore + '-' + m.awayScore + ' ' +
      m.away + ' • ' + m.minute + '’ • ' + periodLabel + ': %' +
      notificationPrediction.olur + remainingText;

    sendPushNotification(title, body, {
      type: scoreChanged ? 'goal' : 'prediction_update',
      matchId: m.id,
      probability: notificationPrediction.olur,
      minute: m.minute,
      half,
      score: `${m.homeScore}-${m.awayScore}`,
      analysisUpdatedAt: analysis.updatedAt
    }).catch(error => {
      console.warn('FCM bildirim gönderilemedi:', error.message);
    });
  } else if (scoreChanged) {
    // A goal is important even when the live stats are temporarily incomplete
    // and no fresh OLUR/OLMAZ probability can be produced.
    sendPushNotification('Gol oldu',
      m.home + ' ' + m.homeScore + '-' + m.awayScore + ' ' + m.away +
        ' • ' + m.minute + '’',
      { type: 'goal', matchId: m.id, minute: m.minute,
        score: String(m.homeScore) + '-' + String(m.awayScore) }
    ).catch(error => console.warn('Gol bildirimi gönderilemedi:', error.message));
  }
}


async function backupRequest(url, headers, label) {
  const provider = backupProviderKey(label);
  const cooldownUntil = provider ? backupProviderCooldownUntil[provider] : 0;
  if (cooldownUntil > Date.now()) {
    const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000);
    const error = new Error(`${label} kota/bekleme nedeniyle geçici olarak duraklatıldı (${seconds} sn).`);
    error.status = 429;
    error.backupCooldown = true;
    throw error;
  }

  const response = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.success === false || body.error) {
    const message = body?.message || body?.error?.message ||
      body?.error || `${label} HTTP ${response.status}`;
    const error = new Error(String(message));
    error.status = response.status;

    if (provider && response.status === 429) {
      const monthlyLimit = /monthly|per month|month.{0,30}limit|limit.{0,30}month|resets on/i.test(String(message));
      const retryHeader = response.headers.get('retry-after');
      const retryMs = retryHeader
        ? retrySeconds(retryHeader) * 1000
        : 15 * 60 * 1000;
      backupProviderCooldownUntil[provider] = monthlyLimit
        ? nextUtcMonthStart()
        : Date.now() + retryMs;
      error.backupCooldown = true;
      console.warn(`${label} 429: yedek sağlayıcı ${Math.ceil((backupProviderCooldownUntil[provider] - Date.now()) / 60000)} dakika beklemeye alındı; ana PitchAPI akışı devam edecek.`);
    }
    throw error;
  }
  return body;
}

function recognizedRawStatTypes(data) {
  const found = new Set();
  const seen = new WeakSet();
  const stack = [{ value: data, depth: 0 }];
  let visited = 0;

  while (stack.length && visited < 500) {
    const current = stack.pop();
    const value = current?.value;
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    visited += 1;

    if (Array.isArray(value)) {
      if (current.depth < 8) {
        for (const item of value.slice(0, 100)) {
          if (item && typeof item === 'object') {
            stack.push({ value: item, depth: current.depth + 1 });
          }
        }
      }
      continue;
    }

    const type = value.type && typeof value.type === 'object'
      ? [value.type.key, value.type.name, value.type.label, value.type.type]
      : [value.type];
    const labels = [
      value.key, value.stat_name, ...type, value.name, value.label,
      value.statistic, value.description
    ].filter(item => typeof item === 'string').map(squash);

    for (const [stat, aliases] of Object.entries(STAT_NAMES)) {
      if (labels.some(label => aliases.includes(label))) found.add(stat);
    }

    if (current.depth < 8) {
      for (const child of Object.values(value)) {
        if (child && typeof child === 'object') {
          stack.push({ value: child, depth: current.depth + 1 });
        }
      }
    }
  }

  return [...found].sort();
}

function hasRecognizedPitchStats(data, match = null) {
  const parsed = {};
  extractStats(data, parsed, '', 0, match);
  return Object.keys(parsed).length > 0;
}

function hasSufficientPitchStats(data, match = null, half = 0) {
  if (!hasRecognizedPitchStats(data, match)) return false;

  const summary = summarizeMatchStats([data], match);
  const weighted = buildWeightedSignal(modelMetricValues(summary, match));

  // A provider snapshot is sufficient when the approved model's effective
  // weights reach the 75% coverage gate. Real xG is not mandatory: if absent,
  // its 40% is redistributed across the other factors.
  if (weighted.coverage < 0.75) return false;

  // In the second half, cumulative full-match values are not a substitute
  // for second-half data unless a halftime baseline has been recorded.
  if (half === 2) {
    const secondHalf = marketStatsForHalf([data], match, 2);
    const secondHalfCoverage = buildWeightedSignal(modelMetricValues(secondHalf, match));
    if (secondHalfCoverage.coverage < 0.75) return false;
  }

  return true;
}

function parseStatsTimestamp(raw) {
  if (raw == null || raw === '') return null;
  const numeric = typeof raw === 'number' || /^\d+(?:\.\d+)?$/.test(String(raw).trim())
    ? Number(raw)
    : NaN;
  const parsed = Number.isFinite(numeric) && numeric > 0
    ? new Date(numeric < 1e12 ? numeric * 1000 : numeric).getTime()
    : Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function extractProviderStatsTimestamp(source) {
  if (!source || typeof source !== 'object') return undefined;
  const containers = [
    source.stats_metadata,
    source.meta,
    source.metadata,
    source.data?.stats_metadata,
    source.data?.meta,
    source.data?.metadata,
    source.data,
    source
  ].filter(value => value && typeof value === 'object' && !Array.isArray(value));
  const explicitKeys = [
    'stats_updated_at', 'statsUpdatedAt', 'statistics_updated_at',
    'statisticsUpdatedAt', 'last_stats_update', 'lastStatsUpdate'
  ];
  const genericKeys = [
    'updated_at', 'updatedAt', 'last_updated', 'lastUpdated',
    'timestamp', 'generated_at', 'generatedAt', 'fetched_at', 'fetchedAt'
  ];
  for (const keys of [explicitKeys, genericKeys]) {
    for (const container of containers) {
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(container, key)) continue;
        return parseStatsTimestamp(container[key]);
      }
    }
  }
  return undefined;
}

function extractProviderStatsAgeMs(source) {
  if (!source || typeof source !== 'object') return undefined;
  const containers = [
    source.stats_metadata, source.meta, source.metadata,
    source.data?.stats_metadata, source.data?.meta, source.data?.metadata,
    source.data, source
  ].filter(value => value && typeof value === 'object' && !Array.isArray(value));
  for (const container of containers) {
    for (const key of ['age_seconds', 'ageSeconds']) {
      if (!Object.prototype.hasOwnProperty.call(container, key)) continue;
      const seconds = Number(container[key]);
      return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : NaN;
    }
  }
  return undefined;
}

function markCachedStatsFresh(data, cachedAt) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  return {
    ...data,
    statsAgeMs: Math.max(0, Date.now() - Number(cachedAt || 0))
  };
}

function markCachedStatsStale(data, cachedAt) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  return {
    ...data,
    statsStale: true,
    statsAgeMs: Math.max(0, Date.now() - Number(cachedAt || 0))
  };
}

function orderPrimaryStatsSourcesByFreshness(sources) {
  const ordered = [...sources];
  if (ordered.length < 2) return ordered;

  const timestampFor = source => {
    if (!source || typeof source !== 'object') return null;
    const timestamp = source.providerUpdatedAt != null
      ? parseStatsTimestamp(source.providerUpdatedAt)
      : extractProviderStatsTimestamp(source);
    return Number.isFinite(timestamp) ? timestamp : null;
  };

  // Preserve PitchAPI's live-snapshot priority unless both primary-source
  // payloads publish valid timestamps. When they do, the newer observation
  // must win duplicate fields; the older payload may still fill missing ones.
  const firstTimestamp = timestampFor(ordered[0]);
  const secondTimestamp = timestampFor(ordered[1]);
  if (firstTimestamp != null && secondTimestamp != null &&
      secondTimestamp > firstTimestamp) {
    [ordered[0], ordered[1]] = [ordered[1], ordered[0]];
  }
  return ordered;
}

function freshStatsSources(sources, currentTime = Date.now()) {
  return sources.filter(source => {
    if (!source || source.statsStale === true || source.stale === true ||
        source.data?.stale === true || source.meta?.stale === true ||
        source.metadata?.stale === true || source.stats_metadata?.stale === true) {
      return false;
    }

    // Cached payloads carry an explicit age even when the provider omits its
    // own update timestamp. Never treat that known age as fresh indefinitely.
    if (source.statsAgeMs != null) {
      const ageMs = Number(source.statsAgeMs);
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 5 * 60 * 1000) {
        return false;
      }
    }

    // PitchAPI live snapshots publish age_seconds alongside fetched_at/stale.
    // Respect that provider freshness metadata instead of treating old data as current.
    const providerAgeMs = extractProviderStatsAgeMs(source);
    if (providerAgeMs !== undefined &&
        (!Number.isFinite(providerAgeMs) || providerAgeMs > 5 * 60 * 1000)) {
      return false;
    }

    const timestamp = source.providerUpdatedAt != null
      ? parseStatsTimestamp(source.providerUpdatedAt)
      : extractProviderStatsTimestamp(source);
    if (timestamp === undefined) return true;
    // If a provider publishes its own stats timestamp, require it to be recent.
    // A timestamp over two minutes in the future is invalid clock/data metadata.
    return timestamp != null &&
      timestamp <= currentTime + 120000 &&
      currentTime - timestamp <= 5 * 60 * 1000;
  });
}

function verifiedPitchApiMatchId(match) {
  // A cross-provider match is eligible only when the fixture matcher attached
  // an explicit PitchAPI identity. A native PitchAPI fixture may use its own ID.
  const explicitPitchApiId = match?.providerMatchIds?.pitchapi;
  if (explicitPitchApiId != null && String(explicitPitchApiId).trim() !== '') {
    return String(explicitPitchApiId);
  }
  if (match?.provider === 'pitchapi') {
    const nativeId = match.providerMatchId || match.id;
    return nativeId != null && String(nativeId).trim() !== '' ? String(nativeId) : null;
  }
  return null;
}

async function fetchPitchApiStats(match) {
  // Never send a GOAL/SportAPI fixture ID to PitchAPI.
  const providerId = verifiedPitchApiMatchId(match);
  if (!providerId) return null;
  const cached = pitchApiStatsCache.get(providerId);
  // Successful stats are cached for two minutes. Empty live responses are
  // retried sooner because providers often publish stats a few minutes after kickoff.
  if (cached && Date.now() - cached.at < (cached.recognized ? 120 * 1000 : 20 * 1000)) {
    return cached.recognized ? markCachedStatsFresh(cached.data, cached.at) : cached.data;
  }
  try {
    const data = await pitchGet('/matches/' + enc(providerId) + '/stats');
    // Health status must use the same recursive parser as predictions.
    // Some provider responses wrap or rename the stats collection; checking
    // only top-level stats/periods arrays can falsely report an empty payload.
    const recognized = hasRecognizedPitchStats(data, match);
    pitchApiStatsCache.set(providerId, { at: Date.now(), data, recognized });
    if (recognized) {
      providerStatus.pitchStats = 'ok';
      providerStatus.pitchStatsOk += 1;
    } else {
      providerStatus.pitchStats = 'empty_response';
      providerStatus.pitchStatsEmpty += 1;
    }
    return data;
  } catch (error) {
    state.apiError = error.message;
    providerStatus.pitchStats = error.status
      ? 'http_' + error.status
      : 'error';
    providerStatus.pitchStatsErrors += 1;
    console.warn('PitchAPI maç istatistiği alınamadı:', providerId,
      error.status || 'network_error', error.message);
    // Never feed an old cached statistics payload into a fresh prediction after a provider error.
    // Missing current stats must make the market unavailable rather than silently reuse stale values.
    return null;
  }
}

async function fetchPitchApiShotXg(match) {
  const providerId = match?.providerMatchIds?.pitchapi ||
    (match?.provider === 'pitchapi' ? (match.providerMatchId || match.id) : null);
  const teamIds = match?.providerTeamIds?.pitchapi || {};
  if (providerId == null || String(providerId).trim() === '') {
    pitchApiShotXgDiagnostics.missingMatchIdChecks += 1;
    trackMissingShotXgIdentity(match?.id || 'unknown');
    pitchApiShotXgDiagnostics.lastStatus = 'missing_match_id';
    return null;
  }
  if (teamIds.home == null || teamIds.away == null ||
      String(teamIds.home).trim() === '' || String(teamIds.away).trim() === '') {
    pitchApiShotXgDiagnostics.missingTeamIdChecks += 1;
    const identityKey = String(match?.id || providerId);
    const firstMissingIdentity = !pitchApiShotXgDiagnostics.missingIdentityMatchIds.has(identityKey);
    trackMissingShotXgIdentity(identityKey);
    pitchApiShotXgDiagnostics.lastStatus = 'missing_team_ids';
    if (firstMissingIdentity) {
      console.warn('[SHOT_XG_DIAG] missing_team_ids', JSON.stringify({
        matchId: identityKey,
        hasHomeTeamId: teamIds.home != null && String(teamIds.home).trim() !== '',
        hasAwayTeamId: teamIds.away != null && String(teamIds.away).trim() !== ''
      }));
    }
    return null;
  }
  const key = String(providerId);
  const cached = pitchApiShotXgCache.get(key);
  const nowMs = Date.now();
  // Keep requests bounded while allowing live shot lists to refresh during play.
  // Shot lists evolve during a live match. An empty response at kickoff must
  // not suppress later shots for ten minutes; refresh empty results quickly,
  // while refreshing populated shot totals often enough for shadow snapshots.
  const cacheTtlMs = cached?.data ? 3 * 60 * 1000 : 60 * 1000;
  if (cached && nowMs - cached.at < cacheTtlMs) {
    pitchApiShotXgDiagnostics.lastStatus = cached.data ? 'cache_hit' : 'cached_empty';
    return cached.data;
  }
  pitchApiShotXgDiagnostics.attempts += 1;
  pitchApiShotXgDiagnostics.lastAttemptAt = now();
  try {
    const payload = await pitchGet('/matches/' + enc(key) + '/shots');
    const payloadData = payload && typeof payload === 'object' ? (payload.data ?? payload) : null;
    const periods = Array.isArray(payloadData?.periods) ? payloadData.periods : [];
    const shots = periods.flatMap(period =>
      Array.isArray(period?.shots) ? period.shots : []
    );
    const responseMatchId = payloadData?.match_id ?? payloadData?.matchId ?? null;
    const shotShape = {
      responseMatchIdPresent: responseMatchId != null,
      responseMatchIdMatchesRequest: responseMatchId == null
        ? null : String(responseMatchId) === String(key),
      topLevelKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 20) : [],
      dataType: Array.isArray(payloadData) ? 'array' : typeof payloadData,
      dataKeys: payloadData && typeof payloadData === 'object' && !Array.isArray(payloadData)
        ? Object.keys(payloadData).slice(0, 20) : [],
      periodCount: periods.length,
      periodNames: periods.slice(0, 4).map(period => String(period?.period ?? period?.name ?? 'unknown')),
      shotCount: shots.length,
      sampleShotKeys: shots[0] && typeof shots[0] === 'object'
        ? Object.keys(shots[0]).slice(0, 24) : [],
      shotsWithTeamId: shots.filter(shot =>
        shot?.team_id != null || shot?.teamId != null ||
        shot?.team?.id != null || shot?.participant?.id != null
      ).length,
      shotsWithXg: shots.filter(shot =>
        shot?.expected_goals != null || shot?.expectedGoals != null
      ).length,
      shotsForKnownTeams: shots.filter(shot => {
        const id = shot?.team_id ?? shot?.teamId ?? shot?.team?.id ?? shot?.participant?.id;
        return id != null && (String(id) === String(teamIds.home) || String(id) === String(teamIds.away));
      }).length
    };
    const data = aggregatePitchShotXg(payload, teamIds.home, teamIds.away, now());
    pitchApiShotXgCache.set(key, { at: Date.now(), data });
    if (data) {
      pitchApiShotXgDiagnostics.successes += 1;
      pitchApiShotXgDiagnostics.lastSuccessAt = now();
      pitchApiShotXgDiagnostics.lastStatus = 'ok';
    } else {
      pitchApiShotXgDiagnostics.emptyResponses += 1;
      pitchApiShotXgDiagnostics.lastStatus = 'empty_response';
      console.info('[SHOT_XG_DIAG] empty_response', JSON.stringify({
        matchId: key,
        attempts: pitchApiShotXgDiagnostics.attempts,
        emptyResponses: pitchApiShotXgDiagnostics.emptyResponses,
        payloadShape: shotShape
      }));
    }
    if (data) {
      console.info('[SHOT_XG_DIAG] success', JSON.stringify({
        matchId: key,
        shots: data.shots?.length ?? null,
        totalXg: data.totalXg ?? null
      }));
    }
    return data;
  } catch (error) {
    pitchApiShotXgCache.set(key, { at: Date.now(), data: null });
    pitchApiShotXgDiagnostics.errors += 1;
    pitchApiShotXgDiagnostics.lastStatus = error.status ? 'http_' + error.status : 'network_error';
    console.warn('PitchAPI şut xG verisi alınamadı:', key,
      error.status || 'network_error', error.message);
    return null;
  }
}


const POST_MATCH_SHOT_LOOP_MS = 15 * 60 * 1000;
const POST_MATCH_SHOT_BATCH_SIZE = 2;
let postMatchShotLoopRunning = false;

function updatePostMatchShotState(result, statePatch) {
  const statistics = result.statistics && typeof result.statistics === 'object'
    ? { ...result.statistics } : {};
  statistics._postMatchShotIngestion = {
    ...(statistics._postMatchShotIngestion || {}),
    ...statePatch
  };
  result.statistics = statistics;
}

async function refreshPostMatchShotXg() {
  if (postMatchShotLoopRunning || !API_KEY || !Array.isArray(resultHistory)) return;
  postMatchShotLoopRunning = true;
  try {
    const currentTime = Date.now();
    const candidates = resultHistory
      .filter(result => buildPitchApiPostMatchContext(result))
      .map(result => ({ result, plan: getPostMatchShotRetryPlan(result, currentTime) }))
      .filter(item => item.plan?.due)
      .sort((a, b) => Date.parse(a.result.finishedAt) - Date.parse(b.result.finishedAt))
      .slice(0, POST_MATCH_SHOT_BATCH_SIZE);

    for (const { result } of candidates) {
      const previousState = result.statistics?._postMatchShotIngestion || {};
      const attempts = Math.max(0, Number(previousState.attempts) || 0);
      const attemptedAt = now();
      // Persist a short crash-recovery backoff before the network call. The
      // final outcome below replaces this provisional marker.
      updatePostMatchShotState(result, {
        status: 'retry',
        attempts: attempts + 1,
        lastAttemptAt: attemptedAt,
        nextAttemptAt: schedulePostMatchShotRetry({
          finishedAt: result.finishedAt,
          attempts,
          outcome: 'error',
          nowMs: Date.now()
        }),
        lastOutcome: 'in_progress'
      });
      const attemptStatePersisted = await persistResult(result);
      if (!attemptStatePersisted) {
        console.warn('[POST_MATCH_SHOTS] attempt_state_not_persisted', JSON.stringify({
          matchId: result.matchId
        }));
        continue;
      }

      const context = buildPitchApiPostMatchContext(result);
      const key = context?.providerMatchId;
      let retrospectiveShotXg = null;
      try {
        const payload = await pitchGet('/matches/' + enc(key) + '/shots');
        const payloadData = payload && typeof payload === 'object'
          ? (payload.data ?? payload) : null;
        const responseMatchId = payloadData?.match_id ?? payloadData?.matchId;
        const responseMatchIdMatchesRequest = responseMatchId == null
          ? null : String(responseMatchId) === String(key);
        if (responseMatchIdMatchesRequest === false) {
          throw new Error('PitchAPI shot response match identity mismatch');
        }
        console.info('[POST_MATCH_SHOTS] response_identity', JSON.stringify({
          matchId: result.matchId,
          responseMatchIdPresent: responseMatchId != null,
          responseMatchIdMatchesRequest
        }));
        const shotXg = aggregatePitchShotXg(
          payload,
          context.providerTeamIds.pitchapi.home,
          context.providerTeamIds.pitchapi.away,
          now()
        );
        if (!shotXg) {
          updatePostMatchShotState(result, {
            status: 'retry',
            attempts: attempts + 1,
            lastAttemptAt: attemptedAt,
            nextAttemptAt: schedulePostMatchShotRetry({
              finishedAt: result.finishedAt,
              attempts,
              outcome: 'empty',
              nowMs: Date.now()
            }),
            lastOutcome: 'empty_response'
          });
          console.info('[POST_MATCH_SHOTS] empty_response', JSON.stringify({
            matchId: result.matchId,
            attempts: attempts + 1,
            nextAttemptAt: result.statistics._postMatchShotIngestion.nextAttemptAt
          }));
        } else {
          const merged = mergePostMatchShotXg(result, shotXg, now());
          if (!merged) throw new Error('Post-match shot xG validation failed');
          result.statistics = merged.statistics;
          retrospectiveShotXg = shotXg;
          updatePostMatchShotState(result, {
            status: 'complete',
            attempts: attempts + 1,
            lastAttemptAt: attemptedAt,
            completedAt: now(),
            nextAttemptAt: null,
            lastOutcome: 'success'
          });
          console.info('[POST_MATCH_SHOTS] success', JSON.stringify({
            matchId: result.matchId,
            shotsWithXg: shotXg.totalShotsWithXg,
            totalXg: shotXg.totalXg
          }));
        }
      } catch (error) {
        const outcome = Number(error.status) === 429 ? 'rate_limit' : 'error';
        updatePostMatchShotState(result, {
          status: 'retry',
          attempts: attempts + 1,
          lastAttemptAt: attemptedAt,
          nextAttemptAt: schedulePostMatchShotRetry({
            finishedAt: result.finishedAt,
            attempts,
            outcome,
            nowMs: Date.now()
          }),
          lastOutcome: outcome,
          lastErrorStatus: Number(error.status) || null
        });
        console.warn('[POST_MATCH_SHOTS] request_failed', JSON.stringify({
          matchId: result.matchId,
          status: Number(error.status) || 'network_error',
          nextAttemptAt: result.statistics._postMatchShotIngestion.nextAttemptAt
        }));
      }
      const outcomePersisted = await persistResult(result);
      if (outcomePersisted && retrospectiveShotXg) {
        const attachedSnapshots = await attachRetrospectiveShotXgToSnapshots(
          result.matchId,
          retrospectiveShotXg
        );
        console.info('[POST_MATCH_SHOTS] retrospective_snapshots_linked', JSON.stringify({
          matchId: result.matchId,
          snapshots: attachedSnapshots
        }));
      }
      if (!outcomePersisted) {
        updatePostMatchShotState(result, {
          status: 'retry',
          nextAttemptAt: schedulePostMatchShotRetry({
            finishedAt: result.finishedAt,
            attempts,
            outcome: 'error',
            nowMs: Date.now()
          }),
          lastOutcome: 'persistence_error'
        });
        console.warn('[POST_MATCH_SHOTS] outcome_not_persisted', JSON.stringify({
          matchId: result.matchId
        }));
      }
    }
  } finally {
    postMatchShotLoopRunning = false;
  }
}

function normalizeGoalApiStats(payload, match, requestedHalf = 0) {
  const rows = [];
  const providerTimestamp = extractProviderStatsTimestamp(payload);
  const homeKey = teamMatchKey(match.home);
  const awayKey = teamMatchKey(match.away);
  const homeId = String(match.providerTeamIds?.goal?.home || '');
  const awayId = String(match.providerTeamIds?.goal?.away || '');

  const matchData = payload?.match || payload?.fixture || payload || {};
  const fullTime = matchData.fullTime || matchData.full_time ||
    matchData.statistics || matchData.stats || matchData.items ||
    payload?.fullTime || payload?.full_time;
  const firstHalf = matchData.firstHalf || matchData.first_half ||
    payload?.firstHalf || payload?.first_half;
  const secondHalf = matchData.secondHalf || matchData.second_half ||
    payload?.secondHalf || payload?.second_half;

  function pairRows(list) {
    const output = [];
    if (!Array.isArray(list)) return output;
    for (const stat of list) {
      if (!stat || typeof stat !== 'object') continue;
      const typeLabels = stat.type && typeof stat.type === 'object'
        ? [stat.type.key, stat.type.name, stat.type.label, stat.type.type]
        : [stat.type];
      const labelCandidates = [
        stat.key, stat.stat_name, stat.statName, ...typeLabels,
        stat.name, stat.label, stat.statistic
      ].filter(value => value != null);
      const label = labelCandidates.find(candidate =>
        Object.values(STAT_NAMES).some(aliases =>
          aliases.includes(squash(candidate))
        )
      ) || labelCandidates[0] || null;
      const values = stat.values || stat.value || stat.teams || stat.data || {};
      const homeValue = pick(
        stat.home?.value, stat.home?.total, stat.home,
        stat.homeValue, stat.home_value,
        values.home?.value, values.home?.total, values.home,
        values.homeValue, values.home_value
      );
      const awayValue = pick(
        stat.away?.value, stat.away?.total, stat.away,
        stat.awayValue, stat.away_value,
        values.away?.value, values.away?.total, values.away,
        values.awayValue, values.away_value
      );
      if (label == null) continue;
      if (homeValue != null) output.push({ key: String(label), value: homeValue, side: 'home' });
      if (awayValue != null) output.push({ key: String(label), value: awayValue, side: 'away' });
    }
    return output;
  }

  // Some GOAL API responses use a flat array, while others group stats
  // under home/away team objects. Try the compact pair parser first, then
  // use the recursive parser below without ever mixing periods.
  function rowsForPeriod(node) {
    const direct = pairRows(node);
    if (direct.length || !node || typeof node !== 'object') return direct;
    const start = rows.length;
    walk(node);
    return rows.splice(start);
  }

  if (requestedHalf === 1) {
    const firstRows = rowsForPeriod(firstHalf);
    const selectedHalfRows = firstRows.length ? firstRows : rowsForPeriod(fullTime);
    return {
      ...(providerTimestamp === undefined ? {} : {
        providerUpdatedAt: providerTimestamp == null ? 'invalid' : new Date(providerTimestamp).toISOString()
      }),
      stats: selectedHalfRows,
      periods: [{ period: 'FirstHalf', stats: selectedHalfRows }]
        };
  }
  if (requestedHalf === 2) {
    // Keep cumulative full-time stats available to the overall parser, but
    // expose a second-half period only when the provider actually supplied it.
    // marketStatsForHalf may derive the half by subtracting a saved HT baseline.
    const secondRows = rowsForPeriod(secondHalf);
    return {
      ...(providerTimestamp === undefined ? {} : {
        providerUpdatedAt: providerTimestamp == null ? 'invalid' : new Date(providerTimestamp).toISOString()
      }),
      stats: rowsForPeriod(fullTime),
      periods: secondRows.length ? [{ period: 'SecondHalf', stats: secondRows }] : []
        };
  }

  const overallRows = rowsForPeriod(fullTime);
  const periods = [];
  const firstRows = rowsForPeriod(firstHalf);
  const secondRows = rowsForPeriod(secondHalf);
  if (firstRows.length) periods.push({ period: 'FirstHalf', stats: firstRows });
  if (secondRows.length) periods.push({ period: 'SecondHalf', stats: secondRows });
  if (overallRows.length) {
    return {
      ...(providerTimestamp === undefined ? {} : {
        providerUpdatedAt: providerTimestamp == null ? 'invalid' : new Date(providerTimestamp).toISOString()
      }),
      stats: overallRows,
      periods
    };
  }

  function walk(node, inheritedSide = '', depth = 0) {
    if (!node || typeof node !== 'object' || depth > 14) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, inheritedSide, depth + 1);
      return;
    }

    let side = inheritedSide;
    const team = node.team || node.participant || node.club || null;
    const teamId = String(
      (typeof team === 'object' && team ? team.id : '') ||
      node.team_id || node.teamId || node.participant_id || ''
    );
    const teamNameValue = typeof team === 'string'
      ? team
      : team?.name || team?.title || node.teamName || node.team_name || '';
    if (teamId && homeId && teamId === homeId) side = 'home';
    else if (teamId && awayId && teamId === awayId) side = 'away';
    else if (teamNameValue) {
      const key = teamMatchKey(teamNameValue);
      if (key && key === homeKey) side = 'home';
      else if (key && key === awayKey) side = 'away';
    }
    if (node.side || node.team_side) {
      const explicit = norm(node.side || node.team_side);
      if (explicit.includes('home')) side = 'home';
      else if (explicit.includes('away')) side = 'away';
    }

    const rawTypeLabels = node.type && typeof node.type === 'object'
      ? [node.type.key, node.type.name, node.type.label, node.type.type]
      : [node.type];
    const labelCandidates = [
      node.key, ...rawTypeLabels, node.stat_name, node.name, node.label
    ].filter(value => value != null);
    const label = labelCandidates.find(candidate =>
      Object.values(STAT_NAMES).some(aliases =>
        aliases.includes(squash(candidate))
      )
    ) || labelCandidates[0] || null;
    const homeValue = pick(node.home?.value, node.home?.total, node.home, node.home_value);
    const awayValue = pick(node.away?.value, node.away?.total, node.away, node.away_value);
    if (label != null && homeValue != null && awayValue != null) {
      rows.push({ key: String(label), value: homeValue, side: 'home' });
      rows.push({ key: String(label), value: awayValue, side: 'away' });
    } else {
      const value = pick(node.value, node.total, node.amount);
      if (side && label != null && value != null) {
        rows.push({ key: String(label), value, side });
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === 'team' || key === 'participant' || key === 'club') continue;
      if (child && typeof child === 'object') {
        const normalizedKey = norm(key);
        const childSide = normalizedKey === 'home' ? 'home'
          : normalizedKey === 'away' ? 'away' : side;
        walk(child, childSide, depth + 1);
      } else {
        // Also accept team-grouped objects such as { home: { shots: 4 } }.
        const stat = Object.keys(STAT_NAMES).find(name =>
          STAT_NAMES[name].includes(squash(key))
        );
        const value = toNumber(child);
        if (side && stat && value != null) {
          rows.push({ key: STAT_NAMES[stat][0], value, side });
        }
      }
    }
  }

  walk(payload);
  return {
    ...(providerTimestamp === undefined ? {} : {
      providerUpdatedAt: providerTimestamp == null ? 'invalid' : new Date(providerTimestamp).toISOString()
    }),
    stats: rows
  };
}

async function fetchGoalApiStats(match) {
  const providerId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');
  if (!providerId || !GOAL_API_KEY || backupProviderCoolingDown('goal')) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (goalApiStatsDay !== today) { goalApiStatsDay = today; goalApiStatsCalls = 0; }
  const half = currentHalf(match, match);
  const halfParam = half === 1 ? '1half' : half === 2 ? '2half' : '';
  const cacheKey = providerId + ':' + (halfParam || 'full');
  const cached = goalApiStatsCache.get(cacheKey);
  // GOAL API can publish statistics after kickoff. Retry empty responses
  // every minute; keep successful results cached for 30 minutes.
  if (cached && Date.now() - cached.at < (cached.data?.stats?.length ? 30 * 60 * 1000 : 60 * 1000)) {
    return cached.data?.stats?.length ? markCachedStatsStale(cached.data, cached.at) : cached.data;
  }
  // GOAL API free allowance is reserved primarily for live fixtures and
  // team detail requests. Stats are supplemental and capped per day.
  if (goalApiStatsCalls >= 150) {
    providerStatus.goalStats = 'daily_cap';
    return cached?.data?.stats?.length
      ? markCachedStatsStale(cached.data, cached.at)
      : null;
  }
  goalApiStatsCalls++;
  goalApiStatsDiagnostics.attempts += 1;
  goalApiStatsDiagnostics.lastAttemptAt = now();
  goalApiStatsDiagnostics.lastFixtureId = providerId;
  try {
    const query = halfParam ? '?half=' + halfParam : '';
    const body = await backupRequest(
      'https://api.goal-api.com/v1/fixtures/' + enc(providerId) + '/statistics' + query,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API statistics'
    );
    const unwrapped = unwrap(body);
    const safeKeys = value => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.keys(value).filter(key => !/token|key|secret|authorization/i.test(key)).slice(0, 60)
      : [];
    goalApiStatsDiagnostics.lastResponseKeys = safeKeys(body);
    goalApiStatsDiagnostics.lastDataType = Array.isArray(unwrapped) ? 'array'
      : unwrapped === null ? 'null' : typeof unwrapped;
    goalApiStatsDiagnostics.lastDataKeys = safeKeys(unwrapped);
    goalApiStatsDiagnostics.lastArrayLength = Array.isArray(unwrapped) ? unwrapped.length : null;
    goalApiStatsDiagnostics.lastFirstItemKeys = Array.isArray(unwrapped)
      ? safeKeys(unwrapped[0]) : [];
    const data = normalizeGoalApiStats(unwrapped, match, half);
    goalApiStatsCache.set(cacheKey, { at: Date.now(), data });
    goalApiStatsDiagnostics.lastStatCount = Array.isArray(data?.stats) ? data.stats.length : 0;
    if (data?.stats?.length) {
      goalApiStatsDiagnostics.successes += 1;
      goalApiStatsDiagnostics.lastSuccessAt = now();
      goalApiStatsDiagnostics.lastStatus = 'stats_received';
      providerStatus.goalStats = 'ok';
    } else {
      goalApiStatsDiagnostics.emptyResponses += 1;
      goalApiStatsDiagnostics.lastStatus = 'empty_or_unrecognized_response';
      providerStatus.goalStats = 'not_available_for_fixture';
    }
    return data;
  } catch (error) {
    goalApiStatsDiagnostics.errors += 1;
    goalApiStatsDiagnostics.lastStatus = 'request_error';
    goalApiStatsDiagnostics.lastHttpStatus = Number(error.status) || null;
    goalApiStatsDiagnostics.lastStatCount = null;
    providerStatus.goalStats = 'error';
    providerStatus.goalStatsError = error.message;
    console.warn('GOAL API maç istatistiği alınamadı:', providerId, error.message);
    return cached?.data?.stats?.length
      ? markCachedStatsStale(cached.data, cached.at)
      : null;
  }
}

function normalizeSportApiStats(payload) {
  if (!payload || payload.success === false || payload.available === false) return null;

  // SportAPI documents { success, fixture_id, available, data: { home, away } }.
  // Normalize its team objects into the same row format used by PitchAPI/GOAL.
  const root = payload.data && typeof payload.data === 'object'
    ? payload.data : payload;
  const teams = root.data && typeof root.data === 'object'
    ? root.data : root;
  const rows = [];

  for (const side of ['home', 'away']) {
    const team = teams[side];
    if (!team || typeof team !== 'object' || Array.isArray(team)) continue;

    for (const [rawKey, rawValue] of Object.entries(team)) {
      const key = squash(rawKey);
      const stat = Object.keys(STAT_NAMES).find(name =>
        STAT_NAMES[name].includes(key)
      );
      if (!stat) continue;
      const value = toNumber(rawValue);
      if (value == null) continue;
      rows.push({ key: STAT_NAMES[stat][0], value, side });
    }
  }

  if (!rows.length) return null;
  const timestamp = extractProviderStatsTimestamp(payload);
  return {
    stats: rows,
    ...(timestamp === undefined ? {} : {
      providerUpdatedAt: timestamp == null ? 'invalid' : new Date(timestamp).toISOString()
    })
  };
}

async function fetchSportApiStats(match) {
  const providerId = String(match.providerMatchIds?.sportapi || match.providerMatchId ||
    String(match.id).replace(/^sportapi:/, ''));
  if (!providerId || !SPORTAPI_KEY || backupProviderCoolingDown('sportapi')) return null;
  const today = new Date().toISOString().slice(0, 10);
  if (sportApiStatsDay !== today) { sportApiStatsDay = today; sportApiStatsCalls = 0; }
  const cached = sportApiStatsCache.get(providerId);
  // Positive cache: 15 min. Negative cache: 60 sec, so stats published
  // after kickoff are retried without repeatedly spending the daily quota.
  if (cached && Date.now() - cached.at < (cached.data ? 15 * 60 * 1000 : 60 * 1000)) {
    return cached.data ? markCachedStatsStale(cached.data, cached.at) : null;
  }
  // SportAPI free allowance: 1,000/day and 7,000/month. Reserve requests
  // for fixture refresh and avoid rapid polling of the stats endpoint.
  if (sportApiStatsCalls >= 500) {
    return cached?.data ? markCachedStatsStale(cached.data, cached.at) : null;
  }
  sportApiStatsCalls++;
  try {
    const body = await backupRequest(
      'https://sportapi.ai/api/fixtures/' + encodeURIComponent(providerId) + '/stats',
      { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI stats'
    );
    const data = normalizeSportApiStats(body);
    sportApiStatsCache.set(providerId, { at: Date.now(), data });
    providerStatus.sportapiStats = data ? 'ok' : 'not_available_for_fixture';
    return data;
  } catch (error) {
    providerStatus.sportapiStats = error.status === 429 ? 'rate_limited' : 'error:' + error.message;
    sportApiStatsCache.set(providerId, { at: Date.now() - 10 * 60 * 1000, data: null });
    return null;
  }
}

function teamMatchKey(value) {
  const key = String(value || '')
    .replace(/[ıİ]/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\b(football club|fc|cf|sc|afc|club|calcio|fk|sk)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
  // Provider spellings "Amedspor" and "Amed Sport" must share one key.
  return key.endsWith('sport') ? key.slice(0, -5) + 'spor' : key;
}

function sameFixtureTeams(a, b) {
  const ah = teamMatchKey(a.home), aa = teamMatchKey(a.away);
  const bh = teamMatchKey(b.home), ba = teamMatchKey(b.away);
  if (!ah || !aa || !bh || !ba) return false;
  return ah === bh && aa === ba;
}

function diagnoseBackupFixtureMatch(candidates, normalized, currentTime = Date.now()) {
  const start = startOf(normalized);
  const incomingCountry = teamMatchKey(normalized.country || '');
  const incomingLeague = teamMatchKey(normalized.league || '');
  const incomingSeason = String(normalized.season || '').trim().toLowerCase();
  const reasons = {
    teamMismatch: 0,
    missingKickoff: 0,
    kickoffOutOfRange: 0,
    countryConflict: 0,
    leagueConflict: 0,
    seasonConflict: 0
  };
  const eligible = [];

  for (const candidate of candidates) {
    if (!sameFixtureTeams(candidate, normalized)) {
      reasons.teamMismatch += 1;
      continue;
    }
    const oldStart = startOf(candidate);
    // Cross-provider identity requires known kickoff times. Team names alone
    // are insufficient: the same clubs can meet more than once.
    if (start == null || oldStart == null) {
      reasons.missingKickoff += 1;
      continue;
    }
    if (Math.abs(start - oldStart) > 6 * 60 * 60 * 1000) {
      reasons.kickoffOutOfRange += 1;
      continue;
    }

    // When both providers expose competition context, contradictions are a
    // hard mismatch. Missing metadata is tolerated; conflicting metadata is not.
    const oldCountry = teamMatchKey(candidate.country || '');
    if (incomingCountry && oldCountry && incomingCountry !== oldCountry) {
      reasons.countryConflict += 1;
      continue;
    }
    const oldLeague = teamMatchKey(candidate.league || '');
    if (incomingLeague && oldLeague && incomingLeague !== oldLeague) {
      reasons.leagueConflict += 1;
      continue;
    }
    const oldSeason = String(candidate.season || '').trim().toLowerCase();
    if (incomingSeason && oldSeason && incomingSeason !== oldSeason) {
      reasons.seasonConflict += 1;
      continue;
    }
    eligible.push(candidate);
  }

  // For the active match map, retain a small nearest-kickoff sample so
  // cross-provider team-name differences can be diagnosed without changing
  // the strict identity decision. Large completed-history scans are omitted.
  const candidateSample = candidates.length <= 100
    ? candidates
      .map(candidate => {
        const candidateStart = startOf(candidate);
        return {
          home: candidate.home || '',
          away: candidate.away || '',
          homeKey: teamMatchKey(candidate.home),
          awayKey: teamMatchKey(candidate.away),
          kickoff: candidate.kickoff || null,
          league: candidate.league || '',
          kickoffDistanceMinutes: start == null || candidateStart == null
            ? null
            : Math.round(Math.abs(start - candidateStart) / 60000)
        };
      })
      .sort((a, b) =>
        (a.kickoffDistanceMinutes ?? Number.MAX_SAFE_INTEGER) -
        (b.kickoffDistanceMinutes ?? Number.MAX_SAFE_INTEGER)
      )
      .slice(0, 5)
    : [];

  return {
    eligible, reasons, candidateCount: candidates.length,
    incomingTeamKeys: {
      home: teamMatchKey(normalized.home),
      away: teamMatchKey(normalized.away)
    },
    candidateSample
  };
}

function findBackupFixtureMatch(candidates, normalized, currentTime = Date.now()) {
  const diagnostic = diagnoseBackupFixtureMatch(candidates, normalized, currentTime);
  if (['pitchapi', 'goal', 'sportapi'].includes(normalized?.provider)) {
    const checks = providerStatus.pitchFixtureMatching;
    checks.checks += 1;
    checks.lastChecks.push({
      at: new Date(currentTime).toISOString(),
      provider: normalized.provider,
      home: normalized.home || '',
      away: normalized.away || '',
      kickoff: normalized.kickoff || null,
      candidateCount: diagnostic.candidateCount,
      eligibleCount: diagnostic.eligible.length,
      result: diagnostic.eligible.length === 1
        ? 'matched'
        : diagnostic.eligible.length > 1 ? 'ambiguous' : 'unmatched',
      ...diagnostic.reasons,
      incomingTeamKeys: diagnostic.incomingTeamKeys,
      candidateSample: diagnostic.candidateSample
    });
    if (checks.lastChecks.length > 12) checks.lastChecks.shift();
  }
  return diagnostic.eligible.length === 1 ? diagnostic.eligible[0] : null;
}

function completedFixtureCandidates(results = [...completed.values()]) {
  return results.map(result => {
    const identity = result?.statistics?._fixtureIdentity || {};
    return {
      ...result,
      _canonicalResult: result,
      kickoff: identity.kickoff || null,
      country: identity.country || '',
      season: identity.season || null,
      providerMatchIds: identity.providerMatchIds || {},
      providerLeagueIds: identity.providerLeagueIds || {},
      providerTeamIds: identity.providerTeamIds || {}
    };
  });
}

function findCompletedFixtureMatch(normalized, results = [...completed.values()]) {
  const matched = findBackupFixtureMatch(completedFixtureCandidates(results), normalized);
  return matched?._canonicalResult || null;
}

function attachCompletedProviderIdentity(canonical, normalized, provider) {
  if (!canonical || !normalized || !provider) return false;
  const statistics = canonical.statistics && typeof canonical.statistics === 'object'
    ? { ...canonical.statistics }
    : {};
  const identity = statistics._fixtureIdentity && typeof statistics._fixtureIdentity === 'object'
    ? { ...statistics._fixtureIdentity }
    : {};
  identity.kickoff = identity.kickoff || normalized.kickoff || null;
  identity.country = identity.country || normalized.country || '';
  identity.season = identity.season == null
    ? (normalized.season == null ? null : String(normalized.season))
    : String(identity.season);
  identity.providerMatchIds = {
    ...(identity.providerMatchIds || {}),
    [provider]: String(normalized.providerMatchId || normalized.id)
  };
  identity.providerLeagueIds = {
    ...(identity.providerLeagueIds || {}),
    ...(normalized.providerLeagueIds || {})
  };
  identity.providerTeamIds = {
    ...(identity.providerTeamIds || {}),
    ...(normalized.providerTeamIds || {})
  };
  statistics._fixtureIdentity = identity;
  canonical.statistics = statistics;
  return true;
}

function mergeBackupMatch(raw, provider) {
  const normalized = normalizeMatch({ ...raw, __provider: provider });
  if (!normalized || !normalized.home || !normalized.away) return null;
  const providerId = String(pick(raw.id, raw.match_id, raw.fixture_id));
  normalized.provider = provider;
  normalized.providerMatchId = providerId;
  normalized.providerMatchIds = { ...(normalized.providerMatchIds || {}), [provider]: providerId };
  normalized.providerLeagueIds = { ...(normalized.providerLeagueIds || {}) };
  normalized.providerTeamIds = { ...(normalized.providerTeamIds || {}) };
  normalized.sources = [provider];

  // Completed fixtures are not in the active match map. Match them separately
  // using the same strict team/kickoff/competition checks so a backup provider
  // cannot resurrect a finished fixture under a second internal ID.
  const completedMatch = findCompletedFixtureMatch(normalized);
  if (completedMatch) {
    const canonical = resultHistory.find(row => row.matchId === completedMatch.matchId) || completedMatch;
    const incomingGoals = totalGoals(normalized);
    const canonicalGoals = totalGoals(canonical);
    if (isFinalResultStatus(normalized.status) &&
        incomingGoals != null && canonicalGoals != null && incomingGoals !== canonicalGoals) {
      const statistics = canonical.statistics && typeof canonical.statistics === 'object'
        ? { ...canonical.statistics }
        : {};
      const audit = Array.isArray(statistics._resultAudit) ? [...statistics._resultAudit] : [];
      const incomingScore = String(normalized.homeScore) + '-' + String(normalized.awayScore);
      const auditKey = [incomingScore, norm(normalized.status), provider].join('|');
      if (!audit.some(item => item.key === auditKey)) {
        audit.push({
          key: auditKey,
          reportedHomeScore: normalized.homeScore,
          reportedAwayScore: normalized.awayScore,
          reportedStatus: normalized.status,
          provider,
          sources: [provider],
          observedAt: now(),
          reason: 'cross_provider_completed_fixture_score_conflict'
        });
        statistics._resultAudit = audit.slice(-10);
        canonical.statistics = statistics;
      }
    }
    attachCompletedProviderIdentity(canonical, normalized, provider);
    persistResult(canonical);
    return null;
  }

  const old = findBackupFixtureMatch([...matches.values()], normalized);
  if (old) {
    const sources = [...new Set([...(old.sources || [old.provider || 'pitchapi']), provider])];
    const providerMatchIds = { ...(old.providerMatchIds || {}), [provider]: providerId };
    const hasPitchPrimary = (old.sources || []).includes('pitchapi') || old.provider === 'pitchapi';
    const oldProvider = old.provider || 'pitchapi';
    // PitchAPI remains the source of live score/status/minute for primary
    // fixtures. Backup feeds contribute provider IDs and statistics only.
    const takeBackupLiveState = !hasPitchPrimary && isLive(normalized) &&
      (!isLive(old) || (provider === 'goal' && !old.lastBackupLiveAt));
    // PitchAPI kimliği ana fikstür kimliği olarak korunur; GOAL ve
    // SportAPI kimlikleri aynı maçın eksik istatistiklerini tamamlamak içindir.
    const merged = takeBackupLiveState ? { ...old, ...normalized } : { ...old };
    matches.set(old.id, {
      ...merged,
      id: old.id,
      home: old.home,
      away: old.away,
      sources,
      providerMatchIds,
      providerLeagueIds: { ...(old.providerLeagueIds || {}), ...(normalized.providerLeagueIds || {}) },
      providerTeamIds: { ...(old.providerTeamIds || {}), ...(normalized.providerTeamIds || {}) },
      provider: hasPitchPrimary ? 'pitchapi' : (oldProvider === 'goal' && provider === 'sportapi' ? 'sportapi' : oldProvider),
      providerMatchId: hasPitchPrimary ? old.providerMatchId : (takeBackupLiveState ? providerId : old.providerMatchId),
      backupOnly: hasPitchPrimary ? false : old.backupOnly === true,
      lastBackupLiveAt: takeBackupLiveState ? now() : old.lastBackupLiveAt,
      lastProviderCheckAt: now()
    });
    return old.id;
  }
  normalized.id = provider + ':' + normalized.id;
  normalized.backupOnly = true;
  normalized.lastProviderCheckAt = now();
  matches.set(normalized.id, normalized);
  return normalized.id;
}

async function refreshBackupProviders() {
  const time = Date.now();
  const date = new Date().toISOString().slice(0, 10);
  const errors = [];

  if (GOAL_API_KEY && !backupProviderCoolingDown('goal', time) && time-providerPollAt.goal >= 300000) {
    providerPollAt.goal = time;
    try {
      const body = await backupRequest('https://api.goal-api.com/v1/fixtures/live',
        { Authorization: 'Bearer ' + GOAL_API_KEY }, 'GOAL API');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'goal');
        const match = internalId ? matches.get(internalId) : null;
        // GOAL-only live fixtures must also be analyzed; PitchAPI-primary
        // fixtures receive GOAL stats through the merged provider ID.
        // For PitchAPI-primary fixtures this feed only supplies the GOAL
        // fixture ID; analysis always uses the PitchAPI live snapshot.
        if (match && isLive(match) && match.provider !== 'pitchapi') {
          await analyze(match, item).catch(error =>
            console.warn('GOAL API canlı analiz hatası:', error.message)
          );
        }
      }
      providerStatus.goal = 'ok:' + list.length;
    } catch (error) {
      providerStatus.goal = 'error:' + error.message;
      errors.push('GOAL API: ' + error.message);
    }
  } else if (!GOAL_API_KEY) providerStatus.goal = 'missing_key';

  // Fifteen-minute fixture polling uses about 96 requests/day; detailed stats
  // use a separate cached per-fixture endpoint.
  if (SPORTAPI_KEY && !backupProviderCoolingDown('sportapi', time) && time-providerPollAt.sport >= 900000) {
    providerPollAt.sport = time;
    try {
      const body = await backupRequest('https://sportapi.ai/api/fixtures/date/' + date,
        { 'X-Api-Key': SPORTAPI_KEY }, 'SportAPI');
      const list = unwrapList(body);
      for (const item of list) {
        const internalId = mergeBackupMatch(item, 'sportapi');
        const match = internalId ? matches.get(internalId) : null;
        if (match && isLive(match) && match.provider === 'sportapi') await analyze(match, item).catch(error => console.warn('SportAPI analiz hatası:', error.message));
      }
      providerStatus.sportapi = 'ok:' + list.length;
    } catch (error) {
      providerStatus.sportapi = 'error:' + error.message;
      errors.push('SportAPI: ' + error.message);
    }
  } else if (!SPORTAPI_KEY) providerStatus.sportapi = 'missing_key';

  // BigBallsData adds a second fixture discovery feed. PitchAPI remains the
  // source of truth for score, clock and live match state when both know a match.
  // Its soccer team-stat endpoints are post-game datasets, so they are never
  // injected into live goal predictions.
  if (BBS_API_KEY && !backupProviderCoolingDown('bigballsdata', time) && time - providerPollAt.bbs >= 300000) {
    providerPollAt.bbs = time;
    try {
      let total = 0;
      for (const status of ['live', 'scheduled']) {
        const url = 'https://api.bigballsdata.com/v1/matches?sport=football&status=' +
          status + '&limit=200';
        const body = await backupRequest(url, {
          Authorization: 'Bearer ' + BBS_API_KEY
        }, 'BigBallsData');
        const rows = unwrapList(body);
        for (const row of rows) {
          if (!row || row.id == null) continue;
          const adapted = {
            ...row,
            home_team: row.home,
            away_team: row.away,
            score_home: row.score?.home,
            score_away: row.score?.away,
            kickoff_utc: row.kickoff_utc,
            __provider: 'bigballsdata'
          };
          mergeBackupMatch(adapted, 'bigballsdata');
          total++;
        }
      }
      providerStatus.bigballsdata = 'ok:' + total;
    } catch (error) {
      providerStatus.bigballsdata = 'error:' + error.message;
      errors.push('BigBallsData: ' + error.message);
      console.warn('BigBallsData fikstür akışı alınamadı:', error.message);
    }
  } else if (!BBS_API_KEY) {
    providerStatus.bigballsdata = 'missing_key';
  }

  return errors;
}

async function refreshFixtures() {
  const found = new Map();
  const dates = [-1, 0, 1].map(offset =>
    new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
  );
  const failures = [];
  let successfulDates = 0;
  let emptyDates = 0;
  let primaryMatchCount = 0;
  providerStatus.pitchFixtures = {
    status: 'checking',
    lastAttemptAt: now(),
    successfulDates: 0,
    emptyDates: 0,
    matchCount: 0,
    error: null
  };

  for (const date of dates) {
    try {
      const data = await pitchGet(`/date/${date}?status=all`);
      const dayMatches = unwrapList(data);
      successfulDates++;
      primaryMatchCount += dayMatches.length;
      if (dayMatches.length === 0) emptyDates++;

      for (const raw of dayMatches) {
        const match = normalizeMatch(raw);
        if (match) found.set(match.id, match);
      }
    } catch (error) {
      failures.push(date + ': ' + error.message);
      console.warn('PitchAPI fikstür günü alınamadı:', date, error.message);
      // 429 means the provider asked us to back off; do not spend more calls.
      if (error.status === 429) break;
    }
  }

  // Never erase a previously loaded fixture list because every date request
  // failed (bad key, provider outage, quota, or network problem).
  providerStatus.pitchFixtures = {
    status: successfulDates === 0 ? 'error' : primaryMatchCount > 0 ? 'ok' : 'empty_response',
    lastAttemptAt: providerStatus.pitchFixtures.lastAttemptAt,
    successfulDates,
    emptyDates,
    matchCount: primaryMatchCount,
    error: failures.length ? failures.join(' | ') : null
  };

  if (successfulDates === 0) {
    const message = failures.join(' | ') || 'PitchAPI fixture requests failed.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    const error = new Error(message);
    error.status = failures.some(item => item.includes('429')) ? 429 : undefined;
    throw error;
  }

  if (primaryMatchCount === 0) {
    const message = 'PitchAPI returned HTTP success but zero fixtures for the requested UTC dates.';
    state.lastFixtureError = message;
    state.apiError = message;
    providerStatus.pitchFixtures.error = message;
    console.warn('PitchAPI fikstür yanıtları boş:', JSON.stringify(providerStatus.pitchFixtures));
  }

  for (const match of found.values()) {
    let old = matches.get(match.id);

    // A fixture refresh can briefly report a false terminal status for a
    // match that the live feed has already confirmed as in progress.
    // Do not remove that live match based on the fixture list alone:
    // refreshLive polls the live endpoint and will confirm the real finish.
    if (isOver(match)) {
      if (old && isLive(old)) {
        console.warn('Canlı maç için fikstür bitiş bilgisi ertelendi:', match.id, match.status);
        continue;
      }
      finishMatch(match);
      continue;
    }
    if (!old) {
      // Reuse the strict cross-provider identity matcher. Team names alone
      // are not enough when kickoff is missing or multiple fixtures match.
      const duplicate = findBackupFixtureMatch(
        [...matches.values()].filter(candidate => candidate.backupOnly),
        match
      );
      if (duplicate) {
        const providerMatchIds = { ...(duplicate.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) };
        const providerLeagueIds = { ...(duplicate.providerLeagueIds || {}), ...(match.providerLeagueIds || {}) };
        const providerTeamIds = { ...(duplicate.providerTeamIds || {}), ...(match.providerTeamIds || {}) };
        const sources = [...new Set([...(duplicate.sources || [duplicate.provider || 'backup']), 'pitchapi'])];
        old = isLive(duplicate)
          ? { ...match, ...duplicate, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false }
          : { ...duplicate, ...match, id: match.id, provider: 'pitchapi', providerMatchId: String(match.providerMatchId || match.id), providerMatchIds, providerLeagueIds, providerTeamIds, sources, backupOnly: false };
        matches.delete(duplicate.id);
      }
    }
    const primary = {
      ...(old && isLive(old) ? old : match), id: match.id, provider: 'pitchapi',
      providerMatchId: String(match.providerMatchId || match.id),
      providerMatchIds: { ...(old?.providerMatchIds || {}), pitchapi: String(match.providerMatchId || match.id) },
      sources: [...new Set([...(old?.sources || []), 'pitchapi'])], backupOnly: false
    };
    matches.set(match.id, primary);
  }

  // Match backup providers against the now-loaded PitchAPI fixtures.
  // Their fixture IDs are attached before the first live analysis request,
  // allowing GOAL API or SportAPI to fill missing PitchAPI statistics.
  const backupErrors = await refreshBackupProviders();
  if (backupErrors.length) console.warn('Yedek API uyarısı:', backupErrors.join(' | '));

  // A successful HTTP response is not proof that an omitted fixture was cancelled.
  // Providers can return incomplete/empty date snapshots while a match is still
  // scheduled. Keep missing fixtures in the bulletin until their kickoff is more
  // than five hours old; explicit terminal statuses continue through finish handling.
  if (failures.length === 0) {
    for (const [id, match] of matches) {
      const kickoff = startOf(match);
      const expired = shouldPruneMissingFixture({
        live: isLive(match),
        kickoffMs: kickoff,
        nowMs: Date.now()
      });

      if (expired) {
        matches.delete(id);
        analyses.delete(id);
      }
    }
  }

  state.fixtureAt = now();
  state.lastFixtureError = failures.length ? failures.join(' | ') : null;
  if (failures.length) {
    state.apiError = state.lastFixtureError;
  } else if (Date.now() >= state.pausedUntil) {
    state.apiError = null;
  }
}
async function refreshPreMatch() {
  const horizon = Date.now() + 24 * 60 * 60 * 1000;
  const candidates = [...matches.values()].filter(m => {
    const start = startOf(m);
    return !isOver(m) && !isLive(m) && start != null &&
      start >= Date.now() - 10 * 60 * 1000 && start <= horizon;
  });

  for (const match of candidates) {
    const cached = preMatchAnalyses.get(match.id);
    const cachedAt = Date.parse(cached?.updatedAt || '');
    const cacheWindow = cached?.available ? 6 * 60 * 60 * 1000 : 30 * 60 * 1000;
    if (Number.isFinite(cachedAt) && Date.now() - cachedAt < cacheWindow) continue;

    try {
      if (match.provider !== 'pitchapi' || match.backupOnly) continue;
      const raw = await pitchGet('/matches/' + enc(match.providerMatchIds?.pitchapi || match.providerMatchId || match.id) + '/h2h');
      const recent = Array.isArray(raw?.recent_matches)
        ? raw.recent_matches.filter(item =>
            item?.finished === true &&
            item.score_home != null &&
            item.score_away != null
          )
        : [];

      const goals = recent.map(item =>
        Number(item.score_home) + Number(item.score_away)
      ).filter(Number.isFinite);
      const count = goals.length;
      const over15 = goals.filter(value => value >= 2).length;
      const over25 = goals.filter(value => value >= 3).length;
      const bothScored = recent.filter(item =>
        Number(item.score_home) > 0 && Number(item.score_away) > 0
      ).length;
      const total = Number(raw?.total_matches || count);
      const homeWins = Number(raw?.home_wins || 0);
      const draws = Number(raw?.draws || 0);
      const awayWins = Number(raw?.away_wins || 0);

      preMatchAnalyses.set(match.id, {
        available: count > 0,
        sampleSize: count,
        totalMeetings: total,
        homeWins,
        draws,
        awayWins,
        averageGoals: count
          ? Math.round(goals.reduce((sum, value) => sum + value, 0) / count * 100) / 100
          : null,
        over15Percent: count ? Math.round(over15 / count * 1000) / 10 : null,
        over25Percent: count ? Math.round(over25 / count * 1000) / 10 : null,
        bothTeamsScoredPercent: count ? Math.round(bothScored / count * 1000) / 10 : null,
        calibrated: false,
        updatedAt: now()
      });
    } catch (error) {
      preMatchAnalyses.set(match.id, {
        available: false,
        reason: 'Geçmiş karşılaşma verisi alınamadı: ' + error.message,
        updatedAt: now()
      });
      if (error.status === 429) break;
    }
  }
}

async function refreshLive() {
  if (refreshBusy) return;

  refreshBusy = true;
  state.lastRefreshStarted = now();

  let hadError = false;

  try {
    // PitchAPI is the sole live-state source of truth. Backup fixture discovery
    // runs from refreshFixtures; do not block or delay the primary live poll here.
    const checkStartedAt = Date.now();
    const activeLiveCount = [...matches.values()].filter(isLive).length;
    const perMatchLiveInterval = livePollInterval(activeLiveCount);
    const candidates = [...matches.values()]
      .filter(match => {
        if (match.backupOnly) return false;
        if (!isCandidate(match)) return false;
        const lastCheck = Date.parse(match.lastProviderCheckAt || '');
        const kickoff = startOf(match);
        const nearKickoff = kickoff !== null &&
          kickoff >= checkStartedAt - 6 * 60 * 60 * 1000 &&
          kickoff <= checkStartedAt + 15 * 60 * 1000;
        const interval = isLive(match) ? perMatchLiveInterval : nearKickoff ? 60000 : 180000;
        return !Number.isFinite(lastCheck) || checkStartedAt - lastCheck >= interval;
      })
      .sort((a, b) => {
        const livePriority = Number(isLive(b)) - Number(isLive(a));
        if (livePriority !== 0) return livePriority;
        const currentTime = Date.now();
        const aKickoff = startOf(a);
        const bKickoff = startOf(b);
        const aStarted = aKickoff !== null && aKickoff <= currentTime;
        const bStarted = bKickoff !== null && bKickoff <= currentTime;
        if (aStarted !== bStarted) return aStarted ? -1 : 1;
        const aDistance = aKickoff == null ? Number.MAX_SAFE_INTEGER : Math.abs(aKickoff - currentTime);
        const bDistance = bKickoff == null ? Number.MAX_SAFE_INTEGER : Math.abs(bKickoff - currentTime);
        return aDistance - bDistance;
      });

    for (const previous of candidates) {
      const alreadyLive = isLive(previous);
      const kickoff = startOf(previous);
      const kickoffPassed = kickoff !== null && kickoff <= Date.now();

      try {
        // PitchAPI'nin dokümante ettiği akış: önce maç özetinden status=started
        // teyit edilir; yalnızca başlamış maç için /live snapshot çağrılır.
        // Eski kod kickoff saati geçer geçmez /live çağırıyordu. Sağlayıcı
        // henüz maçı başlatmadıysa endpoint live:false döndürüp maçın
        // "başlamadı" durumunda takılı kalmasına neden olabiliyordu.
        let summary = null;
        let summaryStatus = previous.status;
        let confirmedStarted = alreadyLive;

        if (!alreadyLive) {
          summary = await pitchGet(`/matches/${enc(previous.id)}`);
          summaryStatus = norm(pick(
            summary?.status,
            summary?.clock?.period,
            summary?.period,
            previous.status
          ));

          const summaryMatch = {
            ...previous,
            status: summaryStatus,
            homeScore: pick(summary?.score_home, summary?.home_score,
              summary?.homeScore, previous.homeScore),
            awayScore: pick(summary?.score_away, summary?.away_score,
              summary?.awayScore, previous.awayScore)
          };

          if (isOver(summaryMatch) || DEAD.includes(summaryStatus)) {
            finishMatch({
              ...summaryMatch,
              live: false,
              updatedAt: now(),
              lastProviderCheckAt: now()
            });
            continue;
          }

          confirmedStarted = summary?.live === true ||
            LIVE.includes(summaryStatus);

          if (!confirmedStarted && !kickoffPassed) {
            matches.set(previous.id, {
              ...summaryMatch,
              live: false,
              lastProviderCheckAt: now(),
              lastProviderStatus: summaryStatus,
              lastProviderLive: summary?.live === true,
              providerStale: false
            });
            continue;
          }
          // Fikstür özeti gecikmiş olabilir. Başlangıç saati geçtiyse canlı
          // snapshot'ı da dene; gerçek live:true bilgisi varsa maçı kaçırma.
        }

        const cutoff = Date.now() - 60000;
        while (liveRequestTimestamps.length &&
          liveRequestTimestamps[0] < cutoff) {
          liveRequestTimestamps.shift();
        }
        // Sağlayıcının gerçek kota yanıtı (429/Retry-After) dışında
        // canlı maçları yapay bir dakikalık istek sınırıyla geciktirme.
        liveRequestTimestamps.push(Date.now());

        ensurePitchLiveStream(previous.id);
        const streamed = takePitchLiveSnapshot(previous.id);
        if (streamed.waiting) continue;
        const live = streamed.snapshot || await pitchGet(`/matches/${enc(previous.id)}/live`);
        const status = norm(pick(
          live?.status,
          live?.clock?.period,
          live?.period,
          summaryStatus,
          previous.status
        ));
        const providerClock = extractClock(live, summary);
        const providerClockValue = providerClock.minute;
        const rawMinute = pick(providerClockValue, previous.minute);
        const parsed = parseClock(rawMinute);

        const next = {
          ...(summary || {}),
          ...previous,
          status,
          live: live?.live === true || LIVE.includes(status) ||
            confirmedStarted || parsed.minute > 0,
          minute: Math.max(0, parsed.minute),
          addedMinute: Math.max(0, Number(pick(
            providerClock.added,
            live?.clock?.added,
            live?.clock?.added_minute,
            live?.added,
            live?.added_minute,
            parsed.added,
            previous.addedMinute
          )) || 0),
          homeScore: pick(
            live?.score_home, live?.home_score, live?.homeScore,
            summary?.score_home, summary?.home_score, previous.homeScore
          ),
          awayScore: pick(
            live?.score_away, live?.away_score, live?.awayScore,
            summary?.score_away, summary?.away_score, previous.awayScore
          ),
          // Live snapshots already carry the match timeline. Preserve it on
          // the fixture so details remain useful even if /events is delayed.
          events: unwrapEvents(live?.events).length
            ? normalizeMatchEvents(live.events, previous)
            : previous.events,
          updatedAt: now(),
          lastProviderCheckAt: now(),
          providerStale: live?.stale === true,
          lastProviderStatus: status,
          lastProviderLive: live?.live === true,
          lastProviderMinute: parsed.minute,
          // Anchor the visible clock only when the provider actually sent
          // a clock value; failed/partial polls must not restart its timer.
          ...(providerClockValue == null ? {} : {
            clockUpdatedAt: new Date(resolveClockTimestamp(live, Date.now())).toISOString(),
            clockAnchorMinute: parsed.minute,
            clockAnchorAddedMinute: parsed.added
          })
        };

        if (isOver(next)) {
          if (alreadyLive) {
            const terminalStatus = norm(next.status);
            const previousCheck = terminalStatusChecks.get(previous.id);
            const sameStatus = previousCheck?.status === terminalStatus;
            const check = sameStatus
              ? { ...previousCheck, count: previousCheck.count + 1 }
              : { status: terminalStatus, count: 1, firstAt: Date.now() };
            terminalStatusChecks.set(previous.id, check);

            // Keep the last known live fixture and its analysis while the
            // provider's terminal status is being verified. Require at least
            // two matching responses spanning 15 seconds; transient FT/status
            // glitches therefore cannot make a live match vanish and reappear.
            if (check.count < 2 || Date.now() - check.firstAt < 15000) {
              matches.set(previous.id, {
                ...previous,
                lastProviderCheckAt: now(),
                terminalStatusPending: terminalStatus
              });
              continue;
            }
          }
          terminalStatusChecks.delete(previous.id);
          finishMatch(next);
          continue;
        }
        terminalStatusChecks.delete(previous.id);

        if (live?.stale === true) {
          // Maç özeti başladı diyorsa canlı statüyü kaybetme; son snapshot
          // kullanılabilir olsa da verinin eski olduğunu Android'e bildir.
          matches.set(previous.id, {
            ...next,
            providerStale: true
          });
          continue;
        }

        if (next.live && hasScoreClockContradiction(next)) {
          // A scored live fixture cannot have a verified 0' clock. Keep the
          // match visible, but do not create minute-sensitive predictions
          // until the provider supplies a consistent clock.
          matches.set(previous.id, { ...next, clockUnverified: true });
          continue;
        }

        if (next.live) {
          matches.set(previous.id, next);
          ensurePitchLiveStream(previous.id);
          try {
            await analyze(applyEstimatedClock(next), live);
          } catch (error) {
            hadError = true;
            state.apiError = `${previous.id}: ${error.message}`;
          }
        } else {
          matches.set(previous.id, next);
          analyses.delete(previous.id);
        }
      } catch (error) {
        hadError = true;
        state.apiError = `${previous.id}: ${error.message}`;
        matches.set(previous.id, {
          ...previous,
          lastProviderCheckAt: now()
        });
        if (error.status === 429) break;
      }
    }

    if (!hadError) {
      state.liveAt = now();
      state.lastLiveError = null;

      if (Date.now() >= state.pausedUntil) {
        state.apiError = null;
      }
    } else {
      state.lastLiveError = state.apiError;
    }
  } finally {
    refreshBusy = false;
  }
}

function requireAdmin(req, res, next) {
  // Admin diagnostics can expose operational metadata. Prevent browser or
  // intermediary caches from retaining either successful or rejected replies.
  res.set('Cache-Control', 'no-store');

  if (!ADMIN_KEY) {
    return res.status(503).json({
      success: false,
      error: 'ADMIN_KEY ayarlanmamış.'
    });
  }

  if (req.get('x-api-key') !== ADMIN_KEY) {
    return res.status(401).json({
      success: false,
      error: 'Yetkisiz.'
    });
  }

  next();
}


const app = express();

app.get('/admin/providers/bigballsdata/live-stats', requireAdmin, async (req, res) => {
  if (!BBS_API_KEY) {
    return res.status(503).json({ success: false, provider: 'bigballsdata', status: 'missing_key' });
  }

  const safeKeys = (value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value).filter(key => !/token|key|secret|authorization/i.test(key)).slice(0, 80)
    : [];
  const safeSample = (value) => {
    if (Array.isArray(value)) return value.slice(0, 2).map(safeSample);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/token|key|secret|authorization/i.test(key)) continue;
      if (item && typeof item === 'object') out[key] = safeSample(item);
      else if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' || item === null) out[key] = item;
      if (Object.keys(out).length >= 50) break;
    }
    return out;
  };

  try {
    const headers = { Authorization: 'Bearer ' + BBS_API_KEY, Accept: 'application/json' };
    const response = await fetch('https://api.bigballsdata.com/v1/matches?sport=football&status=live&limit=10', {
      headers, signal: AbortSignal.timeout(12000)
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.success === false || body.error) {
      const message = body?.message || body?.error?.message || body?.error || ('HTTP ' + response.status);
      return res.status(response.status >= 400 && response.status < 600 ? response.status : 502)
        .json({ success: false, provider: 'bigballsdata', status: 'live_fixtures_error', message: String(message).slice(0, 240) });
    }

    const liveRows = unwrapList(body).slice(0, 5);
    const matchesChecked = [];
    for (const row of liveRows) {
      if (!row || row.id == null) continue;
      const id = encodeURIComponent(String(row.id));
      const probes = [];
      for (const [name, path] of [
        ['stored_stats', '/v1/stored/matches/' + id + '/stats'],
        ['match_statistics', '/v1/matches/' + id + '/statistics']
      ]) {
        try {
          const statResponse = await fetch('https://api.bigballsdata.com' + path, {
            headers, signal: AbortSignal.timeout(10000)
          });
          const statBody = await statResponse.json().catch(() => null);
          probes.push({
            endpoint: name,
            http_status: statResponse.status,
            success: statResponse.ok && !!statBody && statBody.success !== false && !statBody.error,
            top_level_keys: safeKeys(statBody),
            data_keys: safeKeys(statBody?.data),
            sample: safeSample(statBody?.data ?? statBody)
          });
        } catch (error) {
          probes.push({ endpoint: name, success: false, error: String(error.message || error).slice(0, 180) });
        }
      }
      matchesChecked.push({
        id: String(row.id),
        league: row.league ?? row.competition?.name ?? null,
        home: row.home?.name ?? row.home_team?.name ?? row.home ?? null,
        away: row.away?.name ?? row.away_team?.name ?? row.away ?? null,
        status: row.status ?? null,
        minute: row.minute ?? row.clock?.minute ?? null,
        probes
      });
    }

    res.json({
      success: true,
      provider: 'bigballsdata',
      purpose: 'read_only_live_stats_diagnostic',
      prediction_engine_connected: false,
      live_fixture_count: unwrapList(body).length,
      checked_count: matchesChecked.length,
      matches: matchesChecked
    });
  } catch (error) {
    res.status(502).json({
      success: false,
      provider: 'bigballsdata',
      status: 'diagnostic_error',
      message: String(error.message || error).slice(0, 200)
    });
  }
});


// Read-only PitchAPI live pipeline diagnostics. Does not call providers or mutate predictions.
app.get('/admin/providers/pitchapi/live-state', requireAdmin, (req, res) => {
  const nowMs = Date.now();
  const liveMatches = [...matches.values()].filter(isLive);
  const rows = liveMatches.map(match => {
    const providerId = verifiedPitchApiMatchId(match);
    const stream = pitchLiveStreams.get(String(match.id));
    const statsCache = providerId ? pitchApiStatsCache.get(String(providerId)) : null;
    const goalProviderId = String(
      match.providerMatchIds?.goal ||
      (match.provider === 'goal' ? match.providerMatchId : '') || ''
    );
    const goalStatsCache = goalProviderId
      ? ['full', '1half', '2half'].map(period => {
          const entry = goalApiStatsCache.get(goalProviderId + ':' + period);
          if (!entry) return null;
          return {
            period,
            age_ms: Math.max(0, nowMs - entry.at),
            stat_count: Array.isArray(entry.data?.stats) ? entry.data.stats.length : 0,
            provider_updated_at: entry.data?.providerUpdatedAt || null
          };
        }).filter(Boolean)
      : [];
    const snapshot = stream?.lastSnapshot || null;
    const snapshotRecognized = snapshot
      ? hasRecognizedPitchStats(snapshot, match)
      : false;
    const snapshotSufficient = snapshot
      ? hasSufficientPitchStats(snapshot, match, 0)
      : false;
    return {
      match_id: String(match.id),
      home: match.home,
      away: match.away,
      minute: match.minute,
      provider: match.provider || null,
      sources: Array.isArray(match.sources) ? match.sources : [],
      pitchapi_id_verified: Boolean(providerId),
      pitchapi_match_id: providerId,
      stream: stream ? {
        connected: Boolean(stream.connected),
        connecting: Boolean(stream.connecting),
        ended: Boolean(stream.ended),
        age_since_connect_ms: stream.lastConnectAt ? Math.max(0, nowMs - stream.lastConnectAt) : null,
        age_since_event_ms: stream.lastEventAt ? Math.max(0, nowMs - stream.lastEventAt) : null,
        snapshot_sequence: Number(stream.sequence || 0),
        consumed_sequence: Number(stream.consumedSequence || 0)
      } : null,
      live_snapshot: {
        present: Boolean(snapshot),
        recognized_stats: snapshotRecognized,
        sufficient_for_model: snapshotSufficient,
        top_level_keys: snapshot && typeof snapshot === 'object'
          ? Object.keys(snapshot).filter(key => !/token|key|secret|authorization/i.test(key)).slice(0, 40)
          : []
      },
      stats_cache: statsCache ? {
        age_ms: Math.max(0, nowMs - statsCache.at),
        recognized_stats: Boolean(statsCache.recognized),
        sufficient_for_model: hasSufficientPitchStats(statsCache.data, match, 0)
      } : null,
      stats_request_identity_available: Boolean(providerId),
      goal_api_match_id: goalProviderId || null,
      goal_api_stats_cache: goalStatsCache,
      goal_api_stats_cache_count: goalStatsCache.length
    };
  });

  res.json({
    success: true,
    provider: 'pitchapi',
    purpose: 'read_only_live_pipeline_diagnostic',
    prediction_engine_mutated: false,
    live_match_count: liveMatches.length,
    verified_pitchapi_id_count: rows.filter(row => row.pitchapi_id_verified).length,
    active_stream_count: pitchLiveStreams.size,
    stream_slot_limit: 4,
    stream_connected_count: rows.filter(row => row.stream?.connected).length,
    stream_connecting_count: rows.filter(row => row.stream?.connecting).length,
    live_snapshot_count: rows.filter(row => row.live_snapshot.present).length,
    recognized_snapshot_count: rows.filter(row => row.live_snapshot.recognized_stats).length,
    sufficient_snapshot_count: rows.filter(row => row.live_snapshot.sufficient_for_model).length,
    stats_cache_count: rows.filter(row => row.stats_cache).length,
    goal_api_stats_diagnostics: {
      ...goalApiStatsDiagnostics,
      calls_today: goalApiStatsCalls,
      daily_cap: 150
    },
    matches: rows.slice(0, 25)
  });
});



app.disable('x-powered-by');
app.set('trust proxy', 1);

// Native Android clients do not need browser CORS. Browser access is limited
// to explicitly configured origins; same-origin dashboard requests keep working.
const allowedCorsOrigins = String(env.CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedCorsOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-API-Key'],
  maxAge: 600,
  optionsSuccessStatus: 204
}));
app.use(express.json({ limit: '16kb', strict: true }));

app.use((req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Resource-Policy': 'same-site',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
  });
  next();
});

const rateHits = new Map();
const aiRequestWindows = new Map();

setInterval(() => {
  rateHits.clear();
  const now = Date.now();
  for (const [ip, timestamps] of aiRequestWindows) {
    const recent = timestamps.filter(timestamp => now - timestamp < 60000);
    if (recent.length) aiRequestWindows.set(ip, recent);
    else aiRequestWindows.delete(ip);
  }
}).unref();

app.use((req, res, next) => {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 100);
  // Bound memory when a flood uses many rotating source addresses.
  if (!rateHits.has(ip) && rateHits.size >= 10000) {
    return res.status(503).json({
      success: false,
      error: 'Sunucu yoğun; lütfen kısa süre sonra tekrar deneyin.'
    });
  }
  const count = (rateHits.get(ip) || 0) + 1;
  rateHits.set(ip, count);

  if (count > 180) {
    return res.status(429).json({
      success: false,
      error: 'Çok fazla istek; bir dakika sonra tekrar deneyin.'
    });
  }

  next();
});

function createStatsOnlyAnalysis(matchId, statistics, updatedAt = now(), statisticsStale = false) {
  const unavailable = {
    available: false,
    reason: 'Bu maçın dakikası PitchAPI ile doğrulanmadı; OLUR/OLMAZ tahmini üretilmiyor.'
  };
  const closedMarkets = {
    total: unavailable,
    home: unavailable,
    away: unavailable
  };
  return {
    matchId,
    currentHalf: 0,
    firstHalf: closedMarkets,
    secondHalf: closedMarkets,
    remainingMatch: unavailable,
    statistics: statistics || {},
    statisticsStale,
    dataFreshness: statisticsStale ? 'backup_statistics_stale' : 'backup_statistics_only',
    updatedAt,
    modelNotice: 'Yedek sağlayıcı istatistikleri yalnızca bilgi amaçlı gösterilir. Doğrulanmış maç saati olmadan tahmin veya kalibrasyon kaydı oluşturulmaz.'
  };
}

function analysisForMatch(match, analysis, currentTime = Date.now(), activeLiveCount = 1) {
  if ((!analysis || !isLive(match)) && !hasScoreClockContradiction(match)) return analysis || null;

  const updatedAt = Date.parse(analysis?.updatedAt || '');
  const ageMs = Number.isFinite(updatedAt) ? Math.max(0, currentTime - updatedAt) : Infinity;
  const unavailable = {
    available: false,
    reason: 'Canlı veri güncel değil; güvenilir tahmin için yeni istatistik bekleniyor.'
  };
  const closedMarkets = {
    total: unavailable,
    home: unavailable,
    away: unavailable
  };

  if (hasScoreClockContradiction(match)) {
    return {
      ...(analysis || {}),
      matchId: match.id,
      currentHalf: 0,
      firstHalf: closedMarkets,
      secondHalf: closedMarkets,
      remainingMatch: unavailable,
      statistics: analysis?.statistics || {},
      dataFreshness: 'clock_unverified',
      modelNotice: 'Skor mevcut ancak maç dakikası 0 görünüyor. Saat doğrulanana kadar OLUR/OLMAZ tahmini üretilmez.'
    };
  }

  // A backup-only fixture has no verified PitchAPI clock. Its provider may
  // contribute clearly-labelled raw match statistics, but must never drive
  // minute-sensitive OLUR/OLMAZ markets or prediction snapshots.
  if (match.backupOnly === true) {
    // Show backup-provider statistics as stale for a bounded 30-minute window.
    // They remain informational only; prediction markets stay unavailable.
    const statisticsRetained = match.providerStale !== true && ageMs <= 30 * 60 * 1000;
    const statisticsFresh = statisticsRetained &&
      ageMs <= 5 * 60 * 1000 &&
      analysis?.statisticsStale !== true;
    return {
      ...analysis,
      firstHalf: closedMarkets,
      secondHalf: closedMarkets,
      remainingMatch: unavailable,
      statistics: statisticsRetained ? (analysis.statistics || {}) : {},
      statisticsStale: !statisticsFresh,
      dataFreshness: statisticsFresh
        ? 'backup_statistics_only'
        : statisticsRetained ? 'backup_statistics_stale' : 'provider_stale',
      dataFreshnessAgeMs: Number.isFinite(ageMs) ? ageMs : null
    };
  }

  const staleAfterMs = Math.max(120000, livePollInterval(activeLiveCount) * 2);
  if (match.providerStale !== true && ageMs <= staleAfterMs) return analysis;

  return {
    ...analysis,
    firstHalf: closedMarkets,
    secondHalf: closedMarkets,
    remainingMatch: unavailable,
    statistics: {},
    statisticsStale: true,
    dataFreshness: 'provider_stale',
    dataFreshnessAgeMs: Number.isFinite(ageMs) ? ageMs : null
  };
}

function matchView(m) {
  const currentTime = Date.now();
  const activeLiveCount = [...matches.values()].filter(isLive).length;
  const view = applyEstimatedClock(m, currentTime);
  return {
    ...view,
    analysis: analysisForMatch(m, analyses.get(m.id), currentTime, activeLiveCount),
    preMatchAnalysis: preMatchAnalyses.get(m.id) || null
  };
}

function hasUsableMarkets(analysis) {
  return Boolean(
    analysis?.firstHalf?.total?.available ||
    analysis?.firstHalf?.home?.available ||
    analysis?.firstHalf?.away?.available ||
    analysis?.secondHalf?.total?.available ||
    analysis?.secondHalf?.home?.available ||
    analysis?.secondHalf?.away?.available ||
    analysis?.remainingMatch?.available
  );
}

const API_FOOTBALL_STATUS_PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>API-Football Durum Kontrolü</title>
<style>
*{box-sizing:border-box}body{font-family:system-ui,sans-serif;max-width:560px;margin:32px auto;padding:16px;background:#101820;color:#f2f7f4}
main{background:#1b2933;border:1px solid #34434c;border-radius:14px;padding:20px}
h1{font-size:22px;margin:0 0 8px}p{color:#a8b4be;line-height:1.5}
label{display:block;margin:18px 0 7px;font-weight:600}
input{width:100%;padding:13px;border-radius:9px;border:1px solid #52616a;background:#101820;color:#fff;font-size:16px}
button{width:100%;margin-top:12px;padding:13px;border:0;border-radius:9px;background:#16c784;color:#07150f;font-weight:700;font-size:16px}
button:disabled{opacity:.6}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#101820;border-radius:9px;padding:12px;color:#dce9e2;min-height:50px}
.small{font-size:12px}
</style>
</head>
<body><main>
<h1>API-Football durum kontrolü</h1>
<p>Render üzerindeki abonelik ve günlük istek limitini kontrol eder. Bu sayfa tahmin motorunu değiştirmez.</p>
<form id="check">
<label for="key">Render ADMIN_KEY</label>
<input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>
<button id="submit" type="submit">Durumu kontrol et</button>
</form>
<p id="message" role="status"></p>
<pre id="result" aria-live="polite">Kontrol bekleniyor.</pre>
<p class="small">Anahtar bu sayfada saklanmaz. Kontrol bitince giriş alanı temizlenir. Anahtarı kimseyle paylaşma.</p>
</main>
<script>
const form=document.getElementById('check');
const keyInput=document.getElementById('key');
const button=document.getElementById('submit');
const message=document.getElementById('message');
const result=document.getElementById('result');
form.addEventListener('submit',async event=>{
 event.preventDefault();
 const key=keyInput.value.trim();
 if(!key){message.textContent='ADMIN_KEY girmen gerekiyor.';return;}
 button.disabled=true;message.textContent='Kontrol ediliyor…';result.textContent='';
 try{
  const response=await fetch('/admin/providers/apifootball/status',{method:'GET',headers:{'x-api-key':key,'accept':'application/json'},cache:'no-store',credentials:'same-origin'});
  const body=await response.json().catch(()=>({success:false,error:'Sunucu JSON yanıtı vermedi.'}));
  result.textContent=JSON.stringify(body,null,2);
  message.textContent=response.ok?'Kontrol tamamlandı.':'Kontrol başarısız: HTTP '+response.status;
 }catch(error){message.textContent='Bağlantı kurulamadı. İnternetini kontrol edip tekrar dene.';}
 finally{keyInput.value='';button.disabled=false;}
});
</script>
</body></html>`;

app.get('/admin/providers/apifootball', (req, res) => {
  res.type('html').send(API_FOOTBALL_STATUS_PAGE);
});

app.get('/admin/providers/apifootball/status', requireAdmin, async (req, res) => {
  if (!API_FOOTBALL_KEY) {
    return res.status(503).json({
      success: false,
      provider: 'api-football',
      status: 'missing_key',
      error: 'APIFOOTBALL_API_KEY ayarlanmamış.'
    });
  }

  const safeErrorSummary = (errors) => {
    if (!errors || (Array.isArray(errors) && errors.length === 0)) return [];
    const entries = Array.isArray(errors)
      ? errors.map((value, index) => [String(index), value])
      : typeof errors === 'object'
        ? Object.entries(errors)
        : [['provider', errors]];
    return entries.slice(0, 8).map(([key, value]) => {
      let message = typeof value === 'string' ? value
        : value == null ? String(value)
        : typeof value === 'number' || typeof value === 'boolean' ? String(value)
        : '[structured value omitted]';
      message = message
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email redacted]')
        .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token redacted]')
        .slice(0, 240);
      return { key: String(key).slice(0, 80), message };
    });
  };

  const safeShape = (payload) => {
    const topLevelKeys = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? Object.keys(payload).slice(0, 30)
      : [];
    const data = payload && typeof payload === 'object' ? payload.response : null;
    const responseKeys = data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data).slice(0, 20)
      : [];
    return {
      topLevelKeys,
      responseType: Array.isArray(data) ? 'array' : data === null ? 'null' : typeof data,
      responseKeys,
      get: typeof payload?.get === 'string' ? payload.get.slice(0, 80) : null,
      results: Number.isFinite(Number(payload?.results)) ? Number(payload.results) : null,
      errors: safeErrorSummary(payload?.errors)
    };
  };

  try {
    const response = await fetch('https://v3.football.api-sports.io/status', {
      method: 'GET',
      headers: { 'x-apisports-key': API_FOOTBALL_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    const payload = await response.json().catch(() => null);
    const diagnostics = safeShape(payload);

    if (!response.ok) {
      return res.status(502).json({
        success: false,
        provider: 'api-football',
        status: 'upstream_error',
        upstreamStatus: response.status,
        diagnostics
      });
    }

    const data = payload && typeof payload === 'object' ? payload.response : null;
    const subscription = data && typeof data === 'object' && !Array.isArray(data)
      ? data.subscription : null;
    const requests = data && typeof data === 'object' && !Array.isArray(data)
      ? data.requests : null;
    if (!subscription || !requests) {
      return res.status(502).json({
        success: false,
        provider: 'api-football',
        status: diagnostics.errors.length ? 'provider_error' : 'unexpected_response',
        message: diagnostics.errors.length
          ? 'API-Football bir hata bildirdi; güvenli yanıt özeti aşağıdadır.'
          : 'Sağlayıcı yanıtında abonelik veya istek bilgisi bulunamadı.',
        diagnostics
      });
    }

    return res.json({
      success: true,
      provider: 'api-football',
      status: 'checked',
      checkedAt: new Date().toISOString(),
      subscription: {
        plan: subscription.plan || null,
        end: subscription.end || null,
        active: subscription.active === true
      },
      requests: {
        current: Number.isFinite(Number(requests.current)) ? Number(requests.current) : null,
        limit: Number.isFinite(Number(requests.limit_day ?? requests.limit))
          ? Number(requests.limit_day ?? requests.limit)
          : null
      }
    });
  } catch (error) {
    return res.status(502).json({
      success: false,
      provider: 'api-football',
      status: 'request_failed',
      error: error.name === 'TimeoutError' || error.name === 'AbortError'
        ? 'API-Football status isteği zaman aşımına uğradı.'
        : 'API-Football status isteği başarısız oldu.'
    });
  }
});

app.get('/api/historical/openfootball', async (req, res) => {
  try {
    const league = String(req.query.league || 'tr.1').trim();
    const season = String(req.query.season || '2025-26').trim();
    const result = await loadOpenFootballMatches({ league, season });
    return res.json({
      success: true,
      provider: 'openfootball',
      license: 'CC0-1.0',
      purpose: 'historical_results_only',
      predictionEngineConnected: false,
      liveData: false,
      league,
      season,
      count: result.matches.length,
      cached: result.cached,
      fetchedAt: result.fetchedAt,
      matches: result.matches
    });
  } catch (error) {
    const status = Number(error.statusCode) || 502;
    return res.status(status).json({
      success: false,
      provider: 'openfootball',
      error: error.message || 'OpenFootball verisi alınamadı.'
    });
  }
});

app.get('/health', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  const usable = liveList.filter(m =>
    hasUsableMarkets(analysisForMatch(m, analyses.get(m.id), Date.now(), liveList.length))
  );

  const liveRefreshOld =
    liveList.length > 0 &&
    (!state.liveAt ||
      Date.now() - Date.parse(state.liveAt) > 5 * LIVE_MS);

  // Read-only diagnostics: explain why each live fixture does or does not
  // expose a usable market. This does not alter analysis or prediction gates.
  const livePredictionDiagnostics = liveList.map(match => {
    const rawAnalysis = analyses.get(match.id) || null;
    const analysis = analysisForMatch(match, rawAnalysis, Date.now(), liveList.length);
    const statistics = analysis?.statistics || {};
    const metricValue = metric => {
      const direct = statistics[metric];
      const home = statistics[metric + 'Home'];
      const away = statistics[metric + 'Away'];
      return direct != null
        ? direct
        : home != null && away != null
          ? Number(home) + Number(away)
          : null;
    };
    const weighted = buildWeightedSignal(modelMetricValues(statistics, match));
    const presentMetrics = weighted.availableMetrics;
    const coverage = Math.round(weighted.coverage * 100);
    const updatedAtMs = Date.parse(analysis?.updatedAt || '');
    const ageMs = Number.isFinite(updatedAtMs)
      ? Math.max(0, Date.now() - updatedAtMs)
      : null;
    const marketType = analysis?.currentHalf === 1
      ? 'first_half_total'
      : analysis?.currentHalf === 2
        ? 'second_half_total'
        : 'remaining_match';
    const market = analysis?.currentHalf === 1
      ? analysis?.firstHalf?.total
      : analysis?.currentHalf === 2
        ? analysis?.secondHalf?.total
        : analysis?.remainingMatch;
    const anyUsableMarket = hasUsableMarkets(analysis);
    const selectedMarketUsable = market?.available === true;
    let blocker = 'market_unavailable_other';
    if (!analysis) blocker = 'analysis_missing';
    else if (match.backupOnly === true) blocker = 'backup_only_clock_unverified';
    else if (analysis.dataFreshness === 'clock_unverified') blocker = 'clock_unverified';
    else if (analysis.statisticsStale === true || analysis.dataFreshness === 'provider_stale') blocker = 'statistics_stale';
    else if (coverage < 75) blocker = 'weighted_coverage_below_75';
    else if (analysis.currentHalf === 2 && analysis.predictionDiagnostics?.halftimeStatsAvailable !== true) blocker = 'second_half_baseline_or_stats_missing';
    else if (selectedMarketUsable) blocker = 'usable_market';
    return {
      id: match.id,
      home: match.home,
      away: match.away,
      provider: match.provider || null,
      backupOnly: match.backupOnly === true,
      providerStale: match.providerStale === true,
      minute: match.minute ?? null,
      currentHalf: analysis?.currentHalf ?? null,
      lastProviderCheckAt: match.lastProviderCheckAt || null,
      analysisUpdatedAt: analysis?.updatedAt || null,
      statisticsAgeMs: ageMs,
      dataFreshness: analysis?.dataFreshness || 'no_analysis',
      statisticsStale: analysis?.statisticsStale === true,
      statisticsFields: Object.keys(statistics),
      presentMetrics,
      weightedCoveragePercent: coverage,
      xgPresent: metricValue('xg') != null,
      redistributedForMissingXg: weighted.redistributedForMissingXg,
      effectiveWeights: weighted.effectiveWeights,
      halftimeBaselineAvailable: analysis?.predictionDiagnostics?.halftimeBaselineAvailable === true,
      halftimeStatsAvailable: analysis?.predictionDiagnostics?.halftimeStatsAvailable === true,
      marketType,
      anyUsableMarket,
      usableMarket: selectedMarketUsable,
      xgValue: metricValue('xg'),
      blocker,
      marketUnavailableReason: market?.reason || null
    };
  });

  res.json({
    success: true,
    status: state.apiError || liveRefreshOld
      ? 'degraded'
      : 'healthy',
    build_id: BUILD_ID,
    build_sha: process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || null,
    uptime: Math.round(process.uptime()),
    match_count: list.length,
    live_count: liveList.length,
    live_discovery: {
      candidate_count: [...matches.values()].filter(isCandidate).length,
      scheduled_candidates: [...matches.values()].filter(m => isCandidate(m) && !isLive(m)).length,
      live_candidates: [...matches.values()].filter(isLive).length,
      recently_checked: [...matches.values()].filter(m => m.lastProviderCheckAt && Date.now() - Date.parse(m.lastProviderCheckAt) < 5 * 60 * 1000).length,
      sample: [...matches.values()].filter(isCandidate).slice(0, 12).map(m => ({
        id: m.id,
        home: m.home,
        away: m.away,
        status: m.status,
        live: m.live,
        minute: m.minute,
        kickoff: m.kickoff,
        lastProviderCheckAt: m.lastProviderCheckAt || null,
        lastProviderStatus: m.lastProviderStatus || null,
        lastProviderLive: m.lastProviderLive ?? null,
        lastProviderMinute: m.lastProviderMinute ?? null,
        providerStale: m.providerStale === true
      }))
    },
    analyzed_count: analyses.size,
    usable_prediction_count: usable.length,
    live_prediction_diagnostics: livePredictionDiagnostics,
    // Read-only provider-pipeline summary: separates live SSE snapshots from /stats cache.
    pitchapi_live_pipeline: (() => {
      const rows = liveList.map(match => {
        const providerId = verifiedPitchApiMatchId(match);
        const stream = pitchLiveStreams.get(String(match.id));
        const cache = providerId ? pitchApiStatsCache.get(String(providerId)) : null;
        const snapshot = stream?.lastSnapshot || null;
        return {
          home: match.home,
          away: match.away,
          minute: match.minute,
          provider: match.provider || null,
          pitchapi_id_verified: Boolean(providerId),
          stream_connected: Boolean(stream?.connected),
          stream_age_since_event_ms: stream?.lastEventAt ? Math.max(0, Date.now() - stream.lastEventAt) : null,
          live_snapshot_present: Boolean(snapshot),
          live_snapshot_recognized: snapshot ? hasRecognizedPitchStats(snapshot, match) : false,
          live_snapshot_sufficient: snapshot ? hasSufficientPitchStats(snapshot, match, currentHalf(match, true)) : false,
          stats_cache_present: Boolean(cache),
          stats_cache_age_ms: cache ? Math.max(0, Date.now() - cache.at) : null,
          stats_cache_recognized: Boolean(cache?.recognized),
          stats_cache_sufficient: cache ? hasSufficientPitchStats(cache.data, match, currentHalf(match, true)) : false
        };
      });
      return {
        live_match_count: rows.length,
        verified_pitchapi_id_count: rows.filter(row => row.pitchapi_id_verified).length,
        stream_connected_count: rows.filter(row => row.stream_connected).length,
        live_snapshot_count: rows.filter(row => row.live_snapshot_present).length,
        recognized_live_snapshot_count: rows.filter(row => row.live_snapshot_recognized).length,
        sufficient_live_snapshot_count: rows.filter(row => row.live_snapshot_sufficient).length,
        stats_cache_count: rows.filter(row => row.stats_cache_present).length,
        recognized_stats_cache_count: rows.filter(row => row.stats_cache_recognized).length,
        sufficient_stats_cache_count: rows.filter(row => row.stats_cache_sufficient).length,
        matches: rows.slice(0, 12)
      };
    })(),
    prediction_history_count: predictionHistory.length,
    completed_count: completed.size,
    completed_statistics_count: resultHistory.filter(row => row.statistics && Object.keys(row.statistics).length > 0).length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    api_paused_seconds: Math.max(
      0,
      Math.ceil((state.pausedUntil - Date.now()) / 1000)
    ),
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    pitchapi_fixture_matching: providerStatus.pitchFixtureMatching,
    pitchapi_requests_today: pitchApiCallsToday,
    pitchapi_sse_active_streams: pitchLiveStreams.size,
    pitchapi_sse_connected_streams: [...pitchLiveStreams.values()].filter(stream => stream.connected).length,
    pitchapi_daily_safe_target: 13500,
    pitchapi_daily_rate_ceiling_estimate: 12343,
    pitchapi_live_requests_per_minute: LIVE_REQUESTS_PER_MINUTE,
    pitchapi_request_gap_ms: REQUEST_GAP_MS,
    pitchapi_shot_xg: {
      ...pitchApiShotXgDiagnostics,
      missingIdentityMatchIds: undefined,
      missingIdentityMatchesTracked: pitchApiShotXgDiagnostics.missingIdentityMatchIds.size,
      missingIdentityTrackingLimit: MAX_TRACKED_MISSING_SHOT_XG_IDENTITIES
    },
    providers: {
      pitchapi: API_KEY ? 'configured' : 'missing_key',
      goal_api: providerStatus.goal,
      sportapi: providerStatus.sportapi,
      goal_api_stats: providerStatus.goalStats || 'not_checked',
      goal_api_stats_error: providerStatus.goalStatsError || null,
      sportapi_stats: providerStatus.sportapiStats || 'not_checked',
      sportapi_stats_calls_today: sportApiStatsCalls,
      goal_api_stats_calls_today: goalApiStatsCalls
    },
    // Safe, payload-free GOAL statistics diagnostics are exposed through
    // /health so fixture availability can be distinguished from parser errors.
    // Only field names and counters are returned; provider payloads and IDs
    // remain private and no prediction/data-quality gates are changed.
    goal_api_stats_diagnostics: {
      attempts: goalApiStatsDiagnostics.attempts,
      successes: goalApiStatsDiagnostics.successes,
      empty_responses: goalApiStatsDiagnostics.emptyResponses,
      errors: goalApiStatsDiagnostics.errors,
      calls_today: goalApiStatsCalls,
      daily_cap: 150,
      last_attempt_at: goalApiStatsDiagnostics.lastAttemptAt,
      last_success_at: goalApiStatsDiagnostics.lastSuccessAt,
      last_status: goalApiStatsDiagnostics.lastStatus,
      last_http_status: goalApiStatsDiagnostics.lastHttpStatus,
      last_stat_count: goalApiStatsDiagnostics.lastStatCount,
      last_response_keys: goalApiStatsDiagnostics.lastResponseKeys,
      last_data_type: goalApiStatsDiagnostics.lastDataType,
      last_data_keys: goalApiStatsDiagnostics.lastDataKeys,
      last_array_length: goalApiStatsDiagnostics.lastArrayLength,
      last_first_item_keys: goalApiStatsDiagnostics.lastFirstItemKeys
    },
    persistence: persistenceMode(),
    notifications: env.FIREBASE_SERVICE_ACCOUNT_JSON
      ? 'FCM_HTTP_V1_configured'
      : 'FCM_tokens_registered_but_sending_not_configured',
    notification_device_count: notificationTokens.size,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});


app.get('/health/pitchapi', requireAdmin, (req, res) => {
  const liveList = [...matches.values()].filter(isLive);
  const rows = liveList
    .filter(match => match.provider === 'pitchapi' || match.providerMatchIds?.pitchapi)
    .map(match => {
      const providerId = verifiedPitchApiMatchId(match);
      const stream = pitchLiveStreams.get(String(match.id));
      const cache = providerId ? pitchApiStatsCache.get(String(providerId)) : null;
      const snapshot = stream?.lastSnapshot || null;
      const metricKeysFor = data => {
        if (!data) return [];
        const parsed = {};
        extractStats(data, parsed, '', 0, match);
        return Object.keys(parsed).sort();
      };
      // Report provider field names only (never values or raw payloads). This
      // separates "provider did not send it" from "our stat normalizer missed it".
      const isSensitiveProviderKey = key => /token|api[_-]?key|secret|authorization|password|credential|cookie/i.test(String(key));
      const rawTopLevelKeysFor = data => data && typeof data === 'object' && !Array.isArray(data)
        ? Object.keys(data).filter(key => !isSensitiveProviderKey(key)).sort().slice(0, 80)
        : [];
      const rawStatItemKeysFor = data => {
        if (!data || typeof data !== 'object') return [];
        // Provider payloads may wrap statistics in additional envelope objects.
        // Walk a bounded number of nodes/depths and expose field names only.
        const keys = new Set();
        const stack = [{ value: data, depth: 0 }];
        const seen = new WeakSet();
        let visited = 0;
        while (stack.length && visited < 500 && keys.size < 100) {
          const current = stack.pop();
          const value = current?.value;
          if (!value || typeof value !== 'object' || seen.has(value)) continue;
          seen.add(value);
          visited += 1;
          if (Array.isArray(value)) {
            if (current.depth < 8) {
              for (const item of value.slice(0, 100)) {
                if (item && typeof item === 'object') {
                  stack.push({ value: item, depth: current.depth + 1 });
                }
              }
            }
            continue;
          }
          for (const [key, child] of Object.entries(value)) {
            if (isSensitiveProviderKey(key)) continue;
            keys.add(key);
            if (keys.size >= 100) break;
            if (child && typeof child === 'object' && current.depth < 8) {
              stack.push({ value: child, depth: current.depth + 1 });
            }
          }
        }
        return [...keys].sort().slice(0, 100);
      };
      return {
        home: match.home,
        away: match.away,
        minute: match.minute ?? null,
        pitchapi_id_verified: Boolean(providerId),
        stream_connected: Boolean(stream?.connected),
        stream_age_since_event_ms: stream?.lastEventAt
          ? Math.max(0, Date.now() - stream.lastEventAt) : null,
        live_snapshot_present: Boolean(snapshot),
        live_snapshot_recognized: snapshot ? hasRecognizedPitchStats(snapshot, match) : false,
        live_snapshot_sufficient: snapshot
          ? hasSufficientPitchStats(snapshot, match, currentHalf(match, true)) : false,
        live_snapshot_metric_keys: metricKeysFor(snapshot),
        live_snapshot_provider_raw_top_level_keys: rawTopLevelKeysFor(snapshot),
        live_snapshot_provider_raw_stat_item_keys: rawStatItemKeysFor(snapshot),
        live_snapshot_provider_stat_types: recognizedRawStatTypes(snapshot),
        stats_cache_present: Boolean(cache),
        stats_cache_age_ms: cache ? Math.max(0, Date.now() - cache.at) : null,
        stats_cache_recognized: Boolean(cache?.recognized),
        stats_cache_sufficient: cache
          ? hasSufficientPitchStats(cache.data, match, currentHalf(match, true)) : false,
        stats_cache_metric_keys: metricKeysFor(cache?.data),
        stats_cache_provider_raw_top_level_keys: rawTopLevelKeysFor(cache?.data),
        stats_cache_provider_raw_stat_item_keys: rawStatItemKeysFor(cache?.data),
        stats_cache_provider_stat_types: recognizedRawStatTypes(cache?.data)
      };
    });
  res.json({
    success: true,
    build_id: BUILD_ID,
    build_sha: process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || null,
    live_match_count: liveList.length,
    pitchapi_live_match_count: rows.length,
    verified_pitchapi_id_count: rows.filter(row => row.pitchapi_id_verified).length,
    stream_connected_count: rows.filter(row => row.stream_connected).length,
    live_snapshot_count: rows.filter(row => row.live_snapshot_present).length,
    recognized_live_snapshot_count: rows.filter(row => row.live_snapshot_recognized).length,
    sufficient_live_snapshot_count: rows.filter(row => row.live_snapshot_sufficient).length,
    stats_cache_count: rows.filter(row => row.stats_cache_present).length,
    recognized_stats_cache_count: rows.filter(row => row.stats_cache_recognized).length,
    sufficient_stats_cache_count: rows.filter(row => row.stats_cache_sufficient).length,
    matches: rows.slice(0, 12)
  });
});

app.get('/api/matches', (req, res) => {
  const list = [...matches.values()].sort(
    (a, b) => (startOf(a) || 0) - (startOf(b) || 0)
  );

  res.json({
    success: true,
    total: list.length,
    live: list.filter(isLive).length,
    matches: list.map(matchView)
  });
});

function dateInTimeZone(value, timeZone = 'Europe/Istanbul') {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || '';
    return part('year') + '-' + part('month') + '-' + part('day');
  } catch {
    return null;
  }
}

app.get('/api/matches/today', (req, res) => {
  // The daily list follows Türkiye local midnight by default. Clients may
  // override the timezone explicitly using a valid IANA timezone.
  let timeZone = String(req.query.tz || 'Europe/Istanbul');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  } catch {
    timeZone = 'Europe/Istanbul';
  }

  const localDate = value => dateInTimeZone(value, timeZone);
  const today = localDate(Date.now());

  // A live match must never disappear from the live feed just because its
  // kickoff timestamp falls on a different local calendar date (UTC/local
  // midnight offsets and provider date corrections can cause this).
  // Keep every currently live fixture visible until its status is confirmed
  // finished; apply the local-day filter only to non-live fixtures.
  const activeToday = [...matches.values()].filter(
    m => isLive(m) || !m.kickoff || localDate(m.kickoff) === today
  ).map(matchView);

  // Completed matches are persisted in goal_radar_results and restored into
  // resultHistory on startup. Use finished_at (not kickoff) for the daily
  // results tab so matches ending after midnight are assigned to the day
  // they actually finished. Historical rows remain stored for later review.
  const completedToday = resultHistory
    .filter(result => localDate(result.finishedAt) === today)
    .map(result => ({
      id: String(result.matchId),
      home: result.home,
      away: result.away,
      league: result.league || '',
      homeScore: result.homeScore,
      awayScore: result.awayScore,
      status: result.status || 'FT',
      live: false,
      minute: 0,
      kickoff: null,
      finishedAt: result.finishedAt,
      statistics: result.statistics || null,
      analysis: result.statistics ? { statistics: result.statistics } : null
    }));

  const byId = new Map();
  for (const match of [...activeToday, ...completedToday]) {
    byId.set(String(match.id), match);
  }
  const list = [...byId.values()].sort(
    (a, b) => Date.parse(a.kickoff || a.finishedAt || 0) -
      Date.parse(b.kickoff || b.finishedAt || 0)
  );

  res.json({
    success: true,
    total: list.length,
    live: list.filter(m => m.live).length,
    completed: list.filter(match => completedToday.some(result => String(result.id) === String(match.id))).length,
    time_zone: timeZone,
    local_date: today,
    matches: list
  });
});

app.get('/api/analysis', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .map(matchView);

  const analyzed = list.filter(m => hasUsableMarkets(m.analysis)).length;

  res.json({
    success: true,
    total: list.length,
    live_total: list.length,
    analyzed_total: analyzed,
    updated_at: state.liveAt,
    matches: list
  });
});

// Canlı maçlar: parametreli /api/matches/:id rotasından ÖNCE tanımlanmalı.
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

app.get('/api/matches/:id', (req, res) => {
  const m = matches.get(req.params.id);

  if (!m) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  res.json({
    success: true,
    match: matchView(m)
  });
});

app.get('/api/completed', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  const list = [...completed.values()].slice(-limit).reverse();

  res.json({
    success: true,
    total: completed.size,
    matches: list
  });
});

app.get('/api/history', (req, res) => {
  const limit = Math.min(
    500,
    Math.max(1, Number(req.query.limit) || 100)
  );

  res.json({
    success: true,
    persistence: persistenceMode(),
    predictions: predictionHistory.slice(-limit).reverse(),
    results: resultHistory.slice(-limit).reverse()
  });
});

app.get('/api/calibration', (req, res) => {
  res.json({ success: true, calibration: calibrationSummary() });
});

app.get('/api/performance', (req, res) => {
  res.json({ success: true, ...performanceSummary() });
});

// Gol Radar ücretsiz, kural tabanlı uygulama ve futbol yardımcısı.
// Bu mod OpenAI API çağrısı yapmaz; maç tahmini veya yeni olasılık üretmez.
function localAiReply(message, match, analysis) {
  const question = String(message || '').toLocaleLowerCase('tr-TR');
  const has = (...terms) => terms.some(term => question.includes(term));

  if (/^(selam|merhaba|slm|hello|hi|hey|günaydın|iyi akşamlar|iyi günler)[!.\s]*$/i.test(question)) {
    return 'Merhaba! ⚽ Ben Gol Radar yardımcı asistanıyım. Uygulamanın kullanımı, karşılaştığın hatalar ve genel futbol bilgileri konusunda yardımcı olabilirim.';
  }

  if (has('bahis', 'kupon', 'oran ver', 'kesin sonuç', 'kim kazanır', 'maç sonucu tahmin', 'skor tahmin', 'kaç gol olur')) {
    return 'Maç sonucu, skor veya gelecekteki gol için tahmin üretmiyorum ve bahis tavsiyesi vermiyorum. Gol Radar’da sunulan mevcut istatistikleri ve modelin zaten hesapladığı OLUR/OLMAZ değerlerinin ne anlama geldiğini açıklayabilirim.';
  }

  if (has('uygulama açıl', 'açılmıyor', 'çök', 'kapanıyor', 'donuyor', 'takılıyor', 'yüklenmiyor')) {
    return 'Uygulama açılmıyor veya donuyorsa şu sırayla dene: 1) İnternet bağlantını kontrol et. 2) Gol Radar’ı tamamen kapatıp yeniden aç. 3) Uygulamanın en güncel sürümünü kullandığını kontrol et. 4) Sorun sürerse hangi ekranda ve hangi işlemi yaparken olduğunu, varsa hata mesajıyla birlikte bildir.';
  }
  if (has('bildirim', 'bildirim gelmiyor', 'push')) {
    return 'Bildirim gelmiyorsa Android Ayarlar > Uygulamalar > Gol Radar > Bildirimler bölümünde bildirim iznini kontrol et. Pil tasarrufu veya arka plan kısıtlamalarının uygulamayı durdurmadığından emin ol. Uygulamadaki bildirim ayarlarını da kontrol et.';
  }
  if (has('canlı', 'canli', 'maç görünm', 'mac gorunm', 'maç list', 'fikstür', 'fikstur', 'veri bekleniyor')) {
    return 'Canlı maçlar ve fikstür, sunucudan gelen sağlayıcı verilerine bağlıdır. Listeyi yenileyip birkaç saniye bekle. Bir maçta “Veri bekleniyor” yazıyorsa o maçın istatistikleri henüz sağlayıcıdan gelmemiş olabilir; veri yokken yüzde üretmek doğru değildir.';
  }
  // A selected match takes precedence: explain its real data before generic OLUR/OLMAZ help.
  if (!match && has('olur/olmaz', 'olur olmaz', 'gol olur', 'gol olmaz', 'yüzde', 'olasılık', 'olasılık')) {
    return 'OLUR/OLMAZ değerleri Gol Radar’ın istatistik tabanlı motoru tarafından hesaplanır; bu yardımcı yeni tahmin veya yüzde üretmez. Ekranda mevcut bir değer varsa onu açıklayabilirim. “Veri bekleniyor” görünüyorsa gerekli maç istatistikleri henüz yeterli değildir.';
  }
  if (has('hesap', 'şifre', 'giriş', 'giris', 'üyelik', 'uyelik', 'profil')) {
    return 'Giriş, profil veya hesapla ilgili sorunlarda uygulamayı güncel tutup bağlantını kontrol et. Hata devam ederse hangi adımda kaldığını ve ekranda çıkan mesajı yaz; kişisel şifreni veya doğrulama kodunu paylaşma.';
  }
  if (has('teşekkür', 'tesekkur', 'sağ ol', 'sag ol')) {
    return 'Rica ederim! ⚽ Gol Radar ile ilgili başka bir sorun olursa yardımcı olmaya çalışırım.';
  }

  if (!has('futbol', 'maç', 'mac', 'gol', 'ofsayt', 'korner', 'penaltı', 'penalti', 'kart', 'lig', 'takım', 'takim', 'şut', 'sut', 'xg', 'istatistik', 'gol radar', 'uygulama', 'hata', 'sorun', 'bildirim')) {
    return 'Ben yalnızca Gol Radar uygulaması, uygulama sorunları ve genel futbol/spor konularında yardımcı olabilirim. Sorunu veya futbol sorununu biraz daha açık yazarsan yardımcı olayım.';
  }

  if (!match) {
    if (has('ofsayt')) return 'Ofsayt, hücum oyuncusunun takım arkadaşı topa oynadığı anda rakip kale çizgisine toptan ve sondan ikinci rakipten daha yakın olup oyuna aktif şekilde katılması durumunda verilir. Kuralın istisnaları da vardır.';
    if (has('korner')) return 'Korner, topun tamamı savunma yapan takımın oyuncusuna son temas ettikten sonra kale çizgisini geçerse hücum takımı lehine verilir.';
    if (has('penaltı')) return 'Penaltı, savunma yapan takımın kendi ceza alanında doğrudan serbest vuruş gerektiren bir ihlal yapması hâlinde verilir.';
    if (has('xg')) return 'xG (beklenen gol), bir şutun gol olma olasılığını şut konumu ve koşulları gibi verilerle tahmin eden istatistiksel ölçüdür. Tek başına kesin sonuç göstermez.';
    return 'Gol Radar uygulaması, maç ekranları veya genel futbol kuralları hakkında yardımcı olabilirim. Belirli bir uygulama hatası varsa hangi ekranda yaşandığını yaz. Maç verisi soruyorsan ilgili maçı açarak tekrar sor; yalnızca sunucuya ulaşan gerçek verileri açıklayabilirim.';
  }

  const stats = analysis?.statistics || {};
  const half = Number(analysis?.currentHalf || 0);
  const market = half === 1 ? analysis?.firstHalf : half === 2 ? analysis?.secondHalf : null;
  const total = market?.total;
  const home = market?.home;
  const away = market?.away;
  const statLabels = [
    ['Şut', 'shotsHome', 'shotsAway'],
    ['İsabetli şut', 'shotsOnTargetHome', 'shotsOnTargetAway'],
    ['Topa sahip olma', 'possessionHome', 'possessionAway'],
    ['Korner', 'cornersHome', 'cornersAway'],
    ['Tehlikeli atak', 'dangerousAttacksHome', 'dangerousAttacksAway'],
    ['xG', 'xgHome', 'xgAway']
  ];
  const availableStats = statLabels
    .filter(([, h, a]) => stats[h] != null || stats[a] != null)
    .map(([label, h, a]) => label + ': ev ' +
      (stats[h] == null ? '—' : stats[h]) + ' / dep ' +
      (stats[a] == null ? '—' : stats[a]))
    .slice(0, 6);
  const period = half === 1 ? 'İlk yarı' : half === 2 ? 'İkinci yarı' : 'devre arası / maç öncesi';
  const score = String(match.homeScore ?? '-') + '-' + String(match.awayScore ?? '-');
  const lines = [
    'Seçili maçın sunucuya ulaşan verileri:',
    match.home + ' - ' + match.away + ' | ' + score + ' | ' +
      (match.minute ? match.minute + (match.addedMinute ? '+' + match.addedMinute : '') + '’' : match.status || 'Saat bekleniyor'),
    'Aktif dönem: ' + period + '.'
  ];
  if (availableStats.length) lines.push('İstatistikler: ' + availableStats.join('; ') + '.');
  else lines.push('Bu maç için ev/deplasman istatistikleri henüz sunucuya ulaşmadı.');
  if (total?.available) lines.push(period + ' kalan sürede gol olur: %' + total.olur + ' / olmaz: %' + total.olmaz + '. Bunlar mevcut model çıktılarıdır; yeni tahmin değildir.');
  if (home?.available && away?.available) {
    lines.push('Bir gol olursa takım payı: ev sahibi %' + home.olur +
      ', deplasman %' + away.olur + '. Bu yüzdeler toplam gol olasılığı değildir.');
  }
  if (/tahmin|gol|yüzde|istatistik|baskı|xg/.test(question) && !total?.available) {
    lines.push('Gerekli gerçek istatistikler henüz yok; bu nedenle yeni gol yüzdesi üretmiyorum.');
  }
  return lines.join('\n');
}

app.get('/api/ai/health', (req, res) => {
  res.json({
    success: true,
    service: 'gol-radar-backend',
    api_version: 3,
    endpoint: '/api/ai/chat',
    configured: true,
    fallback: true,
    mode: 'local_free',
    model: 'rule-based-local'
  });
});

app.post('/api/ai/chat', (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) {
    return res.status(400).json({ success: false, error: 'Lütfen bir mesaj yaz.' });
  }
  if (message.length > 4000) {
    return res.status(413).json({ success: false, error: 'Mesaj izin verilen sınırı aşıyor.' });
  }

  const aiNow = Date.now();
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown').slice(0, 100);
  const aiWindow = aiRequestWindows.get(ip) || [];
  const recentAiRequests = aiWindow.filter(time => aiNow - time < 60000);
  if (recentAiRequests.length >= 60) {
    return res.status(429).json({
      success: false,
      error: 'Kısa süreli mesaj sınırına ulaşıldı. Bir dakika sonra tekrar dene.'
    });
  }
  recentAiRequests.push(aiNow);
  aiRequestWindows.set(ip, recentAiRequests);

  const requestedMatchId = String(req.body?.matchId || '').trim();
  const selectedMatch = requestedMatchId ? matches.get(requestedMatchId) : null;
  const selectedAnalysis = requestedMatchId ? analyses.get(requestedMatchId) : null;

  return res.json({
    success: true,
    mode: 'local_free',
    answer: localAiReply(message, selectedMatch, selectedAnalysis),
    notice: 'Ücretsiz yerel yardımcı etkin; harici API kullanılmıyor.'
  });
});

app.post('/api/support', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const subject = String(req.body?.subject || '').trim();
  const message = String(req.body?.message || '').trim();
  const matchId = String(req.body?.matchId || '').trim() || null;

  if (!name || !email || !subject || !message) {
    return res.status(400).json({
      success: false,
      error: 'Ad, e-posta, konu ve mesaj zorunludur.'
    });
  }
  if (!/^[A-Za-z0-9+_.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email)) {
    return res.status(400).json({
      success: false,
      error: 'Geçerli bir e-posta adresi girin.'
    });
  }
  if (name.length > 120 || email.length > 254 ||
      subject.length > 180 || message.length > 10000 ||
      (matchId && matchId.length > 128)) {
    return res.status(413).json({
      success: false,
      error: 'Destek talebi izin verilen uzunluğu aşıyor.'
    });
  }
  if (!supabaseReady) {
    return res.status(503).json({
      success: false,
      error: 'Destek sistemi henüz hazır değil. Kalıcı veritabanı bağlantısını kontrol edin.'
    });
  }

  const ticketId = crypto.randomUUID();
  try {
    await supabaseRequest('goal_radar_support_tickets', {
      method: 'POST',
      body: [{
        id: ticketId,
        name,
        email,
        subject,
        message,
        match_id: matchId,
        status: 'open',
        created_at: now()
      }],
      prefer: 'return=minimal'
    });
    return res.status(201).json({
      success: true,
      ticketId,
      message: 'Destek talebiniz alındı.'
    });
  } catch (error) {
    console.error('Destek talebi kaydedilemedi:', error.message);
    return res.status(502).json({
      success: false,
      error: 'Destek talebi şu anda kaydedilemedi.'
    });
  }
});

app.post('/api/notifications/register', (req, res) => {
  const token = String(req.body?.token || '').trim();

  if (!token || token.length < 40 || token.length > 4096) {
    return res.status(400).json({
      success: false,
      error: 'Geçersiz Firebase cihaz tokenı.'
    });
  }

  const enabled = req.body?.enabled !== false;
  const rawPreferences = req.body?.preferences && typeof req.body.preferences === 'object'
    ? req.body.preferences : {};
  const preferences = {
    goals: rawPreferences.goals !== false,
    matchUpdates: rawPreferences.matchUpdates !== false,
    matchStart: rawPreferences.matchStart !== false,
    matchFinished: rawPreferences.matchFinished !== false,
    redCards: rawPreferences.redCards !== false
  };
  notificationTokens.set(token, { enabled, preferences });
  console.info('[FCM] Device registration accepted; device_count=' + notificationTokens.size + '; enabled=' + enabled);
  if (supabaseConfigured()) {
    supabaseRequest('goal_radar_notification_devices?on_conflict=token', {
      method: 'POST',
      body: [{ token, enabled, preferences, updated_at: now() }],
      prefer: 'resolution=merge-duplicates,return=minimal'
    }).catch(error => console.warn('Cihaz tercihi Supabase kaydı başarısız:', error.message));
  }

  res.json({
    success: true,
    registered: true,
    enabled,
    preferences,
    device_count: notificationTokens.size,
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'fcm_http_v1_configured' : 'pending_firebase_admin_setup'
  });
});

app.post('/api/notifications/test', requireAdmin, async (req, res) => {
  const nowMs = Date.now();
  if (nowMs - lastFcmTestAt < 60 * 1000) {
    return res.status(429).json({
      success: false,
      error: 'Test bildirimi için 60 saniye bekleyin.'
    });
  }
  const registered = notificationTokens.size;
  if (registered === 0) {
    return res.status(409).json({
      success: false,
      sent: 0,
      registered: 0,
      error: 'Kayıtlı bildirim cihazı bulunamadı.'
    });
  }

  lastFcmTestAt = nowMs;
  try {
    const result = await sendPushNotification(
      'Gol Radar bildirim testi',
      'Bildirim bağlantısı başarıyla çalışıyor.',
      { type: 'notification_test', source: 'admin_test' }
    );
    console.info('[FCM] Admin test completed; sent=' + Number(result.sent || 0) +
      '; registered=' + Number(result.registered ?? registered));
    return res.json({
      success: Number(result.sent || 0) > 0,
      sent: Number(result.sent || 0),
      registered: Number(result.registered ?? registered),
      message: Number(result.sent || 0) > 0
        ? 'Test bildirimi gönderildi.'
        : 'Kayıtlı cihazlara gönderim yapılamadı.'
    });
  } catch (error) {
    console.warn('[FCM] Admin test failed:', String(error.message || error).slice(0, 180));
    return res.status(502).json({
      success: false,
      sent: 0,
      registered,
      error: 'Firebase gönderimi başarısız oldu; sunucu loglarını kontrol edin.'
    });
  }
});

const lastFcmDeviceTestAt = new Map();

app.post('/api/notifications/test-device', async (req, res) => {
  const token = String(req.body?.token || '');
  if (!token || token.length > 4096 || !notificationTokens.has(token)) {
    return res.status(401).json({
      success: false,
      error: 'Bu cihaz için kayıtlı bildirim anahtarı doğrulanamadı.'
    });
  }

  const previousTest = lastFcmDeviceTestAt.get(token) || 0;
  if (Date.now() - previousTest < 60 * 1000) {
    return res.status(429).json({
      success: false,
      error: 'Yeni test bildirimi için 60 saniye bekleyin.'
    });
  }

  lastFcmDeviceTestAt.set(token, Date.now());
  try {
    const result = await sendPushNotification(
      'Gol Radar bildirim testi',
      'Bildirim bağlantısı başarıyla çalışıyor.',
      { type: 'notification_test', source: 'device_test' },
      token
    );
    const sent = Number(result.sent || 0);
    console.info('[FCM] Device test completed; sent=' + sent);
    return res.status(sent > 0 ? 200 : 502).json({
      success: sent > 0,
      sent,
      message: sent > 0
        ? 'Test bildirimi gönderildi.'
        : 'Firebase cihaz bildirimi gönderemedi.'
    });
  } catch (error) {
    console.warn('[FCM] Device test failed:', String(error.message || error).slice(0, 180));
    return res.status(502).json({
      success: false,
      sent: 0,
      error: 'Firebase gönderimi başarısız oldu.'
    });
  }
});

app.get('/api/notifications', (req, res) => {
  const limit = Math.min(
    200,
    Math.max(1, Number(req.query.limit) || 50)
  );

  res.json({
    success: true,
    total: notificationEvents.length,
    events: notificationEvents.slice(-limit).reverse(),
    delivery: env.FIREBASE_SERVICE_ACCOUNT_JSON ? 'FCM HTTP v1 enabled' : 'service_account_required'
  });
});

// One-time, fixed-account moderator claim assignment. The target UID is intentionally
// not accepted from the request body, preventing this endpoint from becoming a
// general-purpose privilege escalation API.
app.post('/api/admin/moderator/grant-primary', requireAdmin, async (req, res) => {
  const moderatorUid = 'ppZuUKmz7NRWPizPu7Et8tpi9Bq1';
  try {
    const credentials = await getFirebaseAccessToken();
    if (!credentials) {
      return res.status(503).json({
        success: false,
        error: 'FIREBASE_SERVICE_ACCOUNT_JSON yapılandırılmamış.'
      });
    }

    const response = await fetch(
      'https://identitytoolkit.googleapis.com/v1/projects/' +
        encodeURIComponent(credentials.projectId) + '/accounts:update',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + credentials.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          localId: moderatorUid,
          customAttributes: JSON.stringify({ moderator: true })
        }),
        signal: AbortSignal.timeout(15000)
      }
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Firebase moderator claim update failed:', response.status,
        payload.error?.message || 'unknown error');
      return res.status(502).json({
        success: false,
        error: 'Firebase moderatör yetkisi atanamadı. Servis hesabı izinlerini kontrol edin.'
      });
    }

    return res.json({
      success: true,
      moderatorUid,
      claim: 'moderator',
      assigned: true
    });
  } catch (error) {
    console.error('Firebase moderator claim error:', error.message);
    return res.status(502).json({
      success: false,
      error: 'Firebase moderatör yetkisi atanırken hata oluştu.'
    });
  }
});

app.post('/api/refresh', requireAdmin, async (req, res) => {
  try {
    await refreshFixtures();
    await refreshLive();

    res.json({
      success: true,
      fixtureAt: state.fixtureAt,
      liveAt: state.liveAt
    });
  } catch (error) {
    res.status(502).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/debug/pitch/:id', requireAdmin, async (req, res) => {
  const id = enc(req.params.id);

  const [live, stats] = await Promise.all([
    pitchGet(`/matches/${id}/live`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    })),
    pitchGet(`/matches/${id}/stats`).catch(error => ({
      debug_error: error.message,
      status: error.status || null
    }))
  ]);

  res.json({ live, stats });
});
// ============================================
// GOL PUSULA - ANDROID API UYUMLULUK KATMANI
// Mevcut PitchAPI ve tahmin sistemini değiştirmez.
// ============================================

// Sağlık kontrolü için Android uyumluluğu
app.get('/health/sportmonks', (req, res) => {
  const list = [...matches.values()];
  const liveList = list.filter(isLive);

  res.json({
    success: true,
    status: state.apiError ? 'degraded' : 'healthy',
    provider: 'multi_provider',
    pitchapi_configured: Boolean(API_KEY),
    pitchapi_fixtures: providerStatus.pitchFixtures,
    // Read-only reason counts for strict cross-provider fixture matching.
    pitchapi_fixture_matching: providerStatus.pitchFixtureMatching,
    pitchapi_stats: {
      status: providerStatus.pitchStats,
      successful_responses: providerStatus.pitchStatsOk,
      live_snapshot_successful_responses: providerStatus.pitchLiveStatsOk,
      empty_responses: providerStatus.pitchStatsEmpty,
      errors: providerStatus.pitchStatsErrors
    },
    prediction_snapshot_writes: {
      successful: providerStatus.snapshotWrites,
      errors: providerStatus.snapshotWriteErrors
    },
    goal_api_status: providerStatus.goal,
    sportapi_status: providerStatus.sportapi,
    bigballsdata_status: providerStatus.bigballsdata,
    bigballsdata_live_stats: 'post_game_only_not_used_for_live_predictions',
    match_count: list.length,
    live_count: liveList.length,
    analyzed_count: analyses.size,
    completed_count: completed.size,
    prediction_history_count: predictionHistory.length,
    last_fixture_refresh: state.fixtureAt,
    last_live_refresh: state.liveAt,
    errors: {
      api: state.apiError,
      fixture: state.lastFixtureError,
      live: state.lastLiveError
    }
  });
});

// Canlı maçlar
app.get('/api/matches/live', (req, res) => {
  const list = [...matches.values()]
    .filter(isLive)
    .sort((a, b) => b.minute - a.minute);

  res.json({
    success: true,
    total: list.length,
    matches: list.map(matchView)
  });
});

// Tek maçın analizi
async function fetchGoalLeagues() {
  if (goalLeaguesCache.at &&
      Date.now() - goalLeaguesCache.at < 24 * 60 * 60 * 1000) {
    return goalLeaguesCache.rows;
  }

  const rows = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const body = await backupRequest(
      'https://api.goal-api.com/v1/leagues?limit=100&offset=' + offset,
      { Authorization: 'Bearer ' + GOAL_API_KEY },
      'GOAL API league catalogue'
    );
    const pageRows = unwrapList(body);
    if (!pageRows.length) break;
    for (const row of pageRows) {
      const id = String(row.id || row.league_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    const pagination = body?.pagination || body?.data?.pagination || {};
    if (pagination.hasMore !== true || rows.length >= 1000) break;
    offset += pageRows.length;
  }

  goalLeaguesCache = { at: Date.now(), rows };
  return rows;
}

async function resolveGoalLeagueId(match) {
  const known = match.providerLeagueIds?.goal;
  if (known) return String(known);
  if (!GOAL_API_KEY || !match.league) return null;

  const cacheKey = (match.country + '|' + match.league).toLocaleLowerCase('tr-TR');
  const cached = goalLeagueLookupCache.get(cacheKey);
  if (cached && Date.now() - cached.at < (cached.id ? 24 : 6) * 60 * 60 * 1000) return cached.id;

  try {
    const rows = await fetchGoalLeagues();
    const targetName = norm(match.league);
    const targetCountry = norm(match.country);
    const exact = rows.find(row =>
      norm(row.name || row.league?.name) === targetName &&
      (!targetCountry || !row.country?.name || norm(row.country.name) === targetCountry)
    ) || rows.find(row => norm(row.name || row.league?.name) === targetName) ||
      (rows.length === 1 ? rows[0] : null);
    const id = exact?.id == null ? null : String(exact.id);
    goalLeagueLookupCache.set(cacheKey, { at: Date.now(), id });
    return id;
  } catch (error) {
    console.warn('GOAL API lig eşleştirmesi yapılamadı:', match.league, error.message);
    return null;
  }
}

function buildPitchApiTable(fixtures) {
  const teams = new Map();
  const getTeam = (id, name) => {
    const key = id ? 'id:' + id : 'name:' + teamMatchKey(name);
    if (!key || key === 'name:') return null;
    if (!teams.has(key)) {
      teams.set(key, {
        id: id ? String(id) : null,
        name: name || 'Takım',
        played: 0, wins: 0, draws: 0, losses: 0,
        goalsFor: 0, goalsAgainst: 0, points: 0, results: []
      });
    }
    return teams.get(key);
  };

  for (const raw of Array.isArray(fixtures) ? fixtures : []) {
    const match = normalizeMatch({ ...raw, __provider: 'pitchapi' });
    if (!match || match.homeScore == null || match.awayScore == null) continue;
    const home = getTeam(match.providerTeamIds?.pitchapi?.home, match.home);
    const away = getTeam(match.providerTeamIds?.pitchapi?.away, match.away);
    if (!home || !away) continue;

    home.played++;
    away.played++;
    home.goalsFor += match.homeScore;
    home.goalsAgainst += match.awayScore;
    away.goalsFor += match.awayScore;
    away.goalsAgainst += match.homeScore;

    let homeResult = 'D';
    let awayResult = 'D';
    if (match.homeScore > match.awayScore) {
      home.wins++; away.losses++;
      home.points += 3;
      homeResult = 'W'; awayResult = 'L';
    } else if (match.homeScore < match.awayScore) {
      away.wins++; home.losses++;
      away.points += 3;
      homeResult = 'L'; awayResult = 'W';
    } else {
      home.draws++; away.draws++;
      home.points++; away.points++;
    }
    const date = Date.parse(match.kickoff || '') || 0;
    home.results.push({ date, result: homeResult });
    away.results.push({ date, result: awayResult });
  }

  const ordered = [...teams.values()].sort((a, b) =>
    b.points - a.points ||
    (b.goalsFor - b.goalsAgainst) - (a.goalsFor - a.goalsAgainst) ||
    b.goalsFor - a.goalsFor ||
    b.wins - a.wins ||
    a.name.localeCompare(b.name)
  );

  return ordered.map((team, index) => ({
    position: index + 1,
    team: { id: team.id, name: team.name },
    overallLeaguePosition: index + 1,
    overallLeaguePlayed: team.played,
    overallLeagueWon: team.wins,
    overallLeagueDraw: team.draws,
    overallLeagueLost: team.losses,
    overallLeagueGF: team.goalsFor,
    overallLeagueGA: team.goalsAgainst,
    overallLeagueGD: team.goalsFor - team.goalsAgainst,
    overallLeaguePTS: team.points,
    points: team.points,
    played: team.played,
    formGuide: team.results
      .sort((a, b) => a.date - b.date)
      .slice(-5)
      .map(item => item.result)
      .join('')
  }));
}

async function fetchPitchApiStandings(match) {
  const leagueId = String(match.providerLeagueIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerLeagueId : '') || '');
  if (!leagueId || !API_KEY) return null;

  let season = match.season;
  if (season && typeof season === 'object') {
    season = pick(season.name, season.label, season.year, null);
  }
  const seasonCache = pitchLeagueSeasonCache.get(leagueId);
  if (!season && seasonCache && Date.now() - seasonCache.at < 24 * 60 * 60 * 1000) {
    season = seasonCache.season;
  }
  if (!season) {
    try {
      const league = unwrap(await pitchGet('/leagues/' + enc(leagueId)));
      const seasons = Array.isArray(league?.seasons) ? league.seasons : [];
      const currentSeason = seasons.find(item =>
        item?.is_current === true || item?.isCurrent === true || item?.current === true
      ) || seasons[0];
      const value = pick(
        league?.current_season,
        league?.currentSeason,
        league?.season,
        currentSeason?.season,
        currentSeason?.name,
        currentSeason?.label,
        currentSeason?.year,
        null
      );
      season = value && typeof value === 'object'
        ? pick(value.name, value.label, value.year, null)
        : value;
      if (season) pitchLeagueSeasonCache.set(leagueId, { at: Date.now(), season: String(season) });
    } catch (error) {
      console.warn('PitchAPI lig sezonu alınamadı:', leagueId, error.message);
      return null;
    }
  }
  if (!season) return null;

  const cacheKey = leagueId + ':' + String(season);
  const cached = pitchLeagueTableCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.rows;

  try {
    const body = await pitchGet(
      '/leagues/' + enc(leagueId) + '/matches?season=' + enc(season)
    );
    const fixtures = unwrapList(body);
    const rows = buildPitchApiTable(fixtures);
    pitchLeagueTableCache.set(cacheKey, { at: Date.now(), rows });
    return rows.length ? rows : null;
  } catch (error) {
    console.warn('PitchAPI lig puan durumu alınamadı:', leagueId, error.message);
    return null;
  }
}

async function buildMatchDetails(match) {
  const cached = matchDetailsCache.get(match.id);
  if (cached) {
    // Live event timelines must refresh quickly; pre-match squad/table data
    // can remain cached for longer to avoid unnecessary provider requests.
    const ttl = isLive(match)
      ? 30 * 1000
      : cached.data.lineups ? 30 * 60 * 1000 : 15 * 60 * 1000;
    if (Date.now() - cached.at < ttl) return cached.data;
  }

  const pitchId = String(match.providerMatchIds?.pitchapi ||
    (match.provider === 'pitchapi' ? match.providerMatchId : '') || '');
  const goalId = String(match.providerMatchIds?.goal ||
    (match.provider === 'goal' ? match.providerMatchId : '') || '');

  let lineups = null;
  let lineupSource = null;
  let events = normalizeMatchEvents(match.events, match);

  // Kadro bilgisi maç detayında ihtiyaç oldukça alınır ve
  // canlı maçta 10 dakika, başlamamış maçta 30 dakika önbellekte tutulur.
  // Olay akışı ise detay endpoint'i her çağrıldığında tazelenmeye devam eder.
  const squadCached = matchSquadCache.get(match.id);
  const squadTtl = isLive(match) ? 10 * 60 * 1000 : 30 * 60 * 1000;
  const squadFresh = squadCached && Date.now() - squadCached.at < squadTtl;
  if (squadFresh) {
    lineups = squadCached.lineups;
    lineupSource = squadCached.lineupSource;
  }

  if (pitchId) {
    try {
      const eventBody = await pitchGet('/matches/' + enc(pitchId) + '/events');
      const fetchedEvents = unwrapEvents(eventBody);
      if (fetchedEvents.length) events = normalizeMatchEvents(fetchedEvents, match);
    } catch (error) {
      console.warn('PitchAPI maç olayları alınamadı:', match.id, error.message);
    }
  }

  if (!squadFresh && pitchId) {
    try {
      lineups = unwrap(await pitchGet('/matches/' + enc(pitchId) + '/lineups'));
      lineupSource = 'PitchAPI';
    } catch (error) {
      console.warn('PitchAPI ilk 11 verisi alınamadı:', match.id, error.message);
    }
  }

  if (!squadFresh && !lineups && goalId && GOAL_API_KEY) {
    try {
      const body = await backupRequest(
        'https://api.goal-api.com/v1/fixtures/' + enc(goalId) + '/lineups',
        { Authorization: 'Bearer ' + GOAL_API_KEY },
        'GOAL API lineups'
      );
      lineups = unwrap(body);
      lineupSource = 'GOAL API';
    } catch (error) {
      console.warn('GOAL API ilk 11 verisi alınamadı:', match.id, error.message);
    }
  }

  if (!squadFresh) {
    // Boş yanıt da TTL boyunca hatırlanır; böylece sağlayıcı boş döndüğünde
    // her detay yenilemesinde aynı pahalı istek tekrar edilmez.
    const previous = squadCached || {};
    matchSquadCache.set(match.id, {
      at: Date.now(),
      lineups: lineups ?? previous.lineups ?? null,
      lineupSource: lineupSource ?? previous.lineupSource ?? null,
    });
    const stored = matchSquadCache.get(match.id);
    lineups = stored.lineups;
    lineupSource = stored.lineupSource;
  }

  let standings = null;
  let form = null;
  let standingsSource = null;
  if (GOAL_API_KEY) {
    const leagueId = await resolveGoalLeagueId(match);
    if (leagueId) {
      const leagueCache = goalLeagueDetailsCache.get(leagueId);
      if (leagueCache && Date.now() - leagueCache.at < 24 * 60 * 60 * 1000) {
        standings = leagueCache.data.standings;
        form = leagueCache.data.form;
        standingsSource = 'GOAL API (önbellek)';
      } else {
        const auth = { Authorization: 'Bearer ' + GOAL_API_KEY };
        const [tableResult, formResult] = await Promise.allSettled([
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId), auth, 'GOAL API standings'),
          backupRequest('https://api.goal-api.com/v1/standings/' + enc(leagueId) + '/form', auth, 'GOAL API form')
        ]);
        if (tableResult.status === 'fulfilled') standings = unwrap(tableResult.value);
        if (formResult.status === 'fulfilled') form = unwrap(formResult.value);
        if (standings || form) {
          standingsSource = 'GOAL API';
          goalLeagueDetailsCache.set(leagueId, {
            at: Date.now(),
            data: { standings, form }
          });
        }
      }
    }
  }

  if (!standings) {
    const pitchTable = await fetchPitchApiStandings(match);
    if (pitchTable) {
      standings = pitchTable;
      if (!form) form = pitchTable;
      standingsSource = standingsSource
        ? standingsSource + ' + PitchAPI'
        : 'PitchAPI (hesaplanan puan durumu)';
    }
  }

  const data = {
    success: true,
    matchId: match.id,
    lineups,
    lineupSource,
    events,
    standings,
    form,
    standingsSource,
    providerTeamIds: match.providerTeamIds || {},
    updatedAt: now()
  };
  matchDetailsCache.set(match.id, { at: Date.now(), data });
  return data;
}

function buildCompletedMatchDetails(match, result = null) {
  const statistics = match.finalStatistics || match.statistics ||
    result?.statistics || null;
  const events = normalizeMatchEvents(
    Array.isArray(match.events) && match.events.length ? match.events : result?.events,
    match
  );
  return {
    success: true,
    matchId: String(match.id || match.matchId),
    status: match.status || result?.status || 'FT',
    finishedAt: match.finishedAt || result?.finishedAt || null,
    statistics,
    events,
    lineups: null,
    standings: null,
    form: null,
    warning: 'Tamamlanmış maçta kadro ve lig verileri yeniden sağlayıcıdan alınmaz.',
    updatedAt: now()
  };
}

app.get('/api/matches/:matchId/details', async (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  if (!match) {
    const finished = completed.get(id);
    const result = resultHistory.find(row => String(row.matchId) === id);
    if (!finished && !result) {
      return res.status(404).json({ success: false, error: 'Maç bulunamadı.' });
    }
    const source = finished || result;
    return res.json(buildCompletedMatchDetails(source, result));
  }
  try {
    const details = await buildMatchDetails(match);
    return res.json(details);
  } catch (error) {
    console.error('Maç detay verileri alınamadı:', id, error.message);
    return res.json({
      success: true,
      matchId: id,
      lineups: null,
      standings: null,
      form: null,
      updatedAt: now(),
      warning: 'Bazı takım veya kadro verileri şu anda sağlayıcıdan alınamadı.'
    });
  }
});

app.get('/api/special-markets/:matchId', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);
  if (!match) {
    return res.status(404).json({ success: false, error: 'Maç bulunamadı.' });
  }
  res.json({
    success: true,
    matchId: id,
    updatedAt: now(),
    models: buildSpecialMarketModels(match)
  });
});

app.get('/api/analysis/:matchId', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  const analysis = analysisForMatch(
    match,
    analyses.get(id),
    Date.now(),
    [...matches.values()].filter(isLive).length
  );

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || null,
    firstHalfPrediction: analysis?.firstHalf || null,
    remainingMatchPrediction: analysis?.remainingMatch || null,
    preMatchAnalysis: preMatchAnalyses.get(id) || null,
    updatedAt: analysis?.updatedAt || null
  });
});

// Maç istatistikleri
app.get('/api/matches/:matchId/statistics', (req, res) => {
  const id = String(req.params.matchId);
  const match = matches.get(id);

  if (!match) {
    return res.status(404).json({
      success: false,
      error: 'Maç bulunamadı.'
    });
  }

  const analysis = analysisForMatch(
    match,
    analyses.get(id),
    Date.now(),
    [...matches.values()].filter(isLive).length
  );

  res.json({
    success: true,
    matchId: id,
    analysis: analysis || null,
    firstHalf: analysis?.firstHalf || null,
    secondHalf: analysis?.secondHalf || null,
    remainingMatch: analysis?.remainingMatch || null,
    statistics: analysis?.statistics || {},
    updatedAt: analysis?.updatedAt || null
  });
});

// Tahmin geçmişi
app.get('/api/predictions/history', (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const grouped = new Map();
  for (const row of predictionHistory) {
    if (!grouped.has(row.matchId)) grouped.set(row.matchId, {
      matchId: row.matchId, home: row.home, away: row.away,
      league: row.league, createdAt: row.createdAt, predictions: []
    });
    grouped.get(row.matchId).predictions.push(row);
  }
  const matches = [...grouped.values()]
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
    .slice(0, limit);
  res.json({
    success: true, persistence: persistenceMode(),
    total: matches.length, matches, predictions: matches
  });
});
const PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Goal Radar</title>
<style>
body{font-family:system-ui,sans-serif;max-width:620px;margin:auto;padding:16px;background:#10151d;color:#f3f5f7}
details{border:1px solid #394352;border-radius:10px;padding:12px;margin:10px 0}
summary{cursor:pointer;font-weight:700}
.bar{height:10px;background:#bd4545;border-radius:8px;overflow:hidden;margin:6px 0 12px}
.bar i{display:block;height:100%;background:#21a366}
.green{color:#36c982}
.red{color:#ff7777}
.muted{color:#aab4c2;font-size:13px}
</style>
</head>
<body>
<h1>Goal Radar</h1>
<p id="status">Maçlar yükleniyor…</p>
<div id="list"></div>
<script>
const esc=v=>String(v??'-').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function prediction(label,p){
  if(!p||!p.available)return '<p>'+label+': '+esc(p?.reason||'Veri bekleniyor')+'</p>';
  return '<p>'+label+': <b class="green">OLUR %'+esc(p.olur)+'</b> · <b class="red">OLMAZ %'+esc(p.olmaz)+'</b></p><div class="bar"><i style="width:'+Math.max(0,Math.min(100,Number(p.olur)||0))+'%"></i></div>';
}
async function load(){
  try{
    const r=await fetch('/api/analysis',{cache:'no-store'});
    const d=await r.json();
    const opened=new Set([...document.querySelectorAll('details[open]')].map(x=>x.id));
    document.getElementById('status').textContent=d.live_total+' canlı maç';
    document.getElementById('list').innerHTML=(d.matches||[]).map(m=>{
      const a=m.analysis||{};
      const id='m'+esc(m.id);
      return '<details id="'+id+'"><summary>'+esc(m.home)+' '+esc(m.homeScore)+' - '+esc(m.awayScore)+' '+esc(m.away)+' ('+esc(m.minute)+'’'+(m.addedMinute?'+'+esc(m.addedMinute):'')+')</summary><p>'+esc(m.league)+'</p>'+prediction('İlk yarı',a.firstHalf)+prediction('Maçın kalanında',a.remainingMatch||a.secondHalf)+'<p class="muted">'+esc(a.modelNotice||'')+'</p></details>';
    }).join('')||'<p>Şu an canlı maç yok.</p>';
    opened.forEach(id=>{
      const el=document.getElementById(id);
      if(el)el.open=true;
    });
  }catch(e){
    document.getElementById('status').textContent='Bağlantı kurulamadı; tekrar denenecek.';
  }
}
load();
setInterval(load,30000);
</script>
</body>
</html>`;

app.get(['/', '/dashboard'], (req, res) => {
  res.type('html').send(PAGE);
});

async function runLoop(task, interval, label) {
  try {
    await task();
  } catch (error) {
    state.apiError = error.message;

    if (label === 'fixtures') {
      state.lastFixtureError = error.message;
    }

    if (label === 'live') {
      state.lastLiveError = error.message;
    }

    console.error(`${label}:`, error.message);
  } finally {
    setTimeout(
      () => runLoop(task, interval, label),
      interval
    ).unref();
  }
}

async function start() {
  app.listen(PORT, () => {
    console.log(`Goal Radar listening on ${PORT}`);
  });

  if (!API_KEY) console.error('PitchAPI anahtarı eksik.');
  if (!GOAL_API_KEY) console.warn('GOAL_API_KEY yedek kaynağı yapılandırılmamış.');
  if (!SPORTAPI_KEY) console.warn('SPORTAPI_KEY yedek kaynağı yapılandırılmamış.');

  await restorePersistentState();
  await runLoop(refreshFixtures, FIXTURE_MS, 'fixtures');
  await runLoop(refreshLive, LIVE_MS, 'live');
  await runLoop(refreshPreMatch, PREMATCH_MS, 'prematch');
  await runLoop(refreshPostMatchShotXg, POST_MATCH_SHOT_LOOP_MS, 'post_match_shots');
}

if (require.main === module) {
  start();
}

module.exports = {
  evaluateChronologicalEnsemble,
  normalizeMatch,
  parsePitchSseFrame,
  teamMatchKey,
  sameFixtureTeams,
  findBackupFixtureMatch,
  findCompletedFixtureMatch,
  restoreResultRows,
  completedFixtureCandidates,
  attachCompletedProviderIdentity,
  parseClock,
  dateInTimeZone,
  normalizeGoalApiStats,
  normalizeSportApiStats,
  normalizeMatchEvents,
  buildCompletedMatchDetails,
  buildPitchApiTable,
  localAiReply,
  predictHalfMarkets,
  enforceMarketCoherence,
  hasRecognizedPitchStats,
  recognizedRawStatTypes,
  hasSufficientPitchStats,
  verifiedPitchApiMatchId,
  diagnoseBackupFixtureMatch,
  analysisForMatch,
  createStatsOnlyAnalysis,
  isCurrentPredictionNotification,
  markCachedStatsFresh,
  markCachedStatsStale,
  freshStatsSources,
  orderPrimaryStatsSourcesByFreshness,
  extractProviderStatsTimestamp,
  liveEventShareAdjustment,
  redCardShareAdjustment,
  liveMomentumAdjustment,
  resetLiveMomentumHistory,
  contextualTotalGoalAdjustment,
  leagueStrengthTotalAdjustment,
  leagueStrengthShareAdjustment,
  calibratePrediction,
  isValidProbabilityPercent,
  performanceSummary,
  calibrationSummary,
  summarizeMatchStats,
  currentHalf,
  hasReliableHalfTimeBoundary,
  halfStats,
  marketStatsForHalf,
  predict,
  predictRemainingMatch,
  combineMatchStats,
  saveSnapshot,
  predictionPhaseGoals,
  createHalfTimeStateSnapshot,
  restoreHalfTimeState,
  halfTimeScores,
  halfTimeStats,
  resolvePredictions,
  reconcilePredictionsWithResults,
  snapshotChunks,
  snapshotToDatabase,
  snapshotFromDatabase,
  flushSnapshotBatchCollector,
  resolveHalfTimePredictions,
  totalGoals,
  finishMatch,
  buildSpecialMarketModel,
  buildSpecialMarketModels,
  resultHistory,
  completed,
  predictionHistory,
  lastSnapshot,
  refreshFixtures,
  refreshLive,
  livePollInterval,
  refreshPreMatch
};
