'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  saveSnapshot,
  resolvePredictions,
  totalGoals,
  predictionHistory,
  lastSnapshot,
  predictRemainingMatch,
  currentHalf,
  hasReliableHalfTimeBoundary,
  captureHalfTimeScore,
  combineMatchStats,
  halfStats
} = require('../server');


test('yedek sağlayıcı analizinde istatistik kaynakları korunur ve eski veri kaynağı yeniden etiketlenmez', () => {
  const { createStatsOnlyAnalysis } = require('../server');
  const provenance = {
    xg: { provider: 'sportapi', updatedAt: '2026-12-20T10:00:00.000Z', stale: false },
    shots: null
  };
  const fresh = createStatsOnlyAnalysis(
    'backup-match',
    { xg: 0.8, shots: 5 },
    '2026-12-20T10:00:10.000Z',
    false,
    provenance
  );

  assert.deepEqual(fresh.statisticsProvenance, provenance);
  assert.equal(fresh.firstHalf.total.available, false);
  assert.equal(fresh.secondHalf.total.available, false);
  assert.equal(fresh.remainingMatch.available, false);

  const retained = createStatsOnlyAnalysis(
    'backup-match',
    fresh.statistics,
    '2026-12-20T10:00:10.000Z',
    true,
    fresh.statisticsProvenance
  );
  assert.deepEqual(retained.statisticsProvenance, {
    ...provenance,
    xg: { ...provenance.xg, stale: true }
  });
  assert.equal(retained.statisticsStale, true);
  assert.equal(retained.statisticsProvenance.xg.provider, 'sportapi');
  assert.equal(retained.statisticsProvenance.xg.stale, true);
});

test('zaman aşımına uğrayan Supabase tahmin yazımı sınırlı ve artan beklemeyle yeniden denenir', async () => {
  const { retrySnapshotWrite } = require('../server');
  let attempts = 0;
  const waits = [];
  const result = await retrySnapshotWrite(async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'AbortError';
      throw error;
    }
    return 'saved';
  }, {
    maxAttempts: 3,
    baseDelayMs: 10,
    sleep: async ms => waits.push(ms)
  });

  assert.equal(result, 'saved');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [10, 20]);
});

test('Supabase 4xx hataları gereksiz yere tekrar denenmez', async () => {
  const { retrySnapshotWrite } = require('../server');
  let attempts = 0;
  await assert.rejects(
    retrySnapshotWrite(async () => {
      attempts += 1;
      throw new Error('Supabase HTTP 400: invalid payload');
    }, {
      maxAttempts: 3,
      sleep: async () => {}
    }),
    /Supabase HTTP 400/
  );
  assert.equal(attempts, 1);
});

test('tahmin geri yükleme yazımları 50 satırlık sınırlı gruplara ayrılır', () => {
  const { snapshotChunks } = require('../server');
  const chunks = snapshotChunks(Array.from({ length: 123 }, (_, index) => index));
  assert.deepEqual(chunks.map(chunk => chunk.length), [50, 50, 23]);
  assert.equal(chunks.flat().length, 123);
});

test('toplu geri yükleme sırasında kuyruğa giren yeni güncellemeler de sıralı boşaltılır', async () => {
  const { flushSnapshotBatchCollector } = require('../server');
  const collector = new Map([['same-row', { id: 'same-row', resolved: true }]]);
  const batches = [];

  await flushSnapshotBatchCollector(collector, async rows => {
    batches.push(rows.map(row => row.resolved));
    if (batches.length === 1) {
      // Simulate a newer update arriving while the first batch is in flight.
      collector.set('same-row', { id: 'same-row', resolved: true, outcome: true });
    }
  });

  assert.deepEqual(batches, [[true], [true]]);
  assert.equal(collector.size, 0);
});

test('eski sonuç metadatası uzlaştırılır, iptal edilen maçlar puanlamaya alınmaz', () => {
  const { reconcileSnapshotResolutionMetadata, halfTimeScores, halfTimeIdentity } = require('../server');
  resetHistory();
  const row = {
    id: 'legacy-metadata-only-repair',
    matchId: 'legacy-metadata-only-repair',
    predictionType: 'first_half_total',
    goalsSoFar: 1,
    probability: 35,
    outcome: false,
    resolved: false,
    resolvedAt: '2026-12-20T10:30:00.000Z',
    createdAt: '2026-12-20T10:00:00.000Z'
  };
  halfTimeScores.set(row.matchId, { home: 0, away: 0, total: 0 });
  halfTimeIdentity.set(row.matchId, { home: 'evsahibi', away: 'deplasman' });
  const missingHalftime = {
    ...row,
    id: 'legacy-half-market-without-halftime',
    matchId: 'legacy-half-market-without-halftime',
    resolved: false
  };
  const canceled = {
    ...row,
    id: 'canceled-match-snapshot',
    matchId: 'canceled-match',
    resolved: false
  };
  const orphan = {
    ...row,
    id: 'legacy-outcome-without-result-row',
    matchId: 'legacy-outcome-without-result-row',
    resolved: false
  };
  const incomplete = {
    id: 'legacy-outcome-without-resolution-time',
    matchId: 'legacy-outcome-without-resolution-time',
    predictionType: 'first_half_total',
    outcome: false,
    resolved: false,
    resolvedAt: null
  };
  const mismatchedHalfOutcome = {
    ...row,
    id: 'legacy-mismatched-half-outcome',
    matchId: 'legacy-mismatched-half-outcome',
    outcome: true,
    resolved: false
  };
  const mismatchedRemainingOutcome = {
    ...row,
    id: 'legacy-mismatched-remaining-outcome',
    matchId: 'legacy-mismatched-remaining-outcome',
    predictionType: 'remaining_match',
    goalsSoFar: 0,
    outcome: true,
    resolved: false
  };
  halfTimeScores.set(mismatchedHalfOutcome.matchId, { home: 0, away: 0, total: 0 });
  halfTimeIdentity.set(mismatchedHalfOutcome.matchId, { home: 'evsahibi', away: 'deplasman' });
  const fractionalScore = {
    ...row,
    id: 'legacy-fractional-final-score',
    matchId: 'legacy-fractional-final-score',
    resolved: false
  };
  const missingScore = {
    ...row,
    id: 'legacy-missing-final-score',
    matchId: 'legacy-missing-final-score',
    resolved: false
  };
  predictionHistory.push(
    row, missingHalftime, canceled, orphan, incomplete,
    mismatchedHalfOutcome, mismatchedRemainingOutcome, fractionalScore, missingScore
  );

  const repaired = reconcileSnapshotResolutionMetadata(predictionHistory, [
    { matchId: row.matchId, home: 'Ev Sahibi', away: 'Deplasman', status: 'finished', homeScore: 1, awayScore: 0 },
    { matchId: mismatchedHalfOutcome.matchId, home: 'Ev Sahibi', away: 'Deplasman', status: 'finished', homeScore: 1, awayScore: 0 },
    { matchId: mismatchedRemainingOutcome.matchId, status: 'finished', homeScore: 0, awayScore: 0 },
    { matchId: missingHalftime.matchId, status: 'finished', homeScore: 2, awayScore: 1 },
    { matchId: canceled.matchId, status: 'canceled', homeScore: 1, awayScore: 0 },
    { matchId: fractionalScore.matchId, status: 'finished', homeScore: 1.5, awayScore: 0 },
    { matchId: missingScore.matchId, status: 'finished', homeScore: 1, awayScore: null }
  ]);

  assert.equal(repaired, 1);
  assert.equal(row.resolved, true);
  assert.equal(row.outcome, false);
  assert.equal(row.goalsSoFar, 1);
  assert.equal(row.probability, 35);
  assert.equal(missingHalftime.resolved, false);
  assert.equal(mismatchedHalfOutcome.resolved, false);
  assert.equal(mismatchedRemainingOutcome.resolved, false);
  // The normal reconciliation pass must recompute mismatched legacy labels.
  const { reconcilePredictionsWithResults } = require('../server');
  reconcilePredictionsWithResults([
    { matchId: mismatchedHalfOutcome.matchId, home: 'Ev Sahibi', away: 'Deplasman', status: 'finished', homeScore: 1, awayScore: 0 },
    { matchId: mismatchedRemainingOutcome.matchId, status: 'finished', homeScore: 0, awayScore: 0 }
  ]);
  assert.equal(mismatchedHalfOutcome.outcome, false);
  assert.equal(mismatchedHalfOutcome.resolved, true);
  assert.equal(mismatchedRemainingOutcome.outcome, false);
  assert.equal(mismatchedRemainingOutcome.resolved, true);
  assert.equal(canceled.resolved, false);
  assert.equal(orphan.resolved, false);
  assert.equal(incomplete.resolved, false);
  assert.equal(fractionalScore.resolved, false);
  assert.equal(missingScore.resolved, false);
  halfTimeScores.delete(row.matchId);
  halfTimeIdentity.delete(row.matchId);
  halfTimeScores.delete(mismatchedHalfOutcome.matchId);
  halfTimeIdentity.delete(mismatchedHalfOutcome.matchId);
  assert.equal(reconcileSnapshotResolutionMetadata(predictionHistory, [
    { matchId: row.matchId, status: 'finished' },
    { matchId: canceled.matchId, status: 'canceled' }
  ]), 0);
});

test('geri yüklenen sonuçlarda yalnızca doğrulanmış bitiş statüleri kabul edilir', () => {
  const { isConfirmedFinishedResult } = require('../server');
  for (const status of ['finished', 'FT', 'full_time', 'after_extra_time', 'after_penalties']) {
    assert.equal(isConfirmedFinishedResult({ matchId: 'match-' + status, status }), true);
  }
  for (const status of ['canceled', 'cancelled', 'abandoned', 'postponed', 'live', 'halftime', '']) {
    assert.equal(isConfirmedFinishedResult({ matchId: 'match-' + status, status }), false);
  }
  assert.equal(isConfirmedFinishedResult({ matchId: null, status: 'finished' }), false);
});

test('sonuç geçmişi aynı maç kimliğini tekilleştirir, farklı maçları korur', () => {
  const { dedupeResultsByMatchId } = require('../server');
  const rows = dedupeResultsByMatchId([
    { matchId: 'fixture-a', homeScore: 1, awayScore: 0, finishedAt: '2026-12-19T10:00:00Z' },
    { matchId: 'fixture-b', homeScore: 2, awayScore: 2, finishedAt: '2026-12-19T11:00:00Z' },
    { matchId: 'fixture-a', homeScore: 1, awayScore: 1, finishedAt: '2026-12-19T12:00:00Z' },
    { matchId: null, homeScore: 9, awayScore: 9 }
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].matchId, 'fixture-a');
  assert.equal(rows[0].homeScore, 1);
  assert.equal(rows[0].awayScore, 1);
  assert.equal(rows[1].matchId, 'fixture-b');
});

test('iptal edilmiş maç sonuç geçmişine veya tamamlanan maçlara eklenmez', () => {
  const { finishMatch, resultHistory } = require('../server');
  resetHistory();
  const id = 'canceled-finish-match-path';
  predictionHistory.push({
    id: id + ':remaining_match:direct',
    matchId: id,
    predictionType: 'remaining_match',
    goalsSoFar: 0,
    probability: 62,
    outcome: null,
    resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z'
  });

  const resultHistoryLength = resultHistory.length;
  const returned = finishMatch({
    id,
    home: 'Ev Sahibi',
    away: 'Deplasman',
    homeScore: 1,
    awayScore: 0,
    status: 'canceled'
  });

  assert.equal(returned, false);
  assert.equal(resultHistory.length, resultHistoryLength);
  assert.equal(resultHistory.some(item => item.matchId === id), false);
  const row = predictionHistory.find(item => item.matchId === id);
  assert.equal(row.resolved, false);
  assert.equal(row.outcome, null);
});

test('iptal edilen maçın devre arası önbelleği ve takım kimliği temizlenir', () => {
  const {
    finishMatch,
    halfTimeScores,
    halfTimeGoals,
    halfTimeStats,
    halfTimeIdentity
  } = require('../server');
  resetHistory();
  const id = 'canceled-halftime-cache-cleanup';

  halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
  halfTimeGoals.set(id, 1);
  halfTimeStats.set(id, { xg: 0.8, shots: 7 });
  halfTimeIdentity.set(id, { home: 'evsahibi', away: 'deplasman' });

  const returned = finishMatch({
    id,
    home: 'Ev Sahibi',
    away: 'Deplasman',
    homeScore: 1,
    awayScore: 0,
    status: 'postponed'
  });

  assert.equal(returned, false);
  assert.equal(halfTimeScores.has(id), false);
  assert.equal(halfTimeGoals.has(id), false);
  assert.equal(halfTimeStats.has(id), false);
  assert.equal(halfTimeIdentity.has(id), false);
});

test('iptal edilen maçın final skoru kalan maç tahminini çözümlemez', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'canceled-match';
  predictionHistory.push({
    id: id + ':remaining_match:legacy',
    matchId: id,
    predictionType: 'remaining_match',
    goalsSoFar: 0,
    probability: 62,
    outcome: null,
    resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z'
  });

  const count = reconcilePredictionsWithResults([{
    matchId: id,
    homeScore: 1,
    awayScore: 0,
    status: 'canceled'
  }]);

  const row = predictionHistory.find(item => item.matchId === id);
  assert.equal(count, 0);
  assert.equal(row.resolved, false);
  assert.equal(row.outcome, null);
});

test('canlı maçın mevcut skoru tahmin geçmişini erken çözümlemez', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'live-score-must-not-resolve';
  predictionHistory.push({
    id: id + ':remaining_match:live',
    matchId: id,
    predictionType: 'remaining_match',
    goalsSoFar: 0,
    probability: 62,
    outcome: null,
    resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z'
  });

  for (const status of ['live', 'in_progress', 'halftime', 'postponed']) {
    const count = reconcilePredictionsWithResults([{
      matchId: id,
      homeScore: 1,
      awayScore: 0,
      status
    }]);
    assert.equal(count, 0);
    const row = predictionHistory.find(item => item.matchId === id);
    assert.equal(row.resolved, false);
    assert.equal(row.outcome, null);
  }
});

test('gecikmeli devre arası kaydı geri yüklenince bitmiş maçın yarı tahminleri güvenle uzlaştırılır', () => {
  const {
    predictionHistory,
    reconcilePredictionsWithResults,
    createHalfTimeStateSnapshot,
    restoreHalfTimeState,
    halfTimeScores,
    halfTimeStats,
    halfTimeIdentity
  } = require('../server');
  const matchId = 'late-halftime-restore-after-finish';
  const fixture = {
    id: matchId,
    home: 'Late Home FC',
    away: 'Late Away FC',
    league: 'Restore Regression'
  };
  const markets = [
    'remaining_match',
    'first_half_total',
    'first_half_home',
    'second_half_total',
    'second_half_home'
  ];
  const rows = markets.map(predictionType => ({
    id: matchId + ':' + predictionType,
    matchId,
    home: fixture.home,
    away: fixture.away,
    predictionType,
    goalsSoFar: 0,
    probability: 55,
    outcome: null,
    resolved: false,
    createdAt: '2026-12-20T18:00:00.000Z'
  }));
  const result = {
    matchId,
    home: fixture.home,
    away: fixture.away,
    status: 'finished',
    homeScore: 2,
    awayScore: 1
  };
  const originalLength = predictionHistory.length;

  try {
    halfTimeScores.delete(matchId);
    halfTimeStats.delete(matchId);
    halfTimeIdentity.delete(matchId);
    predictionHistory.push(...rows);

    // FT is known, but no verified HT boundary exists yet.
    reconcilePredictionsWithResults([result]);
    assert.equal(rows[0].resolved, true);
    assert.equal(rows[0].outcome, true);
    for (const row of rows.slice(1)) {
      assert.equal(row.resolved, false);
      assert.equal(row.outcome, null);
    }

    // A delayed, identity-bound HT snapshot arrives from persistent storage.
    const snapshot = createHalfTimeStateSnapshot(fixture, {}, 1, 0);
    assert.ok(snapshot);
    assert.equal(restoreHalfTimeState(snapshot), true);

    reconcilePredictionsWithResults([result]);
    assert.deepEqual(rows.map(row => row.outcome), [
      true, true, true, true, true
    ]);
    assert.ok(rows.every(row => row.resolved === true));
  } finally {
    predictionHistory.splice(originalLength);
    halfTimeScores.delete(matchId);
    halfTimeStats.delete(matchId);
    halfTimeIdentity.delete(matchId);
  }
});

