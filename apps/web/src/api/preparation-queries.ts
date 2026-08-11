import { useMutation, useQuery } from '@tanstack/react-query';
import type { PreparationFeedPage, PreparationOverview, PreparationTask, Run } from '../types.js';
import { queryClient } from '../query.js';
import { apiRequest } from './client.js';
import { runKeys, workspaceFamily, workspaceKeys } from './query-keys.js';

export function usePreparationOverview(run: Run | undefined) {
  return useQuery({
    queryKey: workspaceKeys.preparation(run?.id ?? ''),
    queryFn: () => apiRequest<PreparationOverview>(`/api/v1/runs/${run?.id}/preparation`),
    enabled: Boolean(run?.id),
    refetchInterval: run?.phase === 'preparation' || run?.phase === 'preparation_review' ? 1_500 : false,
  });
}

export function usePreparationFeed(run: Run | undefined, delegateIds: string[]) {
  const selected = [...delegateIds].sort();
  return useQuery({
    queryKey: workspaceKeys.preparationFeed(run?.id ?? '', selected),
    queryFn: () => apiRequest<PreparationFeedPage>(`/api/v1/runs/${run?.id}/preparation/feed?delegateIds=${encodeURIComponent(selected.join(','))}&after=0&limit=300`),
    enabled: Boolean(run?.id && selected.length),
    refetchInterval: run?.phase === 'preparation' || run?.phase === 'preparation_review' ? 750 : false,
  });
}

export type PreparationCommand = {
  action: 'pause' | 'continue' | 'nudge' | 'extend_budget' | 'accept_incomplete' | 'return_for_revision' | 'approve_review';
  delegateIds?: string[];
  task?: PreparationTask;
  text?: string;
  generatedTokens?: number;
};

export function usePreparationCommand(run: Run | undefined) {
  return useMutation({
    mutationFn: (input: PreparationCommand) => {
      if (!run) throw new Error('No active run.');
      const commandId = crypto.randomUUID();
      return apiRequest<PreparationOverview>(`/api/v1/runs/${run.id}/preparation/commands`, {
        method: 'POST',
        headers: { 'Idempotency-Key': commandId },
        body: JSON.stringify({ ...input, commandId, expectedStepSeq: run.stepSeq, expectedPhase: run.phase }),
      });
    },
    onSuccess: async (data) => {
      if (!run) return;
      queryClient.setQueryData(workspaceKeys.preparation(run.id), data);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runKeys.run(run.id) }),
        queryClient.invalidateQueries({ queryKey: workspaceKeys.state(run.id) }),
        queryClient.invalidateQueries({ queryKey: workspaceFamily(run.id, 'preparation-feed') }),
      ]);
    },
  });
}
