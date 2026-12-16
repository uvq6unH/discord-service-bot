import React from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import LandingPage from '../../../shared/pages/LandingPage.jsx';
import { api } from '../../../app/services/api/index.js';
import { DEFAULT_APP_ROUTE, resolveSafeReturnTo } from '../../../app/router/routeUtils.js';

export default function LoginPage() {
  const [searchParams] = useSearchParams();
  const hasOAuthError = Boolean(searchParams.get('error'));

  const { data } = useQuery({
    queryKey: ['me'],
    queryFn: () => api.me(),
    retry: false,
    staleTime: 60 * 1000,
    enabled: !hasOAuthError,
  });

  if (!hasOAuthError && data?.loggedIn) {
    const target = resolveSafeReturnTo(searchParams.get('returnTo')) || DEFAULT_APP_ROUTE;
    return <Navigate to={target} replace />;
  }

  return <LandingPage />;
}
