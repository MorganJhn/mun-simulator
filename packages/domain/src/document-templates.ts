import { sha256Canonical } from './canonical-json.js';
import type { ResolutionDocumentContent } from './documents.js';

export const CORE_DOCUMENT_TYPES = ['position_paper', 'working_paper', 'draft_resolution'] as const;
export type CoreDocumentType = (typeof CORE_DOCUMENT_TYPES)[number];

export type DocumentTemplateBlockKind =
  | 'masthead'
  | 'metadata'
  | 'heading'
  | 'rich_text'
  | 'clause_list'
  | 'signature';

export type DocumentTemplateBinding =
  | 'static'
  | 'committee'
  | 'country'
  | 'title'
  | 'topic'
  | 'preambulatory_clauses'
  | 'operative_clauses'
  | 'sponsors'
  | 'signatories';

export interface DocumentTemplateBlockStyle {
  align: 'left' | 'center' | 'right' | 'justify';
  fontSize: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  weight: 'regular' | 'medium' | 'bold';
  italic: boolean;
  uppercase: boolean;
  dividerAfter: boolean;
  spacingAfter: 'none' | 'xs' | 'sm' | 'md' | 'lg';
  indent: number;
}

export interface DocumentTemplateBlock {
  id: string;
  kind: DocumentTemplateBlockKind;
  binding: DocumentTemplateBinding;
  label: string;
  required: boolean;
  guidance: string;
  placeholder: string;
  staticText: string;
  style: DocumentTemplateBlockStyle;
}

export interface DocumentTemplateDefinition {
  schemaVersion: 1;
  page: {
    size: 'A4' | 'letter';
    orientation: 'portrait' | 'landscape';
    marginMm: number;
    fontFamily: 'serif' | 'sans';
    lineHeight: number;
  };
  blocks: DocumentTemplateBlock[];
}

