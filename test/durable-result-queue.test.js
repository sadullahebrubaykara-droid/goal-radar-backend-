'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDurableResultQueue } = require('../durable-result-queue');

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async upsert(row) { rows.set(row.match_id, { ...row }); },
    async listDue(timestamp, limit) {
      return [...rows.values()]
        .filter(row => row.next_attempt_at <= timestamp)
        .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at))
        .slice(0, limit)
        .map(row => ({ ...row }));
    },
    async removeIfUnchanged(id, revision) {
      if (rows.get(id)?.revision === revision) rows.delete(id);
    },
    async rescheduleIfUnchanged(patch) {
      const current = rows.get(patch.match_id);
      if (!current || current.revision !== patch.revision) return;
      rows.set(patch.match_id, {
        ...current,
        attempt_count: patch.attempt_count,
        next_attempt_at: patch.next_attempt_at,
        last_error: patch.last_error,
        updated_at: patch.new_updated_at,
        revision: patch.new_revision
      });
    }
  };
}

test('kalıcı kuyruk başarılı yazımdan sonra aynı sürümü siler', async () => {
  const store = memoryStore();
  const queue = createDurableResultQueue({
    store,
    now: () => '2026-12-20T10:00:00.000Z',
    writeResult: async () => {}
  });
  await queue.enqueue({ matchId: 'm-1', homeScore: 2, awayScore: 1 });
  assert.equal(store.rows.size, 1);
  const result = await queue.flush();
  assert.deepEqual(result, { attempted: 1, succeeded: 1, failed: 0 });
  assert.equal(store.rows.size, 0);
});

test('başarısız kalıcı yazım kaydı korur ve 30 saniye sonraya planlar', async () => {
  const store = memoryStore();
  let clock = '2026-12-20T10:00:00.000Z';
  let attempts = 0;
  const queue = createDurableResultQueue({
    store,
    now: () => clock,
    writeResult: async () => { attempts += 1; throw new Error('temporary timeout'); }
  });
  await queue.enqueue({ matchId: 'm-2', homeScore: 0, awayScore: 0 });
  const result = await queue.flush();
  assert.deepEqual(result, { attempted: 1, succeeded: 0, failed: 1 });
  assert.equal(store.rows.get('m-2').attempt_count, 1);
  assert.equal(store.rows.get('m-2').next_attempt_at, '2026-12-20T10:00:30.000Z');
  clock = '2026-12-20T10:00:29.999Z';
  assert.equal((await queue.flush()).attempted, 0);
  assert.equal(attempts, 1);
});

test('yeni sonuç, eski yazımın kuyruk kaydını silmesini engeller', async () => {
  const store = memoryStore();
  let clock = '2026-12-20T10:00:00.000Z';
  let release;
  const queue = createDurableResultQueue({
    store,
    now: () => clock,
    writeResult: async result => {
      if (result.homeScore === 1) await new Promise(resolve => { release = resolve; });
    }
  });
  await queue.enqueue({ matchId: 'm-3', homeScore: 1, awayScore: 0 });
  const flush = queue.flush();
  await new Promise(resolve => setImmediate(resolve));
  clock = '2026-12-20T10:00:01.000Z';
  await queue.enqueue({ matchId: 'm-3', homeScore: 2, awayScore: 0 });
  release();
  await flush;
  assert.equal(store.rows.get('m-3').payload.homeScore, 2);
});

test('aynı süreçte eşzamanlı flush tek bir işlem başlatır', async () => {
  const store = memoryStore();
  let release;
  let writes = 0;
  const queue = createDurableResultQueue({
    store,
    writeResult: async () => {
      writes += 1;
      await new Promise(resolve => { release = resolve; });
    }
  });
  await queue.enqueue({ matchId: 'm-4', homeScore: 1, awayScore: 1 });
  const first = queue.flush();
  const second = queue.flush();
  await new Promise(resolve => setImmediate(resolve));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(writes, 1);
  assert.deepEqual(a, b);
});
