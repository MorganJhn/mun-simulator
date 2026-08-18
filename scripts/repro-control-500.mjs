// Reproduce the /control 500 with a stack trace.
import { resolve } from 'node:path';
import { HarnessDatabase } from '../packages/persistence/src/index.js';
import { HarnessApplication } from '../packages/application/src/index.js';

const root = resolve(import.meta.dirname, '..');
const db = new HarnessDatabase(resolve(root, 'var/mun-harness.sqlite'));
const app = new HarnessApplication(db, resolve(root, 'scenarios'), resolve(root, 'var/exports'));
const runId = process.argv[2] ?? '';
try {
  const view = app.controlView(runId);
  const { writeFileSync } = await import('node:fs');
  writeFileSync('var/control-view.json', JSON.stringify(view, null, 1));
  console.log('OK keys:', Object.keys(view).join(','));
} catch (err) {
  console.error('CRASH:', err.message);
  console.error(err.stack);
}
