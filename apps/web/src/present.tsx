import type { ReactElement, ReactNode } from 'react';
import type { StatusTone } from './components/primitives.js';
import type { ContextReading, ProceduralState, Run } from './types.js';

/** Default provider context ceiling (directive §1.7). */
export const CONTEXT_CEILING = 300_000;

/** Human-readable labels for internal event types (directive §21.3). */
export const EVENT_LABELS: Record<string, string> = {
  'run.completed': 'Run completed',
  'chair.caucus_closed': 'Caucus closed',
  'chair.caucus_opened': 'Caucus opened',
  'chair.fallback_caucus': 'Chair fallback caucus',
  'listener_batch.completed': 'Listener batch completed',
  'speech.delivered': 'Speech delivered',
  'chair.speaker_recognized': 'Speaker recognized',
  'chair.speech_cutoff': 'Speech cutoff',
  'chair.procedural_absence': 'Procedural absence',
  'chair.motion_rejected': 'Motion rejected',
  'chair.point_answered': 'Point answered',
  'chair.point_ruled': 'Point ruled',
  'chair.point_rejected': 'Point rejected',
  'chair.point_unanswered': 'Point unanswered',
  'chair.no_speakers': 'No speakers',
  'motion.window_closed': 'Motion window closed',
  'motion.ordered': 'Motions ordered',
  'motion.ballot_closed': 'Ballot closed',
  'motion.submitted': 'Motion submitted',
  'motion.no_action': 'No motions',
  'vote.cast': 'Vote cast',
  'chair.ballot_opened': 'Ballot opened',
  'chair.ballot_result': 'Ballot result',
  'point.raised': 'Point raised',
  'point.answered': 'Point answered',
  'preparation.completed': 'Preparation completed',
  'preparation.research_limit': 'Research limit reached',
  'preparation.forced_closed': 'Preparation forced closed',
  'preparation.continuation': 'Preparation continuation',
  'preparation.delegate_closed': 'Delegate preparation closed',
  'research.updated': 'Research updated',
  'session.compacted': 'Session compacted',
  'caucus.time_expired': 'Caucus time expired',
  'caucus.no_speakers': 'No speakers',
  'speech.absent': 'Delegate absent',
  'speaker.recognition_ready': 'Recognition ready',
  'conference.reset_completed': 'Conference reset',
  'session.draft_resolution_presentation_opened': 'Presentation opened',
  'session.draft_resolution_presentation_closed': 'Presentation closed',
  'document.presentation_committed': 'Presentation committed',
  'document.presentation_absent': 'Presentation absent',
  'document.question_selected': 'Question selected',
  'document.question_answered': 'Question answered',
  'document.question_unanswered': 'Question unanswered',
  'document.no_questions': 'No questions',
  'roll_call.opened': 'Roll call opened',
  'roll_call.response': 'Roll call response',
  'roll_call.progress': 'Roll call responses recorded',
  'roll_call.closed': 'Roll call closed',
  'gsl.opened': 'GSL opened',
  'gsl.requested': 'GSL requested',
  'gsl.approved': 'GSL approved',
  'gsl.removed': 'GSL removed',
  'gsl.recognized': 'Speaker recognized',
  'gsl.speech_delivered': 'GSL speech delivered',
  'gsl.speeches_delivered': 'GSL speeches delivered',
  'gsl.threshold_reached': 'Speaker threshold reached — motions open',
  'gsl.progress': 'GSL activity recorded',
  'gsl.awaiting_speakers': 'GSL awaiting speakers',
  'gsl.no_speakers': 'No GSL speakers',
  'gsl.closed': 'GSL closed',
  'preparation.round_completed': 'Preparation round complete',
  'preparation.provider_paused': 'Preparation paused — provider unavailable',
  'preparation.returned_for_revision': 'Preparation returned for revision',
  'proceeding_block.closed': 'Proceeding block closed',
  'scheduled_session.completed': 'Session completed',
};

/** Human-readable labels for invocation reason keys. */
export const REASON_LABELS: Record<string, string> = {
  preparation_research: 'Research preparation',
  preparation_finalize: 'Finalize preparation',
  motion_intent: 'Motion proposal',
  procedural_vote: 'Procedural vote',
  floor_intent: 'Floor request',
  recognized_speech: 'Speech',
  listen_to_utterance: 'Listen to speech',
  draft_resolution_presentation: 'Present draft resolution',
  draft_resolution_question: 'Ask draft resolution question',
  draft_resolution_answer: 'Answer draft resolution question',
  formal_point: 'Formal point',
  answer_directed_point: 'Answer point',
};

export function eventLabel(type: string): string {
  if (EVENT_LABELS[type]) return EVENT_LABELS[type];
  const readable = type.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  return readable ? titleText(readable) : 'Committee update';
}

