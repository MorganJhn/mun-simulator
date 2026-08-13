/**
 * §remediation 12: public exports are allowlisted — a mixed-privacy run
 * exports only public committee facts. Private records, per-delegate
 * files, principal identities, invite-only room material, and provider
 * traces never appear in public files, and repeated public exports are
 * byte-identical.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

const PRINCIPAL = 'principal-secret-42';
const WORKING_PAPER_MARKER = 'PRIVATE-WORKING-PAPER-MARKER';
const POSITION_PAPER_MARKER = 'PRIVATE-POSITION-PAPER-MARKER';
const NOTE_MARKER = 'PRIVATE-DIRECT-NOTE-MARKER';
const RESEARCH_MARKER = 'PRIVATE-RESEARCH-BANK-MARKER';
const NOTEBOOK_MARKER = 'PRIVATE-CONFERENCE-NOTEBOOK-MARKER';
const SUBMISSION_MARKER = 'PRIVATE-HUMAN-SUBMISSION-MARKER';

/** Records a public export must never contain. */
const FORBIDDEN_RECORD_TYPES = new Set([
  'provider_message', 'invocation', 'tool_call', 'context_telemetry',
  'research_revision', 'notebook_revision', 'activity', 'activity_trace_node',
  'step_attempt', 'runtime_event', 'state_snapshot', 'step', 'session',
  'source_access', 'stream_moment', 'run_control', 'deliberation_room',
  'deliberation_room_membership', 'delegate_room_presence',
  'deliberation_room_message', 'deliberation_room_cycle_budget',
  'room_participant_runtime', 'room_scheduler_decision', 'room_wake',
  'delegate_action_opportunity', 'delegate_action_submission',
  'delegate_suggestion', 'delegate_control_assignment', 'delegate_message',
  'delegate_message_delivery', 'committee_document_operation',
  'committee_document_conflict', 'committee_document_lock',
]);

function walkFiles(dir: string): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) { stack.push(full); continue; }
      out.push({ path: full.slice(dir.length + 1), content: readFileSync(full, 'utf8') });
    }
  }
  return out;
}

