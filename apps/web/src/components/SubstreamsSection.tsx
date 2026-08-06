import { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { Delegate, SubstreamDetail, SubstreamSummary } from '../types.js';
import { SubstreamLobby } from './SubstreamLobby.js';
import { SubstreamRoom } from './SubstreamRoom.js';
import '../styles/substreams.css';

export type SubstreamsSectionProps = {
  runId: string;
  rooms: SubstreamSummary[];
  selectedRoomId: string | undefined;
  detail: SubstreamDetail | undefined;
  detailLoading: boolean;
  delegates: Delegate[];
  representedDelegateId: string | undefined;
  onRepresentedDelegateChange: (delegateId: string | undefined) => void;
  onSelectRoom: (roomId: string | undefined) => void;
  onChanged: () => void;
};

/** Collapsible bottom panel on the committee workspace: the operator lobby
 * lists rooms; selecting one swaps in the room view. Private room data is
 * fetched only for the selected room. */
export function SubstreamsSection({ runId, rooms, selectedRoomId, detail, detailLoading, delegates, representedDelegateId, onRepresentedDelegateChange, onSelectRoom, onChanged }: SubstreamsSectionProps) {
  const [collapsed, setCollapsed] = useState(false);
  const selected = rooms.find((room) => room.id === selectedRoomId);

  return (
    <section className={`substreams${collapsed ? ' substreams--collapsed' : ''}`} aria-label="Substreams">
      <div className="substreams__bar">
        <h2>Substreams</h2>
        <span className="substreams__count">{rooms.length} room{rooms.length === 1 ? '' : 's'}</span>
        {selected ? <span className="substreams__count">· {selected.title}</span> : null}
        <span className="substreams__bar-spacer" />
        <button type="button" className="btn btn--ghost btn--icon" aria-label={collapsed ? 'Expand substreams panel' : 'Collapse substreams panel'} onClick={() => setCollapsed((current) => !current)}>
          {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
      </div>
      {collapsed ? null : (
        <div className="substreams__body">
          {selected ? (
            <SubstreamRoom
              runId={runId}
              room={selected}
              detail={detail}
              detailLoading={detailLoading}
              delegates={delegates}
              representedDelegateId={representedDelegateId}
              onRepresentedDelegateChange={onRepresentedDelegateChange}
              onBack={() => onSelectRoom(undefined)}
              onChanged={onChanged}
            />
          ) : (
            <SubstreamLobby rooms={rooms} onSelect={onSelectRoom} />
          )}
        </div>
      )}
    </section>
  );
}
