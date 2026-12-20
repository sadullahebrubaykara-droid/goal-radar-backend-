'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  flattenMatches,
  normalizeMatch,
  normalizeStatistics,
  normalizeIncidents,
  createFlashscoreAdapter,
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
  assert.equal(normalizeStatus(1), 'scheduled');
  assert.equal(normalizeStatus(2), 'live');
  assert.equal(normalizeStatus(3), 'finished');
  assert.equal(normalizeStatus('1st Half'), 'live');
  assert.equal(normalizeStatus('2nd Half'), 'live');
});


test('normalizes the pinned upstream live-feed response shape end to end', () => {
  const payload = {
    sport: { id: 1, name: 'Football' },
    format: 'matches',
    match_count: 1,
    competition_count: 1,
    competitions: [{
      competition: {
        id: 'league-1',
        name: 'Example League',
        country: { id: 44, name: 'Exampleland' }
      },
      matches: [{
        id: 'match-123',
        status: 'live',
        stage: '1st Half',
        start_time: '2026-12-20T12:00:00Z',
        home: { id: 'home-1', name: 'Home FC' },
        away: { id: 'away-1', name: 'Away FC' },
        home_score: 2,
        away_score: 1
      }]
    }]
  };

  const match = flattenMatches(payload).map(normalizeMatch)[0];
  assert.equal(match.sourceId, 'match-123');
  assert.equal(match.home, 'Home FC');
  assert.equal(match.away, 'Away FC');
  assert.equal(match.league, 'Example League');
  assert.equal(match.country, 'Exampleland');
  assert.equal(match.homeScore, 2);
  assert.equal(match.awayScore, 1);
  assert.equal(match.status, 'live');
  // The pinned live-list schema does not expose a reliable match clock.
  assert.equal(match.minute, null);
  assert.equal(match.minuteLabel, null);
  assert.equal(match.backupOnly, true);
  assert.equal(match.firstHalfPrediction, null);
});

test('normalizes the pinned upstream statistics and incident payload shapes', () => {
  const stats = normalizeStatistics({
    id: 'match-123',
    period_count: 1,
    periods: [{
      period: 'Match',
      groups: [{
        category: 'Match',
        statistics: [
          { name: 'Expected Goals (xG)', home: '0.64', away: '0.29' },
          { name: 'Total Shots', home: '9', away: '4' },
          { name: 'Shots on target', home: '3', away: '1' }
        ]
      }]
    }]
  });
  assert.equal(stats.homeXg, 0.64);
  assert.equal(stats.awayXg, 0.29);
  assert.equal(stats.homeShots, 9);
  assert.equal(stats.awayShotsOnTarget, 1);

  const events = normalizeIncidents({
    id: 'match-123',
    period_count: 1,
    periods: [{
      period: '1st Half',
      home_score: 1,
      away_score: 0,
      incidents: [{
        id: 'incident-1',
        team: 'home',
        minute: '45+2',
        minute_number: 45,
        type: 'Goal',
        player: { name: 'Example Striker' },
        assist_player: { name: 'Example Creator' },
        reason: 'Regular goal',
        description: 'Shot from inside the box',
        home_score: 1,
        away_score: 0
      }]
    }]
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].team, 'home');
  assert.equal(events[0].minute, 47);
  assert.equal(events[0].minuteLabel, '45+2');
  assert.equal(events[0].player, 'Example Striker');
  assert.equal(events[0].assist, 'Example Creator');
  assert.equal(events[0].reason, 'Regular goal');
  assert.equal(events[0].description, 'Shot from inside the box');
  assert.equal(events[0].period, '1st Half');
  assert.equal(events[0].homeScore, 1);
});


test('bounds the response cache when match IDs rotate', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ periods: [] })
    };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 60000,
      maxCacheEntries: 1
    });
    await adapter.getStatistics('match-a');
    await adapter.getStatistics('match-b');
    await adapter.getStatistics('match-a');
    assert.equal(calls, 3, 'oldest cache entry should be evicted at capacity');
  } finally {
    global.fetch = originalFetch;
  }
});

test('fails closed when the private scraper API key is missing', async () => {
  const originalFetch = global.fetch;
  let called = false;
  global.fetch = async () => {
    called = true;
    throw new Error('fetch should not run without credentials');
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      cacheMs: 0
    });
    await assert.rejects(
      adapter.getStatistics('match-a'),
      /FLASHSCORE_API_KEY is not configured/
    );
    assert.equal(called, false, 'request must not leave the process without credentials');
  } finally {
    global.fetch = originalFetch;
  }
});

