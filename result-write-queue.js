'use strict';

function createResultWriteQueue({
  write,
  onError = () => {},
  onDrop = () => {},
  maxPending = 500,
  baseDelayMs = 30000,
  maxDelayMs = 300000,
  now = () => Date.now()
} = {}) {
  if (typeof write !== 'function') throw new TypeError('write function is required');
  const pending = new Map();
  const inFlight = new Map();
  const retryState = new Map();
  const limit = Math.max(1, Number(maxPending) || 500);
  const baseDelay = Math.max(0, Number(baseDelayMs) || 0);
  const maxDelay = Math.max(baseDelay, Number(maxDelayMs) || 0);
  let droppedCount = 0;

  function reportDrop(result, id) {
    droppedCount += 1;
    retryState.delete(id);
    try { onDrop(result, id, droppedCount); } catch (_) {}
  }

  function enforceLimit(preferredId) {
    while (pending.size > limit) {
      const candidate = [...pending.keys()].find(id => !inFlight.has(id) && id !== preferredId);
      if (candidate == null) {
        const preferred = pending.get(preferredId);
        if (preferredId != null && !inFlight.has(preferredId)) {
          pending.delete(preferredId);
          reportDrop(preferred, preferredId);
        }
        break;
      }
      const dropped = pending.get(candidate);
      pending.delete(candidate);
      reportDrop(dropped, candidate);
    }
  }

  async function writePending(id, result) {
    if (inFlight.has(id)) return inFlight.get(id);
    const operation = Promise.resolve()
      .then(() => write(result))
      .then(() => {
        if (pending.get(id) === result) {
          pending.delete(id);
          retryState.delete(id);
        }
        return true;
      })
      .catch(error => {
        if (pending.get(id) === result) {
          const previous = retryState.get(id) || { failures: 0, retryAt: 0 };
          const failures = previous.failures + 1;
          const delay = Math.min(maxDelay, baseDelay * (2 ** Math.min(failures - 1, 20)));
          retryState.set(id, { failures, retryAt: now() + delay });
        }
        try { onError(error, result); } catch (_) {}
        return false;
      })
      .finally(() => inFlight.delete(id));
    inFlight.set(id, operation);
    enforceLimit(id);
    return operation;
  }

  async function persist(result) {
    if (!result || result.matchId == null) return false;
    const id = String(result.matchId);
    pending.delete(id);
    pending.set(id, result);
    retryState.delete(id);
    return writePending(id, result);
  }

  async function flush() {
    let attempted = 0;
    let succeeded = 0;
    const timestamp = now();
    for (const [id, result] of [...pending.entries()]) {
      if (inFlight.has(id)) continue;
      const state = retryState.get(id);
      if (state && state.retryAt > timestamp) continue;
      attempted += 1;
      if (await writePending(id, result)) succeeded += 1;
    }
    return { attempted, succeeded, pending: pending.size };
  }

  return {
    persist,
    flush,
    getPendingCount: () => pending.size,
    getPendingIds: () => [...pending.keys()],
    getDroppedCount: () => droppedCount,
    getRetryState: id => {
      const state = retryState.get(String(id));
      return state ? { ...state } : null;
    }
  };
}

module.exports = { createResultWriteQueue };
