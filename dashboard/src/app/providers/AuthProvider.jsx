import React, { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../services/api/index.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const { data, isLoading: loading, isError } = useQuery({
    queryKey: ['me'],
    queryFn: () => api.me(),
    retry: false,
    staleTime: 5 * 60 * 1000, // 5 minutes cache
  });

  const authenticatedUser = data?.loggedIn ? data : null;

  return (
    <AuthContext.Provider value={{ user: authenticatedUser, loading, isError, isBotAdmin: Boolean(authenticatedUser?.isBotAdmin) }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
