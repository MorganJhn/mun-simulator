export interface RollCallAttendanceType { id: string; label: string; canAbstain: boolean; canVote: boolean; description?: string; }
export interface RollCallConfig { attendanceTypes: RollCallAttendanceType[]; defaultsByDelegationType?: Record<string, string>; }
export interface RollCallSessionView { id: string; runId: string; scheduledSessionInstanceId: string | null; status: 'open' | 'closed'; responses: { delegateId: string; attendanceTypeId: string; createdAt: string }[]; createdAt: string; closedAt: string | null; }
