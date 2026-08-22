import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RollCallStrip } from '../RollCallStrip.js';
import { GSLQueuePanel } from '../GSLQueuePanel.js';
import type { RollCallSessionView } from '../../../../packages/contracts/src/roll-call.js';
import type { GslQueueView } from '../../../../packages/contracts/src/gsl.js';
import type { Delegate } from '../../types.js';
function wrapper(ui: React.ReactNode) {
  const qc = new QueryClient();
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('Task 6 workspace UI', () => {
  it('RollCallStrip renders badges and pending count', () => {
    const overview: RollCallSessionView = {
      id: 'rc1',
      runId: 'run1',
      scheduledSessionInstanceId: null,
      status: 'open',
      responses: [{ delegateId: 'd1', attendanceTypeId: 'present', createdAt: new Date().toISOString() }],
      createdAt: new Date().toISOString(),
      closedAt: null,
    };
    const delegates = [
      { id: 'd1', country: 'France', rosterPosition: 1, speakingCount: 0 },
      { id: 'd2', country: 'India', rosterPosition: 2, speakingCount: 0 },
    ] satisfies Array<{ id: string; country: string; rosterPosition: number; speakingCount: number }>;
    wrapper(<RollCallStrip runId="run1" delegates={delegates as unknown as Delegate[]} overview={overview} />);
    expect(screen.getByText('France')).toBeTruthy();
    expect(screen.getByText(/1 pending/)).toBeTruthy();
  });

  it('GSLQueuePanel renders ordered list and threshold', () => {
    const queue: GslQueueView = {
      id: 'q1',
      runId: 'run1',
      scheduledSessionInstanceId: 'sess1',
      status: 'open',
      entries: [
        { id: 'e1', delegateId: 'd1', country: 'France', status: 'approved', position: 1, createdAt: new Date().toISOString() },
        { id: 'e2', delegateId: 'd2', country: 'India', status: 'pending', position: null, createdAt: new Date().toISOString() },
      ],
      spokenCount: 1,
      threshold: 5,
    };
    wrapper(<GSLQueuePanel runId="run1" queue={queue} />);
    expect(screen.getByTestId('gsl-panel')).toBeTruthy();
    expect(screen.getByText('France')).toBeTruthy();
    expect(screen.getByTestId('gsl-threshold').textContent).toContain('1/5');
  });

  it('GSLQueuePanel empty state', () => {
    wrapper(<GSLQueuePanel runId="run1" queue={null} />);
    expect(screen.getByText(/No speakers/)).toBeTruthy();
  });
});
