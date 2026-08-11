import { resolve } from 'node:path';
import { HarnessDatabase } from '../../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../../packages/application/src/index.js';
import { buildServer } from './server.js';
import { createCoreExtensionRegistry, loadHarnessExtensionModules } from '../../../packages/extensions/src/index.js';

const root=process.cwd();const host=process.env.MUN_HOST??'127.0.0.1';if(host!=='127.0.0.1'&&host!=='localhost'&&host!=='::1')console.warn(`WARNING: ${host} is an unsupported remote bind. This API has no authentication.`);process.env.MUN_OPERATOR_TOKEN??='dev-operator-token';const db=new HarnessDatabase(process.env.MUN_DB_PATH??resolve(root,'var/mun-harness.sqlite'));const extensions=createCoreExtensionRegistry();await loadHarnessExtensionModules(extensions,(process.env.MUN_EXTENSION_MODULES??'').split(',').filter(Boolean));const app=new HarnessApplication(db,process.env.MUN_SCENARIO_ROOT??resolve(root,'scenarios'),process.env.MUN_EXPORT_ROOT??resolve(root,'var/exports'),undefined,{extensions});const server=buildServer(app);await server.listen({host,port:Number(process.env.MUN_PORT??4310)});
