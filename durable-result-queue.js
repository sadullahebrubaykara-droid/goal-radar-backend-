'use strict';

const { randomUUID } = require('node:crypto');

function createDurableResultQueue({
  store,
  writeResult,
  onError = () => {},
  now = () => new Date().toISOString(),
  baseDelayMs = 30000,
  maxDelayMs = 300000,
  leaseMs = 90000,
  batchSize = 50
} = {}) {
  for (const method of ['upsert', 'listDue', 'claimIfUnchanged', 'removeIfUnchanged', 'rescheduleIfUnchanged']) {
    if (typeof store?.[method] !== 'function') {
      throw new TypeError('store.' + method + ' is required');
    }
  }
  if (typeof writeResult !== 'function') throw new TypeError('writeResult is required');

  const baseDelay = Math.max(0, Number(baseDelayMs) || 0);
  const maxDelay = Math.max(baseDelay, Number(maxDelayMs) || 0);
  const limit = Math.max(1, Math.min(500, Number(batchSize) || 50));
  const leaseDuration = Math.max(30000, Number(leaseMs) || 90000);
  let flushing = null;

  async function enqueue(result) {
    if (!result || result.matchId == null) return false;
    const timestamp = now();
    const persisted = await store.upsert({
      match_id: String(result.matchId),
      payload: result,
      attempt_count: 0,
      next_attempt_at: timestamp,
      last_error: null,
      updated_at: timestamp,
      revision: randomUUID()
    });
    // A resolved RPC is not proof of acceptance: PostgREST may return an
    // empty representation when the function did not return an inserted row.
    // Require the canonical row and generation before acknowledging durability.
    const generation = Number(persisted?.generation);
    if (!persisted ||
        String(persisted.match_id || '') !== String(result.matchId) ||
        !persisted.revision ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        persisted.payload?.matchId == null ||
        String(persisted.payload.matchId) !== String(result.matchId)) {
      return false;
    }
    return true;
  }

  async function persist(result) {
    try {
      const accepted = await enqueue(result);
      if (!accepted) return false;
    } catch (error) {
      try { onError(error, result); } catch (_) {}
      return false;
    }
    // Once enqueue resolves, the durable store owns the result. A flush/read
    // failure is retriable and must not be reported as a failed acceptance.
    try {
      await flush();
    } catch (error) {
      try { onError(error, result); } catch (_) {}
    }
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
        const claimedAt = now();
        const claimed = await store.claimIfUnchanged({
          match_id: row.match_id,
          revision: row.revision,
          due_at: claimedAt,
          lease_until: new Date(Date.parse(claimedAt) + leaseDuration).toISOString(),
          new_revision: randomUUID()
        });
        if (!claimed || !claimed.revision) continue;
        attempted += 1;
        try {
          await writeResult(claimed.payload, claimed.generation);
        } catch (error) {
          const attempts = Math.max(0, Number(claimed.attempt_count) || 0) + 1;
          const delay = Math.min(maxDelay, baseDelay * (2 ** Math.min(attempts - 1, 20)));
          const nextAttempt = new Date(Date.parse(now()) + delay).toISOString();
          try {
            await store.rescheduleIfUnchanged({
              match_id: claimed.match_id,
              revision: claimed.revision,
              attempt_count: attempts,
              next_attempt_at: nextAttempt,
              last_error: String(error?.message || error).slice(0, 500),
              new_updated_at: now(),
              new_revision: randomUUID(),
              clear_lease: true
            });
          } catch (storeError) {
            try { onError(storeError, claimed.payload); } catch (_) {}
          }
          try { onError(error, claimed.payload); } catch (_) {}
          continue;
        }

        // The result is already persisted. If queue acknowledgement fails, keep
        // the lease and let it expire; retrying the idempotent result write later
        // is safer than treating an acknowledgement timeout as a failed write.
        succeeded += 1;
        try {
          await store.removeIfUnchanged(claimed.match_id, claimed.revision);
        } catch (error) {
          try { onError(error, claimed.payload); } catch (_) {}
        }
      }
      return { attempted, succeeded, failed: attempted - succeeded };
    })().finally(() => { flushing = null; });
    return flushing;
  }

  return { enqueue, persist, flush };
}

module.exports = { createDurableResultQueue };
