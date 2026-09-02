import type { SourceIndexStatus } from '../types.js';
import { Dialog } from './primitives.js';

export type SourceIndexPreflightDialogProps = {
  open: boolean;
  status?: SourceIndexStatus | undefined;
  waiting: boolean;
  error?: string | undefined;
  onIndexAndStart: () => void;
  onLexicalOnly: () => void;
  onCancel: () => void;
};

export function SourceIndexPreflightDialog(props: SourceIndexPreflightDialogProps) {
  const indexed = props.status?.indexedResources ?? 0;
  const total = props.status?.totalResources ?? 0;
  const indexing = props.status?.state === 'indexing';
  return (
    <Dialog open={props.open} onClose={props.onCancel} label="Prepare source search" width={500}>
      <div className="source-index-dialog">
        <h2>Prepare source search</h2>
        <p>{props.waiting || indexing ? `Indexing resources ${indexed} of ${total}…` : 'Some scenario resources do not have current semantic embeddings.'}</p>
        {props.error ? <p role="alert" className="source-index-dialog__error">{props.error}</p> : null}
        <div className="source-index-dialog__actions">
          <button type="button" className="btn" onClick={props.onCancel}>Cancel</button>
          <button type="button" className="btn" onClick={props.onLexicalOnly}>Start with lexical search only</button>
          <button type="button" className="btn btn--primary" onClick={props.onIndexAndStart} disabled={props.waiting}>
            {props.waiting ? 'Waiting…' : indexing ? 'Wait and start' : 'Index resources and start'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
