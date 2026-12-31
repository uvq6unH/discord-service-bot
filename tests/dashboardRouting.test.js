import { describe, it, expect, vi, afterEach } from 'vitest';
import React from '../dashboard/node_modules/react/index.js';
import { renderToStaticMarkup } from '../dashboard/node_modules/react-dom/server.js';
import { MemoryRouter } from '../dashboard/node_modules/react-router-dom/dist/index.js';
import { QueryClient, QueryClientProvider } from '../dashboard/node_modules/@tanstack/react-query/build/modern/index.js';

import {
  DEFAULT_APP_ROUTE,
  VALID_APP_PATHS,
  normalizePathname,
  isValidAppPath,
  resolveSafeReturnTo,
  buildLoginRedirectUrl,
  resolveAppPath,
} from '../dashboard/src/app/router/routeUtils.js';
import { api } from '../dashboard/src/app/services/api/index.js';
import { AuthProvider } from '../dashboard/src/app/providers/AuthProvider.jsx';
import BotAdminGuard from '../dashboard/src/shared/navigation/BotAdminGuard.jsx';
import LoginPage from '../dashboard/src/domains/core/pages/Login.jsx';
import { LanguageProvider } from '../dashboard/src/shared/context/LanguageContext.jsx';
import { NotificationProvider } from '../dashboard/src/shared/context/NotificationContext.jsx';

describe('Dashboard Smart Routing (Option A)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('routeUtils', () => {
    it('recognizes all 15 valid guild-scoped routes and normalizes trailing slashes', () => {
      const expectedRoutes = [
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
      ];
      expect(VALID_APP_PATHS.size).toBe(15);
      for (const route of expectedRoutes) {
        expect(isValidAppPath(route)).toBe(true);
        expect(isValidAppPath(`${route}/`)).toBe(true);
      }
      expect(normalizePathname('/reminders///')).toBe('/reminders');
      expect(normalizePathname('/')).toBe('/');
      expect(normalizePathname('')).toBe('/');
    });

    it('rejects open redirects and non-app or unknown routes in resolveSafeReturnTo', () => {
      expect(resolveSafeReturnTo('//evil.com')).toBeNull();
      expect(resolveSafeReturnTo('https://evil.com/overview')).toBeNull();
      expect(resolveSafeReturnTo('/\\evil.com')).toBeNull();
      expect(resolveSafeReturnTo('javascript:alert(1)')).toBeNull();

      expect(resolveSafeReturnTo('/')).toBeNull();
      expect(resolveSafeReturnTo('/login')).toBeNull();
      expect(resolveSafeReturnTo('/terms')).toBeNull();
      expect(resolveSafeReturnTo('/privacy')).toBeNull();
      expect(resolveSafeReturnTo('/abcxyz')).toBeNull();

      expect(resolveSafeReturnTo('/reminders')).toBe('/reminders');
      expect(resolveSafeReturnTo('/reminders/')).toBe('/reminders');
      expect(resolveSafeReturnTo('/members?page=2#top')).toBe('/members?page=2#top');
    });

    it('builds login redirect URLs preserving valid deep links and omitting redundant /overview', () => {
      expect(buildLoginRedirectUrl('/reminders')).toBe('/login?returnTo=%2Freminders');
      expect(buildLoginRedirectUrl('/members', '?page=2')).toBe('/login?returnTo=%2Fmembers%3Fpage%3D2');
      expect(buildLoginRedirectUrl('/overview', '?tab=health')).toBe('/login?returnTo=%2Foverview%3Ftab%3Dhealth');
      expect(buildLoginRedirectUrl('/')).toBe('/login');
      expect(buildLoginRedirectUrl('/overview')).toBe('/login');
      expect(buildLoginRedirectUrl('/abcxyz')).toBe('/login');
    });

    it('resolves canonical app paths immediately for root, trailing slashes, and unknown URLs', () => {
      expect(resolveAppPath('/')).toBe(DEFAULT_APP_ROUTE);
      expect(resolveAppPath('/abcxyz')).toBe(DEFAULT_APP_ROUTE);
      expect(resolveAppPath('/reminders/')).toBe('/reminders');
      expect(resolveAppPath('/members/', '?page=3')).toBe('/members?page=3');
      expect(resolveAppPath('/reminders')).toBeNull();
      expect(resolveAppPath('/overview')).toBeNull();
    });
  });

  describe('api.me()', () => {
    it('returns { loggedIn: false } cleanly on 401 without throwing or redirecting', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        status: 401,
        ok: false,
        statusText: 'Unauthorized',
        json: async () => ({ loggedIn: false }),
      });

      const result = await api.me();
      expect(fetchSpy).toHaveBeenCalledWith('/auth/me');
      expect(result).toEqual({ loggedIn: false });
    });

    it('returns user payload on 200 and throws on unexpected 5xx error', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({ loggedIn: true, id: '123', username: 'Admin', isBotAdmin: true }),
      });
      await expect(api.me()).resolves.toEqual({
        loggedIn: true,
        id: '123',
        username: 'Admin',
        isBotAdmin: true,
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        status: 503,
        ok: false,
        statusText: 'Service Unavailable',
        json: async () => ({ error: 'Redis unavailable' }),
      });
      await expect(api.me()).rejects.toMatchObject({
        status: 503,
        message: 'Redis unavailable',
      });
    });
  });

  describe('BotAdminGuard', () => {
    function renderWithAuth(meData, element) {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      qc.setQueryData(['me'], meData);

      return renderToStaticMarkup(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            LanguageProvider,
            null,
            React.createElement(
              NotificationProvider,
              null,
              React.createElement(
                MemoryRouter,
                { initialEntries: ['/system'] },
                React.createElement(AuthProvider, null, element)
              )
            )
          )
        )
      );
    }

    it('renders protected children for Bot Admins', () => {
      const html = renderWithAuth(
        { loggedIn: true, id: '1', username: 'Owner', isBotAdmin: true },
        React.createElement(BotAdminGuard, null, React.createElement('div', null, 'SYSTEM_SECRET'))
      );
      expect(html).toContain('SYSTEM_SECRET');
    });

    it('redirects non-Bot-Admins away without rendering protected content', () => {
      const html = renderWithAuth(
        { loggedIn: true, id: '2', username: 'Member', isBotAdmin: false },
        React.createElement(BotAdminGuard, null, React.createElement('div', null, 'SYSTEM_SECRET'))
      );
      expect(html).not.toContain('SYSTEM_SECRET');
      expect(html).toBe('');
    });
  });

  describe('LoginPage', () => {
    function renderLogin(initialEntry, meData) {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      if (meData !== undefined) {
        qc.setQueryData(['me'], meData);
      }

      return renderToStaticMarkup(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(
            LanguageProvider,
            null,
            React.createElement(
              NotificationProvider,
              null,
              React.createElement(
                MemoryRouter,
                { initialEntries: [initialEntry] },
                React.createElement(LoginPage)
              )
            )
          )
        )
      );
    }

    it('renders LandingPage when unauthenticated', () => {
      const html = renderLogin('/login', { loggedIn: false });
      expect(html).toContain('PORTAL: READY');
    });

    it('renders LandingPage when OAuth ?error= query param is present', () => {
      const html = renderLogin('/login?error=invalid_client', { loggedIn: true });
      expect(html).toContain('PORTAL: READY');
    });

    it('redirects authenticated visitors away from /login without rendering LandingPage', () => {
      const html = renderLogin('/login?returnTo=%2Freminders', { loggedIn: true, id: '1' });
      expect(html).not.toContain('PORTAL: READY');
      expect(html).toBe('');
    });
  });
});
