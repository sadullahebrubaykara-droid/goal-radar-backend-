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
  combineMatchStats,
  halfStats
} = require('../server');


test('özellik snapshotları Supabase JSONB alanına kaydedilip geri yüklenir', () => {
  const { snapshotToDatabase, snapshotFromDatabase } = require('../server');
  const row = {
    id: 'feature-roundtrip',
    matchId: 'match-feature-roundtrip',
    predictionType: 'second_half_away',
    minute: 67,
    addedMinute: 2,
    goalsSoFar: 1,
    predictionPhase: 'post_goal',
    probability: 42,
    outcome: true,
    resolved: true,
    createdAt: '2026-12-21T10:00:00.000Z',
    resolvedAt: '2026-12-21T11:00:00.000Z',
    modelFeatures: {
      schemaVersion: 1,
      metrics: { xgAway: 0.7, shotsOnTargetAway: 3 },
      context: { half: 2, predictionType: 'second_half_away' },
      liveModelProbability: 42
    }
  };
  const databaseRow = snapshotToDatabase(row);
  assert.deepEqual(databaseRow.model_features, row.modelFeatures);
  assert.equal(databaseRow.prediction_phase, 'post_goal');

  const restored = snapshotFromDatabase(databaseRow);
  assert.deepEqual(restored.modelFeatures, row.modelFeatures);
  assert.equal(restored.predictionPhase, 'post_goal');
  assert.equal(restored.matchId, row.matchId);
});

test('kaçan büyük şans istatistikleri snapshot özelliklerinde ayrı saklanır', () => {
  resetHistory();
  const stats = {
    xg: 0.8,
    shotsOnTarget: 4,
    shots: 9,
    bigChances: 3,
    bigChancesHome: 2,
    bigChancesAway: 1,
    bigChancesMissed: 2,
    bigChancesMissedHome: 1,
    bigChancesMissedAway: 1
  };

  saveSnapshot(match('missed-big-chances-snapshot', 0, 0, 35),
    'remaining_match', { available: true, olur: 48, raw: 0.48 }, 0, stats);

  const metrics = predictionHistory[0].modelFeatures.metrics;
  assert.equal(metrics.bigChances, 3);
  assert.equal(metrics.bigChancesHome, 2);
  assert.equal(metrics.bigChancesAway, 1);
  assert.equal(metrics.bigChancesMissed, 2);
  assert.equal(metrics.bigChancesMissedHome, 1);
  assert.equal(metrics.bigChancesMissedAway, 1);
});

test('snapshot zaman metadata tahmin motorunun gerçek ufkuyla eşleşir', () => {
  resetHistory();
  const stats = {
    xg: 1.2, shotsOnTarget: 4, shots: 8,
    dangerousAttacks: 50, attacks: 100, possession: 55
  };

  saveSnapshot(match('snapshot-remaining-horizon', 1, 0, 75),
    'remaining_match', { available: true, olur: 40, raw: 0.4 }, 1, stats);
  const remaining = predictionHistory[0].modelFeatures.context;
  assert.equal(remaining.elapsedMinute, 75);
  assert.equal(remaining.remainingMinutes, 20);

  resetHistory();
  saveSnapshot(match('snapshot-second-half-horizon', 1, 0, 45),
    'second_half_total', { available: true, olur: 40, raw: 0.4 }, 0, stats);
  const secondHalf = predictionHistory[0].modelFeatures.context;
  assert.equal(secondHalf.elapsedMinute, 1);
  assert.equal(secondHalf.remainingMinutes, 46);
});

test('eski veritabanı snapshotları model_features olmadan da yüklenebilir', () => {
  const { snapshotFromDatabase } = require('../server');
  const restored = snapshotFromDatabase({
    id: 'legacy-no-features',
    match_id: 'legacy-match',
    prediction_type: 'second_half_away',
    minute: 70,
    added_minute: 0,
    goals_so_far: 0,
    probability: '35',
    resolved: false,
    outcome: null
  });
  assert.equal(restored.modelFeatures, undefined);
  assert.equal(restored.predictionPhase, 'pre_goal');
  assert.equal(restored.probability, 35);
});

test('tahmin geri yükleme yazımları 50 satırlık sınırlı gruplara ayrılır', () => {
  const { snapshotChunks } = require('../server');
  const chunks = snapshotChunks(Array.from({ length: 123 }, (_, index) => index));
  assert.deepEqual(chunks.map(chunk => chunk.length), [50, 50, 23]);
  assert.equal(chunks.flat().length, 123);
});

test('devre bazlı kaleci kurtarışları ve fauller ayrı ayrı ayrıştırılır', () => {
  const source = {
    stats_halves: {
      second: [
        { type: 'saves', home: 2, away: 5 },
        { type: 'fouls', home: 8, away: 11 }
      ]
    }
  };
  const stats = halfStats([source], 2, match('half-defensive-stats'));
  assert.equal(stats.savesHome, 2);
  assert.equal(stats.savesAway, 5);
  assert.equal(stats.saves, 7);
  assert.equal(stats.foulsHome, 8);
  assert.equal(stats.foulsAway, 11);
  assert.equal(stats.fouls, 19);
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

test('resolved=false olan eski outcome=false kayıtları gerçek maç sonucuyla çözümlenir', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'legacy-false-outcome-unresolved';
  predictionHistory.push({
    id: id + ':remaining_match:legacy', matchId: id,
    predictionType: 'remaining_match', goalsSoFar: 0,
    probability: 62, outcome: false, resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z',
    resolvedAt: '2026-12-20T12:00:00.000Z'
  });
  const count = reconcilePredictionsWithResults([{
    matchId: id, homeScore: 1, awayScore: 0, status: 'finished'
  }]);
  const row = predictionHistory.find(item => item.matchId === id);
  assert.equal(count, 1);
  assert.equal(row.resolved, true);
  assert.equal(row.outcome, true);
});

test('eski resolved=false kaydındaki çelişkili outcome doğrulanmış FT skoruyla düzeltilir', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'legacy-stale-outcome-corrected';
  const row = {
    id: id + ':remaining_match:legacy', matchId: id,
    predictionType: 'remaining_match', goalsSoFar: 0,
    probability: 62, outcome: true, resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z',
    resolvedAt: '2026-12-20T12:00:00.000Z'
  };
  predictionHistory.push(row);
  const count = reconcilePredictionsWithResults([
    { matchId: id, homeScore: 0, awayScore: 0, status: 'finished' }
  ]);
  assert.equal(count, 1);
  assert.equal(row.resolved, true);
  assert.equal(row.outcome, false);
  assert.ok(row.resolvedAt);
});

test('çelişkili iptal sonucu eski outcome ve resolved_at alanlarını güvenilir sonuç saymaz', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  resetHistory();
  const id = 'legacy-canceled-stale-outcome';
  const row = {
    id: id + ':remaining_match:legacy', matchId: id,
    predictionType: 'remaining_match', goalsSoFar: 0,
    probability: 62, outcome: true, resolved: false,
    createdAt: '2026-12-20T10:00:00.000Z',
    resolvedAt: '2026-12-20T12:00:00.000Z'
  };
  predictionHistory.push(row);
  const count = reconcilePredictionsWithResults([
    { matchId: id, homeScore: 1, awayScore: 0, status: 'finished' },
    { matchId: id, homeScore: 0, awayScore: 0, status: 'canceled' }
  ]);
  assert.equal(count, 0);
  assert.equal(row.resolved, false);
  assert.equal(row.outcome, true);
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
  assert.equal(prediction.home.metricCoverage, 65);
  assert.ok(prediction.home.olur > prediction.away.olur);
});

