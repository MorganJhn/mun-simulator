import { Type, type Static } from '@sinclair/typebox';
import { OpaqueId } from './api.js';

export const DiplomaticChannelStatusSchema = Type.Union([Type.Literal('open'), Type.Literal('closed')]);
export const CrisisSeveritySchema = Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('critical')]);
export const CrisisStatusSchema = Type.Union([Type.Literal('active'), Type.Literal('response_complete'), Type.Literal('resolved')]);

export const CreateDiplomaticChannelSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 160 }),
  purpose: Type.String({ minLength: 1, maxLength: 500 }),
  memberDelegateIds: Type.Array(OpaqueId(), { minItems: 2, maxItems: 50 }),
}, { additionalProperties: false });
export type CreateDiplomaticChannel = Static<typeof CreateDiplomaticChannelSchema>;

export const SendDiplomaticMessageSchema = Type.Object({
  senderDelegateId: OpaqueId(),
  text: Type.String({ minLength: 1, maxLength: 4000 }),
}, { additionalProperties: false });
export type SendDiplomaticMessage = Static<typeof SendDiplomaticMessageSchema>;

/** Trusted actor metadata for a diplomatic message. The calling layer
 * (operator console / engine) supplies this — the service never infers
 * authorship from the operation type (§Phase D provenance). */
export type DiplomaticMessageAuthor = {
  controllerType: 'agent' | 'human' | 'assisted' | 'operator';
  principalId: string | null;
  invocationId: string | null;
  commandId: string | null;
};

export const CreateCrisisResponseSchema = Type.Object({
  delegateId: OpaqueId(),
  responseType: Type.Union([
    Type.Literal('public_directive'),
    Type.Literal('private_directive'),
    Type.Literal('communique'),
    Type.Literal('portfolio_action'),
  ]),
  visibility: Type.Union([Type.Literal('public'), Type.Literal('chair_private')]),
  text: Type.String({ minLength: 1, maxLength: 4000 }),
  targetDelegateIds: Type.Array(OpaqueId(), { maxItems: 50 }),
}, { additionalProperties: false });
export type CreateCrisisResponse = Static<typeof CreateCrisisResponseSchema>;

/** Trusted actor metadata for a crisis response (invocation/activity that
 * authored it, when one exists). */
export type CrisisResponseAuthor = {
  invocationId: string | null;
  activityId: string | null;
};

export const CreateCrisisSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 200 }),
  summary: Type.String({ minLength: 1, maxLength: 4000 }),
  severity: CrisisSeveritySchema,
  affectedDelegateIds: Type.Array(OpaqueId(), { minItems: 1, maxItems: 50 }),
  responseDeadlineTurns: Type.Integer({ minimum: 1, maximum: 100 }),
  source: Type.String({ minLength: 1, maxLength: 240 }),
}, { additionalProperties: false });
export type CreateCrisis = Static<typeof CreateCrisisSchema>;

export interface DiplomaticMessageView { id: string; channelId: string; senderDelegateId: string; text: string; textHash: string; committedStepId: string | null; createdAt: string }
export interface DiplomaticChannelView { id: string; runId: string; title: string; purpose: string; status: 'open' | 'closed'; memberDelegateIds: string[]; messages: DiplomaticMessageView[]; createdAt: string; closedAt: string | null }
export interface CrisisResponseView { id: string; crisisId: string; delegateId: string; responseType: 'public_directive' | 'private_directive' | 'communique' | 'portfolio_action'; visibility: 'public' | 'chair_private'; text: string; targetDelegateIds: string[]; committedStepId: string | null; createdAt: string }
export interface CrisisView { id: string; runId: string; title: string; summary: string; severity: 'low' | 'medium' | 'high' | 'critical'; status: 'active' | 'response_complete' | 'resolved'; affectedDelegateIds: string[]; responseDeadlineTurns: number; source: string; issuedStepId: string | null; responses: CrisisResponseView[]; createdAt: string; resolvedAt: string | null }
