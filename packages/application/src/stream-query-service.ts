/**
 * StreamQueryService (§9.5) — the ONLY read-path entry to stream projection.
 *
 * Routes must never decide projection mutation behavior themselves. This
 * service owns the decision: reads first ensure the projection covers the
 * captured durable tail (paged, one transaction per page), then serve from
 * the deterministic projection-effects table (event -> affected moment)
 * written in the same transaction as the moments.
 */
import { HarnessDatabase, SqliteProjectionEffectRepository, SqliteStreamMomentRepository } from '../../persistence/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { StreamMoment } from '../../domain/src/stream-moment.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import { PROJECTOR_NAME, PROJECTION_VERSION, type CommitteeStreamProjector, type MomentDelta } from './stream-projector.js';
import { ProjectionUnavailableError } from './errors.js';
export interface MomentSnapshotPage {
  moments: StreamMoment[];
  hasBefore: boolean;
  hasAfter: boolean;
  /** §timeline-064 Task 4 (§6.7): the active projection generation — a
   * client holding an older generation must resnapshot. */
  generation: number;
}

export interface MomentUpdate {
  streamSeq: number;
  effectKind: 'none' | 'created' | 'updated';
  /** Current revision of the affected moment (active generation), or
   * undefined for a 'none' effect. */
  moment: StreamMoment | undefined;
  delta: MomentDelta;
}

/** §timeline-064 Task 4 (§6.7): an incremental update request that carries a
 * STALE projection generation cannot represent deletion of moments that
 * disappeared on rollback — the client must resnapshot. */
export type StreamUpdatesResult =
  | { kind: 'updates'; generation: number; updates: MomentUpdate[] }
  | { kind: 'reset_required'; generation: number };

export class StreamQueryService {
  private readonly moments: SqliteStreamMomentRepository;
  private readonly effects: SqliteProjectionEffectRepository;

  constructor(
    store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly projector: CommitteeStreamProjector,
  ) {
    this.moments = new SqliteStreamMomentRepository(store.db);
    this.effects = new SqliteProjectionEffectRepository(store.db);
  }

  /** §9.5: make sure the projection covers the captured durable tail before
   * serving reads. Bounded per page; may run until the tail is covered. */
  ensureProjectedToCapturedTail(runId: string): number {
    const tail = this.spine.latestSeq(runId);
    const result = this.projector.syncTo(runId, tail);
    if (!result.complete || result.lastStreamSeq < tail) {
      throw new ProjectionUnavailableError(`Projection for ${runId} does not cover durable stream sequence ${tail}.`);
    }
    return result.lastStreamSeq;
  }

  /** §9.5: keyset-paginated moment snapshot (immutable order
   * (first_stream_seq, id), newest last). Exactly one of `before`/`after`
   * selects direction; with neither, the newest `limit` moments are served. */
  snapshot(
    runId: string,
    options: { before?: { firstStreamSeq: number; id: string }; after?: { firstStreamSeq: number; id: string }; limit: number; publicOnly?: boolean },
  ): MomentSnapshotPage {
    const limit = Math.min(Math.max(1, Math.floor(options.limit)), 500);
    if (options.before !== undefined) {
      const moments = this.moments.listBefore(runId, options.before, limit, options.publicOnly);
      const last = moments.at(-1);
      return {
        moments,
        hasBefore: this.moments.hasBefore(runId, options.before, options.publicOnly),
        hasAfter: last === undefined ? false : this.moments.hasAfter(runId, { firstStreamSeq: last.firstStreamSeq, id: last.id }, options.publicOnly),
        generation: this.generation(runId),
      };
    }
    if (options.after !== undefined) {
      const moments = this.moments.listAfter(runId, options.after, limit, options.publicOnly);
      return {
        moments,
        hasBefore: this.moments.hasBefore(runId, { firstStreamSeq: moments[0]?.firstStreamSeq ?? options.after.firstStreamSeq, id: moments[0]?.id ?? options.after.id }, options.publicOnly),
        hasAfter: this.moments.hasAfter(runId, options.after, options.publicOnly),
        generation: this.generation(runId),
      };
    }
    const moments = this.moments.listTail(runId, limit, options.publicOnly);
    const last = moments.at(-1);
    return {
      moments,
      hasBefore: moments.length > 0 && this.moments.hasBefore(runId, { firstStreamSeq: moments[0]!.firstStreamSeq, id: moments[0]!.id }, options.publicOnly),
      hasAfter: last === undefined ? false : this.moments.hasAfter(runId, { firstStreamSeq: last.firstStreamSeq, id: last.id }, options.publicOnly),
      generation: this.generation(runId),
    };
  }

  /** §9.4: deterministic event -> affected-moment mapping for an event the
   * projection has already applied. `undefined` when no effect row exists
   * (the event was never applied — the caller falls back to applying it). */
  updateFor(event: RuntimeEvent): MomentDelta | undefined {
    const row = this.effects.get(event.runId, PROJECTOR_NAME, PROJECTION_VERSION, this.generation(event.runId), event.streamSeq);
    if (row === undefined) return undefined;
    if (row.momentId === null) return {};
    const delta: MomentDelta = {};
    if (row.effectKind === 'created') delta.created = row.momentId;
    if (row.effectKind === 'updated') delta.updated = row.momentId;
    return delta;
  }

  /** §9.4: the deterministic update list after a stream sequence, with the
   * current revision of each affected moment attached.
   * §timeline-064 Task 4 (§6.7): a request carrying a stale client
   * generation gets reset_required — the client must resnapshot instead of
   * continuing an old-generation cursor against the new active lineage. */
  updates(runId: string, afterStreamSeq: number, limit = 500, clientGeneration?: number): StreamUpdatesResult {
    const generation = this.generation(runId);
    if (clientGeneration !== undefined && clientGeneration !== generation) {
      return { kind: 'reset_required', generation };
    }
    const rows = this.effects.listAfter(runId, PROJECTOR_NAME, PROJECTION_VERSION, generation, Math.max(0, Math.floor(afterStreamSeq)), Math.min(Math.max(1, Math.floor(limit)), 1000));
    return {
      kind: 'updates',
      generation,
      updates: rows.map((row) => {
        const delta: MomentDelta = {};
        if (row.momentId !== null) {
          if (row.effectKind === 'created') delta.created = row.momentId;
          if (row.effectKind === 'updated') delta.updated = row.momentId;
        }
        return {
          streamSeq: row.streamSeq,
          effectKind: row.effectKind,
          moment: row.momentId === null ? undefined : this.projector.moment(row.momentId),
          delta,
        };
      }),
    };
  }

  /** §timeline-064 Task 4 (§6.7): the active projection generation — exposed
   * in snapshot/update responses so clients can detect lineage changes. */
  generation(runId: string): number {
    return this.moments.getProjectionState(runId, PROJECTOR_NAME)?.activeGeneration ?? 0;
  }
}
