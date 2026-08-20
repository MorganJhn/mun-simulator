/**
 * §26: API route-security matrix — metadata completeness AND actual
 * enforcement, asserted against the LIVE Fastify route table with NO
 * second registry. Security classes are declared with each route
 * (`config.securityClass`) and enforced by ONE central preHandler
 * (apps/api/src/server.ts):
 *  - every route is classified: an unclassified route FAILS CLOSED (403),
 *    so the authenticated-probe below (never 403 with a valid token)
 *    detects any route added without a class;
 *  - operator/delegate routes reject anonymous requests (403/400, never
 *    2xx/500) and accept an authenticated operator principal;
 *  - `GET /health` is the ONLY public route;
 *  - internal_e2e routes only exist under MUN_E2E boots (registered
 *    conditionally) and require the operator token;
 *  - the SSE stream edge (`/live`) is the one ticket-capable route: it
 *    accepts the operator principal, otherwise a signed stream ticket.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'matrix-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

interface RouteEntry { method: string; path: string; }

/** Server-sent-event endpoints hijack the socket; they cannot be probed
 * with inject() (their class is still enforced — the stream edge by the
 * handler-side ticket-or-operator check). */
const SSE_PATHS = new Set(['/api/v2/runs/:runId/live']);

/** Parse Fastify's printRoutes() tree into {method, path} entries.
 * Segments nest by indentation; leaves carry a `(GET, POST)` method list;
 * HEAD is Fastify's automatic twin of GET and is ignored. */
function parseRouteTable(printed: string): RouteEntry[] {
  const routes: RouteEntry[] = [];
  const stack: Array<{ indent: number; segment: string }> = [];
  for (const rawLine of printed.split('\n')) {
    const line = rawLine.replaceAll('│', '');
    const match = /^(\s*)(?:├──|└──) (.+)$/.exec(line);
    if (!match) continue;
    const indent = match[1]!.length;
    const rest = match[2]!;
    const methodMatch = /^(.*) \(([^)]+)\)$/.exec(rest);
    const segment = methodMatch ? methodMatch[1]! : rest;
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const path = [...stack.map((entry) => entry.segment), segment].join('').replaceAll('//', '/');
    if (methodMatch) {
      for (const method of methodMatch[2]!.split(',').map((item) => item.trim())) {
        if (method === 'HEAD') continue;
        routes.push({ method, path });
      }
      stack.push({ indent, segment });
    } else {
      stack.push({ indent, segment });
    }
  }
  return routes;
}

/** Fill path params with placeholder values; '*' wildcards get a filename. */
function concreteUrl(path: string): string {
  return `/${path.replace(/^\//, '')
    .split('/')
    .map((part) => {
      if (part === '*') return 'placeholder.json';
      if (part.startsWith(':')) return 'x';
      return part;
    })
    .join('/')}`;
}

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-matrix-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const server = buildServer(app);
  return { store, app, server };
}

describe('API route-security matrix (§26)', () => {
  it('every registered route is classified: a valid operator token never receives 403', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes()).filter((route) => !SSE_PATHS.has(route.path));
    expect(routes.length).toBeGreaterThan(60);
    const unclassified: string[] = [];
    for (const route of routes) {
      const method = route.method as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const response = method === 'GET'
        ? await server.inject({ method: 'GET', url: concreteUrl(route.path), headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } })
        : await server.inject({ method, url: concreteUrl(route.path), payload: {}, headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } });
      // An unclassified route FAILS CLOSED with 403 even for a valid
      // operator; 400 (schema) / 404 (unknown run) / 2xx are all fine.
      if (response.statusCode === 403) unclassified.push(`${route.method} ${route.path}`);
    }
    expect(unclassified).toEqual([]);
    await server.close();
  });

  it('operator and delegate routes reject anonymous requests (403/400, never 2xx/500)', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes()).filter((route) => !SSE_PATHS.has(route.path) && route.path !== '/health');
    expect(routes.length).toBeGreaterThan(60);
    for (const route of routes) {
      const method = route.method as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const response = method === 'GET'
        ? await server.inject({ method: 'GET', url: concreteUrl(route.path), headers: { 'idempotency-key': 'matrix-key' } })
        : await server.inject({ method, url: concreteUrl(route.path), payload: {}, headers: { 'idempotency-key': 'matrix-key' } });
      expect([403, 400], `${route.method} ${route.path} anonymous`).toContain(response.statusCode);
    }
    await server.close();
  });

  it('the only public route is GET /health; it accepts anonymous requests', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    // Under a non-e2e boot, the only route that can answer anonymous with
    // 2xx is /health; everything else must reject anonymous (proven above).
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(routes.some((route) => route.method === 'GET' && route.path === '/health')).toBe(true);
    await server.close();
  });

  it('the SSE stream edge still rejects anonymous requests; its ticket path is covered by the stream-ticket integration tests', async () => {
    const { server } = await boot();
    const anonymous = await server.inject({ method: 'GET', url: '/api/v2/runs/x/live' });
    expect(anonymous.statusCode).toBe(403);
    await server.close();
  });
  it('Task 8: canonical provider routes are operator-only and listed in the security matrix', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes()).filter((route) => !SSE_PATHS.has(route.path));
    const expected = [
      'GET /api/v1/providers',
      'PUT /api/v1/providers/:providerId/credential',
      'DELETE /api/v1/providers/:providerId/credential',
      'GET /api/v1/providers/:providerId/models',
      'POST /api/v1/providers/:providerId/models/refresh',
      'GET /api/v1/providers/:providerId/models/:modelId/reasoning-levels',
      'PUT /api/v1/providers/custom-openai',
      'POST /api/v1/providers/:providerId/probes',
    ];
    for (const entry of expected) {
      const parts = entry.split(' ') as [string, string];
      const method = parts[0]!;
      const path = parts[1]!;
      expect(routes.some((r) => r.method === method && r.path === path), `missing route ${entry}`).toBe(true);
      const anon = method === 'GET'
        ? await server.inject({ method: 'GET', url: concreteUrl(path), headers: { 'idempotency-key': 'matrix-key' } })
        : await server.inject({ method: method as 'PUT'|'POST'|'DELETE', url: concreteUrl(path), payload: {}, headers: { 'idempotency-key': 'matrix-key' } });
      expect([403,400], `${entry} anonymous`).toContain(anon.statusCode);
      const authed = method === 'GET'
        ? await server.inject({ method: 'GET', url: concreteUrl(path), headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } })
        : await server.inject({ method: method as 'PUT'|'POST'|'DELETE', url: concreteUrl(path), payload: {}, headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(authed.statusCode).not.toBe(403);
    }
    await server.close();
  });
});
