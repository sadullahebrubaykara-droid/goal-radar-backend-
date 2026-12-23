'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { teamMatchKey, sameFixtureTeams, findBackupFixtureMatch } = require('../server');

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


test('cross-provider fixture identity requires known matching kickoff times', () => {
  const candidate = {
    home: 'Amedspor', away: 'Sakaryaspor', kickoff: null,
    country: 'Türkiye', league: '1. Lig', backupOnly: true
  };
  const incoming = {
    home: 'Amed Sport', away: 'Sakarya Spor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: '1. Lig'
  };
  assert.equal(findBackupFixtureMatch([candidate], incoming), null);
});

test('cross-provider fixture identity accepts one strict matching fixture', () => {
  const candidate = {
    home: 'Amedspor', away: 'Sakaryaspor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: '1. Lig', season: '2026', backupOnly: true
  };
  const incoming = {
    home: 'Amed Sport', away: 'Sakarya Spor',
    kickoff: '2026-12-21T16:00:00Z',
    country: 'Türkiye', league: '1. Lig', season: '2026'
  };
  assert.equal(findBackupFixtureMatch([candidate], incoming), candidate);
});

test('cross-provider fixture identity rejects conflicting competitions', () => {
  const candidate = {
    home: 'Amedspor', away: 'Sakaryaspor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: '1. Lig', backupOnly: true
  };
  const incoming = {
    home: 'Amedspor', away: 'Sakaryaspor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: 'Türkiye Kupası'
  };
  assert.equal(findBackupFixtureMatch([candidate], incoming), null);
});

test('cross-provider fixture identity rejects ambiguous duplicate candidates', () => {
  const first = {
    home: 'Amedspor', away: 'Sakaryaspor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: '1. Lig'
  };
  const second = { ...first, kickoff: '2026-12-21T15:30:00Z' };
  const incoming = {
    home: 'Amed Sport', away: 'Sakarya Spor',
    kickoff: '2026-12-21T15:10:00Z',
    country: 'Türkiye', league: '1. Lig'
  };
  assert.equal(findBackupFixtureMatch([first, second], incoming), null);
});

test('cross-provider fixture identity rejects kickoff times more than six hours apart', () => {
  const candidate = {
    home: 'Amedspor', away: 'Sakaryaspor',
    kickoff: '2026-12-21T06:00:00Z',
    country: 'Türkiye', league: '1. Lig'
  };
  const incoming = {
    home: 'Amed Sport', away: 'Sakarya Spor',
    kickoff: '2026-12-21T15:00:00Z',
    country: 'Türkiye', league: '1. Lig'
  };
  assert.equal(findBackupFixtureMatch([candidate], incoming), null);
});


test('Turkish dotless ı is normalized as i for fixture matching', () => {
  assert.equal(teamMatchKey('Bandırmaspor'), teamMatchKey('Bandirmaspor'));
  assert.equal(teamMatchKey('Gençlerbirliği'), teamMatchKey('Genclerbirligi'));
});

test('Turkish dotless ı does not prevent same-fixture recognition', () => {
  assert.equal(
    sameFixtureTeams(
      { home: 'Bandırmaspor', away: 'Gençlerbirliği' },
      { home: 'Bandirmaspor', away: 'Genclerbirligi' }
    ),
    true
  );
});
