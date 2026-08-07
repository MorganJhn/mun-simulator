import { type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button, type ButtonVariant } from './button.js';
import { Dialog } from '../primitives.js';

export type AlertDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode | undefined;
  confirmLabel: string;
  cancelLabel?: string | undefined;
  confirmVariant?: ButtonVariant | undefined;
  onConfirm: () => void;
  busy?: boolean | undefined;
};

/**
 * Confirmation dialog for destructive/irreversible actions (Chair commands,
 * closure, rejection). Focus is trapped and restored by the Dialog primitive.
 */
export function AlertDialog({ open, onOpenChange, title, description, confirmLabel, cancelLabel = 'Cancel', confirmVariant = 'danger', onConfirm, busy = false }: AlertDialogProps) {
  return (
    <Dialog open={open} onClose={() => onOpenChange(false)} label={title} width={460}>
      <div className="ui-alert-dialog">
        <div className="ui-alert-dialog__icon" aria-hidden="true"><AlertTriangle size={18} /></div>
        <div className="ui-alert-dialog__body">
          <h3 className="ui-alert-dialog__title">{title}</h3>
          {description ? <div className="ui-alert-dialog__description">{description}</div> : null}
        </div>
        <div className="ui-alert-dialog__actions">
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>{cancelLabel}</Button>
          <Button variant={confirmVariant} onClick={() => onConfirm()} loading={busy} data-testid="alert-dialog-confirm">{confirmLabel}</Button>
        </div>
      </div>
    </Dialog>
  );
}
