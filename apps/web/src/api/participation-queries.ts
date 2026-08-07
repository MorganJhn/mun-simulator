import { useQuery } from '@tanstack/react-query';
import type { Delegate, ResolutionStep } from '../types.js';
import { apiRequest, type ApiView } from './client.js';
import { workspaceKeys } from './query-keys.js';
import { formKindForAction, type ParticipationItemVm } from '../view-models/participation.js';

export type ControllerAssignmentView = {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: 'agent' | 'human' | 'assisted';
  principalId: string | null;
  agentProfileId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
};

/** Durable participation window (remediation §8): the corrected backend
 * exposes windows over `/opportunities` with authoritative per-window
 * revision, required + received delegates, and lifecycle status. */
export type ParticipationWindowView = {
  id: string;
  runId: string;
  kind: 'motion_intent' | 'procedural_vote' | 'floor_request' | 'recognized_speech' | 'substream_room_turn' | 'document_action' | 'presentation_question' | 'presentation_answer';
  phase: string;
  sessionId: string | null;
  settlementPolicy: 'all_required' | 'deadline' | 'chair_closes';
  status: ParticipationItemVm['status'];
  revision: number;
  requiredDelegateIds: string[];
  receivedDelegateIds: string[];
  openedStepId: string;
  closedStepId: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Controller assignments (operator-only; Public View never requests them). */
export function useControllerAssignments(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.controllers(runId ?? ''),
    queryFn: () => apiRequest<ControllerAssignmentView[]>(`/api/v2/runs/${runId}/controllers`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

/** Participation inbox (ui-revamp §18.3). Binds the corrected backend's
 * participation windows (`GET /opportunities`); one item per required
 * delegate, mapped from the committed window facts. `steps` resolves the
 * window's opening step id to a displayable step sequence. */
export function useParticipation(runId: string | undefined, view: ApiView, steps: ResolutionStep[]): { items: ParticipationItemVm[]; loading: boolean } {
  const controllers = useControllerAssignments(runId, view);
  const windows = useQuery({
    queryKey: workspaceKeys.opportunities(runId ?? '', '*'),
    queryFn: () => apiRequest<ParticipationWindowView[]>(`/api/v2/runs/${runId}/opportunities`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
  if (view !== 'operator' || !windows.data) {
    return { items: [], loading: windows.isLoading || controllers.isLoading };
  }
  const items: ParticipationItemVm[] = [];
  for (const window of windows.data) {
    const openedStep = steps.find((step) => step.id === window.openedStepId)?.stepSeq;
    for (const delegateId of window.requiredDelegateIds) {
      const assignment = controllers.data?.find((item) => item.delegateId === delegateId && item.status === 'active');
      const controllerType = assignment?.controllerType === 'human' || assignment?.controllerType === 'assisted' ? assignment.controllerType : undefined;
      items.push({
        id: window.id,
        delegateId,
        actionKind: window.kind,
        controllerType,
        status: window.status,
        revision: window.revision,
        openedStep: openedStep ?? 0,
        openedStepId: window.openedStepId,
        required: window.settlementPolicy === 'all_required',
        form: { kind: formKindForAction(window.kind), fields: [] },
      });
    }
  }
  return { items, loading: windows.isLoading || controllers.isLoading };
}

/** Delegate-action opportunities for one delegate — derived from the same
 * committed participation windows (the backend exposes windows run-wide,
 * not per delegate). */
export function useDelegateOpportunities(runId: string | undefined, delegateId: string | undefined, view: ApiView) {
  const windows = useQuery({
    queryKey: workspaceKeys.opportunities(runId ?? '', '*'),
    queryFn: () => apiRequest<ParticipationWindowView[]>(`/api/v2/runs/${runId}/opportunities`, { view }),
    enabled: Boolean(runId && delegateId) && view === 'operator',
    retry: false,
  });
  const rows = windows.data ?? [];
  return {
    ...windows,
    data: rows.filter((window) => window.requiredDelegateIds.includes(delegateId ?? '')),
  };
}

/** Granted delegate options (ui-revamp §15.3). Controller assignments are
 * operator-visible; delegate principals hold server-side grants the UI has
 * no token for. The observe-only adapter keeps the roster selectable for
 * operator representation without inventing permissions. */
export function useGrantOptions(runId: string | undefined, delegates: Delegate[], view: ApiView): DelegateGrantOption[] {
  const controllers = useControllerAssignments(runId, view);
  if (view !== 'operator') return [];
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
