import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChairCapabilities, ChairCommandView, Delegate } from '../types.js';
import { apiRequest, type ApiView } from './client.js';
import { runKeys, workspaceKeys } from './query-keys.js';

/** Chair capabilities are operator-only; the UI never infers them (§18.1). */
export function useChairCapabilities(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.chairCapabilities(runId ?? ''),
    queryFn: () => apiRequest<ChairCapabilities>(`/api/v2/runs/${runId}/chair-capabilities`, { view }),
    enabled: Boolean(runId) && view === 'operator',
    retry: 1,
  });
}

export type ChairCommandRequest = {
  command: Record<string, unknown>;
  expectedStepSeq: number;
  expectedPhase: string;
  expectedControlRevision: number;
  expectedActiveSessionId: string | null;
};

/** Chair-command submission with idempotency; invalidates capabilities after
 * acceptance (the server recomputes them from committed state). */
export function useSubmitChairCommand(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ commandId, request }: { commandId: string; request: ChairCommandRequest }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<ChairCommandView>(`/api/v2/runs/${runId}/chair-commands`, {
        method: 'POST',
        view: 'operator',
        headers: { 'Idempotency-Key': commandId },
        body: JSON.stringify(request),
      });
    },
    onSuccess: () => {
      if (!runId) return;
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.chairCapabilities(runId) });
      void queryClient.invalidateQueries({ queryKey: runKeys.run(runId) });
      void queryClient.invalidateQueries({ queryKey: ['workspace', runId] });
    },
  });
}

/** Chair actions grouped for the command sheet (ui-revamp §8.2). The grouping
 * is presentation-only; capability membership comes from the server. */
export const CHAIR_ACTION_GROUPS: Array<{ label: string; actions: string[] }> = [
  { label: 'Open session', actions: ['open_unmoderated_caucus', 'open_consultation_of_whole', 'open_draft_resolution_presentation'] },
  { label: 'Current session', actions: ['recognize_cotw_speaker', 'close_active_session'] },
  { label: 'Documents', actions: ['approve_draft_resolution', 'reject_draft_resolution'] },
  { label: 'Committee', actions: ['adjourn_committee'] },
];

export type { Delegate };
