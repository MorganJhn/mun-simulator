import { useQuery } from '@tanstack/react-query';
import type { MotionView } from '../types.js';
import { apiRequest } from './client.js';
import { motionKeys } from './query-keys.js';

/** §audit PERF-14: one motion view per (run, motion), shared by the stream
 * MotionRecordCard and the MotionInspector. Motions are immutable after
 * commit, so a generous staleTime keeps repeat renders (e.g. the stream
 * re-rendering every SSE flush) on the cache. */
export function useMotion(runId: string | undefined, motionId: string | undefined) {
  return useQuery({
    queryKey: motionKeys.motion(runId ?? '', motionId ?? ''),
    queryFn: () => apiRequest<MotionView>(`/api/v2/runs/${runId}/motions/${motionId}`),
    enabled: Boolean(runId && motionId),
    staleTime: 60_000,
  });
}
