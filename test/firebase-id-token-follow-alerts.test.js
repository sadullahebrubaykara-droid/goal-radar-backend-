'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  firebaseProjectId, verifyFirebaseIdToken, resetFirebaseCertificateCache
} = require('../firebase-id-token');

const projectId = 'gol-pusula-23d36';
const now = 1_800_000_000_000;

function makeToken(privateKey, overrides = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: 'https://securetoken.google.com/' + projectId,
    sub: 'test-user-uid',
    iat: Math.floor(now / 1000) - 60,
    exp: Math.floor(now / 1000) + 3600,
    auth_time: Math.floor(now / 1000) - 120,
    ...overrides
  })).toString('base64url');
  const input = header + '.' + claims;
  return input + '.' + crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
}
function certFetcher(publicKey) {
  return async () => ({
    ok: true,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => ({ 'test-key': publicKey.export({ type: 'spki', format: 'pem' }) })
  });
}

test('resolves Firebase project ID from explicit setting or service-account JSON', () => {
  assert.equal(firebaseProjectId({ FIREBASE_PROJECT_ID: projectId }), projectId);
  assert.equal(firebaseProjectId({
    FIREBASE_SERVICE_ACCOUNT_JSON_BASE64: Buffer.from(JSON.stringify({ project_id: projectId })).toString('base64')
  }), projectId);
});

test('accepts a correctly signed Firebase ID token and returns its UID', async () => {
  resetFirebaseCertificateCache();
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const claims = await verifyFirebaseIdToken(makeToken(pair.privateKey), projectId, {
    fetchImpl: certFetcher(pair.publicKey), now
  });
  assert.equal(claims.sub, 'test-user-uid');
});

test('rejects forged signatures and expired tokens', async () => {
  resetFirebaseCertificateCache();
  const trusted = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const attacker = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(
    verifyFirebaseIdToken(makeToken(attacker.privateKey), projectId, {
      fetchImpl: certFetcher(trusted.publicKey), now
    }),
    /signature/
  );
  resetFirebaseCertificateCache();
  await assert.rejects(
    verifyFirebaseIdToken(makeToken(trusted.privateKey, {
      exp: Math.floor(now / 1000) - 1
    }), projectId, { fetchImpl: certFetcher(trusted.publicKey), now }),
    /claims/
  );
});
