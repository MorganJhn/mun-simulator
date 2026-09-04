import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft, BookOpen, Bot, CalendarRange, Check, ChevronRight, Download, FilePlus2, FileText, FileUp, Gavel,
  Globe2, Library, MessageSquare, Plus, Save, Settings2, SlidersHorizontal, Trash2, Users, Wrench,
} from 'lucide-react';
import { DEFAULT_SCENARIO_RUN_DEFAULTS, normalizeScenarioRunDefaults } from '../../../../packages/scenario/src/run-defaults.js';
import { DEFAULT_CONFERENCE_SCHEDULE, DEFAULT_DRAFT_RESOLUTION_POLICY, normalizeConferenceSchedule, normalizeDraftResolutionPolicy } from '../../../../packages/scenario/src/conference-schedule.js';
import { DEFAULT_DELEGATION_TYPES, legacyProcedureComponents, normalizeDelegationTypes, normalizeProcedureComponents, normalizeScenarioToolPolicy } from '../../../../packages/scenario/src/extensibility.js';
import { DEFAULT_NUDGES, NUDGE_REASONS, NUDGE_VARIABLE_CATALOG, type NudgeReasonMeta } from '../../../../packages/scenario/src/nudges.js';
import type { DocumentTemplateView, ScenarioEditorDraft, ScenarioResourceDraft, ScenarioToolName } from '../types.js';
import type { ExtensionCatalog } from '../../../../packages/contracts/src/extensions.js';
import { Button, Checkbox, Field, Input, Select, Switch, Textarea } from './ui/index.js';
import { useIsMobile } from '../lib/useIsMobile.js';
import { MobileSectionPicker } from './MobileSectionPicker.js';
import { CountryFlag } from './ui/country-flag.js';
import { DelegationTypeEditor } from './scenario/DelegationTypeEditor.js';
import { ProcedureComponentEditor } from './scenario/ProcedureComponentEditor.js';
import '../styles/scenario-editor.css';

type SectionId = 'brief' | 'delegates' | 'instructions' | 'nudges' | 'resources' | 'procedure' | 'schedule' | 'defaults' | 'tools';

const ALL_TOOLS: ScenarioToolName[] = [
  'search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'write_position_paper', 'end_preparation',
  'read_conference_notes', 'write_conference_notes', 'read_transcript', 'inspect_current_state',
  'set_draft_resolution_role',
  'read_direct_notes', 'send_direct_note',
  'read_diplomatic_channels', 'send_channel_message', 'read_crisis_updates', 'submit_crisis_response',
  'raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn',
  'submit_room_turn', 'request_cotw_floor', 'give_cotw_speech', 'present_draft_resolution',
  'ask_draft_resolution_question', 'answer_draft_resolution_question',
];

const TOOL_GROUPS: Array<{ title: string; tools: ScenarioToolName[] }> = [
  { title: 'Preparation research', tools: ['search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'write_position_paper', 'end_preparation'] },
  { title: 'Committee record', tools: ['read_conference_notes', 'write_conference_notes', 'read_transcript', 'inspect_current_state'] },
  { title: 'Private messaging', tools: ['read_direct_notes', 'send_direct_note'] },
  { title: 'Backroom diplomacy', tools: ['read_diplomatic_channels', 'send_channel_message'] },
  { title: 'Crisis response', tools: ['read_crisis_updates', 'submit_crisis_response'] },
  { title: 'Formal floor', tools: ['raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn'] },
  { title: 'Working sessions', tools: ['submit_room_turn', 'request_cotw_floor', 'give_cotw_speech'] },
  { title: 'Draft resolutions', tools: ['set_draft_resolution_role', 'present_draft_resolution', 'ask_draft_resolution_question', 'answer_draft_resolution_question'] },
];

const SECTIONS: Array<{ id: SectionId; label: string; detail: string; icon: typeof Globe2 }> = [
  { id: 'brief', label: 'Committee brief', detail: 'Identity and research boundary', icon: Globe2 },
  { id: 'delegates', label: 'Delegations', detail: 'Roster and behavior notes', icon: Users },
  { id: 'instructions', label: 'Agent instructions', detail: 'Prompt additions by phase', icon: Bot },
  { id: 'nudges', label: 'Activity nudges', detail: 'Per-activity delegate instructions', icon: MessageSquare },
  { id: 'resources', label: 'Resource library', detail: 'Guides, rules, and evidence', icon: Library },
  { id: 'procedure', label: 'Rules of procedure', detail: 'Motions, timing, and limits', icon: Gavel },
  { id: 'schedule', label: 'Conference schedule', detail: 'Sessions, milestones, and DR rules', icon: CalendarRange },
  { id: 'defaults', label: 'Run defaults', detail: 'Documents, cadence, and budgets', icon: SlidersHorizontal },
  { id: 'tools', label: 'Tool policy', detail: 'Delegate capabilities', icon: Wrench },
];

const DEFAULT_TOOLS = ALL_TOOLS.filter((tool) => !['request_cotw_floor', 'give_cotw_speech', 'read_crisis_updates', 'submit_crisis_response'].includes(tool));

const DEFAULT_ROLL_CALL: ScenarioEditorDraft['procedure']['rollCall'] = {
  attendanceTypes: [
    { id: 'present', label: 'Present', canAbstain: true, canVote: true },
    { id: 'present_and_voting', label: 'Present and Voting', canAbstain: false, canVote: true },
  ],
  defaultsByDelegationType: {},
};

const DEFAULT_GSL: ScenarioEditorDraft['procedure']['gsl'] = {
  mode: 'fixed',
  fixed: 5,
  chairCanOverride: true,
  speakerSeconds: 60,
};

function defaultRunSettings(): ScenarioEditorDraft['runDefaults'] {
  return {
    documentTemplateIds: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.documentTemplateIds },
    messaging: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.messaging },
    diplomacy: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.diplomacy },
    limits: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.limits },
    providerResilience: { ...DEFAULT_SCENARIO_RUN_DEFAULTS.providerResilience },
  };
}

function slug(value: string): string {
  return value.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
}

