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
export type RouteSecurity = 'public' | 'delegate' | 'operator' | 'internal_e2e';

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
  // §14: the spectator mode is removed — every record surface is
  // operator-class (the public_record class and its routes are gone).
  'GET /api/v1/runs/:runId/transcript': 'operator',
  'GET /api/v1/runs/:runId/delegates': 'operator',
  'GET /api/v2/runs/:runId/stream': 'operator',
  'GET /api/v2/runs/:runId/stream-updates': 'operator',
  'GET /api/v2/runs/:runId/live': 'operator',
  'GET /api/v1/runs/:runId/steps': 'operator',
  'GET /api/v1/runs/:runId/events': 'operator',

  // ---- document/motion reads ----
  // §14: motions/documents are operator-class (the spectator projection is
  // removed); presentations/questions were already operator-class.
  'GET /api/v2/runs/:runId/motions': 'operator',
  'GET /api/v2/runs/:runId/motions/:motionId': 'operator',
  'GET /api/v2/runs/:runId/documents': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions/:revision': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId/contributions': 'operator',
  'GET /api/v2/runs/:runId/sessions/:sessionId/questions': 'operator',
  'GET /api/v2/runs/:runId/documents/:documentId/presentations': 'operator',

  // ---- exports ----
  // §14: generation, listing, and downloads are operator-only (the
  // spectator export audience is removed).
  'POST /api/v1/runs/:runId/exports': 'operator',
  'GET /api/v1/runs/:runId/exports': 'operator',
  'GET /api/v1/runs/:runId/exports/*': 'operator',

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
