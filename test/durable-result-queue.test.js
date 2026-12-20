'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDurableResultQueue } = require('../durable-result-queue');

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async upsert(row) {
      const current = rows.get(row.match_id);
      const persisted = { ...current, ...row, generation: (current?.generation || 0) + 1, ...(current?.lease_until ? { lease_until: current.lease_until } : {}) };
      rows.set(row.match_id, persisted);
      return { ...persisted };
    },
    async listDue(timestamp, limit) {
      return [...rows.values()]
        .filter(row => row.next_attempt_at <= timestamp)
        .sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at))
        .slice(0, limit)
        .map(row => ({ ...row }));
    },
    async claimIfUnchanged(claim) {
      const current = rows.get(claim.match_id);
      if (!current || current.revision !== claim.revision || current.next_attempt_at > claim.due_at ||
          (current.lease_until && current.lease_until >= claim.due_at)) return null;
      const claimed = { ...current, revision: claim.new_revision, lease_until: claim.lease_until };
      rows.set(claim.match_id, claimed);
      return { ...claimed };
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
        revision: patch.new_revision,
        lease_until: null
      });
    }
  };
}

test('lease süresi aşılınca geç tamamlanan eski worker yeni sonucu ezemez', async () => {
  const store = memoryStore();
  let clock = '2026-12-20T10:00:00.000Z';
  let releaseOldWrite;
  let latestResult = null;
  const guardedWrite = async (result, generation) => {
    if (!latestResult || generation > latestResult.generation) {
      latestResult = { generation, homeScore: result.homeScore };
    }
  };
  const workerA = createDurableResultQueue({
    store,
    now: () => clock,
    writeResult: async (result, generation) => {
      if (result.homeScore === 1) {
        await new Promise(resolve => { releaseOldWrite = resolve; });
      }
      await guardedWrite(result, generation);
    }
  });
  const workerB = createDurableResultQueue({
    store,
    now: () => clock,
    writeResult: guardedWrite
  });

  await workerA.enqueue({ matchId: 'm-expired-lease', homeScore: 1, awayScore: 0 });
  const oldFlush = workerA.flush();
  await new Promise(resolve => setImmediate(resolve));
  await workerB.enqueue({ matchId: 'm-expired-lease', homeScore: 2, awayScore: 0 });

  clock = '2026-12-20T10:01:31.000Z';
  const newFlush = await workerB.flush();
  assert.equal(newFlush.succeeded, 1);
  assert.deepEqual(latestResult, { generation: 2, homeScore: 2 });

  releaseOldWrite();
  await oldFlush;
  assert.deepEqual(latestResult, { generation: 2, homeScore: 2 });
  assert.equal(store.rows.size, 0);
});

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

test('iki backend örneği aynı kuyruk kaydını aynı anda sahiplenemez', async () => {
  const store = memoryStore();
  let release;
  let writes = 0;
  const options = {
    store,
    now: () => '2026-12-20T10:00:00.000Z',
    writeResult: async () => { writes += 1; await new Promise(resolve => { release = resolve; }); }
  };
  const workerA = createDurableResultQueue(options);
  const workerB = createDurableResultQueue(options);
  await workerA.enqueue({ matchId: 'm-5', homeScore: 1, awayScore: 0 });
  const first = workerA.flush();
  await new Promise(resolve => setImmediate(resolve));
  const second = await workerB.flush();
  assert.equal(second.attempted, 0);
  assert.equal(writes, 1);
  release();
  await first;
  assert.equal(store.rows.size, 0);
});

test('süresi dolan sahiplenme çöken worker sonrasında yeniden denenebilir', async () => {
  const store = memoryStore();
  const worker = createDurableResultQueue({ store, now: () => '2026-12-20T10:00:00.000Z', writeResult: async () => {} });
  await worker.enqueue({ matchId: 'm-6', homeScore: 0, awayScore: 0 });
  const original = [...store.rows.values()][0];
  const claim = await store.claimIfUnchanged({
    match_id: original.match_id, revision: original.revision, due_at: '2026-12-20T10:00:00.000Z',
    lease_until: '2026-12-20T10:01:30.000Z', new_revision: 'claimed-revision'
  });
  assert.ok(claim);
  assert.equal((await worker.flush()).attempted, 0);
  store.rows.set('m-6', { ...store.rows.get('m-6'), lease_until: '2026-12-20T09:59:59.000Z' });
  const result = await worker.flush();
  assert.equal(result.succeeded, 1);
  assert.equal(store.rows.size, 0);
});

test('işlem sürerken gelen yeni sonuç eski worker kilidini erken kaldıramaz', async () => {
  const store = memoryStore();
  let clock = '2026-12-20T10:00:00.000Z';
  let releaseOldWrite;
  const writes = [];
  const workerA = createDurableResultQueue({
    store, now: () => clock,
    writeResult: async result => {
      writes.push(result.homeScore);
      if (result.homeScore === 1) await new Promise(resolve => { releaseOldWrite = resolve; });
    }
  });
  const workerB = createDurableResultQueue({
    store, now: () => clock,
    writeResult: async result => { writes.push(result.homeScore); }
  });
  await workerA.enqueue({ matchId: 'm-newer', homeScore: 1, awayScore: 0 });
  const oldFlush = workerA.flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(store.rows.get('m-newer').lease_until);
  await workerB.enqueue({ matchId: 'm-newer', homeScore: 2, awayScore: 0 });
  assert.equal(store.rows.get('m-newer').payload.homeScore, 2);
  assert.ok(store.rows.get('m-newer').lease_until, 'yeni sonuç mevcut worker kilidini korumalı');
  const blocked = await workerB.flush();
  assert.equal(blocked.attempted, 0);
  assert.deepEqual(writes, [1]);
  releaseOldWrite();
  await oldFlush;
  assert.equal(store.rows.get('m-newer').payload.homeScore, 2, 'eski worker yeni kuyruğu silememeli');
  clock = '2026-12-20T10:01:31.000Z';
  const latest = await workerB.flush();
  assert.equal(latest.succeeded, 1);
  assert.deepEqual(writes, [1, 2]);
  assert.equal(store.rows.size, 0);
});

