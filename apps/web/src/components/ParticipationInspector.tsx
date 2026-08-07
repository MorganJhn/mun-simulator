import { useEffect, useState } from 'react';
import type { ParticipationItemVm } from '../view-models/participation.js';
import { CONTROLLER_TYPE_LABEL, FORM_LABEL, participationStatusLabel, submissionPayloadFor } from '../view-models/participation.js';
import { DefinitionList, InlineNotice, SectionHeader, StatusIndicator } from './primitives.js';
import { CloseButton } from './primitives.js';
import { useChangeController, useSubmitParticipation } from '../api/participation-queries.js';

export type ParticipationInspectorProps = {
  item: ParticipationItemVm | undefined;
  loading: boolean;
  runId: string;
  stepSeq: number;
  phase: string;
  activeSessionId: string | null;
  onClose: () => void;
};

/** Participation inspector (ui-revamp §18.3-§18.5; corrective revision
 * §5.7; §audit CTRL-01/CTRL-03): the EXACT selected (window, delegate) item
 * — country, action, controller type, window status, per-delegate responded
 * state, revision, opened step, settlement policy. Never shows "Waiting for
 * human input" when this delegate has already responded. The inspector IS
 * an executable human-control surface: the operator can transition the
 * delegate's controller (agent/human/assisted) and submit the domain form
 * for the outstanding action. */
export function ParticipationInspector({ item, loading, runId, stepSeq, phase, activeSessionId, onClose }: ParticipationInspectorProps) {
  const changeController = useChangeController(runId);
  const submit = useSubmitParticipation(runId);
  const [pendingType, setPendingType] = useState<'agent' | 'human' | 'assisted' | undefined>(undefined);
  const [principal, setPrincipal] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [submitted, setSubmitted] = useState(false);
  const itemId = item ? `${item.windowId}:${item.delegateId}` : 'none';
  useEffect(() => {
    setValues((current) => {
      const next: Record<string, unknown> = {};
      for (const field of item?.form.fields ?? []) next[field.key] = current[field.key] ?? field.defaultValue ?? '';
      return next;
    });
    setSubmitted(false);
  }, [itemId]); // eslint-disable-line react-hooks/exhaustive-deps
  const controllerType = item?.controllerType ?? 'agent';
  const busy = changeController.isPending || loading;
  const visibleFields = (item?.form.fields ?? []).filter((field) => {
    if (!field.dependsOn) return true;
    return values[field.dependsOn.key] === field.dependsOn.equals;
  });
  const missingRequired = visibleFields.some((field) => !field.optional && (field.kind === 'text' || field.kind === 'textarea') && String(values[field.key] ?? '').trim() === '');
  const canSubmit = Boolean(item) && !item?.responded && item?.windowStatus === 'open' && !missingRequired && !submit.isPending && !submitted;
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
            <div className="participation-inspector__control">
              <span className="participation-inspector__control-label">Controller (operator)</span>
              <div className="segmented" role="group" aria-label="Delegate controller type">
                {(['agent', 'human', 'assisted'] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    className={`segmented__option${controllerType === type ? ' is-active' : ''}`}
                    disabled={busy || controllerType === type}
                    onClick={() => {
                      if (controllerType === type) return;
                      setPendingType(type);
                      void changeController.mutateAsync({
                        delegateId: item.delegateId,
                        controllerType: type,
                        expectedStepSeq: stepSeq,
                        principalId: principal.trim() || undefined,
                      }).catch(() => { /* error surfaced below */ }).finally(() => setPendingType(undefined));
                    }}
                  >
                    {CONTROLLER_TYPE_LABEL[type]}
                  </button>
                ))}
              </div>
              {(pendingType === 'human' || pendingType === 'assisted') ? (
                <input
                  className="participation-inspector__principal"
                  aria-label="Principal id"
                  placeholder="Principal id (optional)"
                  value={principal}
                  onChange={(event) => setPrincipal(event.target.value)}
                />
              ) : null}
              {changeController.isError ? (
                <InlineNotice title="Transition failed" tone="danger">
                  {changeController.error instanceof Error ? changeController.error.message : 'The controller transition was rejected.'}
                </InlineNotice>
              ) : null}
            </div>
            {item.windowStatus === 'open' && !item.responded ? (
              <form
                className="participation-inspector__form"
                aria-label={`${FORM_LABEL[item.form.kind]} form`}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!item) return;
                  const payload = submissionPayloadFor(item.actionKind as Parameters<typeof submissionPayloadFor>[0], values);
                  setSubmitted(true);
                  void submit.mutateAsync({
                    commandId: crypto.randomUUID(),
                    opportunityId: item.windowId,
                    delegateId: item.delegateId,
                    actionType: item.actionKind,
                    payload,
                    expectedStepSeq: stepSeq,
                    expectedPhase: phase,
                    expectedSessionId: activeSessionId,
                    expectedOpportunityRevision: item.revision,
                  }).catch(() => { /* error surfaced below */ });
                }}
              >
                {visibleFields.map((field) => {
                  const key = `f_${field.key}_${field.dependsOn?.equals ?? ''}`;
                  const value = values[field.key] ?? '';
                  if (field.kind === 'select') {
                    return (
                      <label className="participation-inspector__field" key={key}>
                        <span>{field.label}</span>
                        <select value={String(value)} onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}>
                          {field.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      </label>
                    );
                  }
                  if (field.kind === 'textarea') {
                    return (
                      <label className="participation-inspector__field" key={key}>
                        <span>{field.label}</span>
                        <textarea rows={5} placeholder={field.placeholder} value={String(value)} onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))} />
                      </label>
                    );
                  }
                  return (
                    <label className="participation-inspector__field" key={key}>
                      <span>{field.label}</span>
                      <input
                        type={field.kind === 'number' ? 'number' : 'text'}
                        placeholder={field.placeholder}
                        value={String(value)}
                        onChange={(event) => setValues((current) => ({ ...current, [field.key]: field.kind === 'number' ? Number(event.target.value) : event.target.value }))}
                      />
                    </label>
                  );
                })}
                <button type="submit" className="btn btn--primary participation-inspector__submit" disabled={!canSubmit}>
                  {submit.isPending ? 'Submitting…' : submitted ? 'Submitted' : 'Submit action'}
                </button>
                {missingRequired ? <p className="participation-inspector__hint">Fill the highlighted fields to submit.</p> : null}
                {submit.isError ? (
                  <InlineNotice title="Submission failed" tone="danger">
                    {submit.error instanceof Error ? submit.error.message : 'The action was rejected.'}
                  </InlineNotice>
                ) : null}
              </form>
            ) : null}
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
