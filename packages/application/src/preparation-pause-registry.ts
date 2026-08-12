/**
 * §preparation pause: per-delegate abort signals so an operator "pause"
 * stops the delegate's in-flight opportunity immediately (aborting the
 * active provider call), instead of only queuing a message for the next
 * round. The engine registers a controller per delegate at round start and
 * releases it when the delegate settles; the preparation command aborts the
 * registered controller. Single-process registry: the API server owns all
 * execution.
 */

const controllers = new Map<string, Map<string, AbortController>>();

export const preparationPauseRegistry = {
  /** Register (or replace) the pause controller for a delegate. Returns the
   * signal the engine composes into the delegate's provider calls. */
  register(runId: string, delegateId: string): AbortSignal {
    let byRun = controllers.get(runId);
    if (!byRun) {
      byRun = new Map();
      controllers.set(runId, byRun);
    }
    byRun.get(delegateId)?.abort();
    const controller = new AbortController();
    byRun.set(delegateId, controller);
    return controller.signal;
  },

  /** Abort the delegate's in-flight opportunity (no-op when idle). */
  abort(runId: string, delegateId: string): void {
    controllers.get(runId)?.get(delegateId)?.abort();
  },

  release(runId: string, delegateId: string): void {
    controllers.get(runId)?.delete(delegateId);
  },

  releaseRun(runId: string): void {
    controllers.delete(runId);
  },
};
