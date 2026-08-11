import type { PreparationTask, PreparationTaskStateView } from '../../contracts/src/index.js';

const PRIORITY: PreparationTask[] = ['research_foundation', 'position_paper', 'conference_notes', 'final_readiness'];

export type PreparationFinding = {
  source: 'structural' | 'process' | 'semantic';
  rule: string;
  severity: 'error' | 'warning' | 'review';
  message: string;
};

const SEMANTIC_STOPWORDS = new Set([
  'about', 'after', 'against', 'before', 'between', 'could', 'delegate', 'delegation',
  'during', 'further', 'should', 'their', 'there', 'these', 'those', 'through', 'under',
  'which', 'while', 'would',
]);

const salientWords = (text: string): Set<string> => new Set(
  text.toLowerCase().match(/[a-z][a-z-]{4,}/g)?.filter((word) => !SEMANTIC_STOPWORDS.has(word)) ?? [],
);

/** Conservative, isolated screen for obviously incoherent-but-structurally-complete work.
 * Findings require operator review rather than silently rejecting a delegate's substantive view.
 */
export function semanticPreparationConcerns(input: {
  research: string;
  notes: string;
  positionPaper: { title: string; topic: string; clauses: string[] } | null;
}): string[] {
  if (!input.positionPaper) return [];
  const concerns: string[] = [];
  const paperText = [input.positionPaper.title, input.positionPaper.topic, ...input.positionPaper.clauses].join(' ').trim();
  if (paperText.length < 350) concerns.push('The position paper is structurally complete but too thin for a reliable policy position.');
  const normalizedClauses = input.positionPaper.clauses.map((clause) => clause.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
  if (new Set(normalizedClauses).size < normalizedClauses.length) concerns.push('The position paper repeats clauses instead of developing distinct policy points.');
  const researchWords = salientWords(input.research);
  const paperWords = salientWords(paperText);
  const researchOverlap = [...researchWords].filter((word) => paperWords.has(word)).length;
  if (researchWords.size >= 8 && researchOverlap < 2) concerns.push('The position paper appears disconnected from the delegate research record.');
  const noteWords = salientWords(input.notes);
  const noteOverlap = [...noteWords].filter((word) => paperWords.has(word) || researchWords.has(word)).length;
  if (noteWords.size >= 8 && noteOverlap < 2) concerns.push('Conference notes appear disconnected from the research and position paper.');
  return concerns;
}

export function choosePreparationTask(tasks: PreparationTaskStateView[], currentTask: PreparationTask | null): { task: PreparationTask; reason: 'coverage_gap' | 'continue_progress' | 'final_readiness' } {
  const byTask = new Map(tasks.map((task) => [task.task, task]));
  const uncovered = PRIORITY.filter((name) => !['coverage_met', 'complete'].includes(byTask.get(name)?.status ?? 'pending'));
  const current = currentTask ? byTask.get(currentTask) : undefined;
  if (currentTask && current && current.consecutiveFocusCount < 3 && uncovered.includes(currentTask)) return { task: currentTask, reason: 'continue_progress' };
  const coverageGap = uncovered.find((name) => name !== 'final_readiness' && name !== currentTask);
  if (coverageGap) return { task: coverageGap, reason: 'coverage_gap' };
  if (uncovered.includes('final_readiness')) return { task: 'final_readiness', reason: 'final_readiness' };
  return { task: currentTask ?? 'final_readiness', reason: currentTask ? 'continue_progress' : 'final_readiness' };
}

export function validatePreparationCompletion(input: {
  researchRevision: number;
  researchCodePoints: number;
  positionPaperRevision: number | null;
  positionPaperClauseCount: number;
  notebookRevision: number;
  notebookCodePoints: number;
  sourceReads: number;
  semanticConcerns?: string[];
}): { ready: boolean; findings: PreparationFinding[] } {
  const findings: PreparationFinding[] = [];
  if (input.researchRevision < 1 || input.researchCodePoints < 200) findings.push({ source: 'structural', rule: 'research_foundation_required', severity: 'error', message: 'A substantive research bank is required.' });
  if (input.positionPaperRevision == null || input.positionPaperClauseCount < 2) findings.push({ source: 'structural', rule: 'position_paper_required', severity: 'error', message: 'A position paper with substantive policy content is required.' });
  if (input.notebookRevision < 1 || input.notebookCodePoints < 120) findings.push({ source: 'structural', rule: 'conference_notes_required', severity: 'error', message: 'Conference notes must contain usable speaking and negotiation material.' });
  if (input.sourceReads < 1) findings.push({ source: 'process', rule: 'source_use_expected', severity: 'warning', message: 'No supplied or web source access was recorded.' });
  for (const concern of input.semanticConcerns ?? []) findings.push({ source: 'semantic', rule: 'semantic_readiness', severity: 'review', message: concern });
  return { ready: findings.every((finding) => finding.severity !== 'error' && finding.severity !== 'review'), findings };
}
