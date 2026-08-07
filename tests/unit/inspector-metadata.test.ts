/**
 * Inspector sheet metadata unit tests (corrective revision §8, §11.5): the
 * narrow inspector SideSheet title comes from ONE exhaustive switch over
 * InspectorSelection.kind. Participation and Document must NEVER fall
 * through to the old generic "Activity trace" default.
 */
import { describe, expect, it } from 'vitest';
import { inspectorSheetMeta } from '../../apps/web/src/view-models/workspace.js';
import type { InspectorSelection } from '../../apps/web/src/workspace-model.js';

const DELEGATES = [
  { id: 'del_a', country: 'France' },
  { id: 'del_b', country: 'Germany' },
];

const CONTEXT = { delegates: DELEGATES };

describe('inspectorSheetMeta (§8)', () => {
  it('maps every selection kind to its exact title', () => {
    const cases: Array<[InspectorSelection, string]> = [
      [{ kind: 'activity', activityId: 'act_1' }, 'Activity trace'],
      [{ kind: 'delegate', delegateId: 'del_a' }, 'Delegate'],
      [{ kind: 'public_event', eventId: 'evt_1' }, 'Public event'],
      [{ kind: 'step', stepId: 'run_test_step_000013' }, 'Step'],
      [{ kind: 'motion', motionId: 'mot_1' }, 'Motion'],
      [{ kind: 'document', documentId: 'doc_1' }, 'Document'],
      [{ kind: 'participation', windowId: 'win_1', delegateId: 'del_a' }, 'Participation'],
      [{ kind: 'sessions' }, 'Sessions'],
    ];
    for (const [selection, title] of cases) {
      expect(inspectorSheetMeta(selection, CONTEXT).title, `kind ${selection.kind}`).toBe(title);
    }
  });

  it('participation and document never fall back to Activity trace', () => {
    const meta = inspectorSheetMeta({ kind: 'participation', windowId: 'win_1', delegateId: 'del_a' }, CONTEXT);
    expect(meta.title).toBe('Participation');
    expect(meta.title).not.toBe('Activity trace');
    const doc = inspectorSheetMeta({ kind: 'document', documentId: 'doc_1' }, CONTEXT);
    expect(doc.title).toBe('Document');
    expect(doc.title).not.toBe('Activity trace');
  });

  it('resolves context subtitles: delegate country and step number', () => {
    expect(inspectorSheetMeta({ kind: 'delegate', delegateId: 'del_b' }, CONTEXT).subtitle).toBe('Germany');
    expect(inspectorSheetMeta({ kind: 'step', stepId: 'run_test_step_000013' }, CONTEXT).subtitle).toBe('Step 000013');
    expect(inspectorSheetMeta({ kind: 'activity', activityId: 'act_1' }, { ...CONTEXT, activityDelegateId: 'del_a' }).subtitle).toBe('France');
    expect(inspectorSheetMeta({ kind: 'public_event', eventId: 'evt_1' }, { ...CONTEXT, publicEventActorId: 'del_b' }).subtitle).toBe('Germany');
    expect(inspectorSheetMeta({ kind: 'document', documentId: 'doc_1' }, CONTEXT).subtitle).toBeUndefined();
  });
});
