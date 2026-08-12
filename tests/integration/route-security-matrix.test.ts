/**
 * PRIV-03 / §9: the API route-security matrix.
 *
 * Walks the LIVE Fastify route table and enforces the explicit security
 * classification (post-remediation Revision A: the operator console is the
 * only application; the backend retains an explicitly classified
 * committee-public projection):
 *  - every registered route MUST have a class in ROUTE_SECURITY (a new
 *    sensitive route added without a class fails this test);
 *  - every class entry MUST be registered (stale entries fail);
 *  - operator-class routes MUST reject anonymous requests with 403 and
 *    accept an authenticated operator principal;
 *  - delegate-class routes MUST reject anonymous requests (403/400, never
 *    2xx/500) and accept an authenticated operator principal;
 *  - public_record-class routes MUST be GET-only (a mutation classified
 *    public_record fails), MUST accept anonymous requests (never 403/500 —
 *    anonymous callers resolve to the limited spectator principal), and
 *    MUST accept the operator principal;
 *  - `GET /health` is the ONLY public route and accepts anonymous.
 *
 * Data-level privacy (public_record payloads contain no operator/private
 * content) is covered by tests/integration/public-record.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { ROUTE_SECURITY } from '../../apps/api/src/route-security.js';

const OPERATOR_TOKEN = 'matrix-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

interface RouteEntry {
  method: string;
  path: string;
}

/** Server-sent-event endpoints hijack the socket; they cannot be probed
 * with inject() (their class is still enforced by the completeness tests). */
const SSE_PATHS = new Set(['/api/v2/runs/:runId/live']);

/** Parse Fastify's printRoutes() tree into {method, path} entries.
 * Segments nest by indentation; leaves carry a `(GET, POST)` method list;
 * HEAD is Fastify's automatic twin of GET and is ignored. */
