/**
 * §provider-schema: flatten a TypeBox union-of-objects tool schema into a
 * provider-safe object schema.
 *
 * Live failure (run_95a0b879…, provider opencode-go-v1): every motion_intent
 * invocation died with a 400 invalid_request_error "Invalid schema for
 * function" — the raise_motion schema is a TypeBox Union, which serializes as
 * JSON Schema anyOf with no root type. The strict-mode upstream rejects
 * non-object function parameters, so all three delegates' motion windows fell
 * back to end_turn/no_action and the Chair's deterministic fallback caucus
 * repeated. The provider-facing parameters are flattened (discriminator
 * enum + merged optional variant fields), and the engine's format gate uses
 * the PERMISSIVE union (additionalProperties:false removed per variant) so
 * the merged schema's cross-variant extras (e.g. a `purpose` field alongside
 * moderated-caucus fields) pass the format gate and are ruled on by the
 * reducer's semantic validation instead of failing the batch.
 */
export type JsonSchema = Record<string, unknown>;

/**
 * The engine-side format gate for union tool schemas: the strict union
 * (additionalProperties:false per variant) rejects ANY call that carries a
 * field declared in another variant — exactly what the flattened provider
 * schema invites. Dropping additionalProperties keeps per-variant REQUIRED
 * fields enforced while tolerating cross-variant extras; the reducer's
 * validateMotion remains the semantic authority.
 * NOTE: variants are SHALLOW-copied (object spread) — TypeBox Value.Check
 * needs the schema's symbol-keyed Kind markers, which a deep JSON clone
 * strips ("Unknown type").
 */
export function permissiveUnionObjectSchema(schema: JsonSchema): JsonSchema {
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (!variants || variants.length < 2) return schema;
  const relaxed = variants.map((variant) => {
    if (!isObjectSchema(variant)) return variant;
    const copy = { ...variant };
    delete copy.additionalProperties;
    return copy;
  });
  if (Array.isArray(schema.anyOf)) return { ...schema, anyOf: relaxed };
  return { ...schema, oneOf: relaxed };
}

function isObjectSchema(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && (value as JsonSchema).type === 'object';
}

/** A variant's discriminator value: a const or a single-element enum. */
function discriminatorValue(schema: JsonSchema | undefined): string | undefined {
  if (!schema) return undefined;
  if (typeof schema.const === 'string') return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length === 1 && typeof schema.enum[0] === 'string') return schema.enum[0];
  return undefined;
}

/** Merge the constraint extents of the same-named property across variants so
 * the flattened schema never rejects a call the engine could accept (the
 * engine's per-variant bounds remain the authoritative gate). */
function mergePropertySchemas(schemas: JsonSchema[]): JsonSchema {
  const merged: JsonSchema = { ...schemas[0]! };
  delete merged.const;
  for (const other of schemas.slice(1)) {
    for (const key of ['minimum', 'minLength', 'minItems'] as const) {
      if (typeof other[key] === 'number') merged[key] = Math.min(Number(merged[key] ?? other[key]), other[key]);
    }
    for (const key of ['maximum', 'maxLength', 'maxItems'] as const) {
      if (typeof other[key] === 'number') merged[key] = Math.max(Number(merged[key] ?? other[key]), other[key]);
    }
  }
  return merged;
}

/**
 * Flatten a union-of-objects schema into one object schema keyed by a
 * discriminator property (a property present in EVERY variant whose value is
 * a const/enum with distinct values per variant — e.g. raise_motion's
 * motion_type). Returns the input unchanged when the union has no such
 * discriminator (never mangles an unflattenable schema).
 *
 * §step56: RECURSIVE. pi-ai strict mode ("constrainedSampling: require")
 * rejects object-variant unions at ANY depth
 * (constrained-sampling.js:56 — "object and array unions are unsupported"),
 * which killed every substream_room_turn invocation client-side (live:
 * run_0554fc9a…, both delegates, stopReason=error before any HTTP request).
 * submit_room_turn nests DocumentOperationSchema (10 object variants keyed
 * by `type`) under document_operation_batch.operations.items, so the old
 * top-level-only flatten never touched it. Nested object-variant unions
 * flatten the same way; unions without a discriminator pass through
 * unchanged (the engine's reducer remains the semantic gate).
 */
export function flattenUnionObjectSchema(schema: JsonSchema): JsonSchema {
  const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (!variants || variants.length < 2) return schema;
  const objects = variants.filter(isObjectSchema);
  if (objects.length !== variants.length) return schema;

  const propertyNames = objects.map((variant) => Object.keys(variant.properties ?? {}));
  const inAll = propertyNames.reduce((acc, names) => acc.filter((name) => names.includes(name)));
  if (inAll.length === 0) return schema;

  let discriminator: string | undefined;
  for (const name of inAll) {
    const values = objects.map((variant) => discriminatorValue((variant.properties as JsonSchema)[name] as JsonSchema));
    if (values.every((value) => value !== undefined) && new Set(values).size === values.length) {
      discriminator = name;
      break;
    }
  }
  if (discriminator === undefined) return schema;

  const properties: JsonSchema = {};
  for (const variant of objects) {
    const variantProps = (variant.properties ?? {}) as Record<string, JsonSchema>;
    for (const [name, prop] of Object.entries(variantProps)) {
      if (name === discriminator) continue;
      const existing = properties[name] as JsonSchema | undefined;
      properties[name] = existing === undefined ? flattenUnionObjectSchema(prop) : mergePropertySchemas([existing, flattenUnionObjectSchema(prop)]);
    }
  }
  properties[discriminator] = {
    type: 'string',
    enum: objects.map((variant) => discriminatorValue((variant.properties as JsonSchema)[discriminator] as JsonSchema)!),
  };

  const requiredInAll = objects
    .map((variant) => (variant.required ?? []) as string[])
    .reduce((acc, names) => acc.filter((name) => names.includes(name)));
  return {
    type: 'object',
    properties,
    required: [discriminator, ...requiredInAll.filter((name) => name !== discriminator)],
    additionalProperties: false,
  };
}

/** Deep-walk a schema and flatten every nested union-of-objects in place
 * (properties, array items). Plain-object tool schemas like submit_room_turn
 * carry object-variant unions BELOW the root
 * (document_operation_batch.operations.items) — those must be flattened too. */
export function flattenNestedUnionObjectSchemas(schema: JsonSchema): JsonSchema {
  const flattened = flattenUnionObjectSchema(schema);
  const props = (flattened.properties ?? undefined) as Record<string, JsonSchema> | undefined;
  if (props) {
    for (const [name, prop] of Object.entries(props)) {
      props[name] = flattenNestedUnionObjectSchemas(prop);
    }
  }
  if (flattened.items !== undefined) {
    flattened.items = flattenNestedUnionObjectSchemas(flattened.items as JsonSchema);
  }
  return flattened;
}
