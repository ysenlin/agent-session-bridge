import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_PAIR_MAX_ATTEMPTS = 5;
export const DEFAULT_CLOCK_SKEW_MS = 60 * 1000;
const HEX_64 = /^[0-9a-f]{64}$/i;
const PEER_ID = /^peer-[0-9a-f]{16}$/;
const NONCE = /^[0-9a-f]{16,64}$/i;

export class GatewayAuthError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function defaultGatewayStateDir() {
  return process.env.AGENT_SESSION_GATEWAY_DIR?.trim() || join(homedir(), '.local', 'state', 'agent-session', 'gateway');
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function hmacHex(secret, payload) {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function signaturePayload({ timestamp, nonce, method, path, body }) {
  return `${timestamp}.${nonce}.${method.toUpperCase()}.${path}.${sha256Hex(body)}`;
}

export function signRequest({ peerId, secret, method, path, body = '', now = Date.now(), nonce = randomBytes(16).toString('hex') }) {
  const timestamp = String(now);
  const signature = hmacHex(secret, signaturePayload({ timestamp, nonce, method, path, body }));
  return {
    'x-agent-peer-id': peerId,
    'x-agent-timestamp': timestamp,
    'x-agent-nonce': nonce,
    'x-agent-signature': signature,
  };
}

export class PairingManager {
  constructor({ ttlMs = DEFAULT_PAIR_TTL_MS, maxAttempts = DEFAULT_PAIR_MAX_ATTEMPTS, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.now = now;
    this.active = null;
  }

  issue() {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const digest = hmacHex(salt, code);
    const expiresAt = this.now() + this.ttlMs;
    this.active = { salt, digest, expiresAt, attempts: 0 };
    return { code, expires_at: new Date(expiresAt).toISOString(), ttl_ms: this.ttlMs, max_attempts: this.maxAttempts };
  }

  isActive() {
    if (!this.active) return false;
    if (this.now() > this.active.expiresAt) {
      this.active = null;
      return false;
    }
    return true;
  }

  exchange(code, label = '') {
    if (!this.active) throw new GatewayAuthError('PAIRING_INACTIVE', 'Pairing mode is not active on this gateway.', 403);
    if (this.now() > this.active.expiresAt) {
      this.active = null;
      throw new GatewayAuthError('PAIRING_EXPIRED', 'Pairing code has expired. Issue a new code on the target gateway.', 403);
    }
    if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
      this.active.attempts += 1;
      if (this.active.attempts >= this.maxAttempts) {
        this.active = null;
        throw new GatewayAuthError('PAIRING_LOCKED', 'Pairing code locked after too many invalid attempts.', 429);
      }
      throw new GatewayAuthError('INVALID_PAIRING_CODE', 'Pairing code is invalid.', 401);
    }
    const candidate = hmacHex(this.active.salt, code.trim());
    if (!constantTimeEqualHex(candidate, this.active.digest)) {
      this.active.attempts += 1;
      if (this.active.attempts >= this.maxAttempts) {
        this.active = null;
        throw new GatewayAuthError('PAIRING_LOCKED', 'Pairing code locked after too many invalid attempts.', 429);
      }
      throw new GatewayAuthError('INVALID_PAIRING_CODE', 'Pairing code is invalid.', 401);
    }
    // Single-use: immediately consume the active pairing code upon match.
    this.active = null;
    const safeLabel = typeof label === 'string' ? label.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) : '';
    const peerId = `peer-${randomBytes(8).toString('hex')}`;
    const secret = randomBytes(32).toString('hex');
    return {
      peer_id: peerId,
      secret,
      label: safeLabel || peerId,
      created_at: new Date(this.now()).toISOString(),
    };
  }
}

export class NonceWindow {
  constructor({ windowMs = DEFAULT_CLOCK_SKEW_MS, now = () => Date.now() } = {}) {
    this.windowMs = windowMs;
    this.now = now;
    this.seen = new Map();
  }

  prune(current) {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt <= current) this.seen.delete(key);
    }
  }

  consume(peerId, nonce) {
    const current = this.now();
    this.prune(current);
    const key = `${peerId}:${nonce}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, current + this.windowMs * 2);
    return true;
  }
}

export function verifySignedRequest({ headers, method, path, body = '', lookupPeer, nonces, windowMs = DEFAULT_CLOCK_SKEW_MS, now = () => Date.now() }) {
  const peerId = headers['x-agent-peer-id'];
  const timestamp = headers['x-agent-timestamp'];
  const nonce = headers['x-agent-nonce'];
  const signature = headers['x-agent-signature'];

  if (typeof peerId !== 'string' || !PEER_ID.test(peerId) ||
      typeof timestamp !== 'string' || !/^\d{10,16}$/.test(timestamp) ||
      typeof nonce !== 'string' || !NONCE.test(nonce) ||
      typeof signature !== 'string' || !HEX_64.test(signature)) {
    throw new GatewayAuthError('AUTH_REQUIRED', 'Missing or malformed gateway authentication headers.', 401);
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now() - ts) > windowMs) {
    throw new GatewayAuthError('AUTH_EXPIRED', 'Request timestamp is outside the allowed clock skew window.', 401);
  }
  const peer = lookupPeer(peerId);
  if (!peer || typeof peer.secret !== 'string' || !HEX_64.test(peer.secret)) {
    throw new GatewayAuthError('AUTH_FAILED', 'Unknown or revoked peer.', 401);
  }
  const expected = hmacHex(peer.secret, signaturePayload({ timestamp, nonce, method, path, body }));
  if (!constantTimeEqualHex(signature.toLowerCase(), expected)) {
    throw new GatewayAuthError('AUTH_FAILED', 'Invalid request signature.', 401);
  }
  if (nonces && !nonces.consume(peerId, nonce.toLowerCase())) {
    throw new GatewayAuthError('REPLAY_DETECTED', 'Request nonce has already been used.', 401);
  }
  return peer;
}

export async function readSecureJson(filePath, fallback = {}) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw new GatewayAuthError('STORE_CORRUPT', 'Gateway credential store could not be read.', 500);
  }
}

export async function writeSecureJson(filePath, data) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { await chmod(dir, 0o700); } catch {}
  }
  await writeFile(filePath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { await chmod(filePath, 0o600); } catch {}
  }
}
