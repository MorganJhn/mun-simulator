/**
 * ParticipationFacade (§14 Phase 9) — the participation window + submission
 * surface: windows, controller assignments, submission responder sets,
 * submission consumption, delegate answers, and direct notes.
 *
 * The engine-backed DelegateControlService comes from the shared engine
 * cache (RunLifecycleService); grants and the blocking-state predicate are
 * derived server-side from the store, never from request bodies.
 */
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { DelegateActionSubmission, DelegateControlAssignment, DelegateControllerType } from '../../contracts/src/index.js';
import type { RunBlockingState } from '../../domain/src/run-control.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import { DelegateControlService, type DelegateMessageInput, type OperatorGuidanceView, type ParticipationWindowView } from './delegate-control-service.js';
import type { DelegateGrant } from './visibility.js';
import type { RunLifecycleService } from './run-lifecycle.js';

export class ParticipationFacade {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly runs: RunLifecycleService,
  ) {}

  // §Phase-7 controller-neutral delegate surface.
  delegateControl(runId: string): DelegateControlService {
    return this.runs.delegateControlService(runId);
  }
  /** §remediation: authoritative delegate grants for a principal (server-side
   * grant derivation — a request header can never supply grants). */
  delegateGrantsFor(principalId: string): DelegateGrant[] {
    return new DelegateControlService(this.store, { currentStepId: (runId) => this.store.latestCommittedStepId(runId) }).delegateGrantsFor(principalId);
  }
  assignDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, principalId?: string): DelegateControlAssignment {
    return this.delegateControl(runId).assignController(runId, delegateId, controllerType, principalId ?? null);
  }
  /** §audit CTRL-01 (§11): atomic controller transition (end current, insert
   * next, exactly-one-effective invariant, history preserved). Returns null
   * when the delegate is already agent-controlled (no-op). */
  changeDelegateController(runId: string, delegateId: string, controllerType: DelegateControllerType, expectedStepSeq: number, principalId?: string): DelegateControlAssignment | null {
    return this.delegateControl(runId).changeDelegateController({ runId, delegateId, controllerType, expectedStepSeq, principalId: principalId ?? null });
  }
  listControllerAssignments(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).controlAssignmentRows(runId); }
  listParticipationWindows(runId: string, status?: string): ParticipationWindowView[] { return this.delegateControl(runId).windows(runId, status as ParticipationWindowView['status']); }
  submitDelegateAction(runId: string, actor: Parameters<DelegateControlService['submit']>[1], submission: Parameters<DelegateControlService['submit']>[2]): DelegateActionSubmission {
    const result = this.delegateControl(runId).submit(runId, actor, submission);
    // §remediation S4: live participation state — a validated/rejected
    // submission must reach open participation surfaces immediately, not on
    // the next commit. The payload carries no private data.
    if (result.status === 'validated' || result.status === 'rejected') {
      const raw = result as unknown as { delegate_id?: unknown };
      this.spine.emit({ runId, eventType: 'delegate.submission_updated', authority: 'observational', visibility: 'public', channel: 'proceeding', scope: 'committee', status: result.status, summary: `Submission ${result.status}.`, payload: { submissionId: result.id, delegateId: typeof raw.delegate_id === 'string' ? raw.delegate_id : null, windowId: submission.opportunityId, status: result.status } });
    }
    return result;
  }
  /** §remediation 6.2: resolve the trusted actor for a principal (server
   * derives identity; the active controller assignment is the authority). */
  delegateActorFor(runId: string, delegateId: string, principalId: string | null): ReturnType<DelegateControlService['resolveActor']> {
    return this.delegateControl(runId).resolveActor(runId, delegateId, principalId);
  }
  listDelegateSubmissions(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).submissions(runId); }
  sendDirectNote(runId: string, input: Omit<DelegateMessageInput, 'runId'>): Record<string, unknown> { return this.delegateControl(runId).sendDirectNote(runId, { ...input, runId }); }
  listDirectNotes(runId: string): Array<Record<string, unknown>> { return this.delegateControl(runId).notes(runId); }
  sendOperatorGuidance(runId: string, delegateId: string, text: string, commandId: string): OperatorGuidanceView {
    return this.delegateControl(runId).sendOperatorGuidance(runId, delegateId, text, commandId);
  }
  listOperatorGuidance(runId: string): OperatorGuidanceView[] { return this.delegateControl(runId).operatorGuidance(runId); }

  /** §audit CTRL-02: the authoritative blocking state. An open window with
   * an open opportunity for a human/assisted-controlled delegate who has
   * not responded means the run is waiting on delegate input — regardless
   * of the window's settlement policy. */
  blockingStateFor(runId: string): RunBlockingState {
    const pausedDelegateIds = this.store.delegateExecutionControl.list(runId)
      .filter((control) => control.desiredState === 'paused')
      .map((control) => control.delegateId);
    if (pausedDelegateIds.length > 0) return { kind: 'delegate_paused', delegateIds: pausedDelegateIds };
    const windows = this.store.participationWindowRows(runId, 'open');
    if (windows.length === 0) return { kind: 'none' };
    const windowIds = windows.map((window) => String(window.id));
    // §corrective S9 (§11.2/§11.3): ONLY consumed responses for the OPEN
    // windows and ONLY open room opportunities for those windows — never a
    // full submission/history scan of the run.
    const responded = this.store.consumedResponderSets(runId, windowIds);
    const outstanding = this.store.openRoomOpportunityResponders(runId, windowIds);
    const waitingFor = (window: Record<string, unknown>): string[] => {
      const byWindow = new Set<string>(outstanding.get(String(window.id)) ?? []);
      let required: string[] = [];
      try { required = JSON.parse(String(window.required_delegate_ids ?? '[]')) as string[]; } catch { required = []; }
      for (const delegateId of required) byWindow.add(delegateId);
      const done = responded.get(String(window.id)) ?? new Set<string>();
      const candidates = [...byWindow].filter((delegateId) => !done.has(delegateId));
      if (candidates.length === 0) return [];
      // §corrective S9 (§11.4): controller types load ONCE per call — no
      // per-delegate service construction in the predicate.
      const controllers = this.store.effectiveControllers(runId, candidates);
      return candidates.filter((delegateId) => (controllers.get(delegateId) ?? 'agent') !== 'agent');
    };
    for (const window of windows) {
      const waiting = waitingFor(window);
      if (waiting.length === 0) continue;
      // The deferred attempt is abandoned at deferral; its row is the
      // durable anchor (intended step = the window's opening step + 1).
      const stepSeq = this.store.openedStepSeq(String(window.opened_step_id ?? ''));
      const attemptRow = stepSeq === undefined
        ? undefined
        : this.store.latestAbandonedAttempt(runId, stepSeq + 1);
      return {
        kind: 'awaiting_delegate_input',
        attemptId: attemptRow?.id ?? null,
        windowId: String(window.id),
        delegateIds: waiting,
        actionKind: String(window.kind),
      };
    }
    return { kind: 'none' };
  }

  /** Phase E (§29.4/§31): may the run wake from a deferred pause?
   * True only when EVERY open window's required human/assisted responder
   * is satisfied — by a consumed response OR a VALIDATED submission (the
   * next attempt consumes it; the run is paused exactly so that attempt
   * can settle the window). The blocking predicate (`blockingStateFor`)
   * stays consumed-only; this WAKE predicate counts in-flight validated
   * submissions so the transition fires when the last required response
   * lands, never earlier (§31: no premature wake). */
  deferredWakeAllowed(runId: string): boolean {
    const windows = this.store.participationWindowRows(runId, 'open');
    if (windows.length === 0) return false;
    const windowIds = windows.map((window) => String(window.id));
    const responded = this.store.consumedResponderSets(runId, windowIds);
    const outstanding = this.store.openRoomOpportunityResponders(runId, windowIds);
    const pending = this.store.validatedSubmissionResponderSets(runId, windowIds);
    const waitingFor = (window: Record<string, unknown>): string[] => {
      const windowId = String(window.id);
      const byWindow = new Set<string>(outstanding.get(windowId) ?? []);
      let required: string[] = [];
      try { required = JSON.parse(String(window.required_delegate_ids ?? '[]')) as string[]; } catch { required = []; }
      for (const delegateId of required) byWindow.add(delegateId);
      const done = responded.get(windowId) ?? new Set<string>();
      const inflight = pending.get(windowId) ?? new Set<string>();
      const candidates = [...byWindow].filter((delegateId) => !done.has(delegateId) && !inflight.has(delegateId));
      if (candidates.length === 0) return [];
      const controllers = this.store.effectiveControllers(runId, candidates);
      return candidates.filter((delegateId) => (controllers.get(delegateId) ?? 'agent') !== 'agent');
    };
    return windows.every((window) => waitingFor(window).length === 0);
  }
}
