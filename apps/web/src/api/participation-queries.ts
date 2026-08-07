import { useQuery } from '@tanstack/react-query';
import type { Delegate } from '../types.js';
import { apiRequest, type ApiView } from './client.js';
import { workspaceKeys } from './query-keys.js';
import type { ParticipationItemVm } from '../view-models/participation.js';

export type ControllerAssignmentView = {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: 'agent' | 'human' | 'assisted';
  principalId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
};

/** Controller assignments (operator-only; Public View never requests them). */
export function useControllerAssignments(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.controllers(runId ?? ''),
    queryFn: () => apiRequest<ControllerAssignmentView[]>(`/api/v2/runs/${runId}/controllers`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

/** Participation inbox (ui-revamp §18.3). The corrected backend exposes
 * durable participation windows; until the remediation rebase, this adapter
 * returns an empty inbox and the UI renders the empty state. [REMEDIATION]
 * revision-instruction.md §8: bind to the participation-windows endpoint. */
export function useParticipation(runId: string | undefined, view: ApiView): { items: ParticipationItemVm[]; loading: boolean } {
  const controllers = useControllerAssignments(runId, view);
  // [REMEDIATION] Replace with a real query on participation windows when the
  // corrected backend exposes them (revision-instruction.md §8.2). The empty
  // inbox keeps the surface present without inventing server authority.
  return { items: [], loading: controllers.isLoading };
}

/** DelegateActionOpportunity view — the corrected backend exposes these per
 * delegate; kept behind the adapter for the remediation rebase. */
export type DelegateOpportunityView = {
  id: string;
  runId: string;
  windowId: string;
  delegateId: string;
  actionKind: string;
  status: 'open' | 'submitted' | 'declined' | 'expired' | 'cancelled' | 'consumed';
  contextSnapshotId: string;
  revision: number;
};

export function useDelegateOpportunities(runId: string | undefined, delegateId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.opportunities(runId ?? '', delegateId ?? ''),
    queryFn: () => apiRequest<DelegateOpportunityView[]>(`/api/v2/runs/${runId}/delegates/${delegateId}/opportunities`, { view }),
    enabled: Boolean(runId && delegateId) && view === 'operator',
    retry: false,
  });
}

/** Granted delegate options (ui-revamp §15.3). Until the corrected endpoint
 * exists, the adapter returns the roster as observe-only options and marks
 * them non-authoritative — never a grant. [REMEDIATION] revision-instruction.md
 * §5.2: replace with server-authorized DelegateGrantOption[]. */
export function useGrantOptions(runId: string | undefined, delegates: Delegate[], view: ApiView): DelegateGrantOption[] {
  const controllers = useControllerAssignments(runId, view);
  if (view !== 'operator') return [];
  // Observe-only adapter: every roster delegate appears as a selectable
  // representation with no permissions. The remediation binds real grants.
  return delegates.map((delegate) => {
    const assignment = controllers.data?.find((item) => item.delegateId === delegate.id && item.status === 'active');
    return {
      delegateId: delegate.id,
      country: delegate.country,
      permissions: [],
      assignmentId: assignment?.id,
      controllerType: assignment?.controllerType,
    };
  });
}

export type DelegateGrantOption = {
  delegateId: string;
  country: string;
  permissions: string[];
  assignmentId?: string | undefined;
  controllerType?: 'agent' | 'human' | 'assisted' | undefined;
};
