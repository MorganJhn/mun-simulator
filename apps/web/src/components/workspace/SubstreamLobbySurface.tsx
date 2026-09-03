import { useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { ChatsCircleIcon } from '@phosphor-icons/react/dist/csr/ChatsCircle';
import type { SubstreamRoomAccess, SubstreamSummary } from '../../types.js';
import { groupRoomsByStatus, toRoomSummary } from '../../view-models/substreams.js';
import { StatusIndicator } from '../primitives.js';
import { WorkspaceQuietState } from './WorkspaceQuietState.js';

/** Access pill for a room (open / request to join / invite only). */
export function RoomAccessBadge({ access }: { access: SubstreamRoomAccess }) {
  const label = access === 'request_to_join' ? 'Request to join' : access === 'invite_only' ? 'Invite only' : 'Open';
  return <span className={`access-badge access-badge--${access}`}>{label}</span>;
}

export type SubstreamLobbySurfaceProps = {
  rooms: SubstreamSummary[];
  onSelectRoom: (roomId: string) => void;
};

/** Substream lobby as a center workspace (ui-revamp §9.3): active-room count
 * and cap, room groups by status, dense list rows — never oversized cards.
 * Public users see only the rooms the backend returns. */
export function SubstreamLobbySurface({ rooms, onSelectRoom }: SubstreamLobbySurfaceProps) {
  const groups = useMemo(() => groupRoomsByStatus(rooms), [rooms]);
  const activeCount = useMemo(() => rooms.filter((room) => room.status === 'active').length, [rooms]);

  if (rooms.length === 0) {
    return (
      <div className="ws-surface ws-surface--substream-lobby">
        <WorkspaceQuietState
          icon={<ChatsCircleIcon size={22} weight="duotone" />}
          title="No substreams are active"
          description="The room list opens automatically when delegates enter an unmoderated session."
          trigger="The Chair opens an unmoderated session"
        />
      </div>
    );
  }

  return (
    <div className="ws-surface ws-surface--substream-lobby">
      <div className="substream-lobby__summary">
        <span className="substream-lobby__count">{activeCount} active room{activeCount === 1 ? '' : 's'}</span>
        <span className="substream-lobby__total">· {rooms.length} total</span>
      </div>
      {groups.map((group) => (
        <section key={group.status} className="substream-lobby__group" aria-label={`${group.label} rooms`}>
          <h3 className="substream-lobby__group-label">{group.label} ({group.rooms.length})</h3>
          <div className="substream-lobby__list">
            {group.rooms.map((room) => {
              const vm = toRoomSummary(room);
              return (
                <button
                  key={room.id}
                  type="button"
                  className="substream-lobby__row"
                  onClick={() => onSelectRoom(room.id)}
                >
                  <div className="substream-lobby__identity">
                    <span className="substream-lobby__title">{room.title}</span>
                    <span className="substream-lobby__kind">{vm.kindLabel}{room.purpose ? ` · ${room.purpose}` : ''}</span>
                  </div>
                  <div className="substream-lobby__meta">
                    <RoomAccessBadge access={room.access} />
                    <StatusIndicator tone={vm.status.tone === 'success' ? 'success' : vm.status.tone === 'warning' ? 'warning' : 'neutral'} label={vm.status.label} />
                    <span className="substream-lobby__members">{vm.memberCount}/{vm.maxMembers} members</span>
                    {vm.primaryDocumentId ? <span className="substream-lobby__doc">linked document</span> : null}
                  </div>
                  <ChevronRight size={15} className="substream-lobby__chevron" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
