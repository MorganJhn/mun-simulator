/**
 * §remediation Commit 1: central authorization model.
 *
 * `resolvePrincipal` derives the request principal from headers; grants are
 * NEVER header-supplied — they come from the authoritative
 * delegate_control_assignments store (active human/assisted assignments).
 * Unauthenticated requests resolve to `null` and are rejected by every
 * guard — there is no anonymous fallback and no spectator principal kind.
 * `requireAuthenticated`, `requireOperator`, `requireDelegateGrant`, and
 * `resolveRepresentedDelegate` are the only authorization entry points.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import {
  resolvePrincipal,
  requireAuthenticated,
  requireRunAccess,
  requireOperator,
  requireDelegateGrant,
  resolveRepresentedDelegate,
  DELEGATE_PERMISSIONS,
  type DelegateGrant,
} from '../../packages/application/src/visibility.js';

const OPERATOR_TOKEN = 'auth-unit-operator-token';
const PRINCIPAL_TOKENS = JSON.stringify({ 'principal-a': 'secret-a', 'principal-b': 'secret-b' });
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;
process.env.MUN_PRINCIPAL_TOKENS = PRINCIPAL_TOKENS;

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

async function freshRun(seed = 'auth-unit'): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-auth-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', seed, mode: 'mock', mockProfile: 'no_action' });
  return { store, app, runId: run.id };
}

const grantsFor = (grants: DelegateGrant[]) => (): DelegateGrant[] => grants;

/** Capture the stable error code thrown by a guard (undefined = no throw). */
const errorCode = (fn: () => void): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe('central authorization model', () => {
  it('resolves the operator principal from the operator token only', () => {
    const principal = resolvePrincipal({ authorization: `Bearer ${OPERATOR_TOKEN}` });
    expect(principal).not.toBeNull();
    expect(principal).toMatchObject({ kind: 'operator', principalId: 'operator', runScopes: '*', delegateGrants: [] });
  });

  it('resolves a delegate principal from its secret with store-derived grants', () => {
    const grants: DelegateGrant[] = [{ runId: 'run-1', delegateId: 'del-1', permissions: [...DELEGATE_PERMISSIONS] }];
    const principal = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor(grants));
    expect(principal).not.toBeNull();
    expect(principal!.kind).toBe('delegate');
    expect(principal!.principalId).toBe('principal-a');
    expect(principal!.delegateGrants).toEqual(grants);
    expect(principal!.runScopes).toEqual(['run-1']);
  });

  it('rejects unknown or missing credentials as unauthenticated (null principal)', () => {
    // An unknown secret resolves to null even when grants are offered — a
    // header can never supply authority.
    const grants = grantsFor([{ runId: 'run-1', delegateId: 'del-1', permissions: [...DELEGATE_PERMISSIONS] }]);
    expect(resolvePrincipal({ authorization: 'Bearer not-a-secret' }, grants)).toBeNull();
    // No credentials at all: null.
    expect(resolvePrincipal({}, grants)).toBeNull();
    // An X-MUN-Delegate header without credentials is inert.
    expect(resolvePrincipal({ 'x-mun-delegate': 'del-1' }, grants)).toBeNull();
  });

  it('requireOperator accepts the operator and rejects delegates and unauthenticated callers', () => {
    const operator = resolvePrincipal({ authorization: `Bearer ${OPERATOR_TOKEN}` })!;
    expect(() => requireOperator(operator, 'run-1')).not.toThrow();
    const delegate = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor([]))!;
    expect(() => requireOperator(delegate, 'run-1')).toThrow('Operator authentication is required');
    // principal_required path: no principal at all.
    expect(errorCode(() => requireOperator(null, 'run-1'))).toBe('principal_required');
    const unauthenticated = resolvePrincipal({});
    expect(unauthenticated).toBeNull();
    expect(() => requireOperator(unauthenticated, 'run-1')).toThrow('Operator authentication is required');
  });

  it('requireAuthenticated admits any authenticated principal and rejects unauthenticated callers', () => {
    expect(errorCode(() => requireAuthenticated(null))).toBe('principal_required');
    const unauthenticated = resolvePrincipal({});
    expect(unauthenticated).toBeNull();
    expect(errorCode(() => requireAuthenticated(unauthenticated))).toBe('principal_required');
    const operator = resolvePrincipal({ authorization: `Bearer ${OPERATOR_TOKEN}` })!;
    expect(() => requireAuthenticated(operator)).not.toThrow();
    const delegate = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor([]))!;
    expect(() => requireAuthenticated(delegate)).not.toThrow();
  });

  it('requireRunAccess admits only the delegate grants for the requested run', () => {
    const principal = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor([
      { runId: 'run-a', delegateId: 'del-A', permissions: ['read_private'] },
    ]))!;
    expect(() => requireRunAccess(principal, 'run-a')).not.toThrow();
    expect(errorCode(() => requireRunAccess(principal, 'run-b'))).toBe('run_access_forbidden');
  });

  it('requireDelegateGrant enforces the per-delegate permission grant', () => {
    const grantedA: DelegateGrant[] = [{ runId: 'run-1', delegateId: 'del-A', permissions: [...DELEGATE_PERMISSIONS] }];
    const principalA = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor(grantedA));
    expect(principalA).not.toBeNull();
    expect(() => requireDelegateGrant(principalA, 'run-1', 'del-A', 'submit_action')).not.toThrow();
    // A principal granted delegate A cannot represent delegate B.
    expect(() => requireDelegateGrant(principalA, 'run-1', 'del-B', 'submit_action')).toThrow('Delegate-control authorization is required');
    // A principal without the specific permission is rejected.
    const readOnly: DelegateGrant[] = [{ runId: 'run-1', delegateId: 'del-A', permissions: ['read_private'] }];
    const readOnlyPrincipal = resolvePrincipal({ authorization: 'Bearer secret-b' }, grantsFor(readOnly));
    expect(readOnlyPrincipal).not.toBeNull();
    expect(() => requireDelegateGrant(readOnlyPrincipal, 'run-1', 'del-A', 'submit_action')).toThrow('Delegate-control authorization is required');
    expect(() => requireDelegateGrant(readOnlyPrincipal, 'run-1', 'del-A', 'read_private')).not.toThrow();
    // Unauthenticated callers are rejected before any grant lookup.
    expect(errorCode(() => requireDelegateGrant(null, 'run-1', 'del-A', 'submit_action'))).toBe('principal_required');
  });

  it('resolveRepresentedDelegate selects only from the caller grants', () => {
    const grantedA: DelegateGrant[] = [{ runId: 'run-1', delegateId: 'del-A', permissions: [...DELEGATE_PERMISSIONS] }];
    const principalA = resolvePrincipal({ authorization: 'Bearer secret-a' }, grantsFor(grantedA));
    expect(principalA).not.toBeNull();
    expect(resolveRepresentedDelegate(principalA, 'run-1', 'del-A')).toBe('del-A');
    expect(resolveRepresentedDelegate(principalA, 'run-1', 'del-B')).toBeUndefined();
    expect(resolveRepresentedDelegate(principalA, 'run-1', undefined)).toBeUndefined();
    // Operator may represent any delegate (impersonation is explicit).
    const operator = resolvePrincipal({ authorization: `Bearer ${OPERATOR_TOKEN}` })!;
    expect(resolveRepresentedDelegate(operator, 'run-1', 'del-Z')).toBe('del-Z');
    // An unauthenticated caller may not represent anyone.
    const unauthenticated = resolvePrincipal({});
    expect(unauthenticated).toBeNull();
    expect(resolveRepresentedDelegate(unauthenticated, 'run-1', 'del-A')).toBeUndefined();
    expect(resolveRepresentedDelegate(null, 'run-1', 'del-A')).toBeUndefined();
  });

  it('derives grants from active human/assisted assignments only', async () => {
    const { store, app, runId } = await freshRun('auth-grants');
    const delegateA = app.store.delegates(runId)[0]!;
    const delegateB = app.store.delegates(runId)[1]!;
    // No assignments yet: no grants.
    expect(app.delegateGrantsFor('principal-a')).toEqual([]);
    // An active human assignment grants the full permission set.
    app.assignDelegateController(runId, delegateA.id, 'human', 'principal-a');
    const grants = app.delegateGrantsFor('principal-a');
    expect(grants).toHaveLength(1);
    expect(grants[0]).toEqual({ runId, delegateId: delegateA.id, permissions: [...DELEGATE_PERMISSIONS] });
    // Ending the assignment removes the grant.
    const assignment = app.listControllerAssignments(runId)[0] as { id: string };
    app.delegateControl(runId).endAssignment(runId, assignment.id);
    expect(app.delegateGrantsFor('principal-a')).toEqual([]);
    // A grant for delegate B does not leak to delegate A.
    app.assignDelegateController(runId, delegateB.id, 'assisted', 'principal-a');
    expect(app.delegateGrantsFor('principal-a').map((grant) => grant.delegateId)).toEqual([delegateB.id]);
    store.close();
  });

  it('rejects malformed principal-token configuration loudly', () => {
    process.env.MUN_PRINCIPAL_TOKENS = 'not-json';
    expect(() => resolvePrincipal({ authorization: 'Bearer x' })).toThrow('MUN_PRINCIPAL_TOKENS');
    process.env.MUN_PRINCIPAL_TOKENS = PRINCIPAL_TOKENS;
  });

  it('end-to-end: a resolved principal drives the grant checks used by endpoints', async () => {
    const { store, app, runId } = await freshRun('auth-e2e');
    const delegateA = app.store.delegates(runId)[0]!;
    app.assignDelegateController(runId, delegateA.id, 'human', 'principal-a');
    const principal = resolvePrincipal({ authorization: 'Bearer secret-a', 'x-mun-delegate': delegateA.id }, (pid) => app.delegateGrantsFor(pid));
    expect(principal).not.toBeNull();
    expect(principal!.kind).toBe('delegate');
    const represented = resolveRepresentedDelegate(principal, runId, delegateA.id);
    expect(represented).toBe(delegateA.id);
    expect(() => requireDelegateGrant(principal, runId, delegateA.id, 'submit_action')).not.toThrow();
    expect(() => requireDelegateGrant(principal, runId, 'other-delegate', 'submit_action')).toThrow();
    store.close();
  });
});