export function humanReason(reason: string): string {
  return REASON_LABELS[reason] ?? reason.split('_').map(titleText).join(' ');
}

function titleText(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function title(value: string | undefined): string {
  return value?.replaceAll('_', ' ') ?? '—';
}

/** Actor label: delegate ids arrive as internal ids; show a readable short form. */
export function actorLabel(actorId: string | null | undefined): string | undefined {
  if (!actorId) return undefined;
  const match = /_del_(\d+)$/.exec(actorId);
  if (match?.[1]) return `Delegate ${match[1]}`;
  return actorId.includes('_') ? undefined : actorId;
}

/** Map engine statuses to the shared StatusIndicator tone (directive §6.7). */
export function statusTone(status: string | undefined): StatusTone {
  switch (status) {
    case 'completed':
    case 'validated':
    case 'prepared':
      return 'success';
    case 'failed':
    case 'format_failure':
    case 'hard_stop':
      return 'danger';
    case 'running':
    case 'pausing':
    case 'invoking':
    case 'preparing':
    case 'listening':
    case 'requesting':
      return 'active';
    case 'warning':
    case 'compact':
      return 'warning';
    default:
      return 'neutral';
  }
}

export function phaseLabel(phase: string | undefined): string {
  if (!phase) return '—';
  switch (phase) {
    case 'preparation':
      return 'Preparation';
    case 'conference_reset':
      return 'Conference reset';
    case 'roll_call':
      return 'Roll call';
    case 'gsl':
      return 'General Speakers List';
    case 'motion_window':
      return 'Collecting motions';
    case 'motion_validation':
      return 'Motions ordered';
    case 'motion_ballot':
      return 'Ballot';
    case 'session_execution':
      return 'Session';
    case 'note_passing':
      return 'Private notes';
    case 'document_review':
      return 'Documents';
    case 'run_complete':
      return 'Complete';
    default:
      return title(phase);
  }
}

/** §Phase-1 presentation adapter: the session stage augments the coarse run
 * phase — e.g. `moderated_caucus:speech`. Never persisted. */
export function displayPhase(
  run: { phase?: string } | undefined,
  state: { activeSession?: { kind?: string; stage?: string } | null } | undefined,
): string {
  if (run?.phase !== 'session_execution' || !state?.activeSession) return run?.phase ?? '—';
  return [String(state.activeSession.kind), String(state.activeSession.stage)].join(':');
}

export function contextPct(tokens: number, ceiling = CONTEXT_CEILING): number {
  return Math.max(0, Math.min(100, (tokens / ceiling) * 100));
}

export function pctLabel(pct: number): string {
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** Pretty-print a JSON string or object; returns the raw input when unparseable. */
export function prettyJson(raw: string | unknown): string {
  try {
    const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
  }
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Factual delegate status derived from engine facts (directive §1.6). */
export function delegateStatus(
  delegate: { id: string },
  run: Run | undefined,
  state: { activeSession?: { currentSpeakerId?: string | null; stage?: string } | null; prepared?: string[] } | undefined,
  invocations: Array<{ delegate_id: string; status: string; reason: string }>,
): string {
  if (run?.status === 'completed') return 'completed';
  const stage = run?.phase === 'session_execution' ? state?.activeSession?.stage : undefined;
  if (state?.activeSession?.currentSpeakerId === delegate.id) {
    if (stage === 'speech') return 'speaking';
    if (stage === 'listener_batch') return 'completed speech';
    return 'recognized';
  }
  const latest = invocations.filter((item) => item.delegate_id === delegate.id).at(-1);
  if (latest?.status === 'failed') return 'failed';
  if (latest?.status === 'running') {
    if (latest.reason.startsWith('preparation')) return 'preparing';
    if (latest.reason === 'listen_to_utterance') return 'listening';
    if (latest.reason === 'procedural_vote') return 'awaiting_vote';
    if (latest.reason === 'floor_intent') return 'requested_floor';
    return 'invoking';
  }
  if (state?.prepared?.includes(delegate.id)) return 'prepared';
  return 'idle';
}

export function contextLevel(reading: ContextReading): ContextReading['level'] {
  return reading.level;
}

function formatSeconds(totalSeconds: number): string {
  const whole = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Compact active clock for the workspace strip (§5.2). */
export function clockText(run: Run | undefined, state: ProceduralState | undefined): string | undefined {
  if (!run) return undefined;
  if (run.status === 'completed') {
    const start = Date.parse(run.createdAt);
    const end = Date.parse(run.updatedAt);
    if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
    return `Elapsed ${formatSeconds(Math.max(0, (end - start) / 1000))}`;
  }
  const inMotions = run.phase === 'motion_ballot' || run.phase === 'motion_validation' || run.phase === 'motion_window';
  const inSession = run.phase === 'session_execution';
  if (inSession && state?.activeSession) {
    return `${formatSeconds(Math.ceil(state.activeSession.remainingSeconds))} remaining`;
  }
  if (inMotions && state?.selectedMotionId) return undefined;
  return undefined;
}

/** Highest-utilization context reading. */
export function highestContextReading(readings: ContextReading[]): ContextReading | undefined {
  return [...readings].sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0];
}

// ---------------------------------------------------------------------------
// View models (directive §22.3)
// ---------------------------------------------------------------------------

export type RunSummaryViewModel = {
  displayName: string;
  shortId: string;
  statusLabel: string;
  statusTone: StatusTone;
  phaseLabel: string;
  executionModeLabel: string;
  modelLabel?: string;
  stepLabel: string;
  updatedLabel: string;
  rosterSize: number | undefined;
};

export type ActivityItemViewModel = {
  id: string;
  step: number;
  actorLabel?: string;
  eventLabel: string;
  summary: string;
  rawKey: string;
  timeLabel?: string;
  visibility: 'public' | 'private';
  tone: 'neutral' | 'info' | 'warning' | 'danger';
  callCount: number;
  toolCount: number;
};

/** Rebuild a run summary from a Run plus its scenario name (directive §22.3). */
export function toRunSummary(run: Run | undefined, scenarioName?: string, rosterSize?: number): RunSummaryViewModel | undefined {
  if (!run) return undefined;
  return {
    displayName: scenarioName ?? title(run.config?.scenarioId) ?? 'Run',
    shortId: `${run.id.slice(0, 11)}…${run.id.slice(-5)}`,
    statusLabel: title(run.status),
    statusTone: statusTone(run.status),
    phaseLabel: phaseLabel(run.phase),
    executionModeLabel: run.mode === 'provider' ? 'Provider' : 'Mock',
    modelLabel: run.config?.provider.model,
    stepLabel: String(run.stepSeq),
    updatedLabel: run.updatedAt,
    rosterSize,
  };
}

// ---------------------------------------------------------------------------
// Safe markdown subset renderer (directive §11.5, §22.5)
// Never uses dangerouslySetInnerHTML; a strict-by-construction allowlist.
// ---------------------------------------------------------------------------

type MdNode =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; children: MdNode[] }
  | { kind: 'italic'; children: MdNode[] }
  | { kind: 'code'; text: string };

function parseInline(source: string): MdNode[] {
  const nodes: MdNode[] = [];
  let buffer = '';
  let index = 0;
  const pushText = () => {
    if (buffer !== '') {
      nodes.push({ kind: 'text', text: buffer });
      buffer = '';
    }
  };
  while (index < source.length) {
    const rest = source.slice(index);
    if (rest.startsWith('**')) {
      const end = source.indexOf('**', index + 2);
      if (end !== -1) {
        pushText();
        nodes.push({ kind: 'bold', children: parseInline(source.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    } else if (rest.startsWith('*')) {
      const end = source.indexOf('*', index + 1);
      if (end !== -1) {
        pushText();
        nodes.push({ kind: 'italic', children: parseInline(source.slice(index + 1, end)) });
        index = end + 1;
        continue;
      }
    } else if (rest.startsWith('`')) {
      const end = source.indexOf('`', index + 1);
      if (end !== -1) {
        pushText();
        nodes.push({ kind: 'code', text: source.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
    }
    buffer += source[index];
    index += 1;
  }
  pushText();
  return nodes;
}

function inlineNodes(nodes: MdNode[]): ReactNode[] {
  return nodes.map((node, nodeIndex) => {
    switch (node.kind) {
      case 'text':
        return node.text;
      case 'bold':
        return <strong key={nodeIndex}>{inlineNodes(node.children)}</strong>;
      case 'italic':
        return <em key={nodeIndex}>{inlineNodes(node.children)}</em>;
      case 'code':
        return <code key={nodeIndex}>{node.text}</code>;
    }
  });
}

/** Render a safe markdown subset (headings, lists, paragraphs, inline emphasis/code, blockquote). */
export function renderMarkdown(source: string): ReactElement {
  const blocks: ReactNode[] = [];
  const lines = source.split('\n');
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let quote: string[] = [];
  const flushParagraph = (key: string) => {
    if (paragraph.length > 0) {
      blocks.push(<p key={key}>{inlineNodes(parseInline(paragraph.join(' ')))}</p>);
      paragraph = [];
    }
  };
  const flushQuote = (key: string) => {
    if (quote.length > 0) {
      blocks.push(<blockquote key={key}>{quote.map((line, index) => <p key={index}>{inlineNodes(parseInline(line))}</p>)}</blockquote>);
      quote = [];
    }
  };
  const flushList = (key: string) => {
    if (list) {
      const ListTag = list.ordered ? 'ol' : 'ul';
      blocks.push(
        <ListTag key={key}>
          {list.items.map((item, index) => <li key={index}>{inlineNodes(parseInline(item))}</li>)}
        </ListTag>,
      );
      list = null;
    }
  };
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? '';
    const trimmed = line.trim();
    const key = `b${lineIndex}`;
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph(key); flushQuote(key); flushList(key);
      const level = heading[1]!.length;
      const text = inlineNodes(parseInline(heading[2]!));
      blocks.push(level === 1 ? <h3 key={key}>{text}</h3> : level === 2 ? <h4 key={key}>{text}</h4> : <h5 key={key}>{text}</h5>);
      continue;
    }
    if (trimmed.startsWith('> ')) {
      flushParagraph(key); flushList(key);
      quote.push(trimmed.slice(2));
      continue;
    }
    const unordered = /^\s*[-*]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph(key); flushQuote(key);
      if (!list || (ordered ? !list.ordered : list.ordered) === false) {
        // close a list whose type changed
        if (list && (ordered ? !list.ordered : list.ordered)) {
          flushList(key);
        }
      }
      if (!list) list = { ordered: Boolean(ordered), items: [] };
      list.items.push((unordered?.[1] ?? ordered?.[1] ?? '').trim());
      continue;
    }
    if (trimmed === '') {
      flushParagraph(key); flushQuote(key); flushList(key);
      continue;
    }
    flushQuote(key); flushList(key);
    paragraph.push(trimmed);
  }
  flushParagraph('last'); flushQuote('last'); flushList('last');
  return <div className="markdown">{blocks}</div>;
}

// ---------------------------------------------------------------------------
// Committee workspace labels (implementation spec §A6/A9 + Appendix C)
// ---------------------------------------------------------------------------

/** ISO-3166 alpha-2 for roster countries; falls back to the first two letters. */
const COUNTRY_ISO: Record<string, string> = {
  China: 'CN',
  France: 'FR',
  India: 'IN',
  Russia: 'RU',
  'United States': 'US',
  'Russian Federation': 'RU',
  Germany: 'DE',
  'United Kingdom': 'GB',
  Japan: 'JP',
  Brazil: 'BR',
  Canada: 'CA',
};

export function countryCode(country: string): string {
  const code = COUNTRY_ISO[country];
  if (code) return code;
  const cleaned = country.replace(/[^a-zA-Z]/g, '').slice(0, 2).toUpperCase();
  return cleaned || '—';
}

/** Humanized invocation reason → ambient activity row label (§A6, Appendix C). */
export const AMBIENT_LABELS: Record<string, string> = {
  research_assignment: 'reviewing assigned research',
  preparation_finalization: 'finalizing the delegate brief',
  conference_session_reset: 'resetting the conference session',
  pass_diplomatic_note: 'writing a private diplomatic note',
  prepare_motion: 'preparing a motion',
  evaluate_motion: 'reviewing a motion',
  validate_and_order_motions: 'ordering the motions',
  cast_vote: 'casting a procedural vote',
  open_caucus: 'opening a caucus',
  request_floor: 'requesting the floor',
  recognize_speaker: 'recognizing a speaker',
  draft_speech: 'drafting a statement',
  deliver_speech: 'addressing the committee',
  listen_to_speech: 'following the debate',
  update_notes: 'updating conference notes',
  raise_point: 'raising a formal point',
  answer_point: 'answering a formal point',
  compact_delegate_session: 'organizing delegate memory',
  chair_ruling: 'recording a Chair ruling',
  complete_run: 'closing the session',
  deliberation_room_turn: 'writing to a negotiation room',
  administer_deliberation_room: 'coordinating a negotiation room',
  settle_deliberation_cycle: 'closing the negotiation cycle',
  request_cotw_floor: 'requesting the consultation floor',
  deliver_cotw_speech: 'addressing the consultation',
  listen_to_cotw_speech: 'following the consultation',
  present_draft_resolution: 'presenting a draft resolution',
  ask_draft_resolution_question: 'questioning a draft resolution',
  answer_draft_resolution_question: 'answering a draft question',
  preparation_research: 'consulting research bank',
  preparation_finalize: 'finalizing preparation',
  note_passing: 'reviewing private correspondence',
  motion_intent: 'preparing a motion',
  procedural_vote: 'casting a procedural vote',
  floor_intent: 'requesting the floor',
  recognized_speech: 'drafting a speech',
  listen_to_utterance: 'writing conference notes',
  formal_point: 'considering a formal point',
  answer_directed_point: 'drafting a response',
  request_gsl: 'requesting the floor to speak',
  submit_roll_call: 'casting the roll call vote',
  deliver_gsl_speech: 'delivering a GSL speech',
  substream_room_turn: 'writing to a negotiation room',
  substream_direct_response: 'replying in a negotiation room',
  substream_document_conflict: 'reviewing a document conflict',
  cotw_floor_intent: 'requesting the consultation floor',
  cotw_speech: 'preparing a consultation statement',
  cotw_listen: 'following the consultation',
  draft_resolution_presentation: 'preparing a draft presentation',
  draft_resolution_question: 'reviewing a draft resolution',
  draft_resolution_answer: 'preparing a draft response',
};

export function ambientLabel(reason: string): string {
  return AMBIENT_LABELS[reason] ?? humanReason(reason);
}

/** Past-tense operation label for completed/committed rows (spec §32). */
export const AMBIENT_PAST_LABELS: Record<string, string> = {
  research_assignment: 'reviewed assigned research',
  preparation_finalization: 'finalized the delegate brief',
  conference_session_reset: 'reset the conference session',
  pass_diplomatic_note: 'sent a private diplomatic note',
  prepare_motion: 'prepared a motion',
  evaluate_motion: 'reviewed a motion',
  validate_and_order_motions: 'ordered the motions',
  cast_vote: 'cast a procedural vote',
  open_caucus: 'opened a caucus',
  request_floor: 'requested the floor',
  recognize_speaker: 'recognized a speaker',
  draft_speech: 'drafted a statement',
  deliver_speech: 'addressed the committee',
  listen_to_speech: 'followed the debate',
  update_notes: 'updated conference notes',
  raise_point: 'raised a formal point',
  answer_point: 'answered a formal point',
  compact_delegate_session: 'organized delegate memory',
  chair_ruling: 'recorded a Chair ruling',
  complete_run: 'closed the session',
  deliberation_room_turn: 'wrote to a negotiation room',
  administer_deliberation_room: 'coordinated a negotiation room',
  settle_deliberation_cycle: 'closed the negotiation cycle',
  request_cotw_floor: 'requested the consultation floor',
  deliver_cotw_speech: 'addressed the consultation',
  listen_to_cotw_speech: 'followed the consultation',
  present_draft_resolution: 'presented a draft resolution',
  ask_draft_resolution_question: 'questioned a draft resolution',
  answer_draft_resolution_question: 'answered a draft question',
  preparation_research: 'consulted research bank',
  preparation_finalize: 'finalized preparation',
  note_passing: 'reviewed private correspondence',
  motion_intent: 'prepared a motion',
  procedural_vote: 'cast a procedural vote',
  floor_intent: 'requested the floor',
  recognized_speech: 'drafted a speech',
  listen_to_utterance: 'wrote conference notes',
  formal_point: 'considered a formal point',
  answer_directed_point: 'drafted a response',
  request_gsl: 'requested the floor to speak',
  submit_roll_call: 'responded to the roll call',
  deliver_gsl_speech: 'delivered a GSL speech',
  substream_room_turn: 'wrote to a negotiation room',
  substream_direct_response: 'replied in a negotiation room',
  substream_document_conflict: 'reviewed a document conflict',
  cotw_floor_intent: 'requested the consultation floor',
  cotw_speech: 'prepared a consultation statement',
  cotw_listen: 'followed the consultation',
  draft_resolution_presentation: 'prepared a draft presentation',
  draft_resolution_question: 'reviewed a draft resolution',
  draft_resolution_answer: 'prepared a draft response',
};

export function ambientPastLabel(reason: string): string {
  return AMBIENT_PAST_LABELS[reason] ?? ambientLabel(reason);
}

const ACTIVITY_COPY: Record<string, string[]> = {
  research_assignment: ['Reviewing assigned research', 'Checking background material', 'Building the research brief'],
  preparation_finalization: ['Organizing the delegate brief', 'Finalizing the position', 'Preparing conference notes'],
  conference_session_reset: ['Preparing the conference floor', 'Resetting the session', 'Opening a new conference phase'],
  pass_diplomatic_note: ['Drafting a diplomatic note', 'Writing to another delegation', 'Coordinating through a private channel'],
  prepare_motion: ['Considering a motion', 'Drafting a motion', 'Weighing a procedural move'],
  evaluate_motion: ['Reviewing the proposed motion', 'Checking the motion', 'Considering the motion'],
  validate_and_order_motions: ['Ordering the motions', 'Checking procedural priority', 'Organizing the motion queue'],
  cast_vote: ['Considering the ballot', 'Casting a vote', 'Reviewing the vote'],
  open_caucus: ['Opening the caucus', 'Moving into caucus', 'Starting delegate consultation'],
  request_floor: ['Waiting for recognition', 'Requesting the floor', 'Preparing to speak'],
  recognize_speaker: ['Recognizing the next speaker', 'Opening the floor', 'Calling on a delegate'],
  draft_speech: ['Contemplating a statement', 'Drafting a statement', 'Preparing remarks'],
  deliver_speech: ['Addressing the committee', 'Delivering a statement', 'Speaking to the floor'],
  listen_to_speech: ['Following the debate', 'Listening to the floor', 'Recording key points'],
  update_notes: ['Updating conference notes', 'Recording key points', 'Organizing notes'],
  raise_point: ['Considering a point', 'Reviewing procedure', 'Raising a formal point'],
  answer_point: ['Preparing a response', 'Reviewing the question', 'Answering a formal point'],
  compact_delegate_session: ['Organizing delegate memory', 'Condensing session context', 'Reviewing retained context'],
  chair_ruling: ['Recording a Chair ruling', 'Resolving a procedural question', 'Issuing a ruling'],
  complete_run: ['Closing the session', 'Finalizing the conference record', 'Completing the simulation'],
  deliberation_room_turn: ['Sending a room message', 'Sharing a room update', 'Writing to the negotiation room'],
  administer_deliberation_room: ['Coordinating the negotiation room', 'Managing room activity', 'Reviewing room progress'],
  settle_deliberation_cycle: ['Closing the negotiation cycle', 'Collecting room outcomes', 'Finalizing deliberation results'],
  request_cotw_floor: ['Requesting the consultation floor', 'Waiting to join the consultation', 'Seeking a consultation turn'],
  deliver_cotw_speech: ['Addressing the consultation', 'Delivering consultation remarks', 'Speaking to the consultation'],
  listen_to_cotw_speech: ['Following the consultation', 'Recording consultation notes', 'Listening to room statements'],
  present_draft_resolution: ['Presenting the draft resolution', 'Introducing the draft', 'Briefing the committee on the draft'],
  ask_draft_resolution_question: ['Reviewing the draft', 'Questioning a draft clause', 'Checking the proposed text'],
  answer_draft_resolution_question: ['Answering a draft question', 'Clarifying the proposed text', 'Responding on the draft'],
  preparation_research: ['Reviewing research', 'Checking background notes', 'Gathering context'],
  preparation_finalize: ['Organizing notes', 'Finalizing a position', 'Preparing a brief'],
  note_passing: ['Reviewing private correspondence', 'Considering a diplomatic note', 'Coordinating with another delegate'],
  motion_intent: ['Considering a motion', 'Drafting a motion', 'Weighing a motion'],
  procedural_vote: ['Considering the ballot', 'Casting a vote', 'Reviewing the vote'],
  floor_intent: ['Waiting for recognition', 'Requesting the floor', 'Preparing to speak'],
  recognized_speech: ['Contemplating a statement', 'Drafting a statement', 'Preparing remarks'],
  listen_to_utterance: ['Following the debate', 'Checking notes', 'Recording key points'],
  formal_point: ['Considering a point', 'Reviewing procedure', 'Preparing a point'],
  answer_directed_point: ['Preparing a response', 'Reviewing the question', 'Considering a reply'],
  substream_room_turn: ['Sending a room message', 'Sharing a room update', 'Writing to the negotiation room'],
  substream_direct_response: ['Replying in the room', 'Drafting a direct response', 'Responding to a delegate'],
  substream_document_conflict: ['Reviewing a document conflict', 'Checking competing edits', 'Resolving a draft conflict'],
  cotw_floor_intent: ['Requesting the consultation floor', 'Waiting to join the consultation', 'Seeking a consultation turn'],
  cotw_speech: ['Preparing consultation remarks', 'Drafting a consultation statement', 'Considering the consultation floor'],
  cotw_listen: ['Following the consultation', 'Recording consultation notes', 'Reviewing room statements'],
  draft_resolution_presentation: ['Preparing the draft presentation', 'Reviewing the draft before presentation', 'Organizing the draft briefing'],
  draft_resolution_question: ['Reviewing the draft', 'Preparing a draft question', 'Checking a clause'],
  draft_resolution_answer: ['Preparing a draft response', 'Reviewing the question', 'Checking the cited clause'],
  request_gsl: ['Requesting the floor to speak', 'Seeking a speaking slot', 'Asking to be added to the GSL'],
  submit_roll_call: ['Responding to the roll call', 'Confirming attendance', 'Answering the Chair'],
  deliver_gsl_speech: ['Delivering a GSL speech', 'Speaking on the GSL', 'Addressing the committee'],
};

const REASONING_COPY = [
  'Considers the next move',
  'Weighs the available options',
  'Reviews the committee context',
  'Tests an approach',
  'Plans the next action',
];

const TOOL_COPY: Record<string, string[]> = {
  search_sources: ['Searching for sources', 'Looking for background material', 'Checking references'],
  read_source: ['Reading a source', 'Reviewing a reference', 'Checking source material'],
  read_research_bank: ['Checks research notes', 'Reviews research notes', 'Looks through research'],
  write_research_bank: ['Updates research notes', 'Adds to the research brief', 'Records research findings'],
  end_preparation: ['Wraps up preparation', 'Closes the preparation brief', 'Marks preparation complete'],
  read_conference_notes: ['Checks notes', 'Reviews conference notes', 'Looks through notes'],
  write_conference_notes: ['Updates conference notes', 'Records conference notes', 'Adds a note'],
  read_direct_notes: ['Checks private messages', 'Reviews diplomatic notes', 'Reads private correspondence'],
  send_direct_note: ['Sends a diplomatic note', 'Writes to another delegation', 'Passes a private note'],
  read_transcript: ['Reviews recent debate', 'Checks the debate transcript', 'Reads the latest proceedings'],
  inspect_current_state: ['Checks the committee state', 'Reviews the current session', 'Inspects the floor state'],
  raise_motion: ['Drafts a motion', 'Submits a motion', 'Prepares a motion'],
  request_floor: ['Requests the floor', 'Signals for recognition', 'Joins the speaker queue'],
  give_speech: ['Delivers a statement', 'Prepares a statement', 'Addresses the committee'],
  raise_point: ['Raises a point', 'Flags a procedural point', 'Brings a point to the Chair'],
  answer_point: ['Answers a point', 'Prepares a response', 'Responds to the Chair'],
  cast_vote: ['Casts a vote', 'Records a vote', 'Responds to the ballot'],
  end_turn: ['Concludes this turn', 'Finishes the response', 'Returns the floor'],
  submit_room_turn: ['Sends a message to the room', 'Posts to the room', 'Shares a room update'],
  request_cotw_floor: ['Requests the floor', 'Signals for recognition', 'Joins the speaker queue'],
  give_cotw_speech: ['Addresses the committee', 'Prepares a statement', 'Delivers a statement'],
  present_draft_resolution: ['Presents a draft resolution', 'Introduces the draft', 'Brings the draft to the floor'],
  ask_draft_resolution_question: ['Asks about the draft', 'Raises a draft question', 'Questions the draft'],
  answer_draft_resolution_question: ['Answers a draft question', 'Responds on the draft', 'Clarifies the draft'],
};

function copyVariant(options: string[] | undefined, key: string, fallback: string): string {
  if (!options || options.length === 0) return fallback;
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  return options[hash % options.length] ?? fallback;
}

/** Natural operation text for the operator stream. It never exposes tool IDs. */
export function activityCopy(reason: string, key: string): string {
  return copyVariant(ACTIVITY_COPY[reason], key, ambientLabel(reason));
}

/** Natural tool text for the operator stream. It never exposes tool IDs. */
export function toolCopy(toolName: string, key: string): string {
  return copyVariant(TOOL_COPY[toolName], key, humanReason(toolName));
}

/** Natural label for one provider-exposed reasoning record. */
export function reasoningCopy(key: string): string {
  return copyVariant(REASONING_COPY, key, 'Considers the next move');
}

/** Opportunity ids look like `opp_<window>_<step>_<delegate>` (§A9). */
export function opportunityWindow(opportunityId: string | null | undefined): string {
  const prefix = opportunityId?.split('_')[1];
  switch (prefix) {
    case 'prepare':
      return 'Preparation window';
    case 'motion':
      return 'Motion window';
    case 'vote':
      return 'Ballot window';
    case 'floor':
      return 'Floor window';
    case 'speech':
      return 'Speech opportunity';
    case 'listen':
      return 'Listener batch';
    case 'point':
      return opportunityId?.startsWith('opp_point_answer_') ? 'Directed point response' : 'Point window';
    default:
      return 'Session opportunity';
  }
}

/** Step type → session context for stream phase markers. */
export function stepPhaseGroup(stepType: string): string {
  if (stepType.startsWith('preparation.')) return 'Preparation';
  if (stepType === 'conference.reset_completed') return 'Conference session';
  if (stepType.startsWith('note_passing.')) return 'Private note interval';
  if (stepType.startsWith('motion.') || stepType === 'session.closed' || stepType === 'caucus.fallback') return 'Committee floor';
  if (stepType.startsWith('cotw.')) return 'Consultation of the whole';
  if (stepType.startsWith('substream.')) return 'Unmoderated caucus';
  if (stepType.startsWith('document.') || stepType.startsWith('presentation.')) return 'Draft resolution';
  if (
    stepType.startsWith('caucus.')
    || stepType.startsWith('speaker.')
    || stepType.startsWith('speech.')
    || stepType.startsWith('listener_batch.')
    || stepType.startsWith('point.')
    || stepType.startsWith('points.')
  ) return 'Moderated caucus';
  if (stepType === 'session.compacted') return 'Committee session';
  if (stepType === 'run.completed') return 'Committee session';
  return 'Committee session';
}

/** Step type → readable stage inside its session context. */
export function stepPhaseLabel(stepType: string): string {
  const labels: Record<string, string> = {
    'preparation.completed': 'Preparation complete',
    'preparation.continuation': 'Research continues',
    'preparation.forced_closed': 'Preparation closed',
    'preparation.research_limit': 'Research limit reached',
    'preparation.round_completed': 'Preparation round complete',
    'preparation.provider_paused': 'Preparation paused — provider unavailable',
    'preparation.returned_for_revision': 'Preparation returned for revision',
    'conference.reset_completed': 'Conference opened',
    'note_passing.completed': 'Correspondence exchanged',
    'motion.window_closed': 'Motion window closed',
    'motion.ordered': 'Motions ordered',
    'motion.ballot_closed': 'Procedural vote',
    'caucus.fallback': 'Moderated caucus opened',
    'caucus.opened': 'Caucus opened',
    'speaker.recognized': 'Floor open',
    'speaker.recognition_ready': 'Speaker recognized',
    'speech.delivered': 'Speech',
    'speech.absent': 'Speaker absent',
    'listener_batch.completed': 'Delegates listen',
    'roll_call.opened': 'Roll call opened',
    'roll_call.progress': 'Roll call responses recorded',
    'roll_call.closed': 'Roll call closed',
    'gsl.opened': 'GSL opened',
    'gsl.awaiting_speakers': 'GSL awaiting speakers',
    'gsl.progress': 'GSL activity recorded',
    'gsl.speeches_delivered': 'GSL speeches delivered',
    'gsl.threshold_reached': 'Speaker threshold reached — motions open',
    'gsl.no_speakers': 'No GSL speakers',
    'proceeding_block.closed': 'Proceeding block closed',
    'scheduled_session.completed': 'Session completed',
    'points.disabled': 'Floor reopens',
    'point.window_closed': 'Points from the floor',
    'point.response_not_required': 'Floor reopens',
    'point.answered': 'Point response',
    'point.unanswered': 'Point unanswered',
    'caucus.time_expired': 'Caucus closed',
    'caucus.no_speakers': 'Caucus closed',
    'cotw.opened': 'Consultation opened',
    'cotw.speaker_selected': 'Floor open',
    'cotw.recognition_ready': 'Speaker recognized',
    'cotw.speech_committed': 'Speech',
    'cotw.speech_absent': 'Speaker absent',
    'cotw.listener_batch_completed': 'Delegates listen',
    'cotw.empty_floor': 'No floor requests',
    'cotw.time_expired': 'Consultation closed',
    'cotw.no_speakers': 'Consultation closed',
    'substream.unmoderated_caucus_opened': 'Caucus opened',
    'substream.cycle_opened': 'Rooms form',
    'substream.turns_settled': 'Room activity',
    'substream.cycle_settled': 'Cycle review',
    'substream.rooms_idle': 'Rooms inactive',
    'substream.consolidation_complete': 'Documents merged',
    'substream.cycle_idle_closed': 'Caucus closed',
    'document.presentation_committed': 'Sponsor presentation',
    'document.presentation_absent': 'Sponsor absent',
    'document.question_selected': 'Question floor',
    'presentation.question_ready': 'Question selected',
    'document.question_answered': 'Sponsor response',
    'document.question_unanswered': 'Question unanswered',
    'document.no_questions': 'Question floor closed',
    'presentation.opened': 'Presentation opened',
    'session.closed': 'Committee floor reopened',
    'session.compacted': 'Session record compacted',
    'run.completed': 'Conference complete',
  };
  return labels[stepType] ?? eventLabel(stepType);
}

/** Next-step label derived from the run phase and session stage (§A5, §25.6). */
export function nextStepLabel(run: Run | undefined, state?: { activeSession?: { stage?: string } | null }): string {
  if (!run) return 'No further step';
  if (run.status === 'completed' || run.status === 'failed' || run.phase === 'run_complete') return 'No further step';
  if (run.phase === 'session_execution' && state?.activeSession?.stage === 'closing') return 'Session completion';
  if (run.phase === 'session_execution') return displayPhase(run, state);
  return phaseLabel(run.phase);
}

/** Duration text from two ISO timestamps (or raw milliseconds). */
export function durationLabel(startedAt: string | undefined, finishedAt: string | undefined, elapsedMs?: number): string {
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs)) return formatSeconds(Math.floor(elapsedMs / 1000));
  if (startedAt && finishedAt) {
    const start = Date.parse(startedAt);
    const end = Date.parse(finishedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return formatSeconds(Math.floor((end - start) / 1000));
  }
  return '—';
}
