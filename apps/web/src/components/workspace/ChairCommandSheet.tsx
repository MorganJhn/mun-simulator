import { Gavel } from 'lucide-react';
import type { ChairCapabilities, Delegate } from '../../types.js';
import { Button } from '../ui/button.js';
import { SideSheet } from '../primitives.js';
import { ChairControlPanel } from '../ChairControlPanel.js';

export type ChairCommandSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runId: string | undefined;
  capabilities: ChairCapabilities | undefined;
  delegates: Delegate[];
  onRefetch: () => void;
  /** Capability data unavailable (loading/error/unauthorized) state. */
  unavailable?: boolean | undefined;
};

/** Chair actions command sheet (ui-revamp §8.2): the rail shows one trigger;
 * the sheet contains only server-provided capabilities grouped by context.
 * Disabled actions show the server reason; destructive actions confirm. */
export function ChairCommandSheet({ open, onOpenChange, runId, capabilities, delegates, onRefetch, unavailable }: ChairCommandSheetProps) {
  return (
    <SideSheet
      open={open}
      onClose={() => onOpenChange(false)}
      title="Chair actions"
      subtitle="Procedural commands driven by server capabilities"
      width={420}
      maxWidth={560}
      footer={undefined}
    >
      {unavailable ? (
        <div className="chair-sheet__unavailable">
          <Gavel size={16} aria-hidden="true" />
          <p>Chair actions unavailable</p>
          <p className="chair-sheet__unavailable-sub">Authorization or capability data could not be loaded.</p>
        </div>
      ) : (
        <ChairControlPanel
          runId={runId ?? ''}
          capabilities={capabilities}
          delegates={delegates}
          onRefetch={() => {
            onRefetch();
            onOpenChange(false);
          }}
        />
      )}
    </SideSheet>
  );
}
