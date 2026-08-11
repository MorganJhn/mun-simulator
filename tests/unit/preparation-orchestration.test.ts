import { describe, expect, it } from 'vitest';
import { choosePreparationTask, semanticPreparationConcerns, validatePreparationCompletion } from '../../packages/application/src/preparation-orchestration.js';
import type { PreparationTaskStateView } from '../../packages/contracts/src/index.js';

const task = (name: PreparationTaskStateView['task'], status: PreparationTaskStateView['status'], opportunityCount = 0): PreparationTaskStateView => ({
  task: name, status, opportunityCount, generatedTokens: 0, consecutiveFocusCount: opportunityCount, lastProgressAt: null, lastSelectionReason: null,
});

describe('preparation orchestration', () => {
  it('redirects prolonged focus toward the highest-priority uncovered work', () => {
    expect(choosePreparationTask([
      task('research_foundation', 'coverage_met', 3),
      task('position_paper', 'working', 4),
      task('conference_notes', 'pending'),
      task('final_readiness', 'pending'),
    ], 'position_paper')).toEqual({ task: 'conference_notes', reason: 'coverage_gap' });
  });

  it('keeps normal progress soft when no task is being neglected', () => {
    expect(choosePreparationTask([
      task('research_foundation', 'coverage_met', 2),
      task('position_paper', 'working', 1),
      task('conference_notes', 'pending'),
      task('final_readiness', 'pending'),
    ], 'position_paper')).toEqual({ task: 'position_paper', reason: 'continue_progress' });
  });

  it('returns deterministic hard findings and operator-review semantic findings', () => {
    const result = validatePreparationCompletion({
      researchRevision: 1,
      researchCodePoints: 500,
      positionPaperRevision: 1,
      positionPaperClauseCount: 2,
      notebookRevision: 0,
      notebookCodePoints: 0,
      sourceReads: 2,
      semanticConcerns: ['Position paper contradicts the assigned policy.'],
    });
    expect(result.ready).toBe(false);
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'conference_notes_required', severity: 'error', source: 'structural' }),
      expect.objectContaining({ rule: 'semantic_readiness', severity: 'review', source: 'semantic' }),
    ]));
  });

  it('flags a structurally complete paper that is thin and disconnected from research', () => {
    const concerns = semanticPreparationConcerns({
      research: 'maritime security piracy shipping cooperation patrol enforcement capacity regional coordination evidence sources',
      notes: 'speech negotiation coalition questions concessions maritime security enforcement coordination',
      positionPaper: {
        title: 'Position paper',
        topic: 'General matters',
        clauses: ['Calls for cooperation.', 'Encourages dialogue.'],
      },
    });
    expect(concerns).toEqual(expect.arrayContaining([
      expect.stringContaining('too thin'),
      expect.stringContaining('disconnected from the delegate research'),
    ]));
  });
});
