'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redCardShareAdjustment } = require('../server');

function stats(home, away, redHome = 0, redAway = 0) {
  return {
    xgHome: home.xg, xgAway: away.xg,
    shotsOnTargetHome: home.sot, shotsOnTargetAway: away.sot,
    shotsHome: home.shots, shotsAway: away.shots,
    dangerousAttacksHome: home.danger, dangerousAttacksAway: away.danger,
    cornersHome: home.corners, cornersAway: away.corners,
    redCardsHome: redHome, redCardsAway: redAway
  };
}

const highHomePressure = stats(
  { xg: 1.4, sot: 6, shots: 12, danger: 35, corners: 7 },
  { xg: 0.4, sot: 1, shots: 4, danger: 12, corners: 2 },
  1, 0
);

test('trailing red-carded team keeps a positive share when its live threat remains strong', () => {
  const adjustment = redCardShareAdjustment(highHomePressure, {
    homeScore: 1, awayScore: 2, minute: 68, events: []
  });
  assert.ok(adjustment > 0,
    `expected the high-threat trailing home side to retain share, got ${adjustment}`);
});

test('trailing red-carded team without attacking evidence is still penalized', () => {
  const lowHomePressure = stats(
    { xg: 0.1, sot: 0, shots: 1, danger: 4, corners: 0 },
    { xg: 1.1, sot: 5, shots: 10, danger: 28, corners: 6 },
    1, 0
  );
  const adjustment = redCardShareAdjustment(lowHomePressure, {
    homeScore: 1, awayScore: 2, minute: 68, events: []
  });
  assert.ok(adjustment < 0,
    `expected a penalty without supporting pressure, got ${adjustment}`);
});

test('red-carded leading team is not given a trailing-team risk boost', () => {
  const adjustment = redCardShareAdjustment(highHomePressure, {
    homeScore: 2, awayScore: 1, minute: 68, events: []
  });
  assert.ok(adjustment < 0);
});

test('earlier dismissal has a stronger contextual effect than a late dismissal', () => {
  const early = redCardShareAdjustment({
    ...highHomePressure,
    redCardsHome: 0
  }, {
    homeScore: 1, awayScore: 2, minute: 70,
    events: [{ type: 'red_card', side: 'home', minute: 20 }]
  });
  const late = redCardShareAdjustment({
    ...highHomePressure,
    redCardsHome: 0
  }, {
    homeScore: 1, awayScore: 2, minute: 70,
    events: [{ type: 'red_card', side: 'home', minute: 65 }]
  });
  assert.ok(early > late);
});

test('matches without red cards retain a zero event adjustment', () => {
  const noCards = { ...highHomePressure, redCardsHome: 0, redCardsAway: 0 };
  assert.equal(redCardShareAdjustment(noCards, {
    homeScore: 1, awayScore: 1, minute: 50, events: []
  }), 0);
});

test('red-card contextual share adjustment remains tightly bounded', () => {
  const extreme = stats(
    { xg: 8, sot: 30, shots: 50, danger: 100, corners: 20 },
    { xg: 0, sot: 0, shots: 0, danger: 0, corners: 0 },
    2, 0
  );
  const adjustment = redCardShareAdjustment(extreme, {
    homeScore: 0, awayScore: 4, minute: 70, events: []
  });
  assert.ok(adjustment >= -0.10 && adjustment <= 0.10);
});
