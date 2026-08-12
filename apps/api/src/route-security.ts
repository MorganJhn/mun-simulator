/**
 * §9 route security classification (audit remediation, Phase A; revised
 * post-remediation Revision A).
 *
 * Every registered HTTP route MUST have an explicit class here; the
 * route-security matrix test walks the live Fastify route table and fails
 * when a route has no class or when an operator-class route accepts
 * anonymous requests. Keys use the normalized route pattern exactly as
 * Fastify prints it: `METHOD /path/:param`.
 *
 * Classes:
 * - public:        liveness only (`/health`). No run data, no session data,
 *                  no creation surface.
 * - public_record: committee-public backend projection (Revision A). The
 *                  ONLY routes an anonymous caller may read: the caller
 *                  resolves to the limited spectator principal. GET-only —
 *                  a mutation classified public_record fails the matrix.
 *                  Handlers project committee_public_record data (never
 *                  operator/private content); the operator console keeps
 *                  the full record through the same routes.
 * - delegate:      explicitly delegate-scoped APIs — substream reads/actions
 *                  and participation submissions. Requires an authenticated
 *                  principal (operator or delegate); delegate principals
 *                  need the relevant grant. Anonymous requests are
 *                  rejected.
 * - operator:      the operator console: run lifecycle and metadata, full
 *                  state, diagnostics, exports generation, control,
 *                  controller management, chair commands. Requires an
 *                  operator principal.
 * - internal_e2e:  e2e seed/script routes (registered only under MUN_E2E).
 */
export type RouteSecurity = 'public' | 'public_record' | 'delegate' | 'operator' | 'internal_e2e';

