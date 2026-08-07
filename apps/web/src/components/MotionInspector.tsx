import { useQuery } from '@tanstack/react-query';
import { ScrollText } from 'lucide-react';
import type { Delegate, MotionView } from '../types.js';
import { apiRequest } from '../api/client.js';
import { workspaceKeys } from '../api/query-keys.js';
import { motionFields, motionStatus, motionTypeLabel, unavailableRuling } from '../view-models/motions.js';
import { DefinitionList, InlineNotice, SectionHeader, SkeletonRows, StatusIndicator } from './primitives.js';
import { CloseButton } from './primitives.js';

export type MotionInspectorProps = {
  runId: string;
  motionId: string;
  delegates: Delegate[];
  onClose: () => void;
  overlay?: boolean | undefined;
};

/** Motion inspector (ui-revamp §13.1): complete typed payload, proposer,
 * validity, ruling, and audit detail in a collapsed section. */
export function MotionInspector({ runId, motionId, delegates, onClose, overlay }: MotionInspectorProps) {
  const motion = useQuery({
    queryKey: workspaceKeys.document(runId, `motion-${motionId}`),
    queryFn: () => apiRequest<MotionView>(`/api/v2/runs/${runId}/motions/${motionId}`, { view: 'operator' }),
    enabled: Boolean(runId && motionId),
  });

  const delegate = delegates.find((item) => item.id === motion.data?.proposerDelegateId);

  return (
    <div className="inspector">
      <header className="inspector__header">
        <div className="inspector__eyebrow">SELECTED MOTION</div>
        <div className="inspector__title-row">
          <h2 className="inspector__title">Motion detail</h2>
          <CloseButton onClick={onClose} label="Close motion inspector" />
        </div>
      </header>
      <div className="inspector__scroll">
        {motion.isLoading ? <SkeletonRows rows={6} narrow /> : null}
        {motion.isError ? (
          <InlineNotice title="Motion unavailable" tone="warning">The motion could not be loaded.</InlineNotice>
        ) : motion.data ? (
          <MotionDetail motion={motion.data} proposerCountry={delegate?.country} />
        ) : null}
      </div>
    </div>
  );
}

export function MotionDetail({ motion, proposerCountry }: { motion: MotionView; proposerCountry: string | undefined }) {
  const fields = motionFields(motion.payload);
  const status = motionStatus(motion);
  const unavailable = unavailableRuling(motion.rulingSummary);
  return (
    <div className="motion-inspector">
      <SectionHeader title={motionTypeLabel(motion.motionType)} detail={`by ${proposerCountry ?? motion.proposerDelegateId}`} />
      <DefinitionList
        variant="compact"
        items={[
          { term: 'Proposer', detail: proposerCountry ?? motion.proposerDelegateId },
          { term: 'Validity', detail: status.validityLabel },
          ...(status.ruling ? [{ term: 'Ruling', detail: `${status.ruling.code}: ${status.ruling.summary}` }] : []),
          ...(unavailable ? [{ term: 'Unavailable', detail: unavailable.summary }] : []),
          ...fields.fields.map((field) => ({ term: field.label, detail: field.value })),
          { term: 'Submitted', detail: motion.createdAt },
          { term: 'Step', detail: String(motion.createdStepSeq) },
        ]}
      />
      <div className="motion-inspector__status">
        <StatusIndicator tone={status.tone} label={status.validityLabel} />
      </div>
      <details className="motion-inspector__audit">
        <summary>Audit detail</summary>
        <DefinitionList
          variant="compact"
          items={[
            { term: 'Motion id', detail: motion.id },
            { term: 'Payload hash', detail: motion.payloadHash.slice(0, 16) },
            { term: 'Ruling code', detail: motion.rulingCode ?? '—' },
          ]}
        />
      </details>
    </div>
  );
}