describe('public export allowlist (§12)', () => {
  it('a mixed-privacy run exports only public committee facts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-privacy-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
    const scripting: Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        index + 1,
        { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
      ]),
    );
    const run = await app.createRun({ scenarioId: 'substream-2024', seed: 'privacy-mix', mode: 'mock', mockProfile: 'happy_path', mockScripting: { motionByRosterPosition: scripting } });
    const runId = run.id;
    // Run the full substream: public events, rooms (open / request_to_join /
    // invite_only), room messages, provider messages, research/notebook.
    let done = await app.runToPause(runId);
    let guard = 0;
    while (done.status !== 'completed') {
      done = await app.runToPause(runId);
      if (++guard > 1200) throw new Error('run did not complete');
    }
    const delegates = store.delegates(runId);
    const first = delegates[0]!;

    // Private working paper (committee scope) + position paper (private).
    // The private markers live in DOCUMENT CONTENT (never in events); the
    // creation event itself carries only a neutral title.
    const wp = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'working_paper', title: 'Private working paper', topic: 'Private working paper', context: 'preparation' });
    app.commitDocumentProposal(runId, 'document.created', 'document.created', wp.events, wp.effects);
    const wpId = wp.effects.documentCreates![0]!.id;
    expect(app.documents.get(runId, wpId)!.visibilityScope).not.toBe('public');
    // Embed the private marker in the revision content (public events never
    // carry clause content).
    store.db.prepare('UPDATE committee_document_revisions SET content_json=? WHERE document_id=? AND revision=0').run(JSON.stringify({ title: 'Private working paper', topic: 'Private working paper', preambulatoryClauses: [], operativeClauses: [{ id: 'cl_private', kind: 'operative', orderKey: '1', text: WORKING_PAPER_MARKER, revision: 0, subclauses: [] }] }), wpId);
    const pp = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'position_paper', title: POSITION_PAPER_MARKER, topic: POSITION_PAPER_MARKER, context: 'preparation' });
    app.commitDocumentProposal(runId, 'document.created', 'document.created', pp.events, pp.effects);
    expect(app.documents.get(runId, pp.effects.documentCreates![0]!.id)!.visibilityScope).toBe('private');
    // Public draft resolution.
    const dr = app.documents.createDocument({ runId, delegateId: first.id, documentType: 'draft_resolution', title: 'Public verification resolution', topic: 'Public verification resolution', context: 'preparation' });
    app.commitDocumentProposal(runId, 'document.created', 'document.created', dr.events, dr.effects);
    expect(app.documents.get(runId, dr.effects.documentCreates![0]!.id)!.visibilityScope).toBe('public');

    // Direct note with a principal (committed_step_id must reference a real step).
    const committedStepId = store.latestCommittedStepId(runId);
    store.insertDelegateMessage({
      id: 'msg_private_1', runId, contextKind: 'direct', contextId: null,
      senderDelegateId: first.id, recipientKind: 'delegate', recipientJson: JSON.stringify([delegates[1]!.id]),
      subject: 'confidential', text: NOTE_MARKER, textHash: createHash('sha256').update(NOTE_MARKER).digest('hex'),
      authorControllerType: 'human', authorPrincipalId: PRINCIPAL, authorInvocationId: null, authorCommandId: null,
      branchId: store.getRun(runId)!.activeBranchId!, branchStepSeq: store.getRun(runId)!.stepSeq,
      committedStepId: committedStepId!,
    });
    // Research bank + conference notebook markers.
    store.saveMemory('research', runId, first.id, RESEARCH_MARKER, RESEARCH_MARKER.length, 999);
    store.saveMemory('notebook', runId, first.id, NOTEBOOK_MARKER, NOTEBOOK_MARKER.length, 999);
    // Human submission carrying a principal identity.
    store.insertDelegateActionSubmission({
      id: 'sub_private_1', runId, opportunityId: 'opp_private_1', delegateId: first.id, actionType: 'raise_motion',
      payloadJson: JSON.stringify({ motion_type: 'moderated_caucus', note: SUBMISSION_MARKER }),
      payloadHash: createHash('sha256').update(SUBMISSION_MARKER).digest('hex'),
      expectedStepSeq: 1, expectedPhase: 'motion_window', expectedSessionId: null, expectedOpportunityRevision: 0, expectedContextVersion: 1,
      principalId: PRINCIPAL, commandId: 'cmd_private_1', status: 'validated',
    });

    // Invite-only room id (the mock's bloc room).
    const inviteOnly = store.db.prepare("SELECT id FROM deliberation_rooms WHERE run_id=? AND access='invite_only'").get(runId) as { id: string } | undefined;
    expect(inviteOnly).toBeDefined();
    const inviteOnlyId = inviteOnly!.id;

    // PUBLIC export.
    const pub1 = app.createExports(runId, join(root, 'exports'), 'public');
    const publicFiles = walkFiles(pub1.directory);
    const publicText = publicFiles.map((file) => file.content).join('\n');

    // (a) Forbidden record types absent from trace.jsonl.
    const trace = publicFiles.find((file) => file.path === 'trace.jsonl')!.content;
    const types = trace.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { record_type: string }).record_type);
    for (const type of types) {
      expect(FORBIDDEN_RECORD_TYPES.has(type)).toBe(false);
    }
    // Events are public-visibility only.
    for (const line of trace.split('\n').filter(Boolean)) {
      const record = JSON.parse(line) as { record_type: string; data: { visibility?: string } };
      if (record.record_type === 'event') expect(record.data.visibility).toBe('public');
    }

    // (b) No per-delegate files.
    expect(publicFiles.some((file) => file.path.startsWith('delegates/'))).toBe(false);
    // (c) No principal identity anywhere.
    expect(publicText).not.toContain(PRINCIPAL);
    expect(publicText).not.toContain('principal_id');
    expect(publicText).not.toContain('principalId');
    // (d) No private markers anywhere.
    for (const marker of [WORKING_PAPER_MARKER, POSITION_PAPER_MARKER, NOTE_MARKER, RESEARCH_MARKER, NOTEBOOK_MARKER, SUBMISSION_MARKER]) {
      expect(publicText).not.toContain(marker);
    }
    // (e) No invite-only room id anywhere.
    expect(publicText).not.toContain(inviteOnlyId);
    // §corrective S5 (§7.4): public participation_window records carry ONLY
    // the safe lifecycle fields — never the execution context, the
    // terminal-tool opportunity identity, the internal revision, or the
    // principal-specific responder set.
    const participationRecords = trace.split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { record_type: string; data: Record<string, unknown> })
      .filter((record) => record.record_type === 'participation_window');
    expect(participationRecords.length).toBeGreaterThan(0);
    for (const record of participationRecords) {
      expect(record.data).not.toHaveProperty('context_json');
      expect(record.data).not.toHaveProperty('tool_opportunity_id');
      expect(record.data).not.toHaveProperty('required_delegate_ids');
      expect(record.data).not.toHaveProperty('revision');
      expect(record.data).not.toHaveProperty('context_version');
      for (const key of ['id', 'kind', 'phase', 'settlement_policy', 'status', 'opened_step_id', 'closed_step_id']) {
        expect(record.data).toHaveProperty(key);
      }
    }
    // (f) Manifest hashes verify file-for-file.
    const manifest = JSON.parse(publicFiles.find((file) => file.path === 'manifest.json')!.content) as { files: Array<{ path: string; sha256: string }> };
    for (const entry of manifest.files) {
      const file = publicFiles.find((item) => item.path === entry.path)!;
      expect(createHash('sha256').update(file.content).digest('hex')).toBe(entry.sha256);
    }
    // (g) Repeated public exports are byte-identical.
    const pub2 = app.createExports(runId, join(root, 'exports'), 'public');
    const second = walkFiles(pub2.directory);
    const byPath = new Map(second.map((file) => [file.path, file.content]));
    expect(byPath.size).toBe(publicFiles.length);
    for (const file of publicFiles) {
      expect(byPath.get(file.path)).toBe(file.content);
    }

    // The operator audit export DOES contain the markers (proving the
    // fixture created them and the public filter is what removed them).
    const audit = app.createExports(runId, join(root, 'exports'), 'operator_audit');
    const auditFiles = walkFiles(audit.directory);
    const auditText = auditFiles.map((file) => file.content).join('\n');
    for (const marker of [WORKING_PAPER_MARKER, POSITION_PAPER_MARKER, NOTE_MARKER, RESEARCH_MARKER, NOTEBOOK_MARKER, SUBMISSION_MARKER, PRINCIPAL]) {
      expect(auditText).toContain(marker);
    }
    expect(auditFiles.some((file) => file.path.startsWith('delegates/'))).toBe(true);
    // §corrective S5: the operator audit export KEEPS the window execution
    // context (the public filter is what strips it).
    const auditTrace = auditFiles.find((file) => file.path === 'trace.jsonl')!.content;
    const auditParticipation = auditTrace.split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { record_type: string; data: Record<string, unknown> })
      .filter((record) => record.record_type === 'participation_window');
    expect(auditParticipation.some((record) => record.data.context_json !== undefined && String(record.data.context_json) !== '{}')).toBe(true);

    store.close();
  });
});
