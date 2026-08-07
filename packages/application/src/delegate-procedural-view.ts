/**
 * §audit PRIV-02: the single authoritative delegate-visible projection of
 * procedural state.
 *
 * The engine state carries identifiers that must never reach a delegate:
 * invite-only deliberation rooms the delegate cannot discover, other
 * delegates' private documents, and (through unmoderated-caucus working
 * papers) committee documents the visibility policy withholds. Every
 * delegate-facing surface — the "Procedure snapshot" prompt block,
 * `inspect_current_state`, context compaction — must render through this
 * projection instead of dumping `store.state(runId)` verbatim.
 */
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RunView } from '../../contracts/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import type { ProceduralState } from './step-committer.js';
import { delegateCanViewDocument, delegateCanDiscoverRoom } from './visibility-policy.js';

export function buildDelegateProceduralView(input: {
  store: HarnessDatabase;
  documents: DocumentRepository;
  run: RunView;
  state: ProceduralState;
  delegateId: string;
}): ProceduralState {
  const { store, documents, run, state, delegateId } = input;
  const session = state.activeSession;
  if (!session) return state;

  if (session.kind === 'unmoderated_caucus') {
    // Room access is authoritative in the rooms table, not in the state.
    const accessByRoom = new Map<string, string>();
    for (const row of store.roomRows(run.id)) accessByRoom.set(String(row.id), String(row.access));
    const membersByRoom = new Map<string, string[]>();
    for (const row of store.roomMemberships(run.id)) {
      const list = membersByRoom.get(String(row.room_id)) ?? [];
      list.push(String(row.delegate_id));
      membersByRoom.set(String(row.room_id), list);
    }
    const discoverable = (roomId: string): boolean => {
      const access = accessByRoom.get(roomId);
      if (access === undefined) return false; // a room the delegate cannot see must not be named
      return delegateCanDiscoverRoom({ access: access === 'invite_only' ? 'invite_only' : 'open', memberDelegateIds: membersByRoom.get(roomId) ?? [], creatorDelegateId: null }, delegateId);
    };
    const documentById = new Map<string, ReturnType<DocumentRepository['get']>>();
    for (const document of documents.listAll(run.id)) documentById.set(document.id, document);
    const visibleDocument = (documentId: string): boolean => {
      const document = documentById.get(documentId);
      return document !== undefined && delegateCanViewDocument(document, delegateId);
    };
    return {
      ...state,
      activeSession: {
        ...session,
        activeRoomIds: session.activeRoomIds.filter(discoverable),
        dormantRoomIds: session.dormantRoomIds.filter(discoverable),
        workingPaperIds: session.workingPaperIds.filter(visibleDocument),
      },
    };
  }

  if (session.kind === 'draft_resolution_presentation') {
    const document = documents.get(run.id, session.draftResolutionId);
    if (document !== undefined && !delegateCanViewDocument(document, delegateId)) {
      // The presentation targets a document the delegate may not see: drop
      // the identifier but keep the session-level facts (public procedure).
      return { ...state, activeSession: { ...session, draftResolutionId: '(restricted)' } };
    }
  }

  return state;
}
