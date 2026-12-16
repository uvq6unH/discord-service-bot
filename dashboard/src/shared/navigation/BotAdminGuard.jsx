import React, { useEffect } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../../app/providers/AuthProvider.jsx';
import { useLanguage } from '../context/LanguageContext.jsx';
import { useNotify } from '../context/NotificationContext.jsx';
import { DEFAULT_APP_ROUTE } from '../../app/router/routeUtils.js';

export default function BotAdminGuard({ children }) {
  const { loading, isBotAdmin } = useAuth() ?? {};
  const { t } = useLanguage();
  const notify = useNotify();

  useEffect(() => {
    if (!loading && !isBotAdmin) {
      notify.warning(t('ACCESS_DENIED // BOT ADMIN CLEARANCE REQUIRED'), {
        id: 'system-access-denied',
      });
    }
  }, [loading, isBotAdmin, notify, t]);

  if (loading) {
    return null;
  }

  if (!isBotAdmin) {
    return <Navigate to={DEFAULT_APP_ROUTE} replace />;
  }

  return children;
}
