'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeSportApiStats,
  normalizeGoalApiStats,
  summarizeMatchStats,
  hasRecognizedPitchStats,
  recognizedRawStatTypes,
  hasSufficientPitchStats,
  markCachedStatsFresh,
  freshStatsSources
} = require('../server');

const match = {
  home: 'Arsenal',
  away: 'Leeds United',
  providerTeamIds: {
    goal: { home: '311', away: '352' },
    sportapi: { home: '311', away: '352' }
  }
};

test('SportAPI documented data.home/data.away shape is normalized', () => {
  const payload = {
    success: true,
    fixture_id: 13596176,
    available: true,
    data: {
      home: {
        shots: 13,
        shots_on_target: 6,
        yellow_cards: 1
      },
      away: {
        shots: 11,
        shots_on_target: 5,
        yellow_cards: 2
      }
    }
  };

  const normalized = normalizeSportApiStats(payload);
  assert.ok(normalized);
  const stats = summarizeMatchStats([normalized], match);
  assert.equal(stats.shotsHome, 13);
  assert.equal(stats.shotsAway, 11);
  assert.equal(stats.shots, 24);
  assert.equal(stats.shotsOnTargetHome, 6);
  assert.equal(stats.shotsOnTargetAway, 5);
  assert.equal(stats.yellowCardsHome, 1);
  assert.equal(stats.yellowCardsAway, 2);
});

test('SportAPI unavailable response is not converted into fake zero statistics', () => {
  assert.equal(normalizeSportApiStats({
    success: true,
    available: false,
    data: null
  }), null);
  assert.equal(normalizeSportApiStats({
    success: true,
    available: true,
    data: { home: {}, away: {} }
  }), null);
});

test('GOAL API match.fullTime rows are normalized and parsed', () => {
  const payload = {
    match: {
      fullTime: [
        { type: 'Total Shots', home: '14', away: '9' },
        { type: 'Shots on Target', home: '6', away: '3' },
        { type: 'Corner Kicks', home: '7', away: '4' },
        { type: 'Yellow Cards', home: '1', away: '2' },
        { type: 'Red Cards', home: '0', away: '1' },
        { type: 'Ball Possession', home: '58%', away: '42%' }
      ]
    }
  };

  const normalized = normalizeGoalApiStats(payload, match, 0);
  const stats = summarizeMatchStats([normalized], match);
  assert.equal(stats.shots, 23);
  assert.equal(stats.shotsOnTarget, 9);
  assert.equal(stats.corners, 11);
  assert.equal(stats.yellowCardsHome, 1);
  assert.equal(stats.redCardsAway, 1);
  assert.equal(stats.possessionHome, 58);
  assert.equal(stats.possessionAway, 42);
});

test('PitchAPI nested stats arrays are recognized by the same parser as predictions', () => {
  const payload = {
    data: {
      match: {
        stats: [
          { type: { key: 'total_shots' }, home: { value: '12' }, away: { value: '8' } },
          { type: { key: 'shots_on_target' }, home: { value: '5' }, away: { value: '3' } },
          { type: { key: 'expected_goals' }, home: { value: '1.4' }, away: { value: '0.7' } }
        ]
      }
    }
  };

  assert.equal(hasRecognizedPitchStats(payload, match), true);
  const stats = summarizeMatchStats([payload], match);
  assert.equal(stats.shots, 20);
  assert.equal(stats.shotsOnTarget, 8);
  assert.ok(Math.abs(stats.xg - 2.1) < 1e-9);
});


test('partial live statistics do not suppress the dedicated PitchAPI stats fallback', () => {
  const partial = {
    stats: [
      { type: 'Ball Possession', home: '57%', away: '43%' },
      { type: 'Corner Kicks', home: 4, away: 2 }
    ]
  };
  assert.equal(hasRecognizedPitchStats(partial, match), true);
  assert.equal(hasSufficientPitchStats(partial, match, 1), false);
});

test('complete live statistics meet the six-factor coverage gate', () => {
  const complete = {
    stats: [
      { type: 'Expected Goals', home: 1.2, away: 0.6 },
      { type: 'Shots on Target', home: 5, away: 3 },
      { type: 'Total Shots', home: 11, away: 8 },
      { type: 'Dangerous Attacks', home: 24, away: 18 },
      { type: 'Total Attacks', home: 52, away: 43 },
      { type: 'Ball Possession', home: '57%', away: '43%' }
    ]
  };
  assert.equal(hasSufficientPitchStats(complete, match, 1), true);
});


test('recognized PitchAPI stats remain usable while inside the fresh cache window', () => {
  const payload = {
    stats: [
      { type: 'Expected Goals', home: 1.1, away: 0.5 },
      { type: 'Shots on Target', home: 4, away: 2 },
      { type: 'Total Shots', home: 9, away: 6 }
    ]
  };
  const cached = markCachedStatsFresh(payload, Date.now() - 30000);
  assert.equal(cached.statsStale, undefined);
  assert.equal(freshStatsSources([cached]).length, 1);
});

