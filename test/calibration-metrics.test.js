'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeCalibrationAccuracy } = require('../calibration-metrics');

test('reports market-level accuracy separately from strict all-markets-per-match accuracy', () => {
  const rows = [
    { matchId: 'match-1', probability: 80, outcome: true },
    { matchId: 'match-1', probability: 70, outcome: false },
    { matchId: 'match-2', probability: 65, outcome: true },
    { matchId: 'match-2', probability: 35, outcome: true }
  ];
  const scored = [
    { correct: true }, { correct: false }, { correct: true }, { correct: false }
  ];
  assert.deepEqual(summarizeCalibrationAccuracy(rows, scored), {
    evaluatedMatches: 2,
    correctMatches: 0,
    measuredAccuracy: 50,
    measuredMatchAccuracy: 0,
    resolvedMarkets: 4
  });
});

test('returns null percentages when no resolved markets or matches exist', () => {
  assert.deepEqual(summarizeCalibrationAccuracy([], []), {
    evaluatedMatches: 0,
    correctMatches: 0,
    measuredAccuracy: null,
    measuredMatchAccuracy: null,
    resolvedMarkets: 0
  });
});
