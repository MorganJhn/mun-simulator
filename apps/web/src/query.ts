import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1_500,
      refetchOnWindowFocus: true,
      retry: 1,
    },
  },
});
