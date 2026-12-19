'use strict';

const crypto = require('crypto');
const CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let cachedCertificates = null;
let certificatesExpireAt = 0;

function firebaseProjectId(env = process.env) {
  if (String(env.FIREBASE_PROJECT_ID || '').trim()) return String(env.FIREBASE_PROJECT_ID).trim();
  let raw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw && env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64) {
    raw = Buffer.from(String(env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64), 'base64').toString('utf8');
  }
  if (!raw) return '';
  try {
    const account = JSON.parse(raw);
    return String(account.project_id || '').trim();
  } catch {
    return '';
  }
}

async function loadCertificates(fetchImpl, now) {
  if (cachedCertificates && now < certificatesExpireAt) return cachedCertificates;
  const response = await fetchImpl(CERT_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Firebase signing certificates unavailable');
  const certificates = await response.json();
  if (!certificates || typeof certificates !== 'object' || !Object.keys(certificates).length) {
    throw new Error('Firebase signing certificates are empty');
  }
  const cacheControl = response.headers?.get?.('cache-control') || '';
  const maxAge = Number((cacheControl.match(/max-age=(\\d+)/i) || [])[1] || 3600);
  cachedCertificates = certificates;
  certificatesExpireAt = now + Math.max(60, Math.min(maxAge, 86400)) * 1000;
  return certificates;
}

async function verifyFirebaseIdToken(token, projectId, options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const now = options.now == null ? Date.now() : options.now;
  if (typeof token !== 'string' || token.length < 100 || token.length > 8192) {
    throw new Error('Invalid Firebase ID token');
  }
  if (typeof projectId !== 'string' || !projectId.trim()) {
    throw new Error('Firebase project ID is missing');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed Firebase ID token');
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Malformed Firebase ID token');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') {
    throw new Error('Unsupported Firebase ID token signature');
  }
  const certificates = await loadCertificates(fetchImpl, now);
  const certificate = certificates[header.kid];
  if (typeof certificate !== 'string') throw new Error('Unknown Firebase signing key');
  const validSignature = crypto.verify(
    'RSA-SHA256',
    Buffer.from(parts[0] + '.' + parts[1]),
    certificate,
    Buffer.from(parts[2], 'base64url')
  );
  if (!validSignature) throw new Error('Invalid Firebase ID token signature');
  const nowSeconds = Math.floor(now / 1000);
  if (claims.aud !== projectId ||
      claims.iss !== 'https://securetoken.google.com/' + projectId ||
      typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
      !Number.isFinite(claims.exp) || claims.exp <= nowSeconds ||
      !Number.isFinite(claims.iat) || claims.iat > nowSeconds + 60 ||
      !Number.isFinite(claims.auth_time) || claims.auth_time > nowSeconds + 60) {
    throw new Error('Firebase ID token claims are invalid');
  }
  return claims;
}

function resetFirebaseCertificateCache() {
  cachedCertificates = null;
  certificatesExpireAt = 0;
}

module.exports = { firebaseProjectId, verifyFirebaseIdToken, resetFirebaseCertificateCache };
