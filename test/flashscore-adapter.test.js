'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  flattenMatches,
  normalizeMatch,
  normalizeStatistics,
  normalizeIncidents,
  parseMinute,
  normalizeStatus
} = require('../providers/flashscore');

test('flattens Flashscore competition groups without losing league metadata', () => {
  const rows = flattenMatches({
    competitions: [{
      competition: { name: 'Premier League', country: { name: 'England' } },
      matches: [{ id: 'abc', home: { name: 'A' }, away: { name: 'B' } }]
    }]
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].competition.name, 'Premier League');
});

test('normalizes a live match and keeps it marked backup-only', () => {
  const match = normalizeMatch({
    id: 'abc',
    status: 'live',
    minute: '45+2',
    start_time: '2026-12-20T12:00:00Z',
    home: { name: 'Home' },
    away: { name: 'Away' },
    home_score: 1,
    away_score: 0
  });
  assert.equal(match.id, 'flashscore:abc');
  assert.equal(match.minute, 47);
  assert.equal(match.minuteLabel, '45+2');
  assert.equal(match.status, 'live');
  assert.equal(match.backupOnly, true);
  assert.equal(match.stale, true);
  assert.equal(match.firstHalfPrediction, null);
});

test('rejects incomplete or malformed match records', () => {
  assert.equal(normalizeMatch({ id: 'x', home: { name: 'A' } }), null);
  assert.equal(normalizeMatch({ home: { name: 'A' }, away: { name: 'B' } }), null);
});

test('maps statistics by label and preserves missing values as null', () => {
  const stats = normalizeStatistics({
    periods: [{
      groups: [{
        statistics: [
          { name: 'Expected Goals', home: '0.72', away: '0.31' },
          { name: 'Total Shots', home: '8', away: '4' },
          { name: 'Shots on target', home: '3', away: '1' },
          { name: 'Ball possession', home: '61%', away: '39%' }
        ]
      }]
    }]
  });
  assert.equal(stats.homeXg, 0.72);
  assert.equal(stats.awayXg, 0.31);
  assert.equal(stats.homeShots, 8);
  assert.equal(stats.awayShotsOnTarget, 1);
  assert.equal(stats.homePossession, 61);
  assert.equal(stats.awayDangerousAttacks, null);
});

test('matches statistic labels independent of underscore and hyphen formatting', () => {
  const stats = normalizeStatistics({
    periods: [{
      groups: [{
        statistics: [
          { name: 'expected_goals', home: '0.81', away: '0.22' },
          { name: 'shots-on-target', home: '5', away: '2' },
          { name: 'dangerous_attacks', home: '31', away: '18' }
        ]
      }]
    }]
  });
  assert.equal(stats.homeXg, 0.81);
  assert.equal(stats.awayXg, 0.22);
  assert.equal(stats.homeShotsOnTarget, 5);
  assert.equal(stats.awayShotsOnTarget, 2);
  assert.equal(stats.homeDangerousAttacks, 31);
  assert.equal(stats.awayDangerousAttacks, 18);
});
test('normalizes match incidents without inventing missing fields', () => {
  const events = normalizeIncidents({
    periods: [{
      incidents: [
        { id: 'g1', team: 'home', minute: '12', type: 'goal', player: { name: 'Player' } },
        { team: 'away', minute: '45+1', type: 'yellow_card' }
      ]
    }]
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].minute, 12);
  assert.equal(events[0].player, 'Player');
  assert.equal(events[1].minute, 46);
  assert.equal(events[1].minuteLabel, '45+1');
  assert.equal(events[1].player, null);
});

test('normalizes the upstream summary array response', () => {
  const events = normalizeIncidents({
    summary: [{
      period: '1st Half',
      home_score: 0,
      away_score: 1,
      incidents: [
        { minute: "26'", type: 'Goal', team: 'away', player: { name: 'Forward' }, home_score: 0, away_score: 1 },
        { minute: "45+2'", type: 'Yellow Card', team: 'home' }
      ]
    }]
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'goal');
  assert.equal(events[0].minute, 26);
  assert.equal(events[0].player, 'Forward');
  assert.equal(events[1].minute, 47);
  assert.equal(events[1].minuteLabel, '45+2');
  assert.equal(events[1].team, 'home');
});

test('recognizes Flashscore expected goals label with xG suffix', () => {
  const stats = normalizeStatistics({
    periods: [{
      groups: [{
        statistics: [
          { name: 'Expected Goals (xG)', home: '0.91', away: '0.44' }
        ]
      }]
    }]
  });
  assert.equal(stats.homeXg, 0.91);
  assert.equal(stats.awayXg, 0.44);
});

test('preserves stoppage time from the upstream minute string', () => {
  const events = normalizeIncidents({
    periods: [{
      incidents: [{
        minute: '45+2',
        minute_number: 45,
        type: 'goal',
        team: 'home'
      }]
    }]
  });
  assert.equal(events[0].minute, 47);
  assert.equal(events[0].minuteLabel, '45+2');
});

test('normalizes repeated whitespace in statistic labels', () => {
  const stats = normalizeStatistics({
    periods: [{
      groups: [{
        statistics: [
          { name: 'expected   goals', home: '0.7', away: '0.3' }
        ]
      }]
    }]
  });
  assert.equal(stats.homeXg, 0.7);
  assert.equal(stats.awayXg, 0.3);
});

test('parses minute and status edge cases', () => {
  assert.equal(parseMinute('90+5'), 95);
  assert.equal(parseMinute(null), null);
  assert.equal(normalizeStatus('finished'), 'finished');
  assert.equal(normalizeStatus('postponed'), 'postponed');
});
