import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { RouteContext } from './context.js';

export function registerRollCallRoutes(server: FastifyInstance, app: HarnessApplication, _ctx: RouteContext) {
  const RollCallParamsSchema = { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false };
  const ResponsesBodySchema = { type: 'object', properties: { attendance_type_id: { type: 'string', minLength: 1 }, delegate_id: { type: 'string' } }, required: ['attendance_type_id'], additionalProperties: false };

  server.get('/api/v1/runs/:runId/roll-call', { config: { securityClass: 'delegate' }, schema: { params: RollCallParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const branch = app.store.timelines.activeBranch(runId);
    const instanceId = branch ? (app.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    return app.rollCall.overview(runId, instanceId);
  });

  server.post('/api/v1/runs/:runId/roll-call/responses', { config: { securityClass: 'delegate' }, schema: { params: RollCallParamsSchema, body: ResponsesBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { attendance_type_id: string; delegate_id?: string };
    const headers = request.headers as Record<string, unknown>;
    // resolve represented delegate if operator impersonating, fallback to body delegate_id or auth principal
    const resolved = _ctx.representedDelegate(request as unknown as { id: string; headers: Record<string, unknown> }, runId);
    const delegateId = resolved ?? body.delegate_id ?? null;
    if (!delegateId) throw Object.assign(new Error('Delegate is required'), { status: 400 });
    app.rollCall.submit(runId, delegateId, body.attendance_type_id);
    return { ok: true };
  });

  server.post('/api/v1/runs/:runId/roll-call/close', { config: { securityClass: 'operator' }, schema: { params: RollCallParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const branch = app.store.timelines.activeBranch(runId);
    const instanceId = branch ? (app.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    const run = app.store.getRun(runId);
    const stepId = `${runId}_step_${String((run?.stepSeq ?? 0) + 1).padStart(6, '0')}`;
    app.rollCall.close(runId, instanceId, stepId);
    return { ok: true };
  });
}
