import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { canonicalJson } from '../../domain/src/canonical-json.js';
import { EXPORT_TABLES, DOCUMENT_CHILD_TABLE_KEYS, type ExportTableDescriptor, type ExportTableKey, type HarnessDatabase } from '../../persistence/src/index.js';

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

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const SCHEMA_VERSION = 2;
/** §26: strip raw provider wire bodies — they may carry secrets and are not part of the audit record. */
const sanitizeMessage = (row: Record<string, unknown>): Record<string, unknown> => {
  const { raw_request_json: _raw_request_json, raw_response_json: _raw_response_json, ...clean } = row;
  return clean;
};
/**
 * §corrective S14 (§16.4): a bounded chunk buffer over ONE open file
 * descriptor with incremental SHA-256 — no appendFileSync per line (which
 * reopens the file every call), no in-memory mega-string, no post-write
 * reread. `close()` flushes and returns the digest.
 */
class ChunkWriter {
  private readonly fd: number;
  private readonly digest = createHash('sha256');
  private buffer = '';
  private closed = false;
  constructor(path: string) {
    this.fd = openSync(path, 'w');
  }
  write(chunk: string): void {
    this.digest.update(chunk);
    this.buffer += chunk;
    if (this.buffer.length >= 256 * 1024) this.flush();
  }
  private flush(): void {
    if (this.buffer.length > 0) {
      writeSync(this.fd, this.buffer, null, 'utf8');
      this.buffer = '';
    }
  }
  /** Flush, close the descriptor, and return the incremental digest. */
  close(): string {
    this.flush();
    if (!this.closed) closeSync(this.fd);
    this.closed = true;
    return this.digest.digest('hex');
  }
}
/**
 * §17: snapshot-consistent atomic exports.
 *
 * §17.1 Every export record is generated inside ONE read transaction, so the
 * export reflects a single committed database state even if a step commits
 * mid-export (WAL pins the read snapshot). §corrective S14 (§16.5): the
 * transaction stays open while files are written — that is the snapshot
 * mechanism; SQLite WAL keeps the read snapshot pinned by the transaction
 * and checkpoints simply wait for it. No export holds any write lock.
 * §17.2 Files are written to <export-root>/.tmp/<export-id>, verified against
 * the manifest, then atomically renamed to the final directory; a crash never
 * leaves a final partial export.
 * §17.3 The export embeds the full scenario snapshot content plus its sources.
 * §17.4 A unique export id per operation; export rows are never replaced.
 * §17.5 The export timestamp is the actual creation time.
 *
 * §corrective S14 (§16.1–16.8): the exporter is bounded-memory streaming.
 * Every table is read through the persistence-owned `iterateTableRows`
 * iterator (better-sqlite3 `.iterate()`) — the records array, the public
 * document-id set, the attempt/activity authoritativeness maps, and the
 * per-delegate provider-message map are gone. The transcript streams in
 * markdown chunks, the per-delegate session traces stream one delegate at a
 * time, and all files are written through a single open descriptor with a
 * 256 KiB buffer. Summary counts stay targeted aggregates.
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
  // §17.2: stage under .tmp/<export-id>, verify, then atomically rename.
  const stage = resolve(exportRoot, '.tmp', exportId);
  mkdirSync(stage, { recursive: true });
  const fileHashes = new Map<string, string>();
  const openWriters: ChunkWriter[] = [];
  // §17.3: the manifest carries the snapshot identity captured INSIDE the
  // same read transaction as the records — never a later re-read.
  let manifestBase: { scenarioHash: string; databaseSchemaVersion: number } | undefined;
  try {
    // §17.1/§16.5: ONE read transaction pins the snapshot while the row
    // iterators stream directly into the staged files.
    store.transaction(() => {
      const traceWriter = new ChunkWriter(join(stage, 'trace.jsonl'));
      openWriters.push(traceWriter);
      let ordinal = 0;
      const writeRecord = (type: string, data: unknown): void => {
        ordinal += 1;
        traceWriter.write(`${canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: type, ordinal, data })}\n`);
      };
      const snapshot = store.scenarioSnapshot(runId);
      // §audit PERF-17: transcript/counters come from targeted queries — the
      // full event history is never materialized for three summary numbers.
      const summaryCounts = store.eventSummary(runId);
      const publicEventCount = store.latestPublicSeq(runId);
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
      const summary = `# Run summary\n\n- Run: ${run.id}\n- Status: ${run.status}\n- Phase: ${run.phase}\n- Steps: ${run.stepSeq}\n- Mode: ${run.mode}\n- Seed: ${run.seed}\n${providerBlock}- Public events: ${publicEventCount}\n- Speeches: ${speeches}\n- No-action outcomes: ${noAction}\n- Listener batches: ${listenerBatches}\n- Procedural failures: ${failures}\n- Integrity: ${integrityOk ? 'passed' : 'failed'}\n`;
      const databaseSchemaVersion = store.schemaVersion();
      manifestBase = { scenarioHash: snapshot.hash, databaseSchemaVersion };
      // §17.3: self-contained — the snapshot record carries the FULL content.
      // §12.3: the public run record is sanitized (provider config stripped —
      // operational detail, never a public committee fact).
      const runRecord = audience === 'public' && run.config
        ? { ...run, config: { scenarioId: run.config.scenarioId, seed: run.config.seed, mode: run.config.mode, mockProfile: run.config.mockProfile, rosterSize: run.config.rosterSize, limits: run.config.limits, mockScripting: run.config.mockScripting } }
        : run;
      writeRecord('run', runRecord);
      writeRecord('scenario_snapshot', snapshot);
      writeRecord('delegates', store.delegates(runId));
      // §remediation 12: the table set is audience-driven. operator_audit
      // gets the full registry; public gets the explicit allowlist.
      const exportKeys = (Object.keys(EXPORT_TABLES) as ExportTableKey[]).filter((key) => audience !== 'public' || PUBLIC_EXPORT_TABLE_KEYS.has(key));
      // §audit PERF-17/§corrective S14: authoritativeness is a computed
      // iterator field for the activity family (registry join); the other
      // record families derive it from their own committed-state column.
      const authoritativeFor = (type: string, row: Record<string, unknown>): boolean => {
        if (type === 'step_attempt') return row.status === 'committed';
        if (type === 'runtime_event') return row.authority === 'authoritative';
        if (type === 'invocation') return row.status === 'committed';
        // §Step 4A §14: committed = authoritative for every record_state
        // carrier (room tables, document operations). Room lifecycle tables
        // without record_state are written only inside a committed step.
        if (typeof row.record_state === 'string') return row.record_state === 'committed';
        return true;
      };
      for (const key of exportKeys) {
        const descriptor = EXPORT_TABLES[key] as ExportTableDescriptor;
        // §16.3: SQL-side plans — public document filtering (EXISTS) and
        // the computed authoritative flag never materialize helper sets.
        const iteratorOptions = {
          publicOnly: audience === 'public' && (key === 'committeeDocuments' || DOCUMENT_CHILD_TABLE_KEYS.has(key)),
          authoritative: audience !== 'public' && descriptor.authoritativeJoin !== undefined,
        };
        for (const raw of store.iterateTableRows(runId, key, iteratorOptions)) {
          let row = raw;
          if (audience === 'public') {
            // Public events only; no delegate_private/system traces.
            if (key === 'traceEvents' && row.visibility !== 'public') continue;
            // Public documents only (§12.4 parent-scoped children — the
            // iterator's EXISTS already filtered child rows).
            if (key === 'committeeDocuments' && row.visibility_scope !== 'public') continue;
          }
          if (descriptor.recordType === 'provider_message') row = sanitizeMessage(row);
          // §12.3: public session lifecycle facts never carry the internal
          // session state blob (room ids, pending floors, fairness counters).
          if (audience === 'public' && descriptor.recordType === 'committee_session') {
            delete row.config_json;
            delete row.final_state_json;
          }
          // §corrective S5 (§7.4): public exports emit only the safe
          // participation lifecycle fields — id, kind, phase, settlement
          // policy, status, open/close step, timestamps. The execution
          // context, the terminal-tool opportunity identity, the internal
          // revision, and principal-specific responder information never
          // leave the run.
          if (audience === 'public' && descriptor.recordType === 'participation_window') {
            delete row.context_json;
            delete row.tool_opportunity_id;
            delete row.context_version;
            delete row.required_delegate_ids;
            delete row.revision;
          }
          const authoritative = descriptor.authoritativeJoin !== undefined
            // The registry join computed a 0/1 column — normalize to the
            // boolean the wire format has always carried.
            ? row.authoritative === 1
            : authoritativeFor(descriptor.recordType, row);
          writeRecord(descriptor.recordType, { ...row, authoritative });
        }
      }
      // §17.3: the embedded source documents (content-addressed by hash).
      for (const source of store.iterateSourceDocuments(snapshot.id)) writeRecord('source_document', source);
      for (const vote of store.iterateVotesForRun(runId)) writeRecord('vote', vote);
      fileHashes.set('trace.jsonl', traceWriter.close());
      openWriters.pop();
      // §16.6: the transcript streams in ordered markdown chunks — the join
      // semantics are preserved byte-for-byte (lines joined by '\n', no
      // trailing newline).
      const transcriptWriter = new ChunkWriter(join(stage, 'transcript.md'));
      openWriters.push(transcriptWriter);
      let firstLine = true;
      for (const line of store.iteratePublicEventLines(runId)) {
        transcriptWriter.write(firstLine ? '' : '\n');
        firstLine = false;
        transcriptWriter.write(`## ${line.type}\n\n${line.content}\n`);
      }
      fileHashes.set('transcript.md', transcriptWriter.close());
      openWriters.pop();
      // Transcript + summary: single writes with inline hashes (no reread).
      writeFileSync(join(stage, 'run-summary.md'), summary, { encoding: 'utf8' });
      fileHashes.set('run-summary.md', hash(summary));
      // §12.3/§12.8: per-delegate research banks, conference notebooks, and
      // provider session traces are operator-audit material; a public export
      // never generates them.
      if (audience === 'operator_audit') {
        // §16.7: one delegate at a time with a bounded row iterator — no
        // Map<delegateId, ProviderMessage[]> is ever built.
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
          const tracePathFor = join(dir, 'session-trace.jsonl');
          const sessionWriter = new ChunkWriter(tracePathFor);
          openWriters.push(sessionWriter);
          let sessionOrdinal = 0;
          for (const message of store.iterateDelegateMessages(runId, delegate.id)) {
            sessionOrdinal += 1;
            sessionWriter.write(`${canonicalJson({ schema_version: SCHEMA_VERSION, run_id: runId, record_type: 'provider_message', ordinal: sessionOrdinal, data: message })}\n`);
          }
          // Empty sessions still ship an (empty) trace file, as before.
          fileHashes.set(`delegates/${delegate.id}/session-trace.jsonl`, sessionWriter.close());
          openWriters.pop();
        }
      }
    });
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
      scenario_snapshot_hash: manifestBase!.scenarioHash,
      database_schema_version: manifestBase!.databaseSchemaVersion,
      files: manifestFiles,
    };
    const manifestJson = canonicalJson(manifest) + '\n';
    writeFileSync(join(stage, 'manifest.json'), manifestJson, { encoding: 'utf8' });
    // The final directory's parent (run dir) may not exist yet; the rename
    // itself stays atomic — the destination is created in one step.
    mkdirSync(dirname(directory), { recursive: true });
    renameSync(stage, directory);
  } catch (error) {
    // §16.8: every open descriptor closes on failure before staging cleanup.
    for (const writer of openWriters) writer.close();
    openWriters.length = 0;
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  // §17.4/§17.5: distinct metadata rows with the actual creation timestamp.
  store.recordExport(runId, exportId, fileHashes, timestamp, audience);
  return { directory, files: [...fileHashes.keys()] };
}
