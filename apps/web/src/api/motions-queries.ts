import { useQueries, useQuery } from '@tanstack/react-query';
import type { MotionView } from '../types.js';
import { apiRequest } from './client.js';
import { motionKeys } from './query-keys.js';

/** §audit PERF-14: one motion view per (run, motion), shared by the stream
 * MotionRecordCard and the MotionInspector. Motions are immutable after
 * commit, so they cache for the session and never revalidate — the stream
 * re-rendering every SSE flush stays on the cache. */
const MOTION_IMMUTABLE = {
  staleTime: Infinity,
  gcTime: Infinity,
  refetchOnMount: false,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
} as const;

export function useMotion(runId: string | undefined, motionId: string | undefined) {
  return useQuery({
    queryKey: motionKeys.motion(runId ?? '', motionId ?? ''),
    queryFn: () => apiRequest<MotionView>(`/api/v2/runs/${runId}/motions/${motionId}`),
    enabled: Boolean(runId && motionId),
    ...MOTION_IMMUTABLE,
  });
}

/** Load a known motion set through the stable per-motion endpoint. The list
 * endpoint is not required because historical state and events already name
 * the motions that belong to the selected committee phase. */
export function useMotions(runId: string | undefined, motionIds: string[]) {
  return useQueries({
    queries: motionIds.map((motionId) => ({
      queryKey: motionKeys.motion(runId ?? '', motionId),
      queryFn: () => apiRequest<MotionView>(`/api/v2/runs/${runId}/motions/${motionId}`),
      enabled: Boolean(runId),
      ...MOTION_IMMUTABLE,
    })),
  });
}