test('aynı maç kimliğinde takım eşleşmiyorsa bitmiş sonuç devre arası tahminlerini çözmez', () => {
  const {
    reconcilePredictionsWithResults,
    halfTimeScores,
    halfTimeIdentity
  } = require('../server');
  resetHistory();
  const id = 'finished-result-team-identity-mismatch';

  for (const predictionType of ['remaining_match', 'first_half_total', 'second_half_total']) {
    predictionHistory.push({
      id: id + ':' + predictionType,
      matchId: id,
      predictionType,
      goalsSoFar: 0,
      probability: 60,
      outcome: null,
      resolved: false,
      createdAt: '2026-12-20T10:00:00.000Z'
    });
  }

  halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
  halfTimeIdentity.set(id, { home: 'originalhome', away: 'originalaway' });

  reconcilePredictionsWithResults([{
    matchId: id,
    home: 'Different Home',
    away: 'Different Away',
    homeScore: 2,
    awayScore: 1,
    status: 'finished'
  }]);

  const remaining = predictionHistory.find(row => row.predictionType === 'remaining_match');
  const firstHalf = predictionHistory.find(row => row.predictionType === 'first_half_total');
  const secondHalf = predictionHistory.find(row => row.predictionType === 'second_half_total');
  assert.equal(remaining.resolved, true);
  assert.equal(firstHalf.resolved, false);
  assert.equal(secondHalf.resolved, false);
  assert.equal(firstHalf.outcome, null);
  assert.equal(secondHalf.outcome, null);
});

test('resolved=false olan eski outcome=false kayıtları gerçek maç sonucuyla çözümlenir', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'legacy-false-outcome-unresolved';
  predictionHistory.push({
    id: id + ':remaining_match:legacy', matchId: id,
    predictionType: 'remaining_match', goalsSoFar: 0,
    probability: 62, outcome: false, resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z'
  });
  const count = reconcilePredictionsWithResults([{
    matchId: id, homeScore: 1, awayScore: 0, status: 'finished'
  }]);
  const row = predictionHistory.find(item => item.matchId === id);
  assert.equal(count, 1);
  assert.equal(row.resolved, true);
  assert.equal(row.outcome, true);
});

test('resolved=false ve resolvedAt mevcut eski yarı tahminleri yeniden uzlaştırılınca resolved=true olur', () => {
  resetHistory();
  const id = 'legacy-half-stale-resolved-flag';
  predictionHistory.push({
    id: id + ':first_half_total:legacy',
    matchId: id,
    predictionType: 'first_half_total',
    goalsSoFar: 1,
    probability: 35,
    outcome: false,
    resolved: false,
    resolvedAt: '2026-12-20T10:30:00.000Z',
    createdAt: '2026-12-20T10:00:00.000Z'
  });

  resolvePredictions(id, 'first_half_total', 1);

  const row = predictionHistory.find(item => item.matchId === id);
  assert.equal(row.resolved, true);
  assert.equal(row.outcome, false);
  assert.ok(row.resolvedAt);
});

test('geri yüklenen bitmiş maç sonuçları çözümlenmemiş kalan maç tahminlerini tamamlar', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  const id = 'restore-result-reconcile-test';
  saveSnapshot(match(id, 0, 0, 35), 'remaining_match', { available: true, olur: 62 }, 0);

  const resolved = reconcilePredictionsWithResults([{
    matchId: id,
    homeScore: 1,
    awayScore: 0,
    status: 'FT'
  }]);

  const row = predictionHistory.find(item =>
    item.matchId === id && item.predictionType === 'remaining_match'
  );
  assert.ok(resolved >= 1);
  assert.equal(row?.resolved, true);
  assert.equal(row?.outcome, true);
});

test('eksik toplam gol metrikleri kalan ağırlıkları yeniden ölçeklemez', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    xg: 1.0,
    shotsOnTarget: null,
    shots: null,
    dangerousAttacks: null,
    attacks: null,
    possession: null
  };
  const prediction = predictHalfMarkets(stats, match('fixed-weight-coverage', 0, 0, 30), 1);
  assert.equal(prediction.total.available, false);
  assert.match(prediction.total.reason, /kapsamı düşük/);
});

test('takım payında eksik eşleşmiş metrikler nötr kabul edilir ve ağırlık kaydırmaz', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    xgHome: 2, xgAway: 0,
    shotsOnTargetHome: 4, shotsOnTargetAway: 0,
    shotsHome: null, shotsAway: null,
    dangerousAttacksHome: null, dangerousAttacksAway: null,
    attacksHome: null, attacksAway: null,
    possessionHome: null, possessionAway: null
  };
  const prediction = predictHalfMarkets(stats, match('fixed-team-share', 0, 0, 30), 1);
  assert.equal(prediction.home.available, true);
  assert.equal(prediction.away.available, true);
  assert.equal(prediction.home.metricCoverage, 75);
  assert.ok(prediction.home.olur > prediction.away.olur);
});

test('gerçek xG yoksa toplam gol pazarı kapanır, takım payları mevcut baskı verisiyle korunur', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    shots: 18,
    shotsHome: 11,
    shotsAway: 7,
    shotsOnTarget: 7,
    shotsOnTargetHome: 5,
    shotsOnTargetAway: 2,
    dangerousAttacks: 64,
    dangerousAttacksHome: 39,
    dangerousAttacksAway: 25,
    attacks: 110,
    attacksHome: 62,
    attacksAway: 48,
    possession: 56,
    possessionHome: 56,
    possessionAway: 44
  };
  const result = predictHalfMarkets(stats, match('missing-real-xg'), 1);
  assert.equal(result.total.available, false);
  assert.equal(result.home.available, true);
  assert.equal(result.away.available, true);
  assert.match(result.total.reason, /xG/);
  assert.equal(result.home.independentMarket, true);
  assert.equal(result.away.independentMarket, true);
});

test('xG değeri sıfırsa eksik veri sayılmaz', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    xg: 0,
    xgHome: 0,
    xgAway: 0,
    shots: 8,
    shotsHome: 5,
    shotsAway: 3,
    shotsOnTarget: 2,
    shotsOnTargetHome: 1,
    shotsOnTargetAway: 1,
    dangerousAttacks: 20,
    dangerousAttacksHome: 12,
    dangerousAttacksAway: 8,
    attacks: 50,
    attacksHome: 28,
    attacksAway: 22,
    possession: 50,
    possessionHome: 50,
    possessionAway: 50
  };
  const result = predictHalfMarkets(stats, match('zero-real-xg'), 1);
  assert.equal(result.total.available, true);
});

function resetHistory() {
  predictionHistory.splice(0, predictionHistory.length);
  lastSnapshot.clear();
}

function match(id, homeScore = 0, awayScore = 0, minute = 30) {
  return {
    id,
    home: 'Ev Sahibi',
    away: 'Deplasman',
    league: 'Test Ligi',
    homeScore,
    awayScore,
    minute,
    addedMinute: 0
  };
}

test('devre arası ve maç sonu skoruyla altı pazar doğru sonuçlandırılır', () => {
  const { resolveHalfTimePredictions, predictionHistory } = require('../server');
  resetHistory();
  const matchId = 'six-market-resolution';
  const markets = [
    ['first_half_total', 0, true],
    ['first_half_home', 0, true],
    ['first_half_away', 0, false],
    ['second_half_total', 2, true],
    ['second_half_home', 1, true],
    ['second_half_away', 1, false]
  ];
  for (const [predictionType, goalsSoFar] of markets) {
    predictionHistory.push({
      matchId, predictionType, goalsSoFar, outcome: null
    });
  }

  assert.equal(
    resolveHalfTimePredictions(matchId, 3, 1, { home: 1, away: 0, total: 1 }),
    true
  );
  for (const [predictionType, , expected] of markets) {
    const row = predictionHistory.find(item => item.predictionType === predictionType);
    assert.equal(row.outcome, expected, predictionType);
  }
});

test('devre arası kaydı veya geçerli son skor yoksa altı pazar çözülmez', () => {
  const { resolveHalfTimePredictions, predictionHistory } = require('../server');
  resetHistory();
  const matchId = 'missing-halftime-resolution';
  const markets = [
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'
  ];
  for (const predictionType of markets) {
    predictionHistory.push({
      matchId, predictionType, goalsSoFar: 0, outcome: null
    });
  }

  assert.equal(resolveHalfTimePredictions(matchId, 2, 1, null), false);
  assert.equal(
    resolveHalfTimePredictions(matchId, null, 1, { home: 0, away: 0, total: 0 }),
    false
  );
  assert.equal(
    resolveHalfTimePredictions(matchId, '', 1, { home: 0, away: 0, total: 0 }),
    false
  );
  assert.equal(
    resolveHalfTimePredictions(matchId, 0, 0, { home: 1, away: 0, total: 1 }),
    false
  );
  assert.equal(
    resolveHalfTimePredictions(matchId, 2, 1, { home: 1, away: 0, total: 9 }),
    false
  );
  assert.ok(predictionHistory.every(row => row.outcome === null));
});

test('maç olayları farklı sağlayıcı alanlarından Android zaman çizelgesine uyarlanır', () => {
  const { normalizeMatchEvents } = require('../server');
  const m = {
    home: 'Ev Sahibi',
    away: 'Deplasman',
    providerTeamIds: { pitchapi: { home: 'h1', away: 'a1' } }
  };
  const events = normalizeMatchEvents({
    data: { events: [
      {
        time: { minute: 72, added: 4 },
        type: { name: 'Goal' },
        description: 'Normal Goal',
        team: { id: 'h1', name: 'Ev Sahibi' },
        player: { name: 'Oyuncu A' }
      },
      {
        elapsed: 18,
        event_type: 'Yellow Card',
        team_id: 'a1',
        team_name: 'Deplasman',
        player_name: 'Oyuncu B'
      },
      {
        minute: 63,
        type: 'Card',
        detail: 'Red Card',
        team: { id: 'a1', name: 'Deplasman' }
      },
      {
        minute: 51,
        type: 'Corner',
        team: { id: 'h1', name: 'Ev Sahibi' }
      }
    ] }
  }, m);

  assert.equal(events.length, 4);
  assert.equal(events[0].minute, '18');
  assert.equal(events[0].side, 'away');
  assert.equal(events[0].type, 'Yellow Card');
  assert.equal(events[0].player.name, 'Oyuncu B');
  assert.equal(events[1].minute, '51');
  assert.equal(events[1].type, 'Corner');
  assert.equal(events[1].side, 'home');
  assert.equal(events[2].minute, '63');
  assert.equal(events[2].type, 'Card');
  assert.equal(events[2].detail, 'Red Card');
  assert.equal(events[2].side, 'away');
  assert.equal(events[3].minute, '72');
  assert.equal(events[3].addedMinute, '4');
  assert.equal(events[3].side, 'home');
  assert.equal(events[3].type, 'Goal');
  assert.equal(events[3].detail, 'Normal Goal');
  assert.equal(events[3].player.name, 'Oyuncu A');
});

test('PitchAPI season results produce a points table and last-five form', () => {
  const { buildPitchApiTable } = require('../server');
  const fixtures = [
    { id: 'r1', home_team: { id: 'a', name: 'Team A' }, away_team: { id: 'b', name: 'Team B' }, score_home: 2, score_away: 0, status: 'finished', time_utc: '2026-12-01T18:00:00Z' },
    { id: 'r2', home_team: { id: 'b', name: 'Team B' }, away_team: { id: 'c', name: 'Team C' }, score_home: 1, score_away: 1, status: 'finished', time_utc: '2026-12-05T18:00:00Z' },
    { id: 'r3', home_team: { id: 'a', name: 'Team A' }, away_team: { id: 'c', name: 'Team C' }, score_home: 0, score_away: 1, status: 'finished', time_utc: '2026-12-10T18:00:00Z' }
  ];
  const table = buildPitchApiTable(fixtures);
  assert.equal(table[0].team.name, 'Team C');
  assert.equal(table[0].points, 4);
  assert.equal(table[1].team.name, 'Team A');
  assert.equal(table[1].points, 3);
  assert.equal(table[1].formGuide, 'WL');
  assert.equal(table[2].team.name, 'Team B');
  assert.equal(table[2].points, 1);
});

test('GOAL API generic provider keys do not hide nested statistic labels', () => {
  const { normalizeGoalApiStats, summarizeMatchStats } = require('../server');
  const normalized = normalizeGoalApiStats({
    match: {
      fullTime: [
        { key: 'metric_1', name: 'Total Shots', home: 8, away: 3 },
        { key: 'metric_2', type: { key: 'type_8', name: 'Corners' }, home: 5, away: 2 },
        { key: 'metric_3', stat_name: 'Expected Goals', home: 1.1, away: 0.4 }
      ]
    }
  }, match('goal-generic-labels'), 0);
  const summary = summarizeMatchStats([normalized]);
  assert.equal(summary.shotsHome, 8);
  assert.equal(summary.shotsAway, 3);
  assert.equal(summary.cornersHome, 5);
  assert.equal(summary.cornersAway, 2);
  assert.equal(summary.xgHome, 1.1);
  assert.equal(summary.xgAway, 0.4);
});

test('GOAL API full-time totals are not mislabeled as second-half statistics', () => {
  const { normalizeGoalApiStats, halfStats, summarizeMatchStats } = require('../server');
  const m = match('goal-fulltime-not-second-half', 0, 0, 60);
  const normalized = normalizeGoalApiStats({
    match: {
      fullTime: [
        { type: 'Total Shots', home: 12, away: 5 },
        { type: 'Corners', home: 7, away: 2 },
        { type: 'Expected Goals', home: 1.4, away: 0.6 }
      ]
    }
  }, m, 2);
  const second = halfStats([normalized], 2, m);
  const overall = summarizeMatchStats([normalized], m);
  assert.equal(second.shots, null);
  assert.equal(second.shotsHome, null);
  assert.equal(second.cornersHome, null);
  assert.equal(second.xg, null);
  assert.equal(overall.shotsHome, 12);
  assert.equal(overall.shotsAway, 5);
  assert.equal(overall.cornersHome, 7);
  assert.equal(overall.xgHome, 1.4);
});

test('GOAL API fullTime home-away statistics payload is normalized into team splits', () => {
  const { normalizeGoalApiStats, summarizeMatchStats } = require('../server');
  const m = match('goal-pair-payload');
  const payload = {
    match: {
      fullTime: [
        { type: 'Total Shots', home: 9, away: 4 },
        { type: 'Shots on Target', home: 5, away: 2 },
        { type: 'Ball Possession', home: '61%', away: '39%' },
        { type: 'Expected Goals', home: 1.4, away: 0.5 }
      ]
    }
  };
  const normalized = normalizeGoalApiStats(payload, m, 2);
  const summary = summarizeMatchStats([normalized], m);
  assert.equal(summary.shotsHome, 9);
  assert.equal(summary.shotsAway, 4);
  assert.equal(summary.shotsOnTargetHome, 5);
  assert.equal(summary.shotsOnTargetAway, 2);
  assert.equal(summary.possessionHome, 61);
  assert.equal(summary.possessionAway, 39);
  assert.equal(summary.xgHome, 1.4);
  assert.equal(summary.xgAway, 0.5);
  assert.deepEqual(normalized.periods, []);
});

