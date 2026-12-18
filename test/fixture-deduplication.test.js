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
