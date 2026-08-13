/**
 * Phase D — conference-operations orchestration.
 *
 * The service validates inputs, resolves run/roster facts, and maps
 * repository rows to views. ALL SQL lives in the
 * ConferenceOperationsRepository port (packages/persistence); the
 * application layer never touches the connection.
 *
 * Provenance contract: message authorship (controller type, principal,
 * invocation, command) is supplied by the calling layer via
 * `DiplomaticMessageAuthor` — the service never infers it from the
 * operation type. `text_hash` is the canonical deterministic hash of the
 * stored text (`sha256Canonical({ text })`, the delegate_messages
 * convention), never a placeholder literal.
 *
 * Operator-issued records that require a committed procedural step (FK to
 * `resolution_steps(id)`, repaired by migration 046) bind to the run's
 * LATEST committed step; before any step has committed the operation
 * fails closed rather than violating the FK.
 */
import { randomUUID } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import type { CreateCrisis, CreateCrisisResponse, CreateDiplomaticChannel, CrisisResponseAuthor, CrisisView, DiplomaticChannelView, DiplomaticMessageAuthor, SendDiplomaticMessage } from '../../contracts/src/index.js';
import type { ConferenceOperationsRepository, CrisisUpdateRow, HarnessDatabase } from '../../persistence/src/index.js';
import { NotFoundError, ValidationError } from './errors.js';

