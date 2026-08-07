import { Type } from '@sinclair/typebox';

import { ProceduralPhase } from './run.js';

// §Phase-7: procedural Chair control is a SEPARATE command type and endpoint
// (never a ControlAction — execution control stays play_next/start_auto/
// pause_after_step/stop_now/resume).
export type ProcedureChairCommandAction = 'open_unmoderated_caucus' | 'open_consultation_of_whole' | 'open_draft_resolution_presentation' | 'recognize_cotw_speaker' | 'close_active_session' | 'approve_draft_resolution' | 'reject_draft_resolution' | 'adjourn_committee';
export type ProcedureChairCommand =
  | { action: 'open_unmoderated_caucus'; purpose: string; totalDurationSeconds: number }
  | { action: 'open_consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }
  | { action: 'open_draft_resolution_presentation'; draftResolutionId: string }
  | { action: 'recognize_cotw_speaker'; delegateId: string }
  | { action: 'close_active_session'; reason: string }
  | { action: 'approve_draft_resolution'; documentId: string; expectedRevision: number; assignedSymbol?: string }
  | { action: 'reject_draft_resolution'; documentId: string; expectedRevision: number; rejectionCode: string; summary: string; revisable: boolean }
  | { action: 'adjourn_committee'; reason: string };

export interface ChairCommandRequest {
  command: ProcedureChairCommand;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedControlRevision: number;
  expectedActiveSessionId: string | null;
}

export type ChairCommandStatus = 'accepted' | 'running' | 'completed' | 'rejected' | 'cancelled';

export interface ChairCommandView {
  id: string;
  runId: string;
  commandType: ProcedureChairCommandAction;
  payload: ProcedureChairCommand;
  requestHash: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedControlRevision: number;
  expectedActiveSessionId: string | null;
  status: ChairCommandStatus;
  acceptedStepId: string | null;
  rejectionCode: string | null;
  rejectionSummary: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ChairCapabilities {
  runId: string;
  stepSeq: number;
  phase: ProceduralPhase;
  controlRevision: number;
  activeSessionId: string | null;
  actions: Array<{
    action: ProcedureChairCommandAction;
    enabled: boolean;
    reason?: string;
    eligibleDelegateIds?: string[];
    eligibleDocumentIds?: string[];
    constraints?: Record<string, unknown>;
  }>;
}

export const ChairCommandRequestSchema = Type.Object({
  command: Type.Union([
    Type.Object({ action: Type.Literal('open_unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 3600 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('open_consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 3600 }), turnDurationSeconds: Type.Integer({ minimum: 15, maximum: 600 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('open_draft_resolution_presentation'), draftResolutionId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('recognize_cotw_speaker'), delegateId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('close_active_session'), reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('approve_draft_resolution'), documentId: Type.String({ minLength: 1, maxLength: 240 }), expectedRevision: Type.Integer({ minimum: 0 }), assignedSymbol: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('reject_draft_resolution'), documentId: Type.String({ minLength: 1, maxLength: 240 }), expectedRevision: Type.Integer({ minimum: 0 }), rejectionCode: Type.String({ minLength: 1, maxLength: 64 }), summary: Type.String({ minLength: 1, maxLength: 1000 }), revisable: Type.Boolean() }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('adjourn_committee'), reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
  ]),
  expectedStepSeq: Type.Integer({ minimum: 0 }),
  expectedPhase: ProceduralPhase,
  expectedControlRevision: Type.Integer({ minimum: 0 }),
  expectedActiveSessionId: Type.Union([Type.String({ minLength: 1, maxLength: 240 }), Type.Null()]),
}, { additionalProperties: false });
