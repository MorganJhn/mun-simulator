import { Type, type Static } from '@sinclair/typebox';

const TemplateBlockStyleSchema = Type.Object({
  align: Type.Union([Type.Literal('left'), Type.Literal('center'), Type.Literal('right'), Type.Literal('justify')]),
  fontSize: Type.Union([Type.Literal('xs'), Type.Literal('sm'), Type.Literal('md'), Type.Literal('lg'), Type.Literal('xl')]),
  weight: Type.Union([Type.Literal('regular'), Type.Literal('medium'), Type.Literal('bold')]),
  italic: Type.Boolean(),
  uppercase: Type.Boolean(),
  dividerAfter: Type.Boolean(),
  spacingAfter: Type.Union([Type.Literal('none'), Type.Literal('xs'), Type.Literal('sm'), Type.Literal('md'), Type.Literal('lg')]),
  indent: Type.Integer({ minimum: 0, maximum: 8 }),
}, { additionalProperties: false });

export const DocumentTemplateBlockSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 96, pattern: '^[A-Za-z0-9_-]+$' }),
  kind: Type.Union([Type.Literal('masthead'), Type.Literal('metadata'), Type.Literal('heading'), Type.Literal('rich_text'), Type.Literal('clause_list'), Type.Literal('signature')]),
  binding: Type.Union([Type.Literal('static'), Type.Literal('committee'), Type.Literal('country'), Type.Literal('title'), Type.Literal('topic'), Type.Literal('preambulatory_clauses'), Type.Literal('operative_clauses'), Type.Literal('sponsors'), Type.Literal('signatories')]),
  label: Type.String({ minLength: 1, maxLength: 160 }),
  required: Type.Boolean(),
  guidance: Type.String({ maxLength: 2000 }),
  placeholder: Type.String({ maxLength: 400 }),
  staticText: Type.String({ maxLength: 4000 }),
  style: TemplateBlockStyleSchema,
}, { additionalProperties: false });

export const DocumentTemplateDefinitionSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  page: Type.Object({
    size: Type.Union([Type.Literal('A4'), Type.Literal('letter')]),
    orientation: Type.Union([Type.Literal('portrait'), Type.Literal('landscape')]),
    marginMm: Type.Number({ minimum: 8, maximum: 40 }),
    fontFamily: Type.Union([Type.Literal('serif'), Type.Literal('sans')]),
    lineHeight: Type.Number({ minimum: 1, maximum: 2.4 }),
  }, { additionalProperties: false }),
  blocks: Type.Array(DocumentTemplateBlockSchema, { minItems: 1, maxItems: 64 }),
}, { additionalProperties: false });

export const DocumentTemplateMutationSchema = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 160 }),
  documentType: Type.String({ minLength: 1, maxLength: 96, pattern: '^[a-z][a-z0-9_]*$' }),
  description: Type.String({ maxLength: 1000 }),
  definition: DocumentTemplateDefinitionSchema,
}, { additionalProperties: false });

export const DocumentTemplateViewSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  documentType: Type.String({ minLength: 1 }),
  description: Type.String(),
  version: Type.Integer({ minimum: 1 }),
  definition: DocumentTemplateDefinitionSchema,
  definitionHash: Type.String({ minLength: 1 }),
  builtIn: Type.Boolean(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
}, { additionalProperties: false });

export const DocumentTemplateListSchema = Type.Array(DocumentTemplateViewSchema);

export const RunDocumentTemplateSnapshotSchema = Type.Object({
  runId: Type.String({ minLength: 1 }),
  documentType: Type.String({ minLength: 1 }),
  templateId: Type.String({ minLength: 1 }),
  templateName: Type.String({ minLength: 1 }),
  templateVersion: Type.Integer({ minimum: 1 }),
  definition: DocumentTemplateDefinitionSchema,
  definitionHash: Type.String({ minLength: 1 }),
  createdAt: Type.String(),
}, { additionalProperties: false });

export const RunDocumentTemplateSnapshotListSchema = Type.Array(RunDocumentTemplateSnapshotSchema);

export const DocumentContributionSchema = Type.Object({
  operationId: Type.String({ minLength: 1 }),
  documentId: Type.String({ minLength: 1 }),
  authorDelegateId: Type.String({ minLength: 1 }),
  operationType: Type.String({ minLength: 1 }),
  targetId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  committedRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  createdAt: Type.String(),
}, { additionalProperties: false });

export const DocumentContributionListSchema = Type.Array(DocumentContributionSchema);

export type DocumentTemplateMutation = Static<typeof DocumentTemplateMutationSchema>;

export type {
  DocumentContributionView,
  DocumentTemplateBinding,
  DocumentTemplateBlock,
  DocumentTemplateBlockKind,
  DocumentTemplateBlockStyle,
  DocumentTemplateDefinition,
  DocumentTemplateView,
  RunDocumentTemplateSnapshot,
  StructuredDocumentBlockValue,
  StructuredDocumentContent,
} from '../../domain/src/document-templates.js';

