'use strict';

function createResultWriteQueue({ write, onError = () => {}, onDrop = () => {}, maxPending = 500 } = {}) {
  if (typeof write !== 'function') throw new TypeError('write function is required');
  const pending = new Map();
  const inFlight = new Map();
  const limit = Math.max(1, Number(maxPending) || 500);
  let droppedCount = 0;

  async function persist(result) {
    if (!result || result.matchId == null) return false;
    const id = String(result.matchId);
    pending.delete(id);
    pending.set(id, result);
    while (pending.size > limit) {
      const [droppedId, droppedResult] = pending.entries().next().value;
      pending.delete(droppedId);
      droppedCount += 1;
      try { onDrop(droppedResult, droppedId, droppedCount); } catch (_) {}
    }

    if (inFlight.has(id)) return inFlight.get(id);
    const operation = Promise.resolve()
      .then(() => write(result))
      .then(() => {
        if (pending.get(id) === result) pending.delete(id);
        return true;
      })
      .catch(error => {
        try { onError(error, result); } catch (_) {}
        return false;
      })
      .finally(() => inFlight.delete(id));
    inFlight.set(id, operation);
    return operation;
  }

  async function flush() {
    let attempted = 0;
    let succeeded = 0;
    for (const [id, result] of [...pending.entries()]) {
      attempted += 1;
      if (inFlight.has(id)) {
        if (await inFlight.get(id)) succeeded += 1;
        continue;
      }
      if (await persist(result)) succeeded += 1;
    }
    return { attempted, succeeded, pending: pending.size };
  }

  return {
    persist,
    flush,
    getPendingCount: () => pending.size,
    getPendingIds: () => [...pending.keys()],
    getDroppedCount: () => droppedCount
  };
}

module.exports = { createResultWriteQueue };
