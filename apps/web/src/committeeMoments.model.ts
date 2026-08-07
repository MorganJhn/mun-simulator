import type { Delegate, EventTiming, Invocation, InvocationTrace, ResolutionStep, ToolCallRecord, TraceEvent } from './types.js';
import { ambientLabel, ambientPastLabel, eventLabel, stepPhaseGroup } from './present.js';
import {
  activityForEvent,
  commitTimeFor,
  completedAtFor,
  invocationRowStatus,
  invocationStep,
  stepFromEventId,
  toolRowStatus,
  toolSummaryFor,
} from './committeeWorkspace.model.js';

// ---------------------------------------------------------------------------
// Moment-based proceedings timeline (instructions-v5.md §6-13, §21)
//
// The stream is a derived view model: raw events, invocations and tool calls
// are grouped into committee moments. Public floor anchors are Level A,
// private operation bundles Level B, concurrent spinner clusters Level C,
// technical exceptions Level D. No raw tool call is a top-level row except
// in full-detail mode.
// ---------------------------------------------------------------------------

export type StreamDisplayMode = 'story' | 'story-plus-activity' | 'full-detail';

export type CommitteeMomentKind =
  | 'speech'
  | 'motion'
  | 'point_of_order'
  | 'ruling'
  | 'vote'
  | 'phase_transition'
  | 'delegate_preparation'
  | 'technical_exception'
  | 'document_presentation'
  | 'question_exchange';

/** One public floor record inside a moment (Level A). */
export interface MomentPublicCard {
  /** Row key: `evt-<eventId>`. */
  id: string;
  event: TraceEvent;
  /** Humanized event label (present.tsx). */
  label: string;
  /** Invocation that produced this event, when one exists. */
  activityId?: string | undefined;
}

/** A summarized private operation (Level B). */
export interface MomentOperationBundle {
  /** Row key: `amb-<invocationId>`. */
  id: string;
  activityId: string;
  step: number;
  delegateId: string;
  country: string;
  presentLabel: string;
  pastLabel: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  timing: EventTiming;
  /** Semantic summary facts, e.g. "4 source queries · 1 result found". */
  summaryFacts: string[];
  /** Tool rows for full-detail mode only. */
  toolGroups: MomentToolGroup[];
  toolCallCount: number;
}

export interface MomentToolGroup {
  name: string;
  rows: MomentToolRow[];
}

export interface MomentToolRow {
  id: string;
  activityId: string;
  toolCallId: string;
  toolName: string;
  status: 'running' | 'success' | 'error';
  createdAt: string;
  summary?: string | undefined;
}

/** A lightweight concurrent activity row (Level C). */
export interface MomentAmbientRow {
  id: string;
  activityId: string;
  delegateId: string;
  country: string;
  label: string;
  pastLabel: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: string | undefined;
}

export interface MomentResultCard {
  id: string;
  title: string;
  body?: string | undefined;
  committedAt: string;
  status: 'success' | 'failed' | 'partial';
}

export interface MomentTechnical {
  id: string;
  label: string;
  text: string;
  time: string;
  severity: 'warning' | 'info';
}

export interface CommitteeMoment {
  id: string;
  step: number;
  stepLabel: string;
  kind: CommitteeMomentKind;
  headline: string;
  /** Earliest clock time among the moment's content. */
  time: string;
  publicCards: MomentPublicCard[];
  operationBundles: MomentOperationBundle[];
  concurrent?: MomentAmbientRow[] | undefined;
  result?: MomentResultCard | null;
  technical?: MomentTechnical | null;
}

export interface MomentStepVm {
  step: number;
  stepLabel: string;
  /** One concise outcome summary, e.g. "Motion passes 2–1". */
  summary: string;
  moments: CommitteeMoment[];
}

// ---------------------------------------------------------------------------
// Tool-call summarization (§10, §21.2)
// ---------------------------------------------------------------------------

const READ_TOOLS = new Set(['read_research_bank', 'read_conference_notes', 'read_transcript', 'inspect_current_state']);
const WRITE_TOOL_LABELS: Record<string, string> = {
  write_research_bank: 'research bank',
  write_conference_notes: 'conference notes',
};
const TERMINAL_TOOL_LABELS: Record<string, string> = {
  give_speech: 'Speech submitted for the record',
  cast_vote: 'Vote submitted',
  request_floor: 'Floor request submitted',
  raise_motion: 'Motion submitted',
  raise_point: 'Point raised',
  answer_point: 'Point answered',
  end_turn: 'Turn ended',
  end_preparation: 'Preparation ended',
};