test('yerel AI yedek yanıtı yalnızca gerçek maç verisini kullanır', () => {
  const { localAiReply } = require('../server');
  const reply = localAiReply(
    'Bu maçta gol olur mu?',
    { ...match('ai-fallback', 1, 0, 38), home: 'Ev Sahibi', away: 'Deplasman' },
    {
      currentHalf: 1,
      firstHalf: {
        total: { available: true, olur: 60, olmaz: 40 },
        home: { available: true, olur: 70 },
        away: { available: true, olur: 30 }
      },
      statistics: { shotsHome: 8, shotsAway: 3, xgHome: 1.1, xgAway: 0.4 }
    }
  );
  assert.match(reply, /Ev Sahibi - Deplasman/);
  assert.match(reply, /gol olur: %60/);
  assert.match(reply, /ev sahibi %70, deplasman %30/);
});

test('PitchAPI fikstür sağlayıcı kimliklerini takım ve lig detayları için saklar', () => {
  const { normalizeMatch } = require('../server');
  const normalized = normalizeMatch({
    id: 'pitch-match-1',
    home_team: { id: 'home-team-1', name: 'Ev Sahibi' },
    away_team: { id: 'away-team-1', name: 'Deplasman' },
    league: { id: 'league-1', name: 'Test Ligi' },
    time_utc: '2026-12-18T18:00:00Z'
  });
  assert.equal(normalized.providerMatchIds.pitchapi, 'pitch-match-1');
  assert.equal(normalized.providerLeagueIds.pitchapi, 'league-1');
  assert.equal(normalized.providerTeamIds.pitchapi.home, 'home-team-1');
  assert.equal(normalized.providerTeamIds.pitchapi.away, 'away-team-1');
});

test('eski devre tahmini gerçek xG olmadan şutlardan sahte xG üretmez', () => {
  const { predict } = require('../server');
  const result = predict({
    shots: 16,
    shotsOnTarget: 6
  }, match('legacy-half-no-xg', 0, 0, 35), 1);
  assert.equal(result.available, false);
  assert.match(result.reason, /Gerçek xG/);

  const zeroXg = predict({ xg: 0 }, match('legacy-half-zero-xg', 0, 0, 35), 1);
  assert.equal(zeroXg.available, true);
});

test('kalan maç pazarı kalibrasyon ve performans raporlarına dahil edilir', () => {
  const { calibrationSummary, performanceSummary, predictionHistory } = require('../server');
  resetHistory();
  predictionHistory.push({
    matchId: 'remaining-market-report',
    predictionType: 'remaining_match',
    probability: 65,
    outcome: true,
    minute: 70,
    createdAt: '2026-12-18T20:00:00.000Z',
    resolvedAt: '2026-12-18T21:00:00.000Z'
  });
  assert.equal(calibrationSummary().byMarket.remaining_match.resolved, 1);
  assert.equal(performanceSummary().count, 1);
});

test('eski canlı analiz tahminleri API görünümünde kullanılamaz hale gelir', () => {
  const { analysisForMatch } = require('../server');
  const match = { id: 'stale-analysis', status: 'live', live: true, providerStale: false };
  const fresh = {
    updatedAt: new Date(1_000_000).toISOString(),
    firstHalf: { total: { available: true } },
    secondHalf: { total: { available: true } },
    remainingMatch: { available: true }
  };
  assert.equal(
    analysisForMatch(match, fresh, 1_100_000, 1).remainingMatch.available,
    true
  );

  const stale = analysisForMatch(match, fresh, 1_300_001, 1);
  assert.equal(stale.dataFreshness, 'provider_stale');
  assert.equal(stale.statisticsStale, true);
  assert.equal(stale.firstHalf.total.available, false);
  assert.equal(stale.secondHalf.total.available, false);
  assert.equal(stale.remainingMatch.available, false);

  const providerStale = analysisForMatch(
    { ...match, providerStale: true }, fresh, 1_000_001, 1
  );
  assert.equal(providerStale.remainingMatch.available, false);
});

test('önbellekten gelen eski istatistikler canlı tahmin kaynaklarından çıkarılır', () => {
  const { freshStatsSources, markCachedStatsStale } = require('../server');
  const current = { stats: [{ key: 'xg', value: 1.2 }] };
  const cached = markCachedStatsStale(
    { stats: [{ key: 'xg', value: 0.4 }] },
    Date.now() - 5 * 60 * 1000
  );
  const result = freshStatsSources([current, cached, null, { stale: true }]);
  assert.deepEqual(result, [current]);
  assert.equal(cached.statsStale, true);
  assert.ok(cached.statsAgeMs >= 5 * 60 * 1000);
});

test('kalan maç tahmini gerçek xG olmadan şutlardan sahte xG üretmez', () => {
  const { predictRemainingMatch } = require('../server');
  const result = predictRemainingMatch({
    shots: 18,
    shotsOnTarget: 7,
    dangerousAttacks: 55,
    attacks: 100,
    possession: 58
  }, match('remaining-no-xg', 0, 0, 62));
  assert.equal(result.available, false);
  assert.match(result.reason, /Gerçek xG/);
});

test('kalan maç tahmini altı sabit ağırlığı korur ve düşük kapsamda kapanır', () => {
  const { predictRemainingMatch } = require('../server');
  const lowCoverage = predictRemainingMatch({
    xg: 1.2
  }, match('remaining-low-coverage', 0, 0, 62));
  assert.equal(lowCoverage.available, false);
  assert.equal(lowCoverage.metricCoverage, 50);

  const sufficient = predictRemainingMatch({
    xg: 1.2,
    shotsOnTarget: 6,
    shots: 12,
    dangerousAttacks: 55,
    attacks: 100,
    possession: 58
  }, match('remaining-sufficient', 0, 0, 62));
  assert.equal(sufficient.available, true);
  assert.equal(sufficient.metricCoverage, 100);
  assert.equal(sufficient.olur + sufficient.olmaz, 100);
});

test('maçın kalanına ait tahmin maç sonu toplam skoruyla çözülür', () => {
  resetHistory();
  saveSnapshot(match('remaining-1'), 'remaining_match', {
    available: true,
    olur: 64.2
  }, 0);

  resolvePredictions('remaining-1', 'remaining_match', 1);

  assert.equal(predictionHistory.length, 1);
  assert.equal(predictionHistory[0].predictionType, 'remaining_match');
  assert.equal(predictionHistory[0].outcome, true);
});

test('ikinci yarı tahmini yalnızca ikinci yarı golleriyle çözülür', () => {
  resetHistory();
  saveSnapshot(match('second-half-1', 1, 0, 62), 'second_half_total', {
    available: true,
    olur: 62.5
  }, 0);

  resolvePredictions('second-half-1', 'second_half_total', 1);

  assert.equal(predictionHistory[0].outcome, true);
});

test('ilk yarı gol tahmini devre arasındaki toplam skorla çözülür', () => {
  resetHistory();
  saveSnapshot(match('first-half-1'), 'first_half_total', {
    available: true,
    olur: 51
  }, 0);

  resolvePredictions('first-half-1', 'first_half_total', 1);

  assert.equal(predictionHistory[0].outcome, true);
});

test('altı pazarın tamamı kendi devre ve takım skoruyla ayrı çözülür', () => {
  resetHistory();
  const m = match('six-market-resolution', 1, 1, 70);
  const markets = [
    ['first_half_total', 1, 2, true],
    ['first_half_home', 0, 1, true],
    ['first_half_away', 1, 1, false],
    ['second_half_total', 0, 1, true],
    ['second_half_home', 0, 0, false],
    ['second_half_away', 0, 1, true]
  ];

  for (const [type, baseline, finalScore, expected] of markets) {
    saveSnapshot(m, type, { available: true, olur: 60 }, baseline);
    resolvePredictions(m.id, type, finalScore);
    const row = predictionHistory.find(item => item.predictionType === type);
    assert.equal(row.outcome, expected, type);
  }
});

test('ondalıklı dönem bitiş skoru tahmini kalibrasyona yazılmaz', () => {
  resetHistory();
  saveSnapshot(match('fractional-period-score'), 'first_half_total', {
    available: true,
    olur: 60
  }, 0);

  resolvePredictions('fractional-period-score', 'first_half_total', 0.5);

  assert.equal(predictionHistory[0].outcome, null);
  assert.equal(predictionHistory[0].resolvedAt, undefined);
});

test('eksik veya bozuk dönem bitiş skoru tahmini yanlışlıkla olmaz diye çözmez', () => {
  resetHistory();
  saveSnapshot(match('missing-final-score'), 'first_half_total', {
    available: true,
    olur: 60
  }, 0);

  resolvePredictions('missing-final-score', 'first_half_total', null);
  resolvePredictions('missing-final-score', 'first_half_total', 'not-a-score');

  assert.equal(predictionHistory[0].outcome, null);
  assert.equal(predictionHistory[0].resolvedAt, undefined);
});

test('toplam gol olasılığı ayrı, ev/deplasman takım payları gol olursa birbirini tamamlar', () => {
  const prediction = require('../server').predictHalfMarkets({
    xg: 2,
    xgHome: 1.8,
    xgAway: 0.2
  }, match('team-probabilities', 0, 0, 30), 1);

  // xG alone supplies only half of the fixed six-metric model; do not
  // present a total-goal estimate as fully supported by the missing metrics.
  assert.equal(prediction.total.available, false);
  assert.equal(prediction.home.available, true);
  assert.equal(prediction.away.available, true);
  assert.equal(prediction.home.independentMarket, true);
  assert.equal(prediction.away.independentMarket, true);
  assert.ok(prediction.home.olur > prediction.away.olur);
  assert.equal(prediction.home.olur + prediction.home.olmaz, 100);
  assert.equal(prediction.away.olur + prediction.away.olmaz, 100);
  assert.notEqual(prediction.home.olur + prediction.away.olur, 100);
});

test('xG yoksa isabetli şut ve baskı metrikleri takım payına entegre edilir', () => {
  const prediction = require('../server').predictHalfMarkets({
    shotsOnTargetHome: 6,
    shotsOnTargetAway: 2,
    dangerousAttacksHome: 30,
    dangerousAttacksAway: 10,
    attacksHome: 55,
    attacksAway: 45
  }, match('pressure-share', 0, 0, 30), 1);

  assert.equal(prediction.home.available, true);
  assert.equal(prediction.away.available, true);
  assert.equal(prediction.home.independentMarket, true);
  assert.equal(prediction.away.independentMarket, true);
  assert.equal(prediction.home.olur + prediction.home.olmaz, 100);
  assert.equal(prediction.away.olur + prediction.away.olmaz, 100);
  assert.match(prediction.home.method, /isabetli şut/);
  assert.match(prediction.home.method, /tehlikeli atak/);
});

test('geçersiz şut ve xG değerleri NaN olasılık üretmez', () => {
  const prediction = require('../server').predictHalfMarkets({
    xg: 'veri-yok',
    xgHome: 'NaN',
    xgAway: 'bilinmiyor',
    shotsOnTargetHome: 'NaN',
    shotsOnTargetAway: 'bilinmiyor',
    shotsHome: '—',
    shotsAway: 'bilinmiyor'
  }, match('invalid-numeric-stats', 0, 0, 30), 1);

  assert.equal(prediction.total.available, false);
  assert.equal(prediction.home.available, false);
  assert.equal(prediction.away.available, false);
  assert.equal(Number.isFinite(prediction.total.olur), false);
});

test('eksik takım istatistiği sıfır kabul edilerek sahte gol payı üretmez', () => {
  const prediction = require('../server').predictHalfMarkets({
    xg: 2,
    xgHome: null,
    xgAway: 1
  }, match('missing-home-split', 0, 0, 30), 1);

  assert.equal(prediction.total.available, false);
  assert.equal(prediction.home.available, false);
  assert.equal(prediction.away.available, false);
});

test('PitchAPI takım dizisindeki istatistikler ev ve deplasmana ayrılır', () => {
  const { summarizeMatchStats } = require('../server');
  const source = {
    teams: [
      { team: { name: 'Ev Sahibi' }, statistics: [
        { key: 'total_shots', value: '9' },
        { key: 'shots_on_target', value: '4' }
      ]},
      { team: { name: 'Deplasman' }, statistics: [
        { key: 'total_shots', value: '5' },
        { key: 'shots_on_target', value: '2' }
      ]}
    ]
  };
  const summary = summarizeMatchStats([source], match('pitchapi-team-stats'));
  assert.equal(summary.shotsHome, 9);
  assert.equal(summary.shotsAway, 5);
  assert.equal(summary.shotsOnTargetHome, 4);
  assert.equal(summary.shotsOnTargetAway, 2);
});

test('takım istatistiği yoksa ev/deplasman gol tahmini uydurulmaz', () => {
  const prediction = require('../server').predictHalfMarkets({
    xg: 1.2
  }, match('team-stats-missing', 0, 0, 30), 1);

  assert.equal(prediction.home.available, false);
  assert.equal(prediction.away.available, false);
});

test('GOAL API takım istatistikleri ev/deplasman olarak ayrıştırılır', () => {
  const { normalizeGoalApiStats, summarizeMatchStats } = require('../server');
  const normalized = normalizeGoalApiStats({
    statistics: [
      { team: { name: 'Ev Sahibi' }, statistics: [
        { type: 'Total Shots', value: 8 },
        { type: 'Shots on Goal', value: 3 }
      ]},
      { team: { name: 'Deplasman' }, statistics: [
        { type: 'Total Shots', value: 4 },
        { type: 'Shots on Goal', value: 1 }
      ]}
    ]
  }, match('goal-api-stats', 0, 0, 30));

  const summary = summarizeMatchStats([normalized]);
  assert.equal(summary.shotsHome, 8);
  assert.equal(summary.shotsAway, 4);
  assert.equal(summary.shotsOnTargetHome, 3);
  assert.equal(summary.shotsOnTargetAway, 1);

  const keyedSides = normalizeGoalApiStats({
    home: { statistics: [{ type: 'Total Shots', value: 7 }] },
    away: { statistics: [{ type: 'Total Shots', value: 2 }] }
  }, match('goal-api-keyed-sides', 0, 0, 30));
  const keyedSummary = summarizeMatchStats([keyedSides]);
  assert.equal(keyedSummary.shotsHome, 7);
  assert.equal(keyedSummary.shotsAway, 2);
});

test('GOAL API takım istatistikleri isim farklı olsa bile sağlayıcı takım IDsiyle eşleşir', () => {
  const { normalizeGoalApiStats, summarizeMatchStats } = require('../server');
  const m = {
    ...match('provider-team-id-match'),
    providerTeamIds: {
      goal: { home: 'goal-home-42', away: 'goal-away-84' }
    }
  };
  const normalized = normalizeGoalApiStats({
    statistics: [
      { team: { id: 'goal-home-42', name: 'Home Club Alias' }, statistics: [
        { type: 'Total Shots', value: 7 }
      ]},
      { team: { id: 'goal-away-84', name: 'Away Club Alias' }, statistics: [
        { type: 'Total Shots', value: 3 }
      ]}
    ]
  }, m);
  const summary = summarizeMatchStats([normalized], m);
  assert.equal(summary.shotsHome, 7);
  assert.equal(summary.shotsAway, 3);
});

test('aynı maçın ilk ve ikinci yarı pazarları ayrı kayıt oluşturur', () => {
  resetHistory();
  const m = match('types-1');
  saveSnapshot(m, 'first_half_total', { available: true, olur: 50 }, 0);
  saveSnapshot(m, 'first_half_home', { available: true, olur: 55 }, 0);
  saveSnapshot(m, 'second_half_total', { available: true, olur: 70 }, 0);

  assert.deepEqual(
    predictionHistory.map(row => row.predictionType),
    ['first_half_total', 'first_half_home', 'second_half_total']
  );
});

