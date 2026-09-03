import { useMemo } from 'react';
import type { ProceedingsStepVm } from '../view-models/proceedings.js';
import { useJourney } from '../api/journey-queries.js';
import { getConferenceOffset } from './conference-steps.js';

/** The one conference-offset path: the preparation checkpoint's stepSeq
 * when the journey knows it, else the max preparation step in the loaded
 * proceedings (0 when there is no preparation phase). Shared by the app
 * header, the workspace page, and every display-step label. */
export function useConferenceOffset(runId: string | undefined, stepsVm?: ProceedingsStepVm[]): number {
  const journey = useJourney(runId);
  return useMemo(() => {
    const fromJourney = journey.data?.checkpoints.find((c) => c.kind === 'preparation')?.stepSeq;
    if (typeof fromJourney === 'number') return fromJourney;
    if (stepsVm) return getConferenceOffset(stepsVm);
    return 0;
  }, [journey.data, stepsVm]);
}