test('gerçek xG yoksa diğer istatistikler xG ağırlığını devralır', () => {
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
  assert.equal(result.total.available, true);
  assert.equal(result.total.hasRealXg, false);
  assert.equal(result.total.redistributedForMissingXg, true);
  assert.equal(result.home.available, true);
  assert.equal(result.away.available, true);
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

test('ilk yarı takım pazarları aynı toplam gol fazını kullanır', () => {
  const { predictionPhaseGoals } = require('../server');
  const m = match('first-half-shared-phase', 0, 1, 38);
  assert.equal(predictionPhaseGoals(m, 'first_half_total'), 1);
  assert.equal(predictionPhaseGoals(m, 'first_half_home'), 1);
  assert.equal(predictionPhaseGoals(m, 'first_half_away'), 1);
});

test('ikinci yarı takım pazarları devre arası skorunu dışarıda bırakıp ortak faz kullanır', () => {
  const { predictionPhaseGoals, halfTimeScores } = require('../server');
  const id = 'second-half-shared-phase';
  halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
  const m = match(id, 1, 1, 72);
  assert.equal(predictionPhaseGoals(m, 'second_half_total'), 1);
  assert.equal(predictionPhaseGoals(m, 'second_half_home'), 1);
  assert.equal(predictionPhaseGoals(m, 'second_half_away'), 1);
  halfTimeScores.delete(id);
});

test('AET sonucu normal ikinci yarı pazarlarını uzatma golleriyle sonuçlandırmaz', () => {
  const { resolveHalfTimePredictions, predictionHistory } = require('../server');
  const matchId = 'aet-second-half-is-unknown';
  const originalLength = predictionHistory.length;
  const types = ['first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'];
  try {
    for (const predictionType of types) predictionHistory.push({
      id: matchId + ':' + predictionType, matchId, predictionType,
      goalsSoFar: 0, probability: 60, outcome: null, resolved: false,
      createdAt: '2026-12-21T10:00:00.000Z'
    });
    assert.equal(resolveHalfTimePredictions(
      matchId, 3, 2, { home: 1, away: 0, total: 1 },
      { includeSecondHalf: false }
    ), true);
    for (const type of types.slice(0, 3)) {
      assert.equal(predictionHistory.find(row => row.id === matchId + ':' + type).resolved, true);
    }
    for (const type of types.slice(3)) {
      assert.equal(predictionHistory.find(row => row.id === matchId + ':' + type).resolved, false);
    }
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('reconciliation tüm uzatma ve penaltı final durumlarında ikinci yarı pazarlarını açık bırakır', () => {
  const { reconcilePredictionsWithResults, predictionHistory, halfTimeScores } = require('../server');
  for (const status of ['AET', 'after_extra_time', 'afterextratime', 'after_penalties']) {
    resetHistory();
    const id = 'aet-reconcile-' + status;
    halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
    const types = ['remaining_match', 'first_half_total', 'first_half_home',
      'first_half_away', 'second_half_total', 'second_half_home', 'second_half_away'];
    for (const predictionType of types) predictionHistory.push({
      id: id + ':' + predictionType, matchId: id, predictionType,
      goalsSoFar: 0, probability: 60, outcome: null, resolved: false
    });
    reconcilePredictionsWithResults([{
      matchId: id, homeScore: 3, awayScore: 2, status
    }]);
    for (const type of ['first_half_total', 'first_half_home', 'first_half_away']) {
      assert.equal(predictionHistory.find(row => row.id === id + ':' + type).resolved, true, status + ':' + type);
    }
    for (const type of ['remaining_match', 'second_half_total', 'second_half_home', 'second_half_away']) {
      assert.equal(predictionHistory.find(row => row.id === id + ':' + type).resolved, false, status + ':' + type);
    }
    halfTimeScores.delete(id);
  }
});

test('sağlayıcılar FT ve AET durumunda çelişirse ikinci yarı tahminleri çözülmez', () => {
  const { reconcilePredictionsWithResults, predictionHistory, halfTimeScores } = require('../server');
  for (const rows of [
    ['finished', 'AET'],
    ['AET', 'finished']
  ]) {
    resetHistory();
    const id = 'mixed-final-status-' + rows.join('-');
    halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
    for (const predictionType of ['remaining_match', 'second_half_total', 'second_half_home', 'second_half_away']) {
      predictionHistory.push({
        id: id + ':' + predictionType, matchId: id, predictionType,
        goalsSoFar: 0, probability: 60, outcome: null, resolved: false
      });
    }
    reconcilePredictionsWithResults(rows.map(status => ({
      matchId: id, homeScore: 3, awayScore: 2, status
    })));
    for (const predictionType of ['remaining_match', 'second_half_total', 'second_half_home', 'second_half_away']) {
      assert.equal(predictionHistory.find(row => row.id === id + ':' + predictionType).resolved, false);
    }
    halfTimeScores.delete(id);
  }
});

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
  for (const halfTime of [
    { home: null, away: 0, total: 0 },
    { home: '', away: 0, total: 0 },
    { home: true, away: 0, total: 1 },
    { home: 0.5, away: 0, total: 0.5 },
    { home: 0, away: false, total: 0 }
  ]) assert.equal(resolveHalfTimePredictions(matchId, 2, 1, halfTime), false);
  for (const [home, away] of [[true, 1], [2.5, 1], [null, 1]]) {
    assert.equal(resolveHalfTimePredictions(
      matchId, home, away, { home: 0, away: 0, total: 0 }
    ), false);
  }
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

test('ikinci yarı toplam kurtarış ve faullerden devre arası değerleri çıkarılır', () => {
  const { normalizeGoalApiStats, marketStatsForHalf, halfTimeStats } = require('../server');
  const m = match('second-half-saves-fouls', 0, 0, 65);
  const normalized = normalizeGoalApiStats({
    match: {
      fullTime: [
        { type: 'Goalkeeper Saves', home: 6, away: 4 },
        { type: 'Fouls', home: 13, away: 17 }
      ]
    }
  }, m, 2);
  halfTimeStats.set(m.id, {
    saves: 6, savesHome: 4, savesAway: 2,
    fouls: 20, foulsHome: 9, foulsAway: 11
  });
  const second = marketStatsForHalf([normalized], m, 2);
  assert.equal(second.savesHome, 2);
  assert.equal(second.savesAway, 2);
  assert.equal(second.saves, 4);
  assert.equal(second.foulsHome, 4);
  assert.equal(second.foulsAway, 6);
  assert.equal(second.fouls, 10);
  halfTimeStats.delete(m.id);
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

test('eski devre yardımcısı xG yokken yeterli diğer veri olmadan tahmin üretmez', () => {
  const { predict } = require('../server');
  const result = predict({
    shots: 16,
    shotsOnTarget: 6
  }, match('legacy-half-no-xg', 0, 0, 35), 1);
  assert.equal(result.available, false);
  assert.equal(result.hasRealXg, false);
  assert.match(result.reason, /kapsamı düşük/);

  const zeroXg = predict({ xg: 0 }, match('legacy-half-zero-xg', 0, 0, 35), 1);
  assert.equal(zeroXg.available, true);
});

test('kalibrasyon aynı maç ve pazarı tek kez sayıp ilk tahminin yanlış pozitifini korur', () => {
  const { calibrationSummary, predictionHistory } = require('../server');
  resetHistory();
  predictionHistory.push(
    {
      matchId: 'same-match-one-market', predictionType: 'first_half_away',
      predictionPhase: 'pre_goal', goalsSoFar: 0, probability: 75,
      outcome: false, minute: 20,
      createdAt: '2026-12-18T19:20:00.000Z',
      resolvedAt: '2026-12-18T19:30:00.000Z'
    },
    {
      matchId: 'same-match-one-market', predictionType: 'first_half_away',
      predictionPhase: 'post_goal', goalsSoFar: 1, probability: 25,
      outcome: false, minute: 38,
      createdAt: '2026-12-18T19:38:00.000Z',
      resolvedAt: '2026-12-18T19:50:00.000Z'
    }
  );
  const market = calibrationSummary().byMarket.first_half_away;
  assert.equal(market.resolved, 1);
  assert.equal(market.falsePositiveCount, 1);
  assert.equal(market.trueNegativeCount, 0);
});

test('kalibrasyon ve performans raporları geçersiz zamanı atlar ve eşit zaman damgasını kararlı seçer', () => {
  const { calibrationSummary, performanceSummary, predictionHistory } = require('../server');
  resetHistory();
  const sameTimeLaterId = {
    id: 'z-snapshot', matchId: 'stable-first-choice',
    predictionType: 'first_half_home', probability: 75, outcome: true,
    minute: 20, createdAt: '2026-12-18T19:20:00.000Z',
    resolvedAt: '2026-12-18T19:30:00.000Z'
  };
  const sameTimeEarlierId = {
    id: 'a-snapshot', matchId: 'stable-first-choice',
    predictionType: 'first_half_home', probability: 25, outcome: false,
    minute: 20, createdAt: '2026-12-18T19:20:00.000Z',
    resolvedAt: '2026-12-18T19:30:00.000Z'
  };
  const invalidTime = {
    id: '0-invalid-time', matchId: 'stable-first-choice',
    predictionType: 'first_half_home', probability: 99, outcome: true,
    minute: 1, createdAt: 'not-a-date',
    resolvedAt: '2026-12-18T19:30:00.000Z'
  };
  predictionHistory.push(sameTimeLaterId, invalidTime, sameTimeEarlierId);

  const calibration = calibrationSummary().byMarket.first_half_home;
  assert.equal(calibration.resolved, 1);
  assert.equal(calibration.trueNegativeCount, 1);
  assert.equal(calibration.truePositiveCount, 0);
  assert.equal(performanceSummary().count, 1);

  resetHistory();
  predictionHistory.push(sameTimeEarlierId, sameTimeLaterId, invalidTime);
  const reversed = calibrationSummary().byMarket.first_half_home;
  assert.equal(reversed.resolved, 1);
  assert.equal(reversed.trueNegativeCount, 1);
  assert.equal(performanceSummary().count, 1);
});

test('ev sahibi ve deplasman pazarları yanlış pozitifleri ayrı raporlar', () => {
  const { calibrationSummary, predictionHistory } = require('../server');
  resetHistory();
  const base = {
    minute: 35,
    createdAt: '2026-12-18T20:00:00.000Z',
    resolvedAt: '2026-12-18T21:00:00.000Z'
  };
  predictionHistory.push(
    { ...base, matchId: 'side-fp-home', predictionType: 'first_half_home', probability: 80, outcome: true },
    { ...base, matchId: 'side-fp-away', predictionType: 'first_half_away', probability: 80, outcome: false },
    { ...base, matchId: 'side-fp-away-2', predictionType: 'first_half_away', probability: 30, outcome: true }
  );

  const report = calibrationSummary();
  assert.equal(report.byMarket.first_half_home.truePositiveCount, 1);
  assert.equal(report.byMarket.first_half_home.falsePositiveCount, 0);
  assert.equal(report.byMarket.first_half_away.truePositiveCount, 0);
  assert.equal(report.byMarket.first_half_away.falsePositiveCount, 1);
  assert.equal(report.byMarket.first_half_away.falseNegativeCount, 1);
  assert.equal(report.byMarket.first_half_away.falseDiscoveryRate, 1);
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

test('kalan maç tahmini gerçek xG yoksa diğer istatistiklerin ağırlığını yeniden dağıtır', () => {
  const { predictRemainingMatch } = require('../server');
  const result = predictRemainingMatch({
    shots: 18,
    shotsOnTarget: 7,
    dangerousAttacks: 55,
    attacks: 100,
    possession: 58
  }, match('remaining-no-xg', 0, 0, 62));
  assert.equal(result.available, true);
  assert.equal(result.hasRealXg, false);
  assert.equal(result.redistributedForMissingXg, true);
});

test('kalan maç tahmini altı sabit ağırlığı korur ve düşük kapsamda kapanır', () => {
  const { predictRemainingMatch } = require('../server');
  const lowCoverage = predictRemainingMatch({
    xg: 1.2
  }, match('remaining-low-coverage', 0, 0, 62));
  assert.equal(lowCoverage.available, false);
  assert.equal(lowCoverage.metricCoverage, 40);

  const sufficient = predictRemainingMatch({
    xg: 1.2,
    shotsOnTarget: 6,
    shots: 12,
    dangerousAttacks: 55,
    attacks: 100,
    possession: 58
  }, match('remaining-sufficient', 0, 0, 62));
  assert.equal(sufficient.available, true);
  assert.equal(sufficient.metricCoverage, 90);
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
  assert.ok(Number.isFinite(prediction.home.raw));
  assert.ok(prediction.home.raw >= 0 && prediction.home.raw <= 1);
  assert.ok(Number.isFinite(prediction.away.raw));
  assert.ok(prediction.away.raw >= 0 && prediction.away.raw <= 1);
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
  assert.equal(totalGoals({ homeScore: Number.MAX_SAFE_INTEGER, awayScore: 1 }), null);
  assert.equal(totalGoals({ homeScore: '9007199254740992', awayScore: 0 }), null);
  assert.equal(totalGoals({ homeScore: true, awayScore: 0 }), null);
  assert.equal(totalGoals({ homeScore: -1, awayScore: 0 }), null);
});

test('maçın kalanına ait tahmin istatistik yoksa kullanılamaz olarak döner', () => {
  const prediction = predictRemainingMatch({}, match('no-stats'));
  assert.equal(prediction.available, false);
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
        outcome: true,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()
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
    halfTimeStats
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

  const invalidStates = [
    { home: null, away: 1, total: 1 },
    { home: '', away: 1, total: 1 },
    { home: true, away: 0, total: 1 },
    { home: 1.5, away: 0, total: 1.5 },
    { home: 1, away: 1, total: 1 },
    { home: 1, away: 0, total: 1.5 }
  ];
  invalidStates.forEach((state, index) => {
    const invalidId = 'invalid-persisted-halftime-' + index;
    assert.equal(restoreHalfTimeState({
      ...saved, matchId: invalidId, score: JSON.stringify(state)
    }), false);
    assert.equal(halfTimeScores.has(invalidId), false);
  });
  for (const [home, away] of [[null, 0], ['', 0], [true, 0], [1.5, 0]]) {
    assert.equal(createHalfTimeStateSnapshot(fixture, stats, home, away), null);
  }

  assert.equal(restoreHalfTimeState({
    ...saved,
    matchId: 'invalid-halftime',
    score: '{"home":2,"away":1,"total":9,"stats":{}}'
  }), false);

  halfTimeScores.delete(fixture.id);
  halfTimeStats.delete(fixture.id);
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
        outcome: true,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()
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

test('takım pazarı kalibrasyonu eski faz etiketli kayıtları dışarıda bırakır', () => {
  const { calibratePrediction, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    const common = {
      league: 'Ortak Faz Sürüm Ligi',
      predictionType: 'first_half_home',
      probability: 60,
      outcome: true,
      resolved: true,
      predictionPhase: 'post_goal'
    };
    predictionHistory.push(
      { ...common, matchId: 'legacy-team-phase', id: 'legacy-team-phase-row' },
      { ...common, matchId: 'versioned-team-phase', id: 'versioned-team-phase-row',
        modelFeatures: { calibrationPhaseVersion: 2 } }
    );
    const result = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_home',
      'Ortak Faz Sürüm Ligi',
      1
    );
    assert.equal(result.calibrated, false);
    assert.equal(result.calibrationSamples, 1);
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

test('kalibrasyon eşit dakika ve zaman damgasında kimliğe göre kararlı son tahmini seçer', () => {
  const { calibratePrediction, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    const common = {
      matchId: 'calibration-stable-tie',
      league: 'Kararlı Seçim Ligi',
      predictionType: 'first_half_total',
      minute: 30,
      createdAt: '2026-12-20T10:30:00.000Z',
      resolvedAt: '2026-12-20T10:31:00.000Z'
    };
    predictionHistory.push(
      { ...common, id: 'z-later-id', probability: 82, outcome: false },
      { ...common, id: 'a-earlier-id', probability: 60, outcome: true }
    );
    const result = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_total',
      'Kararlı Seçim Ligi'
    );
    assert.equal(result.calibrated, false);
    assert.equal(result.calibrationSamples, 1);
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
  assert.ok(Math.abs(summary.brier - ((0.16 + 0.01 + 0.4225) / 3)) < 1e-12);
  assert.ok(Number.isFinite(summary.logLoss));
  assert.equal(summary.buckets[1].count, 1);
  assert.equal(summary.buckets[1].predicted_percent, 35);
  assert.equal(summary.buckets[1].actual_percent, 100);
  assert.equal(summary.buckets[1].threshold_accuracy, 0);
  assert.equal(summary.buckets[3].count, 1);
  assert.equal(summary.buckets[3].actual_percent, 100);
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
    assert.equal(summary.byMarket.first_half_total.correct, 2);
    assert.equal(summary.byMarket.first_half_total.accuracy, 100);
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
    assert.ok(homePressure.home.teamShare > plain.home.teamShare);
    assert.ok(homeRedCard.home.teamShare < plain.home.teamShare);
    assert.ok(awayRedCard.home.teamShare > plain.home.teamShare);
    for (const result of [homePressure, homeRedCard, awayRedCard]) {
      for (const market of [result.total, result.home, result.away]) {
        assert.equal(market.half, half);
        assert.equal(Math.round((market.olur + market.olmaz) * 10) / 10, 100);
      }
    }
  }
});


test('kırmızı kart olayları sıralı olmasa da gelecek dakika tahmini etkilemez', () => {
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
  const pastOnly = match('red-card-past-only', 0, 1, 30);
  pastOnly.events = [
    { type: 'Card', detail: 'Red Card', minute: 12, team: { name: 'Home FC' } }
  ];
  const futureFirst = match('red-card-future-first', 0, 1, 30);
  futureFirst.events = [
    { type: 'Card', detail: 'Red Card', minute: 70, team: { name: 'Home FC' } },
    { type: 'Card', detail: 'Red Card', minute: 12, team: { name: 'Home FC' } }
  ];

  const expected = predictHalfMarkets(base, pastOnly, 1);
  const actual = predictHalfMarkets(base, futureFirst, 1);
  assert.equal(actual.home.available, true);
  assert.equal(actual.away.available, true);
  assert.equal(actual.home.olur, expected.home.olur);
  assert.equal(actual.away.olur, expected.away.olur);
});

test('kırmızı kart istatistiği ile aynı olay kaydı iki kez sayılmaz', () => {
  const { predictHalfMarkets } = require('../server');
  const stats = {
    xg: 1.4, xgHome: 0.8, xgAway: 0.6,
    shotsOnTargetHome: 4, shotsOnTargetAway: 3,
    shotsHome: 8, shotsAway: 7,
    dangerousAttacksHome: 25, dangerousAttacksAway: 22,
    attacksHome: 50, attacksAway: 48,
    possessionHome: 52, possessionAway: 48
  };
  const eventOnly = match('red-card-event-only', 0, 1, 35);
  eventOnly.events = [
    { type: 'Card', detail: 'Red Card', minute: 18, team: { name: 'Ev Sahibi' } }
  ];
  const statAndEvent = match('red-card-stat-and-event', 0, 1, 35);
  statAndEvent.events = eventOnly.events;
  const eventResult = predictHalfMarkets(stats, eventOnly, 1);
  const combinedResult = predictHalfMarkets({
    ...stats, redCardsHome: 1, redCardsAway: 0
  }, statAndEvent, 1);

  assert.equal(combinedResult.home.olur, eventResult.home.olur);
  assert.equal(combinedResult.away.olur, eventResult.away.olur);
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

test('takım ayrımı kapsamı düşükse ev ve deplasman tahmini beklemeye alınır', () => {
  const { predictHalfMarkets } = require('../server');
  const m = match('low-team-split-coverage', 0, 0, 30);
  const markets = predictHalfMarkets({
    xg: 1.1,
    shotsOnTarget: 4,
    shots: 8,
    dangerousAttacks: 40,
    attacksHome: 40,
    attacksAway: 35,
    possessionHome: null,
    possessionAway: null
  }, m, 1);

  assert.equal(markets.total.available, true);
  assert.equal(markets.home.available, false);
  assert.equal(markets.away.available, false);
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
      { matchId: 'reliability-a', predictionType: 'first_half_total', probability: 35, outcome: true, minute: 25, createdAt: '2026-12-18T19:20:00.000Z' },
      { matchId: 'reliability-b', predictionType: 'first_half_total', probability: 38, outcome: false, minute: 30, createdAt: '2026-12-18T19:30:00.000Z' }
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

test('kalibrasyon ve performans ilk tahmini seçerek terminal dakika yanlılığını önler', () => {
  const { calibrationSummary, performanceSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      {
        id: 'dedupe-old', matchId: 'dedupe-match', predictionType: 'remaining_match',
        probability: 20, outcome: false, minute: 18, addedMinute: 0,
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

    const firstOnly = calibration.byMarket.remaining_match;
    assert.equal(firstOnly.correct, 2);
    assert.equal(firstOnly.accuracy, 100);
    assert.equal(performance.accuracy, 100);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('kalibrasyon özeti eksik olasılıkları sıfır kabul etmez', () => {
  const { calibrationSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    predictionHistory.push(
      { id: 'invalid-null-calibration', matchId: 'invalid-null-calibration', predictionType: 'first_half_away', probability: null, outcome: false, createdAt: '2026-12-20T10:00:00.000Z', resolvedAt: '2026-12-20T10:01:00.000Z' },
      { id: 'invalid-empty-calibration', matchId: 'invalid-empty-calibration', predictionType: 'first_half_away', probability: '', outcome: false, createdAt: '2026-12-20T10:02:00.000Z', resolvedAt: '2026-12-20T10:03:00.000Z' },
      { id: 'valid-zero-calibration', matchId: 'valid-zero-calibration', predictionType: 'first_half_away', probability: 0, outcome: false, createdAt: '2026-12-20T10:04:00.000Z', resolvedAt: '2026-12-20T10:05:00.000Z' }
    );
    const summary = calibrationSummary();
    assert.equal(summary.byMarket.first_half_away.resolved, 1);
    assert.equal(summary.byMarket.first_half_away.correct, 1);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('skoru eksik FT yanıtı düzeltilince sonuçlar ve yarı tahminleri sonradan çözülür', () => {
  const { finishMatch, predictionHistory, halfTimeScores } = require('../server');
  const matchId = 'late-final-score-recovery';
  const originalLength = predictionHistory.length;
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
    halfTimeScores.delete(matchId);
  }
});

test('yedek sağlayıcı eşleşmesi belirsiz aynı takım fikstürlerini birleştirmez', () => {
  const { findBackupFixtureMatch, sameFixtureTeams, teamMatchKey } = require('../server');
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
  assert.equal(findBackupFixtureMatch([{
    ...sameFixture, country: 'Türkiye', league: '1. Lig', season: '2026'
  }], {
    ...incoming, country: 'Türkiye', league: '2. Lig', season: '2026'
  }, currentTime), null);
  assert.equal(findBackupFixtureMatch([{
    ...sameFixture, country: 'Türkiye', league: '1. Lig', season: '2025'
  }], {
    ...incoming, country: 'Türkiye', league: '1. Lig', season: '2026'
  }, currentTime), null);
  assert.equal(findBackupFixtureMatch([{
    ...sameFixture, country: 'Türkiye', league: '1. Lig', season: '2026'
  }], {
    ...incoming, country: 'Türkiye', league: '1. Lig', season: '2026'
  }, currentTime)?.id, 'primary-1');

  const farAway = {
    id: 'different-day',
    home: incoming.home,
    away: incoming.away,
    kickoff: '2026-12-20T12:00:00.000Z'
  };
  assert.equal(findBackupFixtureMatch([farAway], incoming, currentTime), null);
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


test('farklı sağlayıcıların tutarsız takım ayrımları mevcut maç toplamıyla birleştirilmez', () => {
  const { summarizeMatchStats } = require('../server');
  const result = summarizeMatchStats([
    { stats: [{ key: 'Total Shots', value: 20 }] },
    { stats: [{ key: 'Total Shots', home: 8, away: 9 }] }
  ]);

  assert.equal(result.shots, 20);
  assert.equal(result.shotsHome, undefined);
  assert.equal(result.shotsAway, undefined);
});

test('takım ayrımları mevcut maç toplamıyla uyuşuyorsa güvenle tamamlanır', () => {
  const { summarizeMatchStats } = require('../server');
  const result = summarizeMatchStats([
    { stats: [{ key: 'Total Shots', value: 17 }] },
    { stats: [{ key: 'Total Shots', home: 8, away: 9 }] }
  ]);

  assert.equal(result.shots, 17);
  assert.equal(result.shotsHome, 8);
  assert.equal(result.shotsAway, 9);
});

test('tek taraflı takım istatistiği maç toplamı veya sıfır üretmez', () => {
  const { summarizeMatchStats } = require('../server');
  const result = summarizeMatchStats([
    { stats: [{ key: 'Total Shots', home: 8 }] }
  ], { home: 'Home FC', away: 'Away FC' });

  assert.equal(result.shotsHome, 8);
  assert.equal(result.shotsAway, undefined);
  assert.equal(result.shots, undefined);
});

test('gerçek sıfır takım istatistiği eksik veri sayılmaz', () => {
  const { summarizeMatchStats } = require('../server');
  const result = summarizeMatchStats([
    { stats: [{ key: 'Total Shots', home: 0, away: 4 }] }
  ], { home: 'Home FC', away: 'Away FC' });

  assert.equal(result.shotsHome, 0);
  assert.equal(result.shotsAway, 4);
  assert.equal(result.shots, 4);
});

test('xG takım ayrımlarında yalnızca küçük yuvarlama farkı kabul edilir', () => {
  const { summarizeMatchStats } = require('../server');
  const withinTolerance = summarizeMatchStats([
    { stats: [{ key: 'Expected Goals', value: 1.0 }] },
    { stats: [{ key: 'Expected Goals', home: 0.6, away: 0.45 }] }
  ]);
  assert.equal(withinTolerance.xg, 1.0);
  assert.equal(withinTolerance.xgHome, 0.6);
  assert.equal(withinTolerance.xgAway, 0.45);

  const outsideTolerance = summarizeMatchStats([
    { stats: [{ key: 'Expected Goals', value: 1.0 }] },
    { stats: [{ key: 'Expected Goals', home: 0.6, away: 0.46 }] }
  ]);
  assert.equal(outsideTolerance.xg, 1.0);
  assert.equal(outsideTolerance.xgHome, undefined);
  assert.equal(outsideTolerance.xgAway, undefined);
});

test('PitchAPI canlı ve detay istatistikleri arasında açık zaman damgası varsa en yeni veri önceliklidir', () => {
  const { orderPrimaryStatsSourcesByFreshness, summarizeMatchStats } = require('../server');
  const olderLive = {
    providerUpdatedAt: '2026-12-19T11:58:00.000Z',
    stats: [{ key: 'Expected Goals', value: 0.6 }]
  };
  const newerDetails = {
    providerUpdatedAt: '2026-12-19T11:59:00.000Z',
    stats: [{ key: 'Expected Goals', value: 1.1 }]
  };

  const ordered = orderPrimaryStatsSourcesByFreshness([olderLive, newerDetails]);
  assert.equal(ordered[0], newerDetails);
  assert.equal(summarizeMatchStats(ordered).xg, 1.1);

  // Without comparable provider timestamps, preserve live-snapshot priority.
  const untimedLive = { stats: [{ key: 'Expected Goals', value: 0.7 }] };
  const untimedDetails = { stats: [{ key: 'Expected Goals', value: 1.2 }] };
  const fallbackOrder = orderPrimaryStatsSourcesByFreshness([untimedLive, untimedDetails]);
  assert.equal(fallbackOrder[0], untimedLive);
  assert.equal(summarizeMatchStats(fallbackOrder).xg, 0.7);

  // Numeric provider timestamps are accepted as Unix seconds or milliseconds.
  const numericSeconds = {
    providerUpdatedAt: Math.floor(Date.parse('2026-12-19T11:59:00.000Z') / 1000),
    stats: [{ key: 'Expected Goals', value: 1.3 }]
  };
  const numericMillis = {
    providerUpdatedAt: Date.parse('2026-12-19T11:58:00.000Z'),
    stats: [{ key: 'Expected Goals', value: 0.8 }]
  };
  const numericOrder = orderPrimaryStatsSourcesByFreshness([numericMillis, numericSeconds]);
  assert.equal(numericOrder[0], numericSeconds);
  assert.equal(summarizeMatchStats(numericOrder).xg, 1.3);

  const numericStringSeconds = {
    providerUpdatedAt: String(Math.floor(Date.parse('2026-12-19T12:00:00.000Z') / 1000)),
    stats: [{ key: 'Expected Goals', value: 1.5 }]
  };
  const invalidTimestamp = {
    providerUpdatedAt: 'not-a-timestamp',
    stats: [{ key: 'Expected Goals', value: 2.0 }]
  };
  const stringOrder = orderPrimaryStatsSourcesByFreshness([numericMillis, numericStringSeconds]);
  assert.equal(stringOrder[0], numericStringSeconds);
  assert.equal(summarizeMatchStats(stringOrder).xg, 1.5);
  // Invalid timestamps must not displace a valid source based on array order.
  const invalidOrder = orderPrimaryStatsSourcesByFreshness([invalidTimestamp, numericStringSeconds]);
  assert.equal(invalidOrder[0], invalidTimestamp);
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
    { stats: [{ key: 'shots', value: 8 }] },
    { stats: [{ key: 'corners', value: 3 }], providerUpdatedAt: String(Math.floor((now - 30000) / 1000)) },
    { stats: [{ key: 'cards', value: 1 }], providerUpdatedAt: now - 45000 }
  ], now);
  assert.equal(accepted.length, 4);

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

test('performans raporu ev sahibi ve deplasman gol pazarlarını ayrı kapsar', () => {
  const { performanceSummary } = require('../server');
  const rows = [
    { matchId: 'performance-home', predictionType: 'first_half_home', probability: 80, outcome: true, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' },
    { matchId: 'performance-away', predictionType: 'first_half_away', probability: 80, outcome: false, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' },
    { matchId: 'performance-total', predictionType: 'first_half_total', probability: 60, outcome: true, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' }
  ];
  const summary = performanceSummary(rows);
  assert.equal(summary.count, 3);
  assert.equal(summary.byMarket.first_half_home.count, 1);
  assert.equal(summary.byMarket.first_half_home.accuracy, 100);
  assert.equal(summary.byMarket.first_half_away.count, 1);
  assert.equal(summary.byMarket.first_half_away.accuracy, 0);
  assert.equal(summary.byMarket.first_half_total.count, 1);
  assert.equal(summary.byMarket.first_half_away.falsePositiveCount, 1);
  assert.equal(summary.byMarket.first_half_away.falseDiscoveryRate, 1);
  assert.equal(summary.byMarket.first_half_home.falsePositiveCount, 0);
});

test('performans raporu null, boş ve boolean olasılıkları sıfır tahmin olarak saymaz', () => {
  const { performanceSummary } = require('../server');
  const rows = [
    { matchId: 'missing-null', predictionType: 'first_half_away', probability: null, outcome: false, minute: 20, createdAt: '2026-12-18T10:00:00.000Z' },
    { matchId: 'missing-empty', predictionType: 'first_half_away', probability: '   ', outcome: false, minute: 20, createdAt: '2026-12-18T10:01:00.000Z' },
    { matchId: 'missing-boolean', predictionType: 'first_half_away', probability: false, outcome: false, minute: 20, createdAt: '2026-12-18T10:02:00.000Z' },
    { matchId: 'real-zero', predictionType: 'first_half_away', probability: 0, outcome: false, minute: 20, createdAt: '2026-12-18T10:03:00.000Z' },
    { matchId: 'valid-number', predictionType: 'first_half_away', probability: '25', outcome: true, minute: 20, createdAt: '2026-12-18T10:04:00.000Z' }
  ];
  const summary = performanceSummary(rows);
  assert.equal(summary.count, 2);
  assert.equal(summary.byMarket.first_half_away.count, 2);
  assert.equal(summary.byMarket.first_half_away.accuracy, 50);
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


test('snapshot bucket hesabı uzatma dakikalarını tam dakika olarak sayar', () => {
  resetHistory();
  const id = 'stoppage-snapshot-bucket';
  const stats = { xg: 0.8, xgHome: 0.5, xgAway: 0.3 };
  saveSnapshot(
    { ...match(id, 1, 0, 44), addedMinute: 4 },
    'first_half_total',
    { available: true, olur: 60, raw: 0.6 },
    0,
    stats
  );
  const before = predictionHistory.filter(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(before.length, 1);

  saveSnapshot(
    match(id, 1, 0, 45, { addedMinute: 0 }),
    'first_half_total',
    { available: true, olur: 61, raw: 0.61 },
    0,
    stats
  );
  const after = predictionHistory.filter(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(after.length, 1);
});

test('snapshot kaydı eksik veya geçersiz maç dakikasını sıfır olarak uydurmaz', () => {
  resetHistory();
  const invalidClockMatches = [
    { id: 'null-minute', minute: null },
    { id: 'blank-minute', minute: '' },
    { id: 'missing-minute', minute: undefined },
    { id: 'negative-minute', minute: -1 },
    { id: 'invalid-added-minute', minute: 35, addedMinute: ' ' }
  ];
  for (const item of invalidClockMatches) {
    saveSnapshot(
      { ...match(item.id, 0, 0, 35), ...item },
      'first_half_total',
      { available: true, olur: 60, raw: 0.6 },
      0,
      { xg: 0.8 }
    );
  }
  assert.equal(predictionHistory.filter(row =>
    invalidClockMatches.some(item => item.id === row.matchId)
  ).length, 0);
});

test('snapshot kayıtları null, boş ve aralık dışı olasılıkları sıfır gibi saklamaz', () => {
  resetHistory();
  const invalidPredictions = [
    {
      id: 'null-probability',
      pred: {
        available: true, olur: null, raw: '', momentumAdjustment: '',
        historicalBaseline: {
          available: true, probability: null, distinctMatchCount: null
        }
      }
    },
    {
      id: 'out-of-range-probability',
      pred: {
        available: true, olur: 140, raw: 1.4, momentumAdjustment: 0,
        historicalBaseline: {
          available: true, probability: 130, distinctMatchCount: -4
        }
      }
    }
  ];
  for (const item of invalidPredictions) {
    saveSnapshot(
      match(item.id, 0, 0, 35),
      'first_half_total',
      item.pred,
      0,
      { xg: null, shots: '' }
    );
  }
  for (const item of invalidPredictions) {
    const row = predictionHistory.find(snapshot => snapshot.matchId === item.id);
    assert.ok(row);
    assert.equal(row.modelFeatures.liveModelProbability, null);
    assert.equal(row.modelFeatures.rawModelProbability, null);
    assert.equal(row.modelFeatures.historicalProbability, null);
    assert.equal(row.modelFeatures.momentumAdjustment,
      item.id === 'out-of-range-probability' ? 0 : null);
    assert.equal(row.modelFeatures.historicalSampleCount, 0);
    assert.deepEqual(row.modelFeatures.metrics, {});
  }
});

test('tahmin snapshotları canlı faktörleri ve takım ayrımını eğitim için saklar', () => {
  resetHistory();
  const id = 'model-feature-capture';
  const stats = {
    xg: 1.25, xgHome: 0.9, xgAway: 0.35,
    shotsOnTarget: 6, shotsOnTargetHome: 4, shotsOnTargetAway: 2,
    shots: 13, shotsHome: 8, shotsAway: 5,
    dangerousAttacks: 42, dangerousAttacksHome: 25, dangerousAttacksAway: 17,
    attacks: 88, attacksHome: 51, attacksAway: 37,
    possession: 56, possessionHome: 56, possessionAway: 44,
    bigChances: 3, corners: 7, redCardsHome: 1,
    leagueStrengthTotalAdjustment: 0.02
  };
  saveSnapshot(
    match(id, 1, 0, 37),
    'first_half_total',
    { available: true, olur: 68, raw: 0.64, momentumAdjustment: null,
      historicalBaseline: { available: true, probability: 61.5, distinctMatchCount: 120 } },
    1,
    stats
  );
  const row = predictionHistory.find(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(row.modelFeatures.schemaVersion, 1);
  assert.equal(row.modelFeatures.metrics.xgHome, 0.9);
  assert.equal(row.modelFeatures.metrics.xgAway, 0.35);
  assert.equal(row.modelFeatures.metrics.possessionHome, 56);
  assert.equal(row.modelFeatures.metrics.redCardsHome, 1);
  assert.equal(row.modelFeatures.liveModelProbability, 68);
  assert.equal(row.modelFeatures.rawModelProbability, 64);
  assert.equal(row.modelFeatures.momentumAdjustment, null);
  assert.equal(row.modelFeatures.historicalProbability, 61.5);
  assert.equal(row.modelFeatures.historicalSampleCount, 120);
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

test('performans raporu ev sahibi ve deplasman gol pazarlarını ayrı kapsar', () => {
  const { performanceSummary } = require('../server');
  const rows = [
    { matchId: 'performance-home', predictionType: 'first_half_home', probability: 80, outcome: true, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' },
    { matchId: 'performance-away', predictionType: 'first_half_away', probability: 80, outcome: false, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' },
    { matchId: 'performance-total', predictionType: 'first_half_total', probability: 60, outcome: true, minute: 30, createdAt: '2026-12-18T20:00:00.000Z', resolvedAt: '2026-12-18T21:00:00.000Z' }
  ];
  const summary = performanceSummary(rows);
  assert.equal(summary.count, 3);
  assert.equal(summary.byMarket.first_half_home.count, 1);
  assert.equal(summary.byMarket.first_half_home.accuracy, 100);
  assert.equal(summary.byMarket.first_half_away.count, 1);
  assert.equal(summary.byMarket.first_half_away.accuracy, 0);
  assert.equal(summary.byMarket.first_half_total.count, 1);
  assert.equal(summary.byMarket.first_half_away.falsePositiveCount, 1);
  assert.equal(summary.byMarket.first_half_away.falseDiscoveryRate, 1);
  assert.equal(summary.byMarket.first_half_home.falsePositiveCount, 0);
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


test('snapshot bucket hesabı uzatma dakikalarını tam dakika olarak sayar', () => {
  resetHistory();
  const id = 'stoppage-snapshot-bucket';
  const stats = { xg: 0.8, xgHome: 0.5, xgAway: 0.3 };
  saveSnapshot(
    { ...match(id, 1, 0, 44), addedMinute: 4 },
    'first_half_total',
    { available: true, olur: 60, raw: 0.6 },
    0,
    stats
  );
  const before = predictionHistory.filter(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(before.length, 1);

  saveSnapshot(
    match(id, 1, 0, 45, { addedMinute: 0 }),
    'first_half_total',
    { available: true, olur: 61, raw: 0.61 },
    0,
    stats
  );
  const after = predictionHistory.filter(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(after.length, 1);
});

test('snapshot kaydı eksik veya geçersiz maç dakikasını sıfır olarak uydurmaz', () => {
  resetHistory();
  const invalidClockMatches = [
    { id: 'null-minute', minute: null },
    { id: 'blank-minute', minute: '' },
    { id: 'missing-minute', minute: undefined },
    { id: 'negative-minute', minute: -1 },
    { id: 'invalid-added-minute', minute: 35, addedMinute: ' ' }
  ];
  for (const item of invalidClockMatches) {
    saveSnapshot(
      { ...match(item.id, 0, 0, 35), ...item },
      'first_half_total',
      { available: true, olur: 60, raw: 0.6 },
      0,
      { xg: 0.8 }
    );
  }
  assert.equal(predictionHistory.filter(row =>
    invalidClockMatches.some(item => item.id === row.matchId)
  ).length, 0);
});

test('snapshot kayıtları null, boş ve aralık dışı olasılıkları sıfır gibi saklamaz', () => {
  resetHistory();
  const invalidPredictions = [
    {
      id: 'null-probability',
      pred: {
        available: true, olur: null, raw: '', momentumAdjustment: '',
        historicalBaseline: {
          available: true, probability: null, distinctMatchCount: null
        }
      }
    },
    {
      id: 'out-of-range-probability',
      pred: {
        available: true, olur: 140, raw: 1.4, momentumAdjustment: 0,
        historicalBaseline: {
          available: true, probability: 130, distinctMatchCount: -4
        }
      }
    }
  ];
  for (const item of invalidPredictions) {
    saveSnapshot(
      match(item.id, 0, 0, 35),
      'first_half_total',
      item.pred,
      0,
      { xg: null, shots: '' }
    );
  }
  for (const item of invalidPredictions) {
    const row = predictionHistory.find(snapshot => snapshot.matchId === item.id);
    assert.ok(row);
    assert.equal(row.modelFeatures.liveModelProbability, null);
    assert.equal(row.modelFeatures.rawModelProbability, null);
    assert.equal(row.modelFeatures.historicalProbability, null);
    assert.equal(row.modelFeatures.momentumAdjustment,
      item.id === 'out-of-range-probability' ? 0 : null);
    assert.equal(row.modelFeatures.historicalSampleCount, 0);
    assert.deepEqual(row.modelFeatures.metrics, {});
  }
});

test('tahmin snapshotları canlı faktörleri ve takım ayrımını eğitim için saklar', () => {
  resetHistory();
  const id = 'model-feature-capture';
  const stats = {
    xg: 1.25, xgHome: 0.9, xgAway: 0.35,
    shotsOnTarget: 6, shotsOnTargetHome: 4, shotsOnTargetAway: 2,
    shots: 13, shotsHome: 8, shotsAway: 5,
    dangerousAttacks: 42, dangerousAttacksHome: 25, dangerousAttacksAway: 17,
    attacks: 88, attacksHome: 51, attacksAway: 37,
    possession: 56, possessionHome: 56, possessionAway: 44,
    bigChances: 3, corners: 7, redCardsHome: 1,
    leagueStrengthTotalAdjustment: 0.02
  };
  saveSnapshot(
    match(id, 1, 0, 37),
    'first_half_total',
    { available: true, olur: 68, raw: 0.64, momentumAdjustment: null,
      historicalBaseline: { available: true, probability: 61.5, distinctMatchCount: 120 } },
    1,
    stats
  );
  const row = predictionHistory.find(item =>
    item.matchId === id && item.predictionType === 'first_half_total'
  );
  assert.equal(row.modelFeatures.schemaVersion, 1);
  assert.equal(row.modelFeatures.metrics.xgHome, 0.9);
  assert.equal(row.modelFeatures.metrics.xgAway, 0.35);
  assert.equal(row.modelFeatures.metrics.possessionHome, 56);
  assert.equal(row.modelFeatures.metrics.redCardsHome, 1);
  assert.equal(row.modelFeatures.liveModelProbability, 68);
  assert.equal(row.modelFeatures.rawModelProbability, 64);
  assert.equal(row.modelFeatures.momentumAdjustment, null);
  assert.equal(row.modelFeatures.historicalProbability, 61.5);
  assert.equal(row.modelFeatures.historicalSampleCount, 120);
});


test('snapshot feature capture rejects whitespace and boolean numeric fields', () => {
  resetHistory();
  const id = 'strict-snapshot-numeric-capture';
  saveSnapshot(
    match(id, 0, 0, 35),
    'first_half_total',
    {
      available: true,
      olur: ' ',
      raw: true,
      momentumAdjustment: false,
      historicalBaseline: {
        available: true,
        probability: ' ',
        distinctMatchCount: true
      }
    },
    0,
    {
      xg: ' ',
      shotsHome: true,
      shotsAway: '4',
      possessionHome: 55
    }
  );
  const row = predictionHistory.find(item => item.matchId === id);
  assert.ok(row);
  assert.equal(row.modelFeatures.liveModelProbability, null);
  assert.equal(row.modelFeatures.rawModelProbability, null);
  assert.equal(row.modelFeatures.historicalProbability, null);
  assert.equal(row.modelFeatures.momentumAdjustment, null);
  assert.equal(row.modelFeatures.historicalSampleCount, 0);
  assert.deepEqual(row.modelFeatures.metrics, {
    shotsAway: 4,
    possessionHome: 55
  });
});


test('database snapshot restore preserves missing probabilities instead of coercing them to zero', () => {
  const { snapshotFromDatabase } = require('../server');
  const base = {
    id: 'db-probability-restore',
    match_id: 'db-match',
    prediction_type: 'first_half_away',
    created_at: '2026-12-21T10:00:00.000Z',
    resolved: false
  };
  assert.equal(snapshotFromDatabase({ ...base, probability: null }).probability, null);
  assert.equal(snapshotFromDatabase({ ...base, probability: '' }).probability, null);
  assert.equal(snapshotFromDatabase({ ...base, probability: '   ' }).probability, null);
  assert.equal(snapshotFromDatabase({ ...base, probability: true }).probability, null);
  assert.equal(snapshotFromDatabase({ ...base, probability: '42.5' }).probability, 42.5);
  assert.equal(snapshotFromDatabase({ ...base, probability: 0 }).probability, 0);
});


test('calibration probability validation rejects null, blank, boolean, and out-of-range values', () => {
  const { isValidProbabilityPercent } = require('../server');
  for (const value of [null, undefined, '', '   ', true, false, NaN, Infinity, -1, 101]) {
    assert.equal(isValidProbabilityPercent(value), false);
  }
  for (const value of [0, 50, 100, '0', '42.5', '100']) {
    assert.equal(isValidProbabilityPercent(value), true);
  }
});


test('result reconciliation resolves forecasts only for explicit final statuses', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  for (const status of ['canceled', 'postponed', 'abandoned', 'live', 'halftime', '']) {
    resetHistory();
    const id = 'non-final-' + (status || 'missing');
    predictionHistory.push({
      id: id + ':remaining_match:legacy',
      matchId: id,
      predictionType: 'remaining_match',
      goalsSoFar: 0,
      probability: 62,
      outcome: false,
      resolved: false,
      createdAt: '2026-12-20T10:00:00.000Z'
    });
    const count = reconcilePredictionsWithResults([{
      matchId: id,
      homeScore: 1,
      awayScore: 0,
      status
    }]);
    const row = predictionHistory.find(item => item.matchId === id);
    assert.equal(count, 0, status);
    assert.equal(row.resolved, false, status);
    assert.equal(row.outcome, false, status);
  }
});

test('result reconciliation accepts supported full-time and extra-time statuses', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  for (const status of ['finished', 'FT', 'full-time', 'AET', 'after_penalties']) {
    resetHistory();
    const id = 'final-' + status;
    predictionHistory.push({
      id: id + ':remaining_match:legacy',
      matchId: id,
      predictionType: 'remaining_match',
      goalsSoFar: 0,
      probability: 62,
      outcome: false,
      resolved: false,
      createdAt: '2026-12-20T10:00:00.000Z'
    });
    const count = reconcilePredictionsWithResults([{
      matchId: id,
      homeScore: 1,
      awayScore: 0,
      status
    }]);
    const row = predictionHistory.find(item => item.matchId === id);
    const shouldResolve = !['AET', 'after_penalties'].includes(status);
    assert.equal(count, shouldResolve ? 1 : 0, status);
    assert.equal(row.resolved, shouldResolve, status);
    assert.equal(row.outcome, shouldResolve ? true : false, status);
  }
});


test('finishMatch does not save or resolve canceled, postponed or abandoned fixtures', () => {
  const { finishMatch, predictionHistory, resultHistory } = require('../server');
  for (const status of ['canceled', 'postponed', 'abandoned']) {
    resetHistory();
    resultHistory.splice(0, resultHistory.length);
    const id = 'finish-non-final-' + status;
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

    assert.equal(finishMatch({
      id,
      home: 'Ev Sahibi',
      away: 'Deplasman',
      league: 'Test Ligi',
      homeScore: 2,
      awayScore: 1,
      status
    }), false, status);

    const row = predictionHistory.find(item => item.matchId === id);
    assert.equal(row.resolved, false, status);
    assert.equal(row.outcome, null, status);
    assert.equal(resultHistory.some(item => item.matchId === id), false, status);
  }
});

test('farklı son FT skoru ana sonucu değiştirmez, sağlayıcı çelişkisini denetim kaydına alır', () => {
  const { finishMatch, resultHistory, predictionHistory } = require('../server');
  const id = 'final-score-correction-audit';
  const originalResults = [...resultHistory];
  const originalLength = predictionHistory.length;
  try {
    const initial = {
      id, home: 'Ev', away: 'Dep', league: 'Test',
      homeScore: 2, awayScore: 1, status: 'FT', provider: 'pitchapi'
    };
    finishMatch(initial);
    const originalRow = resultHistory.find(row => row.matchId === id);
    assert.equal(originalRow.homeScore, 2);
    assert.equal(originalRow.awayScore, 1);

    finishMatch({ ...initial, homeScore: 3, awayScore: 1, provider: 'sportapi' });
    const canonical = resultHistory.find(row => row.matchId === id);
    assert.equal(canonical.homeScore, 2);
    assert.equal(canonical.awayScore, 1);
    assert.equal(canonical.statistics._resultAudit.length, 1);
    assert.equal(canonical.statistics._resultAudit[0].reportedHomeScore, 3);
    assert.equal(canonical.statistics._resultAudit[0].provider, 'sportapi');

    // Aynı düzeltme tekrarlanırsa denetim kaydı çoğalmaz.
    finishMatch({ ...initial, homeScore: 3, awayScore: 1, provider: 'sportapi' });
    assert.equal(canonical.statistics._resultAudit.length, 1);
  } finally {
    resultHistory.splice(0, resultHistory.length, ...originalResults);
    predictionHistory.splice(originalLength);
  }
});

test('tamamlanan sonuç sağlayıcı maç kimliklerini ve fikstür bağlamını saklar', () => {
  const { finishMatch, resultHistory } = require('../server');
  const id = 'finished-fixture-identity-metadata';
  const originalResults = [...resultHistory];
  try {
    finishMatch({
      id, home: 'Ev', away: 'Dep', league: 'Test Ligi',
      country: 'Türkiye', season: '2026/27',
      kickoff: '2026-12-21T18:00:00.000Z',
      provider: 'pitchapi', providerMatchId: 'p-123',
      providerMatchIds: { pitchapi: 'p-123', sportapi: 's-456' },
      providerLeagueIds: { pitchapi: 'league-1' },
      providerTeamIds: { pitchapi: { home: 'h-1', away: 'a-1' } },
      homeScore: 2, awayScore: 1, status: 'FT'
    });
    const result = resultHistory.find(row => row.matchId === id);
    assert.equal(result.statistics._fixtureIdentity.kickoff, '2026-12-21T18:00:00.000Z');
    assert.equal(result.statistics._fixtureIdentity.country, 'Türkiye');
    assert.equal(result.statistics._fixtureIdentity.providerMatchIds.sportapi, 's-456');
    assert.equal(result.statistics._fixtureIdentity.providerTeamIds.pitchapi.home, 'h-1');
  } finally {
    resultHistory.splice(0, resultHistory.length, ...originalResults);
  }
});

test('sonuç geri yükleme aynı maç kimliğini tekilleştirir ve skor çelişkisini saklar', () => {
  const { restoreResultRows } = require('../server');
  const rows = [
    {
      match_id: 'same-match',
      home: 'Ev', away: 'Dep', home_score: 2, away_score: 1,
      status: 'FT', finished_at: '2026-12-21T20:00:00.000Z',
      statistics: { _fixtureIdentity: { provider: 'pitchapi' } }
    },
    {
      match_id: 'same-match',
      home: 'Ev', away: 'Dep', home_score: 3, away_score: 1,
      status: 'FT', finished_at: '2026-12-21T19:59:00.000Z',
      statistics: { _fixtureIdentity: { provider: 'sportapi' } }
    },
    {
      match_id: 'other-match',
      home: 'A', away: 'B', home_score: 0, away_score: 0,
      status: 'FT', finished_at: '2026-12-21T18:00:00.000Z'
    }
  ];
  const restored = restoreResultRows(rows);
  assert.equal(restored.length, 2);
  const canonical = restored.find(row => row.matchId === 'same-match');
  assert.equal(canonical.homeScore, 2);
  assert.equal(canonical.awayScore, 1);
  assert.equal(canonical.statistics._resultAudit.length, 1);
  assert.equal(canonical.statistics._resultAudit[0].provider, 'sportapi');
  assert.equal(restored[1].matchId, 'same-match');
});

test('sonuç geri yükleme sağlayıcı sırasından bağımsız olarak AET bilgisini korur', () => {
  const { restoreResultRows } = require('../server');
  for (const statuses of [['FT', 'AET'], ['AET', 'FT']]) {
    const rows = statuses.map((status, index) => ({
      match_id: 'aet-restore-' + statuses.join('-'),
      home: 'Ev', away: 'Dep', home_score: 3, away_score: 2,
      status,
      finished_at: index === 0 ? '2026-12-21T20:01:00.000Z' : '2026-12-21T20:00:00.000Z',
      statistics: { _fixtureIdentity: { provider: index === 0 ? 'pitchapi' : 'sportapi' } }
    }));
    const restored = restoreResultRows(rows);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].status, 'AET');
  }
});

test('sonuç geri yükleme geçersiz ve kimliksiz satırları atlar', () => {
  const { restoreResultRows } = require('../server');
  assert.deepEqual(restoreResultRows(null), []);
  assert.deepEqual(restoreResultRows([{ home: 'Ev', away: 'Dep' }]), []);
  const rows = [
    { match_id: 'cancelled-row', home_score: 2, away_score: 1, status: 'canceled' },
    { match_id: 'live-row', home_score: 1, away_score: 0, status: 'live' },
    { match_id: 'missing-score', home_score: null, away_score: 0, status: 'FT' },
    { match_id: 'boolean-score', home_score: true, away_score: 0, status: 'FT' },
    { match_id: 'fractional-score', home_score: 1.5, away_score: 0, status: 'FT' },
    { match_id: 'negative-score', home_score: -1, away_score: 0, status: 'FT' },
    { match_id: 'valid-aet', home_score: 2, away_score: 1, status: 'AET' }
  ];
  const restored = restoreResultRows(rows);
  assert.deepEqual(restored.map(row => row.matchId), ['valid-aet']);
});

test('tamamlanmış maç yedek sağlayıcı kimliğiyle güvenli biçimde bulunur', () => {
  const {
    findCompletedFixtureMatch,
    attachCompletedProviderIdentity
  } = require('../server');
  const canonical = {
    matchId: 'pitch-77',
    home: 'Ev Sahibi',
    away: 'Deplasman',
    league: 'Süper Lig',
    homeScore: 2,
    awayScore: 1,
    status: 'FT',
    statistics: {
      _fixtureIdentity: {
        kickoff: '2026-12-21T18:00:00.000Z',
        country: 'Türkiye',
        season: '2026/27',
        providerMatchIds: { pitchapi: '77' }
      }
    }
  };
  const backup = {
    id: 'sport-900',
    providerMatchId: 'sport-900',
    home: 'Ev Sahibi',
    away: 'Deplasman',
    league: 'Süper Lig',
    country: 'Türkiye',
    season: '2026/27',
    kickoff: '2026-12-21T19:00:00.000Z',
    providerLeagueIds: { sportapi: 'sl-1' },
    providerTeamIds: { sportapi: { home: 'h9', away: 'a9' } }
  };
  assert.equal(findCompletedFixtureMatch(backup, [canonical]), canonical);
  assert.equal(attachCompletedProviderIdentity(canonical, backup, 'sportapi'), true);
  assert.equal(canonical.statistics._fixtureIdentity.providerMatchIds.sportapi, 'sport-900');
  assert.equal(canonical.statistics._fixtureIdentity.providerTeamIds.sportapi.home, 'h9');

  const wrongLeague = { ...backup, league: 'Başka Lig' };
  assert.equal(findCompletedFixtureMatch(wrongLeague, [canonical]), null);
  const wrongKickoff = { ...backup, kickoff: '2026-12-22T03:00:00.000Z' };
  assert.equal(findCompletedFixtureMatch(wrongKickoff, [canonical]), null);
});

test('sonuç geçmişi kaydı eksikse tamamlanmış maçın kanonik skoru yeniden kurulur', () => {
  const { finishMatch, resultHistory } = require('../server');
  const id = 'missing-result-row-conflict-recovery';
  const originalResults = [...resultHistory];
  try {
    const initial = {
      id, home: 'Ev', away: 'Dep', league: 'Test',
      homeScore: 2, awayScore: 1, status: 'FT', provider: 'pitchapi'
    };
    finishMatch(initial);
    const index = resultHistory.findIndex(row => row.matchId === id);
    assert.notEqual(index, -1);
    resultHistory.splice(index, 1);

    finishMatch({ ...initial, homeScore: 3, awayScore: 1, provider: 'sportapi' });
    const recovered = resultHistory.find(row => row.matchId === id);
    assert.ok(recovered);
    assert.equal(recovered.homeScore, 2);
    assert.equal(recovered.awayScore, 1);
    assert.equal(recovered.statistics._resultAudit.length, 1);
    assert.equal(recovered.statistics._resultAudit[0].provider, 'sportapi');
  } finally {
    resultHistory.splice(0, resultHistory.length, ...originalResults);
  }
});

test('aynı FT sonucu tekrar geldiğinde eksik sonuç geçmişi yeniden kurulur', () => {
  const { finishMatch, resultHistory, completed } = require('../server');
  const id = 'repeat-final-rebuild-history';
  const originalResults = [...resultHistory];
  const previousCompleted = completed.get(id);
  try {
    resultHistory.splice(0, resultHistory.length, ...resultHistory.filter(row => row.matchId !== id));
    completed.set(id, {
      id, matchId: id, home: 'Ev', away: 'Dep', league: 'Test',
      homeScore: 2, awayScore: 1, status: 'FT',
      statistics: {
        _fixtureIdentity: { provider: 'pitchapi', providerMatchId: 'p-123' }
      },
      events: [], finishedAt: '2026-12-20T12:00:00.000Z'
    });

    finishMatch({
      id, home: 'Ev', away: 'Dep', league: 'Test',
      homeScore: 2, awayScore: 1, status: 'FT', provider: 'pitchapi'
    });

    const restored = resultHistory.find(row => row.matchId === id);
    assert.ok(restored, 'canonical result row should be rebuilt');
    assert.equal(restored.homeScore, 2);
    assert.equal(restored.awayScore, 1);
    assert.equal(restored.status, 'FT');
    assert.equal(restored.statistics._fixtureIdentity.providerMatchId, 'p-123');
  } finally {
    resultHistory.splice(0, resultHistory.length, ...originalResults);
    if (previousCompleted) completed.set(id, previousCompleted);
    else completed.delete(id);
  }
});

test('finishMatch only resolves 90-minute remaining forecasts from 90-minute final scores', () => {
  const { finishMatch, predictionHistory, resultHistory } = require('../server');
  for (const status of ['finished', 'FT', 'AET']) {
    resetHistory();
    resultHistory.splice(0, resultHistory.length);
    const id = 'finish-final-' + status;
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

    assert.notEqual(finishMatch({
      id,
      home: 'Ev Sahibi',
      away: 'Deplasman',
      league: 'Test Ligi',
      homeScore: 2,
      awayScore: 1,
      status
    }), false, status);

    const row = predictionHistory.find(item => item.matchId === id);
    const shouldResolve = status !== 'AET';
    assert.equal(row.resolved, shouldResolve, status);
    assert.equal(row.outcome, shouldResolve ? true : null, status);
    assert.equal(resultHistory.some(item => item.matchId === id), true, status);
  }
});


test('finishMatch AET only resolves first-half markets and leaves 90-minute markets unknown', () => {
  const { finishMatch, predictionHistory, resultHistory, halfTimeScores } = require('../server');
  const id = 'finish-aet-90-minute-markets';
  const originalResults = [...resultHistory];
  const originalLength = predictionHistory.length;
  const originalHalfTime = halfTimeScores.get(id);
  try {
    halfTimeScores.set(id, { home: 1, away: 0, total: 1 });
    for (const predictionType of [
      'remaining_match', 'first_half_total', 'first_half_home', 'first_half_away',
      'second_half_total', 'second_half_home', 'second_half_away'
    ]) {
      predictionHistory.push({
        id: id + ':' + predictionType, matchId: id, predictionType,
        goalsSoFar: 0, probability: 60, outcome: null, resolved: false
      });
    }
    finishMatch({
      id, home: 'Ev', away: 'Dep', homeScore: 3, awayScore: 2, status: 'AET'
    });
    for (const predictionType of ['first_half_total', 'first_half_home', 'first_half_away']) {
      assert.equal(predictionHistory.find(row => row.id === id + ':' + predictionType).resolved, true, predictionType);
    }
    for (const predictionType of ['remaining_match', 'second_half_total', 'second_half_home', 'second_half_away']) {
      const row = predictionHistory.find(item => item.id === id + ':' + predictionType);
      assert.equal(row.resolved, false, predictionType);
      assert.equal(row.outcome, null, predictionType);
    }
  } finally {
    resultHistory.splice(0, resultHistory.length, ...originalResults);
    predictionHistory.splice(originalLength);
    if (originalHalfTime) halfTimeScores.set(id, originalHalfTime);
    else halfTimeScores.delete(id);
  }
});

test('reconciliation rejects conflicting provider terminal statuses and final scores', () => {
  const { reconcilePredictionsWithResults } = require('../server');
  for (const [id, rows] of [
    ['finished-canceled-conflict', [
      { matchId: 'finished-canceled-conflict', homeScore: 2, awayScore: 1, status: 'finished' },
      { matchId: 'finished-canceled-conflict', homeScore: 2, awayScore: 1, status: 'canceled' }
    ]],
    ['finished-score-conflict', [
      { matchId: 'finished-score-conflict', homeScore: 2, awayScore: 1, status: 'finished' },
      { matchId: 'finished-score-conflict', homeScore: 1, awayScore: 1, status: 'FT' }
    ]]
  ]) {
    resetHistory();
    const predictionId = id + ':remaining_match:legacy';
    predictionHistory.push({
      id: predictionId,
      matchId: id,
      predictionType: 'remaining_match',
      goalsSoFar: 0,
      probability: 62,
      outcome: null,
      resolved: false,
      createdAt: '2026-12-20T10:00:00.000Z'
    });
    assert.equal(reconcilePredictionsWithResults(rows), 0, id);
    const row = predictionHistory.find(item => item.matchId === id);
    assert.equal(row.resolved, false, id);
    assert.equal(row.outcome, null, id);
  }
});


test('kalibrasyon resolved=false olsa bile eski boolean outcome ve resolved_at kayıtlarını dışlar', () => {
  const { calibratePrediction, calibrationSummary, predictionHistory } = require('../server');
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 19; i++) {
      predictionHistory.push({
        matchId: 'verified-resolved-' + i,
        league: 'Legacy Flag Test Ligi',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: i % 2 === 0,
        resolved: true,
        createdAt: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(),
        resolvedAt: new Date(Date.UTC(2026, 1, 1, 1, i)).toISOString()
      });
    }
    for (let i = 0; i < 3; i++) {
      predictionHistory.push({
        matchId: 'stale-unresolved-' + i,
        league: 'Legacy Flag Test Ligi',
        predictionType: 'first_half_total',
        probability: 60,
        outcome: true,
        resolved: false,
        createdAt: new Date(Date.UTC(2026, 1, 2, 0, i)).toISOString(),
        resolvedAt: new Date(Date.UTC(2026, 1, 2, 1, i)).toISOString()
      });
    }

    const calibrated = calibratePrediction(
      { available: true, olur: 60, olmaz: 40 },
      'first_half_total',
      'Legacy Flag Test Ligi'
    );
    assert.equal(calibrated.calibrated, false);
    assert.equal(calibrated.calibrationSamples, 19);

    const summary = calibrationSummary();
    assert.equal(summary.byMarket.first_half_total.resolved, 19);
  } finally {
    predictionHistory.splice(originalLength);
  }
});


test('performans raporu maç bazlı başarıyı pazar sayısından bağımsız hesaplar', () => {
  const { performanceSummary } = require('../server');
  const rows = [
    { id: 'match-a-total', matchId: 'match-a', predictionType: 'first_half_total', probability: 80, outcome: true, resolved: true, createdAt: '2026-12-20T10:00:00.000Z', resolvedAt: '2026-12-20T11:00:00.000Z' },
    { id: 'match-a-home', matchId: 'match-a', predictionType: 'first_half_home', probability: 70, outcome: true, resolved: true, createdAt: '2026-12-20T10:01:00.000Z', resolvedAt: '2026-12-20T11:00:00.000Z' },
    { id: 'match-a-away', matchId: 'match-a', predictionType: 'first_half_away', probability: 30, outcome: false, resolved: true, createdAt: '2026-12-20T10:02:00.000Z', resolvedAt: '2026-12-20T11:00:00.000Z' },
    { id: 'match-b-total', matchId: 'match-b', predictionType: 'first_half_total', probability: 80, outcome: false, resolved: true, createdAt: '2026-12-20T12:00:00.000Z', resolvedAt: '2026-12-20T13:00:00.000Z' },
    { id: 'match-b-away', matchId: 'match-b', predictionType: 'first_half_away', probability: 70, outcome: true, resolved: true, createdAt: '2026-12-20T12:01:00.000Z', resolvedAt: '2026-12-20T13:00:00.000Z' }
  ];
  const summary = performanceSummary(rows);
  assert.equal(summary.resolvedMarkets, 5);
  assert.equal(summary.evaluatedMatches, 2);
  assert.equal(summary.correctMatches, 1);
  assert.equal(summary.measuredMatchAccuracy, 50);
  assert.equal(summary.byMarket.first_half_total.count, 2);
  assert.equal(summary.byMarket.first_half_away.count, 2);
});

test('yedi pazarın tamamında nokta-zamanlı özellikler eksik ve sıfır değerleri ayırarak yakalanır', () => {
  resetHistory();
  const id = 'feature-capture-all-markets';
  const m = match(id, 1, 0, 62);
  const stats = {
    xg: 0.9, xgHome: 0.6, xgAway: 0.3,
    shots: 12, shotsHome: 8, shotsAway: 4,
    shotsOnTarget: 5, shotsOnTargetHome: 4, shotsOnTargetAway: 1,
    dangerousAttacks: 31, dangerousAttacksHome: 20, dangerousAttacksAway: 11,
    attacks: 74, attacksHome: 43, attacksAway: 31,
    possession: 55, possessionHome: 55, possessionAway: 45,
    bigChances: 2, bigChancesHome: 2, bigChancesAway: 0,
    corners: 6, cornersHome: 4, cornersAway: 2,
    redCards: 0, redCardsHome: 0, redCardsAway: 0,
    yellowCards: 3, yellowCardsHome: 1, yellowCardsAway: 2,
    saves: 2, savesHome: 1, savesAway: 1,
    fouls: 18, foulsHome: 9, foulsAway: 9,
    xgUnusedBlank: ' '
  };
  const markets = [
    'remaining_match',
    'first_half_total', 'first_half_home', 'first_half_away',
    'second_half_total', 'second_half_home', 'second_half_away'
  ];

  for (const predictionType of markets) {
    saveSnapshot(m, predictionType, {
      available: true,
      olur: 61,
      raw: 0.58,
      momentumAdjustment: 0.04,
      historicalBaseline: { available: true, probability: 57, distinctMatchCount: 24 }
    }, predictionType.startsWith('first_half') ? 0 : 1, stats);
  }

  const rows = predictionHistory.filter(row => row.matchId === id);
  assert.equal(rows.length, markets.length);
  for (const row of rows) {
    assert.equal(row.modelFeatures.schemaVersion, 1, row.predictionType);
    assert.equal(row.modelFeatures.liveModelProbability, 61, row.predictionType);
    assert.ok(Math.abs(row.modelFeatures.rawModelProbability - 58) < 1e-9, row.predictionType);
    assert.equal(row.modelFeatures.historicalProbability, 57, row.predictionType);
    assert.equal(row.modelFeatures.historicalSampleCount, 24, row.predictionType);
    assert.equal(row.modelFeatures.metrics.xg, 0.9, row.predictionType);
    assert.equal(row.modelFeatures.metrics.xgHome, 0.6, row.predictionType);
    assert.equal(row.modelFeatures.metrics.xgAway, 0.3, row.predictionType);
    assert.equal(row.modelFeatures.metrics.redCardsHome, 0, row.predictionType);
    assert.equal(Object.hasOwn(row.modelFeatures.metrics, 'xgUnusedBlank'), false);
    assert.equal(row.modelFeatures.context.predictionType, row.predictionType);
  }
});

test('kanonik sonuç düzeltildiğinde daha önce çözülmüş tahmin sonucu yeniden hesaplanır', () => {
  const { resolvePredictions, predictionHistory } = require('../server');
  const matchId = 'corrected-canonical-final-score';
  const originalLength = predictionHistory.length;
  const row = {
    id: matchId + ':remaining_match',
    matchId,
    predictionType: 'remaining_match',
    goalsSoFar: 0,
    probability: 82,
    outcome: false,
    resolved: true,
    createdAt: '2026-12-20T09:00:00.000Z',
    resolvedAt: '2026-12-20T11:00:00.000Z'
  };

  try {
    predictionHistory.push(row);
    resolvePredictions(matchId, 'remaining_match', 1);
    assert.equal(row.outcome, true);
    assert.equal(row.resolved, true);
    assert.notEqual(row.resolvedAt, '2026-12-20T11:00:00.000Z');

    const resolvedAt = row.resolvedAt;
    resolvePredictions(matchId, 'remaining_match', 1);
    assert.equal(row.outcome, true);
    assert.equal(row.resolvedAt, resolvedAt);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

