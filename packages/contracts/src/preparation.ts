export type PreparationTask = 'research_foundation' | 'position_paper' | 'conference_notes' | 'final_readiness';

export type PreparationDelegateStatus =
  | 'not_started'
  | 'working'
  | 'paused'
  | 'coverage_met'
  | 'validation_flagged'
  | 'ready'
  | 'incomplete_budget_exhausted'
  | 'blocked_provider'
  | 'accepted_incomplete';

export type PreparationFailureKind =
  | 'tool_protocol'
  | 'validation'
  | 'provider_timeout'
  | 'provider_transport'
  | 'provider_rate_limited'
  | 'provider_unavailable'
  | 'provider_configuration';

export type PreparationPolicy = {
  generatedTokenBudget: number;
  continuationSafetyCap: number;
  maxProviderAttempts: number;
  streamingIdleTimeoutSeconds: number;
};

export type PreparationTaskStateView = {
  task: PreparationTask;
  status: 'pending' | 'working' | 'coverage_met' | 'validation_flagged' | 'complete';
  opportunityCount: number;
  generatedTokens: number;
  consecutiveFocusCount: number;
  lastProgressAt: string | null;
  lastSelectionReason: string | null;
};

export type PreparationDelegateSummary = {
  delegateId: string;
  country: string;
  rosterPosition: number;
  status: PreparationDelegateStatus;
  currentTask: PreparationTask | null;
  paused: boolean;
  generatedTokensUsed: number;
  generatedTokenBudget: number;
  sourceReads: number;
  toolCalls: number;
  reasoningRecords: number;
  failureCount: number;
  positionPaperRevision: number | null;
  researchRevision: number;
  notebookRevision: number;
  tasks: PreparationTaskStateView[];
};

export type PreparationProviderStateView = {
  state: 'closed' | 'open' | 'probing';
  reason: string | null;
  openedAt: string | null;
  affectedDelegateIds: string[];
  retryCount: number;
  lastSuccessAt: string | null;
};

export type PreparationStopView = {
  kind: 'run_failed';
  attemptId: string;
  message: string;
  occurredAt: string;
  affectedDelegateIds: string[];
};

export type PreparationOverview = {
  runId: string;
  phase: 'preparation' | 'preparation_review' | string;
  round: number;
  status: 'idle' | 'running' | 'paused' | 'review';
  delegates: PreparationDelegateSummary[];
  provider: PreparationProviderStateView;
  stop?: PreparationStopView;
};

export type PreparationStreamChannel = 'output' | 'reasoning' | 'tool' | 'validation' | 'scheduler' | 'operator' | 'lifecycle';

export type PreparationStreamSegmentView = {
  id: string;
  runId: string;
  delegateId: string;
  invocationId: string | null;
  channel: PreparationStreamChannel;
  ordinal: number;
  content: string;
  status: string;
  relativeStartMs: number;
  relativeEndMs: number;
  createdAt: string;
};

export type PreparationFeedPage = {
  items: PreparationStreamSegmentView[];
  nextAfter: number | null;
};
