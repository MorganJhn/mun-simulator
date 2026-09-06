import { useMutation, useQuery } from '@tanstack/react-query';
import type { PreparationFeedPage, PreparationOverview, PreparationTask, Run } from '../types.js';
import { queryClient } from '../query.js';
import { apiRequest } from './client.js';
import { runKeys, workspaceFamily, workspaceKeys } from './query-keys.js';

export function usePreparationOverview<T = PreparationOverview>(run: Run | undefined, options?: { select?: (overview: PreparationOverview) => T }) {
  return useQuery({
    queryKey: workspaceKeys.preparation(run?.id ?? ''),
    queryFn: () => apiRequest<PreparationOverview>(`/api/v1/runs/${run?.id}/preparation`),
    enabled: Boolean(run?.id),
    // §perf: SSE command-accepted/completion signals invalidate this key on
    // every change; the poll is anti-entropy only (was 400ms).
    refetchInterval: run?.phase === 'preparation' || run?.phase === 'preparation_review' ? 1_000 : false,
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function usePreparationFeed<T = PreparationFeedPage>(run: Run | undefined, delegateIds: string[], options?: { select?: (page: PreparationFeedPage) => T }) {
  const selected = [...delegateIds].sort();
  const key = workspaceKeys.preparationFeed(run?.id ?? '', selected);
  return useQuery({
    queryKey: key,
    queryFn: async () => {
      const prev = queryClient.getQueryData<PreparationFeedPage>(key);
      const after = prev?.nextAfter ?? 0;
      const limit = 1000;
      const page = await apiRequest<PreparationFeedPage>(`/api/v1/runs/${run?.id}/preparation/feed?delegateIds=${encodeURIComponent(selected.join(','))}&after=${after}&limit=${limit}`);
      if (prev && after !== 0 && page.items.length) {
        const seen = new Set(prev.items.map((i) => i.id));
        const merged = [...prev.items];
        for (const item of page.items) if (!seen.has(item.id)) merged.push(item);
        return { items: merged, nextAfter: page.nextAfter ?? prev.nextAfter };
      }
      if (prev && after !== 0 && !page.items.length) return prev;
      return page;
    },
    enabled: Boolean(run?.id && selected.length),
    // §perf: the feed merges incrementally by after-cursor; 1s anti-entropy
    // (was 250ms) — SSE invalidation carries immediacy.
    refetchInterval: run?.phase === 'preparation' || run?.phase === 'preparation_review' ? 1_000 : false,
    ...(options?.select ? { select: options.select } : {}),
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
