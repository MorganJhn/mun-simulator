import { describe, expect, it } from 'vitest';
import { planNextStep } from '../../packages/application/src/resolution-planner.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';
import type { DelegateView, RunView } from '../../packages/contracts/src/index.js';
import type { Scenario } from '../../packages/scenario/src/index.js';

const run = {
  id: 'run_gsl', stepSeq: 40, phase: 'gsl', activeBranchId: 'b1', config: { messaging: null },
} as unknown as RunView;
const delegates = [
  { id: 'del_1', country: 'France' },
  { id: 'del_2', country: 'India' },
] as unknown as DelegateView[];
const scenario = { procedure: { allowPointsOfInformation: false } } as unknown as Scenario;
const state = {} as ProceduralState;

function plan(gslSpeakers?: string[]) {
  return planNextStep({
    run,
    state,
    delegates,
    scenario,
    workerEpoch: 1,
    ...(gslSpeakers ? { gslSpeakers } : {}),
  });
}

describe('gsl phase planning', () => {
  it('schedules deliver_gsl_speech for approved speakers instead of a request round', () => {
    const { activities } = plan(['del_1']);
    expect(activities.map((a) => a.activityType)).toEqual(['deliver_gsl_speech']);
    expect(activities[0]!.actorId).toBe('del_1');
  });

  it('falls back to request_gsl rounds when nobody is approved', () => {
    const { activities } = plan();
    expect(activities.map((a) => a.activityType)).toEqual(['request_gsl', 'request_gsl']);
  });
});