function plural(count: number, singular: string, pluralForm?: string): string {
  return count === 1 ? `${count} ${singular}` : `${count} ${pluralForm ?? `${singular}s`}`;
}

function countInPayload(resultJson: string, key: string): number {
  try {
    const parsed = JSON.parse(resultJson) as { data?: Record<string, unknown> };
    const value = parsed.data?.[key];
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
}

function codePointsInPayload(resultJson: string): number | undefined {
  try {
    const parsed = JSON.parse(resultJson) as { data?: { codePoints?: unknown } };
    return typeof parsed.data?.codePoints === 'number' ? parsed.data.codePoints : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Aggregate an invocation's tool calls into semantic summary facts (§10):
 * repeated searches, note updates and context lookups collapse to one line
 * each; terminal actions keep their outcome. Never invents numbers that are
 * not in the recorded payloads.
 */
export function summarizeToolCalls(calls: ToolCallRecord[]): string[] {
  const facts: string[] = [];
  const searches = calls.filter((call) => call.name === 'search_sources');
  if (searches.length > 0) {
    const found = searches.reduce((total, call) => total + countInPayload(call.resultJson, 'results'), 0);
    facts.push(`${plural(searches.length, 'source query')} · ${found === 0 ? 'no results found' : plural(found, 'result', 'results')} found`);
  }
  const sourceReads = calls.filter((call) => call.name === 'read_source').length;
  if (sourceReads > 0) facts.push(plural(sourceReads, 'source read'));
  const contextReads = calls.filter((call) => READ_TOOLS.has(call.name)).length;
  if (contextReads > 0) facts.push(plural(contextReads, 'context lookup'));
  for (const [toolName, label] of Object.entries(WRITE_TOOL_LABELS)) {
    const writes = calls.filter((call) => call.name === toolName);
    if (writes.length === 0) continue;
    const points = writes.reduce<number | undefined>((total, call) => {
      const part = codePointsInPayload(call.resultJson);
      if (part === undefined) return total;
      return (total ?? 0) + part;
    }, undefined);
    const updated = writes.length === 1 ? 'updated once' : `updated ${writes.length} times`;
    facts.push(points === undefined ? `${label} ${updated}` : `${label} ${updated} · ${points} code points added`);
  }
  for (const call of calls) {
    const terminal = TERMINAL_TOOL_LABELS[call.name];
    if (terminal) {
      facts.push(terminal);
      break;
    }
  }
  return facts;
}

function buildToolGroup(rows: MomentToolRow[]): MomentToolGroup[] {
  const groups: MomentToolGroup[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && last.name === row.toolName) {
      last.rows.push(row);
    } else {
      groups.push({ name: row.toolName, rows: [row] });
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Moment building
// ---------------------------------------------------------------------------

/** §Phase-5: COTW speeches use the standard speech component (§16.4). */
const SPEECH_TYPES = new Set(['speech.delivered', 'cotw.speech_committed']);
const MOTION_TYPES = new Set(['motion.submitted']);
const POINT_TYPES = new Set(['point.raised']);
const RULING_TYPES = new Set(['point.answered', 'chair.point_ruled', 'chair.point_rejected']);
const VOTE_OPEN_TYPES = new Set(['chair.ballot_opened', 'motion.ballot_closed']);
const RESULT_TYPES = new Set(['chair.ballot_result', 'chair.motion_rejected', 'motion.window_closed', 'motion.ordered']);
const RECOGNITION_TYPES = new Set(['chair.speaker_recognized', 'chair.procedural_absence', 'chair.no_speakers']);
const PRESENTATION_TYPES = new Set(['document.presentation_committed', 'document.presentation_absent']);
const QUESTION_TYPES = new Set(['document.question_selected', 'document.question_answered', 'document.question_unanswered', 'document.no_questions']);

/** Strong anchors flush any open grouping; weaker types group by run. */
function isStrongAnchor(type: string): boolean {
  return SPEECH_TYPES.has(type) || MOTION_TYPES.has(type) || POINT_TYPES.has(type) || RULING_TYPES.has(type) || VOTE_OPEN_TYPES.has(type);
}

function headlineFor(kind: CommitteeMomentKind, cards: MomentPublicCard[], firstBundle: MomentOperationBundle | undefined, count: number): string {
  switch (kind) {
    case 'speech': {
      const first = cards[0];
      if (!first) return 'Speech delivered';
      // cotw.speech_committed has no label entry; the substance is a
      // delivered speech, marked as COTW by the stream chip (§16.4).
      return first.event.type === 'cotw.speech_committed' ? 'Speech delivered' : (first.label ?? 'Speech delivered');
    }
    case 'motion':
      return count > 1 ? plural(count, 'motion', 'motions') + ' submitted' : 'Motion submitted';
    case 'point_of_order':
      return count > 1 ? 'Points of order' : 'Point of order';
    case 'ruling':
      return 'Chair ruling';
    case 'vote':
      return count > 1 ? `${count} votes cast` : 'Vote cast';
    case 'phase_transition':
      return cards[0]?.label ?? 'Proceedings';
    case 'delegate_preparation':
      return firstBundle ? firstBundle.pastLabel : 'Delegate preparation';
    case 'technical_exception':
      return cards[0]?.label ?? 'Technical notice';
    case 'document_presentation':
      return count > 1 ? 'Draft resolution presentations' : 'Draft resolution presentation';
    case 'question_exchange':
      return count > 1 ? 'Question exchanges' : 'Question exchange';
  }
}

function resultForEvent(event: TraceEvent): MomentResultCard {
  const failed = /fail|reject|no further|absent/i.test(event.content);
  return {
    id: `result-${event.id}`,
    title: event.type === 'chair.ballot_result' ? event.content : eventLabel(event.type),
    body: event.type === 'chair.ballot_result' ? undefined : event.content,
    committedAt: event.createdAt,
    status: failed ? 'failed' : 'success',
  };
}

function technicalForEvent(event: TraceEvent): MomentTechnical {
  const warning = /error|failed|absence|rejected|unanswered|limit|forced|cutoff|compacted/i.test(event.type);
  return {
    id: `tech-${event.id}`,
    label: eventLabel(event.type),
    text: event.content,
    time: event.createdAt,
    severity: warning ? 'warning' : 'info',
  };
}

type MomentGroup = {
  kind: CommitteeMomentKind;
  headline: string;
  cards: MomentPublicCard[];
  bundles: MomentOperationBundle[];
  concurrent: MomentAmbientRow[] | undefined;
  result: MomentResultCard | null;
  technical: MomentTechnical | null;
  time: string;
  lastType: string;
};

function groupTime(group: MomentGroup): string {
  return group.time;
}

function momentFromGroup(group: MomentGroup, step: number, stepLabel: string): CommitteeMoment {
  return {
    id: `moment-${step}-${group.kind}-${group.cards[0]?.event.id ?? group.bundles[0]?.id ?? group.time}`,
    step,
    stepLabel,
    kind: group.kind,
    headline: group.headline,
    time: group.time,
    publicCards: group.cards,
    operationBundles: group.bundles,
    concurrent: group.concurrent,
    result: group.result,
    technical: group.technical,
  };
}

type SummaryInput = {
  kind: CommitteeMomentKind;
  result: MomentResultCard | null | undefined;
  cards: MomentPublicCard[];
  bundles: MomentOperationBundle[];
};

/**
 * One concise step summary (§12.1): the outcome result first, then composed
 * facts. Only genuine preparation bundles count as "delegations prepared";
 * listener batches and unattached work contribute nothing.
 */
function summarizeStep(groups: SummaryInput[], invocationById: Map<string, Invocation>): string {
  const summaryParts: string[] = [];
  const result = groups.flatMap((group) => (group.result ? [group.result] : []))[0];
  if (result) {
    summaryParts.push(result.title);
  }
  const countKind = (kind: CommitteeMomentKind, singular: string, pluralForm: string) => {
    const count = groups.reduce((total, group) => total + (group.kind === kind ? group.cards.length : 0), 0);
    if (count === 0) return;
    summaryParts.push(count === 1 ? `1 ${singular}` : `${count} ${pluralForm}`);
  };
  countKind('speech', 'speech delivered', 'speeches delivered');
  countKind('motion', 'motion submitted', 'motions submitted');
  countKind('point_of_order', 'point raised', 'points raised');
  countKind('vote', 'vote cast', 'votes cast');
  const recognitions = groups
    .filter((group) => group.kind === 'phase_transition')
    .reduce((total, group) => total + group.cards.filter((card) => card.event.type === 'chair.speaker_recognized').length, 0);
  if (recognitions > 0) summaryParts.push(recognitions === 1 ? '1 delegation recognized' : `${recognitions} delegations recognized`);
  const prepDelegates = groups
    .filter((group) => group.kind === 'delegate_preparation')
    .reduce((total, group) => {
      const prep = group.bundles.filter((bundle) => (invocationById.get(bundle.activityId)?.reason ?? '').startsWith('preparation'));
      return total + new Set(prep.map((bundle) => bundle.delegateId)).size;
    }, 0);
  if (prepDelegates > 0) summaryParts.push(prepDelegates === 1 ? '1 delegation prepared' : `${prepDelegates} delegations prepared`);
  return summaryParts.join(' · ');
}

/**
 * Group raw events, invocations and tool calls into committee moments
 * (instructions-v5.md §6, §21.2). Public events dominate; private work
 * becomes summarized operation bundles and concurrent clusters; system
 * events become Level D technical notices. The workspace is always
 * omniscient: private content is always derived.
 */
export function buildCommitteeMoments(
  events: TraceEvent[],
  invocations: Invocation[],
  toolCalls: ToolCallRecord[],
  steps: ResolutionStep[],
  delegates: Delegate[],
  traces: InvocationTrace[],
): MomentStepVm[] {
  const phaseByStep = new Map<number, string>();
  for (const step of steps) phaseByStep.set(step.stepSeq, stepPhaseGroup(step.type));

  const delegateById = new Map<string, Delegate>();
  for (const delegate of delegates) delegateById.set(delegate.id, delegate);
  const countryOf = (delegateId: string | null | undefined): string => {
    if (!delegateId) return 'Chair';
    return delegateById.get(delegateId)?.country ?? delegateId;
  };

  const eventsByStep = new Map<number, TraceEvent[]>();
  for (const event of events) {
    const step = stepFromEventId(event.stepId);
    const list = eventsByStep.get(step) ?? [];
    list.push(event);
    eventsByStep.set(step, list);
  }
  for (const list of eventsByStep.values()) list.sort((a, b) => a.eventSeq - b.eventSeq);

  const publicEvents = events.filter((event) => event.visibility === 'public');

  const invocationsByStep = new Map<number, Invocation[]>();
  for (const invocation of invocations) {
    const step = invocationStep(invocation);
    const list = invocationsByStep.get(step) ?? [];
    list.push(invocation);
    invocationsByStep.set(step, list);
  }
  for (const list of invocationsByStep.values()) list.sort((a, b) => a.created_at.localeCompare(b.created_at));

  const callsByInvocation = new Map<string, ToolCallRecord[]>();
  const toolCallsByStep = new Map<number, ToolCallRecord[]>();
  const invocationById = new Map<string, Invocation>();
  for (const invocation of invocations) invocationById.set(invocation.id, invocation);
  for (const call of toolCalls) {
    const invocation = invocationById.get(call.invocationId);
    const step = invocation ? invocationStep(invocation) : 0;
    const list = callsByInvocation.get(call.invocationId) ?? [];
    list.push(call);
    callsByInvocation.set(call.invocationId, list);
    const stepList = toolCallsByStep.get(step) ?? [];
    stepList.push(call);
    toolCallsByStep.set(step, stepList);
  }
  for (const list of callsByInvocation.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  // §audit PERF-11: relational joins are pre-indexed once — never re-solved
  // per invocation/event (completion, commit-time, activity association).
  const traceByInvocationId = new Map<string, InvocationTrace>();
  for (const trace of traces) traceByInvocationId.set(trace.invocationId, trace);
  const stepBySeq = new Map<number, ResolutionStep>();
  for (const step of steps) stepBySeq.set(step.stepSeq, step);
  const publicCommitByStepAndActor = new Map<string, string>();
  for (const event of publicEvents) {
    if (!event.actorId) continue;
    const key = `${stepFromEventId(event.stepId)}:${event.actorId}`;
    const current = publicCommitByStepAndActor.get(key);
    if (current === undefined || event.createdAt < current) publicCommitByStepAndActor.set(key, event.createdAt);
  }
  const invocationByStepActorReason = new Map<string, Invocation>();
  for (const invocation of invocations) {
    if (invocation.reason !== 'recognized_speech' && invocation.reason !== 'motion_intent') continue;
    invocationByStepActorReason.set(`${invocationStep(invocation)}:${invocation.delegate_id}:${invocation.reason}`, invocation);
  }

  const buildBundle = (invocation: Invocation): MomentOperationBundle => {
    const calls = callsByInvocation.get(invocation.id) ?? [];
    const completedAt = completedAtForIndexed(traceByInvocationId, invocation);
    const committedAt = commitTimeForIndexed(publicCommitByStepAndActor, stepBySeq, invocation);
    const timing: EventTiming = { startedAt: invocation.created_at };
    if (completedAt !== undefined) timing.completedAt = completedAt;
    if (committedAt !== undefined) timing.committedAt = committedAt;
    const toolGroups = buildToolGroup(
      calls.map((call) => ({
        id: `tool-${call.id}`,
        activityId: call.invocationId,
        toolCallId: call.providerCallId,
        toolName: call.name,
        status: toolRowStatus(call.status),
        createdAt: call.createdAt,
        summary: toolSummaryFor(call.resultJson, call.name),
      })),
    );
    return {
      id: `amb-${invocation.id}`,
      activityId: invocation.id,
      step: invocationStep(invocation),
      delegateId: invocation.delegate_id,
      country: countryOf(invocation.delegate_id),
      presentLabel: ambientLabel(invocation.reason),
      pastLabel: ambientPastLabel(invocation.reason),
      status: invocationRowStatus(invocation.status),
      timing,
      summaryFacts: summarizeToolCalls(calls),
      toolGroups,
      toolCallCount: calls.length,
    };
  };

  const stepNumbers = new Set([...eventsByStep.keys(), ...invocationsByStep.keys()]);
  const stepsVm: MomentStepVm[] = [];
  for (const step of [...stepNumbers].sort((a, b) => a - b)) {
    const stepLabel = phaseByStep.get(step) ?? 'SESSION';
    const stepEvents = eventsByStep.get(step) ?? [];
    const stepInvocations = invocationsByStep.get(step) ?? [];
    const bundles = stepInvocations.map(buildBundle);

    const groups: MomentGroup[] = [];
    let open: MomentGroup | null = null;
    const flush = () => {
      if (open) {
        groups.push(open);
        open = null;
      }
    };
    const pushCard = (kind: CommitteeMomentKind, card: MomentPublicCard, headline: string) => {
      if (open && open.kind === kind && !isStrongAnchor(card.event.type)) {
        open.cards.push(card);
        if (card.event.createdAt < open.time) open.time = card.event.createdAt;
        open.lastType = card.event.type;
        return;
      }
      flush();
      open = {
        kind,
        headline,
        cards: [card],
        bundles: [],
        concurrent: undefined,
        result: null,
        technical: null,
        time: card.event.createdAt,
        lastType: card.event.type,
      };
    };

    for (const event of stepEvents) {
      const label = eventLabel(event.type);
      if (event.visibility === 'system' || event.visibility === 'delegate_private') {
        flush();
        open = {
          kind: 'technical_exception',
          headline: label,
          cards: [],
          bundles: [],
          concurrent: undefined,
          result: null,
          technical: technicalForEvent(event),
          time: event.createdAt,
          lastType: event.type,
        };
        flush();
        continue;
      }
      const activityId = activityForEventIndexed(invocationByStepActorReason, event)?.id;
      const card: MomentPublicCard = { id: `evt-${event.id}`, event, label, activityId };
      if (RESULT_TYPES.has(event.type)) {
        if (open && (open.kind === 'vote' || open.kind === 'motion' || open.kind === 'ruling')) {
          open.result = resultForEvent(event);
          open.time = open.time < event.createdAt ? open.time : event.createdAt;
          continue;
        }
        flush();
        open = {
          kind: 'phase_transition',
          headline: label,
          cards: [card],
          bundles: [],
          concurrent: undefined,
          result: resultForEvent(event),
          technical: null,
          time: event.createdAt,
          lastType: event.type,
        };
        flush();
        continue;
      }
      if (SPEECH_TYPES.has(event.type)) {
        pushCard('speech', card, headlineFor('speech', [card], undefined, 1));
        continue;
      }
      if (MOTION_TYPES.has(event.type)) {
        pushCard('motion', card, headlineFor('motion', [card], undefined, 1));
        continue;
      }
      if (POINT_TYPES.has(event.type)) {
        pushCard('point_of_order', card, headlineFor('point_of_order', [card], undefined, 1));
        continue;
      }
      if (RULING_TYPES.has(event.type)) {
        pushCard('ruling', card, 'Chair ruling');
        continue;
      }
      if (PRESENTATION_TYPES.has(event.type)) {
        pushCard('document_presentation', card, headlineFor('document_presentation', [card], undefined, 1));
        continue;
      }
      if (QUESTION_TYPES.has(event.type)) {
        pushCard('question_exchange', card, headlineFor('question_exchange', [card], undefined, 1));
        continue;
      }
      if (VOTE_OPEN_TYPES.has(event.type)) {
        pushCard('vote', card, headlineFor('vote', [card], undefined, 1));
        continue;
      }
      if (event.type === 'vote.cast') {
        if (open && open.kind === 'vote') {
          open.cards.push(card);
          if (card.event.createdAt < open.time) open.time = card.event.createdAt;
          open.lastType = event.type;
        } else {
          pushCard('vote', card, headlineFor('vote', [card], undefined, 1));
        }
        continue;
      }
      if (RECOGNITION_TYPES.has(event.type)) {
        if (open && open.kind === 'phase_transition' && open.lastType === event.type) {
          open.cards.push(card);
          if (card.event.createdAt < open.time) open.time = card.event.createdAt;
        } else {
          pushCard('phase_transition', card, label);
        }
        continue;
      }
      if (open && open.kind === 'phase_transition' && open.lastType === event.type) {
        open.cards.push(card);
        if (card.event.createdAt < open.time) open.time = card.event.createdAt;
        continue;
      }
      pushCard('phase_transition', card, label);
    }
    flush();

    // Attach private operations to their anchors (Level B/C).
    // §audit PERF-11: anchor lookup indexed by kind — never rescanned per bundle.
    const groupsByKind = new Map<CommitteeMomentKind, MomentGroup[]>();
    for (const group of groups) {
      const list = groupsByKind.get(group.kind) ?? [];
      list.push(group);
      groupsByKind.set(group.kind, list);
    }
    const findAnchorIndexed = (bundle: MomentOperationBundle, reason: string): MomentGroup | null => {
      const sameDelegate = (group: MomentGroup) => group.cards.some((card) => card.event.actorId === bundle.delegateId);
      switch (reason) {
        case 'recognized_speech':
          return (groupsByKind.get('speech') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'motion_intent':
          return (groupsByKind.get('motion') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'formal_point':
          return (groupsByKind.get('point_of_order') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'answer_directed_point':
          return (groupsByKind.get('ruling') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'procedural_vote':
          return (groupsByKind.get('vote') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'floor_intent':
          return (groupsByKind.get('phase_transition') ?? []).find((group) => sameDelegate(group)) ?? null;
        case 'listen_to_utterance':
          return (groupsByKind.get('speech') ?? [])[0] ?? null;
        default:
          return null;
      }
    };
    const listeners: MomentOperationBundle[] = [];
    {
      const prepBundles: MomentOperationBundle[] = [];
      const unattached: MomentOperationBundle[] = [];
      for (const bundle of bundles) {
        const reason = invocationById.get(bundle.activityId)?.reason ?? '';
        if (reason.startsWith('preparation')) {
          prepBundles.push(bundle);
          continue;
        }
        // Listeners only ever appear as a concurrent cluster around a speech
        // (or as their own batch moment); never as operation bundles.
        if (reason === 'listen_to_utterance') {
          listeners.push(bundle);
          continue;
        }
        const anchor = findAnchorIndexed(bundle, reason);
        if (anchor) {
          anchor.bundles.push(bundle);
          if ((bundle.timing.startedAt ?? '') < anchor.time) anchor.time = bundle.timing.startedAt ?? anchor.time;
        } else {
          unattached.push(bundle);
        }
      }
      if (prepBundles.length > 0) {
        const first = prepBundles[0]!;
        const delegatesCount = new Set(prepBundles.map((bundle) => bundle.delegateId)).size;
        groups.unshift({
          kind: 'delegate_preparation',
          headline: delegatesCount > 1 ? `${delegatesCount} delegations preparing` : `${first.country} preparing`,
          cards: [],
          bundles: prepBundles,
          concurrent: undefined,
          result: null,
          technical: null,
          time: prepBundles.reduce((min, bundle) => (min === '' || (bundle.timing.startedAt ?? '') < min ? (bundle.timing.startedAt ?? '') : min), ''),
          lastType: 'preparation',
        });
      }
      if (unattached.length > 0) {
        const first = unattached[0]!;
        groups.push({
          kind: 'delegate_preparation',
          headline: first.pastLabel,
          cards: [],
          bundles: unattached,
          concurrent: undefined,
          result: null,
          technical: null,
          time: unattached.reduce((min, bundle) => (min === '' || (bundle.timing.startedAt ?? '') < min ? (bundle.timing.startedAt ?? '') : min), ''),
          lastType: 'unattached',
        });
      }
    }

    // Concurrent clusters: listeners around a speech in the same step (§7.3).
    if (listeners.length > 0) {
      const speechMoment = groups.find((group) => group.kind === 'speech');
      const speakerId = speechMoment?.cards[0]?.event.actorId ?? null;
      const rows: MomentAmbientRow[] = [];
      for (const bundle of listeners) {
        if (bundle.delegateId === speakerId) continue;
        rows.push({
          id: bundle.id,
          activityId: bundle.activityId,
          delegateId: bundle.delegateId,
          country: bundle.country,
          label: bundle.presentLabel,
          pastLabel: bundle.pastLabel,
          status: bundle.status === 'running' ? 'running' : bundle.status === 'failed' ? 'failed' : 'completed',
          startedAt: bundle.timing.startedAt,
        });
      }
      if (speechMoment && rows.length > 0) {
        speechMoment.concurrent = rows;
      } else if (!speechMoment && rows.length > 0) {
        // Listener batch without a speech anchor in the same step: its own
        // private-work moment (Level B).
        groups.push({
          kind: 'delegate_preparation',
          headline: rows[0]!.pastLabel,
          cards: [],
          bundles: rows.map((row) => bundles.find((bundle) => bundle.id === row.id)!),
          concurrent: undefined,
          result: null,
          technical: null,
          time: rows.reduce((min, row) => (min === '' || (row.startedAt ?? '') < min ? (row.startedAt ?? '') : min), ''),
          lastType: 'listener-batch',
        });
      }
    }

    // Steps with no content at all are omitted.
    if (groups.length === 0) continue;

    const moments = groups
      .sort((a, b) => (groupTime(a) < groupTime(b) ? -1 : groupTime(a) > groupTime(b) ? 1 : 0))
      .map((group) => momentFromGroup(group, step, stepLabel));

    stepsVm.push({
      step,
      stepLabel,
      summary: summarizeStep(groups, invocationById),
      moments,
    });
  }

  // Cross-step concurrent clusters (§7.3): this engine runs listeners in the
  // batch step AFTER the speech; the story places them beside the speech.
  // Listener bundles move from their own step into the preceding speech
  // moment as concurrent rows, keeping their execution timestamps.
  const reasonOf = (bundle: MomentOperationBundle): string =>
    invocationById.get(bundle.activityId)?.reason ?? '';
  for (let index = 1; index < stepsVm.length; index += 1) {
    const stepVm = stepsVm[index]!;
    const speechVm = stepsVm[index - 1]!;
    const speechMoment = speechVm.moments.find((moment) => moment.kind === 'speech');
    if (!speechMoment) continue;
    const speakerId = speechMoment.publicCards[0]?.event.actorId ?? null;
    const moved: MomentOperationBundle[] = [];
    for (const moment of stepVm.moments) {
      if (moment.kind !== 'delegate_preparation') continue;
      const listeners = moment.operationBundles.filter(
        (bundle) => reasonOf(bundle) === 'listen_to_utterance' && bundle.delegateId !== speakerId,
      );
      if (listeners.length === 0) continue;
      moved.push(...listeners);
      moment.operationBundles = moment.operationBundles.filter((bundle) => !listeners.includes(bundle));
      if (moment.operationBundles.length === 0 && moment.publicCards.length === 0 && !moment.technical) {
        moment.concurrent = undefined;
      }
    }
    if (moved.length === 0) continue;
    const rows: MomentAmbientRow[] = moved.map((bundle) => ({
      id: bundle.id,
      activityId: bundle.activityId,
      delegateId: bundle.delegateId,
      country: bundle.country,
      label: bundle.presentLabel,
      pastLabel: bundle.pastLabel,
      status: bundle.status === 'running' ? 'running' : bundle.status === 'failed' ? 'failed' : 'completed',
      startedAt: bundle.timing.startedAt,
    }));
    speechMoment.concurrent = [...(speechMoment.concurrent ?? []), ...rows];
    // Drop moments that lost all content to the cluster, and refresh the
    // source step's summary (the listener batch no longer "prepares").
    const before = stepVm.moments.length;
    stepVm.moments = stepVm.moments.filter(
      (moment) => moment.operationBundles.length > 0 || moment.publicCards.length > 0 || moment.technical !== null,
    );
    if (stepVm.moments.length !== before) {
      stepVm.summary = summarizeStep(
        stepVm.moments.map((moment) => ({
          kind: moment.kind,
          result: moment.result,
          cards: moment.publicCards,
          bundles: moment.operationBundles,
        })),
        invocationById,
      );
    }
  }
  return stepsVm;
}

/** Find the moment a private operation belongs to (its public anchor). */
function findAnchor(
  groups: MomentGroup[],
  bundle: MomentOperationBundle,
  reason: string,
): MomentGroup | null {
  const sameDelegate = (group: MomentGroup) => group.cards.some((card) => card.event.actorId === bundle.delegateId);
  switch (reason) {
    case 'recognized_speech':
      return groups.find((group) => group.kind === 'speech' && sameDelegate(group)) ?? null;
    case 'motion_intent':
      return groups.find((group) => group.kind === 'motion' && sameDelegate(group)) ?? null;
    case 'formal_point':
      return groups.find((group) => group.kind === 'point_of_order' && sameDelegate(group)) ?? null;
    case 'answer_directed_point':
      return groups.find((group) => group.kind === 'ruling' && sameDelegate(group)) ?? null;
    case 'procedural_vote':
      return groups.find((group) => group.kind === 'vote' && sameDelegate(group)) ?? null;
    case 'floor_intent':
      return groups.find((group) => group.kind === 'phase_transition' && sameDelegate(group)) ?? null;
    case 'listen_to_utterance':
      return groups.find((group) => group.kind === 'speech') ?? null;
    default:
      return null;
  }
}

/** Total moment count across all steps (stream header count). */
export function countMoments(stepsVm: MomentStepVm[]): number {
  return stepsVm.reduce((total, step) => total + step.moments.length, 0);
}

/**
 * Default opening step (§12.3, §24.1): a completed run opens at the latest
 * substantive moment — the last step containing a public anchor — with
 * earlier steps collapsed. Live runs open at the current step.
 */
export function defaultOpenStep(stepsVm: MomentStepVm[], runStepSeq: number, terminal: boolean): number {
  if (terminal) {
    for (let index = stepsVm.length - 1; index >= 0; index -= 1) {
      const step = stepsVm[index];
      if (step && step.moments.some((moment) => moment.publicCards.length > 0)) return step.step;
    }
    return stepsVm.at(-1)?.step ?? runStepSeq;
  }
  return runStepSeq;
}

// §audit PERF-11: indexed variants of the scan helpers — the moments builder
// passes pre-built join maps so nothing re-scans the full collections.
function completedAtForIndexed(traceByInvocationId: Map<string, InvocationTrace>, invocation: Invocation): string | undefined {
  return traceByInvocationId.get(invocation.id)?.messages.at(-1)?.createdAt;
}
function commitTimeForIndexed(
  publicCommitByStepAndActor: Map<string, string>,
  stepBySeq: Map<number, ResolutionStep>,
  invocation: Invocation,
): string | undefined {
  const step = invocationStep(invocation);
  const earliest = publicCommitByStepAndActor.get(`${step}:${invocation.delegate_id}`);
  if (earliest !== undefined) return earliest;
  const stepRow = stepBySeq.get(step);
  if ((stepRow?.status === 'committed' || stepRow?.status === 'completed') && stepRow.completedAt) return stepRow.completedAt;
  return undefined;
}
function activityForEventIndexed(
  invocationByStepActorReason: Map<string, Invocation>,
  event: TraceEvent,
): Invocation | undefined {
  if (!event.actorId) return undefined;
  const reasons: Record<string, string[]> = {
    'speech.delivered': ['recognized_speech'],
    'motion.submitted': ['motion_intent'],
  };
  const wanted = reasons[event.type];
  if (!wanted) return undefined;
  for (const reason of wanted) {
    const found = invocationByStepActorReason.get(`${stepFromEventId(event.stepId)}:${event.actorId}:${reason}`);
    if (found) return found;
  }
  return undefined;
}
