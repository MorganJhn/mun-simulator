/**
 * §provider-schema regression: the raise_motion tool schema is a TypeBox
 * Union (JSON Schema anyOf) which the strict-mode live provider rejected with
 * 400 "Invalid schema for function" — every motion_intent invocation failed,
 * every delegate "did not raise a motion", and the Chair's deterministic
 * fallback caucus repeated (observed live: run_95a0b879…, 11 identical
 * fallback sessions). The provider boundary now flattens the union into an
 * object schema; the ENGINE still validates against the original union.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { ToolSchemas } from '../../packages/contracts/src/index.js';
import { flattenUnionObjectSchema, flattenNestedUnionObjectSchemas, permissiveUnionObjectSchema } from '../../packages/domain/src/provider-schema.js';
import { gateSchemaFor } from '../../packages/domain/src/tools.js';

describe('§provider-schema: flattenUnionObjectSchema', () => {
  it('flattens the raise_motion union into a provider-safe object schema', () => {
    const flat = flattenUnionObjectSchema(ToolSchemas.raise_motion);
    expect(flat.anyOf).toBeUndefined();
    expect(flat.oneOf).toBeUndefined();
    expect(flat.type).toBe('object');
    expect(flat.additionalProperties).toBe(false);
    const properties = flat.properties as Record<string, { type?: string; enum?: string[] }>;
    // Discriminator: the motion_type enum carries all four variants.
    expect(properties.motion_type).toMatchObject({
      type: 'string',
      enum: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'],
    });
    // Every variant field is present (merged), and the shared opportunity_id
    // is required alongside the discriminator.
    for (const field of ['opportunity_id', 'topic', 'total_duration_seconds', 'speaker_time_seconds', 'purpose', 'turn_duration_seconds', 'draft_resolution_id']) {
      expect(properties[field], field).toBeDefined();
    }
    expect(flat.required).toEqual(expect.arrayContaining(['motion_type', 'opportunity_id']));
    // Constraint extents merge: unmoderated allows 1800s total, moderated 1200s.
    const total = properties.total_duration_seconds as { maximum?: number };
    expect(total.maximum).toBe(1800);
  });

  it('keeps the ORIGINAL union as the engine-side validator (variant-exact calls still pass)', () => {
    const calls = [
      { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', topic: 'T', total_duration_seconds: 300, speaker_time_seconds: 60 },
      { opportunity_id: 'opp_2', motion_type: 'unmoderated_caucus', purpose: 'P', total_duration_seconds: 600 },
      { opportunity_id: 'opp_3', motion_type: 'consultation_of_whole', topic: 'T', total_duration_seconds: 600, turn_duration_seconds: 60 },
      { opportunity_id: 'opp_4', motion_type: 'present_draft_resolution', draft_resolution_id: 'dr_1' },
    ];
    for (const call of calls) {
      expect(Value.Check(ToolSchemas.raise_motion as never, call), JSON.stringify(call)).toBe(true);
    }
    // The flat provider schema also accepts every variant call: every key is
    // a declared property (additionalProperties:false would otherwise reject)
    // and the discriminator is required. (TypeBox Value.Check cannot validate
    // plain JSON schemas — the flat schema is only ever serialized to the
    // provider, never checked engine-side.)
    const flat = flattenUnionObjectSchema(ToolSchemas.raise_motion);
    const flatProperties = Object.keys((flat.properties as Record<string, unknown>) ?? {});
    const enumValues = ((flat.properties as Record<string, { enum?: string[] }>).motion_type?.enum) ?? [];
    for (const call of calls) {
      for (const key of Object.keys(call)) expect(flatProperties, key).toContain(key);
      expect(enumValues).toContain(call.motion_type);
    }
    expect(flat.required).toContain('motion_type');
  });

  it('engine gate: permissive union tolerates cross-variant extras but keeps per-variant required fields', () => {
    // The flattened provider schema invites cross-variant extras (models add
    // `purpose` to a moderated-caucus call). The engine format gate uses the
    // PERMISSIVE union so those pass to the semantic validator, while missing
    // per-variant required fields still fail the gate.
    const gate = gateSchemaFor(ToolSchemas.raise_motion);
    // Cross-variant extra passes the gate (was: rejected by the strict union).
    expect(Value.Check(gate as never, { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', topic: 'T', total_duration_seconds: 300, speaker_time_seconds: 60, purpose: 'P' })).toBe(true);
    // Extras from multiple variants also pass.
    expect(Value.Check(gate as never, { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', topic: 'T', total_duration_seconds: 480, speaker_time_seconds: 60, purpose: 'P', turn_duration_seconds: 60 })).toBe(true);
    // Missing a per-variant required field still fails the gate.
    expect(Value.Check(gate as never, { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', topic: 'T', total_duration_seconds: 300 })).toBe(false);
    expect(Value.Check(gate as never, { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', speaker_time_seconds: 60 })).toBe(false);
    // Unknown motion_type fails the gate.
    expect(Value.Check(gate as never, { opportunity_id: 'opp_1', motion_type: 'caucus', total_duration_seconds: 300 })).toBe(false);
    // The strict union (used by direct reducer tests) still rejects mixtures.
    expect(Value.Check(ToolSchemas.raise_motion as never, { opportunity_id: 'opp_1', motion_type: 'moderated_caucus', topic: 'T', total_duration_seconds: 300, speaker_time_seconds: 60, purpose: 'P' })).toBe(false);
    // permissiveUnionObjectSchema leaves non-union schemas untouched.
    const plain = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
    expect(permissiveUnionObjectSchema(plain)).toBe(plain);
  });

  it('passes non-union schemas through unchanged and leaves unflattenable unions alone', () => {
    const plain = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
    expect(flattenUnionObjectSchema(plain)).toBe(plain);
    const noDiscriminator = {
      anyOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false },
        { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'], additionalProperties: false },
      ],
    };
    expect(flattenUnionObjectSchema(noDiscriminator)).toBe(noDiscriminator);
    const mixed = { anyOf: [{ type: 'object', properties: {}, additionalProperties: false }, { type: 'string' }] };
    expect(flattenUnionObjectSchema(mixed)).toBe(mixed);
  });

  it('§step56: deep-flattens the nested document-operation union inside submit_room_turn (pi-ai strict mode)', () => {
    // Live failure (run_0554fc9a…): pi-ai constrainedSampling rejects
    // object-variant unions at ANY depth; submit_room_turn nests
    // DocumentOperationSchema under document_operation_batch.operations.items.
    const flat = flattenNestedUnionObjectSchemas(ToolSchemas.submit_room_turn as never);
    const batch = (flat.properties as Record<string, never>).document_operation_batch as {
      properties: { operations: { items: Record<string, unknown> } };
    };
    const items = batch.properties.operations.items;
    expect(items.anyOf).toBeUndefined();
    expect(items.type).toBe('object');
    const opProps = items.properties as Record<string, { enum?: string[] }>;
    expect(opProps.type?.enum).toEqual(expect.arrayContaining(['set_title', 'add_clause', 'edit_clause', 'delete_clause', 'move_clause', 'add_subclause', 'edit_subclause', 'delete_subclause', 'comment']));
    // Merged extents from all 10 variants are present (comment's target_id etc.).
    for (const field of ['expected_document_revision', 'title', 'clause_id', 'target_id', 'text']) {
      expect(opProps[field], field).toBeDefined();
    }
    // pi-ai strict enforcer accepts the deep-flattened schema: re-run its walk.
    expect(hasStrictObjectUnion(flat)).toBe(false);
    // Unflattenable nested unions still pass through untouched.
    const nested = { type: 'object', properties: { x: { anyOf: [{ type: 'object', properties: { k: { type: 'string' } } }, { type: 'object', properties: { k: { type: 'number' } } }] } } };
    expect(flattenNestedUnionObjectSchemas(nested)).toBe(nested);
  });
});

/** Replica of pi-ai constrained-sampling.js isStructuredSchema — true where
 * strict mode would reject an object/array union variant. */
function hasStrictObjectUnion(node: unknown): boolean {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return false;
  const s = node as Record<string, unknown>;
  if (Array.isArray(s.anyOf)) {
    for (const variant of s.anyOf) {
      if (typeof variant === 'object' && variant !== null && !Array.isArray(variant)) {
        const v = variant as Record<string, unknown>;
        const types = typeof v.type === 'string' ? [v.type] : Array.isArray(v.type) ? v.type : [];
        if (types.includes('object') || types.includes('array') || v.properties !== undefined || v.items !== undefined) return true;
      }
      if (hasStrictObjectUnion(variant)) return true;
    }
  }
  if (s.items !== undefined && hasStrictObjectUnion(s.items)) return true;
  if (typeof s.properties === 'object' && s.properties !== null) {
    for (const value of Object.values(s.properties)) {
      if (hasStrictObjectUnion(value)) return true;
    }
  }
  return false;
}
