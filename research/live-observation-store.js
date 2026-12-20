'use strict';

const { buildObservationEnvelope } = require('./feature-observation');

/**
 * Persistence boundary for the append-only live observation RPC.
 * The caller supplies the authenticated RPC transport; this module does not
 * read environment variables or alter forecast execution.
 */
async function persistLiveObservation({ rpc, observationKey, observation } = {}) {
  if (typeof rpc !== 'function') {
    throw new TypeError('A Supabase RPC transport function is required.');
  }

  const envelope = buildObservationEnvelope(observationKey, observation);
  if (!envelope.available) {
    return envelope;
  }

  const rpcObservation = {
    ...envelope.revisionContent,
    capturedAt: envelope.capturedAt
  };

  const response = await rpc('insert_goal_radar_live_observation', {
    p_observation_key: envelope.observationKey,
    p_payload_hash: envelope.payloadHash,
    p_observation: rpcObservation
  });

  const row = Array.isArray(response) ? response[0] : response;
  if (!row || typeof row !== 'object' ||
      typeof row.observation_id !== 'string' ||
      !Number.isSafeInteger(Number(row.revision)) ||
      Number(row.revision) < 1 ||
      row.payload_hash !== envelope.payloadHash) {
    throw new Error('Supabase returned an invalid live observation acknowledgement.');
  }

  return {
    available: true,
    persisted: true,
    observationId: row.observation_id,
    revision: Number(row.revision),
    payloadHash: row.payload_hash,
    inserted: row.inserted === true
  };
}

/**
 * Per-process deduplicating writer. Successful hashes are cached only in
 * memory; after a restart the database RPC safely acknowledges the same hash.
 * Failed writes are never cached and therefore remain eligible for retry.
 */
function createLiveObservationWriter({ rpc, maxKeys = 5000, maxPending = 1000 } = {}) {
  if (typeof rpc !== 'function') {
    throw new TypeError('A Supabase RPC transport function is required.');
  }
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new TypeError('maxKeys must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
    throw new TypeError('maxPending must be a positive safe integer.');
  }

  const persistedHashes = new Map();
  const inFlight = new Map();
  // Bounded process-local recovery only. This is deliberately not described
  // as restart-safe; a durable spool needs independent storage and review.
  const pending = new Map();
  let rejectedPending = 0;
  let recovered = 0;
  let flushBusy = false;

  async function persist(input = {}) {
    const envelope = buildObservationEnvelope(input.observationKey, input.observation);
    if (!envelope.available) return envelope;

    if (persistedHashes.get(envelope.observationKey) === envelope.payloadHash) {
      return {
        available: true,
        persisted: false,
        skipped: true,
        reason: 'unchanged_payload',
        payloadHash: envelope.payloadHash
      };
    }

    const active = inFlight.get(envelope.observationKey);
    if (active) {
      if (active.payloadHash === envelope.payloadHash) return active.promise;
      await active.promise.catch(() => {});
      return persist(input);
    }

    const promise = persistLiveObservation({
      rpc,
      observationKey: envelope.observationKey,
      observation: input.observation
    }).then(result => {
      persistedHashes.delete(envelope.observationKey);
      persistedHashes.set(envelope.observationKey, envelope.payloadHash);
      while (persistedHashes.size > maxKeys) {
        persistedHashes.delete(persistedHashes.keys().next().value);
      }
      // A successful newer revision for this key supersedes any failed older
      // payload retained for recovery.
      pending.delete(envelope.observationKey);
      return result;
    }).catch(error => {
      if (pending.has(envelope.observationKey) || pending.size < maxPending) {
        pending.set(envelope.observationKey, {
          observationKey: envelope.observationKey,
          observation: input.observation,
          payloadHash: envelope.payloadHash
        });
      } else {
        rejectedPending += 1;
      }
      throw error;
    }).finally(() => {
      const current = inFlight.get(envelope.observationKey);
      if (current?.promise === promise) inFlight.delete(envelope.observationKey);
    });

    inFlight.set(envelope.observationKey, {
      payloadHash: envelope.payloadHash,
      promise
    });
    return promise;
  }

  async function flushPending(limit = 50) {
    if (flushBusy) return { attempted: 0, persisted: 0, failed: 0, pending: pending.size, skipped: true };
    flushBusy = true;
    const batchSize = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 50)));
    const batch = [...pending.entries()].slice(0, batchSize);
    let persisted = 0;
    let failed = 0;
    let skipped = 0;
    try {
      for (const [key, input] of batch) {
        // A fresh write for this key takes precedence over the queued payload.
        // Leave the pending item untouched until that active write settles.
        if (inFlight.has(key) || pending.get(key)?.payloadHash !== input.payloadHash) {
          skipped += 1;
          continue;
        }
        pending.delete(key);
        try {
          await persist(input);
          persisted += 1;
        } catch (_) {
          failed += 1;
        }
      }
      recovered += persisted;
      return { attempted: batch.length, persisted, failed, skipped, pending: pending.size };
    } finally {
      flushBusy = false;
    }
  }

  async function waitForIdle() {
    // Drain every write already in progress. A changed payload may enqueue its
    // successor after the previous promise settles, so re-check until empty.
    while (inFlight.size) {
      await Promise.allSettled([...inFlight.values()].map(entry => entry.promise));
    }
  }

  return {
    persist,
    flushPending,
    waitForIdle,
    get cachedKeyCount() { return persistedHashes.size; },
    get inFlightCount() { return inFlight.size; },
    get pendingCount() { return pending.size; },
    get pendingCapacity() { return maxPending; },
    get rejectedPendingCount() { return rejectedPending; },
    get recoveredCount() { return recovered; }
  };
}

module.exports = { persistLiveObservation, createLiveObservationWriter };
