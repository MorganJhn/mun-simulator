// Validate the control view against RunControlViewSchema.
import { readFileSync } from 'node:fs';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { RunControlViewSchema } from '../packages/contracts/src/responses.ts';

const view = JSON.parse(readFileSync('var/control-view.json', 'utf8'));
const compiled = TypeCompiler.Compile(RunControlViewSchema);
const ok = compiled.Check(view);
console.log('schema check:', ok);
if (!ok) {
  const errors = [...compiled.Errors(view)];
  for (const e of errors.slice(0, 20)) {
    console.log(`- ${e.path}: ${e.message} (got ${JSON.stringify(e.value)?.slice(0, 120)})`);
  }
}
