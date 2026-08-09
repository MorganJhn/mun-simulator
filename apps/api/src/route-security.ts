/**
 * §9 route security classification (audit remediation).
 *
 * Every registered HTTP route MUST have an explicit class here; the
 * route-security matrix test walks the live Fastify route table and fails
 * when a route has no class or when an operator-class route accepts
 * anonymous requests. Keys use the normalized route pattern exactly as
 * Fastify prints it: `METHOD /path/:param`.
 *
 * Classes:
 * - public:       read-only public committee data (transcript, run metadata,
 *                 public stream/exports, view-scoped reads). Mock run
 *                 creation stays open (provider-backed creation is gated
 *                 inside the handler per SEC-01).
 * - delegate:     principal-aware routes where a delegate grant (or explicit
 *                 operator impersonation) is required to see/act; anonymous
 *                 public viewers still get the public projection.
 * - operator:     Chair/administrative: execution control, chair commands,
 *                 controllers, provider settings/probes, full state,
 *                 diagnostics/traces, private documents/notes, operator
 *                 exports, opportunity listings.
 * - internal_e2e: e2e seed/script routes (registered only under MUN_E2E).
 */
export type RouteSecurity = 'public' | 'delegate' | 'operator' | 'internal_e2e';

export const ROUTE_SECURITY: Record<string, RouteSecurity> = {
  // ---- health / settings / metadata (public) ----
  'GET /health': 'public',
  'GET /api/v1/settings': 'public',
  'GET /api/v1/scenarios': 'public',
  'GET /api/v1/scenarios/:scenarioId': 'operator',
  'POST /api/v1/scenarios': 'operator',
  'PUT /api/v1/scenarios/:scenarioId': 'operator',

  // ---- provider probes (operator) ----
  'POST /api/v1/provider-probe': 'operator',
  'POST /api/v1/providers/:providerId/probes': 'operator',
  'GET /api/v1/providers/probes': 'operator',

  // ---- run lifecycle ----
  'POST /api/v1/runs': 'public', // mock creation open; provider mode gated in-handler
  'GET /api/v1/runs': 'public',
  'GET /api/v1/runs/:runId': 'public',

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

  // ---- diagnostics / traces (operator via view amplification) ----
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

  // ---- public record / stream surfaces ----
  'GET /api/v1/runs/:runId/steps': 'public', // type-name summaries only
  'GET /api/v1/runs/:runId/events': 'public', // view-scoped: public events only
  'GET /api/v1/runs/:runId/transcript': 'public',
  'GET /api/v1/runs/:runId/delegates': 'public',
  'GET /api/v2/runs/:runId/stream': 'public',
  'GET /api/v2/runs/:runId/stream-updates': 'public',
  'GET /api/v2/runs/:runId/live': 'public',

  // ---- public document/presentation/motion reads (view-scoped) ----
  'GET /api/v2/runs/:runId/motions': 'public',
  'GET /api/v2/runs/:runId/motions/:motionId': 'public',
  'GET /api/v2/runs/:runId/documents': 'public',
  'GET /api/v2/runs/:runId/documents/:documentId': 'public',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions': 'public',
  'GET /api/v2/runs/:runId/documents/:documentId/revisions/:revision': 'public',
  'GET /api/v2/runs/:runId/sessions/:sessionId/questions': 'public',
  'GET /api/v2/runs/:runId/documents/:documentId/presentations': 'public',

  // ---- exports ----
  'POST /api/v1/runs/:runId/exports': 'operator', // operator export generation
  'GET /api/v1/runs/:runId/exports': 'public', // view-scoped: public exports only
  'GET /api/v1/runs/:runId/exports/*': 'operator',

  // ---- stream ticket (omniscient view only; mintable only with a secret) ----
  'POST /api/v1/runs/:runId/stream-ticket': 'operator',

  // ---- substreams (delegate grant amplification) ----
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
