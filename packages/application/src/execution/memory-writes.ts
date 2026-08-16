/**
 * §12.6: memory writes — revision checks, mutation limits, content bounds,
 * staged writes, and artifact events (memory artifact events).
 * The mutation evaluation/staging block was inline in the original
 * runToolLoopInner; it is extracted here as stageMutation (the §12.6
 * responsibilities), with the loop keeping the surrounding event and
 * provenance sequencing unchanged.
 */
import { HarnessDatabase } from '../../../persistence/src/index.js';
import type { RunView, ToolResult } from '../../../contracts/src/index.js';
import type { ProviderToolCall } from '../../../providers/src/index.js';
import { normalizeText, codePointLength } from '../../../domain/src/text.js';
import { toolError } from '../../../domain/src/tools.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { ActivityLinks } from './provider-invocation.js';
import type { StagedExecutionState } from './staged-state.js';

export type PendingMemoryWrite = { kind: 'research' | 'notebook'; delegateId: string; content: string; codePoints: number };

/** §12.6: memory-write validation/staging + artifact events. */
export class MemoryWriteService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
  ) {}

  /** §8.3: artifact reads and staged writes. */
  artifactEvent(run: RunView, links: ActivityLinks | undefined, invocationId: string, eventType: 'artifact.read' | 'artifact.write_staged', kind: string, delegateId: string, extra: Record<string, unknown> = {}): void {
    this.spine.emit({
      runId: run.id,
      eventType,
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      ...(links?.attemptId ? { stepAttemptId: links.attemptId } : {}),
      ...(links?.activityId ? { activityId: links.activityId } : {}),
      invocationId,
      status: 'staged',
      summary: `${eventType}: ${kind}.`,
      payload: { kind, delegateId, invocationId, attemptId: links?.attemptId ?? null, activityId: links?.activityId ?? null, ...extra },
    });
  }

  /** §12.6: revision checks, mutation limits, and content bounds for a
   * memory mutation. The revision calculation is owned by the STAGED VIEW
   * (§8): the effective current revision is the committed revision plus
   * the delegate's earlier successful staged writes in this attempt.
   * Returns the tool result plus the values the loop uses for events and
   * messages. The loop keeps the signal-gated staged push at its original
   * position so record-write ordering is byte-for-byte unchanged. */
  evaluateMutation(
    run: RunView,
    delegateId: string,
    phase: 'preparation' | 'conference',
    mutation: ProviderToolCall,
    staged: StagedExecutionState | undefined,
    fallbackWrites: PendingMemoryWrite[],
  ): { toolResult: ToolResult; kind: 'research' | 'notebook'; revision: number; content: string; codePoints: number; alreadyPending: boolean } {
    const kind = mutation.name === 'write_research_bank' ? 'research' : 'notebook';
    const stored = this.store.readMemory(kind, run.id, delegateId);
    const priorWrites = (staged?.memoryWritesFor(delegateId) ?? fallbackWrites).filter((write) => write.kind === kind);
    const current = { ...stored, revision: stored.revision + priorWrites.length };
    const content = normalizeText(String(mutation.arguments.content ?? ''));
    const codePoints = codePointLength(content);
    const limit = kind === 'research' ? run.config.limits.bankCodePoints : run.config.limits.notebookCodePoints;
    const mutationLimit = phase === 'conference' && kind === 'notebook' ? 3 : 1;
    // §73: an IDENTICAL rewrite of the delegate's own pending staged write
    // is confirmed idempotently — it is the same write the model was told
    // is staged at revision N. Rejecting it with duplicate_mutation left
    // the model with no way forward: reads showed the stale committed
    // state, the rewrite was refused, and the opportunity settled with the
    // delegate none the wiser (the observed live prep stall).
    const duplicateIndex = priorWrites.findIndex((write) => write.content === content);
    const toolResult: ToolResult = duplicateIndex >= 0
      ? { ok: true, data: { staged: true, kind, revision: stored.revision + duplicateIndex + 1, codePoints, alreadyPending: true } }
      : priorWrites.length >= mutationLimit
        ? toolError('duplicate_mutation', `A ${kind === 'research' ? 'research-bank' : 'conference-notes'} update is already staged for this opportunity (revision ${current.revision}). Call end_preparation to commit it.`, true)
        : Number(mutation.arguments.expected_revision) !== current.revision
          ? toolError('revision_conflict', 'The stored revision changed. Read the latest revision before you write again.', true)
          : codePoints > limit
            ? toolError('content_too_large', 'The submitted content exceeds the allowed size.', false)
            : { ok: true, data: { staged: true, kind, revision: current.revision + 1, codePoints } };
    return { toolResult, kind, revision: duplicateIndex >= 0 ? stored.revision + duplicateIndex + 1 : current.revision + 1, content, codePoints, alreadyPending: duplicateIndex >= 0 };
  }
}
