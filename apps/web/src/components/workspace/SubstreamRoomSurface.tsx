import type { Delegate, SubstreamDetail, SubstreamSummary } from '../../types.js';
import type { DelegateGrantOption } from '../../api/participation-queries.js';
import { SubstreamRoom } from '../SubstreamRoom.js';
import { InlineNotice } from '../primitives.js';

export type SubstreamRoomSurfaceProps = {
  runId: string;
  room: SubstreamSummary | undefined;
  detail: SubstreamDetail | undefined;
  detailLoading: boolean;
  delegates: Delegate[];
  grantOptions: DelegateGrantOption[];
  representedDelegateId: string | undefined;
  onRepresentedDelegateChange: (delegateId: string | undefined) => void;
  onBack: () => void;
  onChanged: () => void;
};

/** Substream room as the center workspace (ui-revamp §9.4): room header +
 * thread + contextual composer. The room never renders inside the inspector
 * and never as a bottom panel. */
export function SubstreamRoomSurface(props: SubstreamRoomSurfaceProps) {
  const { room, ...rest } = props;
  if (!room) {
    return (
      <div className="ws-surface ws-surface--substream-room">
        <InlineNotice title="Room unavailable" tone="warning">The room is not visible in this view or no longer exists.</InlineNotice>
      </div>
    );
  }
  return (
    <div className="ws-surface ws-surface--substream-room">
      <SubstreamRoom {...rest} room={room} />
    </div>
  );
}
