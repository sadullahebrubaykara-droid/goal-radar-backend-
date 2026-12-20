'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResultWriteQueue } = require('../result-write-queue');

test('başarısız maç sonucu yazımı kuyrukta kalır ve sonraki flush ile tamamlanır', async () => {
  let attempts = 0;
  const queue = createResultWriteQueue({
    write: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('temporary timeout');
    }
  });
  const result = { matchId: 'match-retry', homeScore: 2, awayScore: 1 };

  assert.equal(await queue.persist(result), false);
  assert.equal(queue.getPendingCount(), 1);
  const flushed = await queue.flush();
  assert.equal(flushed.succeeded, 1);
  assert.equal(queue.getPendingCount(), 0);
  assert.equal(attempts, 2);
});

test('aynı maçın daha yeni sonucu, eski yazım tamamlanınca kuyruktan silinmez', async () => {
  let release;
  let calls = 0;
  const queue = createResultWriteQueue({
    write: async result => {
      calls += 1;
      if (calls === 1) await new Promise(resolve => { release = resolve; });
      assert.ok(result.homeScore === 1 || result.homeScore === 2);
    }
  });
  const first = { matchId: 'same-match', homeScore: 1, awayScore: 0 };
  const second = { matchId: 'same-match', homeScore: 2, awayScore: 0 };

  const firstWrite = queue.persist(first);
  await Promise.resolve();
  const secondWrite = queue.persist(second);
  release();
  await Promise.all([firstWrite, secondWrite]);
  assert.equal(queue.getPendingCount(), 1);
  await queue.flush();
  assert.equal(queue.getPendingCount(), 0);
  assert.equal(calls, 2);
});

test('sonuç kuyruğu sınır aşımını sessiz bırakmaz ve düşen kaydı raporlar', async () => {
  const dropped = [];
  const queue = createResultWriteQueue({
    maxPending: 2,
    write: async () => { throw new Error('offline'); },
    onDrop: (result, id, count) => dropped.push({ id, count, result })
  });
  await queue.persist({ matchId: 'a' });
  await queue.persist({ matchId: 'b' });
  await queue.persist({ matchId: 'c' });
  assert.deepEqual(queue.getPendingIds(), ['b', 'c']);
  assert.equal(queue.getDroppedCount(), 1);
  assert.deepEqual(dropped.map(item => item.id), ['a']);
});
