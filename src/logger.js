/**
 * logger.js — Zero-dependency structured JSON / pretty logger with secret redaction.
 *
 * Configuration:
 *   LOG_LEVEL  = debug | info | warn | error | silent  (default: info)
 *   LOG_FORMAT = json | pretty                         (default: json in production, pretty otherwise)
 */

const LOG_LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

const SENSITIVE_KEY_PATTERN = /secret|token|password|passwd|apikey|api_key|authorization|cookie|privatekey|private_key|encryptionkey|cipher/i;
const SAFE_FLAG_KEYS = new Set([
  'riotapikeyconfigured',
  'tftapikeyconfigured',
  'riotapikeyupdated',
  'tftapikeyupdated',
]);

/**
 * Recursively redact sensitive fields and serialize Error objects safely for structured logs.
 */
export function redactLogValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
      .replace(/(Bot\s+)[A-Za-z0-9._~+/=-]{10,}/gi, '$1[REDACTED]')
      .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]')
      .replace(/RGAPI-[A-Za-z0-9-]+/gi, 'RGAPI-[REDACTED]');
  }

  if (typeof value !== 'object') return value;
  if (depth > 6) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (value instanceof Error) {
      return {
        name: value.name || 'Error',
        message: redactLogValue(value.message || String(value), depth + 1, seen),
        ...(value.code !== undefined ? { code: value.code } : {}),
        ...(value.status !== undefined ? { status: value.status } : {}),
        ...(typeof value.stack === 'string'
          ? { stack: redactLogValue(value.stack.slice(0, 1500), depth + 1, seen) }
          : {}),
      };
    }

    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => redactLogValue(item, depth + 1, seen));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lower = k.toLowerCase();
      if (!SAFE_FLAG_KEYS.has(lower) && SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactLogValue(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function resolveLogLevel(explicitLevel) {
  const raw = String(explicitLevel ?? process.env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LOG_LEVELS, raw) ? raw : 'info';
}

function resolveLogFormat(explicitFormat) {
  const raw = String(explicitFormat ?? process.env.LOG_FORMAT ?? '').trim().toLowerCase();
  if (raw === 'json' || raw === 'pretty') return raw;
  return process.env.NODE_ENV === 'production' ? 'json' : 'pretty';
}

function defaultSink(level, line) {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/**
 * Create a structured logger bound to a logical service name and base context fields.
 */
export function createLogger(service = 'app', baseFields = {}, options = {}) {
  const cleanService = String(service || 'app');
  const redactedBase = redactLogValue(baseFields && typeof baseFields === 'object' ? baseFields : {});
  const sink = typeof options.sink === 'function' ? options.sink : defaultSink;

  const emit = (level, event, fields = {}) => {
    const minLevel = resolveLogLevel(options.level);
    if (LOG_LEVELS[level] < LOG_LEVELS[minLevel]) return null;

    const format = resolveLogFormat(options.format);
    const safeFields = fields && typeof fields === 'object' ? redactLogValue(fields) : { detail: redactLogValue(fields) };
    const entry = {
      ts: new Date().toISOString(),
      level,
      service: cleanService,
      event: String(event || 'log'),
      ...redactedBase,
      ...safeFields,
    };

    const output = format === 'json'
      ? JSON.stringify(entry)
      : `[${entry.service}:${entry.level}] ${entry.event}${Object.keys(safeFields).length || Object.keys(redactedBase).length ? ` ${JSON.stringify({ ...redactedBase, ...safeFields })}` : ''}`;

    sink(level, output, entry);
    return entry;
  };

  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    child: (extraFields = {}) =>
      createLogger(cleanService, { ...redactedBase, ...(extraFields || {}) }, options),
  };
}
