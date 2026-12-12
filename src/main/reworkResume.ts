import { isTestsStep, stepsView, type StepsCard } from '../shared/cardSteps';
import { mergesOf } from './reviewVerdicts';

/** The stepsDone entry a rework records when its card already landed code in an earlier round yet never declared
 *  testsReady: the tests step is finished, so the rework resumes at the step after it instead of the tests gate.
 *  Null when the card has no open tests step or has landed nothing. */
export function landedTestsStep(card: StepsCard & Record<string, unknown>, sender: string, now: string): Record<string, unknown> | null {
  if (!mergesOf(card).length) return null;
  const step = stepsView(card).find((s) => isTestsStep(s) && s.state !== 'done');
  if (!step) return null;
  return { step: step.number, title: step.title, ...(step.kind ? { kind: step.kind } : {}), summary: 'finished in an earlier round that landed code; a rework does not rerun it', by: sender, at: now };
}
