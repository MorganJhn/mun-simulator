/**
 * §16.4 resume regression: the UI's Resume (RunsPage/RunDetailsSheet) sends
 * `recover`. Recover is a remediation verb — it converges failed→paused and
 * NEVER starts execution, so bare recover left paused/failed prep runs stuck
 * forever (accepted 202, nothing happened). The hook now chains start_auto
 * after every recover.
 */
// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const apiRequest = vi.fn();
vi.mock('../../apps/web/src/api/client.js', () => ({ apiRequest: (...args: unknown[]) => apiRequest(...args) }));

async function freshHook() {
  const mod = await import('../../apps/web/src/api/useRunControl.js');
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return { ...mod, wrapper, qc };
}

beforeEach(() => {
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({});
});

describe('useRunControl resume chain (§16.4)', () => {
  it('recover is followed by start_auto/continuous on the same run', async () => {
    const mod = await freshHook();
    const { result } = renderHook(() => mod.useRunControl('run_1'), { wrapper: mod.wrapper });
    let ok = false;
    await act(async () => { ok = await result.current.runCommand('run_1', 'recover'); });
    expect(ok).toBe(true);
    const calls = apiRequest.mock.calls.map((call) => [String(call[0]), JSON.parse((call[1] as { body: string }).body)]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toContain('/api/v2/runs/run_1/control');
    expect(calls[0]?.[1]).toEqual({ action: 'recover' });
    expect(calls[1]?.[0]).toContain('/api/v2/runs/run_1/control');
    expect(calls[1]?.[1]).toEqual({ action: 'start_auto', executionMode: 'continuous' });
  });

  it('start_auto is sent alone (no chained recover)', async () => {
    const mod = await freshHook();
    const { result } = renderHook(() => mod.useRunControl('run_1'), { wrapper: mod.wrapper });
    await act(async () => { await result.current.runCommand('run_1', 'start_auto'); });
    expect(apiRequest).toHaveBeenCalledTimes(1);
    const [firstUrl, firstInit] = apiRequest.mock.calls[0] as [string, { body: string }];
    expect(firstUrl).toContain('/api/v2/runs/run_1/control');
    expect(JSON.parse(firstInit.body)).toEqual({ action: 'start_auto', executionMode: 'continuous' });
  });

  it('the chained start failure surfaces as a failed command (no silent false-success)', async () => {
    apiRequest.mockImplementation((...args: unknown[]) => (String((args[1] as { headers: Record<string, string> })?.headers?.['Idempotency-Key'] ?? '').endsWith(':start') ? Promise.reject(new Error('lease conflict')) : Promise.resolve({})));
    const mod = await freshHook();
    const { result } = renderHook(() => mod.useRunControl('run_1'), { wrapper: mod.wrapper });
    let ok = true;
    await act(async () => { ok = await result.current.runCommand('run_1', 'recover'); });
    expect(ok).toBe(false);
  });
});
