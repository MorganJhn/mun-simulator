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

export const CreateCrisisSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 200 }),
  summary: Type.String({ minLength: 1, maxLength: 4000 }),
  severity: CrisisSeveritySchema,
  affectedDelegateIds: Type.Array(OpaqueId(), { minItems: 1, maxItems: 50 }),
  responseDeadlineTurns: Type.Integer({ minimum: 1, maximum: 100 }),
  source: Type.String({ minLength: 1, maxLength: 240 }),
}, { additionalProperties: false });
export type CreateCrisis = Static<typeof CreateCrisisSchema>;

export interface DiplomaticMessageView { id: string; channelId: string; senderDelegateId: string; text: string; committedStepId: string | null; createdAt: string }
export interface DiplomaticChannelView { id: string; runId: string; title: string; purpose: string; status: 'open' | 'closed'; memberDelegateIds: string[]; messages: DiplomaticMessageView[]; createdAt: string; closedAt: string | null }
export interface CrisisResponseView { id: string; crisisId: string; delegateId: string; responseType: 'public_directive' | 'private_directive' | 'communique' | 'portfolio_action'; visibility: 'public' | 'chair_private'; text: string; targetDelegateIds: string[]; committedStepId: string | null; createdAt: string }
export interface CrisisView { id: string; runId: string; title: string; summary: string; severity: 'low' | 'medium' | 'high' | 'critical'; status: 'active' | 'response_complete' | 'resolved'; affectedDelegateIds: string[]; responseDeadlineTurns: number; source: string; issuedStepId: string | null; responses: CrisisResponseView[]; createdAt: string; resolvedAt: string | null }
