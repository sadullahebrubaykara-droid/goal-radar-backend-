'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { teamMatchKey, sameFixtureTeams } = require('../server');

test('Amedspor and Amed Sport provider spellings resolve to one team key', () => {
  assert.equal(teamMatchKey('Amedspor'), teamMatchKey('Amed Sport'));
});

test('same fixture is recognized across Amedspor/Amed Sport provider spellings', () => {
  assert.equal(
    sameFixtureTeams(
      { home: 'Amedspor', away: 'Sakaryaspor' },
      { home: 'Amed Sport', away: 'Sakarya Spor' }
    ),
    true
  );
});

test('live fixtures are checked before scheduled candidates', () => {
  const { sortLiveDiscoveryCandidates } = require('../server');
  const now = Date.UTC(2026, 11, 19, 0, 0, 0);
  const rows = [
    { id: 'far-future', status: 'scheduled', kickoff: new Date(now + 90 * 60000).toISOString() },
    { id: 'live', status: 'started', live: true, kickoff: new Date(now - 60 * 60000).toISOString() },
    { id: 'near-future', status: 'scheduled', kickoff: new Date(now + 10 * 60000).toISOString() },
    { id: 'just-started', status: 'scheduled', kickoff: new Date(now - 3 * 60000).toISOString() }
  ];
  assert.deepEqual(
    sortLiveDiscoveryCandidates(rows, now).map(row => row.id),
    ['live', 'just-started', 'near-future', 'far-future']
  );
});

test('live discovery prioritizes fixtures nearest to kickoff when none are confirmed live', () => {
  const { sortLiveDiscoveryCandidates } = require('../server');
  const now = Date.UTC(2026, 11, 19, 0, 0, 0);
  const rows = [
    { id: 'far-future', status: 'scheduled', kickoff: new Date(now + 120 * 60000).toISOString() },
    { id: 'recently-started', status: 'scheduled', kickoff: new Date(now - 4 * 60000).toISOString() },
    { id: 'soon', status: 'scheduled', kickoff: new Date(now + 7 * 60000).toISOString() }
  ];
  assert.deepEqual(
    sortLiveDiscoveryCandidates(rows, now).map(row => row.id),
    ['recently-started', 'soon', 'far-future']
  );
});
