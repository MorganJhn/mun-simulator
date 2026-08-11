export type MilestoneAnchor =
  | { kind: 'session_start' }
  | { kind: 'after_block'; block: number }
  | { kind: 'session_end' };

export type ScheduleMilestoneKind =
  | 'working_paper_expected'
  | 'bloc_merger_expected'
  | 'draft_resolution_expected'
  | 'draft_resolution_deadline'
  | 'draft_resolution_presentation_expected'
  | 'substantive_vote_expected'
  | 'custom_expectation';

export type MilestoneEnforcement =
  | 'none'
  | 'freeze_draft_resolutions'
  | 'select_voting_slate';

export interface ScheduleMilestoneDefinition {
  id: string;
  kind: ScheduleMilestoneKind;
  title: string;
  guidance: string;
  anchor: MilestoneAnchor;
  enforcement: MilestoneEnforcement;
}

export interface ScheduledSessionDefinition {
  id: string;
  title: string;
  objectives: string[];
  blockLimit: number;
  milestones: ScheduleMilestoneDefinition[];
}

export interface ConferenceSchedule {
  sessions: ScheduledSessionDefinition[];
}

export interface DraftResolutionPolicy {
  maxActiveDraftResolutions: number;
  minSponsors: number;
  minSignatories:
    | { mode: 'absolute'; count: number }
    | { mode: 'percentage'; percentage: number };
  requiredPreambulatoryClauses: number;
  requiredOperativeClauses: number;
}

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MILESTONE_KINDS = new Set<ScheduleMilestoneKind>([
  'working_paper_expected',
  'bloc_merger_expected',
  'draft_resolution_expected',
  'draft_resolution_deadline',
  'draft_resolution_presentation_expected',
  'substantive_vote_expected',
  'custom_expectation',
]);
const ENFORCEMENTS = new Set<MilestoneEnforcement>(['none', 'freeze_draft_resolutions', 'select_voting_slate']);

export const DEFAULT_CONFERENCE_SCHEDULE: ConferenceSchedule = {
  sessions: [
    {
      id: 'session-1',
      title: 'Opening debate and bloc formation',
      objectives: ['Establish delegation priorities', 'Identify negotiating blocs', 'Begin working-paper outlines'],
      blockLimit: 4,
      milestones: [{
        id: 'working-papers-expected',
        kind: 'working_paper_expected',
        title: 'Working papers expected',
        guidance: 'The dais expects each emerging bloc to have a working paper by the end of this session.',
        anchor: { kind: 'session_end' },
        enforcement: 'none',
      }],
    },
    {
      id: 'session-2',
      title: 'Working-paper development and mergers',
      objectives: ['Develop working papers', 'Compare overlapping proposals', 'Merge compatible blocs'],
      blockLimit: 4,
      milestones: [{
        id: 'bloc-mergers-expected',
        kind: 'bloc_merger_expected',
        title: 'Bloc mergers expected',
        guidance: 'The dais expects delegations with overlapping proposals to consolidate their work.',
        anchor: { kind: 'session_end' },
        enforcement: 'none',
      }],
    },
    {
      id: 'session-3',
      title: 'Draft-resolution completion',
      objectives: ['Finalize draft resolutions', 'Secure sponsors and signatories', 'Submit complete drafts'],
      blockLimit: 4,
      milestones: [{
        id: 'draft-resolution-deadline',
        kind: 'draft_resolution_deadline',
        title: 'Draft-resolution deadline',
        guidance: 'All draft resolutions must be complete with sponsors and signatories after the third proceeding block.',
        anchor: { kind: 'after_block', block: 3 },
        enforcement: 'freeze_draft_resolutions',
      }],
    },
    {
      id: 'session-4',
      title: 'Presentation, debate, and voting',
      objectives: ['Present approved draft resolutions', 'Debate substantive differences', 'Vote on the dais-selected slate'],
      blockLimit: 3,
      milestones: [
        {
          id: 'presentations-expected',
          kind: 'draft_resolution_presentation_expected',
          title: 'Draft-resolution presentations',
          guidance: 'Approved draft resolutions should be presented during this session.',
          anchor: { kind: 'session_start' },
          enforcement: 'none',
        },
        {
          id: 'substantive-vote',
          kind: 'substantive_vote_expected',
          title: 'Substantive voting',
          guidance: 'The dais will select eligible draft resolutions for substantive voting.',
          anchor: { kind: 'session_end' },
          enforcement: 'select_voting_slate',
        },
      ],
    },
  ],
};

export const DEFAULT_DRAFT_RESOLUTION_POLICY: DraftResolutionPolicy = {
  maxActiveDraftResolutions: 2,
  minSponsors: 1,
  minSignatories: { mode: 'percentage', percentage: 20 },
  requiredPreambulatoryClauses: 1,
  requiredOperativeClauses: 1,
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function positiveInteger(value: unknown, label: string, maximum = 32): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) throw new Error(`${label} must be an integer from 1 to ${maximum}.`);
  return parsed;
}

function nonnegativeInteger(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 64) throw new Error(`${label} must be an integer from 0 to 64.`);
  return parsed;
}

function anchorFrom(value: unknown, blockLimit: number): MilestoneAnchor {
  const input = record(value);
  const kind = String(input.kind ?? '');
  if (kind === 'session_start' || kind === 'session_end') return { kind };
  if (kind === 'after_block') {
    const block = positiveInteger(input.block, 'Milestone block', blockLimit);
    return { kind, block };
  }
  throw new Error(`Unknown milestone anchor: ${kind || '<empty>'}.`);
}

