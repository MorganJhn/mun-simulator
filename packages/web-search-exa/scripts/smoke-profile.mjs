#!/usr/bin/env node
/**
 * Headless integration smoke for `@deepseek-ai/dsh-web-search-exa`.
 *
 * Boots a scratch DSH profile tree (the same bundle layers + this plugin's
 * rows that production uses) WITHOUT binding the web server, runs one search
 * through the `ctx.web` seam against a local mock Exa `/search` endpoint, and
 * asserts the canonical request/response mapping end to end.
 *
 * How to run (the runner script wires the scratch home):
 *   DSH_HOME=<scratch> \
 *   DSH_SMOKE_INSTALL_ANCHOR=/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json \
 *   node --expose-internals <scratch>/profiles/web/smoke-profile.mjs
 *
 * Resolution note: this script must live inside the profile directory so bare
 * `@deepseek-ai/*` imports resolve through the `<scratch>/profiles/node_modules`
 * module fallback (which the runner symlinks to the real healed fallback, or
 * `healProfilesModuleFallback` re-creates on the next real boot). It is copied
 * there by the runner; this committed copy is the source of truth.
 */

import http from 'node:http';
import { join } from 'node:path';
import { assertEntriesActivated, boot, loadProfile } from '@deepseek-ai/dsh-app-boot';
import { provideCmdline } from '@deepseek-ai/dsh-cmdline';
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment';

const INSTALL_ANCHOR =
  process.env.DSH_SMOKE_INSTALL_ANCHOR ?? '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json';

let failures = 0;
/** @param {string} label @param {unknown} ok @param {string} [detail] */
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

/** Canned Exa `/search` response envelope (canonical shape). */
const canned = {
  requestId: 'smoke-1',
  searchType: 'auto',
  results: [
    {
      url: 'https://smoke.example/one',
      title: 'One',
      highlights: ['highlight one'],
      publishedDate: '2024-01-15T00:00:00.000Z',
    },
    { url: 'https://smoke.example/two', title: 'Two', highlights: ['highlight two'] },
    { url: 'https://smoke.example/three', title: 'Three', highlights: ['highlight three'] },
  ],
  output: {
    content: 'synthesized smoke answer',
    grounding: [{ field: 'content', citations: [{ url: 'https://smoke.example/one' }], confidence: 'high' }],
  },
};

/** Mock Exa endpoint: captures the request, answers from the canned envelope. */
/** @type {{url?: string, headers?: Record<string, unknown>, body?: Record<string, unknown>} | undefined} */
let captured;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    captured = { url: req.url, headers: req.headers, body: JSON.parse(raw) };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(canned));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const mockPort = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
// Point the provider at the mock endpoint and give it a key through the
// launching environment (the same path a real deployment uses).
process.env.EXA_BASE_URL = `http://127.0.0.1:${mockPort}`;
process.env.EXA_API_KEY = 'smoke-key';

let ctx;
try {
  const profile = loadProfile('dsh', 'web', INSTALL_ANCHOR, undefined, { userLayer: true });
  const rootConfig = join(profile.dir, 'cordis.yml');
  const patches = [...profile.layers.flatMap((layer) => layer.patches), ...profile.patches];
  ctx = await boot('dsh', rootConfig, patches, (hostCtx) => {
    // Mirror the real launcher: a snapshot of the launching process environment.
    hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]));
    provideCmdline(hostCtx, {
      // An ephemeral port keeps the smoke tree off any production listener.
      args: ['--port', '0'],
      exit: (code) => {
        process.exitCode = code;
      },
    });
  });
  await assertEntriesActivated(ctx, 'dsh');

  const web = /** @type {any} */ (ctx.get('web'));
  check('web seam mounted', web !== undefined);
  check(
    'exa provider registered',
    web?.searchProviders?.has('exa') === true,
    web ? [...web.searchProviders.keys()].join(',') : 'web missing',
  );

  const result = await web.search({ query: 'smoke query', maxResults: 2 });
  check('search returns sources', Array.isArray(result.sources) && result.sources.length === 2, `got ${result.sources.length}`);
  check('seam truncates to maxResults (truncated:true)', result.truncated === true, String(result.truncated));
  check('synthesized output surfaces as content', result.content === 'synthesized smoke answer', String(result.content));
  check('highlight → snippet mapping', result.sources[0]?.snippet === 'highlight one', String(result.sources[0]?.snippet));
  check(
    'publishedDate → publishedAt mapping',
    result.sources[0]?.publishedAt === '2024-01-15T00:00:00.000Z',
    String(result.sources[0]?.publishedAt),
  );
  check('canonical Bearer auth header', captured?.headers?.authorization === 'Bearer smoke-key', String(captured?.headers?.authorization));
  check('contents.highlights:true sent', captured?.body?.contents?.highlights === true, JSON.stringify(captured?.body?.contents));
  check(
    'type:auto + numResults from maxResults sent',
    captured?.body?.type === 'auto' && captured?.body?.numResults === 2,
    JSON.stringify({ type: captured?.body?.type, numResults: captured?.body?.numResults }),
  );
  check(
    'no deprecated params sent',
    !('highlightsPerUrl' in (captured?.body?.contents ?? {})) && captured?.body?.useAutoprompt === undefined,
    JSON.stringify(Object.keys(captured?.body ?? {})),
  );
} catch (error) {
  console.error('SMOKE ERROR:', error);
  failures += 1;
} finally {
  if (ctx) await ctx.fiber.dispose().catch(() => {});
  server.close();
}

console.log(failures === 0 ? 'SMOKE PASS' : `SMOKE FAIL (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);