export const ROUTE_SECURITY: Record<string, RouteSecurity> = {
  // ---- health (liveness only) ----
  'GET /health': 'public',

  // ---- settings / scenarios / provider probes (operator) ----
  'GET /api/v1/settings': 'operator',
  'GET /api/v1/extensions/catalog': 'operator',
  'GET /api/v1/scenarios': 'operator',
  'GET /api/v1/scenarios/:scenarioId': 'operator',
  'POST /api/v1/scenarios': 'operator',
  'PUT /api/v1/scenarios/:scenarioId': 'operator',
  'POST /api/v1/provider-probe': 'operator',
  'POST /api/v1/providers/:providerId/probes': 'operator',
  'GET /api/v1/providers/probes': 'operator',
  'PUT /api/v1/settings/provider-credential': 'operator',
  'DELETE /api/v1/settings/provider-credential': 'operator',
  'PUT /api/v1/settings/web-search-credential': 'operator',
  'DELETE /api/v1/settings/web-search-credential': 'operator',
  'PUT /api/v1/settings/values/:settingId': 'operator',
  'DELETE /api/v1/settings/values/:settingId': 'operator',
  'GET /api/v1/document-templates': 'operator',
  'GET /api/v1/document-templates/:templateId': 'operator',
  'POST /api/v1/document-templates': 'operator',
  'PUT /api/v1/document-templates/:templateId': 'operator',
  'DELETE /api/v1/document-templates/:templateId': 'operator',

  // ---- run lifecycle (operator; creation is an operator operation) ----
  'POST /api/v1/runs': 'operator',
  'GET /api/v1/runs': 'operator',
  'GET /api/v1/runs/:runId': 'operator',
  'GET /api/v1/runs/:runId/document-templates': 'operator',

  // ---- execution control + full state (operator) ----
  'POST /api/v1/runs/:runId/commands': 'operator',
  'GET /api/v1/runs/:runId/state': 'operator',
  'GET /api/v2/runs/:runId/control': 'operator',
  'POST /api/v2/runs/:runId/control': 'operator',

  // ---- chair commands / capabilities (operator) ----
  'GET /api/v2/runs/:runId/chair-capabilities': 'operator',
  'POST /api/v2/runs/:runId/chair-commands': 'operator',

  // ---- controllers (operator) ----
  'GET /api/v2/runs/:runId/controllers': 'operator',
  'POST /api/v2/runs/:runId/delegates/:delegateId/controller': 'operator',

  // ---- opportunities / submissions (operator listing; delegate submission) ----
  'GET /api/v2/runs/:runId/opportunities': 'operator',
  'POST /api/v2/runs/:runId/opportunities/:opportunityId/submissions': 'delegate',
  'GET /api/v2/runs/:runId/submissions': 'operator',

  // ---- direct notes (operator) ----
  'GET /api/v2/runs/:runId/notes': 'operator',
  'POST /api/v2/runs/:runId/notes': 'operator',

  // ---- operator guidance (private preparation session input) ----
  'GET /api/v2/runs/:runId/guidance': 'operator',
  'POST /api/v2/runs/:runId/delegates/:delegateId/guidance': 'operator',

  // ---- position papers (private; operator) ----
  'GET /api/v2/runs/:runId/delegates/:delegateId/position-paper': 'operator',
  'POST /api/v2/runs/:runId/delegates/:delegateId/position-paper/revisions': 'operator',
  'POST /api/v2/runs/:runId/delegates/:delegateId/position-paper/submit': 'operator',

  // ---- diagnostics / traces (operator) ----
  'GET /api/v1/runs/:runId/delegates/:delegateId/debug': 'operator',
  'GET /api/v1/runs/:runId/invocations': 'operator',
  'GET /api/v1/runs/:runId/provider-calls': 'operator',
  'GET /api/v1/runs/:runId/tool-calls': 'operator',
  'GET /api/v1/runs/:runId/traces': 'operator',
  'GET /api/v1/runs/:runId/context': 'operator',
  'GET /api/v1/runs/:runId/integrity': 'operator',
  'GET /api/v2/runs/:runId/health': 'operator',
  'GET /api/v2/runs/:runId/activities/:activityId': 'operator',
  'GET /api/v2/runs/:runId/activities/:activityId/trace': 'operator',
  'GET /api/v2/runs/:runId/steps/:stepId': 'operator',
  // §revision 2.0 D: direct historical navigation (step anchor lookup) —
  // operator-only; the committee-public record stays read-only-surface
  // limited to the classified routes below.
  'GET /api/v2/runs/:runId/stream-anchor': 'operator',

  // ---- run record surfaces ----
  // §post-remediation Revision A: committee-public record routes (GET-only,
  // anonymous → spectator). The full run view, steps, and events remain
  // operator-class: the operator event record is never public.
  'GET /api/v2/runs/:runId/public-record': 'public_record',
  'GET /api/v1/runs/:runId/transcript': 'public_record',
  'GET /api/v1/runs/:runId/delegates': 'public_record',
  'GET /api/v2/runs/:runId/stream': 'public_record',
  'GET /api/v2/runs/:runId/stream-updates': 'public_record',
  'GET /api/v2/runs/:runId/live': 'public_record',
  'GET /api/v1/runs/:runId/steps': 'operator',
  'GET /api/v1/runs/:runId/events': 'operator',

  // ---- document/motion reads ----
  // §post-remediation Revision A: motions are committee-public procedural
  // facts; documents serve the committee_public_record projection to
  // non-operator principals (public-scope only). Presentations/questions
  // stay operator-class.
  'GET /api/v2/runs/:runId/motions': 'public_record',
  'GET /api/v2/runs/:runId/motions/:motionId': 'public_record',
  'GET /api/v2/runs/:runId/documents': 'public_record',
  'GET /api/v2/runs/:runId/documents/:documentId': 'public_record',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions': 'public_record',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions/:revision': 'public_record',
  'GET /api/v2/runs/:runId/documents/:documentId/contributions': 'operator',
  'GET /api/v2/runs/:runId/sessions/:sessionId/questions': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId/presentations': 'operator',

  // ---- exports ----
  // §post-remediation Revision A: generation is operator-only (mutation);
  // the export LIST and downloads are public_record-class — non-operator
  // callers see/download ONLY audience='public' artifacts.
  'POST /api/v1/runs/:runId/exports': 'operator',
  'GET /api/v1/runs/:runId/exports': 'public_record',
  'GET /api/v1/runs/:runId/exports/*': 'public_record',

  // ---- stream ticket (operator stream tickets only) ----
  'POST /api/v1/runs/:runId/stream-ticket': 'operator',

  // ---- substreams (delegate-class: authenticated principal + grant) ----
  'GET /api/v2/runs/:runId/substreams': 'delegate',
  'GET /api/v2/runs/:runId/substreams/:roomId': 'delegate',
  'GET /api/v2/runs/:runId/substreams/:roomId/messages': 'delegate',
  'GET /api/v2/runs/:runId/substreams/:roomId/members': 'delegate',
  'POST /api/v2/runs/:runId/substreams/:roomId/actions': 'delegate',
  'POST /api/v2/runs/:runId/substreams/:roomId/submissions': 'delegate',

  // ---- internal e2e seeding (MUN_E2E boot only) ----
  'POST /api/v1/e2e/runs/:runId/script-motions': 'internal_e2e',
  'POST /api/v1/e2e/runs/:runId/seed-draft-resolution': 'internal_e2e',
};
