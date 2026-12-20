'use strict';

const { randomUUID } = require('node:crypto');

function createDurableResultQueue({
  store,
  writeResult,
  onError = () => {},
  now = () => new Date().toISOString(),
  baseDelayMs = 30000,
  maxDelayMs = 300000,
  batchSize = 50
} = {}) {
  for (const method of ['upsert', 'listDue', 'removeIfUnchanged', 'rescheduleIfUnchanged']) {
    if (typeof store?.[method] !== 'function') {
      throw new TypeError('store.' + method + ' is required');
    }
  }
  if (typeof writeResult !== 'function') throw new TypeError('writeResult is required');

  const baseDelay = Math.max(0, Number(baseDelayMs) || 0);
  const maxDelay = Math.max(baseDelay, Number(maxDelayMs) || 0);
  const limit = Math.max(1, Math.min(500, Number(batchSize) || 50));
  let flushing = null;

  async function enqueue(result) {
    if (!result || result.matchId == null) return false;
    const timestamp = now();
    await store.upsert({
      match_id: String(result.matchId),
      payload: result,
      attempt_count: 0,
      next_attempt_at: timestamp,
      last_error: null,
      updated_at: timestamp,
      revision: randomUUID()
    });
    return true;
  }

  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      const due = await store.listDue(now(), limit);
      let attempted = 0;
      let succeeded = 0;
      for (const row of Array.isArray(due) ? due : []) {
        if (!row || !row.match_id || !row.revision || !row.payload) continue;
        attempted += 1;
        try {
          await writeResult(row.payload);
          await store.removeIfUnchanged(row.match_id, row.revision);
          succeeded += 1;
        } catch (error) {
          const attempts = Math.max(0, Number(row.attempt_count) || 0) + 1;
          const delay = Math.min(maxDelay, baseDelay * (2 ** Math.min(attempts - 1, 20)));
          const nextAttempt = new Date(Date.parse(now()) + delay).toISOString();
          try {
            await store.rescheduleIfUnchanged({
              match_id: row.match_id,
              revision: row.revision,
              attempt_count: attempts,
              next_attempt_at: nextAttempt,
              last_error: String(error?.message || error).slice(0, 500),
              new_updated_at: now(),
              new_revision: randomUUID()
            });
          } catch (storeError) {
            try { onError(storeError, row.payload); } catch (_) {}
          }
          try { onError(error, row.payload); } catch (_) {}
        }
      }
      return { attempted, succeeded, failed: attempted - succeeded };
    })().finally(() => { flushing = null; });
    return flushing;
  }

  return { enqueue, flush };
}

module.exports = { createDurableResultQueue };
