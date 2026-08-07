import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalJson } from '../../domain/src/canonical-json.js';
import { EXPORT_TABLES, type ExportTableKey, type HarnessDatabase } from '../../persistence/src/index.js';

/** §remediation 12: audience policies replace the Phase-7 denylist.
 *
 * - public: an explicit allowlist of public committee facts (below);
 *   never any provider/private records, per-delegate files, principal
 *   identities, controller assignments, or participation submissions.
 * - operator_audit: the full forensic record (every table) minus raw
 *   provider wire bodies; includes the per-delegate private files.
 * - delegate_private: NOT implemented (§12.7 — omitted until correctly
 *   implemented); createExports rejects it rather than emitting a wrong
 *   audience.
 */
export type ExportAudience = 'public' | 'operator_audit' | 'delegate_private';

/** §12.3: the public allowlist — public committee facts only. Any table
 * not listed here stays out of public exports (provider messages,
 * invocations, tool calls, telemetry, attempts, activities, trace nodes,
 * runtime events, steps, snapshots, agent sessions, source accesses,
 * stream projections, run control, room internals, private documents and
 * their children, opportunities, submissions, suggestions, assignments,
 * direct notes and deliveries). */
const PUBLIC_EXPORT_TABLE_KEYS = new Set<ExportTableKey>([
  'traceEvents', // filtered to public visibility below
  'motions', // public motions
  'motionsV2', // public motions and rulings
  'committeeSessions', // session lifecycle facts
  'ballots', // public ballots
  'randomDraws', // deterministic draws to audit public procedure
  'chairCommands', // public Chair orders
  'participationWindows', // public participation lifecycle
  'draftResolutionQuestions', // public presentation question/answer facts
  // §12.4: public documents and parent-scoped children only (filtered below).
  'committeeDocuments',
  'committeeDocumentRevisions',
  'committeeDocumentOperations',
  'committeeDocumentComments',
  'committeeDocumentRoles',
  'committeeDocumentLocks',
  'committeeDocumentConflicts',
  'documentWorkspaceLinks',
]);

/** §12.4: document child tables whose rows are only public when their
 * parent document is public under the authoritative visibility model. */
const DOCUMENT_CHILD_TABLE_KEYS = new Set<ExportTableKey>([
  'committeeDocumentRevisions',
  'committeeDocumentOperations',
  'committeeDocumentComments',
  'committeeDocumentRoles',
  'committeeDocumentLocks',
  'committeeDocumentConflicts',
  'documentWorkspaceLinks',
]);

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
 *
 * §audit PERF-17: the JSONL trace streams record-by-record to the staged
 * file with incremental hashing (never one in-memory mega-string), hashes
 * are computed while writing (no post-write reread), the deep integrity
 * check is skipped unless explicitly requested (fast health instead), and
 * authoritativeness maps are built only for audiences that export the
 * attempt/activity families.
 */