function emptyDelegateProfile(country: string): ScenarioEditorDraft['delegateProfiles'][number] {
  return { id: slug(country), country, displayName: country, fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} };
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function newScenarioDraft(): ScenarioEditorDraft {
  const date = today();
  const profile = (country: string): ScenarioEditorDraft['delegateProfiles'][number] => ({ id: slug(country), country, displayName: country, fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', communicationStyle: '', publicMetadata: {} });
  const allowedMotions = ['moderated_caucus', 'unmoderated_caucus', 'present_draft_resolution'] as const;
  const precedence: ScenarioEditorDraft['procedure']['precedence'] = [
    { motionType: 'present_draft_resolution', priority: 400, tieBreak: 'submission_order' },
    { motionType: 'consultation_of_whole', priority: 300, tieBreak: 'longer_duration' },
    { motionType: 'moderated_caucus', priority: 200, tieBreak: 'longer_duration' },
    { motionType: 'unmoderated_caucus', priority: 100, tieBreak: 'longer_duration' },
  ];
  const procedureConfiguration = {
    moderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1200, minSpeakerSeconds: 15, maxSpeakerSeconds: 180, minimumCompleteSlots: 1 },
    unmoderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1500 },
    consultationOfWhole: { minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 },
  };
  const presentation = { presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3, answerMode: 'lead_sponsor' as const };
  return {
    schemaVersion: 1,
    id: 'new-committee',
    title: 'New committee scenario',
    committeeName: 'United Nations Committee',
    committeeShortName: 'UN Committee',
    agenda: '',
    knowledgeCutoff: date,
    defaultSeed: 'committee-v1',
    delegations: ['China', 'France', 'United States'],
    delegateProfiles: ['China', 'France', 'United States'].map(profile),
    delegationTypes: structuredClone(DEFAULT_DELEGATION_TYPES),
    procedureComponents: legacyProcedureComponents([...allowedMotions], precedence, procedureConfiguration, presentation),
    toolPolicy: normalizeScenarioToolPolicy(undefined, [...DEFAULT_TOOLS]),
    requiredExtensions: [],
    prompts: { protocol: '', assignment: '', preparation: '', conference: '' },
    allowedTools: [...DEFAULT_TOOLS],
    runDefaults: defaultRunSettings(),
    conferenceSchedule: normalizeConferenceSchedule(DEFAULT_CONFERENCE_SCHEDULE),
    draftResolutionPolicy: normalizeDraftResolutionPolicy(DEFAULT_DRAFT_RESOLUTION_POLICY),
    procedure: {
      allowedMotions: [...allowedMotions],
      precedence,
      allowPointsOfInformation: true,
      maxSessions: 2,
      cotwEmptyFloor: 'allow_one_retry',
      fallbackCaucus: { topic: '', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
      ...procedureConfiguration,
      presentation,
      rollCall: structuredClone(DEFAULT_ROLL_CALL),
      gsl: structuredClone(DEFAULT_GSL),
    },
    resources: [
      { id: 'background-guide', title: 'Background guide', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/background-guide', origin: 'harness', retrievedDate: date, knowledgeDate: date, documentType: 'guide', text: '# Background guide\n\nDefine the issue, key terms, history, and questions that delegates must research.' },
      { id: 'rules-excerpt', title: 'Rules of procedure', publisher: 'Scenario author', publishedDate: date, sourceUrl: 'local:harness/rules', origin: 'harness', retrievedDate: date, knowledgeDate: date, documentType: 'rules', text: '# Rules of procedure\n\nDefine the committee procedure available to delegates.' },
    ],
  };
}

/** Keep older imported drafts and hot-reloaded editor state safe as the editor schema grows. */
export function normalizeScenarioDraft(value: ScenarioEditorDraft): ScenarioEditorDraft {
  const blank = newScenarioDraft();
  const procedure = value.procedure ?? blank.procedure;
  return {
    ...blank,
    ...value,
    delegations: Array.isArray(value.delegations) ? value.delegations : blank.delegations,
    delegateProfiles: Array.isArray(value.delegateProfiles) ? value.delegateProfiles : blank.delegateProfiles,
    delegationTypes: normalizeDelegationTypes(value.delegationTypes),
    procedureComponents: normalizeProcedureComponents(value.procedureComponents, blank.procedureComponents),
    toolPolicy: normalizeScenarioToolPolicy(value.toolPolicy, Array.isArray(value.allowedTools) ? value.allowedTools : blank.allowedTools),
    requiredExtensions: Array.isArray(value.requiredExtensions) ? value.requiredExtensions : [],
    prompts: { ...blank.prompts, ...(value.prompts ?? {}) },
    allowedTools: Array.isArray(value.allowedTools) ? value.allowedTools : blank.allowedTools,
    resources: Array.isArray(value.resources) ? value.resources : blank.resources,
    runDefaults: normalizeScenarioRunDefaults(value.runDefaults),
    conferenceSchedule: normalizeConferenceSchedule(value.conferenceSchedule),
    draftResolutionPolicy: normalizeDraftResolutionPolicy(value.draftResolutionPolicy),
    procedure: {
      ...blank.procedure,
      ...procedure,
      allowedMotions: Array.isArray(procedure.allowedMotions) ? procedure.allowedMotions : blank.procedure.allowedMotions,
      precedence: Array.isArray(procedure.precedence) ? procedure.precedence : blank.procedure.precedence,
      fallbackCaucus: { ...blank.procedure.fallbackCaucus, ...(procedure.fallbackCaucus ?? {}) },
      moderatedCaucus: { ...blank.procedure.moderatedCaucus, ...(procedure.moderatedCaucus ?? {}) },
      unmoderatedCaucus: { ...blank.procedure.unmoderatedCaucus, ...(procedure.unmoderatedCaucus ?? {}) },
      consultationOfWhole: { ...blank.procedure.consultationOfWhole, ...(procedure.consultationOfWhole ?? {}) },
      presentation: { ...blank.procedure.presentation, ...(procedure.presentation ?? {}) },
      rollCall: (procedure as unknown as { rollCall?: ScenarioEditorDraft['procedure']['rollCall']; roll_call?: ScenarioEditorDraft['procedure']['rollCall'] }).rollCall
        ?? (procedure as unknown as { roll_call?: ScenarioEditorDraft['procedure']['rollCall'] }).roll_call
        ?? structuredClone(DEFAULT_ROLL_CALL),
      gsl: (procedure as unknown as { gsl?: ScenarioEditorDraft['procedure']['gsl'] }).gsl ?? structuredClone(DEFAULT_GSL),
    },
  };
}

function requiredToolsFor(draft: ScenarioEditorDraft): Set<ScenarioToolName> {
  const requiredTools = new Set<ScenarioToolName>(['end_preparation', 'raise_motion', 'cast_vote', 'request_floor', 'give_speech', 'end_turn']);
  if (draft.procedure.allowPointsOfInformation) { requiredTools.add('raise_point'); requiredTools.add('answer_point'); }
  if (draft.procedure.allowedMotions.includes('unmoderated_caucus')) requiredTools.add('submit_room_turn');
  if (draft.procedure.allowedMotions.includes('consultation_of_whole')) { requiredTools.add('request_cotw_floor'); requiredTools.add('give_cotw_speech'); }
  if (draft.procedure.allowedMotions.includes('present_draft_resolution')) { requiredTools.add('present_draft_resolution'); requiredTools.add('ask_draft_resolution_question'); requiredTools.add('answer_draft_resolution_question'); }
  if (draft.runDefaults.messaging.enabled) { requiredTools.add('read_direct_notes'); requiredTools.add('send_direct_note'); }
  if (draft.runDefaults.diplomacy.enabled) { requiredTools.add('read_diplomatic_channels'); requiredTools.add('send_channel_message'); }
  return requiredTools;
}

function issuesFor(draft: ScenarioEditorDraft): string[] {
  const issues: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(draft.id)) issues.push('Scenario ID has an invalid format.');
  if (!draft.title.trim() || !draft.committeeName.trim() || !draft.agenda.trim()) issues.push('Complete the committee brief.');
  if (draft.delegations.length < 3 || draft.delegations.some((country) => !country.trim())) issues.push('Add at least three named delegations.');
  if (!draft.resources.some((resource) => resource.id === 'background-guide') || !draft.resources.some((resource) => resource.id === 'rules-excerpt')) issues.push('Keep the background guide and rules excerpt.');
  const requiredTools = requiredToolsFor(draft);
  const missingTools = [...requiredTools].filter((tool) => !draft.allowedTools.includes(tool));
  if (missingTools.length) issues.push(`Enable ${missingTools.length} tool${missingTools.length === 1 ? '' : 's'} required by the procedure.`);
  try { normalizeScenarioRunDefaults(draft.runDefaults); } catch (error) { issues.push(error instanceof Error ? error.message : 'Run defaults are invalid.'); }
  try { normalizeConferenceSchedule(draft.conferenceSchedule); } catch (error) { issues.push(error instanceof Error ? error.message : 'Conference schedule is invalid.'); }
  try { normalizeDraftResolutionPolicy(draft.draftResolutionPolicy); } catch (error) { issues.push(error instanceof Error ? error.message : 'Draft-resolution policy is invalid.'); }
  return issues;
}

function extensionIssuesFor(draft: ScenarioEditorDraft, catalog: ExtensionCatalog | undefined): string[] {
  if (!catalog) return ['Installed extension catalog is unavailable.'];
  const primitiveIds = new Set(catalog.procedurePrimitives.map((item) => item.id));
  const toolIds = new Set(catalog.tools.map((item) => item.id));
  const typeIds = new Set(draft.delegationTypes.map((item) => item.id));
  const issues: string[] = [];
  for (const component of draft.procedureComponents) if (!primitiveIds.has(component.primitiveId)) issues.push(`Missing procedure primitive: ${component.primitiveId}`);
  for (const toolId of draft.toolPolicy.enabledToolIds) if (!toolIds.has(toolId)) issues.push(`Missing tool extension: ${toolId}`);
  for (const profile of draft.delegateProfiles) if (!typeIds.has(profile.delegationTypeId)) issues.push(`${profile.displayName} references missing delegation type ${profile.delegationTypeId}.`);
  return issues;
}

function NumberField({ label, value, onChange, min = 1, max }: { label: string; value: number; onChange: (value: number) => void; min?: number; max?: number }) {
  const id = `scenario-${slug(label)}`;
  return <Field label={label} htmlFor={id}><Input id={id} type="number" min={min} max={max} value={value} onChange={(event) => onChange(Number(event.target.value))} /></Field>;
}

export function ScenarioEditor({ draft, mode, dirty, pending, error, documentTemplates, extensionCatalog, onChange, onBack, onSave }: {
  draft: ScenarioEditorDraft;
  mode: 'create' | 'update';
  dirty: boolean;
  pending: boolean;
  error?: string | undefined;
  documentTemplates: DocumentTemplateView[];
  extensionCatalog?: ExtensionCatalog | undefined;
  onChange: (draft: ScenarioEditorDraft) => void;
  onBack: () => void;
  onSave: () => void;
}) {
  const [section, setSection] = useState<SectionId>('brief');
  const [resourceId, setResourceId] = useState('background-guide');
  // Task 5: mobile-only section picker — desktop rail buttons untouched.
  const isMobile = useIsMobile();
  const issues = useMemo(() => [...issuesFor(draft), ...extensionIssuesFor(draft, extensionCatalog)], [draft, extensionCatalog]);
  const requiredTools = useMemo(() => requiredToolsFor(draft), [draft]);
  const activeResource = draft.resources.find((resource) => resource.id === resourceId) ?? draft.resources[0];
  const updateResource = (next: ScenarioResourceDraft) => {
    if (activeResource && next.id !== activeResource.id) setResourceId(next.id);
    onChange({ ...draft, resources: draft.resources.map((resource) => resource.id === activeResource?.id ? next : resource) });
  };
  const setProcedure = <K extends keyof ScenarioEditorDraft['procedure']>(key: K, value: ScenarioEditorDraft['procedure'][K]) => onChange({ ...draft, procedure: { ...draft.procedure, [key]: value } });
  const setProcedureComponents = (procedureComponents: ScenarioEditorDraft['procedureComponents']) => {
    const motionByPrimitive = { 'core.motion.moderated-caucus': 'moderated_caucus', 'core.motion.unmoderated-caucus': 'unmoderated_caucus', 'core.motion.consultation-of-whole': 'consultation_of_whole', 'core.motion.present-draft-resolution': 'present_draft_resolution' } as const;
    const enabled = procedureComponents.filter((component) => component.enabled && component.primitiveId in motionByPrimitive);
    const allowedMotions = [...new Set(enabled.map((component) => motionByPrimitive[component.primitiveId as keyof typeof motionByPrimitive]))];
    const selected = (primitiveId: string) => enabled.find((component) => component.primitiveId === primitiveId);
    const moderated = selected('core.motion.moderated-caucus'); const unmoderated = selected('core.motion.unmoderated-caucus'); const cotw = selected('core.motion.consultation-of-whole'); const presentation = selected('core.motion.present-draft-resolution');
    const precedence = draft.procedure.precedence.map((rule) => { const component = enabled.find((item) => motionByPrimitive[item.primitiveId as keyof typeof motionByPrimitive] === rule.motionType); return component ? { motionType: rule.motionType, priority: component.precedence.priority, tieBreak: component.precedence.tieBreak } : rule; });
    onChange({ ...draft, procedureComponents, procedure: { ...draft.procedure, allowedMotions, precedence, moderatedCaucus: { ...draft.procedure.moderatedCaucus, ...(moderated?.configuration ?? {}) }, unmoderatedCaucus: { ...draft.procedure.unmoderatedCaucus, ...(unmoderated?.configuration ?? {}) }, consultationOfWhole: { ...draft.procedure.consultationOfWhole, ...(cotw?.configuration ?? {}) }, presentation: { ...draft.procedure.presentation, ...(presentation?.configuration ?? {}) } } });
  };
  const toggleMotion = (motion: ScenarioEditorDraft['procedure']['allowedMotions'][number], enabled: boolean) => {
    const allowedMotions = enabled ? [...new Set([...draft.procedure.allowedMotions, motion])] : draft.procedure.allowedMotions.filter((item) => item !== motion);
    const tools = new Set(draft.allowedTools);
    if (enabled && motion === 'unmoderated_caucus') tools.add('submit_room_turn');
    if (enabled && motion === 'consultation_of_whole') { tools.add('request_cotw_floor'); tools.add('give_cotw_speech'); }
    if (enabled && motion === 'present_draft_resolution') { tools.add('present_draft_resolution'); tools.add('ask_draft_resolution_question'); tools.add('answer_draft_resolution_question'); }
    onChange({ ...draft, allowedTools: [...tools], procedure: { ...draft.procedure, allowedMotions } });
  };
  const setToolsEnabled = (tools: ScenarioToolName[], enabled: boolean) => {
    const allowedTools = new Set(draft.allowedTools);
    const enabledToolIds = new Set(draft.toolPolicy.enabledToolIds);
    for (const tool of tools) { const extensionId = `core.tool.${tool.replaceAll('_', '-')}`; if (enabled) { allowedTools.add(tool); enabledToolIds.add(extensionId); } else { allowedTools.delete(tool); enabledToolIds.delete(extensionId); } }
    onChange({ ...draft, allowedTools: [...allowedTools], toolPolicy: { ...draft.toolPolicy, enabledToolIds: [...enabledToolIds] } });
  };
  const setToolEnabled = (tool: ScenarioToolName, enabled: boolean) => setToolsEnabled([tool], enabled);
  const exportDraft = () => {
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${draft.id || 'scenario'}.mun-scenario.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="scenario-studio" aria-label="Scenario editor">
      <header className="scenario-studio__header">
        <Button variant="ghost" size="icon" aria-label="Back to start" onClick={onBack}><ArrowLeft size={18} /></Button>
        <div className="scenario-studio__title">
          <span>Scenario studio</span>
          <strong>{draft.title || 'Untitled scenario'}</strong>
        </div>
        <span className={`scenario-studio__save-state${dirty ? ' is-dirty' : ''}`}>{dirty ? 'Unsaved changes' : 'Saved'}</span>
        <Button variant="ghost" icon={<Download size={15} />} onClick={exportDraft}>Export</Button>
        <Button icon={<Save size={15} />} loading={pending} disabled={issues.length > 0} onClick={onSave}>{mode === 'create' ? 'Create scenario' : 'Save scenario'}</Button>
      </header>

      {isMobile ? (
        <MobileSectionPicker
          sections={SECTIONS}
          value={section}
          onChange={(id) => setSection(id as SectionId)}
          label="Scenario section"
        />
      ) : null}

      <div className="scenario-studio__body">
        <nav className="scenario-studio__rail" aria-label="Scenario sections">
          <div className="scenario-studio__rail-label">Configuration</div>
          {SECTIONS.map((item) => {
            const Icon = item.icon;
            return (
              <button key={item.id} type="button" className={`scenario-studio__nav${section === item.id ? ' is-active' : ''}`} onClick={() => setSection(item.id)}>
                <Icon size={17} />
                <span><strong>{item.label}</strong><small>{item.detail}</small></span>
                <ChevronRight size={14} />
              </button>
            );
          })}
          <div className="scenario-studio__rail-status">
            <span>{issues.length ? `${issues.length} item${issues.length === 1 ? '' : 's'} to fix` : 'Ready to save'}</span>
            <div className="scenario-studio__progress"><i style={{ width: `${Math.round(((SECTIONS.findIndex((item) => item.id === section) + 1) / SECTIONS.length) * 100)}%` }} /></div>
          </div>
        </nav>

        <main className="scenario-studio__canvas" id={`scenario-section-${section}`} data-active-section={section}>
          {section === 'brief' ? (
            <EditorSection icon={<Globe2 size={18} />} title="Committee brief" description="Set the committee identity and the research time boundary.">
              <div className="scenario-form-grid scenario-form-grid--two">
                <Field label="Scenario title" htmlFor="scenario-title"><Input id="scenario-title" value={draft.title} onChange={(event) => onChange({ ...draft, title: event.target.value })} /></Field>
                <Field label="Scenario ID" htmlFor="scenario-id" hint={mode === 'update' ? 'The ID cannot change after creation.' : 'Use lowercase letters, numbers, and hyphens.'}><Input id="scenario-id" value={draft.id} disabled={mode === 'update'} onChange={(event) => onChange({ ...draft, id: slug(event.target.value) })} /></Field>
                <Field label="Committee name" htmlFor="scenario-committee"><Input id="scenario-committee" value={draft.committeeName} onChange={(event) => onChange({ ...draft, committeeName: event.target.value })} /></Field>
                <Field label="Short name" htmlFor="scenario-short"><Input id="scenario-short" value={draft.committeeShortName} onChange={(event) => onChange({ ...draft, committeeShortName: event.target.value })} /></Field>
                <div className="scenario-form-grid__wide"><Field label="Agenda" htmlFor="scenario-agenda"><Textarea id="scenario-agenda" rows={3} value={draft.agenda} onChange={(event) => onChange({ ...draft, agenda: event.target.value })} /></Field></div>
                <Field label="Knowledge cutoff" htmlFor="scenario-cutoff" hint="Delegates cannot use material after this date."><Input id="scenario-cutoff" type="date" value={draft.knowledgeCutoff} onChange={(event) => onChange({ ...draft, knowledgeCutoff: event.target.value })} /></Field>
                <Field label="Default seed" htmlFor="scenario-seed"><Input id="scenario-seed" value={draft.defaultSeed} onChange={(event) => onChange({ ...draft, defaultSeed: event.target.value })} /></Field>
              </div>
            </EditorSection>
          ) : null}

          {section === 'delegates' ? (
            <EditorSection icon={<Users size={18} />} title="Delegations" description="Set the roster, delegation types, and agent guidance." action={<Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={() => { const country=`Delegation ${draft.delegations.length + 1}`;onChange({ ...draft, delegations: [...draft.delegations, country], delegateProfiles: [...draft.delegateProfiles, emptyDelegateProfile(country)] }); }}>Add delegation</Button>}>
              <DelegationTypeEditor value={draft.delegationTypes} presets={extensionCatalog?.delegationTypePresets ?? []} tools={extensionCatalog?.tools ?? []} onChange={(delegationTypes) => onChange({ ...draft, delegationTypes })} />
              <div className="delegate-editor-list">
                {draft.delegations.map((country, index) => {
                  const profile = draft.delegateProfiles.find((item) => item.country === country) ?? emptyDelegateProfile(country);
                  return (
                    <div className="delegate-editor-row" key={`${profile.id}-${index}`}>
                      <CountryFlag country={country} size={30} />
                      <div className="delegate-editor-row__fields">
                        <div className="delegate-editor-row__identity"><Field label="Roster name" htmlFor={`delegation-name-${index}`}><Input id={`delegation-name-${index}`} value={country} onChange={(event) => { const nextCountry=event.target.value;const delegations=[...draft.delegations];delegations[index]=nextCountry;const delegateProfiles=draft.delegateProfiles.filter((item)=>item.country!==country);delegateProfiles.splice(index,0,{...profile,id:slug(nextCountry),country:nextCountry,displayName:profile.displayName===country?nextCountry:profile.displayName});onChange({...draft,delegations,delegateProfiles}); }} /></Field><Field label="Display name" htmlFor={`delegation-display-${index}`}><Input id={`delegation-display-${index}`} value={profile.displayName} onChange={(event)=>onChange({...draft,delegateProfiles:draft.delegateProfiles.map((item)=>item.country===country?{...item,displayName:event.target.value}:item)})}/></Field><Field label="Delegation type" htmlFor={`delegation-type-${index}`}><Select id={`delegation-type-${index}`} value={profile.delegationTypeId} onChange={(event)=>onChange({...draft,delegateProfiles:draft.delegateProfiles.map((item)=>item.country===country?{...item,delegationTypeId:event.target.value}:item)})}>{draft.delegationTypes.map((type)=><option key={type.id} value={type.id}>{type.name}</option>)}</Select></Field><Checkbox label="Fictional delegation" checked={profile.fictional} onChange={(event)=>onChange({...draft,delegateProfiles:draft.delegateProfiles.map((item)=>item.country===country?{...item,fictional:event.target.checked}:item)})}/></div>
                        <div className="delegate-editor-row__guidance"><Field label="Preconfigured stance" htmlFor={`delegation-stance-${index}`} hint="Policy background supplied to the delegate; leave room for agent judgment."><Textarea id={`delegation-stance-${index}`} rows={3} value={profile.stance} onChange={(event)=>onChange({...draft,delegateProfiles:draft.delegateProfiles.map((item)=>item.country===country?{...item,stance:event.target.value}:item)})}/></Field><Field label="Behavior / personality profile" htmlFor={`delegation-behavior-${index}`}><Textarea id={`delegation-behavior-${index}`} rows={3} value={profile.behaviorProfile} onChange={(event)=>onChange({...draft,delegateProfiles:draft.delegateProfiles.map((item)=>item.country===country?{...item,behaviorProfile:event.target.value}:item)})}/></Field><Field label="Communication style" htmlFor={`delegation-style-${index}`}><Input id={`delegation-style-${index}`} placeholder="Concise, coalition-oriented, formal…" value={profile.communicationStyle} onChange={(event) => onChange({ ...draft, delegateProfiles: draft.delegateProfiles.map((item) => item.country === country ? { ...item, communicationStyle: event.target.value } : item) })} /></Field></div>
                      </div>
                      <Button variant="ghost" size="icon-sm" aria-label={`Remove ${country}`} disabled={draft.delegations.length <= 3} onClick={() => onChange({ ...draft, delegations: draft.delegations.filter((_, itemIndex) => itemIndex !== index), delegateProfiles: draft.delegateProfiles.filter((item) => item.country !== country) })}><Trash2 size={15} /></Button>
                    </div>
                  );
                })}
              </div>
            </EditorSection>
          ) : null}

          {section === 'instructions' ? (
            <EditorSection icon={<Bot size={18} />} title="Agent instructions" description="Add scenario-specific instructions. The harness keeps its fixed safety and protocol instructions.">
              <div className="prompt-editor-list">
                <PromptField label="Protocol addition" detail="Applies to every delegate and every phase." value={draft.prompts.protocol} onChange={(protocol) => onChange({ ...draft, prompts: { ...draft.prompts, protocol } })} />
                <PromptField label="Assignment addition" detail="Follows the country, committee, agenda, and cutoff assignment." value={draft.prompts.assignment} onChange={(assignment) => onChange({ ...draft, prompts: { ...draft.prompts, assignment } })} />
                <PromptField label="Preparation instructions" detail="Controls research priorities, position-paper goals, and evidence use." value={draft.prompts.preparation} onChange={(preparation) => onChange({ ...draft, prompts: { ...draft.prompts, preparation } })} />
                <PromptField label="Conference instructions" detail="Controls debate behavior, negotiation goals, and drafting constraints." value={draft.prompts.conference} onChange={(conference) => onChange({ ...draft, prompts: { ...draft.prompts, conference } })} />
              </div>
            </EditorSection>
          ) : null}

          {section === 'nudges' ? (
            <EditorSection icon={<MessageSquare size={18} />} title="Activity nudges" description="Per-activity delegate instructions with {{variables}} the engine fills in. Blank = harness default.">
                {NUDGE_REASONS.map((meta) => (
                  <NudgeField
                    key={meta.reason}
                    meta={meta}
                    value={draft.prompts.nudges?.[meta.reason] ?? ''}
                    defaultText={DEFAULT_NUDGES[meta.reason as keyof typeof DEFAULT_NUDGES] ?? ''}
                    onChange={(text) => {
                      const nudges = { ...(draft.prompts.nudges ?? {}) };
                      if (text.trim()) nudges[meta.reason] = text; else delete nudges[meta.reason];
                      onChange({ ...draft, prompts: { ...draft.prompts, nudges } });
                    }}
                  />
                ))}
            </EditorSection>
          ) : null}

          {section === 'resources' ? (
            <EditorSection icon={<Library size={18} />} title="Resource library" description="Give delegates a bounded local corpus for preparation." action={<Button variant="secondary" size="sm" icon={<FilePlus2 size={14} />} onClick={() => { let suffix=draft.resources.length+1;while(draft.resources.some((item)=>item.id===`source-${suffix}`))suffix+=1;const resource={id:`source-${suffix}`,title:'New source',publisher:'Scenario author',publishedDate:draft.knowledgeCutoff,sourceUrl:'local:harness/source',origin:'harness' as const,retrievedDate:today(),knowledgeDate:draft.knowledgeCutoff,documentType:'reference',text:''};onChange({...draft,resources:[...draft.resources,resource]});setResourceId(resource.id); }}>Add resource</Button>}>
              <div className="resource-editor">
                <aside className="resource-editor__list">
                  {draft.resources.map((resource) => <button key={resource.id} type="button" className={`resource-editor__item${activeResource?.id === resource.id ? ' is-active' : ''}`} onClick={() => setResourceId(resource.id)}><FileText size={15} /><span><strong>{resource.title}</strong><small>{resource.documentType} · {resource.text.length.toLocaleString()} chars</small></span></button>)}
                </aside>
                {activeResource ? <ResourceForm resource={activeResource} locked={activeResource.id === 'background-guide' || activeResource.id === 'rules-excerpt'} onChange={updateResource} onRemove={() => { const resources=draft.resources.filter((item)=>item.id!==activeResource.id);onChange({...draft,resources});setResourceId(resources[0]?.id??''); }} /> : <div className="resource-editor__empty">Add a resource to begin.</div>}
              </div>
            </EditorSection>
          ) : null}

          {section === 'procedure' ? (
            <EditorSection icon={<Gavel size={18} />} title="Rules of procedure" description="Compose conference procedure from installed, executable primitives.">
              <ProcedureComponentEditor value={draft.procedureComponents} primitives={extensionCatalog?.procedurePrimitives ?? []} onChange={setProcedureComponents} />
              <div className="procedure-editor__block" aria-label="Roll Call">
                <h3>Roll Call</h3>
                <p>Attendance types and per-delegation defaults. First type is the default.</p>
                <table className="roll-call-table" aria-label="Attendance types">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Label</th>
                      <th>Can abstain</th>
                      <th>Can vote</th>
                      <th>Default</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draft.procedure.rollCall.attendanceTypes.map((t, i) => (
                      <tr key={`roll-call-${t.id}-${i}`}>
                        <td>
                          <Input
                            aria-label={`Attendance type ${i + 1} id`}
                            value={t.id}
                            onChange={(event) => {
                              const next = [...draft.procedure.rollCall.attendanceTypes];
                              next[i] = { ...t, id: event.target.value.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '') };
                              onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes: next } } });
                            }}
                          />
                        </td>
                        <td>
                          <Input
                            aria-label={`Attendance type ${i + 1} label`}
                            value={t.label}
                            onChange={(event) => {
                              const next = [...draft.procedure.rollCall.attendanceTypes];
                              next[i] = { ...t, label: event.target.value };
                              onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes: next } } });
                            }}
                          />
                        </td>
                        <td>
                          <Switch
                            aria-label={`Attendance type ${t.id} can abstain`}
                            checked={t.canAbstain}
                            onChange={(event) => {
                              const next = [...draft.procedure.rollCall.attendanceTypes];
                              next[i] = { ...t, canAbstain: event.target.checked };
                              onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes: next } } });
                            }}
                          />
                        </td>
                        <td>
                          <Switch
                            aria-label={`Attendance type ${t.id} can vote`}
                            checked={t.canVote}
                            onChange={(event) => {
                              const next = [...draft.procedure.rollCall.attendanceTypes];
                              next[i] = { ...t, canVote: event.target.checked };
                              onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes: next } } });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            type="radio"
                            name="roll-call-default"
                            aria-label={`Default attendance type ${t.id}`}
                            checked={i === 0}
                            onChange={() => {
                              const next = [...draft.procedure.rollCall.attendanceTypes];
                              const [selected] = next.splice(i, 1);
                              if (selected) {
                                next.unshift(selected);
                                onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes: next } } });
                              }
                            }}
                          />
                        </td>
                        <td>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Remove ${t.id}`}
                            disabled={draft.procedure.rollCall.attendanceTypes.length <= 1}
                            onClick={() => {
                              const attendanceTypes = draft.procedure.rollCall.attendanceTypes.filter((_, idx) => idx !== i);
                              const defaultsByDelegationType = { ...draft.procedure.rollCall.defaultsByDelegationType };
                              for (const key of Object.keys(defaultsByDelegationType)) {
                                if (defaultsByDelegationType[key] === t.id) delete defaultsByDelegationType[key];
                              }
                              onChange({ ...draft, procedure: { ...draft.procedure, rollCall: { ...draft.procedure.rollCall, attendanceTypes, defaultsByDelegationType } } });
                            }}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus size={14} />}
                  onClick={() => {
                    const id = `type-${Date.now()}`;
                    onChange({
                      ...draft,
                      procedure: {
                        ...draft.procedure,
                        rollCall: {
                          ...draft.procedure.rollCall,
                          attendanceTypes: [...draft.procedure.rollCall.attendanceTypes, { id, label: 'New type', canAbstain: true, canVote: true }],
                        },
                      },
                    });
                  }}
                >
                  Add attendance type
                </Button>
                <div className="roll-call-defaults" aria-label="Per delegation type defaults">
                  <h4>Per delegation type defaults</h4>
                  {draft.delegationTypes.map((dt) => (
                    <Field key={dt.id} label={`${dt.name} default`} htmlFor={`roll-call-default-${dt.id}`}>
                      <Select
                        id={`roll-call-default-${dt.id}`}
                        value={draft.procedure.rollCall.defaultsByDelegationType[dt.id] ?? draft.procedure.rollCall.attendanceTypes[0]?.id ?? ''}
                        onChange={(event) => {
                          onChange({
                            ...draft,
                            procedure: {
                              ...draft.procedure,
                              rollCall: {
                                ...draft.procedure.rollCall,
                                defaultsByDelegationType: { ...draft.procedure.rollCall.defaultsByDelegationType, [dt.id]: event.target.value },
                              },
                            },
                          });
                        }}
                      >
                        {draft.procedure.rollCall.attendanceTypes.map((at) => (
                          <option key={at.id} value={at.id}>
                            {at.label}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ))}
                </div>
              </div>
              <div className="procedure-editor__block" aria-label="GSL">
                <h3>General Speaker&apos;s List (GSL)</h3>
                <p>Threshold and timing before the floor opens.</p>
                <div className="gsl-mode">
                  <label>
                    <input
                      type="radio"
                      name="gsl-mode"
                      value="percent"
                      checked={draft.procedure.gsl.mode === 'percent'}
                      onChange={() => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, mode: 'percent', percent: draft.procedure.gsl.percent ?? 30 } } })}
                    />{' '}
                    Percent
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="gsl-mode"
                      value="fixed"
                      checked={draft.procedure.gsl.mode === 'fixed'}
                      onChange={() => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, mode: 'fixed', fixed: draft.procedure.gsl.fixed ?? 5 } } })}
                    />{' '}
                    Fixed
                  </label>
                </div>
                {draft.procedure.gsl.mode === 'percent' ? (
                  <NumberField
                    label="GSL percent (5-100)"
                    min={5}
                    max={100}
                    value={draft.procedure.gsl.percent ?? 30}
                    onChange={(value) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, percent: value } } })}
                  />
                ) : (
                  <NumberField
                    label="GSL fixed count (1-20)"
                    min={1}
                    max={20}
                    value={draft.procedure.gsl.fixed ?? 5}
                    onChange={(value) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, fixed: value } } })}
                  />
                )}
                <div className="scenario-form-grid scenario-form-grid--three">
                  <NumberField
                    label="Minimum speakers"
                    min={1}
                    max={20}
                    value={draft.procedure.gsl.minSpeakers ?? 1}
                    onChange={(value) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, minSpeakers: value } } })}
                  />
                  <NumberField
                    label="Maximum speakers"
                    min={1}
                    max={20}
                    value={draft.procedure.gsl.maxSpeakers ?? 20}
                    onChange={(value) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, maxSpeakers: value } } })}
                  />
                  <NumberField
                    label="Speaker seconds (15-600)"
                    min={15}
                    max={600}
                    value={draft.procedure.gsl.speakerSeconds ?? 60}
                    onChange={(value) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, speakerSeconds: value } } })}
                  />
                </div>
                <Checkbox
                  label="Chair can override threshold"
                  checked={draft.procedure.gsl.chairCanOverride}
                  onChange={(event) => onChange({ ...draft, procedure: { ...draft.procedure, gsl: { ...draft.procedure.gsl, chairCanOverride: event.target.checked } } })}
                />
              </div>
              <details className="legacy-procedure-controls"><summary>Legacy runtime compatibility controls</summary>
              <div className="procedure-editor">
                <div className="procedure-editor__block">
                  <h3>Motion set</h3>
                  <div className="motion-checks">
                    {(['moderated_caucus','unmoderated_caucus','consultation_of_whole','present_draft_resolution'] as const).map((motion) => <Checkbox key={motion} label={motion.replaceAll('_',' ')} checked={draft.procedure.allowedMotions.includes(motion)} onChange={(event) => toggleMotion(motion, event.target.checked)} />)}
                  </div>
                  <Checkbox label="Allow points of information" checked={draft.procedure.allowPointsOfInformation} onChange={(event) => setProcedure('allowPointsOfInformation', event.target.checked)} />
                </div>
                <div className="procedure-editor__block">
                  <h3>Motion precedence</h3>
                  <div className="precedence-editor">
                    {draft.procedure.precedence.map((rule, index) => (
                      <div key={rule.motionType} className="precedence-editor__row">
                        <span>{rule.motionType.replaceAll('_', ' ')}</span>
                        <Field label="Priority" htmlFor={`precedence-${rule.motionType}`}><Input id={`precedence-${rule.motionType}`} type="number" min={0} value={rule.priority} onChange={(event) => { const precedence=[...draft.procedure.precedence];precedence[index]={...rule,priority:Number(event.target.value)};setProcedure('precedence',precedence); }} /></Field>
                        <Field label="Tie break" htmlFor={`tie-${rule.motionType}`}><Select id={`tie-${rule.motionType}`} value={rule.tieBreak} onChange={(event) => { const precedence=[...draft.procedure.precedence];precedence[index]={...rule,tieBreak:event.target.value as typeof rule.tieBreak};setProcedure('precedence',precedence); }}><option value="longer_duration">Longer duration</option><option value="shorter_duration">Shorter duration</option><option value="submission_order">Submission order</option><option value="deterministic_draw">Deterministic draw</option></Select></Field>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="procedure-editor__block">
                  <h3>Session policy</h3>
                  <div className="scenario-form-grid scenario-form-grid--three">
                    <NumberField label="Maximum sessions" value={draft.procedure.maxSessions ?? 0} min={0} onChange={(value) => setProcedure('maxSessions', value <= 0 ? null : value)} />
                    <Field label="Empty COTW floor" htmlFor="scenario-cotw-empty"><Select id="scenario-cotw-empty" value={draft.procedure.cotwEmptyFloor} onChange={(event) => setProcedure('cotwEmptyFloor', event.target.value as ScenarioEditorDraft['procedure']['cotwEmptyFloor'])}><option value="allow_one_retry">Allow one retry</option><option value="close_immediately">Close immediately</option><option value="chair_decides">Chair decides</option></Select></Field>
                    <Field label="Presentation answers" htmlFor="scenario-answer-mode"><Select id="scenario-answer-mode" value={draft.procedure.presentation.answerMode} onChange={(event) => setProcedure('presentation', { ...draft.procedure.presentation, answerMode: event.target.value as ScenarioEditorDraft['procedure']['presentation']['answerMode'] })}><option value="lead_sponsor">Lead sponsor</option><option value="any_sponsor">Any sponsor</option><option value="round_robin">Round robin</option></Select></Field>
                  </div>
                </div>
                <div className="procedure-editor__block">
                  <h3>Fallback caucus</h3>
                  <Field label="Topic" htmlFor="fallback-topic"><Input id="fallback-topic" value={draft.procedure.fallbackCaucus.topic} onChange={(event) => setProcedure('fallbackCaucus', { ...draft.procedure.fallbackCaucus, topic: event.target.value })} /></Field>
                  <div className="scenario-form-grid scenario-form-grid--three">
                    <NumberField label="Total duration (seconds)" value={draft.procedure.fallbackCaucus.totalDurationSeconds} onChange={(value) => setProcedure('fallbackCaucus', { ...draft.procedure.fallbackCaucus, totalDurationSeconds: value })} />
                    <NumberField label="Speaker time (seconds)" value={draft.procedure.fallbackCaucus.speakerTimeSeconds} onChange={(value) => setProcedure('fallbackCaucus', { ...draft.procedure.fallbackCaucus, speakerTimeSeconds: value })} />
                  </div>
                </div>
                <TimingBlock title="Moderated caucus" fields={[['Minimum total',draft.procedure.moderatedCaucus.minTotalSeconds,'minTotalSeconds'],['Maximum total',draft.procedure.moderatedCaucus.maxTotalSeconds,'maxTotalSeconds'],['Minimum speaker',draft.procedure.moderatedCaucus.minSpeakerSeconds,'minSpeakerSeconds'],['Maximum speaker',draft.procedure.moderatedCaucus.maxSpeakerSeconds,'maxSpeakerSeconds'],['Minimum complete slots',draft.procedure.moderatedCaucus.minimumCompleteSlots,'minimumCompleteSlots']]} onChange={(key,value)=>setProcedure('moderatedCaucus',{...draft.procedure.moderatedCaucus,[key]:value})} />
                <TimingBlock title="Unmoderated caucus" fields={[['Minimum total',draft.procedure.unmoderatedCaucus.minTotalSeconds,'minTotalSeconds'],['Maximum total',draft.procedure.unmoderatedCaucus.maxTotalSeconds,'maxTotalSeconds']]} onChange={(key,value)=>setProcedure('unmoderatedCaucus',{...draft.procedure.unmoderatedCaucus,[key]:value})} />
                <TimingBlock title="Consultation of the whole" fields={[['Minimum total',draft.procedure.consultationOfWhole.minTotalSeconds,'minTotalSeconds'],['Maximum total',draft.procedure.consultationOfWhole.maxTotalSeconds,'maxTotalSeconds'],['Minimum turn',draft.procedure.consultationOfWhole.minTurnSeconds,'minTurnSeconds'],['Maximum turn',draft.procedure.consultationOfWhole.maxTurnSeconds,'maxTurnSeconds']]} onChange={(key,value)=>setProcedure('consultationOfWhole',{...draft.procedure.consultationOfWhole,[key]:value})} />
                <TimingBlock title="Draft presentation" fields={[['Presentation time',draft.procedure.presentation.presentationSeconds,'presentationSeconds'],['Question time',draft.procedure.presentation.questionSeconds,'questionSeconds'],['Maximum questions',draft.procedure.presentation.maxQuestions,'maxQuestions']]} onChange={(key,value)=>setProcedure('presentation',{...draft.procedure.presentation,[key]:value})} />
              </div>
              </details>
            </EditorSection>
          ) : null}

          {section === 'defaults' ? (
            <EditorSection icon={<SlidersHorizontal size={18} />} title="Run defaults" description="Pre-populate new runs while keeping every value overridable before preparation starts.">
              <div className="scenario-defaults">
                <div className="scenario-defaults__block">
                  <div className="scenario-defaults__heading"><div><h3>Document templates</h3><p>Agent guidance and the read-only print viewer use these selections.</p></div><span>Snapshotted at start</span></div>
                  <div className="scenario-form-grid scenario-form-grid--three">
                    {(['position_paper', 'working_paper', 'draft_resolution'] as const).map((type) => (
                      <Field key={type} label={type === 'position_paper' ? 'Position paper' : type === 'working_paper' ? 'Working paper' : 'Draft resolution'} htmlFor={`scenario-template-${type}`}>
                        <Select id={`scenario-template-${type}`} value={draft.runDefaults.documentTemplateIds[type]} onChange={(event) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, documentTemplateIds: { ...draft.runDefaults.documentTemplateIds, [type]: event.target.value } } })}>
                          {documentTemplates.filter((item) => item.documentType === type).map((item) => <option key={item.id} value={item.id}>{item.name} · v{item.version}</option>)}
                        </Select>
                      </Field>
                    ))}
                  </div>
                </div>
                <div className="scenario-defaults__block">
                  <div className="scenario-defaults__heading"><div><h3>Conference cadence</h3><p>Schedule private coordination between formal committee turns.</p></div></div>
                  <div className="scenario-defaults__schedules">
                    <div className="scenario-defaults__schedule">
                      <div><strong>Private notes</strong><small>One delegate or the full committee receives a note opportunity.</small></div>
                      <Switch checked={draft.runDefaults.messaging.enabled} aria-label="Enable private notes by default" onChange={(event) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, messaging: { ...draft.runDefaults.messaging, enabled: event.target.checked } } })} />
                      <Select aria-label="Private note mode" disabled={!draft.runDefaults.messaging.enabled} value={draft.runDefaults.messaging.mode} onChange={(event) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, messaging: { ...draft.runDefaults.messaging, mode: event.target.value as ScenarioEditorDraft['runDefaults']['messaging']['mode'] } } })}><option value="round_robin">Rotate delegates</option><option value="all_at_interval">All delegates</option></Select>
                      <NumberField label="Turn interval" min={1} max={100} value={draft.runDefaults.messaging.intervalTurns} onChange={(intervalTurns) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, messaging: { ...draft.runDefaults.messaging, intervalTurns } } })} />
                    </div>
                    <div className="scenario-defaults__schedule">
                      <div><strong>Backroom diplomacy</strong><small>Open a private coordination round for a subset of delegations.</small></div>
                      <Switch checked={draft.runDefaults.diplomacy.enabled} aria-label="Enable backroom diplomacy by default" onChange={(event) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, diplomacy: { ...draft.runDefaults.diplomacy, enabled: event.target.checked } } })} />
                      <NumberField label="Turn interval" min={1} max={100} value={draft.runDefaults.diplomacy.intervalTurns} onChange={(intervalTurns) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, diplomacy: { ...draft.runDefaults.diplomacy, intervalTurns } } })} />
                      <NumberField label="Delegates per round" min={1} max={50} value={draft.runDefaults.diplomacy.delegatesPerRound} onChange={(delegatesPerRound) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, diplomacy: { ...draft.runDefaults.diplomacy, delegatesPerRound } } })} />
                    </div>
                  </div>
                </div>
                <div className="scenario-defaults__block">
                  <div className="scenario-defaults__heading"><div><h3>Agent budgets</h3><p>Bound research, memory, and conference work for each delegate.</p></div><span>Per delegate</span></div>
                  <div className="scenario-form-grid scenario-form-grid--three">
                    {([
                      ['Preparation continuations', 'preparationContinuations', 0, 64], ['Preparation generated tokens', 'preparationGeneratedTokens', 1000, 1000000], ['Source reads', 'sourceReads', 0, 64], ['Research bank characters', 'bankCodePoints', 1, 64000],
                      ['Notebook characters', 'notebookCodePoints', 1, 32000], ['Conference continuations', 'conferenceContinuations', 1, 32], ['Speech rate (words/min)', 'speechRate', 1, 400],
                    ] as const).map(([label,key,min,max]) => <NumberField key={key} label={label} min={min} max={max} value={draft.runDefaults.limits[key]} onChange={(value) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, limits: { ...draft.runDefaults.limits, [key]: value } } })} />)}
                  </div>
                </div>
                <div className="scenario-defaults__block">
                  <div className="scenario-defaults__heading"><div><h3>Provider resilience</h3><p>Pause preparation predictably when provider calls cannot safely continue.</p></div></div>
                  <div className="scenario-form-grid scenario-form-grid--three"><NumberField label="Total attempts" min={1} max={5} value={draft.runDefaults.providerResilience.maxAttempts} onChange={(maxAttempts) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, providerResilience: { ...draft.runDefaults.providerResilience, maxAttempts } } })} /><NumberField label="Stream idle timeout (seconds)" min={5} max={300} value={draft.runDefaults.providerResilience.streamingIdleTimeoutSeconds} onChange={(streamingIdleTimeoutSeconds) => onChange({ ...draft, runDefaults: { ...draft.runDefaults, providerResilience: { ...draft.runDefaults.providerResilience, streamingIdleTimeoutSeconds } } })} /></div>
                </div>
              </div>
            </EditorSection>
          ) : null}

          {section === 'schedule' ? (
            <EditorSection icon={<CalendarRange size={18} />} title="Conference schedule" description="Design the Committee Sessions delegates will receive as their timetable. The schedule is frozen when a run starts." action={<Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={() => { const ordinal=draft.conferenceSchedule.sessions.length+1;onChange({...draft,conferenceSchedule:{sessions:[...draft.conferenceSchedule.sessions,{id:`session-${ordinal}`,title:`Committee Session ${ordinal}`,objectives:['Advance the committee agenda.'],blockLimit:3,milestones:[]}]}}); }}>Add session</Button>}>
              <div className="schedule-editor">
                {draft.conferenceSchedule.sessions.map((session,index)=><section className="schedule-editor__session" key={session.id}>
                  <header><span>{String(index+1).padStart(2,'0')}</span><div><Input aria-label={`Session ${index+1} title`} value={session.title} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,title:event.target.value}:item)}})} /><small>{session.milestones.length} milestone{session.milestones.length===1?'':'s'}</small></div><Button variant="ghost" size="icon-sm" aria-label={`Remove ${session.title}`} disabled={draft.conferenceSchedule.sessions.length===1} onClick={()=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.filter((_,i)=>i!==index)}})}><Trash2 size={14}/></Button></header>
                  <div className="schedule-editor__grid"><Field label="Stable ID" htmlFor={`schedule-id-${index}`}><Input id={`schedule-id-${index}`} value={session.id} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,id:slug(event.target.value)}:item)}})} /></Field><NumberField label={`Session ${index+1} block limit`} min={1} max={32} value={session.blockLimit} onChange={(blockLimit)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,blockLimit}:item)}})} /><Field label="Objectives (one per line)" htmlFor={`schedule-objectives-${index}`}><Textarea id={`schedule-objectives-${index}`} rows={3} value={session.objectives.join('\n')} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,objectives:event.target.value.split('\n').map(value=>value.trim()).filter(Boolean)}:item)}})} /></Field></div>
                  <div className="milestone-editor"><div className="milestone-editor__heading"><strong>Milestones</strong><Button variant="ghost" size="sm" icon={<Plus size={12}/>} onClick={()=>{const milestone={id:`milestone-${session.milestones.length+1}`,kind:'custom_expectation' as const,title:'New milestone',guidance:'',anchor:{kind:'session_end' as const},enforcement:'none' as const};onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:[...item.milestones,milestone]}:item)}});}}>Add milestone</Button></div>
                    {session.milestones.map((milestone,milestoneIndex)=><div className="milestone-editor__row" key={milestone.id}><Input aria-label="Milestone title" value={milestone.title} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,title:event.target.value}:entry)}:item)}})} /><Select aria-label="Milestone kind" value={milestone.kind} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,kind:event.target.value as typeof entry.kind}:entry)}:item)}})}>{['working_paper_expected','bloc_merger_expected','draft_resolution_expected','draft_resolution_deadline','draft_resolution_presentation_expected','substantive_vote_expected','custom_expectation'].map(kind=><option key={kind} value={kind}>{kind.replaceAll('_',' ')}</option>)}</Select><Select aria-label="Milestone anchor" value={milestone.anchor.kind} onChange={(event)=>{const kind=event.target.value;const anchor=kind==='after_block'?{kind:'after_block' as const,block:Math.min(1,session.blockLimit)}:kind==='session_start'?{kind:'session_start' as const}:{kind:'session_end' as const};onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,anchor}:entry)}:item)}});}}><option value="session_start">Session start</option><option value="after_block">After block</option><option value="session_end">Session end</option></Select>{milestone.anchor.kind==='after_block'?<Input aria-label="Block number" type="number" min={1} max={session.blockLimit} value={milestone.anchor.block} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,anchor:{kind:'after_block',block:Number(event.target.value)}}:entry)}:item)}})} />:null}<Select aria-label="Enforcement" value={milestone.enforcement} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,enforcement:event.target.value as typeof entry.enforcement}:entry)}:item)}})}><option value="none">Guidance only</option><option value="freeze_draft_resolutions">Freeze DRs</option><option value="select_voting_slate">Select voting slate</option></Select><Button variant="ghost" size="icon-sm" aria-label="Remove milestone" onClick={()=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.filter((_,j)=>j!==milestoneIndex)}:item)}})}><Trash2 size={13}/></Button><Textarea className="milestone-editor__guidance" aria-label="Delegate guidance" rows={2} placeholder="What delegates should have achieved by this point" value={milestone.guidance} onChange={(event)=>onChange({...draft,conferenceSchedule:{sessions:draft.conferenceSchedule.sessions.map((item,i)=>i===index?{...item,milestones:item.milestones.map((entry,j)=>j===milestoneIndex?{...entry,guidance:event.target.value}:entry)}:item)}})} /></div>)}
                  </div>
                </section>)}
                <section className="dr-policy-editor"><div><span>Draft-resolution governance</span><h3>Submission and bloc-merger constraints</h3><p>These checks are authoritative backend rules, not prompt suggestions.</p></div><div className="scenario-form-grid scenario-form-grid--three"><NumberField label="Maximum active DRs" min={1} max={20} value={draft.draftResolutionPolicy.maxActiveDraftResolutions} onChange={(maxActiveDraftResolutions)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,maxActiveDraftResolutions}})} /><NumberField label="Minimum sponsors" min={1} max={50} value={draft.draftResolutionPolicy.minSponsors} onChange={(minSponsors)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,minSponsors}})} /><Field label="Signatory rule" htmlFor="signatory-mode"><Select id="signatory-mode" value={draft.draftResolutionPolicy.minSignatories.mode} onChange={(event)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,minSignatories:event.target.value==='absolute'?{mode:'absolute',count:1}:{mode:'percentage',percentage:20}}})}><option value="percentage">Percentage of roster</option><option value="absolute">Absolute count</option></Select></Field><NumberField label={draft.draftResolutionPolicy.minSignatories.mode==='absolute'?'Minimum signatories':'Signatories (%)'} min={1} max={draft.draftResolutionPolicy.minSignatories.mode==='absolute'?50:100} value={draft.draftResolutionPolicy.minSignatories.mode==='absolute'?draft.draftResolutionPolicy.minSignatories.count:draft.draftResolutionPolicy.minSignatories.percentage} onChange={(value)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,minSignatories:draft.draftResolutionPolicy.minSignatories.mode==='absolute'?{mode:'absolute',count:value}:{mode:'percentage',percentage:value}}})} /><NumberField label="Required preambulatory clauses" min={0} max={50} value={draft.draftResolutionPolicy.requiredPreambulatoryClauses} onChange={(requiredPreambulatoryClauses)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,requiredPreambulatoryClauses}})} /><NumberField label="Required operative clauses" min={0} max={50} value={draft.draftResolutionPolicy.requiredOperativeClauses} onChange={(requiredOperativeClauses)=>onChange({...draft,draftResolutionPolicy:{...draft.draftResolutionPolicy,requiredOperativeClauses}})} /></div></section>
              </div>
            </EditorSection>
          ) : null}

          {section === 'tools' ? (
            <EditorSection icon={<Wrench size={18} />} title="Tool policy" description="Start from conventional MUN capabilities and record only the exceptions. Phase and procedural gates still have final authority.">
              <div className="tool-policy-overview"><div><strong>{draft.allowedTools.length}</strong><span>built-in actions enabled</span></div><div className="tool-policy-overview__actions"><Button variant="secondary" size="sm" onClick={() => onChange({...draft,allowedTools:[...DEFAULT_TOOLS],toolPolicy:{...draft.toolPolicy,enabledToolIds:[...draft.toolPolicy.enabledToolIds.filter((id)=>!id.startsWith('core.tool.')),...DEFAULT_TOOLS.map((tool)=>`core.tool.${tool.replaceAll('_','-')}`)]}})}>Conventional preset</Button><Button variant="ghost" size="sm" onClick={() => setToolsEnabled([...ALL_TOOLS],true)}>Enable all</Button></div></div>
              <div className="tool-domain-grid" aria-label="Capability domains">{TOOL_GROUPS.map((group)=>{const enabled=group.tools.filter((tool)=>draft.allowedTools.includes(tool)).length;const complete=enabled===group.tools.length;return <button type="button" key={group.title} aria-pressed={complete} onClick={()=>setToolsEnabled(complete?group.tools.filter((tool)=>!requiredTools.has(tool)):group.tools,complete?false:true)} disabled={complete&&group.tools.every((tool)=>requiredTools.has(tool))}><span>{group.title}</span><strong>{enabled}/{group.tools.length}</strong><small>{complete?'Available':'Customized'}</small></button>;})}</div>
              <section className="tool-exceptions"><div><h3>Built-in exceptions</h3><p>Required actions are protected automatically when procedure features need them.</p></div><Field label="Disable an action" htmlFor="disable-core-tool"><Select id="disable-core-tool" value="" onChange={(event)=>{if(event.target.value)setToolEnabled(event.target.value as ScenarioToolName,false);}}><option value="">Choose an enabled action…</option>{ALL_TOOLS.filter((tool)=>draft.allowedTools.includes(tool)&&!requiredTools.has(tool)).map((tool)=><option key={tool} value={tool}>{tool.replaceAll('_',' ')}</option>)}</Select></Field><div className="tool-exception-list">{ALL_TOOLS.filter((tool)=>!draft.allowedTools.includes(tool)).length?ALL_TOOLS.filter((tool)=>!draft.allowedTools.includes(tool)).map((tool)=><button type="button" key={tool} onClick={()=>setToolEnabled(tool,true)}>{tool.replaceAll('_',' ')}<Plus size={12}/></button>):<p>No disabled built-in actions.</p>}</div></section>
              {(extensionCatalog?.tools ?? []).some((tool)=>!tool.id.startsWith('core.tool.'))?<section className="extension-tool-list"><div><h3>Installed extensions</h3><p>Executable extensions are installed by the server. Scenarios control access and limits.</p></div>{(extensionCatalog?.tools ?? []).filter((tool)=>!tool.id.startsWith('core.tool.')).map((tool)=><div key={tool.id} className="extension-tool-row"><Switch label={tool.title} checked={draft.toolPolicy.enabledToolIds.includes(tool.id)} onChange={(event)=>onChange({...draft,toolPolicy:{...draft.toolPolicy,enabledToolIds:event.target.checked?[...draft.toolPolicy.enabledToolIds,tool.id]:draft.toolPolicy.enabledToolIds.filter((id)=>id!==tool.id)}})}/><span>{tool.description}<small>{tool.cost.amount} {tool.cost.unit} per call</small></span>{tool.cost.scenarioLimitConfigurable?<label className="tool-policy-budget"><span>Run limit</span><Input type="number" min={0} value={draft.toolPolicy.budgets[tool.id]??tool.cost.defaultLimit??''} onChange={(event)=>{const budgets={...draft.toolPolicy.budgets};if(event.target.value==='')delete budgets[tool.id];else budgets[tool.id]=Number(event.target.value);onChange({...draft,toolPolicy:{...draft.toolPolicy,budgets}});}} /></label>:null}</div>)}</section>:null}
            </EditorSection>
          ) : null}
        </main>

        <aside className="scenario-studio__inspector">
          <div className="scenario-studio__inspector-title"><Settings2 size={15} />Scenario outline</div>
          <dl className="scenario-outline">
            <div><dt>Delegations</dt><dd>{draft.delegations.length}</dd></div>
            <div><dt>Resources</dt><dd>{draft.resources.length}</dd></div>
            <div><dt>Tools</dt><dd>{draft.allowedTools.length}</dd></div>
            <div><dt>Motion types</dt><dd>{draft.procedure.allowedMotions.length}</dd></div>
            <div><dt>Templates</dt><dd>{Object.values(draft.runDefaults.documentTemplateIds).filter(Boolean).length}/3</dd></div>
            <div><dt>Committee Sessions</dt><dd>{draft.conferenceSchedule.sessions.length}</dd></div>
          </dl>
          <div className="scenario-studio__inspector-rule" />
          <h3>Save review</h3>
          {issues.length ? <ul className="scenario-issues">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : <div className="scenario-ready"><Check size={16} /><span>Required fields are complete.</span></div>}
          {error ? <div className="scenario-save-error" role="alert">{error}</div> : null}
          <div className="scenario-studio__inspector-note"><BookOpen size={15} /><p>New runs receive a fixed snapshot. Later edits do not change earlier runs.</p></div>
          <details className="scenario-source-preview"><summary>Configuration source</summary><pre>{JSON.stringify({ delegation_types: draft.delegationTypes, procedure_components: draft.procedureComponents, tool_policy: draft.toolPolicy, required_extensions: draft.requiredExtensions }, null, 2)}</pre></details>
        </aside>
      </div>
    </section>
  );
}

function EditorSection({ icon, title, description, action, children }: { icon: ReactNode; title: string; description: string; action?: ReactNode; children: ReactNode }) {
  return <section className="scenario-editor-section"><header><span className="scenario-editor-section__icon">{icon}</span><div><h1>{title}</h1><p>{description}</p></div>{action ? <div className="scenario-editor-section__action">{action}</div> : null}</header><div className="scenario-editor-section__body">{children}</div></section>;
}

function NudgeField({ meta, value, defaultText, onChange }: { meta: NudgeReasonMeta; value: string; defaultText: string; onChange: (value: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const id = `nudge-${meta.reason}`;
  const vars = NUDGE_VARIABLE_CATALOG.filter((v) => v.reasons.includes(meta.reason));
  const insertVar = (name: string): void => {
    const el = ref.current;
    const token = `{{${name}}}`;
    if (!el) { onChange(`${value}${value && !value.endsWith(' ') ? ' ' : ''}${token}`); return; }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    onChange(`${value.slice(0, start)}${token}${value.slice(end)}`);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + token.length, start + token.length); });
  };
  return (
    <div className="prompt-editor">
      <div className="prompt-editor__meta">
        <label htmlFor={id}>{meta.label} <small>· ends with {meta.primaryTool}</small></label>
        <span>{meta.detail}</span>
      </div>
      <Textarea ref={ref} id={id} rows={4} value={value} placeholder={defaultText || 'Harness default (no custom nudge)'} onChange={(event) => onChange(event.target.value)} />
      <div className="nudge-vars" aria-label={`Variables for ${meta.label}`}>
        {vars.map((v) => (
          <button key={v.name} type="button" className="nudge-vars__chip" title={v.description} onClick={() => insertVar(v.name)}>{`{{${v.name}}}`}</button>
        ))}
        {value ? <button type="button" className="nudge-vars__reset" onClick={() => onChange('')}>Reset to default</button> : null}
      </div>
    </div>
  );
}
function PromptField({ label, detail, value, onChange }: { label: string; detail: string; value: string; onChange: (value: string) => void }) {
  const id = `prompt-${slug(label)}`;
  return <div className="prompt-editor"><div className="prompt-editor__meta"><label htmlFor={id}>{label}</label><span>{detail}</span></div><Textarea id={id} rows={7} value={value} placeholder="No scenario-specific addition" onChange={(event) => onChange(event.target.value)} /></div>;
}

function ResourceForm({ resource, locked, onChange, onRemove }: { resource: ScenarioResourceDraft; locked: boolean; onChange: (resource: ScenarioResourceDraft) => void; onRemove: () => void }) {
  const fileInput = useRef<HTMLInputElement>(null);
  return <div className="resource-editor__form"><div className="resource-editor__form-head"><strong>{resource.title}</strong><span className="resource-editor__form-actions"><input ref={fileInput} className="sr-only" type="file" accept=".md,.txt,text/plain,text/markdown" onChange={(event)=>{const file=event.target.files?.[0];if(file)void file.text().then((text)=>onChange({...resource,text,title:resource.title==='New source'?file.name.replace(/\.[^.]+$/,''):resource.title}));event.target.value='';}} /><Button variant="ghost" size="sm" icon={<FileUp size={14} />} onClick={()=>fileInput.current?.click()}>Import text</Button><Button variant="ghost" size="icon-sm" aria-label="Remove resource" disabled={locked} onClick={onRemove}><Trash2 size={15} /></Button></span></div><div className="scenario-form-grid scenario-form-grid--two"><Field label="Resource ID" htmlFor="resource-id"><Input id="resource-id" disabled={locked} value={resource.id} onChange={(event)=>onChange({...resource,id:slug(event.target.value)})} /></Field><Field label="Document type" htmlFor="resource-type"><Input id="resource-type" value={resource.documentType} onChange={(event)=>onChange({...resource,documentType:event.target.value})} /></Field><Field label="Title" htmlFor="resource-title"><Input id="resource-title" value={resource.title} onChange={(event)=>onChange({...resource,title:event.target.value})} /></Field><Field label="Publisher" htmlFor="resource-publisher"><Input id="resource-publisher" value={resource.publisher} onChange={(event)=>onChange({...resource,publisher:event.target.value})} /></Field><Field label="Origin" htmlFor="resource-origin"><Select id="resource-origin" value={resource.origin} onChange={(event)=>onChange({...resource,origin:event.target.value as 'external'|'harness'})}><option value="harness">Local scenario</option><option value="external">External source</option></Select></Field><Field label="Source URL" htmlFor="resource-url"><Input id="resource-url" value={resource.sourceUrl} onChange={(event)=>onChange({...resource,sourceUrl:event.target.value})} /></Field><Field label="Published" htmlFor="resource-published"><Input id="resource-published" type="date" value={resource.publishedDate} onChange={(event)=>onChange({...resource,publishedDate:event.target.value})} /></Field><Field label="Knowledge date" htmlFor="resource-knowledge"><Input id="resource-knowledge" type="date" value={resource.knowledgeDate} onChange={(event)=>onChange({...resource,knowledgeDate:event.target.value})} /></Field><div className="scenario-form-grid__wide"><Field label="Resource text" htmlFor="resource-text" hint={`${resource.text.length.toLocaleString()} characters`}><Textarea id="resource-text" className="resource-editor__text" rows={18} value={resource.text} onChange={(event)=>onChange({...resource,text:event.target.value})} /></Field></div></div></div>;
}

function TimingBlock({ title, fields, onChange }: { title: string; fields: Array<[string, number, string]>; onChange: (key: string, value: number) => void }) {
  return <div className="procedure-editor__block"><h3>{title}</h3><div className="scenario-form-grid scenario-form-grid--three">{fields.map(([label,value,key])=><NumberField key={key} label={`${title} ${label} (seconds)`} value={value} onChange={(next)=>onChange(key,next)} />)}</div></div>;
}

function toolDescription(tool: ScenarioToolName): string {
  const descriptions: Partial<Record<ScenarioToolName,string>> = {
    search_sources: 'Search the scenario corpus.', read_source: 'Read a returned source section.', read_research_bank: 'Read private preparation notes.', write_research_bank: 'Update private preparation notes.', write_position_paper: 'Create or replace the delegate position paper as structured content.', end_preparation: 'Request preparation completion.',
    read_conference_notes: 'Read private conference notes.', write_conference_notes: 'Update private conference notes.', read_direct_notes: 'Read private diplomatic notes.', send_direct_note: 'Send a private note to another delegate.', read_transcript: 'Read prior public proceedings.', inspect_current_state: 'Inspect current procedural state.',
    set_draft_resolution_role: 'Add or remove this delegation as a sponsor or signatory.',
    read_diplomatic_channels: 'Read private coalition channels.', send_channel_message: 'Coordinate inside a diplomatic channel.', read_crisis_updates: 'Read active crisis directives.', submit_crisis_response: 'Submit a private or public crisis action.',
    raise_motion: 'Submit a procedural motion.', request_floor: 'Request recognition.', give_speech: 'Deliver a recognized speech.', raise_point: 'Raise a formal point.', answer_point: 'Answer a directed point.', cast_vote: 'Cast a procedural ballot.', end_turn: 'Yield without another action.',
    submit_room_turn: 'Act in a private working room.', request_cotw_floor: 'Request the consultation floor.', give_cotw_speech: 'Speak in a consultation.', present_draft_resolution: 'Present an approved draft.', ask_draft_resolution_question: 'Question the sponsors.', answer_draft_resolution_question: 'Answer a draft question.',
  };
  return descriptions[tool] ?? 'Allow this delegate action.';
}
