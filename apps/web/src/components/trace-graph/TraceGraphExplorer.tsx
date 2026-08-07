/**
 * Trace graph explorer shell (ui-revamp §11.3).
 *
 * Static (non-lazy) shell: the "Open trace graph" button lives in the
 * inspector header; the overlay mounts the lazy React Flow module only when
 * opened, so the initial bundle never includes the graph library.
 */
import { Suspense, lazy, useEffect, useState } from 'react';
import { Workflow, X } from 'lucide-react';
import type { ActivityTraceVm } from '../../committeeWorkspace.model.js';

const TraceGraphLazy = lazy(() => import('./TraceGraphLazy.js'));

export function OpenTraceGraphButton({ trace }: { trace: ActivityTraceVm | undefined }) {
  const [open, setOpen] = useState(false);
  if (!trace) return null;
  return (
    <>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => setOpen(true)} title="Open the activity trace as a graph">
        <Workflow size={13} />
        Open trace graph
      </button>
      {open ? <TraceGraphOverlay trace={trace} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function TraceGraphOverlay({ trace, onClose }: { trace: ActivityTraceVm; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="trace-graph-overlay" role="dialog" aria-modal="true" aria-label="Activity trace graph">
      <header className="trace-graph-overlay__header">
        <div>
          <div className="trace-graph-overlay__title">{trace.title}</div>
          <div className="trace-graph-overlay__hint">Step {trace.step} · click a node for detail · click a branch node to collapse it · drag to pan · scroll to zoom</div>
        </div>
        <button type="button" className="btn btn--icon" aria-label="Close trace graph" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      <Suspense fallback={<div className="trace-graph-overlay__loading" aria-label="Loading trace graph">Loading trace graph…</div>}>
        <TraceGraphLazy root={trace.root} />
      </Suspense>
    </div>
  );
}