test('cached stats with an explicit age beyond five minutes are rejected even without provider timestamps', () => {
  const payload = {
    statsAgeMs: 5 * 60 * 1000 + 1,
    stats: [
      { type: 'Expected Goals', home: 1.1, away: 0.5 },
      { type: 'Shots on Target', home: 4, away: 2 },
      { type: 'Total Shots', home: 9, away: 6 }
    ]
  };
  assert.equal(freshStatsSources([payload]).length, 0);
});

test('cached stats with invalid or negative age metadata are rejected', () => {
  assert.equal(freshStatsSources([{ statsAgeMs: -1 }]).length, 0);
  assert.equal(freshStatsSources([{ statsAgeMs: 'unknown' }]).length, 0);
});


test('raw provider diagnostics expose only allowlisted statistic categories', () => {
  const payload = {
    data: {
      stats: [
        { type: { key: 'total_attacks' }, home: { value: '52' }, away: { value: '43' } },
        { type: { key: 'dangerous_attacks' }, home: { value: '24' }, away: { value: '18' } },
        { type: { key: 'expected_goals' }, home: { value: '1.25' }, away: { value: '0.65' } },
        { type: { key: 'provider_internal_private_field' }, value: 'do not expose' }
      ]
    }
  };

  assert.deepEqual(
    recognizedRawStatTypes(payload),
    ['attacks', 'dangerousAttacks', 'xg']
  );
});

test('PitchAPI documented stat keys and display-string values preserve attacks and dangerous attacks', () => {
  const payload = {
    data: {
      stats: [
        { type: { key: 'total_attacks' }, home: { value: '52' }, away: { value: '43' }, format_type: 'integer' },
        { type: { key: 'dangerous_attacks' }, home: { value: '24' }, away: { value: '18' }, format_type: 'integer' },
        { type: { key: 'ball_possession' }, home: { value: '57%' }, away: { value: '43%' }, format_type: 'integerWithPercentage' },
        { type: { key: 'expected_goals' }, home: { value: '1.25' }, away: { value: '0.65' }, format_type: 'double' }
      ]
    }
  };

  assert.equal(hasRecognizedPitchStats(payload, match), true);
  const stats = summarizeMatchStats([payload], match);
  assert.equal(stats.attacksHome, 52);
  assert.equal(stats.attacksAway, 43);
  assert.equal(stats.dangerousAttacksHome, 24);
  assert.equal(stats.dangerousAttacksAway, 18);
  assert.equal(stats.possessionHome, 57);
  assert.equal(stats.possessionAway, 43);
  assert.ok(Math.abs(stats.xg - 1.9) < 1e-9);
});


test('PitchAPI big chances are parsed as optional context without entering the six base weights', () => {
  const payload = {
    stats: [
      { type: { key: 'big_chances' }, home: { value: '2' }, away: { value: '1' } }
    ]
  };
  const stats = summarizeMatchStats([payload], match);
  assert.equal(stats.bigChancesHome, 2);
  assert.equal(stats.bigChancesAway, 1);
  assert.equal(stats.bigChances, 3);
});


test('PitchAPI documented live statistic labels and Turkish aliases are normalized without inventing dangerous attacks', () => {
  const payload = {
    fetched_at: new Date().toISOString(),
    age_seconds: 4,
    stale: false,
    stats: [
      { key: 'corners', title: 'Köşe Vuruşları', home: '3', away: '1' },
      { key: 'big_chance', title: 'Büyük şanslar', home: '1', away: '0' },
      { key: 'big_chance_missed_title', title: 'Kaçırılan büyük fırsatlar', home: '2', away: '1' },
      { key: 'fauller', title: 'İşlenen fauller', home: '7', away: '9' }
    ]
  };
  const stats = summarizeMatchStats([payload], match);
  assert.equal(stats.corners, 4);
  assert.equal(stats.bigChances, 1);
  assert.equal(stats.bigChancesMissed, 3);
  assert.equal(stats.fouls, 16);
  assert.equal(stats.dangerousAttacks, undefined);
  assert.equal(freshStatsSources([payload]).length, 1);
});

test('PitchAPI age_seconds and fetched_at freshness metadata are enforced', () => {
  const fresh = {
    fetched_at: new Date().toISOString(),
    age_seconds: 4,
    stale: false,
    stats: [{ type: 'Expected Goals', home: 1.1, away: 0.5 }]
  };
  assert.equal(freshStatsSources([fresh]).length, 1);
  assert.equal(freshStatsSources([{ ...fresh, age_seconds: 301 }]).length, 0);
  assert.equal(freshStatsSources([{ ...fresh, stale: true }]).length, 0);
  assert.equal(freshStatsSources([{ ...fresh, age_seconds: -1 }]).length, 0);
});

