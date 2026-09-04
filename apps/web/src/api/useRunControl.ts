import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ControlAction } from '../types.js';
import { apiRequest } from './client.js';
import { runKeys } from './query-keys.js';

/** Run-motion command the web UI can send (v2 actions + local export). */
export type RunCommandType = ControlAction | 'export';

/** §16.4: `recover` is a REMEDIATION verb — it settles a stale/failed worker
 * and converges to paused, never execution ("the user issues play_next or
 * start_auto afterward"). The UI's Resume button means "make it run", so the
 * hook follows every recover with start_auto (failed→paused→running; a
 * merely paused run just starts). Bare recover was the resume-does-nothing
 * bug: accepted 202, run stays paused forever. */
/** One invalidation for everything a run command can change: the run row,
 * the registry list, the export record, and the whole workspace family
 * (prefix match covers every per-run workspace key). */
export function invalidateRun(queryClient: { invalidateQueries: (filters: { queryKey: readonly unknown[] }) => void }, runId: string): void {
  void queryClient.invalidateQueries({ queryKey: runKeys.run(runId) });
  void queryClient.invalidateQueries({ queryKey: runKeys.all });
  void queryClient.invalidateQueries({ queryKey: runKeys.export(runId) });
  void queryClient.invalidateQueries({ queryKey: ['workspace', runId] });
}

/** The one run-control path: POST v2/control (export stays a v1 command)
 * + a single invalidateRun. Owns the command pending/error state the
 * control bar, palette, and shortcuts all share. */
export function useRunControl(runId: string | undefined) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<string | undefined>();
  const [commandError, setCommandError] = useState<string | undefined>();

  const runCommand = useCallback(
    async (targetRunId: string, type: RunCommandType): Promise<boolean> => {
      const commandId = `web_${crypto.randomUUID()}`;
      setPending(type);
      setCommandError(undefined);
      try {
        if (type === 'export') {
          await apiRequest(`/api/v1/runs/${targetRunId}/commands`, {
            method: 'POST',
            headers: { 'Idempotency-Key': commandId },
            body: JSON.stringify({ commandId, type }),
          });
        } else {
          // §3.1: primary controls map exactly to v2 actions; start_auto is
          // continuous (boundary execution is never part of this surface).
          const body = type === 'start_auto' ? { action: type, executionMode: 'continuous' } : { action: type };
          await apiRequest(`/api/v2/runs/${targetRunId}/control`, {
            method: 'POST',
            headers: { 'Idempotency-Key': commandId },
            body: JSON.stringify(body),
          });
          // UI resume of a FAILED run: `recover` only converges failed→paused
          // (§16) — execution must be started explicitly afterward, or the
          // run stays paused forever. Idempotent on an already-paused run.
          if (type === 'recover') {
            await apiRequest(`/api/v2/runs/${targetRunId}/control`, {
              method: 'POST',
              headers: { 'Idempotency-Key': `${commandId}:start` },
              body: JSON.stringify({ action: 'start_auto', executionMode: 'continuous' }),
            });
          }
        }
        invalidateRun(queryClient, targetRunId);
        return true;
      } catch (error) {
        setCommandError(error instanceof Error ? error.message : 'The command did not complete.');
        return false;
      } finally {
        setPending(undefined);
      }
    },
    [queryClient],
  );

  const command = useCallback(
    (type: RunCommandType): void => {
      if (!runId) return;
      void runCommand(runId, type);
    },
    [runCommand, runId],
  );

  return { pending, commandError, clearCommandError: () => setCommandError(undefined), runCommand, command, invalidateRun: (target: string) => invalidateRun(queryClient, target) };
}
