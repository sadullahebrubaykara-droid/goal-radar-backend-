'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { aggregatePitchShotXg } = require('../pitchapi-shots');

test('aggregates xG by verified home and away team IDs and half', () => {
  const result = aggregatePitchShotXg({
    periods: [
      { name: 'First Half', shots: [
        { team_id: 10, expected_goals: 0.2 },
        { team_id: 20, expected_goals: 0.1 }
      ] },
      { name: 'Second Half', shots: [
        { team_id: 10, expected_goals: 0.35 },
        { team_id: 20, expected_goals: 0.05 }
      ] }
    ]
  }, 10, 20, '2026-12-21T10:00:00.000Z');
  assert.equal(result.homeXg, 0.55);
  assert.equal(result.awayXg, 0.15);
  assert.equal(result.firstHalfHomeXg, 0.2);
  assert.equal(result.secondHalfAwayXg, 0.05);
  assert.equal(result.totalShotsWithXg, 4);
});

test('does not treat missing or invalid xG as zero-valued shots', () => {
  assert.equal(aggregatePitchShotXg({ shots: [
    { team_id: 10, expected_goals_on_target: 0.8 },
    { team_id: 20, expected_goals: null },
    { team_id: 10, expected_goals: 1.2 },
    { team_id: 999, expected_goals: 0.4 }
  ] }, 10, 20), null);
});

test('rejects ambiguous team IDs and duplicate team identities', () => {
  assert.equal(aggregatePitchShotXg({ shots: [
    { team_id: 10, expected_goals: 0.3 }
  ] }, 10, 10), null);
  assert.equal(aggregatePitchShotXg({ shots: [
    { team_id: 10, expected_goals: 0.3 }
  ] }, null, 20), null);
});

test('supports wrapped and flat shot payloads', () => {
  const result = aggregatePitchShotXg({ data: { result: [
    { teamId: 'h', expectedGoals: '0.25' },
    { teamId: 'a', expectedGoals: '0.15' }
  ] } }, 'h', 'a');
  assert.equal(result.homeXg, 0.25);
  assert.equal(result.awayXg, 0.15);
});

test('parses the documented PitchAPI data.periods.shots envelope', () => {
  const result = aggregatePitchShotXg({ data: { match_id: 'm_abc123', periods: [
    { period: 'FirstHalf', shots: [
      { id: 's_000001', team_id: 't_home1', expected_goals: 0.38 }
    ] },
    { period: 'SecondHalf', shots: [
      { id: 's_000002', team_id: 't_away1', expected_goals: 0.12 }
    ] }
  ] } }, 't_home1', 't_away1');
  assert.equal(result.homeXg, 0.38);
  assert.equal(result.awayXg, 0.12);
  assert.equal(result.firstHalfHomeXg, 0.38);
  assert.equal(result.secondHalfAwayXg, 0.12);
});

test('recognizes numeric first- and second-half identifiers', () => {
  const result = aggregatePitchShotXg({ periods: [
    { period: 1, shots: [
      { team_id: 0, expected_goals: 0.2 },
      { team_id: 20, expected_goals: 0.1 }
    ] },
    { period: 2, shots: [
      { team_id: 0, expected_goals: 0.3 },
      { team_id: 20, expected_goals: 0.05 }
    ] }
  ] }, 0, 20);
  assert.equal(result.firstHalfHomeXg, 0.2);
  assert.equal(result.firstHalfAwayXg, 0.1);
  assert.equal(result.secondHalfHomeXg, 0.3);
  assert.equal(result.secondHalfAwayXg, 0.05);
});


test('deduplicates repeated provider shot IDs across nested payload copies', () => {
  const shot = { id: 'shot-1', team_id: 10, expected_goals: 0.25 };
  const result = aggregatePitchShotXg({
    shots: [{ ...shot }],
    periods: [{ period: 1, shots: [{ ...shot }] }]
  }, 10, 20);
  assert.equal(result.homeXg, 0.25);
  assert.equal(result.firstHalfHomeXg, 0.25);
  assert.equal(result.homeShotsWithXg, 1);
});
