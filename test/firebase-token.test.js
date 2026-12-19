'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { verifyFirebaseIdToken, resetFirebaseCertificateCache } = require('../firebase-token');

const projectId = 'gol-pusula-23d36';
const now = 1_800_000_000_000;

function makeToken(privateKey, overrides = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: 'https://securetoken.google.com/' + projectId,
    sub: 'owner-uid',
    iat: Math.floor(now / 1000) - 60,
    exp: Math.floor(now / 1000) + 3600,
    auth_time: Math.floor(now / 1000) - 120,
    ...overrides
  })).toString('base64url');
  const input = header + '.' + claims;
  return input + '.' + crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
}
function certFetcher(publicKey) {
  const certificate = publicKey.export({ type: 'spki', format: 'pem' });
  return async () => ({
    ok: true,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => ({ 'test-key': certificate })
  });
}

test('accepts a correctly signed Firebase ID token for the configured project', async () => {
  resetFirebaseCertificateCache();
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const claims = await verifyFirebaseIdToken(makeToken(pair.privateKey), projectId, { fetchImpl: certFetcher(pair.publicKey), now });
  assert.equal(claims.sub, 'owner-uid');
});
test('rejects a token signed by a different private key', async () => {
  resetFirebaseCertificateCache();
  const expected = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const attacker = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(verifyFirebaseIdToken(makeToken(attacker.privateKey), projectId, { fetchImpl: certFetcher(expected.publicKey), now }), /signature/);
});
test('rejects a valid signature with the wrong Firebase audience', async () => {
  resetFirebaseCertificateCache();
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(verifyFirebaseIdToken(makeToken(pair.privateKey, { aud: 'another-project' }), projectId, { fetchImpl: certFetcher(pair.publicKey), now }), /claims/);
});
test('rejects expired Firebase ID tokens', async () => {
  resetFirebaseCertificateCache();
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(verifyFirebaseIdToken(makeToken(pair.privateKey, { exp: Math.floor(now / 1000) - 1 }), projectId, { fetchImpl: certFetcher(pair.publicKey), now }), /claims/);
});
