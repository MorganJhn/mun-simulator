import { resolve } from 'node:path';
import { HarnessDatabase } from '../../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../../packages/application/src/index.js';
import { buildServer } from './server.js';
import { createCoreExtensionRegistry, loadHarnessExtensionModules } from '../../../packages/extensions/src/index.js';

const root=process.cwd();const host=process.env.MUN_HOST??'127.0.0.1';
// §27 Workstream X: local-only model — a non-loopback bind under the
// compiled-token model FAILS startup (never a warning); the operator token
// is never invented, the dev command supplies it explicitly.
const loopback=new Set(['127.0.0.1','localhost','::1']);
if(!loopback.has(host))throw new Error(`MUN_HOST=${host} is not loopback. This build has no remote authentication; bind 127.0.0.1, localhost, or ::1 only.`);
if(!process.env.MUN_OPERATOR_TOKEN?.trim())throw new Error('MUN_OPERATOR_TOKEN is required. For local development run: MUN_OPERATOR_TOKEN=dev-operator-token npm run dev:api');const db=new HarnessDatabase(process.env.MUN_DB_PATH??resolve(root,'var/mun-harness.sqlite'));const extensions=createCoreExtensionRegistry();await loadHarnessExtensionModules(extensions,(process.env.MUN_EXTENSION_MODULES??'').split(',').filter(Boolean));const app=new HarnessApplication(db,process.env.MUN_SCENARIO_ROOT??resolve(root,'scenarios'),process.env.MUN_EXPORT_ROOT??resolve(root,'var/exports'),undefined,{extensions});const server=buildServer(app);await server.listen({host,port:Number(process.env.MUN_PORT??4310)});
