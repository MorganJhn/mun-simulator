import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JUDGE_PROMPT,
  judgeProgressSurvey,
  judgeSystemPrompt,
  monitorReadPoint,
  shouldJudgeRead,
} from '../../packages/application/src/execution/monitor-rules.js';

describe('shouldJudgeRead', () => {
  it('never fires when both rules are off', () => {
    expect(shouldJudgeRead(null, 1000, 48000, 0, 0)).toBe(false);
    expect(shouldJudgeRead({ tokens: 100, percent: 0 }, 5000, 48000, 0, 0)).toBe(false);
  });

  it('fires on the token rule from zero, then again after the delta', () => {
    expect(shouldJudgeRead(null, 4799, 48000, 4800, 0)).toBe(false);
    expect(shouldJudgeRead(null, 4800, 48000, 4800, 0)).toBe(true);
    // Second read: last at 4800 — needs +4800 again
    expect(shouldJudgeRead({ tokens: 4800, percent: 10 }, 9599, 48000, 4800, 0)).toBe(false);
    expect(shouldJudgeRead({ tokens: 4800, percent: 10 }, 9600, 48000, 4800, 0)).toBe(true);
  });

  it('fires on the percent rule from zero, then again after the delta', () => {
    expect(shouldJudgeRead(null, 4799, 48000, 0, 10)).toBe(false); // 9.997% used
    expect(shouldJudgeRead(null, 4800, 48000, 0, 10)).toBe(true); // 10% used
    expect(shouldJudgeRead({ tokens: 4800, percent: 10 }, 9599, 48000, 0, 10)).toBe(false); // 19.997%
    expect(shouldJudgeRead({ tokens: 4800, percent: 10 }, 9600, 48000, 0, 10)).toBe(true); // 20%
  });

  it('either rule fires and both stay independent', () => {
    expect(shouldJudgeRead(null, 4800, 48000, 4800, 10)).toBe(true); // token rule
    expect(shouldJudgeRead(null, 33600, 48000, 4800, 10)).toBe(true); // percent rule first
    expect(shouldJudgeRead({ tokens: 4800, percent: 10 }, 9000, 48000, 4800, 10)).toBe(false); // neither delta yet
  });

  it('guards degenerate inputs', () => {
    expect(shouldJudgeRead(null, 0, 48000, 4800, 0)).toBe(false);
    expect(shouldJudgeRead(null, 1000, 0, 4800, 0)).toBe(false);
    expect(shouldJudgeRead(null, -5, 48000, 4800, 0)).toBe(false);
  });
});

describe('monitorReadPoint', () => {
  it('computes integer percent', () => {
    expect(monitorReadPoint(0, 48000)).toEqual({ tokens: 0, percent: 0 });
    expect(monitorReadPoint(4800, 48000)).toEqual({ tokens: 4800, percent: 10 });
    expect(monitorReadPoint(4799, 48000)).toEqual({ tokens: 4799, percent: 9 });
    expect(monitorReadPoint(-3, 48000)).toEqual({ tokens: 0, percent: 0 });
    expect(monitorReadPoint(1000, 0)).toEqual({ tokens: 1000, percent: 0 });
  });
});

describe('judgeSystemPrompt', () => {
  it('appends the brief-nudge instruction in brief_nudge format', () => {
    const prompt = judgeSystemPrompt({ prompt: DEFAULT_JUDGE_PROMPT, format: 'brief_nudge' });
    expect(prompt).toContain('Do not give guidance based on the delegate material');
    expect(prompt).toContain('no preamble');
  });

  it('passes the prompt through verbatim in freeform format', () => {
    expect(judgeSystemPrompt({ prompt: 'custom', format: 'freeform' })).toBe('custom');
  });
});

describe('judgeProgressSurvey', () => {
  it('carries meta-progress, never delegate material', () => {
    const survey = judgeProgressSurvey({
      country: 'China', status: 'working', currentTask: 'position_paper',
      tasks: [{ task: 'research_foundation', focusCount: 3 }, { task: 'position_paper', focusCount: 2 }],
      usedTokens: 10000, budget: 48000, sourceReads: 4, toolCalls: 22, failures: 0,
      positionPaperRevision: 2, researchRevision: 3, notebookRevision: 1, finalizing: false,
    });
    expect(survey).toContain('China');
    expect(survey).toContain('10000 of 48000');
    expect(survey).toContain('3 focuses');
    expect(survey).toContain('source reads 4');
  });

  it('reports remaining tokens and percent', () => {
    const survey = judgeProgressSurvey({
      country: 'X', status: 'ready', currentTask: null, tasks: [], usedTokens: 33600, budget: 48000,
      sourceReads: 1, toolCalls: 1, failures: 0, positionPaperRevision: null, researchRevision: 1, notebookRevision: 1,
      finalizing: false,
    });
    expect(survey).toContain('(70%)');
    expect(survey).toContain('remaining');
    expect(survey).toContain('under-investment');
    expect(survey).not.toContain('FINALIZE MODE');
  });

  it('flags finalize mode in the survey so the judge concludes instead of investing', () => {
    const survey = judgeProgressSurvey({
      country: 'China', status: 'working', currentTask: 'final_readiness',
      tasks: [{ task: 'research_foundation', focusCount: 3 }],
      usedTokens: 20000, budget: 48000, sourceReads: 8, toolCalls: 20, failures: 0,
      positionPaperRevision: 2, researchRevision: 1, notebookRevision: 1, finalizing: true,
    });
    expect(survey).toContain('FINALIZE MODE');
    expect(survey).toContain('prioritize concluding');
  });

  it('default judge prompt frames budget as a resource to use effectively', () => {
    expect(DEFAULT_JUDGE_PROMPT).toContain('Do not give guidance based on the delegate material');
    expect(DEFAULT_JUDGE_PROMPT).toContain('meant to be used effectively');
    expect(DEFAULT_JUDGE_PROMPT).toContain('under-invested');
    expect(DEFAULT_JUDGE_PROMPT).toContain('over-spend');
  });
});