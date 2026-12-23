import crypto from 'node:crypto';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createCsrfProtection() {
  function ensureToken(req) {
    if (!req.session) return null;
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString('base64url');
    }
    return req.session.csrfToken;
  }

  function issueToken(req, res) {
    const token = ensureToken(req);
    if (!token) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.json({ csrfToken: token });
  }

  function validate(req, res, next) {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    if (!req.baseUrl && req.path.startsWith('/auth/') && req.path !== '/auth/logout') {
      next();
      return;
    }

    // Passive read only — never call ensureToken() here or unauthenticated POSTs
    // will allocate 7-day sess:* keys in Redis on every 403 response.
    const expected = req.session?.csrfToken;
    const provided = req.get('x-csrf-token') ?? req.body?.csrfToken;
    if (!expected || typeof provided !== 'string') {
      res.status(403).json({ error: 'Invalid or missing CSRF token.' });
      return;
    }

    const expectedBuf = Buffer.from(expected);
    const providedBuf = Buffer.from(provided);
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      res.status(403).json({ error: 'Invalid or missing CSRF token.' });
      return;
    }
    next();
  }

  return { issueToken, validate, ensureToken };
}
