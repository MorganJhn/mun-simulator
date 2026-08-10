/**
 * ExportService (§14 Phase 9) — the facade for export work: generation,
 * listing, and path-safe artifact reads rooted at the configured export
 * root.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { HarnessDatabase, ExportRow } from '../../persistence/src/index.js';
import { createExports } from '../../export/src/index.js';
import { NotFoundError } from './errors.js';

/** One generated export: the staging directory and its artifact names. */
export interface GeneratedExport {
  directory: string;
  files: string[];
}

export class ExportService {
  constructor(private readonly store: HarnessDatabase, private readonly exportRoot: string) {}

  createExports(runId:string,outputRoot=this.exportRoot,audience: 'public' | 'operator_audit' = 'operator_audit'):GeneratedExport{return createExports(this.store,runId,outputRoot,audience);}
  listExports(runId: string, audience?: 'public' | 'operator_audit' | 'delegate_private'): ExportRow[] { return this.store.listExports(runId, audience); }
  readExport(runId:string,artifact:string):Buffer{const root=resolve(this.exportRoot);const directory=resolve(root,runId);const target=resolve(directory,artifact);const path=relative(directory,target);if(path.startsWith('..')||path.includes(`..${String.fromCharCode(47)}`))throw new Error('Unsafe export path');if(!existsSync(target))throw new NotFoundError('Export not found');const actualRoot=realpathSync(root);const actualTarget=realpathSync(target);if(relative(actualRoot,actualTarget).startsWith('..'))throw new Error('Unsafe export path');return readFileSync(actualTarget);}
}