test('snapshot dedupe tam uzatma dakikasını kullanır ve yeniden başlatma anahtarıyla uyumludur', () => {
  resetHistory();
  const first = { ...match('stoppage-bucket-1', 0, 0, 45), addedMinute: 5 };
  const sameElapsedBucket = { ...match('stoppage-bucket-1', 0, 0, 50), addedMinute: 0 };

  saveSnapshot(first, 'first_half_total', { available: true, olur: 55 }, 0);
  saveSnapshot(sameElapsedBucket, 'first_half_total', { available: true, olur: 54 }, 0);
  assert.equal(predictionHistory.length, 1);

  resetHistory();
  const carriedClock = { ...match('stoppage-bucket-2', 0, 0, 44), addedMinute: 17 };
  const normalizedClock = { ...match('stoppage-bucket-2', 0, 0, 61), addedMinute: 0 };
  saveSnapshot(carriedClock, 'second_half_total', { available: true, olur: 55 }, 0);
  saveSnapshot(normalizedClock, 'second_half_total', { available: true, olur: 54 }, 0);
  assert.equal(predictionHistory.length, 1);
});

test('canlı tahminler aynı skor ve beş dakikalık aralıkta tek, skor değişince yeni kayıt olur', () => {
  resetHistory();
  saveSnapshot(match('goal-reset-1', 0, 0, 35), 'first_half_total', {
    available: true,
    olur: 60
  }, 0);

  // Aynı skor ve dakika kovasındaki tekrar yeni kayıt oluşturmamalı.
  saveSnapshot(match('goal-reset-1', 0, 0, 35), 'first_half_total', {
    available: true,
    olur: 59
  }, 0);

  // Gol sonrası skor değiştiği için yeni tahmin geçmişe yazılmalı.
  saveSnapshot(match('goal-reset-1', 1, 0, 36), 'first_half_total', {
    available: true,
    olur: 48
  }, 1);

  assert.equal(predictionHistory.length, 2);
  assert.equal(predictionHistory[0].goalsSoFar, 0);
  assert.equal(predictionHistory[1].goalsSoFar, 1);

  resolvePredictions('goal-reset-1', 'first_half_total', 1);
  assert.equal(predictionHistory[0].outcome, true);
  assert.equal(predictionHistory[1].outcome, false);
});

test('aynı maçtaki farklı pazar kayıtları benzersiz kimlik alır', () => {
  resetHistory();
  const m = match('unique-id-1');
  saveSnapshot(m, 'first_half_total', { available: true, olur: 50 }, 0);
  saveSnapshot(m, 'first_half_home', { available: true, olur: 51 }, 0);

  assert.equal(predictionHistory.length, 2);
  assert.notEqual(predictionHistory[0].id, predictionHistory[1].id);
});

test('geçersiz skor toplam gol sayısı olarak kabul edilmez', () => {
  assert.equal(totalGoals({ homeScore: 'bilinmiyor', awayScore: 1 }), null);
  assert.equal(totalGoals({ homeScore: '', awayScore: 1 }), null);
  assert.equal(totalGoals({ homeScore: '2', awayScore: 1 }), 3);
  assert.equal(totalGoals({ homeScore: 1.5, awayScore: 1 }), null);
  assert.equal(totalGoals({ homeScore: 2, awayScore: '0.5' }), null);
});

test('maçın kalanına ait tahmin istatistik yoksa kullanılamaz olarak döner', () => {
  const prediction = predictRemainingMatch({}, match('no-stats'));
  assert.equal(prediction.available, false);
});

test('devre arası skoru yalnızca HT durumunda yakalanır ve geç gelen skorla güncellenir', () => {
  const { halfTimeScores, halfTimeGoals } = require('../server');
  const matchId = 'late-halftime-score-correction';
  const previousScore = halfTimeScores.get(matchId);
  const previousGoals = halfTimeGoals.get(matchId);
  try {
    halfTimeScores.delete(matchId);
    halfTimeGoals.delete(matchId);

    assert.equal(captureHalfTimeScore(matchId, 0, 0, 0), true);
    assert.deepEqual(halfTimeScores.get(matchId), { home: 0, away: 0, total: 0 });
    assert.equal(captureHalfTimeScore(matchId, 1, 0, 0), true);
    assert.deepEqual(halfTimeScores.get(matchId), { home: 1, away: 0, total: 1 });
    assert.equal(halfTimeGoals.get(matchId), 1);

    // First score observed after halftime is not a valid halftime baseline.
    assert.equal(captureHalfTimeScore(matchId, 2, 0, 2), false);
    assert.deepEqual(halfTimeScores.get(matchId), { home: 1, away: 0, total: 1 });
  } finally {
    if (previousScore === undefined) halfTimeScores.delete(matchId);
    else halfTimeScores.set(matchId, previousScore);
    if (previousGoals === undefined) halfTimeGoals.delete(matchId);
    else halfTimeGoals.set(matchId, previousGoals);
  }
});

test('devre arası skoru düzeltilince daha önce çözülmüş ilk yarı sonuçları yeniden hesaplanır', () => {
  const { predictionHistory, resolvePredictions } = require('../server');
  const matchId = 'corrected-halftime-outcome';
  const rows = [
    { matchId, predictionType: 'first_half_total', goalsSoFar: 0, outcome: false, resolved: true },
    { matchId, predictionType: 'first_half_home', goalsSoFar: 0, outcome: false, resolved: true },
    { matchId, predictionType: 'first_half_away', goalsSoFar: 0, outcome: false, resolved: true }
  ];
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(...rows);
    resolvePredictions(matchId, 'first_half_total', 1, true);
    resolvePredictions(matchId, 'first_half_home', 1, true);
    resolvePredictions(matchId, 'first_half_away', 0, true);
    assert.deepEqual(
      predictionHistory.slice(originalLength).map(row => row.outcome),
      [true, true, false]
    );
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('ilk yarı skoru yalnızca gerçek devre arası gözlemlenince sonuçlandırılır', () => {
  assert.equal(hasReliableHalfTimeBoundary(0, 1), true);
  assert.equal(hasReliableHalfTimeBoundary(2, 0), true);
  assert.equal(hasReliableHalfTimeBoundary(2, 1), false);
  assert.equal(hasReliableHalfTimeBoundary(2, null), false);
});

test('devre durumları doğru sınıflandırılır', () => {
  assert.equal(currentHalf({ minute: 20, status: 'first_half' }, null), 1);
  assert.equal(currentHalf({ minute: 45, status: 'halftime' }, null), 0);
  assert.equal(currentHalf({ minute: 70, status: 'second_half' }, null), 2);
});

test('44+17 gibi taşınmış canlı saat ikinci yarı görünümüne ilerletilir', () => {
  const { applyEstimatedClock } = require('../live-clock');
  const base = {
    live: true,
    status: 'started',
    minute: 44,
    addedMinute: 17,
    clockAnchorMinute: 44,
    clockAnchorAddedMinute: 17,
    clockUpdatedAt: '2026-12-20T12:00:00.000Z'
  };
  const immediate = applyEstimatedClock(base, Date.parse('2026-12-20T12:00:00.000Z'));
  assert.equal(immediate.minute, 61);
  assert.equal(immediate.addedMinute, 0);
  // The analysis receives the original provider period too. It can remain
  // stale at first_half even after the visible clock has been normalized.
  assert.equal(currentHalf(immediate, { clock: { period: 'first_half' } }), 2);

  const withoutAnchor = applyEstimatedClock({
    live: true, status: 'started', minute: 44, addedMinute: 17
  });
  assert.equal(withoutAnchor.minute, 61);
  assert.equal(withoutAnchor.addedMinute, 0);

  const advanced = applyEstimatedClock(base, Date.parse('2026-12-20T12:01:00.000Z'));
  assert.equal(advanced.minute, 62);
  assert.equal(advanced.addedMinute, 0);

  const staleFirstHalfStatus = applyEstimatedClock({
    ...base,
    status: 'first_half'
  }, Date.parse('2026-12-20T12:00:00.000Z'));
  assert.equal(staleFirstHalfStatus.minute, 61);
  assert.equal(staleFirstHalfStatus.addedMinute, 0);

  const normalFirstHalfStoppage = applyEstimatedClock({
    live: true, status: 'first_half', minute: 45, addedMinute: 3
  });
  assert.equal(normalFirstHalfStoppage.minute, 45);
  assert.equal(normalFirstHalfStoppage.addedMinute, 3);
});

test('uzatma saati ikinci yarıyı doğru ayırt eder ve normal 45+ uzatmasını korur', () => {
  assert.equal(currentHalf({ minute: 44, addedMinute: 17, status: 'started' }, null), 2);
  assert.equal(currentHalf({ minute: 45, addedMinute: 1, status: 'live' }, null), 1);
  assert.equal(currentHalf({ minute: 45, addedMinute: 6, status: 'live' }, null), 1);
  assert.equal(currentHalf({ minute: 44, addedMinute: 17, status: 'first_half' }, null), 2);
  assert.equal(currentHalf({ minute: 46, addedMinute: 0, status: 'live' }, null), 2);
  // A stale first-half label cannot override a clock carried beyond 60.
  assert.equal(currentHalf({ minute: 44, addedMinute: 17, status: 'first_half' }, null), 2);
});

test('tek devre istatistiği varsa maç toplamı eksik devre verisinin yerine kullanılır', () => {
  const stats = combineMatchStats([{
    first_half: {
      shots: { name: 'shots', home: '5', away: '2' }
    },
    overall: {
      shots: { name: 'shots', home: '10', away: '8' }
    }
  }]);

  assert.equal(stats.shots, 18);
});

test('maç 90+7 uzatmadayken kalan maç tahmini kapanmaz', () => {
  const prediction = predictRemainingMatch(
    { xg: 1.1, shotsOnTarget: 3, shots: 8 },
    { ...match('stoppage-1', 1, 0, 90), addedMinute: 7 }
  );

  assert.equal(prediction.available, true);
  assert.equal(prediction.remainingMinutes, 2);
});

test('ilk yarı uzatma dakikalarında kalan süre hesaplanır', () => {
  const prediction = require('../server').predict(
    { xg: 0.7 },
    { ...match('first-stoppage-1', 0, 0, 45), addedMinute: 6 },
    1
  );

  assert.equal(prediction.available, true);
  assert.equal(prediction.remainingMinutes, 2);
});

test('devre arası baseline ile ikinci yarı kümülatif istatistik farkı hesaplanır', () => {
  const { marketStatsForHalf, halfTimeStats, halfTimeIdentity, halfTimeScores } = require('../server');
  const m = match('second-half-baseline-delta');
  halfTimeIdentity.set(m.id, { home: 'evsahibi', away: 'deplasman' });
  halfTimeScores.set(m.id, { home: 0, away: 0, total: 0 });
  const previous = halfTimeStats.get(m.id);
  halfTimeStats.set(m.id, {
    shots: 10, shotsHome: 6, shotsAway: 4,
    xg: 1, xgHome: 0.6, xgAway: 0.4,
    possessionHome: 58, possessionAway: 42
  });

  try {
    const result = marketStatsForHalf([{
      stats: [
        { key: 'total_shots', home: 18, away: 12 },
        { key: 'xg', home: 1.4, away: 0.8 },
        { key: 'possession', home: 63, away: 37 }
      ]
    }], m, 2);

    assert.equal(result.shots, 20);
    assert.equal(result.shotsHome, 12);
    assert.equal(result.shotsAway, 8);
    assert.ok(Math.abs(result.xg - 1.2) < 1e-9);
    assert.ok(Math.abs(result.xgHome - 0.8) < 1e-9);
    assert.ok(Math.abs(result.xgAway - 0.4) < 1e-9);
    assert.equal(result.possessionHome, null);
    assert.equal(result.possessionAway, null);
  } finally {
    if (previous === undefined) halfTimeStats.delete(m.id);
    else halfTimeStats.set(m.id, previous);
  }
});

test('devre arası baseline değerinden düşük maç toplamı sıfır değil bilinmiyor sayılır', () => {
  const { marketStatsForHalf, halfTimeStats, halfTimeIdentity, halfTimeScores } = require('../server');
  const m = match('provider-counter-reset');
  halfTimeIdentity.set(m.id, { home: 'evsahibi', away: 'deplasman' });
  halfTimeScores.set(m.id, { home: 0, away: 0, total: 0 });
  const previous = halfTimeStats.get(m.id);
  halfTimeStats.set(m.id, {
    shots: 10, shotsHome: 6, shotsAway: 4,
    xg: 1.1, xgHome: 0.7, xgAway: 0.4
  });

  try {
    const result = marketStatsForHalf([{
      stats: [
        { key: 'total_shots', home: 4, away: 3 },
        { key: 'xg', home: 0.2, away: 0.1 }
      ]
    }], m, 2);

    assert.equal(result.shots, null);
    assert.equal(result.shotsHome, null);
    assert.equal(result.shotsAway, null);
    assert.equal(result.xg, null);
    assert.equal(result.xgHome, null);
    assert.equal(result.xgAway, null);
  } finally {
    if (previous === undefined) halfTimeStats.delete(m.id);
    else halfTimeStats.set(m.id, previous);
  }
});

test('devre arası sınırı kaçırılırsa kümülatif toplam ikinci yarı verisi sayılmaz', () => {
  const { marketStatsForHalf, halfTimeStats, halfTimeIdentity } = require('../server');
  const m = match('missed-halftime-boundary');
  halfTimeIdentity.set(m.id, { home: 'evsahibi', away: 'deplasman' });
  const previous = halfTimeStats.get(m.id);
  halfTimeStats.delete(m.id);

  try {
    const cumulativeOnly = marketStatsForHalf([{
      stats: [
        { key: 'total_shots', home: 18, away: 12 },
        { key: 'xg', home: 1.4, away: 0.8 }
      ]
    }], m, 2);

    assert.equal(cumulativeOnly.shots, null);
    assert.equal(cumulativeOnly.xg, null);

    const explicitSecondHalf = marketStatsForHalf([{
      stats: [
        { key: 'total_shots', home: 18, away: 12 }
      ],
      stats_halves: {
        second: [
          { key: 'total_shots', home: 4, away: 3 },
          { key: 'xg', home: 0.5, away: 0.2 }
        ]
      }
    }], m, 2);

    assert.equal(explicitSecondHalf.shots, 7);
    assert.equal(explicitSecondHalf.shotsHome, 4);
    assert.equal(explicitSecondHalf.shotsAway, 3);
    assert.ok(Math.abs(explicitSecondHalf.xg - 0.7) < 1e-9);
  } finally {
    if (previous === undefined) halfTimeStats.delete(m.id);
    else halfTimeStats.set(m.id, previous);
  }
});

test('PitchAPI MatchStats periods yapısı devre şutlarını ayrıştırır', () => {
  const source = {
    periods: [
      {
        period: 'FirstHalf',
        groups: [{ group_name: 'Shooting', items: [
          { key: 'total_shots', title: 'Total shots', home: '4', away: '2', format_type: 'integer' }
        ] }]
      },
      {
        period: 'SecondHalf',
        groups: [{ group_name: 'Shooting', items: [
          { key: 'total_shots', title: 'Total shots', home: '3', away: '1', format_type: 'integer' }
        ] }]
      }
    ]
  };

  assert.equal(halfStats([source], 1).shots, 6);
  assert.equal(halfStats([source], 2).shots, 4);
  assert.equal(combineMatchStats([source]).shots, 10);
});

test('PitchAPI canlı stats_halves.first ve second yapısı ayrıştırılır', () => {
  const source = {
    stats_halves: {
      first: [
        { key: 'total_shots', title: 'Total shots', home: '5', away: '3', format_type: 'integer' }
      ],
      second: [
        { key: 'total_shots', title: 'Total shots', home: '2', away: '4', format_type: 'integer' }
      ]
    }
  };

  assert.equal(halfStats([source], 1).shots, 8);
  assert.equal(halfStats([source], 2).shots, 6);
  assert.equal(combineMatchStats([source]).shots, 14);
});

test('PitchAPI canlı stats toplamları devre ayrımı yoksa kullanılır', () => {
  const source = {
    stats: [
      { key: 'total_shots', title: 'Total shots', home: '9', away: '7', format_type: 'integer' }
    ],
    stats_halves: null
  };

  assert.equal(combineMatchStats([source]).shots, 16);
});


test('korner ve sarı/kırmızı kart istatistikleri devre bazında ayrı korunur', () => {
  const { halfStats } = require('../server');
  const m = match('half-context-events');
  const source = {
    stats_halves: {
      first: [
        { type: 'Corners', home: 4, away: 1 },
        { type: 'Yellow Cards', home: 1, away: 2 },
        { type: 'Red Cards', home: 0, away: 0 }
      ],
      second: [
        { type: 'Corners', home: 3, away: 2 },
        { type: 'Yellow Cards', home: 2, away: 1 },
        { type: 'Red Cards', home: 1, away: 0 }
      ]
    }
  };

  const first = halfStats([source], 1, m);
  const second = halfStats([source], 2, m);

  assert.equal(first.cornersHome, 4);
  assert.equal(first.cornersAway, 1);
  assert.equal(first.yellowCardsHome, 1);
  assert.equal(first.yellowCardsAway, 2);
  assert.equal(first.redCardsHome, 0);
  assert.equal(first.redCardsAway, 0);

  assert.equal(second.cornersHome, 3);
  assert.equal(second.cornersAway, 2);
  assert.equal(second.yellowCardsHome, 2);
  assert.equal(second.yellowCardsAway, 1);
  assert.equal(second.redCardsHome, 1);
  assert.equal(second.redCardsAway, 0);
});

test('maç geneli korner ve kart verileri ev/deplasman ayrımıyla korunur', () => {
  const { summarizeMatchStats } = require('../server');
  const summary = summarizeMatchStats([{
    stats: [
      { type: 'Corners', home: 7, away: 3 },
      { type: 'Yellow Cards', home: 2, away: 4 },
      { type: 'Red Cards', home: 1, away: 0 }
    ]
  }], match('full-context-events'));

  assert.equal(summary.cornersHome, 7);
  assert.equal(summary.cornersAway, 3);
  assert.equal(summary.yellowCardsHome, 2);
  assert.equal(summary.yellowCardsAway, 4);
  assert.equal(summary.redCardsHome, 1);
  assert.equal(summary.redCardsAway, 0);
});


test('korner ve kart etkileri altı kriterin içine alınır, ayrı düzeltme ikinci kez uygulanmaz', () => {
  const { liveEventShareAdjustment } = require('../server');
  assert.equal(liveEventShareAdjustment({}), 0);
  assert.equal(liveEventShareAdjustment({
    cornersHome: 10, cornersAway: 0,
    yellowCardsHome: 0, yellowCardsAway: 0,
    redCardsHome: 0, redCardsAway: 0
  }), 0);
});


test('lig gücü düzeltmesi canlı olay düzeltmesinde ikinci kez uygulanmaz', () => {
  const { liveEventShareAdjustment } = require('../server');
  assert.equal(liveEventShareAdjustment({
    leagueStrengthShareAdjustment: 0.04
  }), 0);
});

test('lig sıralaması ve son beş formu takım gol payına sınırlı etki eder', () => {
  const { leagueStrengthShareAdjustment } = require('../server');
  const standings = [
    { position: 1, team: { name: 'Ev Sahibi' }, formGuide: 'WWDWW' },
    { position: 10, team: { name: 'Deplasman' }, formGuide: 'LLDLL' },
    { position: 11, team: { name: 'Diğer' }, formGuide: 'DDDDD' }
  ];
  const advantage = leagueStrengthShareAdjustment(
    standings, 'Ev Sahibi', 'Deplasman'
  );
  assert.ok(advantage > 0);
  assert.ok(advantage <= 0.04);
  assert.equal(leagueStrengthShareAdjustment(
    standings, 'Bulunmayan', 'Deplasman'
  ), 0);
  assert.equal(leagueStrengthShareAdjustment(
    null, 'Ev Sahibi', 'Deplasman'
  ), 0);
});



test('lig sıralaması ve form düzeltmesi ev/deplasman gol pazarına gerçekten uygulanır', () => {
  const { predictHalfMarkets } = require('../server');
  const base = {
    xg: 1.5, xgHome: 1, xgAway: 0.5,
    shotsOnTargetHome: 4, shotsOnTargetAway: 2,
    shotsHome: 7, shotsAway: 4,
    dangerousAttacksHome: 30, dangerousAttacksAway: 20,
    attacksHome: 55, attacksAway: 45,
    possessionHome: 56, possessionAway: 44
  };
  const m = match('league-share-applied', 0, 0, 25);
  const neutral = predictHalfMarkets(base, m, 1);
  const homeAdvantage = predictHalfMarkets({
    ...base, leagueStrengthShareAdjustment: 0.04
  }, m, 1);
  const awayAdvantage = predictHalfMarkets({
    ...base, leagueStrengthShareAdjustment: -0.04
  }, m, 1);

  assert.ok(homeAdvantage.home.olur > neutral.home.olur);
  assert.ok(homeAdvantage.away.olur < neutral.away.olur);
  assert.ok(awayAdvantage.home.olur < neutral.home.olur);
  assert.ok(awayAdvantage.away.olur > neutral.away.olur);
  assert.equal(homeAdvantage.home.leagueShareAdjustment, 0.04);
});

test('kalibrasyon yeterli örnekte lig verisini, yetersizde genel veriyi kullanır', () => {
  const { calibratePrediction, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 100; i++) {
      predictionHistory.push({
        matchId: 'league-cal-' + i,
        league: 'Test Ligi',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: true
      });
      predictionHistory.push({
        matchId: 'global-cal-' + i,
        league: 'Başka Lig',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: false
      });
    }
    const leagueResult = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_total',
      'Test Ligi'
    );
    assert.equal(leagueResult.calibrationScope, 'league');
    assert.equal(leagueResult.calibrationSamples, 100);
    assert.ok(leagueResult.olur > 60);

    const globalResult = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_total',
      'Örneklemi Olmayan Lig'
    );
    assert.equal(globalResult.calibrationScope, 'global');
    assert.equal(globalResult.calibrationSamples, 200);
    assert.ok(globalResult.olur < 60);
  } finally {
    predictionHistory.splice(originalLength);
  }
});


