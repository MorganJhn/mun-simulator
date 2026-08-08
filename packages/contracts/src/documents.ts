import { Type } from '@sinclair/typebox';

import { OpaqueId } from './api.js';

// ---------------------------------------------------------------------------
// § Phase 3: document operations — snake_case transport schema. The domain
// model (packages/domain/src/document-operations.ts) is the camelCase twin.
// ---------------------------------------------------------------------------
const ClauseText = () => Type.String({ minLength: 1, maxLength: 4000 });
const ClauseId = () => OpaqueId();
const SetTitleOperationSchema = Type.Object({
  type: Type.Literal('set_title'),
  expected_document_revision: Type.Integer({ minimum: 0 }),
  title: Type.String({ minLength: 1, maxLength: 400 }),
}, { additionalProperties: false });
const SetTopicOperationSchema = Type.Object({
  type: Type.Literal('set_topic'),
  expected_document_revision: Type.Integer({ minimum: 0 }),
  topic: Type.String({ minLength: 1, maxLength: 400 }),
}, { additionalProperties: false });
const AddClauseOperationSchema = Type.Object({
  type: Type.Literal('add_clause'),
  clause_id: ClauseId(),
  section: Type.Union([Type.Literal('preambulatory'), Type.Literal('operative')]),
  after_clause_id: Type.Union([ClauseId(), Type.Null()]),
  text: ClauseText(),
}, { additionalProperties: false });
const EditClauseOperationSchema = Type.Object({
  type: Type.Literal('edit_clause'),
  clause_id: ClauseId(),
  expected_clause_revision: Type.Integer({ minimum: 0 }),
  text: ClauseText(),
}, { additionalProperties: false });
const DeleteClauseOperationSchema = Type.Object({
  type: Type.Literal('delete_clause'),
  clause_id: ClauseId(),
  expected_clause_revision: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const MoveClauseOperationSchema = Type.Object({
  type: Type.Literal('move_clause'),
  clause_id: ClauseId(),
  after_clause_id: Type.Union([ClauseId(), Type.Null()]),
}, { additionalProperties: false });
const AddSubclauseOperationSchema = Type.Object({
  type: Type.Literal('add_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  after_subclause_id: Type.Union([ClauseId(), Type.Null()]),
  text: ClauseText(),
}, { additionalProperties: false });
const EditSubclauseOperationSchema = Type.Object({
  type: Type.Literal('edit_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  expected_subclause_revision: Type.Integer({ minimum: 0 }),
  text: ClauseText(),
}, { additionalProperties: false });
const DeleteSubclauseOperationSchema = Type.Object({
  type: Type.Literal('delete_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  expected_subclause_revision: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const CommentOperationSchema = Type.Object({
  type: Type.Literal('comment'),
  target_id: ClauseId(),
  text: Type.String({ minLength: 1, maxLength: 1000 }),
}, { additionalProperties: false });
/** Union of complete objects — an intersection with additionalProperties:
 * false on the first member rejects every variant (verified in Phase 2). */
export const DocumentOperationSchema = Type.Union([
  SetTitleOperationSchema,
  SetTopicOperationSchema,
  AddClauseOperationSchema,
  EditClauseOperationSchema,
  DeleteClauseOperationSchema,
  MoveClauseOperationSchema,
  AddSubclauseOperationSchema,
  EditSubclauseOperationSchema,
  DeleteSubclauseOperationSchema,
  CommentOperationSchema,
]);
export const DocumentOperationBatchSchema = Type.Object({
  opportunity_id: OpaqueId(),
  document_id: OpaqueId(),
  expected_document_revision: Type.Integer({ minimum: 0 }),
  operations: Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 }),
  rationale: Type.String({ minLength: 1, maxLength: 1000 }),
}, { additionalProperties: false });
