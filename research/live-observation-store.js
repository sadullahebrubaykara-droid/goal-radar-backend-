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

module.exports = { persistLiveObservation };
