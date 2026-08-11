import { useQuery } from '@tanstack/react-query';
import { apiRequest } from './client.js';

export type Journey = {
  runId: string;
  activeBranchId: string | null;
  activeCheckpointId: string | null;
  phase: string;
  status: string;
  holdReason: 'session_complete' | 'awaiting_voting_slate' | null;
  scheduledSession: { instanceId:string;definitionId:string;ordinal:number;blocksCompleted:number;blockLimit:number } | null;
  branches: Array<{id:string;parent_branch_id:string|null;fork_checkpoint_id:string|null;ordinal:number;status:string;checkpoint_count:number;session_count:number}>;
  checkpoints: Array<{id:string;branchId:string;kind:string;scheduledSessionInstanceId:string|null;stepSeq:number;createdAt:string}>;
  sessions: Array<{id:string;branchId:string;definitionId:string;ordinal:number;title:string;status:string;blockLimit:number;blocksCompleted:number}>;
  future: Array<{definitionId:string;ordinal:number;title:string;objectives:string[];blockLimit:number;milestones:Array<{id:string;title:string;guidance:string;anchor:{kind:string;block?:number};enforcement:string}>}>;
};

export type JourneyNode = {
  kind: 'checkpoint' | 'scheduled_session' | 'future';
  summary?: { facts:Record<string,unknown>;narrativeStatus:string;narrative:string|null } | null;
  milestones?: Array<{milestoneId:string;status:string;facts:Record<string,unknown>;enforcedAction:string|null}>;
  substantiveBallots?: Array<{id:string;documentId:string;yesCount:number;noCount:number;abstainCount:number;passed:number}>;
  delegateMetrics?: Array<{delegateId:string;metrics:Record<string,unknown>}>;
};

export function useJourney(runId: string | undefined) {
  return useQuery({ queryKey: ['journey',runId], queryFn:()=>apiRequest<Journey>(`/api/v1/runs/${runId}/journey`), enabled:Boolean(runId) });
}

export function useJourneyNode(runId: string | undefined, nodeId: string | undefined) {
  return useQuery({ queryKey: ['journey-node',runId,nodeId], queryFn:()=>apiRequest<JourneyNode>(`/api/v1/runs/${runId}/journey/nodes/${nodeId}`), enabled:Boolean(runId&&nodeId) });
}
