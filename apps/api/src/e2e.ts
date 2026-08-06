process.env.MUN_PORT ??= '4412';
process.env.MUN_HOST ??= '127.0.0.1';
process.env.MUN_DB_PATH ??= 'var/playwright-4412.sqlite';
process.env.MUN_EXPORT_ROOT ??= 'var/playwright-exports-4412';
process.env.MUN_LOG_LEVEL ??= 'silent';
// §F1: e2e inspector tests exercise private diagnostics through the operator
// principal; the token is a test-only default for the e2e boot.
process.env.MUN_OPERATOR_TOKEN ??= 'e2e-operator-token';
process.env.MUN_E2E ??= '1';

// Each e2e boot starts from an empty database: the Runs page audits every row,
// so an accumulated database floods the API on page load and starves the
// workspace queries the tests depend on.
import { rmSync } from 'node:fs';
const dbPath = process.env.MUN_DB_PATH;
rmSync(dbPath, { force: true });
rmSync(`${dbPath}-wal`, { force: true });
rmSync(`${dbPath}-shm`, { force: true });

await import('./index.js');