const parseIds = (value: unknown): string[] => {
  try {
    const parsed = JSON.parse(String(value ?? '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
};

export class ConferenceOperationsService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly repo: ConferenceOperationsRepository = store.conferenceOps,
  ) {}

  listChannels(runId: string, delegateId?: string): DiplomaticChannelView[] {
    return this.repo
      .listChannelRows(runId)
      .map((row) => this.channel(row.id))
      .filter((channel): channel is DiplomaticChannelView => Boolean(channel && (!delegateId || channel.memberDelegateIds.includes(delegateId))));
  }

  channel(channelId: string): DiplomaticChannelView | undefined {
    const row = this.repo.channelRow(channelId);
    if (!row) return undefined;
    const members = this.repo.channelMemberRows(channelId);
    const messages = this.repo.channelMessageRows(channelId);
    return {
      id: row.id, runId: row.runId, title: row.title, purpose: row.purpose, status: row.status,
      memberDelegateIds: members.map((item) => item.delegateId),
      messages: messages.map((message) => ({ id: message.id, channelId, senderDelegateId: message.senderDelegateId, text: message.text, textHash: message.textHash, committedStepId: message.committedStepId, createdAt: message.createdAt })),
      createdAt: row.createdAt, closedAt: row.closedAt,
    };
  }

  createChannel(runId: string, input: CreateDiplomaticChannel): DiplomaticChannelView {
    const roster = new Set(this.store.delegates(runId).map((delegate) => delegate.id));
    const members = [...new Set(input.memberDelegateIds)];
    if (members.length < 2 || members.some((id) => !roster.has(id))) throw new ValidationError('Select at least two roster delegates.', 'invalid_request');
    const id = `dip_${randomUUID().replaceAll('-','')}`;
    const createdAt = new Date().toISOString();
    const stepSeq = this.store.getRun(runId)?.stepSeq ?? 0;
    this.store.transaction(() => {
      this.repo.insertChannel({ id, runId, title: input.title.trim(), purpose: input.purpose.trim(), createdByDelegateId: null, createdAt });
      members.forEach((delegateId, index) => this.repo.insertChannelMember({ channelId: id, delegateId, role: index === 0 ? 'host' : 'member', joinedStepSeq: stepSeq }));
    });
    return this.channel(id)!;
  }

  closeChannel(runId: string, channelId: string): DiplomaticChannelView {
    if (!this.repo.closeChannel(runId, channelId)) throw new NotFoundError('Open diplomatic channel not found.', 'not_found');
    return this.channel(channelId)!;
  }

  /** Send a diplomatic message with TRUSTED author metadata. The message
   * and its recipient deliveries bind to the run's latest committed
   * resolution step (FK); a run with no committed step rejects the
   * message rather than violating the FK. */
  sendMessage(runId: string, channelId: string, input: SendDiplomaticMessage, author: DiplomaticMessageAuthor): DiplomaticChannelView {
    const channel = this.channel(channelId);
    if (!channel || channel.runId !== runId || channel.status !== 'open') throw new NotFoundError('Open diplomatic channel not found.', 'not_found');
    if (!channel.memberDelegateIds.includes(input.senderDelegateId)) throw new ValidationError('The sender is not a channel member.', 'invalid_request');
    const committedStepId = this.repo.latestCommittedStepId(runId);
    if (committedStepId === null) throw new ValidationError('A committed procedural step is required before sending diplomatic messages.', 'invalid_request');
    const run = this.store.getRun(runId);
    const branchId = run?.activeBranchId;
    if (run === undefined || branchId === null || branchId === undefined) throw new ValidationError('An active timeline branch is required before sending diplomatic messages.', 'invalid_request');
    const id = `dmsg_${randomUUID().replaceAll('-','')}`;
    const createdAt = new Date().toISOString();
    const recipients = channel.memberDelegateIds.filter((item) => item !== input.senderDelegateId);
    const text = input.text.trim();
    this.store.transaction(() => {
      this.repo.insertChannelMessage({
        id, runId, channelId, senderDelegateId: input.senderDelegateId,
        recipientJson: JSON.stringify(recipients), text,
        textHash: sha256Canonical({ text }),
        authorControllerType: author.controllerType,
        authorPrincipalId: author.principalId,
        authorInvocationId: author.invocationId,
        authorCommandId: author.commandId,
        branchId,
        branchStepSeq: run.stepSeq + 1,
        committedStepId, createdAt,
      });
      recipients.forEach((recipientId) => this.repo.insertDelivery({
        id: `dly_${id}_${recipientId}`, runId, messageId: id, recipientDelegateId: recipientId, deliveredStepId: committedStepId, createdAt,
      }));
    });
    return this.channel(channelId)!;
  }

  listCrises(runId: string): CrisisView[] {
    return this.repo.listCrisisRows(runId).map((row) => this.crisisView(row.id, row));
  }

  crisis(crisisId: string): CrisisView | undefined {
    const row = this.repo.crisisRow(crisisId);
    return row === undefined ? undefined : this.crisisView(row.id, row);
  }

  insertCrisis(runId: string, crisisId: string, input: CreateCrisis, issuedStepId: string | null): void {
    this.repo.insertCrisis({
      id: crisisId, runId, title: input.title, summary: input.summary, severity: input.severity,
      affectedDelegateIdsJson: JSON.stringify(input.affectedDelegateIds),
      responseDeadlineTurns: input.responseDeadlineTurns, issuedStepId, source: input.source,
      createdAt: new Date().toISOString(),
    });
  }

  /** Record one crisis response from a roster delegate. The crisis must
   * not be resolved; the delegate must be on the roster. */
  addCrisisResponse(runId: string, crisisId: string, input: CreateCrisisResponse, author: CrisisResponseAuthor): CrisisView {
    const row = this.repo.crisisRow(crisisId);
    if (!row || row.runId !== runId) throw new NotFoundError('Crisis not found.', 'not_found');
    if (row.status === 'resolved') throw new ValidationError('The crisis is already resolved.', 'invalid_request');
    const roster = new Set(this.store.delegates(runId).map((delegate) => delegate.id));
    if (!roster.has(input.delegateId)) throw new ValidationError('The responding delegate is not on the roster.', 'invalid_request');
    const id = `cresp_${randomUUID().replaceAll('-','')}`;
    this.repo.insertCrisisResponse({
      id, runId, crisisId, delegateId: input.delegateId, responseType: input.responseType, visibility: input.visibility,
      text: input.text, targetDelegateIdsJson: JSON.stringify(input.targetDelegateIds),
      authorInvocationId: author.invocationId, authorActivityId: author.activityId,
      committedStepId: null, createdAt: new Date().toISOString(),
    });
    return this.crisis(crisisId)!;
  }

  resolveCrisis(runId: string, crisisId: string): CrisisView {
    if (!this.repo.resolveCrisis(runId, crisisId)) throw new NotFoundError('Active crisis not found.', 'not_found');
    return this.crisis(crisisId)!;
  }

  private crisisView(crisisId: string, row: CrisisUpdateRow): CrisisView {
    const responses = this.repo.listCrisisResponseRows(crisisId);
    return {
      id: crisisId, runId: row.runId, title: row.title, summary: row.summary, severity: row.severity, status: row.status,
      affectedDelegateIds: parseIds(row.affectedDelegateIdsJson),
      responseDeadlineTurns: row.responseDeadlineTurns, source: row.source,
      issuedStepId: row.issuedStepId,
      responses: responses.map((response) => ({
        id: response.id, crisisId, delegateId: response.delegateId, responseType: response.responseType,
        visibility: response.visibility, text: response.text, targetDelegateIds: parseIds(response.targetDelegateIdsJson),
        committedStepId: response.committedStepId, createdAt: response.createdAt,
      })),
      createdAt: row.createdAt, resolvedAt: row.resolvedAt,
    };
  }
}
