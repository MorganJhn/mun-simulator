import type { Delegate, SubstreamMember } from '../types.js';
import { DataTable, InlineNotice } from './primitives.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';
import '../styles/substreams.css';

export type SubstreamMembersProps = {
  members: SubstreamMember[];
  delegates: Delegate[];
};

/** Membership table: country, role, status, joined step. */
export function SubstreamMembers({ members, delegates }: SubstreamMembersProps) {
  const countryOf = (delegateId: string): string =>
    delegates.find((delegate) => delegate.id === delegateId)?.country ?? delegateId;

  if (members.length === 0) {
    return <InlineNotice title="No members yet">Invites and join requests will appear here.</InlineNotice>;
  }
  return (
    <div className="substream-members">
      <DataTable<SubstreamMember>
        columns={[
          {
            key: 'country',
            header: 'Country',
            width: 'minmax(160px, 1fr)',
            render: (member) => (
              <span className="substream-country">
                <FlagAvatar country={countryOf(member.delegateId)} />
                {countryOf(member.delegateId)}
              </span>
            ),
          },
          { key: 'role', header: 'Role', width: '120px', render: (member) => member.role },
          { key: 'status', header: 'Status', width: '110px', render: (member) => member.status },
          { key: 'joined', header: 'Joined step', width: '110px', align: 'right', render: (member) => member.joinedStepSeq ?? '—' },
        ]}
        rows={members}
        rowKey={(member) => member.delegateId}
        dense
      />
    </div>
  );
}
