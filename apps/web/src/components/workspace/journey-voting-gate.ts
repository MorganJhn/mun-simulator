export type VotingGateView = {
  title: string;
  detail: string;
  completionLabel: string | null;
};

export function votingGateView(approvedResolutionCount: number): VotingGateView {
  if (approvedResolutionCount === 0) {
    return {
      title: 'No eligible draft resolutions',
      detail: 'No approved draft resolution was submitted before the deadline, so there is no voting slate to lock.',
      completionLabel: 'Complete without substantive vote',
    };
  }
  return {
    title: 'Select the voting slate',
    detail: 'Only approved draft resolutions are eligible.',
    completionLabel: null,
  };
}
