import type { ProceedingsStepVm } from '../view-models/proceedings.js';

export function isPreparationStep(stepVm: ProceedingsStepVm): boolean {
  return stepVm.stepContext === 'Preparation';
}

export function getConferenceOffset(stepsVm: ProceedingsStepVm[]): number {
  const prepSteps = stepsVm.filter(isPreparationStep);
  if (prepSteps.length === 0) return 0;
  return Math.max(...prepSteps.map((s) => s.step));
}

export function toDisplayStep(globalStep: number, offset: number): number {
  if (offset <= 0) return globalStep;
  const display = globalStep - offset;
  return display > 0 ? display : globalStep;
}

export function toGlobalStep(displayStep: number, offset: number): number {
  if (offset <= 0) return displayStep;
  return displayStep + offset;
}

export function filterForConference(stepsVm: ProceedingsStepVm[]): ProceedingsStepVm[] {
  return stepsVm.filter((s) => !isPreparationStep(s));
}