test('prefers whole-match statistics over first- and second-half duplicates', () => {
  const makePeriod = (period, homeXg, awayXg) => ({
    period,
    groups: [{ statistics: [
      { name: 'Expected Goals (xG)', home: String(homeXg), away: String(awayXg) },
      { name: 'Total Shots', home: '10', away: '5' }
    ] }]
  });
  const stats = normalizeStatistics({
    periods: [
      makePeriod('1st Half', 0.2, 0.1),
      makePeriod('2nd Half', 0.3, 0.2),
      makePeriod('Match', 0.5, 0.3)
    ]
  });
  assert.equal(stats.homeXg, 0.5);
  assert.equal(stats.awayXg, 0.3);
});

test('does not guess full-match statistics when multiple periods lack an aggregate', () => {
  const stats = normalizeStatistics({
    periods: [
      { period: '1st Half', groups: [{ statistics: [
        { name: 'Expected Goals (xG)', home: '0.2', away: '0.1' }
      ] }] },
      { period: '2nd Half', groups: [{ statistics: [
        { name: 'Expected Goals (xG)', home: '0.3', away: '0.2' }
      ] }] }
    ]
  });
  assert.equal(stats, null);
});

test('does not treat a lone half-period as whole-match statistics', () => {
  const stats = normalizeStatistics({
    periods: [{
      period: '1st Half',
      groups: [{ statistics: [
        { name: 'Expected Goals (xG)', home: '0.4', away: '0.2' }
      ] }]
    }]
  });
  assert.equal(stats, null);
});

test('deduplicates repeated source match IDs without fuzzy team-name matching', () => {
  const payload = {
    matches: [
      { id: 'same-id', status: 'live', home: { name: 'Home' }, away: { name: 'Away' } },
      { id: 'same-id', status: 'live', home: { name: 'Home' }, away: { name: 'Away' } },
      { id: 'other-id', status: 'live', home: { name: 'Home' }, away: { name: 'Away' } }
    ]
  };
  const matches = require('../providers/flashscore').normalizeMatches(payload);
  assert.equal(matches.length, 2);
  assert.deepEqual(matches.map(match => match.sourceId), ['same-id', 'other-id']);
});

test('does not merge fixtures when the source IDs differ even if team names match', () => {
  const matches = require('../providers/flashscore').normalizeMatches({
    matches: [
      { id: 'league-a-1', home: { name: 'United' }, away: { name: 'City' } },
      { id: 'league-b-2', home: { name: 'United' }, away: { name: 'City' } }
    ]
  });
  assert.equal(matches.length, 2);
});

test('does not cache failed scraper responses', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 401,
        headers: { get: () => null }
      };
    }
    return {
      ok: true,
      json: async () => ({ periods: [] })
    };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 60000
    });
    await assert.rejects(adapter.getStatistics('match-a'), /HTTP 401/);
    assert.equal(await adapter.getStatistics('match-a'), null);
    assert.equal(calls, 2, 'successful retry must perform a fresh request');
  } finally {
    global.fetch = originalFetch;
  }
});

test('sends the scraper API key only as a bearer authorization header', async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (_url, options) => {
    request = options;
    return { ok: true, json: async () => ({ periods: [] }) };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'private-test-key',
      cacheMs: 0
    });
    await adapter.getStatistics('match-a');
    assert.equal(request.headers.Authorization, 'Bearer private-test-key');
    assert.equal(request.headers['X-API-Key'], undefined);
  } finally {
    global.fetch = originalFetch;
  }
});

test('labels adapter fetch time without claiming upstream update freshness', () => {
  const match = require('../providers/flashscore').normalizeMatch({
    id: 'freshness-check',
    status: 'live',
    home: { name: 'Home' },
    away: { name: 'Away' }
  });
  assert.equal(typeof match.fetchedAt, 'string');
  assert.equal(Number.isFinite(Date.parse(match.fetchedAt)), true);
  assert.equal(Object.hasOwn(match, 'updatedAt'), false);
  assert.equal(match.stale, true);
  assert.equal(match.backupOnly, true);
});

test('requests statistics and incidents only with the exact source match ID', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async url => {
    requests.push(new URL(String(url)));
    return {
      ok: true,
      json: async () => ({ periods: [] })
    };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 0
    });
    await adapter.getStatistics('flashscore-id-123');
    await adapter.getSummary('flashscore-id-123');

    assert.equal(requests.length, 2);
    assert.equal(requests[0].pathname, '/matches/statistics');
    assert.equal(requests[0].searchParams.get('match'), 'flashscore-id-123');
    assert.equal(requests[1].pathname, '/matches/summary');
    assert.equal(requests[1].searchParams.get('match'), 'flashscore-id-123');
  } finally {
    global.fetch = originalFetch;
  }
});

