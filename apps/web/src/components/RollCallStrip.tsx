import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Users, CheckCircle2 } from 'lucide-react';
import type { Delegate, RollCallSessionView } from '../types.js';
import { apiRequest } from '../api/client.js';
import { operatorToken } from '../lib.js';
import { workspaceKeys } from '../api/query-keys.js';
import { Button } from './ui/button.js';

export type RollCallStripProps = {
  runId: string;
  delegates: Delegate[];
  overview: RollCallSessionView | null | undefined;
  loading?: boolean;
};

function badgeFor(attendanceTypeId: string): { label: string; tone: string } {
  if (attendanceTypeId === 'present_and_voting') return { label: 'P&V', tone: 'roll-call-badge--pv' };
  if (attendanceTypeId === 'present') return { label: 'P', tone: 'roll-call-badge--present' };
  return { label: attendanceTypeId.slice(0, 3).toUpperCase(), tone: 'roll-call-badge--other' };
}

export function RollCallStrip({ runId, delegates, overview, loading }: RollCallStripProps) {
  const queryClient = useQueryClient();
  const token = operatorToken();
  const isOperator = Boolean(token);

  const responded = overview?.responses ?? [];
  const respondedById = new Map(responded.map((r) => [r.delegateId, r.attendanceTypeId] as const));
  const pendingCount = delegates.length - responded.length;
  const canClose = delegates.length > 0 && pendingCount === 0 && overview?.status === 'open';

  const closeMutation = useMutation({
    mutationFn: () => apiRequest(`/api/v1/runs/${runId}/roll-call/close`, { method: 'POST' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.rollCall(runId) });
      void queryClient.invalidateQueries({ queryKey: ['workspace', runId] });
    },
  });

  if (loading && !overview) {
    return (
      <div className="roll-call-strip roll-call-strip--loading" aria-label="Roll call">
        <span className="roll-call-strip__skeleton">Loading roll call…</span>
      </div>
    );
  }

  return (
    <section className="roll-call-strip" aria-label="Roll call" data-testid="roll-call-strip">
      <header className="roll-call-strip__header">
        <span className="roll-call-strip__icon"><Users size={14} /></span>
        <h3 className="roll-call-strip__title">Roll call</h3>
        <span className="roll-call-strip__count" title={`${responded.length} of ${delegates.length} responded`}>
          {responded.length}/{delegates.length} responded
        </span>
        {pendingCount > 0 ? (
          <span className="roll-call-strip__pending" data-testid="roll-call-pending">{pendingCount} pending</span>
        ) : (
          <span className="roll-call-strip__pending roll-call-strip__pending--done"><CheckCircle2 size={12} /> All present</span>
        )}
        {isOperator ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!canClose || closeMutation.isPending}
            onClick={() => closeMutation.mutate()}
            data-testid="roll-call-close"
            title={canClose ? 'Close roll call' : 'All delegates must respond before closing'}
            aria-label="Close roll call"
          >
            {closeMutation.isPending ? 'Closing…' : 'Close'}
          </Button>
        ) : null}
      </header>
      <div className="roll-call-strip__badges">
        {delegates.map((d) => {
          const typeId = respondedById.get(d.id);
          if (!typeId) {
            return (
              <span key={d.id} className="roll-call-badge roll-call-badge--pending" title={`${d.country} — pending`}>
                <span className="roll-call-badge__avatar" aria-hidden>{d.country.slice(0, 2).toUpperCase()}</span>
                <span className="roll-call-badge__country">{d.country}</span>
                <span className="roll-call-badge__status">pending</span>
              </span>
            );
          }
          const badge = badgeFor(typeId);
          return (
            <span key={d.id} className={`roll-call-badge ${badge.tone}`} title={`${d.country} — ${typeId}`}>
              <span className="roll-call-badge__avatar" aria-hidden>{d.country.slice(0, 2).toUpperCase()}</span>
              <span className="roll-call-badge__country">{d.country}</span>
              <span className="roll-call-badge__type">{badge.label}</span>
            </span>
          );
        })}
      </div>
      {closeMutation.isError ? <p className="roll-call-strip__error" role="alert">{(closeMutation.error as Error).message}</p> : null}
    </section>
  );
}