export function createExports(
  store: HarnessDatabase,
  runId: string,
  root: string,
  audience: ExportAudience = 'operator_audit',
  options?: { deepIntegrity?: boolean },
): { directory: string; files: string[] } {
  const exportId = `exp_${randomUUID().replaceAll('-', '')}`;
  if (audience === 'delegate_private') throw new Error('delegate_private exports are not implemented (§remediation 12.7).');
  const run = store.getRun(runId); if (!run) throw new Error('Run not found');
  const exportRoot = resolve(root);
  const runDir = resolve(exportRoot, runId);
  if (relative(resolve(exportRoot), runDir).startsWith('..')) throw new Error('Unsafe export path');
  const directory = resolve(runDir, exportId);
  if (relative(runDir, directory).startsWith('..')) throw new Error('Unsafe export path');
  const timestamp = new Date().toISOString();
  // §17.1: one committed database state — every read inside one transaction.
  const { records, transcript, summary, manifestBase, delegateTraceFiles } = store.transaction(() => {
    // §audit PERF-17: transcript/counters come from targeted queries — the
    // full event history is never materialized for three summary numbers.
    const publicLines = store.publicEventLines(runId);
    const transcript = publicLines.map((item) => `## ${item.type}\n\n${item.content}\n`).join('\n');
    const summaryCounts = store.eventSummary(runId);
    const noAction = summaryCounts.noAction;
    const speeches = summaryCounts.speeches;
    const listenerBatches = summaryCounts.listenerBatches;
    const failures = summaryCounts.failures;
    // §12.3: public run metadata is sanitized — provider configuration is
    // operational detail, not a public committee fact.
    const providerBlock = audience === 'public'
      ? ''
      : `- Provider endpoint: ${run.config.provider.endpoint}\n- Model: ${run.config.provider.model}\n- Reasoning effort: ${run.config.provider.reasoningEffort}\n- Provider timeout: ${run.config.provider.timeoutSeconds} seconds\n- Opportunity timeout: ${run.config.provider.opportunityTimeoutSeconds} seconds\n- Provider concurrency: ${run.config.provider.concurrency}\n`;
    // §audit PERF-17: deep integrity is explicit-only; the summary uses the
    // cheap per-run health by default.
    const integrityOk = options?.deepIntegrity === true ? store.integrity(runId).ok : store.fastHealth(runId).ok;
    const summary = `# Run summary\n\n- Run: ${run.id}\n- Status: ${run.status}\n- Phase: ${run.phase}\n- Steps: ${run.stepSeq}\n- Mode: ${run.mode}\n- Seed: ${run.seed}\n${providerBlock}- Public events: ${publicLines.length}\n- Speeches: ${speeches}\n- No-action outcomes: ${noAction}\n- Listener batches: ${listenerBatches}\n- Procedural failures: ${failures}\n- Integrity: ${integrityOk ? 'passed' : 'failed'}\n`;
    const snapshot = store.scenarioSnapshot(runId);
    const databaseSchemaVersion = store.schemaVersion();
    // §17.3: self-contained — the snapshot record carries the FULL content.
    // §12.3: the public run record is sanitized (provider config stripped —
    // operational detail, never a public committee fact).
    const runRecord = audience === 'public' && run.config
      ? { ...run, config: { scenarioId: run.config.scenarioId, seed: run.config.seed, mode: run.config.mode, mockProfile: run.config.mockProfile, rosterSize: run.config.rosterSize, limits: run.config.limits, mockScripting: run.config.mockScripting } }
      : run;
    const records: Array<{ type: string; data: unknown }> = [{ type: 'run', data: runRecord }, { type: 'scenario_snapshot', data: snapshot }, { type: 'delegates', data: store.delegates(runId) }];
    // §remediation 12: the table set is audience-driven. operator_audit
    // gets the full registry; public gets the explicit allowlist.
    const exportKeys = (Object.keys(EXPORT_TABLES) as ExportTableKey[]).filter((key) => audience !== 'public' || PUBLIC_EXPORT_TABLE_KEYS.has(key));
    // §12.4: parent-scoped document filtering — resolve the public document
    // set once, then keep only children whose parent is public.
    const publicDocumentIds = new Set<string>();
    if (audience === 'public') {
      for (const row of store.tableRows(runId, 'committeeDocuments') as Array<Record<string, unknown>>) {
        if (row.visibility_scope === 'public') publicDocumentIds.add(String(row.id));
      }
    }
    // §audit PERF-17: authoritativeness maps only when the audience exports
    // the attempt/activity families (operator_audit); public exports never
    // compute what they never emit.
    let activityAuthoritative: Map<string, boolean> | undefined;
    if (audience !== 'public') {
      const attempts = store.tableRows(runId, 'stepAttempts') as Array<Record<string, unknown>>;
      const committedAttempts = new Set(attempts.filter((row) => row.status === 'committed').map((row) => String(row.id)));
      const activities = store.tableRows(runId, 'activities') as Array<Record<string, unknown>>;
      activityAuthoritative = new Map<string, boolean>();
      for (const row of activities) activityAuthoritative.set(String(row.id), typeof row.step_attempt_id === 'string' && committedAttempts.has(String(row.step_attempt_id)));
    }
    const authoritativeFor = (type: string, row: Record<string, unknown>): boolean => {
      if (type === 'step_attempt') return row.status === 'committed';
      if (type === 'activity') return activityAuthoritative?.get(String(row.id)) ?? false;
      if (type === 'activity_trace_node') return activityAuthoritative?.get(String(row.activity_id)) ?? false;
      if (type === 'runtime_event') return row.authority === 'authoritative';
      if (type === 'invocation') return row.status === 'committed';
      // §Step 4A §14: committed = authoritative for every record_state
      // carrier (room tables, document operations). Room lifecycle tables
      // without record_state are written only inside a committed step.
      if (typeof row.record_state === 'string') return row.record_state === 'committed';
      return true;
    };
    for (const key of exportKeys) {
      const descriptor = EXPORT_TABLES[key];
      const rows = store.tableRows(runId, key);
      for (const raw of rows) {
        if (audience === 'public') {
          const row = raw as Record<string, unknown>;
          // Public events only; no delegate_private/system traces.
          if (key === 'traceEvents' && row.visibility !== 'public') continue;
          // Public documents only (§12.4 parent-scoped children).
          if (key === 'committeeDocuments' && row.visibility_scope !== 'public') continue;
          if (DOCUMENT_CHILD_TABLE_KEYS.has(key) && !publicDocumentIds.has(String(row.document_id))) continue;
        }
        const row = descriptor.recordType === 'provider_message' ? sanitizeMessage(raw as Record<string, unknown>) : raw as Record<string, unknown>;
        // §12.3: public session lifecycle facts never carry the internal
        // session state blob (room ids, pending floors, fairness counters).
        if (audience === 'public' && descriptor.recordType === 'committee_session') {
          delete row.config_json;
          delete row.final_state_json;
        }
        records.push({ type: descriptor.recordType, data: { ...row, authoritative: authoritativeFor(descriptor.recordType, row) } });
      }
    }
    // §17.3: the embedded source documents (content-addressed by hash).
    for (const source of store.sourceDocuments(snapshot.id)) records.push({ type: 'source_document', data: source });
    const voteRows = store.votesForRun(runId);
    for (const row of voteRows) records.push({ type: 'vote', data: row });
    // §audit PERF-17: per-delegate session traces are collected as ordered
    // line arrays here; they stream out below with the rest of the record.
    const delegateTraceFiles = new Map<string, Array<Record<string, unknown>>>();
    if (audience === 'operator_audit') {
      for (const delegate of store.delegates(runId)) {
        delegateTraceFiles.set(delegate.id, (store.db.prepare('SELECT provider_messages.* FROM provider_messages JOIN invocations ON invocations.id=provider_messages.invocation_id WHERE provider_messages.run_id=? AND invocations.delegate_id=? ORDER BY provider_messages.created_at,message_order,id').all(runId, delegate.id) as Array<Record<string, unknown>>));
      }
    }
    return { records, transcript, summary, manifestBase: { scenarioHash: snapshot.hash, databaseSchemaVersion }, delegateTraceFiles };
  });
  // §17.2: stage under .tmp/<export-id>, verify, then atomically rename.
  const stage = resolve(exportRoot, '.tmp', exportId);
  mkdirSync(stage, { recursive: true });
  const fileHashes = new Map<string, string>();
  try {
    // §audit PERF-17: JSONL streams record-by-record with an incremental
    // hash — the full trace never exists as one in-memory string.
    const tracePath = join(stage, 'trace.jsonl');
    const traceHash = createHash('sha256');
    {
      // §audit PERF-17: one bounded line in memory at a time — the trace
      // never exists as a single string; appendFileSync keeps the export a
      // fully synchronous operation (better-sqlite3 API).
      for (const [index, record] of records.entries()) {
        const chunk = `${canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: record.type, ordinal: index + 1, data: record.data })}\n`;
        appendFileSync(tracePath, chunk, { encoding: 'utf8' });
        traceHash.update(chunk);
      }
    }
    fileHashes.set('trace.jsonl', traceHash.digest('hex'));
    // Transcript + summary: single writes with inline hashes (no reread).
    for (const [name, content] of [['transcript.md', transcript], ['run-summary.md', summary]] as Array<[string, string]>) {
      writeFileSync(join(stage, name), content, { encoding: 'utf8' });
      fileHashes.set(name, hash(content));
    }
    // §12.3/§12.8: per-delegate research banks, conference notebooks, and
    // provider session traces are operator-audit material; a public export
    // never generates them.
    if (audience === 'operator_audit') {
      for (const delegate of store.delegates(runId)) {
        const research = store.readMemory('research', runId, delegate.id);
        const notes = store.readMemory('notebook', runId, delegate.id);
        const dir = join(stage, 'delegates', delegate.id);
        mkdirSync(dir, { recursive: true });
        const researchContent = `<!-- delegate: ${delegate.country}; revision: ${research.revision}; code-points: ${research.codePoints} -->\n${research.content}\n`;
        const notesContent = `<!-- delegate: ${delegate.country}; revision: ${notes.revision}; code-points: ${notes.codePoints} -->\n${notes.content}\n`;
        writeFileSync(join(dir, 'research-bank.md'), researchContent, { encoding: 'utf8' });
        fileHashes.set(`delegates/${delegate.id}/research-bank.md`, hash(researchContent));
        writeFileSync(join(dir, 'conference-notebook.md'), notesContent, { encoding: 'utf8' });
        fileHashes.set(`delegates/${delegate.id}/conference-notebook.md`, hash(notesContent));
        const messages = delegateTraceFiles.get(delegate.id) ?? [];
        const tracePathFor = join(dir, 'session-trace.jsonl');
        const sessionHash = createHash('sha256');
        for (const [index, message] of messages.entries()) {
          const chunk = `${canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: 'provider_message', ordinal: index + 1, data: message })}\n`;
          appendFileSync(tracePathFor, chunk, { encoding: 'utf8' });
          sessionHash.update(chunk);
        }
        // Empty sessions still ship an (empty) trace file, as before.
        if (messages.length === 0) writeFileSync(tracePathFor, '', { encoding: 'utf8' });
        fileHashes.set(`delegates/${delegate.id}/session-trace.jsonl`, sessionHash.digest('hex'));
      }
    }
    // §audit PERF-17: the manifest carries the streaming hashes — file
    // verification is the write-time digest, never a post-write reread.
    const manifestFiles = [...fileHashes.entries()].map(([path, sha256]) => {
      const target = join(stage, path);
      if (!existsSync(target)) throw new Error(`Export staging verification failed for ${path}`);
      return { path, sha256, bytes: statSync(target).size };
    });
    const manifest = {
      schema_version: SCHEMA_VERSION,
      run_id: runId,
      scenario_snapshot_hash: manifestBase.scenarioHash,
      database_schema_version: manifestBase.databaseSchemaVersion,
      files: manifestFiles,
    };
    const manifestJson = canonicalJson(manifest) + '\n';
    writeFileSync(join(stage, 'manifest.json'), manifestJson, { encoding: 'utf8' });
    // The final directory's parent (run dir) may not exist yet; the rename
    // itself stays atomic — the destination is created in one step.
    mkdirSync(dirname(directory), { recursive: true });
    renameSync(stage, directory);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  // §17.4/§17.5: distinct metadata rows with the actual creation timestamp.
  store.recordExport(runId, exportId, fileHashes, timestamp, audience);
  return { directory, files: [...fileHashes.keys()] };
}
