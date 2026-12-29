/**
 * express-session store backed by Upstash Redis REST API.
 * Extends expressSession.Store so all required methods (createSession, etc.)
 * are inherited correctly — no manual EventEmitter wiring needed.
 */

import expressSession from 'express-session';
import {
  getSecretEncryptionKeys,
  isEncryptedPayload,
  encryptStringV2,
  decryptStringWithFallback,
} from './utils/secretCrypto.js';

const SESSION_PREFIX = 'sess:';
const DEFAULT_TTL    = 7 * 24 * 60 * 60; // 7 days in seconds
const OAUTH_TOKEN_FIELDS = ['accessToken', 'refreshToken'];

export class UpstashSessionStore extends expressSession.Store {
  constructor(client, opts = {}) {
    super();
    this.client = client;
    this.ttl    = opts.ttl ?? DEFAULT_TTL;
  }

  _key(sid) { return `${SESSION_PREFIX}${sid}`; }

  _serializeSession(sid, session) {
    if (!session?.user || typeof session.user !== 'object') {
      return JSON.stringify(session);
    }

    const hasTokens = OAUTH_TOKEN_FIELDS.some(
      (field) => typeof session.user[field] === 'string' && session.user[field].length > 0
    );
    if (!hasTokens) {
      return JSON.stringify(session);
    }

    const keys = getSecretEncryptionKeys();
    if (!keys.primaryKey) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('CONFIG_ENCRYPTION_KEY is required to encrypt OAuth tokens in production.');
      }
      return JSON.stringify(session);
    }

    const aad = this._key(sid);
    const userClone = { ...session.user };
    for (const field of OAUTH_TOKEN_FIELDS) {
      const value = userClone[field];
      if (typeof value === 'string' && value.length > 0 && !isEncryptedPayload(value)) {
        userClone[field] = encryptStringV2(value, keys.primaryKey, aad);
      }
    }

    return JSON.stringify({ ...session, user: userClone });
  }

  _deserializeSession(sid, parsed) {
    if (!parsed?.user || typeof parsed.user !== 'object') {
      return parsed;
    }

    const hasEncrypted = OAUTH_TOKEN_FIELDS.some((field) => isEncryptedPayload(parsed.user[field]));
    if (!hasEncrypted) {
      return parsed;
    }

    const keys = getSecretEncryptionKeys();
    const aad = this._key(sid);
    const userClone = { ...parsed.user };

    for (const field of OAUTH_TOKEN_FIELDS) {
      const value = userClone[field];
      if (!isEncryptedPayload(value)) continue;
      const decrypted = decryptStringWithFallback(value, keys, aad);
      if (!decrypted) {
        return null;
      }
      userClone[field] = decrypted.value;
    }

    return { ...parsed, user: userClone };
  }

  get(sid, cb) {
    this.client.get(this._key(sid))
      .then((raw) => {
        if (!raw) return cb(null, null);
        let parsed;
        try { parsed = JSON.parse(raw); }
        catch (e) { return cb(e); }

        const hydrated = this._deserializeSession(sid, parsed);
        if (hydrated === null) {
          console.warn('[sessionStore] Failed to decrypt OAuth token for session; forcing re-login.');
          this.client.del(this._key(sid)).catch(() => null);
          return cb(null, null);
        }
        return cb(null, hydrated);
      })
      .catch(cb);
  }

  set(sid, session, cb) {
    const ttl = this._getTTL(session);
    let serialized;
    try {
      serialized = this._serializeSession(sid, session);
    } catch (e) {
      return cb(e);
    }
    this.client.set(this._key(sid), serialized, 'EX', ttl)
      .then(() => cb(null))
      .catch(cb);
  }

  destroy(sid, cb) {
    this.client.del(this._key(sid))
      .then(() => cb(null))
      .catch(cb);
  }

  touch(sid, session, cb) {
    const ttl = this._getTTL(session);
    this.client.expire(this._key(sid), ttl)
      .then(() => cb(null))
      .catch(cb);
  }

  _getTTL(session) {
    if (session?.cookie?.expires) {
      const ms = new Date(session.cookie.expires) - Date.now();
      if (ms > 0) return Math.ceil(ms / 1000);
    }
    return this.ttl;
  }
}
