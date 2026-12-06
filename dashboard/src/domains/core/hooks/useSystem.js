import { useQuery } from '@tanstack/react-query';
import { systemService } from '../services/system.service.js';

export function useSystem(refetchInterval = 45000, { enabled = true } = {}) {
  const { data, isLoading: loading, isError, error, refetch } = useQuery({
    queryKey: ['system-status'],
    queryFn: () => systemService.fetchSystemStatus(),
    enabled,
    retry: (failureCount, err) => (err?.status === 403 ? false : failureCount < 1),
    refetchInterval: (query) =>
      query.state.error?.status === 403 || query.state.data?.isBotAdmin === false
        ? false
        : refetchInterval,
    refetchOnWindowFocus: false,
  });

  return {
    status: data ?? null,
    loading,
    isError,
    error: error?.message ?? null,
    errorStatus: error?.status ?? null,
    refetch,
  };
}