test('devre arası skor ve istatistik anlık görüntüsü yeniden başlatma için saklanabilir', () => {
  const {
    createHalfTimeStateSnapshot,
    restoreHalfTimeState,
    halfTimeScores,
    halfTimeStats,
    getValidatedHalfTimeState,
    halfTimeIdentity,
    bindHalfTimeIdentity
  } = require('../server');
  const fixture = match('persisted-halftime', 2, 1, 45);
  const stats = {
    shots: 13,
    shotsHome: 8,
    shotsAway: 5,
    cornersHome: 4,
    cornersAway: 2,
    xgHome: 1.1,
    xgAway: 0.6
  };

  halfTimeScores.delete(fixture.id);
  halfTimeStats.delete(fixture.id);
  const saved = createHalfTimeStateSnapshot(fixture, stats, 2, 1);
  assert.equal(saved.predictionType, 'halftime_state');
  assert.equal(saved.goalsSoFar, 3);

  assert.equal(restoreHalfTimeState(saved), true);
  assert.deepEqual(halfTimeScores.get(fixture.id), {
    home: 2,
    away: 1,
    total: 3
  });
  assert.deepEqual(halfTimeStats.get(fixture.id), stats);
  assert.deepEqual(getValidatedHalfTimeState(fixture), {
    score: { home: 2, away: 1, total: 3 }, stats
  });
  assert.equal(getValidatedHalfTimeState({ ...fixture, home: 'Başka Takım' }), null);
  assert.equal(getValidatedHalfTimeState({ ...fixture, home: fixture.away, away: fixture.home }), null);
  assert.equal(bindHalfTimeIdentity({ ...fixture, home: 'Yeni Ev Sahibi', away: 'Yeni Deplasman' }), true);
  assert.equal(halfTimeScores.has(fixture.id), false);
  assert.equal(halfTimeStats.has(fixture.id), false);
  assert.equal(getValidatedHalfTimeState({ ...fixture, home: 'Yeni Ev Sahibi', away: 'Yeni Deplasman' }), null);

  assert.equal(restoreHalfTimeState({
    ...saved,
    home: '',
    away: 'Deplasman'
  }), false);
  assert.equal(restoreHalfTimeState({
    ...saved,
    matchId: 'invalid-halftime',
    score: '{"home":2,"away":1,"total":9,"stats":{}}'
  }), false);
  assert.equal(restoreHalfTimeState({
    ...saved,
    matchId: 'invalid-stats-halftime',
    score: '{"home":2,"away":1,"total":3,"stats":{"xgHome":-1}}'
  }), false);
  assert.equal(halfTimeScores.has('invalid-stats-halftime'), false);
  assert.equal(halfTimeStats.has('invalid-stats-halftime'), false);
  assert.equal(restoreHalfTimeState({
    ...saved,
    matchId: 'array-stats-halftime',
    score: '{"home":2,"away":1,"total":3,"stats":[]}'
  }), false);
  assert.equal(halfTimeScores.has('array-stats-halftime'), false);
  assert.equal(restoreHalfTimeState({
    ...saved,
    matchId: 'fractional-score-halftime',
    score: '{"home":1.5,"away":0,"total":1.5,"stats":{}}'
  }), false);
  assert.equal(halfTimeScores.has('fractional-score-halftime'), false);

  assert.equal(restoreHalfTimeState({
    ...saved,
    score: JSON.stringify({ home: 2, away: 1, total: 3, stats: null })
  }), true);
  assert.equal(halfTimeStats.has(fixture.id), false);

  halfTimeScores.delete(fixture.id);
  halfTimeStats.delete(fixture.id);
  halfTimeIdentity.delete(fixture.id);
});

test('kalibrasyon ve rapor boolean olmayan sonuçları çözülmüş maç saymaz', () => {
  const { calibratePrediction, calibrationSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 19; i++) {
      predictionHistory.push({
        matchId: 'boolean-outcome-' + i,
        league: 'Boolean Test Ligi',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: true
      });
    }
    predictionHistory.push({
      matchId: 'unresolved-undefined',
      league: 'Boolean Test Ligi',
      predictionType: 'first_half_total',
      probability: 60
    });
    predictionHistory.push({
      matchId: 'unresolved-string',
      league: 'Boolean Test Ligi',
      predictionType: 'first_half_total',
      probability: 60,
      outcome: 'pending'
    });

    const calibrated = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_total',
      'Boolean Test Ligi'
    );
    assert.equal(calibrated.calibrated, false);
    assert.equal(calibrated.calibrationSamples, 19);

    const summary = calibrationSummary();
    assert.equal(summary.byMarket.first_half_total.resolved, 19);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('kalibrasyon eski ama daha yakın görünen tahmini seçerek sonuç yanlılığı üretmez', () => {
  const { calibratePrediction, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      {
        matchId: 'latest-forecast-selection',
        league: 'Seçim Yanlılığı Ligi',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: true,
        minute: 12,
        createdAt: '2026-12-20T10:12:00.000Z',
        resolvedAt: '2026-12-20T10:12:10.000Z'
      },
      {
        matchId: 'latest-forecast-selection',
        league: 'Seçim Yanlılığı Ligi',
        predictionType: 'first_half_total',
        probability: 82,
        outcome: false,
        minute: 41,
        createdAt: '2026-12-20T10:41:00.000Z',
        resolvedAt: '2026-12-20T10:41:10.000Z'
      }
    );

    const result = calibratePrediction(
      { available: true, olur: 63, olmaz: 37 },
      'first_half_total',
      'Seçim Yanlılığı Ligi'
    );

    // The latest forecast is 19 points away and must not be replaced by
    // the older 60% snapshot merely because that one is within five points.
    assert.equal(result.calibrated, false);
    assert.equal(result.calibrationSamples, 0);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('kalibrasyon aynı maçın çoklu anlık görüntülerini ayrı maç saymaz', () => {
  const { calibratePrediction, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 30; i++) {
      predictionHistory.push({
        matchId: 'single-match-many-snapshots',
        league: 'Tek Maç Ligi',
        predictionType: 'second_half_total',
        probability: 62 + (i % 3),
        outcome: i % 2 === 0
      });
    }
    const result = calibratePrediction(
      { available: true, olur: 62, olmaz: 38 },
      'second_half_total',
      'Tek Maç Ligi'
    );
    assert.equal(result.calibrated, false);
    assert.equal(result.calibrationSamples, 1);
  } finally {
    predictionHistory.splice(originalLength);
  }
});



test('performans raporu güvenilirlik bantlarında gerçekleşen gol oranını tahmin oranından ayırır', () => {
  const { performanceSummary } = require('../server');
  const rows = [
    { matchId: 'perf-1', predictionType: 'first_half_total', probability: 60, outcome: true, minute: 10, createdAt: '2026-12-18T10:10:00Z' },
    { matchId: 'perf-1', predictionType: 'first_half_total', probability: 70, outcome: false, minute: 40, createdAt: '2026-12-18T10:40:00Z' },
    { matchId: 'perf-1', predictionType: 'second_half_total', probability: 90, outcome: true, minute: 85, createdAt: '2026-12-18T11:25:00Z' },
    { matchId: 'perf-2', predictionType: 'first_half_total', probability: 35, outcome: true, minute: 25, createdAt: '2026-12-18T10:25:00Z' }
  ];
  const summary = performanceSummary(rows);
  assert.equal(summary.count, 3);
  assert.equal(summary.resolvedMarkets, 3);
  assert.ok(Math.abs(summary.brier - ((0.49 + 0.01 + 0.4225) / 3)) < 1e-12);
  assert.ok(Number.isFinite(summary.logLoss));
  assert.equal(summary.buckets[1].count, 1);
  assert.equal(summary.buckets[1].predicted_percent, 35);
  assert.equal(summary.buckets[1].actual_percent, 100);
  assert.equal(summary.buckets[1].threshold_accuracy, 0);
  assert.equal(summary.buckets[3].count, 1);
  assert.equal(summary.buckets[3].actual_percent, 0);
  assert.equal(summary.buckets[4].count, 1);
  assert.equal(summary.buckets[4].actual_percent, 100);
});

test('kalibrasyon raporu aynı maçın eski anlık görüntülerini tekrar saymaz', () => {
  const { calibrationSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      {
        matchId: 'report-match-1', predictionType: 'first_half_total',
        probability: 90, outcome: true, minute: 10, createdAt: '2026-12-18T10:10:00Z'
      },
      {
        matchId: 'report-match-1', predictionType: 'first_half_total',
        probability: 80, outcome: false, minute: 40, createdAt: '2026-12-18T10:40:00Z'
      },
      {
        matchId: 'report-match-2', predictionType: 'first_half_total',
        probability: 70, outcome: true, minute: 35, createdAt: '2026-12-18T10:35:00Z'
      }
    );
    const summary = calibrationSummary();
    assert.equal(summary.byMarket.first_half_total.resolved, 2);
    assert.equal(summary.byMarket.first_half_total.correct, 1);
    assert.equal(summary.byMarket.first_half_total.accuracy, 50);
    assert.equal(summary.resolvedMarkets, 2);
    assert.equal(summary.evaluatedMatches, 2);
  } finally {
    predictionHistory.splice(originalLength);
  }
});


test('tek takımın maç geneli istatistiği toplam gol pazarına tam maç verisi gibi aktarılmaz', () => {
  const { summarizeMatchStats, predictHalfMarkets } = require('../server');
  const summary = summarizeMatchStats([{
    stats: [
      { key: 'expected_goals', home: 1.4 }
    ]
  }], match('one-sided-overall-xg'));
  assert.equal(summary.xgHome, 1.4);
  assert.equal(summary.xgAway, undefined);
  assert.equal(summary.xg, undefined);

  const prediction = predictHalfMarkets(summary, match('one-sided-overall-xg', 0, 0, 25), 1);
  assert.equal(prediction.total.available, false);
});

test('tek takımın devre istatistiği devre toplamı olarak uydurulmaz', () => {
  const { halfStats } = require('../server');
  const result = halfStats([{
    stats_halves: {
      first: [
        { key: 'total_shots', home: 7 }
      ]
    }
  }], 1, match('one-sided-half-stats'));
  assert.equal(result.shotsHome, 7);
  assert.equal(result.shotsAway, null);
  assert.equal(result.shots, null);
});


test('lig durumu, korner ve sarı kartlar toplam gol yoğunluğunu sınırlı değiştirir', () => {
  const {
    contextualTotalGoalAdjustment,
    predictHalfMarkets
  } = require('../server');
  assert.equal(contextualTotalGoalAdjustment({}), 0);
  assert.ok(contextualTotalGoalAdjustment({
    leagueStrengthTotalAdjustment: 0.04,
    cornersHome: 5,
    cornersAway: 4,
    yellowCardsHome: 0,
    yellowCardsAway: 0
  }) > 0);
  assert.ok(contextualTotalGoalAdjustment({
    leagueStrengthTotalAdjustment: -0.04,
    cornersHome: 0,
    cornersAway: 0,
    yellowCardsHome: 4,
    yellowCardsAway: 3
  }) < 0);
  assert.ok(Math.abs(contextualTotalGoalAdjustment({
    leagueStrengthTotalAdjustment: 1,
    cornersHome: 100,
    cornersAway: 100,
    yellowCardsHome: 0,
    yellowCardsAway: 0
  })) <= 0.10);

  const base = {
    xg: 1.2,
    xgHome: 0.7,
    xgAway: 0.5,
    shotsOnTargetHome: 3,
    shotsOnTargetAway: 2,
    shotsHome: 7,
    shotsAway: 5,
    dangerousAttacksHome: 20,
    dangerousAttacksAway: 18,
    attacksHome: 45,
    attacksAway: 42
  };
  const plain = predictHalfMarkets(base, match('context-total-plain', 0, 0, 25), 1);
  const contextual = predictHalfMarkets({
    ...base,
    cornersHome: 5,
    cornersAway: 4,
    leagueStrengthTotalAdjustment: 0.03,
  }, match('context-total-adjusted', 0, 0, 25), 1);
  assert.ok(contextual.total.olur > plain.total.olur);
});

test('lig gücü eksik veriyle tahmin uydurmaz', () => {
  const { leagueStrengthTotalAdjustment } = require('../server');
  assert.equal(leagueStrengthTotalAdjustment(null, 'A', 'B'), 0);
  assert.equal(leagueStrengthTotalAdjustment([
    { position: 1, team: { name: 'A' }, formGuide: 'WWWWW' }
  ], 'A', 'B'), 0);

});


test('altı tahmin pazarı ilk ve ikinci yarıda ayrı ayrı üretilir', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    xg: 1.6,
    xgHome: 1.0,
    xgAway: 0.6,
    shotsOnTargetHome: 4,
    shotsOnTargetAway: 2,
    shotsHome: 8,
    shotsAway: 5,
    dangerousAttacksHome: 24,
    dangerousAttacksAway: 16,
    attacksHome: 50,
    attacksAway: 42,
    possessionHome: 55,
    possessionAway: 45
  };
  const firstHalf = predictHalfMarkets(stats, match('six-markets-first', 0, 0, 30), 1);
  const secondHalf = predictHalfMarkets(stats, match('six-markets-second', 1, 0, 60), 2);

  for (const market of [firstHalf.total, firstHalf.home, firstHalf.away,
    secondHalf.total, secondHalf.home, secondHalf.away]) {
    assert.equal(market.available, true);
    assert.ok(Number.isFinite(market.olur));
    assert.ok(Number.isFinite(market.olmaz));
    assert.ok(market.olur >= 0 && market.olur <= 100);
    assert.ok(market.olmaz >= 0 && market.olmaz <= 100);
    assert.equal(Math.round((market.olur + market.olmaz) * 10) / 10, 100);
  }
  assert.equal(firstHalf.total.half, 1);
  assert.equal(firstHalf.home.half, 1);
  assert.equal(firstHalf.away.half, 1);
  assert.equal(secondHalf.total.half, 2);
  assert.equal(secondHalf.home.half, 2);
  assert.equal(secondHalf.away.half, 2);
});


