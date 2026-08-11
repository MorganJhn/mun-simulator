/** Workspace surface state (ui-revamp §7.2): Proceedings, Substreams, and
 * Documents are modes of the same Committee workspace — never separate apps
 * and never a bottom panel. */
export type WorkspaceSurface =
  | { kind: 'proceedings' }
  | { kind: 'substream_lobby' }
  | { kind: 'substream'; roomId: string }
  | { kind: 'documents' }
  | { kind: 'document'; documentId: string }
  | { kind: 'journey' };

/** Inspector selection (ui-revamp §7.3): routing never infers meaning from a
 * generic id. Selection and surface are separate concerns. */
export type InspectorSelection =
  | { kind: 'activity'; activityId: string }
  | { kind: 'delegate'; delegateId: string }
  | { kind: 'public_event'; eventId: string }
  | { kind: 'step'; stepId: string }
  | { kind: 'motion'; motionId: string }
  | { kind: 'document'; documentId: string }
  | { kind: 'participation'; windowId: string; delegateId: string }
  | { kind: 'sessions' }
  | { kind: 'none' };

export type WorkspaceSurfaceAction =
  | { type: 'open_proceedings' }
  | { type: 'open_substream_lobby' }
  | { type: 'open_substream'; roomId: string }
  | { type: 'open_documents' }
  | { type: 'open_document'; documentId: string }
  | { type: 'open_journey' }
  | { type: 'back' }
  | { type: 'reset' };

/** Pure surface reducer — unit tested (ui-revamp §25.1). */
export function workspaceSurfaceReducer(state: WorkspaceSurface, action: WorkspaceSurfaceAction): WorkspaceSurface {
  switch (action.type) {
    case 'open_proceedings':
      return { kind: 'proceedings' };
    case 'open_substream_lobby':
      return { kind: 'substream_lobby' };
    case 'open_substream':
      return { kind: 'substream', roomId: action.roomId };
    case 'open_documents':
      return { kind: 'documents' };
    case 'open_document':
      return { kind: 'document', documentId: action.documentId };
    case 'open_journey':
      return { kind: 'journey' };
    case 'back':
      if (state.kind === 'substream') return { kind: 'substream_lobby' };
      if (state.kind === 'document') return { kind: 'documents' };
      return { kind: 'proceedings' };
    case 'reset':
      return { kind: 'proceedings' };
  }
}

/** Humanized surface label for the workspace header. */
export function surfaceLabel(surface: WorkspaceSurface): string {
  switch (surface.kind) {
    case 'proceedings':
      return 'Proceedings';
    case 'substream_lobby':
      return 'Substreams';
    case 'substream':
      return 'Substream room';
    case 'documents':
      return 'Documents';
    case 'document':
      return 'Document';
    case 'journey':
      return 'Conference journey';
  }
}