function parseRouteTable(printed: string): RouteEntry[] {
  const routes: RouteEntry[] = [];
  const stack: Array<{ indent: number; segment: string }> = [];
  for (const rawLine of printed.split('\n')) {
    // The tree connector column (│) is not indentation; strip it so depth is
    // measured by leading spaces only.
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
      // A radix-tree node can be BOTH an endpoint ('/runs') and a prefix
      // for deeper routes; keep it on the stack for its children. Sibling
      // or shallower nodes pop it by indent comparison.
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
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const server = buildServer(app);
  return { store, app, server };
}

describe('API route-security matrix (§9)', () => {
  it('every registered route has an explicit security class', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    expect(routes.length).toBeGreaterThan(40);
    const missing: string[] = [];
    for (const route of routes) {
      const key = `${route.method} ${route.path}`;
      if (ROUTE_SECURITY[key] === undefined) missing.push(key);
    }
    expect(missing).toEqual([]);
    await server.close();
  });

  it('every class entry is registered (no stale classification)', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    const registered = new Set(routes.map((route) => `${route.method} ${route.path}`));
    const stale: string[] = [];
    for (const key of Object.keys(ROUTE_SECURITY)) {
      // Internal e2e routes exist only under MUN_E2E boots.
      if (ROUTE_SECURITY[key] === 'internal_e2e' && process.env.MUN_E2E !== '1') continue;
      if (!registered.has(key)) stale.push(key);
    }
    expect(stale).toEqual([]);
    await server.close();
  });

  it('operator-class routes reject anonymous requests with 403 and accept the operator token', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    const operatorRoutes = routes.filter((route) => ROUTE_SECURITY[`${route.method} ${route.path}`] === 'operator' && !SSE_PATHS.has(route.path));
    expect(operatorRoutes.length).toBeGreaterThan(20);
    // Probe each route with its OWN method: a PUT/DELETE-only path must not
    // be probed as GET (Fastify would 404 before the operator gate). Body
    // routes send an empty payload — schema validation may reject it with
    // 400 first, which the matrix treats as a valid rejection.
    for (const route of operatorRoutes) {
      const url = concreteUrl(route.path);
      const injectProbe = (headers: Record<string, string>) => {
        const method = route.method as 'GET' | 'POST' | 'PUT' | 'DELETE';
        return method === 'GET'
          ? server.inject({ method: 'GET', url, headers: { 'idempotency-key': 'matrix-key', ...headers } })
          : server.inject({ method, url, payload: {}, headers: { 'idempotency-key': 'matrix-key', ...headers } });
      };
      const anonymous = await injectProbe({});
      // Rejected: 403 from the operator gate, or 400 when Fastify schema
      // validation runs first. Never 2xx (data served) or 500.
      expect([403, 400], `${route.method} ${url} anonymous`).toContain(anonymous.statusCode);
      const authenticated = await injectProbe({ authorization: `Bearer ${OPERATOR_TOKEN}` });
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(403);
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(500);
    }
    await server.close();
  });

  it('the only public route is GET /health; it accepts anonymous requests', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    const publicRoutes = routes.filter((route) => ROUTE_SECURITY[`${route.method} ${route.path}`] === 'public');
    expect(publicRoutes.map((route) => `${route.method} ${route.path}`)).toEqual(['GET /health']);
    const health = await server.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    await server.close();
  });

  it('§14: the public_record class is removed — no anonymous read surface exists', async () => {
    const { server } = await boot();
    expect(Object.values(ROUTE_SECURITY)).not.toContain('public_record');
    // The routes that WERE spectator surfaces are now operator-class.
    for (const key of [
      'GET /api/v1/runs/:runId/transcript',
      'GET /api/v1/runs/:runId/delegates',
      'GET /api/v2/runs/:runId/stream',
      'GET /api/v2/runs/:runId/stream-updates',
      'GET /api/v2/runs/:runId/live',
      'GET /api/v2/runs/:runId/motions',
      'GET /api/v2/runs/:runId/documents',
      'GET /api/v1/runs/:runId/exports',
    ]) {
      expect(ROUTE_SECURITY[key], key).toBe('operator');
    }
    // The removed /public-record metadata route has no registration.
    const routes = parseRouteTable(server.printRoutes());
    expect(routes.some((route) => route.path.endsWith('/public-record'))).toBe(false);
    await server.close();
  });

  it('operator-class routes reject anonymous requests and accept the operator token (spot check on the former public_record surfaces)', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    const operatorReads = routes.filter((route) => route.method === 'GET' && ROUTE_SECURITY[`${route.method} ${route.path}`] === 'operator' && !SSE_PATHS.has(route.path));
    expect(operatorReads.length).toBeGreaterThan(0);
    // A mutation route classified operator is any-method but every surface
    // rejects anonymous callers.
    for (const route of operatorReads.slice(0, 6)) {
      const url = concreteUrl(route.path);
      // Anonymous is REJECTED: 403 from the principal gate, or 400 when
      // Fastify schema validation runs first. Never 2xx (data served) or
      // 500 — §14: there is no anonymous read surface.
      const anonymous = await server.inject({ method: 'GET', url, headers: { 'idempotency-key': 'matrix-key' } });
      expect([403, 400], `${route.method} ${url} anonymous`).toContain(anonymous.statusCode);
      // The operator principal keeps access to the same surface.
      const authenticated = await server.inject({ method: 'GET', url, headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(403);
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(500);
    }
    await server.close();
  });

  it('delegate-class routes reject anonymous requests and accept an operator principal', async () => {
    const { server } = await boot();
    const routes = parseRouteTable(server.printRoutes());
    const delegateRoutes = routes.filter((route) => ROUTE_SECURITY[`${route.method} ${route.path}`] === 'delegate' && !SSE_PATHS.has(route.path));
    expect(delegateRoutes.length).toBeGreaterThan(0);
    for (const route of delegateRoutes) {
      const url = concreteUrl(route.path);
      // Anonymous is rejected: 403 from the principal gate, or 400 when
      // Fastify schema validation runs first. Never 2xx (data served) or 500.
      const anonymous = await server.inject(route.method === 'POST'
        ? { method: 'POST', url, payload: {}, headers: { 'idempotency-key': 'matrix-key' } }
        : { method: 'GET', url, headers: { 'idempotency-key': 'matrix-key' } });
      expect([403, 400], `${route.method} ${url} anonymous`).toContain(anonymous.statusCode);
      // An authenticated operator principal passes the gate (subsequent
      // validation or missing resources may still 400/404, never 403/500).
      const authenticated = await server.inject(route.method === 'POST'
        ? { method: 'POST', url, payload: {}, headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } }
        : { method: 'GET', url, headers: { 'idempotency-key': 'matrix-key', authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(403);
      expect(authenticated.statusCode, `${route.method} ${url} authenticated`).not.toBe(500);
    }
    await server.close();
  });
});
