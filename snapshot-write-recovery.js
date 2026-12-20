'use strict';

function createBoundedRetryQueue(options = {}) {
  const maxItems = Math.max(1, Math.floor(Number(options.maxItems) || 1000));
  const pending = new Map();
  let accepted = 0;
  let updated = 0;
  let rejected = 0;
  let drained = 0;

  function enqueue(key, value) {
    const id = String(key ?? '');
    if (!id) throw new TypeError('retry queue key is required');
    if (pending.has(id)) {
      pending.set(id, value);
      updated += 1;
      return 'updated';
    }
    if (pending.size >= maxItems) {
      rejected += 1;
      return 'full';
    }
    pending.set(id, value);
    accepted += 1;
    return 'queued';
  }

  function enqueueIfAbsent(key, value) {
    const id = String(key ?? '');
    if (!id) throw new TypeError('retry queue key is required');
    if (pending.has(id)) return 'existing';
    if (pending.size >= maxItems) {
      rejected += 1;
      return 'full';
    }
    pending.set(id, value);
    accepted += 1;
    return 'queued';
  }

  function takeBatch(limit = 50) {
    const size = Math.max(1, Math.floor(Number(limit) || 1));
    const batch = [];
    for (const [key, value] of pending) {
      batch.push({ key, value });
      pending.delete(key);
      if (batch.length >= size) break;
    }
    drained += batch.length;
    return batch;
  }

  function restore(entries = []) {
    let restored = 0;
    for (const entry of entries) {
      // A failed older batch must never overwrite a newer state that was
      // re-enqueued while the batch was being persisted.
      const result = enqueueIfAbsent(entry?.key, entry?.value);
      if (result === 'queued') restored += 1;
    }
    return restored;
  }

  function stats() {
    return {
      pending: pending.size,
      capacity: maxItems,
      accepted,
      updated,
      rejected,
      drained
    };
  }

  return { enqueue, enqueueIfAbsent, takeBatch, restore, stats };
}

module.exports = { createBoundedRetryQueue };