export function normalizeConferenceSchedule(value: unknown): ConferenceSchedule {
  if (value === undefined || value === null) return structuredClone(DEFAULT_CONFERENCE_SCHEDULE);
  const sessionsInput = record(value).sessions;
  if (!Array.isArray(sessionsInput) || sessionsInput.length < 1 || sessionsInput.length > 16) throw new Error('A conference schedule needs 1 to 16 Committee Sessions.');
  const sessionIds = new Set<string>();
  const milestoneIds = new Set<string>();
  const sessions = sessionsInput.map((rawSession, sessionIndex): ScheduledSessionDefinition => {
    const input = record(rawSession);
    const id = String(input.id ?? '');
    const title = String(input.title ?? '').trim();
    if (!ID.test(id) || sessionIds.has(id)) throw new Error(`Committee Session ${sessionIndex + 1} has an invalid or repeated ID.`);
    if (!title) throw new Error(`Committee Session ${sessionIndex + 1} needs a title.`);
    sessionIds.add(id);
    const blockLimit = positiveInteger(input.block_limit ?? input.blockLimit, `Committee Session ${sessionIndex + 1} block limit`);
    const objectivesInput = input.objectives;
    if (!Array.isArray(objectivesInput)) throw new Error(`Committee Session ${sessionIndex + 1} objectives must be a list.`);
    const objectives = objectivesInput.map((item) => String(item).trim()).filter(Boolean);
    const milestonesInput = input.milestones ?? [];
    if (!Array.isArray(milestonesInput) || milestonesInput.length > 24) throw new Error(`Committee Session ${sessionIndex + 1} milestones must be a list of at most 24 entries.`);
    const milestones = milestonesInput.map((rawMilestone, milestoneIndex): ScheduleMilestoneDefinition => {
      const milestone = record(rawMilestone);
      const milestoneId = String(milestone.id ?? '');
      const kind = String(milestone.kind ?? '') as ScheduleMilestoneKind;
      const enforcement = String(milestone.enforcement ?? 'none') as MilestoneEnforcement;
      const milestoneTitle = String(milestone.title ?? '').trim();
      if (!ID.test(milestoneId) || milestoneIds.has(milestoneId)) throw new Error(`Milestone ${milestoneIndex + 1} in ${title} has an invalid or repeated ID.`);
      if (!MILESTONE_KINDS.has(kind)) throw new Error(`Milestone ${milestoneId} has an unknown kind.`);
      if (!ENFORCEMENTS.has(enforcement)) throw new Error(`Milestone ${milestoneId} has an unknown enforcement action.`);
      if (!milestoneTitle) throw new Error(`Milestone ${milestoneId} needs a title.`);
      milestoneIds.add(milestoneId);
      return {
        id: milestoneId,
        kind,
        title: milestoneTitle,
        guidance: String(milestone.guidance ?? '').trim(),
        anchor: anchorFrom(milestone.anchor, blockLimit),
        enforcement,
      };
    });
    return { id, title, objectives, blockLimit, milestones };
  });
  return { sessions };
}

export function normalizeDraftResolutionPolicy(value: unknown): DraftResolutionPolicy {
  if (value === undefined || value === null) return structuredClone(DEFAULT_DRAFT_RESOLUTION_POLICY);
  const input = record(value);
  const signatories = record(input.min_signatories ?? input.minSignatories);
  const mode = String(signatories.mode ?? '');
  const minSignatories = mode === 'absolute'
    ? { mode, count: nonnegativeInteger(signatories.count, 'Minimum signatories') } as const
    : mode === 'percentage'
      ? { mode, percentage: positiveInteger(signatories.percentage, 'Minimum signatory percentage', 100) } as const
      : (() => { throw new Error('Minimum signatories must use absolute or percentage mode.'); })();
  return {
    maxActiveDraftResolutions: positiveInteger(input.max_active_draft_resolutions ?? input.maxActiveDraftResolutions, 'Maximum active draft resolutions', 16),
    minSponsors: nonnegativeInteger(input.min_sponsors ?? input.minSponsors, 'Minimum sponsors'),
    minSignatories,
    requiredPreambulatoryClauses: nonnegativeInteger(input.required_preambulatory_clauses ?? input.requiredPreambulatoryClauses, 'Required preambulatory clauses'),
    requiredOperativeClauses: nonnegativeInteger(input.required_operative_clauses ?? input.requiredOperativeClauses, 'Required operative clauses'),
  };
}

export function conferenceScheduleToYaml(schedule: ConferenceSchedule): Record<string, unknown> {
  return {
    sessions: schedule.sessions.map((session) => ({
      id: session.id,
      title: session.title,
      objectives: session.objectives,
      block_limit: session.blockLimit,
      milestones: session.milestones.map((milestone) => ({
        id: milestone.id,
        kind: milestone.kind,
        title: milestone.title,
        guidance: milestone.guidance,
        anchor: milestone.anchor,
        enforcement: milestone.enforcement,
      })),
    })),
  };
}

export function draftResolutionPolicyToYaml(policy: DraftResolutionPolicy): Record<string, unknown> {
  return {
    max_active_draft_resolutions: policy.maxActiveDraftResolutions,
    min_sponsors: policy.minSponsors,
    min_signatories: policy.minSignatories,
    required_preambulatory_clauses: policy.requiredPreambulatoryClauses,
    required_operative_clauses: policy.requiredOperativeClauses,
  };
}
