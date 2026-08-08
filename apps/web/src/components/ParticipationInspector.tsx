import { useEffect, useMemo, useState } from 'react';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import { DocumentOperationBatchSchema, ToolSchemas } from '../../../../packages/contracts/src/index.js';
import type { ParticipationItemVm, ParticipationWindowView } from '../view-models/participation.js';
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

/** §corrective post-9afd2cc §14.1: the terminal schema comes from the
 * window's AUTHORITATIVE terminalContract — never from window.kind alone
 * (COTW windows require give_cotw_speech, not give_speech). The legacy
 * fallback exists only for old context-less windows. The frontend validates
 * as a UX layer; the backend stays authoritative. */
function terminalSchemaFor(item: ParticipationItemVm): TSchema {
  const contract = item.context?.terminalContract;

  if (contract?.type === 'document_operation_batch') {
    return DocumentOperationBatchSchema;
  }

  if (contract?.type === 'tool') {
    return ToolSchemas[contract.primaryTool];
  }

  // Legacy-window fallback only.
  switch (item.actionKind as ParticipationWindowView['kind']) {
    case 'motion_intent': return ToolSchemas.raise_motion;
    case 'procedural_vote': return ToolSchemas.cast_vote;
    case 'floor_request': return ToolSchemas.request_floor;
    case 'recognized_speech': return ToolSchemas.give_speech;
    case 'substream_room_turn': return ToolSchemas.submit_room_turn;
    case 'presentation_question': return ToolSchemas.ask_draft_resolution_question;
    case 'presentation_answer': return ToolSchemas.answer_draft_resolution_question;
    case 'document_action': return DocumentOperationBatchSchema;
  }
}

/** Participation inspector (ui-revamp §18.3-§18.5; corrective revision
 * §5.7; §audit CTRL-01/CTRL-03; §corrective S5 §7.9): the EXACT selected
 * (window, delegate) item — country, action, controller type, window
 * status, per-delegate responded state, revision, opened step, settlement
 * policy. Never shows "Waiting for human input" when this delegate has
 * already responded. The inspector IS an executable human-control surface:
 * the operator transitions the delegate's controller through an EXPLICIT
 * apply step (choose type → enter principal → "Apply controller"), and
 * submits the domain form for the outstanding action. All non-user-authored
 * payload values come from the window's authoritative context. */
export function ParticipationInspector({ item, loading, runId, stepSeq, phase, activeSessionId, onClose }: ParticipationInspectorProps) {
  const changeController = useChangeController(runId);
  const submit = useSubmitParticipation(runId);
  const [pendingType, setPendingType] = useState<'agent' | 'human' | 'assisted' | undefined>(undefined);
  const [principal, setPrincipal] = useState('');
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [submitted, setSubmitted] = useState(false);
  const itemId = item ? `${item.windowId}:${item.delegateId}` : 'none';
  // §corrective S5 (§7.9): on (windowId, delegateId) change the form is
  // rebuilt from AUTHORITATIVE defaults — a new window never inherits the
  // previous window's topic/text/ids. Add-operation ids are generated ONCE
  // per form instance (§7.7) and preserved through retry.
  useEffect(() => {
    const next: Record<string, unknown> = {};
    for (const field of item?.form.fields ?? []) next[field.key] = field.defaultValue ?? '';
    if (item?.form.kind === 'document_operation') {
      next.clause_id = `web_${crypto.randomUUID().replaceAll('-', '')}`;
      next.subclause_id = `web_${crypto.randomUUID().replaceAll('-', '')}`;
    }
    setValues(next);
    setSubmitted(false);
    setPendingType(undefined);
  }, [itemId]); // eslint-disable-line react-hooks/exhaustive-deps
  const controllerType = item?.controllerType ?? 'agent';
  const busy = changeController.isPending || loading;
  const visibleFields = (item?.form.fields ?? []).filter((field) => {
    if (!field.dependsOn) return true;
    return values[field.dependsOn.key] === field.dependsOn.equals;
  });
  // §corrective S5 (§7.8): validation is the CANONICAL tool schema — text
  // presence, numeric bounds, select values, ids and revisions all at once.
  // `missingRequired` (the old handcrafted text-only check) is gone.
  const payload = useMemo(() => {
    if (!item) return undefined;
    return submissionPayloadFor(item.actionKind as Parameters<typeof submissionPayloadFor>[0], values, item.context);
  }, [item, values]);
  const validation = useMemo(() => {
    if (!item || payload === undefined) return undefined;
    const errors = [...Value.Errors(terminalSchemaFor(item), payload)];
    return errors[0]?.message;
  }, [item, payload]);
  const canSubmit = Boolean(item) && !item?.responded && item?.windowStatus === 'open' && validation === undefined && !submit.isPending && !submitted;
  const applyController = () => {
    if (!item || pendingType === undefined || pendingType === controllerType) return;
    void changeController.mutateAsync({
      delegateId: item.delegateId,
      controllerType: pendingType,
      expectedStepSeq: stepSeq,
      principalId: principal.trim() || undefined,
    }).then(() => setPendingType(undefined)).catch(() => { /* error surfaced below */ });
  };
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
              {/* §corrective S5 (§7.9): choosing a type only STAGES the
                  transition; the principal is entered BEFORE the explicit
                  "Apply controller" submit. */}
              <div className="segmented" role="group" aria-label="Delegate controller type">
                {(['agent', 'human', 'assisted'] as const).map((type) => (
                  <button
                    key={type}
                    type="button"
                    className={`segmented__option${controllerType === type ? ' is-active' : ''}${pendingType === type ? ' is-pending' : ''}`}
                    disabled={busy || controllerType === type}
                    onClick={() => {
                      if (controllerType === type) return;
                      setPendingType((current) => (current === type ? undefined : type));
                    }}
                  >
                    {CONTROLLER_TYPE_LABEL[type]}
                  </button>
                ))}
              </div>
              {pendingType !== undefined && pendingType !== 'agent' ? (
                <div className="participation-inspector__principal-row">
                  <input
                    className="participation-inspector__principal"
                    aria-label="Principal id"
                    placeholder="Principal id"
                    value={principal}
                    onChange={(event) => setPrincipal(event.target.value)}
                  />
                  <button type="button" className="btn btn--primary participation-inspector__apply" disabled={changeController.isPending} onClick={applyController}>
                    {changeController.isPending ? 'Applying…' : 'Apply controller'}
                  </button>
                </div>
              ) : pendingType === 'agent' ? (
                <button type="button" className="btn btn--primary participation-inspector__apply" disabled={changeController.isPending} onClick={applyController}>
                  {changeController.isPending ? 'Applying…' : 'Apply controller'}
                </button>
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
                  if (!item || payload === undefined) return;
                  // §corrective S5 (§7.9): "submitted" flips ONLY on success —
                  // a failed submission stays retryable.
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
                    expectedContextVersion: item.contextVersion,
                  }).then(() => setSubmitted(true)).catch(() => { /* error surfaced below */ });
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
                {validation !== undefined ? <p className="participation-inspector__hint">{validation}</p> : null}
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
