import { describe, expect, it } from 'vitest';
import { toolsFor, validateToolBatch } from '../../packages/domain/src/tools.js';

describe('tool protocol',()=>{
  it('does not expose formal point tools until a point stage enables them',()=>{
    expect(toolsFor('formal_point')).not.toContain('raise_point');
    expect(toolsFor('answer_directed_point')).not.toContain('answer_point');
    expect(toolsFor('formal_point',true)).toContain('raise_point');
    expect(toolsFor('answer_directed_point',true)).toContain('answer_point');
  });
  it('accepts a point only when the caller exposes the point tool',()=>{
    const call={id:'point-1',name:'raise_point' as const,arguments:{opportunity_id:'opp-point',point_type:'order',target:'chair',content:'A procedural question.'}};
    expect(validateToolBatch([call],'formal_point',0,new Set())).toMatchObject({ok:false});
    expect(validateToolBatch([call],'formal_point',0,new Set(),toolsFor('formal_point',true))).toMatchObject({ok:true});
  });
  it('rejects an atomic batch with a terminal action and another call',()=>{
    expect(validateToolBatch([{id:'1',name:'request_floor',arguments:{opportunity_id:'opp'}},{id:'2',name:'inspect_current_state',arguments:{scope:'current'}}],'floor_intent',0,new Set())).toMatchObject({ok:false,error:{code:'invalid_arguments'}});
  });
  it('exposes only the mandatory ballot tool in a procedural vote',()=>{
    expect(validateToolBatch([{id:'1',name:'end_turn',arguments:{opportunity_id:'opp',outcome:'no_action'}}],'procedural_vote',0,new Set())).toMatchObject({ok:false,error:{code:'tool_unavailable'}});
  });
  it('does not apply the conference terminal limit to preparation',()=>{
    expect(validateToolBatch([{id:'1',name:'write_research_bank',arguments:{content:'Research update',expected_revision:0}}],'preparation_research',8,new Set())).toMatchObject({ok:true});
  });
  it('§parallel mutations: accepts several writes in one preparation batch',()=>{
    const research={id:'r',name:'write_research_bank' as const,arguments:{content:'Research update',expected_revision:0}};
    const notes={id:'n',name:'write_conference_notes' as const,arguments:{content:'Notes update',expected_revision:0}};
    const batch=validateToolBatch([research,notes],'preparation_research',0,new Set());
    expect(batch).toMatchObject({ok:true,data:{readOnly:false}});
  });
});

// §audit WEB-05: the canonical enum arrays (the source of the human
// participation forms) and the schema Literals must never drift.
describe('canonical enums match the tool/document schemas (§WEB-05)', () => {
  it('vote choices and room-turn terminals match cast_vote and submit_room_turn', async () => {
    const { ToolSchemas } = await import('../../packages/contracts/src/tools.js');
    const { VOTE_CHOICE_VALUES, ROOM_TURN_TERMINAL_VALUES, ROOM_ACTION_VALUES } = await import('../../packages/contracts/src/enums.js');
    const unionValues = (schema: unknown): string[] => ((schema as { anyOf?: Array<{ const?: string }> }).anyOf ?? []).map((item) => item.const!).filter(Boolean);
    const voteSchema = ToolSchemas.cast_vote as { properties: { choice: unknown } };
    expect(unionValues(voteSchema.properties.choice).sort()).toEqual([...VOTE_CHOICE_VALUES].sort());
    const terminalSchema = ToolSchemas.submit_room_turn as { properties: { terminal_action: unknown } };
    expect(unionValues(terminalSchema.properties.terminal_action).sort()).toEqual([...ROOM_TURN_TERMINAL_VALUES].sort());
    const actionSchema = (ToolSchemas.submit_room_turn as { properties: { room_actions: { items: { properties: { action: unknown } } } } }).properties.room_actions.items.properties.action;
    expect(unionValues(actionSchema).sort()).toEqual([...ROOM_ACTION_VALUES].sort());
  });
  it('motion types match MotionInputSchema discriminators and the raise_motion tool', async () => {
    const { MOTION_TYPE_VALUES } = await import('../../packages/contracts/src/enums.js');
    const { MotionInputSchema } = await import('../../packages/contracts/src/motions.js');
    const { ToolSchemas } = await import('../../packages/contracts/src/tools.js');
    const discriminators = (schema: unknown): string[] => ((schema as { anyOf?: Array<{ properties: { motion_type?: { const?: string } } }> }).anyOf ?? [])
      .map((member) => member.properties?.motion_type?.const).filter((value): value is string => value !== undefined);
    expect(discriminators(MotionInputSchema).sort()).toEqual([...MOTION_TYPE_VALUES].sort());
    expect(discriminators(ToolSchemas.raise_motion).sort()).toEqual([...MOTION_TYPE_VALUES].sort());
  });
  it('document operation names match DocumentOperationSchema type discriminators', async () => {
    const { DOCUMENT_OPERATION_VALUES } = await import('../../packages/contracts/src/enums.js');
    const { DocumentOperationSchema } = await import('../../packages/contracts/src/documents.js');
    const discriminators = ((DocumentOperationSchema as { anyOf?: Array<{ properties: { type?: { const?: string } } }> }).anyOf ?? [])
      .map((member) => member.properties?.type?.const).filter((value): value is string => value !== undefined);
    expect(discriminators.sort()).toEqual([...DOCUMENT_OPERATION_VALUES].sort());
  });
});
