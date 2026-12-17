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
    { xg: 1.1 },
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
