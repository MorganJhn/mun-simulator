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
import { flattenUnionObjectSchema, permissiveUnionObjectSchema } from '../../packages/domain/src/provider-schema.js';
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
});
