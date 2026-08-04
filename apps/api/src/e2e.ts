process.env.MUN_PORT ??= '4412';
process.env.MUN_HOST ??= '127.0.0.1';
process.env.MUN_DB_PATH ??= 'var/playwright-4412.sqlite';
process.env.MUN_EXPORT_ROOT ??= 'var/playwright-exports-4412';
process.env.MUN_LOG_LEVEL ??= 'silent';

await import('./index.js');
