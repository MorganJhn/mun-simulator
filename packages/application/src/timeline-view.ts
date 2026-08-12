/**
 * §7.2: the timeline-aware read facade — one active-lineage context boundary.
 *
 * Provider prompt builders must NOT reach directly into branch-sensitive
 * raw repositories. Every branch-sensitive current-state read flows through
 * this facade; the persistence repositories beneath it are already
 * visible-lineage scoped (§timeline-062), and this facade is the single
 * application-layer seam that keeps prompt assembly honest:
 *
 *   active lineage selection → authoritative current state → delegate
 *   visibility projection → prompt/tool response (§7.3)
 *
 * `active(runId)` exposes the run's ACTIVE branch facts (the visible
 * lineage — never facts committed on abandoned future branches).
 * `branch(runId, branchId)` exposes ONE branch's committed facts for
 * audit/inspection (abandoned branches stay fully queryable).
 */
import type { HarnessDatabase, SqliteDocumentRepository } from '../../persistence/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import type { TraceEvent, DelegateView } from '../../contracts/src/index.js';

export interface ActiveTimelineView {
  /** The run's current procedural state (branch-correct: state_json is
   * the active branch's committed state). */
  state(): Record<string, unknown>;
  /** Public events after the delegate cursor, bounded — visible lineage only. */
  publicEventsSince(cursor: number, limit: number): TraceEvent[];
  /** The latest public events (ascending), bounded — visible lineage only. */
  latestPublicEvents(limit: number): TraceEvent[];
  /** A delegate's current research memory (branch-correct head). */
  memory(delegateId: string): { revision: number; content: string; codePoints: number };
  /** A delegate's current conference notebook (branch-correct head). */
  conferenceNotes(delegateId: string): { revision: number; content: string; codePoints: number };
  /** Direct notes sent TO the delegate (visible lineage only). */
  directNotes(delegateId: string): Array<Record<string, unknown>>;
  /** Documents the delegate may see, branch-correct (abandoned-future
   * documents never appear here). */
  documents(delegateId: string): ReturnType<DocumentRepository['listVisible']>;
  /** ONE document by id (visible lineage only). */
  document(documentId: string): ReturnType<DocumentRepository['get']>;
  /** The document's branch-correct current revision (abandoned-future
   * revisions can never win the head). */
  documentRevision(documentId: string): ReturnType<DocumentRepository['currentRevision']>;
  /** Rooms committed on the visible lineage (rows only; the delegate
   * visibility projection in delegate-procedural-view applies access rules). */
  rooms(): Array<Record<string, unknown>>;
  /** Room memberships on the visible lineage. */
  roomMemberships(): Array<Record<string, unknown>>;
  /** Speaking counts over the ACTIVE branch (branch-owned, seeded at fork). */
  delegateStats(): DelegateView[];
  /** The current active session (from the branch-correct state). */
  session(): { activeSession: Record<string, unknown> | null };
}

export interface BranchTimelineView {
  /** Public events committed ON this branch (audit — abandoned branches
   * remain fully queryable). */
  publicEvents(limit: number): TraceEvent[];
  /** Speaking counts accumulated ON this branch (audit). */
  delegateStats(): Array<{ delegateId: string; speakingCount: number }>;
  /** The branch's own committed snapshots/lineage facts. */
  summary(): { branchId: string; active: boolean };
}

/** §7.2: the active-lineage context facade. */
export class TimelineView {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly documents: SqliteDocumentRepository,
  ) {}

  active(runId: string): ActiveTimelineView {
    const store = this.store;
    const documents = this.documents;
    return {
      state: () => store.state(runId),
      publicEventsSince: (cursor: number, limit: number) => store.publicEventsAfter(runId, cursor, limit),
      latestPublicEvents: (limit: number) => store.latestPublicEvents(runId, limit),
      memory: (delegateId: string) => store.readMemory('research', runId, delegateId),
      conferenceNotes: (delegateId: string) => store.readMemory('notebook', runId, delegateId),
      directNotes: (delegateId: string) => store.delegateMessageRows(runId, delegateId),
      documents: (delegateId: string) => documents.listVisible({ runId, viewerDelegateId: delegateId, operator: false }),
      document: (documentId: string) => documents.get(runId, documentId),
      documentRevision: (documentId: string) => documents.currentRevision(runId, documentId),
      rooms: () => store.roomRows(runId),
      roomMemberships: () => store.roomMemberships(runId),
      delegateStats: () => store.delegates(runId),
      session: () => {
        const state = store.state(runId) as { activeSession?: Record<string, unknown> | null };
        return { activeSession: state.activeSession ?? null };
      },
    };
  }

  branch(runId: string, branchId: string): BranchTimelineView {
    const store = this.store;
    return {
      publicEvents: (limit: number) => store.eventRepository.publicEventsOnBranch(runId, branchId, limit),
      delegateStats: () => store.timelines.speakingStats(runId, branchId),
      summary: () => {
        const branch = store.timelines.branch(branchId);
        return { branchId, active: branch?.status === 'active' };
      },
    };
  }
}