test('korner ve kart olayları ilk ve ikinci yarının ev/deplasman pazarlarına aktarılır', () => {
  const { predictHalfMarkets } = require('../server');
  const base = {
    xg: 1.4,
    xgHome: 0.8,
    xgAway: 0.6,
    shotsOnTargetHome: 4,
    shotsOnTargetAway: 3,
    shotsHome: 8,
    shotsAway: 7,
    dangerousAttacksHome: 25,
    dangerousAttacksAway: 22,
    attacksHome: 50,
    attacksAway: 48,
    possessionHome: 52,
    possessionAway: 48
  };
  for (const half of [1, 2]) {
    const minute = half === 1 ? 25 : 65;
    const m = match('event-market-half-' + half, 0, 0, minute);
    const plain = predictHalfMarkets(base, m, half);
    const homePressure = predictHalfMarkets({
      ...base, cornersHome: 8, cornersAway: 2,
      yellowCardsHome: 0, yellowCardsAway: 0,
      redCardsHome: 0, redCardsAway: 0
    }, m, half);
    const homeRedCard = predictHalfMarkets({
      ...base, cornersHome: 0, cornersAway: 0,
      yellowCardsHome: 0, yellowCardsAway: 0,
      redCardsHome: 1, redCardsAway: 0
    }, m, half);
    const awayRedCard = predictHalfMarkets({
      ...base, cornersHome: 0, cornersAway: 0,
      yellowCardsHome: 0, yellowCardsAway: 0,
      redCardsHome: 0, redCardsAway: 1
    }, m, half);

    assert.equal(plain.home.available, true);
    assert.equal(plain.away.available, true);
    assert.ok(homePressure.home.olur > plain.home.olur);
    assert.ok(homeRedCard.home.olur < plain.home.olur);
    assert.ok(awayRedCard.home.olur > plain.home.olur);
    for (const result of [homePressure, homeRedCard, awayRedCard]) {
      for (const market of [result.total, result.home, result.away]) {
        assert.equal(market.half, half);
        assert.equal(Math.round((market.olur + market.olmaz) * 10) / 10, 100);
      }
    }
  }
});


test('istatistik ayrıştırıcı genel anahtar yerine geçerli sağlayıcı etiketini bulur', () => {
  const { summarizeMatchStats } = require('../server');
  const m = match('provider-label-fallback');
  const summary = summarizeMatchStats([{
    stats: [
      { key: 'stat_17', name: 'Total Shots', home: 9, away: 4 },
      { key: 'metric_2', type: { key: 'type_8', name: 'Corners' }, home: 6, away: 2 },
      { key: 'unknown', stat_name: 'Expected Goals', home: 1.25, away: 0.45 }
    ]
  }], m);
  assert.equal(summary.shotsHome, 9);
  assert.equal(summary.shotsAway, 4);
  assert.equal(summary.cornersHome, 6);
  assert.equal(summary.cornersAway, 2);
  assert.equal(summary.xgHome, 1.25);
  assert.equal(summary.xgAway, 0.45);
});

test('PitchAPI sağlık kontrolü istatistikleri iç içe sağlayıcı yanıtlarında da tanır', () => {
  const { hasRecognizedPitchStats } = require('../server');

  assert.equal(hasRecognizedPitchStats({
    match_stats: {
      team_stats: {
        home: { total_shots: 8 },
        away: { total_shots: 3 }
      }
    }
  }), true);

  assert.equal(hasRecognizedPitchStats({
    response: {
      statistics: [
        { name: 'Corners', home: 0, away: 0 }
      ]
    }
  }), true);

  assert.equal(hasRecognizedPitchStats({
    events: [{ type: 'yellow_card', minute: 25 }]
  }), false);
});


test('günlük maç tarihi Türkiye saat dilimine göre bitiş gününü esas alır', () => {
  const { dateInTimeZone } = require('../server');
  // 20:30 UTC is 23:30 in Türkiye; 21:30 UTC is the next local day.
  assert.equal(dateInTimeZone('2026-12-18T20:30:00.000Z'), '2026-12-18');
  assert.equal(dateInTimeZone('2026-12-18T21:30:00.000Z'), '2026-12-19');
  assert.equal(dateInTimeZone('2026-12-18T21:30:00.000Z', 'UTC'), '2026-12-18');
  assert.equal(dateInTimeZone('not-a-date'), null);
  assert.equal(dateInTimeZone('2026-12-18T21:30:00.000Z', 'Invalid/Timezone'), null);
});


test('tamamlanmış maç detayları sonuç istatistiklerini ve mevcut olayları korur', () => {
  const { buildCompletedMatchDetails } = require('../server');
  const match = {
    id: 'finished-detail-1',
    home: 'Home FC',
    away: 'Away FC',
    status: 'FT',
    finishedAt: '2026-12-18T20:30:00.000Z',
    finalStatistics: { shotsHome: 8, shotsAway: 4, cornersHome: 5, cornersAway: 2 },
    events: [
      { type: 'Card', detail: 'Red Card', minute: 72, team: { name: 'Away FC' } }
    ]
  };
  const details = buildCompletedMatchDetails(match);
  assert.equal(details.matchId, 'finished-detail-1');
  assert.equal(details.statistics.shotsHome, 8);
  assert.equal(details.events.length, 1);
  assert.equal(details.events[0].side, 'away');
  assert.equal(details.events[0].minute, '72');
  assert.equal(details.lineups, null);

  const restored = buildCompletedMatchDetails({ matchId: 'finished-detail-1' }, {
    matchId: 'finished-detail-1',
    statistics: { shotsHome: 8, shotsAway: 4 },
    events: [{ type: 'Corner', minute: 83, team: { name: 'Home FC' } }]
  });
  assert.equal(restored.events.length, 1);
  assert.equal(restored.events[0].type, 'Corner');
  assert.equal(restored.events[0].minute, '83');
});

test('iç içe PitchAPI takım değerleri gol pazarları ve ev/deplasman tahminleri için ayrıştırılır', () => {
  const {
    halfStats,
    summarizeMatchStats,
    predictHalfMarkets,
    hasRecognizedPitchStats
  } = require('../server');
  const m = match('nested-pitchapi-team-values', 0, 0, 30);
  const source = {
    stats_halves: {
      first: [
        { key: 'expected_goals', home: { value: '1.2' }, away: { value: '0.4' } },
        { key: 'shots_on_target', home: { value: 4 }, away: { value: 2 } },
        { key: 'total_shots', home: { total: 8 }, away: { total: 5 } },
        { key: 'dangerous_attacks', home: { value: 30 }, away: { value: 21 } },
        { key: 'attacks', home: { value: 55 }, away: { value: 43 } },
        { key: 'possession', home: { value: '57%' }, away: { value: '43%' } }
      ]
    }
  };

  assert.equal(hasRecognizedPitchStats(source, m), true);
  const first = halfStats([source], 1, m);
  assert.equal(first.xgHome, 1.2);
  assert.equal(first.xgAway, 0.4);
  assert.equal(first.shotsOnTargetHome, 4);
  assert.equal(first.shotsOnTargetAway, 2);
  assert.equal(first.shotsHome, 8);
  assert.equal(first.shotsAway, 5);
  assert.equal(first.dangerousAttacksHome, 30);
  assert.equal(first.dangerousAttacksAway, 21);
  assert.equal(first.possessionHome, 57);
  assert.equal(first.possessionAway, 43);

  const summary = summarizeMatchStats([source], m);
  assert.equal(summary.xg, 1.6);
  assert.equal(summary.shots, 13);

  const markets = predictHalfMarkets(first, m, 1);
  assert.equal(markets.total.available, true);
  assert.equal(markets.home.available, true);
  assert.equal(markets.away.available, true);
  assert.ok(markets.home.olur > markets.away.olur);
  for (const market of [markets.total, markets.home, markets.away]) {
    assert.equal(Math.round((market.olur + market.olmaz) * 10) / 10, 100);
  }
});

test('iç içe sağlayıcı değerleri maç geneli gol olur/olmaz pazarını da besler', () => {
  const { summarizeMatchStats, predictHalfMarkets } = require('../server');
  const m = match('nested-overall-team-values', 0, 0, 28);
  const source = {
    stats: [
      { key: 'expected_goals', home: { value: 0.9 }, away: { value: 0.3 } },
      { key: 'shots_on_target', home: { value: 3 }, away: { value: 1 } },
      { key: 'total_shots', home: { value: 7 }, away: { value: 3 } }
    ]
  };
  const stats = summarizeMatchStats([source], m);
  const markets = predictHalfMarkets(stats, m, 1);
  assert.equal(markets.total.available, true);
  assert.equal(markets.home.available, true);
  assert.equal(markets.away.available, true);
});



test('PitchAPI canlı dakika alanı nesne biçiminde gelse de dakika ve uzatma ayrıştırılır', () => {
  const { parseClock, normalizeMatch } = require('../server');
  assert.deepEqual(parseClock({ elapsed: 63, added: 4 }), {
    minute: 63,
    added: 4
  });
  assert.deepEqual(parseClock({ minute: { value: 72 }, added_minute: 5 }), {
    minute: 72,
    added: 5
  });
  assert.deepEqual(parseClock('45+3'), {
    minute: 45,
    added: 3
  });

  const normalized = normalizeMatch({
    id: 'clock-object-fixture',
    home_team: { name: 'Ev Sahibi' },
    away_team: { name: 'Deplasman' },
    status: 'started',
    clock: { minute: { elapsed: 81 }, added: 2 }
  });
  assert.equal(normalized.minute, 81);
  assert.equal(normalized.addedMinute, 2);
});


test('PitchAPI canlı maç kontrolü sağlayıcının minimum 10 saniyelik aralığını korur', () => {
  const { livePollInterval } = require('../server');
  assert.equal(livePollInterval(6), 10000);
  assert.equal(livePollInterval(12), 10000);
  assert.equal(livePollInterval(24), 10000);
  assert.equal(livePollInterval(120), 12000);
});

