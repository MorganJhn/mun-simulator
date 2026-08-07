import type { ParticipationItemVm } from '../view-models/participation.js';
import { CONTROLLER_TYPE_LABEL, FORM_LABEL, participationStatusLabel } from '../view-models/participation.js';
import { DefinitionList, InlineNotice, SectionHeader, StatusIndicator } from './primitives.js';
import { CloseButton } from './primitives.js';

export type ParticipationInspectorProps = {
  item: ParticipationItemVm | undefined;
  loading: boolean;
  onClose: () => void;
};

/** Participation inspector (ui-revamp §18.3-§18.5; corrective revision
 * §5.7): the EXACT selected (window, delegate) item — country, action,
 * controller type, window status, per-delegate responded state, revision,
 * opened step, settlement policy. Never shows "Waiting for human input"
 * when this delegate has already responded. */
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
            <SectionHeader title={FORM_LABEL[item.form.kind]} detail={`for ${item.delegateCountry} (${item.delegateId})`} />
            <DefinitionList
              variant="compact"
              items={[
                { term: 'Delegate', detail: `${item.delegateCountry} (${item.delegateId})` },
                { term: 'Action', detail: item.actionKind.replaceAll('_', ' ') },
                { term: 'Controller', detail: CONTROLLER_TYPE_LABEL[item.controllerType] },
                { term: 'Window status', detail: participationStatusLabel(item.windowStatus) },
                { term: 'Responded', detail: item.responded ? 'Yes' : 'No' },
                { term: 'Revision', detail: String(item.revision) },
                { term: 'Opened step', detail: item.openedStep > 0 ? String(item.openedStep) : (item.openedStepId ?? '—') },
                { term: 'Settlement policy', detail: item.settlementPolicy.replaceAll('_', ' ') },
              ]}
            />
            <div className="participation-inspector__status">
              <StatusIndicator
                tone={item.responded ? 'success' : item.windowStatus === 'open' ? 'warning' : 'neutral'}
                label={item.responded ? 'Submitted' : item.windowStatus === 'open' ? 'Waiting for human input' : participationStatusLabel(item.windowStatus)}
              />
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
