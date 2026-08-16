import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import { classifyTool, validateToolBatch, type ToolCatalogView } from '../../packages/domain/src/tools.js';
import { HarnessExtensionRegistry } from '../../packages/extensions/src/registry.js';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/index.js';
import { toolCatalogView } from '../../packages/application/src/execution/tool-catalog-view.js';
import type { ToolExtensionManifest } from '../../packages/contracts/src/extensions.js';
import type { InvocationReason, ToolName } from '../../packages/contracts/src/index.js';

/**
 * §7: the ONE canonical tool classification. Core tools classify from the
 * read/write sets and the invocation registry's terminal sets; extension
 * tools classify from their manifest `sideEffect` — never a hand-maintained
 * name list in the executor. validateToolBatch uses the same classification
 * mechanism as the batch executor.
 */

const base = {
  version: '1.0.0',
  apiVersion: 1 as const,
  category: 'research',
  inputSchema: Type.Object({}, { additionalProperties: false }),
  resultVisibility: 'delegate_private' as const,
  invocationReasons: ['preparation_research'] as InvocationReason[],
  defaultEnabled: true,
  cost: { unit: 'calls', amount: 1, scenarioLimitConfigurable: true },
};

const tool = (id: string, sideEffect: ToolExtensionManifest['sideEffect']): ToolExtensionManifest => ({
  ...base, id, name: id.replaceAll('.', '_'), title: id, description: id, sideEffect,
});

describe('§7 canonical tool classification', () => {
  let registry: HarnessExtensionRegistry | undefined;
  let view: ToolCatalogView | undefined;
  beforeEach(() => {
    registry = new HarnessExtensionRegistry();
    registry.registerTool(tool('test.ext.read', 'read'), () => ({ ok: true, data: {} }));
    registry.registerTool(tool('test.ext.write', 'write'), () => ({ ok: true, data: {} }));
    registry.registerTool(tool('test.ext.external', 'external'), () => ({ ok: true, data: {} }));
    registry.registerTool(tool('test.ext.terminal', 'terminal'), () => ({ ok: true, data: {} }));
    view = toolCatalogView(registry);
  });
  afterEach(() => {
    registry = undefined;
    view = undefined;
  });

  it('classifies core read tools', () => {
    for (const name of ['search_sources', 'read_source', 'read_research_bank', 'read_conference_notes', 'read_direct_notes', 'read_transcript', 'inspect_current_state']) {
      expect(classifyTool(name)).toBe('read');
    }
  });

  it('classifies core write tools', () => {
    for (const name of ['write_research_bank', 'write_conference_notes', 'write_position_paper', 'set_draft_resolution_role']) {
      expect(classifyTool(name)).toBe('write');
    }
  });

  it('classifies terminal actions', () => {
    for (const name of ['raise_motion', 'cast_vote', 'give_speech', 'end_turn', 'end_preparation', 'send_direct_note', 'submit_room_turn', 'give_cotw_speech', 'present_draft_resolution', 'answer_draft_resolution_question', 'request_cotw_floor', 'answer_point']) {
      expect(classifyTool(name)).toBe('terminal');
    }
  });

  it('classifies core tools canonically even when the extension catalog mirrors them (§73 note-passing regression)', () => {
    // The live API wires createCoreExtensionRegistry, whose catalog mirrors
    // every core tool with a hand-maintained sideEffect. The mirror omitted
    // send_direct_note / send_channel_message / submit_crisis_response, so
    // classifyTool routed them to the memory-write branch — the live
    // note_passing phase crashed with 'The batch executor answered 1 of 2
    // calls.' (run_290a29aa…). Core classification must never depend on the
    // catalog mirror.
    const coreView = toolCatalogView(createCoreExtensionRegistry());
    for (const name of ['send_direct_note', 'send_channel_message', 'submit_crisis_response', 'end_preparation', 'end_turn', 'request_floor', 'raise_motion']) {
      expect(classifyTool(name, coreView)).toBe('terminal');
    }
    expect(classifyTool('write_research_bank', coreView)).toBe('write');
    expect(classifyTool('read_conference_notes', coreView)).toBe('read');
    expect(classifyTool('web_search', coreView)).toBe('read');
  });

  it('classifies extension tools from their manifest sideEffect', () => {
    expect(classifyTool('test_ext_read', view)).toBe('read');
    expect(classifyTool('test_ext_write', view)).toBe('write');
    expect(classifyTool('test_ext_external', view)).toBe('external');
    expect(classifyTool('test_ext_terminal', view)).toBe('terminal');
    // Without a catalog (core-only construction) an extension name falls
    // back to the core classification — 'terminal' by construction.
    expect(classifyTool('test_ext_write')).toBe('terminal');
  });

  it('validateToolBatch uses the same classification: extension reads are read-only', () => {
    const result = validateToolBatch([{ id: 'c1', name: 'test_ext_read' as ToolName, arguments: {} }], 'preparation_research', 0, new Set(), ['test_ext_read'] as never, view);
    expect(result).toMatchObject({ ok: true, data: { readOnly: true, terminal: false } });
  });

  it('validateToolBatch treats extension writes as non-read non-terminal (staged in the batch executor)', () => {
    const result = validateToolBatch([{ id: 'c1', name: 'test_ext_write' as ToolName, arguments: {} }], 'preparation_research', 0, new Set(), ['test_ext_write'] as never, view);
    expect(result).toMatchObject({ ok: true, data: { readOnly: false, terminal: false } });
  });

  it('validateToolBatch requires a terminal action (core or extension) to stand alone', () => {
    const mixed = validateToolBatch([
      { id: 'c1', name: 'test_ext_terminal' as ToolName, arguments: {} },
      { id: 'c2', name: 'read_research_bank', arguments: { revision: 'latest' } },
    ], 'preparation_research', 0, new Set(), ['test_ext_terminal', 'read_research_bank'] as never, view);
    expect(mixed).toMatchObject({ ok: false, error: { code: 'invalid_arguments' } });
    const alone = validateToolBatch([{ id: 'c1', name: 'test_ext_terminal' as ToolName, arguments: {} }], 'preparation_research', 0, new Set(), ['test_ext_terminal'] as never, view);
    expect(alone).toMatchObject({ ok: true, data: { terminal: true } });
  });

  it('an unregistered tool is rejected before classification matters', () => {
    const result = validateToolBatch([{ id: 'c1', name: 'ghost_tool' as ToolName, arguments: {} }], 'preparation_research', 0, new Set(), undefined, view);
    expect(result).toMatchObject({ ok: false, error: { code: 'tool_unavailable' } });
  });
});
