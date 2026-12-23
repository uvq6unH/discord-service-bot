import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App.jsx';
import Login from './domains/core/pages/Login.jsx';
import TermsPage from './shared/pages/TermsPage.jsx';
import PrivacyPage from './shared/pages/PrivacyPage.jsx';
import { AuthProvider } from './app/providers/AuthProvider.jsx';
import { GuildProvider } from './app/providers/GuildProvider.jsx';
import { LanguageProvider } from './shared/context/LanguageContext.jsx';
import { NotificationProvider } from './shared/context/NotificationContext.jsx';
import ErrorBoundary from './shared/primitives/ErrorBoundary.jsx';
import './design/index.css';

import { getQueryClient } from './app/services/queryClient.js';

// Guarded auto-reload on Vite dynamic import chunk 404 (max once per 60s to prevent reload loops)
window.addEventListener('vite:preloadError', (event) => {
  try {
    const key = 'vite_preload_reload_at';
    const last = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - last < 60_000) {
      console.error('[Vite] Repeated chunk preload failure; skipping reload to avoid loop.', event);
      return;
    }
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return;
  }
  console.warn('[Vite] Dynamic import chunk failed to load (new deployment detected). Reloading page...', event);
  window.location.reload();
});

const queryClient = getQueryClient();

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <NotificationProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/login" element={<Login />} />
              <Route path="/terms" element={<TermsPage />} />
              <Route path="/privacy" element={<PrivacyPage />} />
              <Route path="/*" element={
                <ErrorBoundary>
                  <AuthProvider>
                    <GuildProvider>
                      <App />
                    </GuildProvider>
                  </AuthProvider>
                </ErrorBoundary>
              } />
            </Routes>
          </BrowserRouter>
        </NotificationProvider>
      </LanguageProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
