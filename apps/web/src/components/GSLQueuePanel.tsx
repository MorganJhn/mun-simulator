import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ListOrdered, Check, X, Mic } from 'lucide-react';
import type { GslQueueView } from '../types.js';
import { apiRequest } from '../api/client.js';
import { operatorToken } from '../lib.js';
import { workspaceKeys } from '../api/query-keys.js';
import { Button } from './ui/button.js';

export type GSLQueuePanelProps = {
  runId: string;
  queue: GslQueueView | null | undefined;
  loading?: boolean;
};

export function GSLQueuePanel({ runId, queue, loading }: GSLQueuePanelProps) {
  const queryClient = useQueryClient();
  const token = operatorToken();
  const isOperator = Boolean(token);

  const entries = queue?.entries ?? [];
  const spokenCount = queue?.spokenCount ?? 0;
  const threshold = queue?.threshold ?? 0;

  const approveMutation = useMutation({
    mutationFn: (vars: { delegateId: string; position: number }) =>
      apiRequest(`/api/v1/runs/${runId}/gsl/approve`, {
        method: 'POST',
        body: JSON.stringify({ delegate_id: vars.delegateId, position: vars.position }),
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: workspaceKeys.gsl(runId) }),
  });

  const removeMutation = useMutation({
    mutationFn: (delegateId: string) =>
      apiRequest(`/api/v1/runs/${runId}/gsl/remove`, {
        method: 'POST',
        body: JSON.stringify({ delegate_id: delegateId }),
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: workspaceKeys.gsl(runId) }),
  });

  if (loading && !queue) {
    return (
      <div className="gsl-queue-panel gsl-queue-panel--loading" aria-label="General Speakers List">
        <span>Loading GSL…</span>
      </div>
    );
  }

  if (!queue || entries.length === 0) {
    return (
      <section className="gsl-queue-panel gsl-queue-panel--empty" aria-label="General Speakers List" data-testid="gsl-panel">
        <header className="gsl-queue-panel__header">
          <span className="gsl-queue-panel__icon"><ListOrdered size={14} /></span>
          <h3 className="gsl-queue-panel__title">General Speaker&apos;s List</h3>
          {threshold > 0 ? <span className="gsl-queue-panel__threshold" data-testid="gsl-threshold">{spokenCount}/{threshold} speakers</span> : null}
        </header>
        <p className="gsl-queue-panel__empty">No speakers in the queue. Delegates may request the floor.</p>
      </section>
    );
  }

  // approved entries have position, pending don't; sort: approved by position, then pending by createdAt
  const ordered = [...entries].sort((a, b) => {
    if (a.position !== null && b.position !== null) return a.position - b.position;
    if (a.position !== null) return -1;
    if (b.position !== null) return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });

  return (
    <section className="gsl-queue-panel" aria-label="General Speakers List" data-testid="gsl-panel">
      <header className="gsl-queue-panel__header">
        <span className="gsl-queue-panel__icon"><ListOrdered size={14} /></span>
        <h3 className="gsl-queue-panel__title">General Speaker&apos;s List</h3>
        <span className="gsl-queue-panel__threshold" data-testid="gsl-threshold">
          <Mic size={12} /> {spokenCount}/{threshold} {threshold === 1 ? 'speaker' : 'speakers'}
        </span>
        <progress className="gsl-queue-panel__progress" value={spokenCount} max={Math.max(1, threshold)} aria-label={`${spokenCount} of ${threshold} threshold`} />
      </header>

      <ol className="gsl-queue-panel__list">
        {ordered.map((e) => (
          <li key={e.id} className={`gsl-entry gsl-entry--${e.status}`} data-testid="gsl-entry">
            <span className="gsl-entry__position">{e.position ?? '—'}</span>
            <span className="gsl-entry__country" title={e.delegateId}>{e.country}</span>
            <span className="gsl-entry__status">{e.status}</span>
            <span className="gsl-entry__actions">
              {isOperator && e.status === 'pending' ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const nextPos = ordered.filter((x) => x.status === 'approved' || x.status === 'spoken').length + 1;
                      approveMutation.mutate({ delegateId: e.delegateId, position: nextPos });
                    }}
                    disabled={approveMutation.isPending}
                    data-testid={`gsl-approve-${e.delegateId}`}
                    aria-label={`Approve ${e.country}`}
                  >
                    <Check size={12} /> Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => removeMutation.mutate(e.delegateId)}
                    disabled={removeMutation.isPending}
                    data-testid={`gsl-remove-${e.delegateId}`}
                    aria-label={`Remove ${e.country}`}
                  >
                    <X size={12} /> Remove
                  </Button>
                </>
              ) : null}
              {isOperator && e.status === 'approved' ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => removeMutation.mutate(e.delegateId)}
                  disabled={removeMutation.isPending}
                  data-testid={`gsl-remove-${e.delegateId}`}
                  aria-label={`Remove ${e.country}`}
                >
                  <X size={12} /> Remove
                </Button>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
      {(approveMutation.isError || removeMutation.isError) ? (
        <p className="gsl-queue-panel__error" role="alert">
          {(approveMutation.error as Error | null)?.message ?? (removeMutation.error as Error).message}
        </p>
      ) : null}
    </section>
  );
}
