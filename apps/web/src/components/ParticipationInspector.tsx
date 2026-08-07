import type { ParticipationItemVm } from '../view-models/participation.js';
import { FORM_LABEL, participationStatusLabel } from '../view-models/participation.js';
import { DefinitionList, InlineNotice, SectionHeader, StatusIndicator } from './primitives.js';
import { CloseButton } from './primitives.js';

export type ParticipationInspectorProps = {
  item: ParticipationItemVm | undefined;
  loading: boolean;
  onClose: () => void;
};

/** Participation inspector (ui-revamp §18.3-§18.5): one human/assisted
 * opportunity with its domain form. The corrected backend binds live items
 * (see api/participation-queries.ts); until then the surface shows the
 * empty/unavailable state — nothing is invented. */
export function ParticipationInspector({ item, loading, onClose }: ParticipationInspectorProps) {
  return (
    <div className="inspector">
      <header className="inspector__header">
        <div className="inspector__eyebrow">PARTICIPATION</div>
        <div className="inspector__title-row">
          <h2 className="inspector__title">Required input</h2>
          <CloseButton onClick={onClose} label="Close participation inspector" />
        </div>
      </header>
      <div className="inspector__scroll">
        {loading ? <p className="inspector__muted">Reading participation…</p> : null}
        {!item ? (
          <InlineNotice title="No delegate input required">
            All current opportunities are agent-controlled or settled.
          </InlineNotice>
        ) : (
          <div className="participation-inspector">
            <SectionHeader title={FORM_LABEL[item.form.kind]} detail={`for delegate ${item.delegateId}`} />
            <DefinitionList
              variant="compact"
              items={[
                { term: 'Action', detail: item.actionKind.replaceAll('_', ' ') },
                { term: 'Status', detail: participationStatusLabel(item.status) },
                { term: 'Required', detail: item.required ? 'Yes' : 'Optional' },
                { term: 'Revision', detail: String(item.revision) },
                { term: 'Opened step', detail: item.openedStep > 0 ? String(item.openedStep) : (item.openedStepId ?? '—') },
                ...(item.deadlineAt ? [{ term: 'Deadline', detail: item.deadlineAt }] : []),
              ]}
            />
            <div className="participation-inspector__status">
              <StatusIndicator tone={item.required ? 'warning' : 'neutral'} label={item.required ? 'Waiting for human input' : 'Optional'} />
            </div>
            {item.suggestion ? (
              <InlineNotice title="Suggestion" tone="info">
                The agent suggestion is private and nonauthoritative — review it, edit if needed, then submit yourself.
              </InlineNotice>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
