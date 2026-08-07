/**
 * §audit BENCH-01: scenario validation fails closed.
 *
 * Rule: a missing optional field takes the documented default; an explicitly
 * provided malformed/unsupported value REJECTS the scenario. A typo must
 * never silently become a different benchmark configuration.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadScenario } from '../../packages/scenario/src/index.js';

interface ScenarioYaml {
  id: string;
  title: string;
  committee: { name: string };
  agenda: string;
  knowledge_cutoff: string;
  default_seed?: string;
  roster: string[];
  procedure?: Record<string, unknown>;
}

function writeScenario(overrides: Partial<ScenarioYaml> = {}, procedure?: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'mun-scenario-fail-'));
  const id = overrides.id ?? 'test-scenario';
  const dir = join(root, id);
  mkdirSync(join(dir, 'corpus'), { recursive: true });
  const yaml: ScenarioYaml = {
    id,
    title: 'Test Scenario',
    committee: { name: 'Test Committee' },
    agenda: 'Testing fail-closed validation',
    knowledge_cutoff: '2026-01-01',
    default_seed: 'seed-v0',
    roster: ['China', 'France', 'United States'],
    ...overrides,
  };
  if (procedure !== undefined) yaml.procedure = procedure;
  writeFileSync(join(dir, 'scenario.yaml'), JSON.stringify(yaml));
  writeFileSync(join(dir, 'corpus', 'manifest.yaml'), JSON.stringify({ documents: [] }));
  writeFileSync(join(dir, 'corpus', 'background-guide.md'), 'Background guide text.\n');
  writeFileSync(join(dir, 'corpus', 'rules-excerpt.md'), 'Rules excerpt text.\n');
  return root;
}

describe('fail-closed scenario validation (BENCH-01)', () => {
  it('accepts a valid scenario and its documented defaults', () => {
    const root = writeScenario();
    const scenario = loadScenario(root, 'test-scenario');
    expect(scenario.procedure.cotwEmptyFloor).toBe('allow_one_retry');
    expect(scenario.procedure.presentation).toEqual({ presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3, answerMode: 'lead_sponsor' });
  });

  it('rejects an invalid explicit COTW empty-floor policy', () => {
    const root = writeScenario({}, { cotw_empty_floor: 'close_immediate' });
    expect(() => loadScenario(root, 'test-scenario')).toThrow(/COTW empty-floor policy is invalid/);
  });

  it('rejects an invalid explicit presentation duration', () => {
    for (const value of [30, 601, 'abc', 0]) {
      const root = writeScenario({}, { presentation: { presentation_seconds: value } });
      expect(() => loadScenario(root, 'test-scenario')).toThrow(/presentation (duration|field presentation_seconds) is invalid/);
    }
  });

  it('rejects an invalid explicit question duration', () => {
    const root = writeScenario({}, { presentation: { question_seconds: 5 } });
    expect(() => loadScenario(root, 'test-scenario')).toThrow(/question duration is invalid/);
  });

  it('rejects an invalid explicit maximum question count', () => {
    for (const value of [0, 11, 'many']) {
      const root = writeScenario({}, { presentation: { max_questions: value } });
      expect(() => loadScenario(root, 'test-scenario')).toThrow(/(maximum question count is invalid|field max_questions is invalid)/);
    }
  });

  it('rejects an invalid explicit answer mode', () => {
    const root = writeScenario({}, { presentation: { answer_mode: 'co_chair' } });
    expect(() => loadScenario(root, 'test-scenario')).toThrow(/answer mode is invalid/);
  });

  it('accepts explicitly valid presentation values', () => {
    const root = writeScenario({}, { presentation: { presentation_seconds: 120, question_seconds: 45, max_questions: 5, answer_mode: 'round_robin' } });
    const scenario = loadScenario(root, 'test-scenario');
    expect(scenario.procedure.presentation).toEqual({ presentationSeconds: 120, questionSeconds: 45, maxQuestions: 5, answerMode: 'round_robin' });
  });

  it('rejects a missing scenario id and an id that does not match the directory', () => {
    const root = writeScenario({ id: 'test-scenario' });
    // Missing id: String(undefined) must not become "undefined".
    const root2 = mkdtempSync(join(tmpdir(), 'mun-scenario-fail-'));
    const dir = join(root2, 'test-scenario');
    mkdirSync(join(dir, 'corpus'), { recursive: true });
    const yaml: Record<string, unknown> = {
      title: 'No Id Scenario',
      committee: { name: 'Test Committee' },
      agenda: 'agenda',
      knowledge_cutoff: '2026-01-01',
      roster: ['China', 'France', 'United States'],
    };
    writeFileSync(join(dir, 'scenario.yaml'), JSON.stringify(yaml));
    writeFileSync(join(dir, 'corpus', 'manifest.yaml'), JSON.stringify({ documents: [] }));
    writeFileSync(join(dir, 'corpus', 'background-guide.md'), 'bg\n');
    writeFileSync(join(dir, 'corpus', 'rules-excerpt.md'), 'rules\n');
    expect(() => loadScenario(root2, 'test-scenario')).toThrow(/needs an id/);
    // Mismatched id vs directory.
    const mismatch = mkdtempSync(join(tmpdir(), 'mun-scenario-fail-'));
    const dir2 = join(mismatch, 'test-scenario');
    mkdirSync(join(dir2, 'corpus'), { recursive: true });
    const yaml2: Record<string, unknown> = { id: 'other-scenario', title: 'T', committee: { name: 'C' }, agenda: 'a', knowledge_cutoff: '2026-01-01', roster: ['China', 'France', 'United States'] };
    writeFileSync(join(dir2, 'scenario.yaml'), JSON.stringify(yaml2));
    writeFileSync(join(dir2, 'corpus', 'manifest.yaml'), JSON.stringify({ documents: [] }));
    writeFileSync(join(dir2, 'corpus', 'background-guide.md'), 'bg\n');
    writeFileSync(join(dir2, 'corpus', 'rules-excerpt.md'), 'rules\n');
    expect(() => loadScenario(mismatch, 'test-scenario')).toThrow(/does not match the scenario directory/);
    void root;
  });

  it('rejects a missing title instead of coercing String(undefined)', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-scenario-fail-'));
    const dir = join(root, 'test-scenario');
    mkdirSync(join(dir, 'corpus'), { recursive: true });
    const yaml: Record<string, unknown> = { id: 'test-scenario', committee: { name: 'C' }, agenda: 'a', knowledge_cutoff: '2026-01-01', roster: ['China', 'France', 'United States'] };
    writeFileSync(join(dir, 'scenario.yaml'), JSON.stringify(yaml));
    writeFileSync(join(dir, 'corpus', 'manifest.yaml'), JSON.stringify({ documents: [] }));
    writeFileSync(join(dir, 'corpus', 'background-guide.md'), 'bg\n');
    writeFileSync(join(dir, 'corpus', 'rules-excerpt.md'), 'rules\n');
    expect(() => loadScenario(root, 'test-scenario')).toThrow(/needs a title or name/);
  });
});
