import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { RouteContext } from './context.js';

export function registerGslRoutes(server: FastifyInstance, app: HarnessApplication, _ctx: RouteContext) {
  const ParamsSchema = { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false };
  const RequestBodySchema = { type: 'object', properties: { delegate_id: { type: 'string' } }, additionalProperties: false };
  const ApproveBodySchema = { type: 'object', properties: { delegate_id: { type: 'string' }, position: { type: 'integer', minimum: 1 }, delegateId: { type: 'string' } }, additionalProperties: false };
  const RecognizeBodySchema = { type: 'object', properties: { delegate_id: { type: 'string' }, delegateId: { type: 'string' } }, additionalProperties: false };

  server.get('/api/v1/runs/:runId/gsl', { config: { securityClass: 'delegate' }, schema: { params: ParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const query = request.query as { sessionInstanceId?: string } | undefined;
    let instanceId: string | null = null;
    if (query?.sessionInstanceId) instanceId = String(query.sessionInstanceId);
    else {
      const branch = app.store.timelines.activeBranch(runId);
      instanceId = branch ? (app.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? '') : '';
      if (!instanceId) return null;
    }
    if (!instanceId) return null;
    return app.gsl.overview(runId, instanceId);
  });

  server.post('/api/v1/runs/:runId/gsl/request', { config: { securityClass: 'delegate' }, schema: { params: ParamsSchema, body: RequestBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { delegate_id?: string; delegateId?: string };
    const resolved = _ctx.representedDelegate(request as unknown as { id: string; headers: Record<string, unknown> }, runId);
    const delegateId = resolved ?? body.delegate_id ?? body.delegateId ?? null;
    if (!delegateId) throw Object.assign(new Error('Delegate is required'), { status: 400 });
    return { id: app.gsl.request(runId, delegateId) };
  });

  server.post('/api/v1/runs/:runId/gsl/cancel', { config: { securityClass: 'delegate' }, schema: { params: ParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const resolved = _ctx.representedDelegate(request as unknown as { id: string; headers: Record<string, unknown> }, runId);
    if (!resolved) throw Object.assign(new Error('Delegate is required'), { status: 400 });
    const branch = app.store.timelines.activeBranch(runId);
    const instance = branch ? app.store.timelines.activeScheduledSession(runId, branch.id) : undefined;
    if (instance) {
      const q = app.store.gsl.getQueue(runId, instance.id) as unknown as { id: string } | undefined;
      if (q) app.store.db.prepare("UPDATE gsl_entries SET status='removed' WHERE queue_id=? AND delegate_id=?").run(q.id, resolved);
    }
    return { ok: true };
  });

  server.post('/api/v1/runs/:runId/gsl/approve', { config: { securityClass: 'operator' }, schema: { params: ParamsSchema, body: ApproveBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { delegate_id?: string; delegateId?: string; position?: number };
    const delegateId = String(body.delegate_id ?? body.delegateId ?? '');
    if (!delegateId) throw Object.assign(new Error('delegate_id required'), { status: 400 });
    const branch = app.store.timelines.activeBranch(runId);
    const instance = branch ? app.store.timelines.activeScheduledSession(runId, branch.id) : undefined;
    if (!instance) throw new Error('No GSL queue');
    const q = app.store.gsl.getQueue(runId, instance.id) as unknown as { id: string } | undefined;
    if (!q) throw new Error('No GSL queue');
    const entries = app.store.gsl.listEntries(q.id) as Array<{ id: string; delegate_id: string; status: string; position: number | null }>;
    const entry = entries.find((e) => e.delegate_id === delegateId);
    if (!entry) throw new Error('GSL entry not found');
    const pos = body.position ?? (Math.max(0, ...entries.filter((e) => e.status === 'approved').map((e) => e.position ?? 0)) + 1);
    app.store.gsl.approve(entry.id, pos, `${runId}_step_${String((app.store.getRun(runId)?.stepSeq ?? 0) + 1).padStart(6, '0')}`);
    return { ok: true, position: pos };
  });

  server.post('/api/v1/runs/:runId/gsl/remove', { config: { securityClass: 'operator' }, schema: { params: ParamsSchema, body: RequestBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { delegate_id?: string; delegateId?: string };
    const delegateId = String(body.delegate_id ?? body.delegateId ?? '');
    const branch = app.store.timelines.activeBranch(runId);
    const instance = branch ? app.store.timelines.activeScheduledSession(runId, branch.id) : undefined;
    if (instance) {
      const q = app.store.gsl.getQueue(runId, instance.id) as unknown as { id: string } | undefined;
      if (q) app.store.db.prepare("UPDATE gsl_entries SET status='removed' WHERE queue_id=? AND delegate_id=?").run(q.id, delegateId);
    }
    return { ok: true };
  });

  server.post('/api/v1/runs/:runId/gsl/recognize', { config: { securityClass: 'operator' }, schema: { params: ParamsSchema, body: RecognizeBodySchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { delegate_id?: string; delegateId?: string };
    const delegateId = String(body.delegate_id ?? body.delegateId ?? '');
    return { ok: true, recognized: delegateId };
  });

  server.post('/api/v1/runs/:runId/gsl/speech', { config: { securityClass: 'delegate' }, schema: { params: ParamsSchema, body: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false } } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const body = request.body as { text: string };
    const resolved = _ctx.representedDelegate(request as unknown as { id: string; headers: Record<string, unknown> }, runId);
    if (!resolved) throw Object.assign(new Error('Delegate required'), { status: 400 });
    const branch = app.store.timelines.activeBranch(runId);
    const instance = branch ? app.store.timelines.activeScheduledSession(runId, branch.id) : undefined;
    if (instance) {
      const q = app.store.gsl.getQueue(runId, instance.id) as unknown as { id: string } | undefined;
      if (q) {
        const entries = app.store.gsl.listEntries(q.id) as Array<{ id: string; delegate_id: string; status: string }>;
        const entry = entries.find((e) => e.delegate_id === resolved && e.status === 'approved');
        if (entry) app.store.gsl.setSpoken(entry.id, `${runId}_step_${String((app.store.getRun(runId)?.stepSeq ?? 0) + 1).padStart(6, '0')}`);
      }
    }
    return { ok: true, text: body.text };
  });

  server.post('/api/v1/runs/:runId/gsl/close', { config: { securityClass: 'operator' }, schema: { params: ParamsSchema } }, async (request) => {
    const { runId } = request.params as { runId: string };
    const branch = app.store.timelines.activeBranch(runId);
    const instance = branch ? app.store.timelines.activeScheduledSession(runId, branch.id) : undefined;
    if (instance) {
      const q = app.store.gsl.getQueue(runId, instance.id) as unknown as { id: string } | undefined;
      if (q) app.store.db.prepare("UPDATE gsl_queues SET status='closed' WHERE id=?").run(q.id);
    }
    return { ok: true };
  });
}
