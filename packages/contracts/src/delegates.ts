import type { ProceduralPhase } from './run.js';

export type DelegateControllerType = 'agent' | 'human' | 'assisted';
export type ParticipationWindowKind = 'motion_intent' | 'procedural_vote' | 'floor_request' | 'recognized_speech' | 'substream_room_turn' | 'document_action' | 'presentation_question' | 'presentation_answer';
export type ParticipationWindowSettlementPolicy = 'all_required' | 'deadline' | 'chair_closes';
export type ParticipationWindowStatus = 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired';
export type DelegateActionSubmissionStatus = 'received' | 'validated' | 'rejected' | 'consumed';
export type DelegateChannelKind = 'direct_note' | 'group_note' | 'deliberation_room';

export interface DelegateControlAssignment {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: DelegateControllerType;
  principalId: string | null;
  agentProfileId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
}

export interface ParticipationWindow {
  id: string;
  runId: string;
  kind: ParticipationWindowKind;
  phase: ProceduralPhase;
  sessionId: string | null;
  settlementPolicy: ParticipationWindowSettlementPolicy;
  status: ParticipationWindowStatus;
}

export interface DelegateActionSubmission {
  id: string;
  runId: string;
  opportunityId: string;
  delegateId: string;
  actionType: string;
  payloadJson: string;
  payloadHash: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedSessionId: string | null;
  expectedOpportunityRevision: number;
  principalId: string;
  commandId: string;
  status: DelegateActionSubmissionStatus;
}