test('kalibrasyon özeti gerçek güvenilirlik oranını ve log loss değerini raporlar', () => {
  const { calibrationSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      { matchId: 'reliability-a', predictionType: 'first_half_total', probability: 35, outcome: true, minute: 25 },
      { matchId: 'reliability-b', predictionType: 'first_half_total', probability: 38, outcome: false, minute: 30 }
    );
    const summary = calibrationSummary();
    assert.equal(summary.byMarket.first_half_total.resolved, 2);
    assert.ok(Number.isFinite(summary.byMarket.first_half_total.logLoss));
    assert.ok(Number.isFinite(summary.logLoss));
    assert.equal(summary.reliabilityBuckets[1].count, 2);
    assert.equal(summary.reliabilityBuckets[1].predicted_percent, 36.5);
    assert.equal(summary.reliabilityBuckets[1].actual_percent, 50);
    assert.equal(Object.hasOwn(summary, 'targetAccuracy'), false);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('canlı maçta eski veya sağlayıcı tarafından bayat işaretlenen istatistikler tahmin ve ham veri olarak sunulmaz', () => {
  const { analysisForMatch } = require('../server');
  const now = Date.parse('2026-12-19T12:00:00.000Z');
  const liveMatch = { ...match('stale-live-analysis'), live: true, status: '1H' };
  const fresh = {
    updatedAt: new Date(now - 60000).toISOString(),
    firstHalf: { total: { available: true, olur: 68 } },
    secondHalf: { total: { available: true, olur: 54 } },
    remainingMatch: { available: true, olur: 72 },
    statistics: { xg: 1.1, shotsOnTarget: 5 }
  };

  assert.equal(analysisForMatch(liveMatch, fresh, now, 1), fresh);

  const stale = analysisForMatch(liveMatch, {
    ...fresh,
    updatedAt: new Date(now - 120001).toISOString()
  }, now, 1);
  for (const market of [
    stale.firstHalf.total,
    stale.firstHalf.home,
    stale.firstHalf.away,
    stale.secondHalf.total,
    stale.secondHalf.home,
    stale.secondHalf.away,
    stale.remainingMatch
  ]) {
    assert.equal(market.available, false);
  }
  assert.deepEqual(stale.statistics, {});
  assert.equal(stale.statisticsStale, true);
  assert.equal(stale.dataFreshness, 'provider_stale');
  assert.equal(stale.dataFreshnessAgeMs, 120001);

  const providerMarkedStale = analysisForMatch({
    ...liveMatch,
    providerStale: true
  }, {
    ...fresh,
    updatedAt: new Date(now).toISOString()
  }, now, 1);
  assert.equal(providerMarkedStale.remainingMatch.available, false);
  assert.deepEqual(providerMarkedStale.statistics, {});

  const noTimestamp = analysisForMatch(liveMatch, {
    firstHalf: { total: { available: true, olur: 90 } },
    statistics: { xg: 2 }
  }, now, 1);
  assert.equal(noTimestamp.firstHalf.total.available, false);
  assert.deepEqual(noTimestamp.statistics, {});

  const scheduled = { ...liveMatch, live: false, status: 'NS' };
  assert.equal(analysisForMatch(scheduled, fresh, now, 1), fresh);
});

test('kalibrasyon ve performans aynı maç-pazar için yalnızca en yeni çözülmüş tahmini sayar', () => {
  const { calibrationSummary, performanceSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      {
        id: 'dedupe-old', matchId: 'dedupe-match', predictionType: 'remaining_match',
        probability: 20, outcome: true, minute: 18, addedMinute: 0,
        createdAt: '2026-12-19T10:18:00.000Z',
        resolvedAt: '2026-12-19T10:18:10.000Z'
      },
      {
        id: 'dedupe-new', matchId: 'dedupe-match', predictionType: 'remaining_match',
        probability: 80, outcome: false, minute: 42, addedMinute: 2,
        createdAt: '2026-12-19T10:42:00.000Z',
        resolvedAt: '2026-12-19T10:42:10.000Z'
      },
      {
        id: 'dedupe-other-market', matchId: 'dedupe-match', predictionType: 'first_half_total',
        probability: 60, outcome: true, minute: 35, addedMinute: 0,
        createdAt: '2026-12-19T10:35:00.000Z',
        resolvedAt: '2026-12-19T10:35:10.000Z'
      },
      {
        id: 'dedupe-same-minute-older', matchId: 'dedupe-tie', predictionType: 'remaining_match',
        probability: 25, outcome: false, minute: 50, addedMinute: 1,
        createdAt: '2026-12-19T10:50:00.000Z',
        resolvedAt: '2026-12-19T10:50:01.000Z'
      },
      {
        id: 'dedupe-same-minute-newer', matchId: 'dedupe-tie', predictionType: 'remaining_match',
        probability: 75, outcome: true, minute: 50, addedMinute: 1,
        createdAt: '2026-12-19T10:50:02.000Z',
        resolvedAt: '2026-12-19T10:50:03.000Z'
      }
    );

    const calibration = calibrationSummary();
    const performance = performanceSummary();
    assert.equal(calibration.byMarket.remaining_match.resolved, 2);
    assert.equal(calibration.byMarket.first_half_total.resolved, 1);
    assert.equal(performance.count, 3);
    assert.equal(performance.resolvedMarkets, 3);

    const latestOnly = calibration.byMarket.remaining_match;
    assert.equal(latestOnly.correct, 1);
    assert.equal(latestOnly.accuracy, 50);
    assert.equal(performance.accuracy, 66.7);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('geçerli skoru bekleyen bitmiş fikstürler temizlik için korunur, iptal ve canlı maçlar korunmaz', () => {
  const { isRecoverableUnscorableFinishedMatch } = require('../server');

  assert.equal(isRecoverableUnscorableFinishedMatch({
    id: 'pending-score', matchId: 'pending-score', status: 'FT', homeScore: null, awayScore: null
  }), true);
  assert.equal(isRecoverableUnscorableFinishedMatch({
    id: 'fractional-score', matchId: 'fractional-score', status: 'finished', homeScore: 1.5, awayScore: 0
  }), true);
  assert.equal(isRecoverableUnscorableFinishedMatch({
    id: 'valid-score', matchId: 'valid-score', status: 'FT', homeScore: 1, awayScore: 0
  }), false);
  assert.equal(isRecoverableUnscorableFinishedMatch({
    id: 'canceled-score', matchId: 'canceled-score', status: 'canceled', homeScore: 1, awayScore: 0
  }), false);
  assert.equal(isRecoverableUnscorableFinishedMatch({
    id: 'live-score', matchId: 'live-score', status: 'live', homeScore: 1, awayScore: 0
  }), false);
});

test('skoru eksik FT yanıtı düzeltilince sonuçlar ve yarı tahminleri sonradan çözülür', () => {
  const { finishMatch, predictionHistory, halfTimeScores, resultHistory } = require('../server');
  const matchId = 'late-final-score-recovery';
  const originalLength = predictionHistory.length;
  const originalResultLength = resultHistory.length;
  const nowIso = '2026-12-19T11:00:00.000Z';
  const row = (predictionType, goalsSoFar) => ({
    id: matchId + ':' + predictionType,
    matchId,
    predictionType,
    probability: 65,
    goalsSoFar,
    minute: 35,
    addedMinute: 0,
    outcome: null,
    createdAt: nowIso
  });

  try {
    predictionHistory.push(
      row('remaining_match', 0),
      row('first_half_total', 1),
      row('second_half_total', 0)
    );
    halfTimeScores.set(matchId, { home: 1, away: 0, total: 1 });
    require('../server').halfTimeIdentity.set(matchId, { home: 'home', away: 'away' });

    finishMatch({
      id: matchId,
      home: 'Home',
      away: 'Away',
      homeScore: null,
      awayScore: null,
      status: 'FT'
    });

    assert.equal(predictionHistory.find(r => r.id.endsWith('remaining_match')).outcome, null);
    assert.equal(halfTimeScores.has(matchId), true);
    assert.equal(resultHistory.some(r => r.matchId === matchId), false);

    finishMatch({
      id: matchId,
      home: 'Home',
      away: 'Away',
      homeScore: 2,
      awayScore: 0,
      status: 'FT'
    });

    assert.equal(predictionHistory.find(r => r.id.endsWith('remaining_match')).outcome, true);
    assert.equal(predictionHistory.find(r => r.id.endsWith('first_half_total')).outcome, false);
    assert.equal(predictionHistory.find(r => r.id.endsWith('second_half_total')).outcome, true);
    assert.equal(halfTimeScores.has(matchId), false);
    const storedResult = resultHistory.find(r => r.matchId === matchId);
    assert.equal(storedResult.homeScore, 2);
    assert.equal(storedResult.awayScore, 0);

    // Geçerli sonuçtan sonra yinelenen FT yanıtı kayıtları tekrar çözmez.
    finishMatch({
      id: matchId,
      home: 'Home',
      away: 'Away',
      homeScore: 3,
      awayScore: 0,
      status: 'FT'
    });
    assert.equal(predictionHistory.find(r => r.id.endsWith('remaining_match')).outcome, true);
  } finally {
    predictionHistory.splice(originalLength);
    resultHistory.splice(originalResultLength);
    halfTimeScores.delete(matchId);
  }
});

test('yedek sağlayıcı eşleşmesi belirsiz aynı takım fikstürlerini birleştirmez', () => {
  const { findBackupFixtureMatch, sameFixtureTeams, sameFixtureKickoffWindow, teamMatchKey } = require('../server');
  const currentTime = Date.parse('2026-12-19T12:00:00.000Z');
  const incoming = {
    home: 'Amed Sport',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:00:00.000Z'
  };
  const sameFixture = {
    id: 'primary-1',
    home: 'Amedspor FC',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:30:00.000Z'
  };
  const otherFixture = {
    id: 'primary-2',
    home: 'Amedspor',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T16:00:00.000Z'
  };

  assert.equal(teamMatchKey('Amed Sport'), teamMatchKey('Amedspor FC'));
  assert.equal(sameFixtureTeams(sameFixture, incoming), true);
  assert.equal(sameFixtureTeams({
    home: 'Sakaryaspor', away: 'Amedspor'
  }, incoming), false);

  assert.equal(findBackupFixtureMatch([sameFixture], incoming, currentTime), sameFixture);
  assert.equal(findBackupFixtureMatch(
    [sameFixture, otherFixture], incoming, currentTime
  ), null);

  const noKickoff = { id: 'no-date', home: incoming.home, away: incoming.away };
  assert.equal(findBackupFixtureMatch(
    [sameFixture, noKickoff], incoming, currentTime
  ), sameFixture);
  assert.equal(findBackupFixtureMatch(
    [noKickoff], { home: incoming.home, away: incoming.away }, currentTime
  ), null);
  const datedCandidate = {
    id: 'dated-candidate',
    home: incoming.home,
    away: incoming.away,
    kickoff: incoming.kickoff
  };
  assert.equal(sameFixtureKickoffWindow(datedCandidate, incoming), true);
  assert.equal(sameFixtureKickoffWindow(noKickoff, incoming), false);

  const farAway = {
    id: 'different-day',
    home: incoming.home,
    away: incoming.away,
    kickoff: '2026-12-20T12:00:00.000Z'
  };
  assert.equal(findBackupFixtureMatch([farAway], incoming, currentTime), null);
});

test('PitchAPI canlı maç kimliği değişince yalnızca tekil eski canlı maç korunur', () => {
  const { findLivePrimaryAliasMatch } = require('../server');
  const incoming = {
    id: 'pitch-new-id',
    home: 'Amed Sport',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:00:00.000Z'
  };
  const previousLive = {
    id: 'pitch-old-id',
    home: 'Amedspor FC',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:25:00.000Z',
    status: 'live',
    live: true,
    backupOnly: false
  };
  const secondLive = {
    ...previousLive,
    id: 'pitch-old-id-2',
    kickoff: '2026-12-19T15:00:00.000Z'
  };

  assert.equal(
    findLivePrimaryAliasMatch([previousLive], incoming),
    previousLive
  );
  assert.equal(
    findLivePrimaryAliasMatch([previousLive, secondLive], incoming),
    null
  );
  assert.equal(
    findLivePrimaryAliasMatch([{ ...previousLive, backupOnly: true }], incoming),
    null
  );
  assert.equal(
    findLivePrimaryAliasMatch([{ ...previousLive, status: 'scheduled', live: false }], incoming),
    null
  );
});

test('gecikmiş geçerli FT skoru yeni sağlayıcı kimliğiyle yalnızca tekil eski fikstüre bağlanır', () => {
  const { findPendingFinalScoreAliasMatch } = require('../server');
  const incoming = {
    id: 'pitch-new-ft-id',
    home: 'Amed Sport',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:00:00.000Z',
    status: 'FT',
    homeScore: 2,
    awayScore: 1
  };
  const pending = {
    id: 'pitch-old-ft-id',
    home: 'Amedspor FC',
    away: 'Sakaryaspor',
    kickoff: '2026-12-19T12:20:00.000Z',
    status: 'FT',
    homeScore: null,
    awayScore: null,
    backupOnly: false
  };
  const other = { ...pending, id: 'pitch-other-ft-id',
    matchId: 'pitch-other-ft-id', kickoff: '2026-12-19T12:25:00.000Z' };

  assert.equal(findPendingFinalScoreAliasMatch([pending], incoming), pending);
  assert.equal(findPendingFinalScoreAliasMatch([pending, other], incoming), null);
  assert.equal(findPendingFinalScoreAliasMatch([{ ...pending, backupOnly: true }], incoming), null);
  assert.equal(findPendingFinalScoreAliasMatch([{ ...pending, status: 'canceled' }], incoming), null);
  assert.equal(findPendingFinalScoreAliasMatch([{ ...pending, kickoff: null }], incoming), null);
});

test('olay takımı tarafı aktif yedek sağlayıcının takım kimlikleriyle çözülür', () => {
  const { normalizeMatchEvents } = require('../server');
  const match = {
    provider: 'sportapi',
    home: 'Home FC',
    away: 'Away FC',
    providerTeamIds: {
      sportapi: { home: 'sp-home-11', away: 'sp-away-22' }
    }
  };
  const events = normalizeMatchEvents([
    { id: 1, team: { id: 'sp-home-11' }, type: 'goal', minute: 12 },
    { id: 2, team: { id: 'sp-away-22' }, type: 'yellow card', minute: 31 }
  ], match);

  assert.equal(events[0].side, 'home');
  assert.equal(events[1].side, 'away');
});



test('olay kimliği başka sağlayıcının takım kimliğiyle tarafı yanlış eşleştirmez', () => {
  const { normalizeMatchEvents } = require('../server');
  const match = {
    provider: 'sportapi',
    home: 'Home FC',
    away: 'Away FC',
    providerTeamIds: {
      // SportAPI event ID'si, PitchAPI'deki ev sahibi ID'siyle çakışıyor.
      pitchapi: { home: 'team-7', away: 'team-8' },
      sportapi: {}
    }
  };
  const events = normalizeMatchEvents([
    {
      id: 1,
      team: { id: 'team-7', name: 'Away FC' },
      type: 'goal',
      minute: 67
    }
  ], match);

  assert.equal(events[0].side, 'away');
});


test('bildirim yalnızca aynı skor, dakika, devre ve güncel tahmin snapshotı hâlâ geçerliyse gönderilebilir', () => {
  const { isCurrentPredictionNotification } = require('../server');
  const currentTime = Date.parse('2026-12-19T12:00:00.000Z');
  const match = {
    id: 'notification-freshness',
    home: 'Home FC',
    away: 'Away FC',
    homeScore: 1,
    awayScore: 0,
    minute: 63,
    status: '2H',
    live: true,
    providerStale: false
  };
  const analysis = {
    currentHalf: 2,
    updatedAt: new Date(currentTime - 30000).toISOString(),
    dataFreshness: 'current',
    firstHalf: { total: { available: false } },
    secondHalf: { total: { available: true, olur: 72 } },
    remainingMatch: { available: true, olur: 72 }
  };
  const payload = {
    type: 'prediction_update',
    matchId: match.id,
    half: 2,
    score: '1-0',
    minute: 63,
    probability: 72,
    analysisUpdatedAt: analysis.updatedAt
  };

  assert.equal(isCurrentPredictionNotification(
    match, analysis, payload, currentTime, 1
  ), true);
  assert.equal(isCurrentPredictionNotification(
    match, { ...analysis, updatedAt: new Date(currentTime - 300000).toISOString() },
    { ...payload, analysisUpdatedAt: new Date(currentTime - 300000).toISOString() },
    currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    match, analysis, { ...payload, score: '0-0' }, currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    match, analysis, { ...payload, probability: 71 }, currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    match, analysis, { ...payload, analysisUpdatedAt: 'older-snapshot' },
    currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    { ...match, homeScore: 2 }, analysis, payload, currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    { ...match, minute: 64 }, analysis, payload, currentTime, 1
  ), false);
  assert.equal(isCurrentPredictionNotification(
    { ...match, providerStale: true }, analysis, payload, currentTime, 1
  ), false);
});


test('sağlayıcının kendi istatistik zaman damgası eski veya geçersizse kaynak tahminden çıkarılır', () => {
  const { freshStatsSources, extractProviderStatsTimestamp } = require('../server');
  const now = Date.parse('2026-12-19T12:00:00.000Z');
  const freshIso = new Date(now - 60000).toISOString();
  const oldIso = new Date(now - 6 * 60 * 1000).toISOString();

  assert.equal(extractProviderStatsTimestamp({
    meta: { stats_updated_at: freshIso }
  }), now - 60000);
  assert.equal(extractProviderStatsTimestamp({
    data: { metadata: { updated_at: 'invalid-date' } }
  }), null);

  const accepted = freshStatsSources([
    { stats: [{ key: 'xg', value: 1 }], providerUpdatedAt: freshIso },
    { stats: [{ key: 'shots', value: 8 }] }
  ], now);
  assert.equal(accepted.length, 2);

  const filtered = freshStatsSources([
    { stats: [{ key: 'xg', value: 1 }], providerUpdatedAt: oldIso },
    { stats: [{ key: 'shots', value: 8 }], providerUpdatedAt: 'invalid' },
    { stats: [{ key: 'corners', value: 3 }], statsStale: true },
    { stats: [{ key: 'cards', value: 1 }], providerUpdatedAt: new Date(now + 180000).toISOString() }
  ], now);
  assert.equal(filtered.length, 0);
});


test('GOAL ve SportAPI normalizasyonu sağlayıcı istatistik zamanını korur', () => {
  const { normalizeGoalApiStats, normalizeSportApiStats } = require('../server');
  const updatedAt = '2026-12-19T11:59:00.000Z';
  const goal = normalizeGoalApiStats({
    updated_at: updatedAt,
    fullTime: {
      home: { shots: 8 },
      away: { shots: 5 }
    }
  }, { home: 'Home FC', away: 'Away FC' });
  assert.equal(goal.providerUpdatedAt, updatedAt);

  const sport = normalizeSportApiStats({
    success: true,
    meta: { stats_updated_at: updatedAt },
    data: {
      home: { shots: 8 },
      away: { shots: 5 }
    }
  });
  assert.equal(sport.providerUpdatedAt, updatedAt);
});


test('PitchAPI SSE snapshot olayı CRLF satır sonlarını doğru ayrıştırır', () => {
  const { parsePitchSseFrame } = require('../server');
  const parsed = parsePitchSseFrame(
    'event: snapshot\r\ndata: {"minute":45}\r\n\r\n'
  );
  assert.equal(parsed.event, 'snapshot');
  assert.equal(parsed.data, '{"minute":45}');
});


test('kalibrasyon sonrası takım gol olasılıkları toplam gol olasılığıyla tutarlı kalır', () => {
  const { enforceMarketCoherence } = require('../server');
  const markets = enforceMarketCoherence({
    total: { available: true, olur: 30, olmaz: 70 },
    home: { available: true, olur: 68, olmaz: 32 },
    away: { available: true, olur: 50, olmaz: 50 }
  });

  assert.ok(markets.home.olur <= markets.total.olur);
  assert.ok(markets.away.olur <= markets.total.olur);
  for (const market of [markets.total, markets.home, markets.away]) {
    assert.equal(Math.round((market.olur + market.olmaz) * 10) / 10, 100);
  }
  assert.equal(markets.jointOutcomes.totalPercent, 100);
  assert.equal(
    Math.round((markets.jointOutcomes.homeOnly + markets.jointOutcomes.both) * 10) / 10,
    markets.home.olur
  );
  assert.equal(
    Math.round((markets.jointOutcomes.awayOnly + markets.jointOutcomes.both) * 10) / 10,
    markets.away.olur
  );
  assert.equal(markets.jointOutcomes.anyGoal, markets.total.olur);
  assert.equal(markets.jointOutcomes.noGoal, markets.total.olmaz);
  assert.equal(markets.home.coherenceAdjusted, true);
  assert.equal(markets.away.coherenceAdjusted, true);
});

test('kalibrasyon sonrası tutarlı takım pazarları gereksiz yere değiştirilmez', () => {
  const { enforceMarketCoherence } = require('../server');
  const markets = enforceMarketCoherence({
    total: { available: true, olur: 58, olmaz: 42 },
    home: { available: true, olur: 40, olmaz: 60 },
    away: { available: true, olur: 30, olmaz: 70 }
  });

  assert.ok(Math.abs(markets.home.olur - 40) <= 0.1);
  assert.ok(Math.abs(markets.away.olur - 30) <= 0.1);
  assert.equal(markets.home.coherenceAdjusted, false);
  assert.equal(markets.away.coherenceAdjusted, false);
  assert.equal(markets.jointOutcomes.totalPercent, 100);
});


test('90 üzeri güven etiketi yeterli bağımsız sonuç ve Wilson alt sınırı olmadan doğrulanmaz', () => {
  const { performanceSummary } = require('../server');
  const rows = Array.from({ length: 100 }, (_, index) => ({
    matchId: 'confidence-band-' + index,
    predictionType: 'first_half_total',
    probability: 95,
    outcome: index < 95,
    minute: 20,
    createdAt: '2026-12-19T10:20:00.000Z'
  }));
  const summary = performanceSummary(rows);
  const band = summary.confidenceBands.find(item => item.range === '90-100');
  assert.equal(band.count, 100);
  assert.equal(band.correct, 95);
  assert.equal(band.observed_accuracy, 95);
  assert.ok(band.lower_95_confidence_bound < 90);
  assert.equal(band.verified_90, false);
  assert.equal(summary.verified90, false);
});

test('90 doğruluk doğrulaması tekrarlı anlık görüntüleri bağımsız maç gibi saymaz', () => {
  const { performanceSummary } = require('../server');
  const rows = Array.from({ length: 140 }, (_, index) => ({
    matchId: 'same-confidence-match',
    predictionType: 'first_half_total',
    probability: 95,
    outcome: true,
    minute: index,
    createdAt: new Date(Date.UTC(2026, 11, 19, 10, index)).toISOString()
  }));
  const summary = performanceSummary(rows);
  assert.equal(summary.count, 1);
  assert.equal(summary.confidenceBands.find(item => item.range === '90-100').count, 1);
  assert.equal(summary.verified90, false);
});

test('korner ve kart modelleri yalnızca yeterli lig ve takım geçmişiyle ayrı olasılık üretir', () => {
  const { buildSpecialMarketModels } = require('../server');
  const history = [];
  for (let index = 0; index < 100; index += 1) {
    const home = index < 15 ? 'Alpha FC'
      : index >= 15 && index < 30 ? 'Other ' + index
        : 'League Home ' + index;
    const away = index < 15 ? 'League Away ' + index
      : index >= 15 && index < 30 ? 'Beta FC'
        : 'League Away ' + index;
    history.push({
      matchId: 'special-history-' + index,
      home,
      away,
      league: 'Test League',
      finishedAt: '2026-12-01T12:00:00.000Z',
      statistics: {
        cornersHome: 5,
        cornersAway: 4,
        yellowCardsHome: 2,
        yellowCardsAway: 1,
        redCardsHome: index < 6 ? 1 : 0,
        redCardsAway: 0
      }
    });
  }

  const models = buildSpecialMarketModels({
    home: 'Alpha FC',
    away: 'Beta FC',
    league: 'Test League'
  }, history);

  assert.equal(models.corners.available, true);
  assert.equal(models.yellowCards.available, true);
  assert.equal(models.redCards.available, true);
  assert.equal(models.corners.calibrated, false);
  assert.equal(models.yellowCards.calibrated, false);
  assert.equal(models.redCards.calibrated, false);
  assert.equal(models.corners.samples.league, 100);
  assert.equal(models.corners.samples.homeTeam, 15);
  assert.equal(models.corners.samples.awayTeam, 15);
  for (const model of [models.corners, models.yellowCards, models.redCards]) {
    assert.ok(model.markets.length > 0);
    for (const market of model.markets) {
      assert.ok(market.over >= 0 && market.over <= 100);
      assert.ok(market.under >= 0 && market.under <= 100);
      assert.equal(Math.round((market.over + market.under) * 10) / 10, 100);
    }
  }
});

test('korner ve kart modelleri yetersiz geçmişte yüzde uydurmaz', () => {
  const { buildSpecialMarketModels } = require('../server');
  const history = Array.from({ length: 12 }, (_, index) => ({
    matchId: 'thin-special-history-' + index,
    home: 'Alpha FC',
    away: 'Beta FC',
    league: 'Test League',
    statistics: {
      cornersHome: 5,
      cornersAway: 4,
      yellowCardsHome: 2,
      yellowCardsAway: 1,
      redCardsHome: 0,
      redCardsAway: 0
    }
  }));
  const models = buildSpecialMarketModels({
    home: 'Alpha FC',
    away: 'Beta FC',
    league: 'Test League'
  }, history);

  for (const model of [models.corners, models.yellowCards, models.redCards]) {
    assert.equal(model.available, false);
    assert.deepEqual(model.markets, []);
    assert.match(model.reason, /örneklemi|olay yok/i);
  }
});


test('korner ve kart modelinde null istatistik sıfır sayılmaz', () => {
  const { buildSpecialMarketModel } = require('../server');
  const history = Array.from({ length: 40 }, (_, index) => ({
    matchId: 'null-special-stat-' + index,
    home: index < 10 ? 'Alpha FC' : 'Other ' + index,
    away: index >= 10 && index < 20 ? 'Beta FC' : 'Opponent ' + index,
    league: 'Test League',
    statistics: {
      cornersHome: index % 2 === 0 ? null : 5,
      cornersAway: 4,
      yellowCardsHome: 2,
      yellowCardsAway: 1,
      redCardsHome: 0,
      redCardsAway: 0
    }
  }));
  const model = buildSpecialMarketModel({
    home: 'Alpha FC',
    away: 'Beta FC',
    league: 'Test League'
  }, 'corners', history);
  assert.equal(model.available, false);
  assert.equal(model.samples.league, 20);
});


test('devre arası kayıtları 5.000 tahminlik geri yükleme sınırından bağımsız yüklenir', () => {
  const {
    restorePersistentSnapshotRows,
    halfTimeScores,
    halfTimeStats,
    predictionHistory
  } = require('../server');
  const matchId = 'older-halftime-outside-forecast-window';
  halfTimeScores.delete(matchId);
  halfTimeStats.delete(matchId);
  const forecasts = Array.from({ length: 5000 }, (_, index) => ({
    id: 'forecast-' + index,
    match_id: 'forecast-match-' + index,
    prediction_type: 'first_half_total',
    minute: 30,
    score: '0-0',
    goals_so_far: 0,
    probability: 40,
    outcome: null,
    resolved: false,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  }));
  const halftime = [{
    id: 'halftime-state:' + matchId,
    match_id: matchId,
    home: 'Home',
    away: 'Away',
    prediction_type: 'halftime_state',
    minute: 45,
    score: JSON.stringify({
      home: 1, away: 0, total: 1,
      stats: { xgHome: 0.8, xgAway: 0.2, shots: 7, possessionHome: 58 }
    }),
    goals_so_far: 1,
    probability: 0,
    outcome: null,
    created_at: '2025-12-01T00:00:00.000Z'
  }];

  const before = predictionHistory.length;
  const restored = restorePersistentSnapshotRows(forecasts, halftime);
  assert.equal(restored.restoredHalftimeCount, 1);
  assert.equal(restored.restoredForecastCount, 5000);
  assert.deepEqual(halfTimeScores.get(matchId), { home: 1, away: 0, total: 1 });
  assert.deepEqual(halfTimeStats.get(matchId), {
    xgHome: 0.8, xgAway: 0.2, shots: 7, possessionHome: 58
  });
  assert.equal(predictionHistory.length - before, 5000);
  halfTimeScores.delete(matchId);
  halfTimeStats.delete(matchId);
  predictionHistory.splice(before);
});


test('gecikmeli devre arası istatistikleri mevcut değerleri koruyarak tamamlar', () => {
  const { mergeHalfTimeStats } = require('../server');
  const first = mergeHalfTimeStats(null, {
    shots: 8, xgHome: 0.7, possessionHome: 57, cornersHome: null
  });
  assert.equal(first.changed, true);
  assert.deepEqual(first.stats, {
    shots: 8, xgHome: 0.7, possessionHome: 57
  });

  const delayed = mergeHalfTimeStats(first.stats, {
    shots: 9, xgHome: null, possessionHome: 59, cornersHome: 4,
    invalidMetric: -1, possessionAway: 101
  });
  assert.equal(delayed.changed, true);
  assert.deepEqual(delayed.stats, {
    shots: 9, xgHome: 0.7, possessionHome: 59, cornersHome: 4
  });

  const emptyRefresh = mergeHalfTimeStats(delayed.stats, {
    xgHome: null, cornersHome: ''
  });
  assert.equal(emptyRefresh.changed, false);
  assert.deepEqual(emptyRefresh.stats, delayed.stats);
});

test('geçersiz devre arası güncellemesi kayıtlı geçerli değerleri bozmaz', () => {
  const { mergeHalfTimeStats } = require('../server');
  const current = { shots: 10, possessionHome: 55, xgHome: 0.8 };
  const result = mergeHalfTimeStats(current, {
    shots: 'invalid', possessionHome: 130, xgHome: -0.2
  });
  assert.equal(result.changed, false);
  assert.deepEqual(result.stats, current);
});

test('devre arası kaydı oluşturulurken geri yüklemede reddedilecek istatistikler elenir', () => {
  const { createHalfTimeStateSnapshot } = require('../server');
  const match = { id: 'invalid-ht-stats', home: 'Home', away: 'Away', league: 'Test' };
  assert.equal(createHalfTimeStateSnapshot(match, { shots: -1 }, 1, 0), null);
  assert.equal(createHalfTimeStateSnapshot(match, { possessionHome: 101 }, 1, 0), null);
  assert.equal(createHalfTimeStateSnapshot(match, { xgHome: 'not-a-number' }, 1, 0), null);
  const valid = createHalfTimeStateSnapshot(
    match, { shots: 8, possessionHome: 60, xgHome: null }, 1, 0
  );
  assert.ok(valid);
  assert.deepEqual(JSON.parse(valid.score).stats, {
    shots: 8, possessionHome: 60, xgHome: null
  });
});

test('geri yüklemede aynı kanonik maçın en yeni devre arası kaydı kazanır, farklı kimlikler ayrılır', () => {
  const {
    restorePersistentSnapshotRows,
    halfTimeScores,
    halfTimeStats
  } = require('../server');
  const canonicalId = 'restore-order-canonical-match';
  const otherProviderId = 'restore-order-provider-alias';
  const previousCanonical = halfTimeScores.get(canonicalId);
  const previousOther = halfTimeScores.get(otherProviderId);
  const previousCanonicalStats = halfTimeStats.get(canonicalId);
  const previousOtherStats = halfTimeStats.get(otherProviderId);
  const stateRow = (matchId, home, away, createdAt) => ({
    id: 'halftime-state:' + matchId,
    match_id: matchId,
    home: 'Home',
    away: 'Away',
    league: 'Restore Test',
    half: 0,
    prediction_type: 'halftime_state',
    minute: 45,
    added_minute: 0,
    score: JSON.stringify({ home, away, total: home + away, stats: {} }),
    goals_so_far: home + away,
    probability: 0,
    outcome: null,
    resolved: false,
    created_at: createdAt
  });

  try {
    halfTimeScores.delete(canonicalId);
    halfTimeScores.delete(otherProviderId);
    halfTimeStats.delete(canonicalId);
    halfTimeStats.delete(otherProviderId);

    // Supabase returns newest-first; restore receives that order and must
    // replay oldest-first so the newest valid state wins for the same ID.
    restorePersistentSnapshotRows([], [
      stateRow(canonicalId, 2, 1, '2026-12-20T12:00:00.000Z'),
      stateRow(canonicalId, 1, 0, '2026-12-20T11:00:00.000Z'),
      stateRow(otherProviderId, 0, 2, '2026-12-20T10:00:00.000Z')
    ]);

    assert.deepEqual(halfTimeScores.get(canonicalId), {
      home: 2, away: 1, total: 3
    });
    assert.deepEqual(halfTimeScores.get(otherProviderId), {
      home: 0, away: 2, total: 2
    });
  } finally {
    if (previousCanonical === undefined) halfTimeScores.delete(canonicalId);
    else halfTimeScores.set(canonicalId, previousCanonical);
    if (previousOther === undefined) halfTimeScores.delete(otherProviderId);
    else halfTimeScores.set(otherProviderId, previousOther);
    if (previousCanonicalStats === undefined) halfTimeStats.delete(canonicalId);
    else halfTimeStats.set(canonicalId, previousCanonicalStats);
    if (previousOtherStats === undefined) halfTimeStats.delete(otherProviderId);
    else halfTimeStats.set(otherProviderId, previousOtherStats);
  }
});
