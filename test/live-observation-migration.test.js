'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migrationPath = path.join(
  __dirname,
  '..',
  'supabase',
  'migrations',
  '20261220200000_add_live_feature_observations.sql'
);

test('live observation migration has one balanced transaction and a closed function body', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.equal((sql.match(/^begin;$/gim) || []).length, 1);
  assert.equal((sql.match(/^commit;$/gim) || []).length, 1);
  assert.equal((sql.match(/as \$function\$/g) || []).length, 1);
  assert.equal((sql.match(/\$function\$;/g) || []).length, 1);
  assert.ok(sql.indexOf('as $function$') < sql.indexOf('end\n$function$;'));
  assert.ok(sql.indexOf('end\n$function$;') < sql.indexOf('revoke all on function'));
  assert.ok(sql.indexOf('revoke all on function') < sql.indexOf('commit;'));
});

test('live observation RPC validates required payload fields before casting or writing', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  const validationEnd = sql.indexOf('perform pg_advisory_xact_lock');
  assert.notEqual(validationEnd, -1);
  const validation = sql.slice(sql.indexOf('begin\n', sql.indexOf('as $function$')), validationEnd);
  for (const field of [
    'matchId', 'featureSchemaVersion', 'capturedAt', 'period',
    'minute', 'homeScore', 'awayScore', 'metricCoverage',
    'isStale', 'features', 'sources'
  ]) {
    assert.ok(validation.includes(`p_observation->'${field}'`), `missing validation for ${field}`);
  }
  assert.ok(validation.includes('Invalid live observation envelope'));
  assert.ok(validation.includes('Invalid live observation fields'));
  assert.ok(validation.includes('Live observation numeric fields are out of range'));
});

test('live observation RPC keeps append-only idempotency and service-role-only access', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /unique \(observation_key, revision\)/);
  assert.match(sql, /unique \(observation_key, payload_hash\)/);
  assert.match(sql, /pg_advisory_xact_lock\(hashtextextended\(p_observation_key, 0\)\)/);
  assert.match(sql, /if found then[\s\S]*?existing_row\.payload_hash, false/);
  assert.match(sql, /grant execute on function public\.insert_goal_radar_live_observation\(text, text, jsonb\)[\s\S]*?to service_role;/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on table public\.goal_radar_live_observations from public, anon, authenticated;/);
  assert.match(sql, /grant select, insert on table public\.goal_radar_live_observations to service_role;/);
});