test('rejects missing source match IDs before making statistics or summary requests', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw new Error('fetch must not run');
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 0
    });
    await assert.rejects(adapter.getStatistics(''), /matchId is required/);
    await assert.rejects(adapter.getSummary(null), /matchId is required/);
    assert.equal(calls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});


test('does not refresh fetchedAt when live-match payload is served from cache', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ matches: [
        { id: 'cached-live', status: 'live', home: { name: 'Home' }, away: { name: 'Away' } }
      ] })
    };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 60000
    });
    const first = await adapter.getLiveMatches();
    const second = await adapter.getLiveMatches();
    assert.equal(calls, 1, 'second read should use the cache');
    assert.equal(second[0].fetchedAt, first[0].fetchedAt,
      'cached data must retain its actual network-fetch timestamp');
  } finally {
    global.fetch = originalFetch;
  }
});


test('refetches live matches after cache expiry and advances fetchedAt', async () => {
  const originalFetch = global.fetch;
  const originalNow = Date.now;
  let calls = 0;
  let now = 1_000_000;
  Date.now = () => now;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({ matches: [
        { id: 'expiry-live', status: 'live', home: { name: 'Home' }, away: { name: 'Away' } }
      ] })
    };
  };

  try {
    const adapter = createFlashscoreAdapter({
      baseUrl: 'https://scraper.example.test',
      apiKey: 'test-key',
      cacheMs: 1000
    });
    const first = await adapter.getLiveMatches();
    now += 1500;
    // fetchedAt uses wall-clock Date; wait for a distinct millisecond while
    // the mocked cache clock advances deterministically.
    await new Promise(resolve => setTimeout(resolve, 5));
    const second = await adapter.getLiveMatches();
    assert.equal(calls, 2, 'expired cache entry must trigger a new request');
    assert.notEqual(second[0].fetchedAt, first[0].fetchedAt,
      'new network response must receive a new fetch timestamp');
  } finally {
    Date.now = originalNow;
    global.fetch = originalFetch;
  }
});


test('rejects blank or non-text team names and preserves zero-valued source IDs', () => {
  assert.equal(normalizeMatch({
    id: 'blank-home', home: { name: '   ' }, away: { name: 'Away' }
  }), null);
  assert.equal(normalizeMatch({
    id: 'blank-away', home: { name: 'Home' }, away: { name: '' }
  }), null);
  assert.equal(normalizeMatch({
    id: 'object-home', home: { name: { value: 'Home' } }, away: { name: 'Away' }
  }), null);
  const zeroId = normalizeMatch({
    id: 0, home: { name: ' Home ' }, away: { name: ' Away ' }
  });
  assert.equal(zeroId.sourceId, '0');
  assert.equal(zeroId.home, 'Home');
  assert.equal(zeroId.away, 'Away');
});

test('does not expose negative match scores as valid score data', () => {
  const match = normalizeMatch({
    id: 'negative-score',
    home: { name: 'Home' },
    away: { name: 'Away' },
    home_score: '-1',
    away_score: '2'
  });
  assert.equal(match.homeScore, null);
  assert.equal(match.awayScore, 2);
});


test('drops summary rows with no usable event type without inventing an event', () => {
  const events = normalizeIncidents({
    periods: [{ incidents: [
      { minute: '12', type: '   ', team: 'home' },
      { minute: '18', type: 'Goal', team: 'home' }
    ] }]
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'goal');
});

test('rejects blank match IDs but accepts numeric zero as an exact source ID', async () => {
  const requests = [];
  const adapter = createFlashscoreAdapter({
    baseUrl: 'https://scraper.example', apiKey: 'test-key', cacheMs: 0
  });
  const originalFetch = global.fetch;
  global.fetch = async url => {
    requests.push(String(url));
    return { ok: true, json: async () => ({ periods: [] }) };
  };
  try {
    await assert.rejects(adapter.getStatistics('   '), /matchId is required/);
    await assert.rejects(adapter.getSummary(''), /matchId is required/);
    await adapter.getStatistics(0);
    await adapter.getSummary(0);
    assert.equal(requests.length, 2);
    assert.match(requests[0], /match=0/);
    assert.match(requests[1], /match=0/);
    assert.match(requests[1], /\/matches\/summary/);
  } finally {
    global.fetch = originalFetch;
  }
});