test('PitchAPI can meet the existing 75 percent coverage gate without unavailable dangerous attacks', () => {
  const payload = {
    stats: [
      { type: 'Expected Goals', home: 1.2, away: 0.6 },
      { type: 'Shots on Target', home: 5, away: 3 },
      { type: 'Total Shots', home: 11, away: 8 }
    ]
  };
  const stats = summarizeMatchStats([payload], match);
  assert.equal(stats.dangerousAttacks, undefined);
  assert.equal(hasSufficientPitchStats(payload, match, 1), true);
});

test('GOAL API nested statistics envelope with values.home/away is normalized', () => {
  const payload = {
    success: true,
    fixtureId: 'goal-fixture-1',
    source: 'goal-api',
    data: {
      statistics: [
        { name: 'Total Shots', values: { home: { value: 14 }, away: { value: 9 } } },
        { name: 'Shots on Target', values: { home: 6, away: 3 } },
        { name: 'Expected Goals', values: { home: 1.35, away: 0.72 } },
        { name: 'Ball Possession', values: { home: '58%', away: '42%' } }
      ]
    }
  };

  const normalized = normalizeGoalApiStats(payload.data, match, 0);
  const stats = summarizeMatchStats([normalized], match);
  assert.equal(stats.shots, 23);
  assert.equal(stats.shotsOnTarget, 9);
  assert.ok(Math.abs(stats.xg - 2.07) < 1e-9);
  assert.equal(stats.possessionHome, 58);
  assert.equal(stats.possessionAway, 42);
});


test('backup-only live fixtures expose fresh stats but never expose minute-sensitive markets', () => {
  const { analysisForMatch } = require('../server');
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const analysis = {
    updatedAt: '2026-12-20T11:58:00.000Z',
    statistics: { shotsHome: 12, shotsAway: 8, xg: 1.4 }
  };
  const view = analysisForMatch({
    live: true,
    backupOnly: true,
    providerStale: false
  }, analysis, now, 1);

  assert.deepEqual(view.statistics, analysis.statistics);
  assert.equal(view.statisticsStale, false);
  assert.equal(view.dataFreshness, 'backup_statistics_only');
  assert.equal(view.firstHalf.total.available, false);
  assert.equal(view.secondHalf.total.available, false);
  assert.equal(view.remainingMatch.available, false);
});

test('backup-only live statistics remain visible but are labelled stale after five minutes', () => {
  const { analysisForMatch } = require('../server');
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const analysis = {
    updatedAt: '2026-12-20T11:50:00.000Z',
    statistics: { shotsHome: 12, shotsAway: 8, xg: 1.4 },
    statisticsStale: true
  };
  const view = analysisForMatch({
    live: true,
    backupOnly: true,
    providerStale: false
  }, analysis, now, 1);

  assert.deepEqual(view.statistics, analysis.statistics);
  assert.equal(view.statisticsStale, true);
  assert.equal(view.dataFreshness, 'backup_statistics_stale');
  assert.equal(view.firstHalf.total.available, false);
  assert.equal(view.secondHalf.total.available, false);
  assert.equal(view.remainingMatch.available, false);
});

test('backup-only live statistics are hidden after the 30-minute retention window', () => {
  const { analysisForMatch } = require('../server');
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const analysis = {
    updatedAt: '2026-12-20T11:29:59.999Z',
    statistics: { shotsHome: 12, shotsAway: 8, xg: 1.4 },
    statisticsStale: true
  };
  const view = analysisForMatch({
    live: true,
    backupOnly: true,
    providerStale: false
  }, analysis, now, 1);

  assert.deepEqual(view.statistics, {});
  assert.equal(view.statisticsStale, true);
  assert.equal(view.dataFreshness, 'provider_stale');
});


test('backup-only stats analysis cannot create any prediction market', () => {
  const { createStatsOnlyAnalysis } = require('../server');
  const stats = { shotsHome: 12, shotsAway: 8, xg: 1.4 };
  const analysis = createStatsOnlyAnalysis(
    'goal:fixture-123',
    stats,
    '2026-12-20T12:00:00.000Z'
  );

  assert.deepEqual(analysis.statistics, stats);
  assert.equal(analysis.dataFreshness, 'backup_statistics_only');
  assert.equal(analysis.currentHalf, 0);
  assert.equal(analysis.firstHalf.total.available, false);
  assert.equal(analysis.firstHalf.home.available, false);
  assert.equal(analysis.secondHalf.total.available, false);
  assert.equal(analysis.secondHalf.away.available, false);
  assert.equal(analysis.remainingMatch.available, false);
  assert.match(analysis.modelNotice, /kalibrasyon kaydı oluşturulmaz/);
});
