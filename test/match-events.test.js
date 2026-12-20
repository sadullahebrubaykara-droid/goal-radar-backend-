'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMatchEvents } = require('../server');

test('PitchAPI event envelope preserves added minutes and team sides', () => {
  const payload = {
    data: {
      match_id: 'm_test',
      events: [
        {
          event_type: 'Goal',
          minute: 90,
          minute_added: 5,
          team_id: 't_away',
          player: { id: 'p_away', name: 'Away Scorer' },
          score_home: 1,
          score_away: 2
        },
        {
          event_type: 'YellowCard',
          minute: 45,
          minute_added: 3,
          team_id: 't_home',
          player: { id: 'p_home', name: 'Home Player' },
          score_home: 1,
          score_away: 1
        }
      ]
    }
  };

  const events = normalizeMatchEvents(payload, {
    provider: 'pitchapi',
    home: 'Home FC',
    away: 'Away FC',
    providerTeamIds: {
      pitchapi: { home: 't_home', away: 't_away' }
    }
  });

  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'YellowCard');
  assert.equal(events[0].side, 'home');
  assert.equal(events[0].minute, '45');
  assert.equal(events[0].addedMinute, '3');
  assert.equal(events[0].player.name, 'Home Player');
  assert.equal(events[1].type, 'Goal');
  assert.equal(events[1].side, 'away');
  assert.equal(events[1].minute, '90');
  assert.equal(events[1].addedMinute, '5');
  assert.equal(events[1].player.name, 'Away Scorer');
});


test('zero added minutes are not exposed as a +0 stoppage label', () => {
  const events = normalizeMatchEvents({
    data: { events: [{
      event_type: 'Goal',
      minute: 34,
      minute_added: 0,
      team_id: 't_home',
      player: { name: 'Home Scorer' }
    }] }
  }, {
    provider: 'pitchapi',
    home: 'Home FC',
    away: 'Away FC',
    providerTeamIds: { pitchapi: { home: 't_home', away: 't_away' } }
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].minute, '34');
  assert.equal(Object.hasOwn(events[0], 'addedMinute'), false);
  assert.equal(events[0].minute_added, 0);
});


test('PitchAPI substitution preserves both outgoing and incoming players', () => {
  const events = normalizeMatchEvents({
    data: { events: [{
      event_type: 'Substitution',
      minute: 72,
      minute_added: 0,
      team_id: 't_home',
      player: { id: 'p_out', name: 'Outgoing Player' },
      sub_in_player: { id: 'p_in', name: 'Incoming Player' }
    }] }
  }, {
    provider: 'pitchapi',
    home: 'Home FC',
    away: 'Away FC',
    providerTeamIds: { pitchapi: { home: 't_home', away: 't_away' } }
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'Substitution');
  assert.equal(events[0].player.name, 'Outgoing Player');
  assert.equal(events[0].subInPlayer.name, 'Incoming Player');
  assert.equal(Object.hasOwn(events[0], 'addedMinute'), false);
});