test('kalıcı kuyruğa kabul, flush sırasında okuma hatası olsa da başarılı kalır', async () => {
  const store = memoryStore();
  let reportedErrors = 0;
  const queue = createDurableResultQueue({
    store,
    now: () => '2026-12-20T10:00:00.000Z',
    onError: () => { reportedErrors += 1; },
    writeResult: async () => {}
  });
  const originalListDue = store.listDue;
  store.listDue = async () => { throw new Error('temporary read timeout'); };

  const accepted = await queue.persist({ matchId: 'm-persist-flush-error', homeScore: 1, awayScore: 0 });

  assert.equal(accepted, true);
  assert.equal(store.rows.size, 1);
  assert.equal(store.rows.get('m-persist-flush-error').payload.homeScore, 1);
  assert.equal(reportedErrors, 1);

  store.listDue = originalListDue;
  const retry = await queue.flush();
  assert.equal(retry.succeeded, 1);
  assert.equal(store.rows.size, 0);
});

test('kalıcı kuyruğa yazma başarısızsa persist false döner', async () => {
  const store = memoryStore();
  store.upsert = async () => { throw new Error('database unavailable'); };
  const queue = createDurableResultQueue({ store, writeResult: async () => {} });

  assert.equal(await queue.persist({ matchId: 'm-persist-enqueue-error', homeScore: 0, awayScore: 1 }), false);
});

test('kalıcı kuyruk kabulü, claim hatası sonrası da başarılı kalır ve tekrar denenir', async () => {
  const store = memoryStore();
  const originalClaim = store.claimIfUnchanged;
  let errors = 0;
  const queue = createDurableResultQueue({
    store,
    now: () => '2026-12-20T10:00:00.000Z',
    onError: () => { errors += 1; },
    writeResult: async () => {}
  });
  store.claimIfUnchanged = async () => { throw new Error('temporary claim timeout'); };

  const accepted = await queue.persist({ matchId: 'm-persist-claim-error', homeScore: 2, awayScore: 1 });

  assert.equal(accepted, true);
  assert.equal(store.rows.size, 1);
  assert.equal(errors, 1);

  store.claimIfUnchanged = originalClaim;
  const retry = await queue.flush();
  assert.equal(retry.succeeded, 1);
  assert.equal(store.rows.size, 0);
});


test('sonuç yazıldıktan sonra kuyruk onayı zaman aşarsa lease korunur ve güvenle tekrar denenir', async () => {
  const store = memoryStore();
  let clock = '2026-12-20T10:00:00.000Z';
  const originalRemove = store.removeIfUnchanged;
  let removeCalls = 0;
  let rescheduleCalls = 0;
  let writes = 0;
  const originalReschedule = store.rescheduleIfUnchanged;
  store.removeIfUnchanged = async () => {
    removeCalls += 1;
    throw new Error('acknowledgement timeout');
  };
  store.rescheduleIfUnchanged = async patch => {
    rescheduleCalls += 1;
    return originalReschedule(patch);
  };
  const queue = createDurableResultQueue({
    store,
    now: () => clock,
    onError: () => {},
    writeResult: async () => { writes += 1; }
  });

  await queue.enqueue({ matchId: 'm-ack-timeout', homeScore: 1, awayScore: 0 });
  const first = await queue.flush();

  assert.deepEqual(first, { attempted: 1, succeeded: 1, failed: 0 });
  assert.equal(writes, 1);
  assert.equal(removeCalls, 1);
  assert.equal(rescheduleCalls, 0);
  assert.ok(store.rows.get('m-ack-timeout').lease_until, 'ack timeout sonrası worker lease korunmalı');

  store.removeIfUnchanged = originalRemove;
  clock = '2026-12-20T10:01:31.000Z';
  const retry = await queue.flush();

  assert.deepEqual(retry, { attempted: 1, succeeded: 1, failed: 0 });
  assert.equal(writes, 2, 'idempotent sonuç yazımı lease sonrası güvenle tekrar edilir');
  assert.equal(store.rows.size, 0);
});


test('boş veya eşleşmeyen RPC yanıtı kalıcı kabul olarak bildirilmez', async () => {
  const store = memoryStore();
  const queue = createDurableResultQueue({ store, writeResult: async () => {} });

  store.upsert = async () => null;
  assert.equal(await queue.persist({ matchId: 'm-empty-rpc', homeScore: 1, awayScore: 0 }), false);

  store.upsert = async () => ({
    match_id: 'different-match',
    payload: { matchId: 'different-match' },
    revision: 'revision-1',
    generation: 1
  });
  assert.equal(await queue.persist({ matchId: 'm-wrong-rpc', homeScore: 1, awayScore: 0 }), false);

  store.upsert = async row => ({
    ...row,
    payload: { ...row.payload },
    revision: 'revision-2',
    generation: 2
  });
  assert.equal(await queue.persist({ matchId: 'm-valid-rpc', homeScore: 1, awayScore: 0 }), true);
});
