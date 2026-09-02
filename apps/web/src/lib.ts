import type { DraftSettings, EventFilter, ProceduralState, TraceEvent } from './types.js';

export const settingsStorageKey = 'mun-harness:run-defaults';

export const fallbackDraft = (): DraftSettings => ({
  provider: {
    id: 'opencode-go',
    endpoint: 'https://opencode.ai/zen/go/v1',
    model: 'mimo-v2.5',
    reasoningEffort: 'medium',
    timeoutSeconds: 120,
    opportunityTimeoutSeconds: 480,
    concurrency: 5,
  },
  limits: {
    preparationContinuations: 64,
    preparationGeneratedTokens: 48000,
    sourceReads: 12,
    bankCodePoints: 16000,
    notebookCodePoints: 8000,
    conferenceContinuations: 8,
    speechRate: 130,
  },
  messaging: {
    enabled: true,
    mode: 'round_robin',
    intervalTurns: 6,
  },
  diplomacy: {
    enabled: true,
    intervalTurns: 8,
    delegatesPerRound: 3,
  },
});

const buildOperatorToken = (): string | undefined => {
  if (typeof import.meta === 'undefined') return undefined;
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  return env?.VITE_OPERATOR_TOKEN;
};

/** The operator token the UI authenticates with, if the build configured one. */
export function operatorToken(): string | undefined {
  return buildOperatorToken();
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Phase A: operator-only console — the token authenticates every request;
  // a build without VITE_OPERATOR_TOKEN fails closed at bootstrap
  // (main.tsx). There is no view header: no public application mode exists.
  const token = operatorToken();
  const hasBody = init?.body !== undefined && init.body !== null && String(init.body).length > 0;
  const headers: Record<string, string> = {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  const response = await fetch(path, { ...init, headers });
  if (!response.ok) {
    const raw = await response.text();
    let message = raw || `Request failed with status ${response.status}.`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string } };
      message = parsed.error?.message ?? message;
      code = parsed.error?.code;
    } catch {
      // The server can return plain text before the JSON error handler starts.
    }
    throw Object.assign(
      new Error(message),
      { status: response.status },
      code === undefined ? {} : { code },
    );
  }
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  const text = await response.text();
  return (text ? (JSON.parse(text) as T) : (undefined as T));
}

export function title(value: string | undefined): string {
  return value?.replaceAll('_', ' ') ?? '—';
}

export function compactId(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 11)}…${value.slice(-5)}`;
}

export function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date);
}

/** 24-hour HH:MM:SS for stream rows; no AM/PM repetition (spec §20). */
export function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
}

export function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function stepFromId(id: string): number {
  return Number(id.slice(-6));
}

export function eventMatchesFilter(event: TraceEvent, filter: EventFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'public') return event.visibility === 'public';
  if (filter === 'procedure') return event.visibility === 'system' || event.type.startsWith('chair.') || event.type.startsWith('motion.');
  if (filter === 'agent') return event.visibility === 'delegate_private' || event.actorId !== null;
  return /(failed|rejected|absence|error|invalid)/i.test(`${event.type} ${event.content}`);
}

export function currentSpeakerName(state: ProceduralState | undefined, delegates: Array<{ id: string; country: string }> | undefined): string {
  const speaker = state?.activeSession?.currentSpeakerId;
  if (!speaker) return '—';
  return delegates?.find((delegate) => delegate.id === speaker)?.country ?? speaker;
}

/** §Phase-2: type-specific motion card label (§ public event text matches type). */
export function motionLabel(payload: { motionType: string }): string {
  switch (payload.motionType) {
    case 'moderated_caucus': return 'Moderated caucus';
    case 'unmoderated_caucus': return 'Unmoderated caucus';
    case 'consultation_of_whole': return 'Consultation of the whole';
    case 'present_draft_resolution': return 'Presentation of draft resolution';
    default: return 'Motion';
  }
}

export function copyText(value: string): Promise<void> {
  return navigator.clipboard.writeText(value);
}
