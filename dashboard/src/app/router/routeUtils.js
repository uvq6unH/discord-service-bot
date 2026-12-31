export const DEFAULT_APP_ROUTE = '/overview';

export const VALID_APP_PATHS = new Set([
  '/overview',
  '/members',
  '/commands',
  '/utilities',
  '/audit-logs',
  '/economy',
  '/moderation',
  '/analytics',
  '/system',
  '/riot',
  '/esports',
  '/music',
  '/voice',
  '/reminders',
  '/birthdays',
]);

export function normalizePathname(pathname) {
  if (!pathname || typeof pathname !== 'string') {
    return '/';
  }
  const stripped = pathname.replace(/\/+$/, '');
  return stripped || '/';
}

export function isValidAppPath(pathname) {
  return VALID_APP_PATHS.has(normalizePathname(pathname));
}

export function resolveSafeReturnTo(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue) {
    return null;
  }
  if (!rawValue.startsWith('/') || rawValue.startsWith('//') || rawValue.includes('\\')) {
    return null;
  }

  try {
    const parsed = new URL(rawValue, 'http://localhost');
    if (parsed.origin !== 'http://localhost') {
      return null;
    }
    const normalized = normalizePathname(parsed.pathname);
    if (!isValidAppPath(normalized)) {
      return null;
    }
    return `${normalized}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function buildLoginRedirectUrl(pathname, search = '', hash = '') {
  const safeTarget = resolveSafeReturnTo(`${pathname ?? ''}${search ?? ''}${hash ?? ''}`);
  if (!safeTarget) {
    return '/login';
  }
  const normalized = normalizePathname(pathname);
  if (normalized === DEFAULT_APP_ROUTE && !search && !hash) {
    return '/login';
  }
  return `/login?returnTo=${encodeURIComponent(safeTarget)}`;
}

export function resolveAppPath(pathname, search = '', hash = '') {
  const normalized = normalizePathname(pathname);
  if (isValidAppPath(normalized)) {
    if (pathname !== normalized) {
      return `${normalized}${search ?? ''}${hash ?? ''}`;
    }
    return null;
  }
  return DEFAULT_APP_ROUTE;
}
