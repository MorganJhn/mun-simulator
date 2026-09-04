/**
 * Nudge variable resolvers (agent layer).
 *
 * Each catalog entry in scenario/src/nudges.ts is resolved here from live
 * run state. All resolvers are best-effort: a missing queue/session/row
 * yields a neutral fallback, never a throw — prompt assembly must not fail
 * a delegate turn. Adding a custom variable = one catalog entry + one case
 * below (see AGENTS.md).
 */
import type { HarnessDatabase } from '../../../persistence/src/index.js';
import type { Scenario } from '../../../scenario/src/index.js';
import type { DelegateView, InvocationReason, RunView, ToolName } from '../../../contracts/src/index.js';
import type { ProceduralState } from '../step-committer.js';

export interface NudgeContext {
  store: HarnessDatabase;
  run: RunView;
  scenario: Scenario;
  delegate: DelegateView;
  allowedTools: ToolName[];
  primaryTool: string;
  obligation: 'mandatory' | 'optional';
  state: ProceduralState;
}

function wordBudget(seconds: number | undefined, rate: number | undefined): string {
  return String(Math.floor(((seconds ?? 60) * (rate ?? 130)) / 60));
}

function gslQueueEntries(ctx: NudgeContext): Array<{ delegate_id: string; status: string }> | null {
  try {
    const branch = ctx.store.timelines.activeBranch(ctx.run.id);
    const instance = branch ? ctx.store.timelines.activeScheduledSession(ctx.run.id, branch.id) : undefined;
    const queue = instance ? ctx.store.gsl.getQueue(ctx.run.id, (instance as unknown as { id: string }).id) : undefined;
    if (!queue) return null;
    return ctx.store.gsl.listEntries(String((queue as unknown as { id: string }).id)) as Array<{ delegate_id: string; status: string }>;
  } catch {
    return null;
  }
}

function speakerList(ctx: NudgeContext): { list: string; alreadyListed: boolean } {
  const entries = gslQueueEntries(ctx);
  if (!entries) return { list: 'none yet', alreadyListed: false };
  const countryById = new Map(ctx.store.delegates(ctx.run.id).map((d) => [d.id, d.country] as const));
  const listed = entries
    .filter((e) => e.status === 'approved' || e.status === 'pending')
    .map((e) => countryById.get(String(e.delegate_id)) ?? String(e.delegate_id));
  return {
    list: listed.length > 0 ? listed.join(', ') : 'none yet',
    alreadyListed: entries.some((e) => String(e.delegate_id) === ctx.delegate.id && (e.status === 'approved' || e.status === 'pending')),
  };
}

function questionText(ctx: NudgeContext): string {
  try {
    const session = ctx.state.activeSession as { activeQuestionId?: string | null } | null;
    const questionId = session?.activeQuestionId;
    if (!questionId) return '(no question selected)';
    const rows = ctx.store.draftQuestionRows(ctx.run.id) as Array<Record<string, unknown>>;
    const row = rows.find((r) => String(r.id ?? r.question_id) === questionId);
    const text = row ? String((row as Record<string, unknown>).question_text ?? (row as Record<string, unknown>).text ?? '') : '';
    return text || '(no question selected)';
  } catch {
    return '(no question selected)';
  }
}

export function resolveNudgeVariables(reason: InvocationReason, ctx: NudgeContext): Record<string, string> {
  const vars: Record<string, string> = {
    delegate_country: ctx.delegate.country,
    committee: ctx.scenario.committee,
    phase: ctx.run.phase,
    obligation: ctx.obligation,
    tool_list: ctx.allowedTools.join(', '),
    primary_tool: ctx.primaryTool,
  };
  const rate = ctx.run.config.limits.speechRate ?? 130;
  switch (reason) {
    case 'roll_call':
      vars.attendance_ids = ctx.scenario.procedure.rollCall.attendanceTypes.map((t) => t.id).join(', ');
      break;
    case 'gsl_request': {
      const { list, alreadyListed } = speakerList(ctx);
      vars.speaker_list = list;
      vars.my_status = alreadyListed
        ? 'You are already on the list — call end_turn now and do not call request_gsl again.'
        : 'You are not on the list — call request_gsl now if you wish to speak, otherwise call end_turn.';
      break;
    }
    case 'gsl_speech':
      vars.word_limit = wordBudget(ctx.scenario.procedure.gsl.speakerSeconds, rate);
      break;
    case 'recognized_speech': {
      const session = ctx.state.activeSession as { speakerSeconds?: number } | null;
      vars.word_limit = wordBudget(session?.speakerSeconds, rate);
      break;
    }
    case 'cotw_speech': {
      const session = ctx.state.activeSession as { turnSeconds?: number; speakerSeconds?: number } | null;
      vars.word_limit = wordBudget(session?.turnSeconds ?? session?.speakerSeconds, rate);
      break;
    }
    case 'procedural_vote':
      vars.motion_count = `${ctx.state.motionIds.length} motion${ctx.state.motionIds.length === 1 ? '' : 's'}`;
      break;
    case 'answer_directed_point': {
      const point = ctx.state.pendingPoint;
      vars.point_type = point?.pointType ?? '(unknown)';
      vars.point_text = point?.content ?? '(no point text recorded)';
      break;
    }
    case 'draft_resolution_answer': {
      const session = ctx.state.activeSession as { questionSeconds?: number } | null;
      vars.question_text = questionText(ctx);
      vars.word_limit = wordBudget(session?.questionSeconds, rate);
      break;
    }
    case 'draft_resolution_presentation':
      vars.word_limit = wordBudget(
        (ctx.state.activeSession as { presentationSeconds?: number } | null)?.presentationSeconds,
        rate,
      );
      break;
  }
  return vars;
}
