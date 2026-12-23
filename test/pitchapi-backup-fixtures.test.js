'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { verifiedPitchApiMatchId } = require('../server');

test('backup-displayed fixture can use its explicitly matched PitchAPI ID', () => {
  assert.equal(verifiedPitchApiMatchId({
    provider: 'goal',
    backupOnly: true,
    providerMatchId: 'goal-123',
    providerMatchIds: { goal: 'goal-123', pitchapi: 'pitch-456' }
  }), 'pitch-456');
});

test('GOAL-only backup fixture is never treated as a PitchAPI fixture', () => {
  assert.equal(verifiedPitchApiMatchId({
    provider: 'goal',
    backupOnly: true,
    providerMatchId: 'goal-123',
    providerMatchIds: { goal: 'goal-123' }
  }), null);
});

test('backup fixture with no provider identity cannot fall back to its display ID', () => {
  assert.equal(verifiedPitchApiMatchId({
    backupOnly: true,
    id: 'goal:goal-123'
  }), null);
});

test('native PitchAPI fixture may use its own provider match ID', () => {
  assert.equal(verifiedPitchApiMatchId({
    provider: 'pitchapi',
    providerMatchId: 'pitch-789'
  }), 'pitch-789');
});

test('explicit PitchAPI identity takes precedence over the backup provider ID', () => {
  assert.equal(verifiedPitchApiMatchId({
    provider: 'goal',
    providerMatchId: 'goal-123',
    providerMatchIds: { goal: 'goal-123', pitchapi: 'pitch-456' }
  }), 'pitch-456');
});

test('empty PitchAPI identity is rejected for a backup fixture', () => {
  assert.equal(verifiedPitchApiMatchId({
    provider: 'goal',
    backupOnly: true,
    providerMatchIds: { pitchapi: '   ' },
    id: 'goal:goal-123'
  }), null);
});
