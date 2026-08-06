import { ChevronRight } from 'lucide-react';
import type { SubstreamRoomAccess, SubstreamSummary } from '../types.js';
import { title } from '../lib.js';
import { StatusIndicator } from './primitives.js';
import '../styles/substreams.css';

/** Access pill for a room (open / request to join / invite only). */
export function RoomAccessBadge({ access }: { access: SubstreamRoomAccess }) {
  const label = access === 'request_to_join' ? 'Request to join' : access === 'invite_only' ? 'Invite only' : 'Open';
  return <span className={`access-badge access-badge--${access}`}>{label}</span>;
}

export type SubstreamLobbyProps = {
  rooms: SubstreamSummary[];
  onSelect: (roomId: string) => void;
};

/** Room cards for the operator lobby: title, kind, purpose, access, member
 * count, status. Selecting a card opens the room. */
export function SubstreamLobby({ rooms, onSelect }: SubstreamLobbyProps) {
  if (rooms.length === 0) {
    return <p className="substreams__count">No rooms yet — rooms open when an unmoderated caucus starts.</p>;
  }
  return (
    <div className="substream-lobby">
      {rooms.map((room) => (
        <button type="button" key={room.id} className="substream-card" onClick={() => onSelect(room.id)}>
          <span className="substream-card__top">
            <span className="substream-card__title">{room.title}</span>
            <span className="substream-card__kind">{title(room.kind)}</span>
            <RoomAccessBadge access={room.access} />
          </span>
          <span className="substream-card__purpose">{room.purpose}</span>
          <span className="substream-card__meta">
            <StatusIndicator label={title(room.status)} />
            <span>{room.memberCount} / {room.maxMembers} members</span>
            {room.primaryDocumentId ? <span>Working paper linked</span> : null}
          </span>
          <ChevronRight size={14} className="substream-card__chevron" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