export interface DocumentTemplateView {
  id: string;
  name: string;
  documentType: string;
  description: string;
  version: number;
  definition: DocumentTemplateDefinition;
  definitionHash: string;
  builtIn: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RunDocumentTemplateSnapshot {
  runId: string;
  documentType: string;
  templateId: string;
  templateName: string;
  templateVersion: number;
  definition: DocumentTemplateDefinition;
  definitionHash: string;
  createdAt: string;
}

export interface DocumentContributionView {
  operationId: string;
  documentId: string;
  authorDelegateId: string;
  operationType: string;
  targetId: string | null;
  committedRevision: number | null;
  createdAt: string;
}

export interface StructuredDocumentBlockValue {
  blockId: string;
  binding: DocumentTemplateBinding;
  text: string | null;
  clauses: Array<{
    id: string;
    text: string;
    revision: number;
    subclauses: Array<{ id: string; text: string; revision: number }>;
  }>;
}

export interface StructuredDocumentContent {
  schemaVersion: 1;
  templateHash: string;
  blocks: StructuredDocumentBlockValue[];
}

const style = (overrides: Partial<DocumentTemplateBlockStyle> = {}): DocumentTemplateBlockStyle => ({
  align: 'left',
  fontSize: 'md',
  weight: 'regular',
  italic: false,
  uppercase: false,
  dividerAfter: false,
  spacingAfter: 'sm',
  indent: 0,
  ...overrides,
});

const block = (
  id: string,
  kind: DocumentTemplateBlockKind,
  binding: DocumentTemplateBinding,
  label: string,
  guidance: string,
  overrides: Partial<Omit<DocumentTemplateBlock, 'id' | 'kind' | 'binding' | 'label' | 'guidance' | 'style'>> & { style?: Partial<DocumentTemplateBlockStyle> } = {},
): DocumentTemplateBlock => ({
  id,
  kind,
  binding,
  label,
  guidance,
  required: overrides.required ?? true,
  placeholder: overrides.placeholder ?? label,
  staticText: overrides.staticText ?? '',
  style: style(overrides.style),
});

const page = (): DocumentTemplateDefinition['page'] => ({
  size: 'A4',
  orientation: 'portrait',
  marginMm: 22,
  fontFamily: 'serif',
  lineHeight: 1.55,
});

export const BUILT_IN_DOCUMENT_TEMPLATES: Array<Omit<DocumentTemplateView, 'definitionHash' | 'createdAt' | 'updatedAt'>> = [
  {
    id: 'tpl_position_paper_default',
    name: 'Standard Position Paper',
    documentType: 'position_paper',
    description: 'Formal country position with policy context and proposed measures.',
    version: 1,
    builtIn: true,
    definition: {
      schemaVersion: 1,
      page: page(),
      blocks: [
        block('pp_masthead', 'masthead', 'static', 'United Nations masthead', 'Preserve the formal institutional heading.', { staticText: 'UNITED NATIONS · POSITION PAPER', style: { align: 'center', fontSize: 'lg', weight: 'bold', uppercase: true, dividerAfter: true, spacingAfter: 'lg' } }),
        block('pp_committee', 'metadata', 'committee', 'Committee', 'Use the exact committee name supplied in the run context.'),
        block('pp_country', 'metadata', 'country', 'Country', 'Use the delegation country exactly as assigned.'),
        block('pp_topic', 'metadata', 'topic', 'Agenda item', 'State the agenda item precisely.', { style: { dividerAfter: true, spacingAfter: 'lg' } }),
        block('pp_position_heading', 'heading', 'static', 'National position', 'Introduce the country position section.', { staticText: 'NATIONAL POSITION', style: { fontSize: 'sm', weight: 'bold', uppercase: true } }),
        block('pp_position', 'rich_text', 'preambulatory_clauses', 'Policy position', 'Explain the country position, relevant commitments, and diplomatic priorities.', { placeholder: 'Country policy and relevant commitments', style: { align: 'justify', spacingAfter: 'lg' } }),
        block('pp_proposals_heading', 'heading', 'static', 'Proposed measures', 'Introduce actionable proposals.', { staticText: 'PROPOSED MEASURES', style: { fontSize: 'sm', weight: 'bold', uppercase: true } }),
        block('pp_proposals', 'clause_list', 'operative_clauses', 'Proposed measures', 'Provide concrete, feasible measures the delegation can defend in committee.', { placeholder: 'Numbered policy proposals', style: { align: 'justify' } }),
      ],
    },
  },
  {
    id: 'tpl_working_paper_default',
    name: 'Standard Working Paper',
    documentType: 'working_paper',
    description: 'Collaborative problem statement and proposed action framework.',
    version: 1,
    builtIn: true,
    definition: {
      schemaVersion: 1,
      page: page(),
      blocks: [
        block('wp_masthead', 'masthead', 'static', 'Working paper masthead', 'Preserve the document classification.', { staticText: 'WORKING PAPER', style: { align: 'center', fontSize: 'xl', weight: 'bold', uppercase: true, dividerAfter: true, spacingAfter: 'lg' } }),
        block('wp_title', 'heading', 'title', 'Title', 'Use a concise working title.', { style: { align: 'center', fontSize: 'lg', weight: 'bold' } }),
        block('wp_topic', 'metadata', 'topic', 'Topic', 'State the negotiated subject.', { style: { align: 'center', dividerAfter: true, spacingAfter: 'lg' } }),
        block('wp_context_heading', 'heading', 'static', 'Problem statement', 'Introduce the shared problem definition.', { staticText: 'PROBLEM STATEMENT', style: { fontSize: 'sm', weight: 'bold', uppercase: true } }),
        block('wp_context', 'rich_text', 'preambulatory_clauses', 'Problem statement', 'Summarize shared concerns and the factual basis for action.', { style: { align: 'justify', spacingAfter: 'lg' } }),
        block('wp_actions_heading', 'heading', 'static', 'Proposed actions', 'Introduce the negotiated action list.', { staticText: 'PROPOSED ACTIONS', style: { fontSize: 'sm', weight: 'bold', uppercase: true } }),
        block('wp_actions', 'clause_list', 'operative_clauses', 'Proposed actions', 'List agreed measures in implementation order.', { style: { align: 'justify' } }),
      ],
    },
  },
  {
    id: 'tpl_draft_resolution_default',
    name: 'UN Draft Resolution',
    documentType: 'draft_resolution',
    description: 'Formal UN-style draft resolution with preambulatory and operative clauses.',
    version: 1,
    builtIn: true,
    definition: {
      schemaVersion: 1,
      page: page(),
      blocks: [
        block('dr_masthead', 'masthead', 'static', 'Draft resolution masthead', 'Preserve the formal document classification.', { staticText: 'DRAFT RESOLUTION', style: { align: 'center', fontSize: 'xl', weight: 'bold', uppercase: true, dividerAfter: true, spacingAfter: 'lg' } }),
        block('dr_title', 'heading', 'title', 'Resolution title', 'Use the approved working title.', { style: { align: 'center', fontSize: 'lg', weight: 'bold' } }),
        block('dr_topic', 'metadata', 'topic', 'Agenda item', 'State the agenda item exactly.', { style: { align: 'center', dividerAfter: true, spacingAfter: 'lg' } }),
        block('dr_preambulatory', 'clause_list', 'preambulatory_clauses', 'Preambulatory clauses', 'Use UN preambulatory phrasing and end each clause with a comma.', { style: { align: 'justify', italic: true, spacingAfter: 'lg' } }),
        block('dr_operative', 'clause_list', 'operative_clauses', 'Operative clauses', 'Use numbered operative clauses, nested subclauses where needed, and end the final clause with a period.', { style: { align: 'justify', spacingAfter: 'lg' } }),
        block('dr_sponsors', 'signature', 'sponsors', 'Sponsors', 'List sponsoring delegations from the authoritative document roles.', { required: false, style: { dividerAfter: true } }),
        block('dr_signatories', 'signature', 'signatories', 'Signatories', 'List signatories from the authoritative document roles.', { required: false }),
      ],
    },
  },
];

export function definitionHash(definition: DocumentTemplateDefinition): string {
  return sha256Canonical(definition);
}

export function projectStructuredDocument(
  definition: DocumentTemplateDefinition,
  definitionHashValue: string,
  content: ResolutionDocumentContent,
  context: { committee?: string; country?: string; sponsors?: string[]; signatories?: string[] } = {},
): StructuredDocumentContent {
  return {
    schemaVersion: 1,
    templateHash: definitionHashValue,
    blocks: definition.blocks.map((item) => {
      if (item.binding === 'preambulatory_clauses' || item.binding === 'operative_clauses') {
        const clauses = item.binding === 'preambulatory_clauses' ? content.preambulatoryClauses : content.operativeClauses;
        return { blockId: item.id, binding: item.binding, text: null, clauses: clauses.map((clause) => ({ id: clause.id, text: clause.text, revision: clause.revision, subclauses: clause.subclauses.map((subclause) => ({ id: subclause.id, text: subclause.text, revision: subclause.revision })) })) };
      }
      const text = item.binding === 'static' ? item.staticText
        : item.binding === 'title' ? content.title
        : item.binding === 'topic' ? content.topic
        : item.binding === 'committee' ? context.committee ?? ''
        : item.binding === 'country' ? context.country ?? ''
        : item.binding === 'sponsors' ? (context.sponsors ?? []).join(', ')
        : item.binding === 'signatories' ? (context.signatories ?? []).join(', ')
        : '';
      return { blockId: item.id, binding: item.binding, text, clauses: [] };
    }),
  };
}

export function templateAgentContract(snapshot: RunDocumentTemplateSnapshot): Record<string, unknown> {
  return {
    documentType: snapshot.documentType,
    templateId: snapshot.templateId,
    templateVersion: snapshot.templateVersion,
    templateHash: snapshot.definitionHash,
    page: snapshot.definition.page,
    blocks: snapshot.definition.blocks.map((item) => ({
      id: item.id,
      kind: item.kind,
      binding: item.binding,
      label: item.label,
      required: item.required,
      guidance: item.guidance,
    })),
  };
}
