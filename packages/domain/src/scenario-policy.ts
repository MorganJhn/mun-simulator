import type { DelegateView, ToolName } from '../../contracts/src/index.js';
import type { DelegationRight } from '../../contracts/src/extensions.js';
import type { DelegateProfile, DelegationTypeDefinition, Scenario } from '../../scenario/src/index.js';

const TOOL_RIGHTS: Partial<Record<string, DelegationRight>> = {
  raise_motion: 'propose_motion',
  request_floor: 'speak',
  give_speech: 'speak',
  request_cotw_floor: 'speak',
  give_cotw_speech: 'speak',
  raise_point: 'raise_point',
  cast_vote: 'procedural_vote',
  submit_room_turn: 'join_informal_session',
  write_position_paper: 'author_document',
  set_draft_resolution_role: 'sign_document',
  present_draft_resolution: 'present_document',
  ask_draft_resolution_question: 'speak',
  answer_draft_resolution_question: 'present_document',
  submit_roll_call: 'procedural_vote',
  request_gsl: 'speak',
  cancel_gsl_request: 'speak',
  give_gsl_speech: 'speak',
  approve_gsl: 'chair',
  remove_gsl: 'chair',
  recognize_gsl_speaker: 'chair',
  close_roll_call: 'chair',
};

export function profileForDelegate(scenario: Scenario, delegate: DelegateView): DelegateProfile {
  return scenario.delegateProfiles[delegate.rosterPosition - 1] ?? {
    id: delegate.country.toLocaleLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, ''),
    country: delegate.country,
    displayName: delegate.country,
    fictional: false,
    delegationTypeId: 'member-state',
    stance: '',
    behaviorProfile: '',
    publicMetadata: {},
  };
}

export function delegationTypeFor(scenario: Scenario, delegate: DelegateView): DelegationTypeDefinition {
  const profile = profileForDelegate(scenario, delegate);
  return scenario.delegationTypes.find((type) => type.id === profile.delegationTypeId) ?? scenario.delegationTypes[0]!;
}

export function delegationHasRight(scenario: Scenario, delegate: DelegateView, right: DelegationRight): boolean {
  return delegationTypeFor(scenario, delegate).rights[right];
}

export function toolsAllowedForDelegation(scenario: Scenario, delegate: DelegateView, candidates: ToolName[], catalog?: import('./tools.js').ToolCatalogView): ToolName[] {
  const type = delegationTypeFor(scenario, delegate);
  const toolName = (id: string) => catalog?.tool(id)?.name ?? (id.startsWith('core.tool.') ? id.slice('core.tool.'.length).replaceAll('-', '_') : id);
  const scenarioEnabled = new Set(scenario.toolPolicy.enabledToolIds.map(toolName));
  const granted = new Set(type.toolPolicy.grantedToolIds.map(toolName));
  const denied = new Set(type.toolPolicy.deniedToolIds.map(toolName));
  return candidates.filter((tool) => {
    if ((!scenarioEnabled.has(tool) && !granted.has(tool)) || denied.has(tool)) return false;
    const extensionRights = catalog?.toolByName(tool)?.requiredRights ?? [];
    if (extensionRights.some((right) => !type.rights[right as DelegationRight])) return false;
    const right = TOOL_RIGHTS[tool];
    return right === undefined || type.rights[right];
  });
}

/** Denial side of toolsAllowedForDelegation WITHOUT the scenario allowlist:
 * true only when the delegation type explicitly denies the tool or lacks a
 * required right. A stale snapshot allowlist must never silence a turn's
 * terminal tools — absence is not denial. */
export function isToolBlockedForDelegation(scenario: Scenario, delegate: DelegateView, tool: ToolName, catalog?: import('./tools.js').ToolCatalogView): boolean {
  const type = delegationTypeFor(scenario, delegate);
  const toolName = (id: string) => catalog?.tool(id)?.name ?? (id.startsWith('core.tool.') ? id.slice('core.tool.'.length).replaceAll('-', '_') : id);
  const denied = new Set(type.toolPolicy.deniedToolIds.map(toolName));
  if (denied.has(tool)) return true;
  const extensionRights = catalog?.toolByName(tool)?.requiredRights ?? [];
  if (extensionRights.some((right) => !type.rights[right as DelegationRight])) return true;
  const right = TOOL_RIGHTS[tool];
  return right !== undefined && !type.rights[right];
}

export function delegatePolicyPrompt(scenario: Scenario, delegate: DelegateView): Record<string, unknown> {
  const profile = profileForDelegate(scenario, delegate);
  const type = delegationTypeFor(scenario, delegate);
  return {
    identity: { displayName: profile.displayName, rosterName: profile.country, fictional: profile.fictional, publicMetadata: profile.publicMetadata },
    delegationType: { id: type.id, name: type.name, description: type.description },
    rights: type.rights,
    stance: profile.stance,
    behaviorProfile: profile.behaviorProfile,
    communicationStyle: profile.communicationStyle ?? '',
    providerProfileId: type.providerProfileId ?? null,
  };
}
