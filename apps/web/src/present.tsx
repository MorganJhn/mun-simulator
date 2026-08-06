import type { ReactElement, ReactNode } from 'react';
import type { StatusTone } from './components/primitives.js';
import type { ContextReading, ProceduralState, Run, TraceEvent } from './types.js';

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
  return EVENT_LABELS[type] ?? type.replaceAll('_', ' ');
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
    case 'motion_window':
      return 'Collecting motions';
    case 'motion_validation':
      return 'Motions ordered';
    case 'motion_ballot':
      return 'Ballot';
    case 'session_execution':
      return 'Session';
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
  preparation_research: 'consulting research bank',
  preparation_finalize: 'finalizing preparation',
  motion_intent: 'preparing a motion',
  procedural_vote: 'casting a procedural vote',
  floor_intent: 'requesting the floor',
  recognized_speech: 'drafting a speech',
  listen_to_utterance: 'writing conference notes',
  formal_point: 'considering a formal point',
  answer_directed_point: 'drafting a response',
};

export function ambientLabel(reason: string): string {
  return AMBIENT_LABELS[reason] ?? humanReason(reason);
}

/** Past-tense operation label for completed/committed rows (spec §32). */
export const AMBIENT_PAST_LABELS: Record<string, string> = {
  preparation_research: 'consulted research bank',
  preparation_finalize: 'finalized preparation',
  motion_intent: 'prepared a motion',
  procedural_vote: 'cast a procedural vote',
  floor_intent: 'requested the floor',
  recognized_speech: 'drafted a speech',
  listen_to_utterance: 'wrote conference notes',
  formal_point: 'considered a formal point',
  answer_directed_point: 'drafted a response',
};

export function ambientPastLabel(reason: string): string {
  return AMBIENT_PAST_LABELS[reason] ?? ambientLabel(reason);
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

/** Step type → phase group label for stream separators (§A6). */
export function stepPhaseGroup(stepType: string): string {
  if (stepType.startsWith('preparation.')) return 'PREPARATION';
  if (stepType === 'conference.reset_completed') return 'CONFERENCE SESSION';
  if (stepType === 'motion.window_closed') return 'COLLECTING MOTIONS';
  if (stepType === 'motion.ordered') return 'MOTION ORDER';
  if (stepType === 'motion.ballot_closed') return 'BALLOT';
  if (stepType === 'session.compacted') return 'SESSION COMPACTION';
  if (stepType === 'run.completed') return 'SESSION COMPLETE';
  return 'MODERATED CAUCUS';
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
