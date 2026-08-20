import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Delegate } from '../types.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';
import {
  buildParticipationItems,
  type ControllerAssignmentView,
  type ParticipationItemVm,
  type ParticipationWindowView,
} from '../view-models/participation.js';

export type { ControllerAssignmentView, ParticipationWindowView };

export type OperatorGuidanceView = {
  id: string;
  delegateId: string;
  text: string;
  createdAt: string;
};

export type DirectNoteView = {
  id: string;
  run_id: string;
  context_kind: string;
  context_id: string | null;
  sender_delegate_id: string;
  recipient_kind: string;
  recipient_json: string;
  subject: string | null;
  text: string;
  author_controller_type: 'agent' | 'human' | 'assisted' | string;
  author_invocation_id: string | null;
  committed_step_id: string;
  created_at: string;
};

export function useDirectNotes(runId: string | undefined, delegateId?: string) {
  return useQuery({
    queryKey: workspaceKeys.notes(runId ?? '', delegateId),
    queryFn: () => apiRequest<DirectNoteView[]>(`/api/v2/runs/${runId}/notes${delegateId ? `?delegateId=${encodeURIComponent(delegateId)}` : ''}`),
    enabled: Boolean(runId),
    staleTime: 10_000,
    refetchInterval: 2_000,
  });
}

export function useSendDirectNote(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ senderDelegateId, recipientDelegateId, subject, text }: { senderDelegateId: string; recipientDelegateId: string; subject?: string; text: string }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<DirectNoteView>(`/api/v2/runs/${runId}/notes`, {
        method: 'POST',
        body: JSON.stringify({ senderDelegateId, recipientKind: 'delegate', recipientJson: JSON.stringify({ delegateId: recipientDelegateId }), ...(subject?.trim() ? { subject: subject.trim() } : {}), text }),
      });
    },
    onSuccess: () => {
      if (runId) void queryClient.invalidateQueries({ queryKey: workspaceKeys.notes(runId) });
    },
  });
}

/** Controller assignments — operator console data (C14); the server
 * authorizes the request principal. */
export function useControllerAssignments(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.controllers(runId ?? ''),
    queryFn: () => apiRequest<ControllerAssignmentView[]>(`/api/v2/runs/${runId}/controllers`),
    enabled: Boolean(runId),
  });
}

/** §audit CTRL-01 (§11): atomic controller transition (POST
 * /delegates/:delegateId/controller). Invalidates the assignment list and
 * the workspace after acceptance. */
export function useChangeController(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ delegateId, controllerType, expectedStepSeq, principalId }: { delegateId: string; controllerType: 'agent' | 'human' | 'assisted'; expectedStepSeq: number; principalId?: string | undefined }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<{ changed: boolean; assignment: ControllerAssignmentView | null }>(`/api/v2/runs/${runId}/delegates/${delegateId}/controller`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ controllerType, expectedStepSeq, ...(principalId ? { principalId } : {}) }),
      });
    },
    onSuccess: () => {
      if (!runId) return;
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.controllers(runId) });
      void queryClient.invalidateQueries({ queryKey: ['workspace', runId] });
    },
  });
}

export function useOperatorGuidance(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.guidance(runId ?? ''),
    queryFn: () => apiRequest<OperatorGuidanceView[]>(`/api/v2/runs/${runId}/guidance`),
    enabled: Boolean(runId),
    refetchInterval: 2_000,
  });
}

export function useSendOperatorGuidance(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ delegateId, text }: { delegateId: string; text: string }) => {
      if (!runId) throw new Error('No run selected.');
      const commandId = `guidance_${crypto.randomUUID()}`;
      return apiRequest<OperatorGuidanceView>(`/api/v2/runs/${runId}/delegates/${delegateId}/guidance`, {
        method: 'POST',
        headers: { 'Idempotency-Key': commandId },
        body: JSON.stringify({ text }),
      });
    },
    onSuccess: () => {
      if (runId) void queryClient.invalidateQueries({ queryKey: workspaceKeys.guidance(runId) });
    },
  });
}

/** §audit CTRL-03 (§13): the generic human-action submission mutation
 * (POST /opportunities/:opportunityId/submissions). Payloads are domain
 * form outputs; the server validates the window revision/step/phase/session
 * expectations and the operator impersonates through the active assignment.
 * A validated submission resumes a paused run. */
export function useSubmitParticipation(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ commandId, opportunityId, delegateId, actionType, payload, expectedStepSeq, expectedPhase, expectedSessionId, expectedOpportunityRevision, expectedContextVersion }: {
      commandId: string;
      opportunityId: string;
      delegateId: string;
      actionType: string;
      payload: Record<string, unknown>;
      expectedStepSeq: number;
      expectedPhase: string;
      expectedSessionId: string | null;
      expectedOpportunityRevision: number;
      expectedContextVersion: number;
    }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<{ status: string; commandId?: string }>(`/api/v2/runs/${runId}/opportunities/${opportunityId}/submissions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': commandId },
        body: JSON.stringify({ delegateId, actionType, payload, expectedStepSeq, expectedPhase, expectedSessionId, expectedOpportunityRevision, expectedContextVersion }),
      });
    },
    onSuccess: () => {
      if (!runId) return;
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.opportunities(runId, '*') });
      void queryClient.invalidateQueries({ queryKey: ['workspace', runId] });
    },
  });
}

/** Participation inbox (ui-revamp §18.3; corrective revision §5). Binds the
 * corrected backend's participation windows (`GET /opportunities`) through
 * the pure `buildParticipationItems` projection: one item per required
 * delegate with an active human/assisted controller. The window's opening
 * step sequence is resolved server-side (`openedStepSeq`) — the inbox needs
 * no run-wide steps fetch; `delegates` supplies country labels. */
export function useParticipation(runId: string | undefined, delegates: Delegate[]): { items: ParticipationItemVm[]; loading: boolean } {
  const controllers = useControllerAssignments(runId);
  const windows = useQuery({
    queryKey: workspaceKeys.opportunities(runId ?? '', '*'),
    queryFn: () => apiRequest<ParticipationWindowView[]>(`/api/v2/runs/${runId}/opportunities`),
    enabled: Boolean(runId),
  });
  const items = windows.data ? buildParticipationItems({ windows: windows.data, controllers: controllers.data, delegates }) : [];
  return { items, loading: windows.isLoading || controllers.isLoading };
}

/** Granted delegate options (ui-revamp §15.3). Controller assignments are
 * operator-visible; delegate principals hold server-side grants the UI has
 * no token for. The observe-only adapter keeps the roster selectable for
 * operator representation without inventing permissions. */
export function useGrantOptions(runId: string | undefined, delegates: Delegate[]): DelegateGrantOption[] {
  const controllers = useControllerAssignments(runId);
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
