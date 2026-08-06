import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../domain/src/canonical-json.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const SCHEMA_VERSION = 2;
/** §26: strip raw provider wire bodies — they may carry secrets and are not part of the audit record. */
const sanitizeMessage = (row: Record<string, unknown>): Record<string, unknown> => {
  const { raw_request_json, raw_response_json, ...clean } = row;
  return clean;
};
/**
 * §17: snapshot-consistent atomic exports.
 *
 * §17.1 Every export record is generated inside ONE read transaction, so the
 * export reflects a single committed database state even if a step commits
 * mid-export (WAL pins the read snapshot).
 * §17.2 Files are written to <export-root>/.tmp/<export-id>, verified against
 * the manifest, then atomically renamed to the final directory; a crash never
 * leaves a final partial export.
 * §17.3 The export embeds the full scenario snapshot content plus its sources.
 * §17.4 A unique export id per operation; export rows are never replaced.
 * §17.5 The export timestamp is the actual creation time.
 */
export function createExports(store: HarnessDatabase, runId: string, root: string): { directory: string; files: string[] } {
  const exportId = `exp_${randomUUID().replaceAll('-', '')}`;
  const run = store.getRun(runId); if (!run) throw new Error('Run not found');
  const exportRoot = resolve(root);
  const runDir = resolve(exportRoot, runId);
  if (relative(resolve(exportRoot), runDir).startsWith('..')) throw new Error('Unsafe export path');
  const directory = resolve(runDir, exportId);
  if (relative(runDir, directory).startsWith('..')) throw new Error('Unsafe export path');
  const timestamp = new Date().toISOString();
  // §17.1: one committed database state — every read inside one transaction.
  const { files, manifest } = store.transaction(() => {
    const events = store.events(runId);
    const publicEvents = events.filter((item) => item.visibility === 'public');
    const transcript = publicEvents.map((item) => `## ${item.type}\n\n${item.content}\n`).join('\n');
    const noAction = events.filter((item) => item.type.endsWith('.no_action')).length;
    const speeches = events.filter((item) => item.type === 'speech.delivered').length;
    const listenerBatches = events.filter((item) => item.type === 'listener_batch.completed').length;
    const failures = events.filter((item) => item.type.includes('failed') || item.type.includes('rejected')).length;
    const summary = `# Run summary\n\n- Run: ${run.id}\n- Status: ${run.status}\n- Phase: ${run.phase}\n- Steps: ${run.stepSeq}\n- Mode: ${run.mode}\n- Seed: ${run.seed}\n- Provider endpoint: ${run.config.provider.endpoint}\n- Model: ${run.config.provider.model}\n- Reasoning effort: ${run.config.provider.reasoningEffort}\n- Provider timeout: ${run.config.provider.timeoutSeconds} seconds\n- Opportunity timeout: ${run.config.provider.opportunityTimeoutSeconds} seconds\n- Provider concurrency: ${run.config.provider.concurrency}\n- Public events: ${publicEvents.length}\n- Speeches: ${speeches}\n- No-action outcomes: ${noAction}\n- Listener batches: ${listenerBatches}\n- Procedural failures: ${failures}\n- Integrity: ${store.integrity(runId).ok ? 'passed' : 'failed'}\n`;
    const snapshot = store.scenarioSnapshot(runId);
    const databaseSchemaVersion = store.schemaVersion();
    // §17.3: self-contained — the snapshot record carries the FULL content.
    const records: Array<{ type: string; data: unknown }> = [{ type: 'run', data: run }, { type: 'scenario_snapshot', data: snapshot }, { type: 'delegates', data: store.delegates(runId) }];
    // §remediation review: every entry carries an allowlisted COMPOUND
    // ordering whose final column is the unique `id` — a total order, so
    // repeated exports of the same database are byte-identical.
    const tableRecords: [string, string, readonly string[]][] = [
      ['step', 'resolution_steps', ['step_seq', 'id']], ['event', 'trace_events', ['event_seq', 'id']], ['state_snapshot', 'procedural_snapshots', ['step_seq']],
      // §remediation Part VII: legacy records are retained as-is...
      ['session', 'agent_sessions', ['generation', 'id']],
      ['motion', 'motions', ['created_step_seq', 'id']],
      // ...and the authoritative Phase 1-3 records ride alongside them.
      ['committee_session', 'committee_sessions', ['created_at', 'id']],
      ['motion_v2', 'motions_v2', ['created_step_seq', 'id']],
      ['committee_document', 'committee_documents', ['created_at', 'id']],
      ['committee_document_revision', 'committee_document_revisions', ['revision', 'id']],
      ['committee_document_operation', 'committee_document_operations', ['created_at', 'id']],
      ['committee_document_conflict', 'committee_document_conflicts', ['id']],
      ['committee_document_lock', 'committee_document_locks', ['locked_at_step_seq', 'id']],
      ['committee_document_role', 'committee_document_roles', ['created_at', 'document_id', 'delegate_id', 'role']],
      ['committee_document_comment', 'committee_document_comments', ['created_at', 'id']],
      ['invocation', 'invocations', ['created_at', 'id']], ['provider_message', 'provider_messages', ['message_order', 'id']], ['context_telemetry', 'context_telemetry', ['created_at', 'id']], ['tool_call', 'tool_calls', ['created_at', 'id']], ['research_revision', 'research_revisions', ['revision', 'id']], ['notebook_revision', 'notebook_revisions', ['revision', 'id']], ['source_access', 'source_accesses', ['created_at', 'id']], ['ballot', 'ballots', ['created_step_seq', 'id']], ['random_draw', 'random_draws', ['step_seq', 'id']], ['step_attempt', 'step_attempts', ['intended_step_seq', 'id']], ['activity', 'activities', ['started_stream_seq', 'id']], ['activity_trace_node', 'activity_trace_nodes', ['ordinal', 'id']], ['runtime_event', 'runtime_events', ['stream_seq', 'id']], ['stream_moment', 'stream_moments', ['last_stream_seq', 'id']], ['run_control', 'run_control', ['run_id']]];
    const attempts = store.tableRows(runId, 'step_attempts', ['intended_step_seq', 'id']) as Array<Record<string, unknown>>;
    const committedAttempts = new Set(attempts.filter((row) => row.status === 'committed').map((row) => String(row.id)));
    const activities = store.tableRows(runId, 'activities', ['started_stream_seq', 'id']) as Array<Record<string, unknown>>;
    const activityAuthoritative = new Map<string, boolean>();
    for (const row of activities) activityAuthoritative.set(String(row.id), typeof row.step_attempt_id === 'string' && committedAttempts.has(String(row.step_attempt_id)));
    const authoritativeFor = (type: string, row: Record<string, unknown>): boolean => {
      if (type === 'step_attempt') return row.status === 'committed';
      if (type === 'activity') return activityAuthoritative.get(String(row.id)) ?? false;
      if (type === 'activity_trace_node') return activityAuthoritative.get(String(row.activity_id)) ?? false;
      if (type === 'runtime_event') return row.authority === 'authoritative';
      if (type === 'invocation') return row.status === 'committed';
      if (typeof row.record_state === 'string') return row.record_state === 'committed';
      return true;
    };
    for (const [type, table, order] of tableRecords) {
      const rows = store.tableRows(runId, table, order);
      for (const raw of rows) {
        const row = type === 'provider_message' ? sanitizeMessage(raw as Record<string, unknown>) : raw as Record<string, unknown>;
        records.push({ type, data: { ...row, authoritative: authoritativeFor(type, row) } });
      }
    }
    // §17.3: the embedded source documents (content-addressed by hash).
    for (const source of store.sourceDocuments(snapshot.id)) records.push({ type: 'source_document', data: source });
    const voteRows = store.votesForRun(runId);
    for (const row of voteRows) records.push({ type: 'vote', data: row });
    const trace = records.map((record, index) => canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: record.type, ordinal: index + 1, data: record.data })).join('\n') + '\n';
    const files = new Map<string, string>([['trace.jsonl', trace], ['transcript.md', transcript], ['run-summary.md', summary]]);
    for (const delegate of store.delegates(runId)) {
      const research = store.readMemory('research', runId, delegate.id);
      const notes = store.readMemory('notebook', runId, delegate.id);
      const messages = (store.db.prepare('SELECT provider_messages.* FROM provider_messages JOIN invocations ON invocations.id=provider_messages.invocation_id WHERE provider_messages.run_id=? AND invocations.delegate_id=? ORDER BY provider_messages.created_at,message_order').all(runId, delegate.id) as Array<Record<string, unknown>>).map(sanitizeMessage);
      files.set(`delegates/${delegate.id}/research-bank.md`, `<!-- delegate: ${delegate.country}; revision: ${research.revision}; code-points: ${research.codePoints} -->\n${research.content}\n`);
      files.set(`delegates/${delegate.id}/conference-notebook.md`, `<!-- delegate: ${delegate.country}; revision: ${notes.revision}; code-points: ${notes.codePoints} -->\n${notes.content}\n`);
      files.set(`delegates/${delegate.id}/session-trace.jsonl`, messages.map((message, index) => canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: 'provider_message', ordinal: index + 1, data: message })).join('\n') + (messages.length ? '\n' : ''));
    }
    const manifest = { schema_version: SCHEMA_VERSION, run_id: runId, scenario_snapshot_hash: snapshot.hash, database_schema_version: databaseSchemaVersion, files: [...files.entries()].map(([path, content]) => ({ path, sha256: hash(content), bytes: Buffer.byteLength(content) })) };
    files.set('manifest.json', canonicalJson(manifest) + '\n');
    return { files, manifest };
  });
  // §17.2: stage under .tmp/<export-id>, verify, then atomically rename.
  const stage = resolve(exportRoot, '.tmp', exportId);
  mkdirSync(stage, { recursive: true });
  try {
    for (const [relative, content] of files) {
      const target = join(stage, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { encoding: 'utf8' });
    }
    // §17.2.3: verify every staged file against the manifest before publishing.
    for (const entry of manifest.files) {
      const target = join(stage, entry.path);
      if (!existsSync(target) || hash(readFileSync(target, 'utf8')) !== entry.sha256) throw new Error(`Export staging verification failed for ${entry.path}`);
    }
    // The final directory's parent (run dir) may not exist yet; the rename
    // itself stays atomic — the destination is created in one step.
    mkdirSync(dirname(directory), { recursive: true });
    renameSync(stage, directory);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  // §17.4/§17.5: distinct metadata rows with the actual creation timestamp.
  store.recordExport(runId, exportId, files, timestamp);
  return { directory, files: [...files.keys()] };
}
