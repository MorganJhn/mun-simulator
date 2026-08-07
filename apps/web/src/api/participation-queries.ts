import { useQuery } from '@tanstack/react-query';
import type { Delegate, ResolutionStep } from '../types.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';
import {
  buildParticipationItems,
  type ControllerAssignmentView,
  type ParticipationItemVm,
  type ParticipationWindowView,
} from '../view-models/participation.js';

export type { ControllerAssignmentView, ParticipationWindowView };

/** Controller assignments — operator console data (C14); the server
 * authorizes the request principal. */
export function useControllerAssignments(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.controllers(runId ?? ''),
    queryFn: () => apiRequest<ControllerAssignmentView[]>(`/api/v2/runs/${runId}/controllers`),
    enabled: Boolean(runId),
  });
}

/** Participation inbox (ui-revamp §18.3; corrective revision §5). Binds the
 * corrected backend's participation windows (`GET /opportunities`) through
 * the pure `buildParticipationItems` projection: one item per required
 * delegate with an active human/assisted controller. `steps` resolves the
 * window's opening step id to a displayable step sequence; `delegates`
 * supplies country labels. */
export function useParticipation(runId: string | undefined, steps: ResolutionStep[], delegates: Delegate[]): { items: ParticipationItemVm[]; loading: boolean } {
  const controllers = useControllerAssignments(runId);
  const windows = useQuery({
    queryKey: workspaceKeys.opportunities(runId ?? '', '*'),
    queryFn: () => apiRequest<ParticipationWindowView[]>(`/api/v2/runs/${runId}/opportunities`),
    enabled: Boolean(runId),
  });
  const items = windows.data ? buildParticipationItems({ windows: windows.data, controllers: controllers.data, steps, delegates }) : [];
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
