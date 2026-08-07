import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { ProposedDocumentCommit } from '../../../../packages/application/src/document-service.js';
import { executeFencedSystemCommit } from '../../../../packages/application/src/fenced-commit.js';
import type { CommitEffects } from '../../../../packages/persistence/src/index.js';
import { SqliteWorkerLeaseRepository } from '../../../../packages/persistence/src/index.js';
import type { RouteContext } from './context.js';

export function registerE2eRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { guardOperator, IdParamsSchema } = ctx;

  // §Phase-6 e2e: seed an approved FROZEN draft resolution with sponsors
  // (roster positions 1-2). The e2e boot only — the route does not exist in
  // production boots (MUN_E2E is never set outside tests/e2e). Commits go
  // through a real fenced worker attempt, exactly like the engine.
  if (process.env.MUN_E2E === '1') {
    const e2eNow = (): string => new Date().toISOString();
    // §audit DOC-02 (§16): the e2e seed goes through the SAME reusable
    // fenced-commit primitive as every direct document commit — one fencing
    // protocol, no duplicated half-versions.
    const e2eCommit = (runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects): void => {
      executeFencedSystemCommit(app.store, new SqliteWorkerLeaseRepository(app.store.db), { runId, resolutionType: type, summary, events, effects, now: e2eNow() });
    };
    server.post('/api/v1/e2e/runs/:runId/script-motions',{schema:{params:IdParamsSchema,body:{type:'object',properties:{motions:{type:'object'}},required:['motions'],additionalProperties:false}}},async(request,reply)=>{
      const runId = (request.params as { runId: string }).runId;
      if (!guardOperator(request, reply, runId)) return;
      const body = request.body as { motions: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }> };
      return app.replaceMockScript(runId, body.motions);
    });
    server.post('/api/v1/e2e/runs/:runId/seed-draft-resolution',{schema:{params:IdParamsSchema}},async(request,reply)=>{
      const runId = (request.params as { runId: string }).runId;
      if (!guardOperator(request, reply, runId)) return;
      const chair = app.store.delegates(runId)[0];
      if (!chair) throw new Error('No delegates');
      const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Transparency and verification measures', topic: 'Transparency and verification measures', context: 'preparation' });
      e2eCommit(runId, 'document.created', 'document.created', created.events, created.effects);
      const documentId = created.effects.documentCreates?.[0]?.id;
      if (!documentId) throw new Error('No document id');
      for (const sponsor of [app.store.delegates(runId)[0], app.store.delegates(runId)[1]]) {
        if (!sponsor) continue;
        const role = app.documents.setRoles({ runId, documentId, delegateId: sponsor.id, role: 'sponsor', action: 'add' });
        e2eCommit(runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
      }
      const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0);
      if (!revision) throw new Error('No revision 0');
      const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
      e2eCommit(runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
      const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
      e2eCommit(runId, 'document.approved', 'document.approved', approved.events, approved.effects);
      return { documentId };
    });
  }
}
