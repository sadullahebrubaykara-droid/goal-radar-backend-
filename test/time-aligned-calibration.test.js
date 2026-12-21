'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calibratePrediction, predictionHistory } = require('../server');

test('calibration uses same match-clock window and excludes the current match', () => {
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 100; i += 1) {
      predictionHistory.push({
        id: 'aligned-' + i,
        matchId: 'aligned-match-' + i,
        predictionType: 'remaining_match',
        predictionPhase: 'pre_goal',
        minute: 20,
        addedMinute: 0,
        probability: 50,
        outcome: true,
        resolved: true,
        league: 'Test League'
      });
      predictionHistory.push({
        id: 'different-clock-' + i,
        matchId: 'different-clock-match-' + i,
        predictionType: 'remaining_match',
        predictionPhase: 'pre_goal',
        minute: 80,
        addedMinute: 0,
        probability: 50,
        outcome: false,
        resolved: true,
        league: 'Test League'
      });
    }

    predictionHistory.push({
      id: 'current-match-history',
      matchId: 'current-match',
      predictionType: 'remaining_match',
      predictionPhase: 'pre_goal',
      minute: 20,
      addedMinute: 0,
      probability: 50,
      outcome: false,
      resolved: true,
      league: 'Test League'
    });

    const result = calibratePrediction(
      { available: true, olur: 50, olmaz: 50 },
      'remaining_match',
      'Test League',
      0,
      { matchId: 'current-match', minute: 20, addedMinute: 0 }
    );

    assert.equal(result.calibrationSamples, 100);
    assert.equal(result.calibrationMinuteAligned, true);
    assert.equal(result.calibrationMinuteWindow, 7.5);
    assert.equal(result.observedRate, 100);
    assert.equal(result.olur, 75);
  } finally {
    predictionHistory.splice(originalLength);
  }
});

test('calibration stays provisional when fewer than 100 same-clock matches exist', () => {
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 99; i += 1) {
      predictionHistory.push({
        id: 'small-' + i,
        matchId: 'small-match-' + i,
        predictionType: 'second_half_total',
        predictionPhase: 'pre_goal',
        minute: 62,
        addedMinute: 0,
        probability: 40,
        outcome: true,
        resolved: true,
        league: 'Test League'
      });
    }

    const result = calibratePrediction(
      { available: true, olur: 40, olmaz: 60 },
      'second_half_total',
      'Test League',
      0,
      { matchId: 'current-second-half', minute: 62, addedMinute: 0 }
    );

    assert.equal(result.calibrationSamples, 99);
    assert.equal(result.calibrated, false);
    assert.equal(result.olur, 40);
    assert.match(result.calibrationNotice, /farklı maç dakikaları karıştırılmaz/);
  } finally {
    predictionHistory.splice(originalLength);
  }
});


test('calibration excludes historical snapshots with missing or invalid clock data', () => {
  const originalLength = predictionHistory.length;
  try {
    for (let i = 0; i < 100; i += 1) {
      predictionHistory.push({
        id: 'clock-valid-' + i,
        matchId: 'clock-valid-match-' + i,
        predictionType: 'remaining_match',
        predictionPhase: 'pre_goal',
        minute: 20,
        addedMinute: 0,
        probability: 50,
        outcome: true,
        resolved: true,
        league: 'Test League'
      });
    }
    predictionHistory.push({
      id: 'clock-missing',
      matchId: 'clock-missing-match',
      predictionType: 'remaining_match',
      predictionPhase: 'pre_goal',
      probability: 50,
      outcome: false,
      resolved: true,
      league: 'Test League'
    });
    predictionHistory.push({
      id: 'clock-invalid',
      matchId: 'clock-invalid-match',
      predictionType: 'remaining_match',
      predictionPhase: 'pre_goal',
      minute: 'unknown',
      probability: 50,
      outcome: false,
      resolved: true,
      league: 'Test League'
    });

    const result = calibratePrediction(
      { available: true, olur: 50, olmaz: 50 },
      'remaining_match',
      'Test League',
      0,
      { matchId: 'current-clock-check', minute: 20, addedMinute: 0 }
    );

    assert.equal(result.calibrationSamples, 100);
    assert.equal(result.observedRate, 100);
  } finally {
    predictionHistory.splice(originalLength);
  }
});
