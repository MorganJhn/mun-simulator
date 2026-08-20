import type { Delegate } from '../../types.js';
import type { DirectNoteView } from '../../api/participation-queries.js';
import { formatClock } from '../../lib.js';
import { FlagAvatar } from './ProceedingsStream.js';

function directNoteRecipients(note: DirectNoteView): string[] {
  try {
    const parsed = JSON.parse(note.recipient_json) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    if (parsed && typeof parsed === 'object' && typeof (parsed as { delegateId?: unknown }).delegateId === 'string') return [(parsed as { delegateId: string }).delegateId];
  } catch { /* invalid legacy recipients stay hidden */ }
  return [];
}

export function CorrespondenceThread({ notes, delegates }: { notes: DirectNoteView[]; delegates: Delegate[] }) {
  const country = (id: string) => delegates.find((d) => d.id === id)?.country ?? id;
  if (notes.length === 0) return null;
  return (
    <div className="message-resource__thread">
      {notes.map((note) => {
        const recipient = directNoteRecipients(note)[0];
        return (
          <article key={note.id} className="is-incoming">
            <div className="message-resource__identity">
              <FlagAvatar country={country(note.sender_delegate_id)} size={24} />
              <strong>{country(note.sender_delegate_id)}</strong>
              <span>to {recipient ? country(recipient) : 'delegates'}</span>
              <time>{formatClock(note.created_at)}</time>
            </div>
            <div className="message-resource__bubble">
              {note.subject ? <strong>{note.subject}</strong> : null}
              <p>{note.text}</p>
            </div>
          </article>
        );
      })}
    </div>
  );
}
