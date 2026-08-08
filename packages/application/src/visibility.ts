/**
 * Request principal + authorization model (remediation §5).
 *
 * Three principal kinds:
 *
 *   - `operator`: authenticated by `Authorization: Bearer <MUN_OPERATOR_TOKEN>`.
 *     A local deployment treats this token as a global Chair grant: the
 *     operator may inspect every run and act for any delegate (impersonation
 *     is explicit — the acting delegate is still named separately and the
 *     operator is recorded as the authorizing principal).
 *   - `delegate`: authenticated by `Authorization: Bearer <secret>` matched
 *     against `MUN_PRINCIPAL_TOKENS` (JSON map principalId → secret).
 *     Authority NEVER comes from the header alone: the server derives
 *     `delegateGrants` from the authoritative `delegate_control_assignments`
 *     table (active human/assisted assignments). `X-MUN-Delegate` remains a
 *     REQUEST to select one represented delegate from the caller's grants —
 *     it never creates authority.
 *   - `spectator`: everything else. Public committee facts only.
 *
 * `X-MUN-View` / `?view` are display preferences, never authorization
 * (`resolveView` below). Private endpoints authorize through the helpers in
 * this module, which are the ONLY authorization entry points — endpoint code
 * never re-implements grant logic.
 */
export type MUNView = 'public' | 'omniscient';

/** Fine-grained permissions a principal may hold for one delegate. */
export type DelegatePermission = 'read_private' | 'submit_action' | 'send_note' | 'edit_position_paper';
export const DELEGATE_PERMISSIONS: readonly DelegatePermission[] = ['read_private', 'submit_action', 'send_note', 'edit_position_paper'] as const;

/** One delegate-control grant: the principal may act as `delegateId` in
 * `runId` with `permissions`. Derived from committed assignment state. */
export interface DelegateGrant {
  runId: string;
  delegateId: string;
  permissions: DelegatePermission[];
}

export interface RequestPrincipal {
  kind: 'operator' | 'delegate' | 'spectator';
  principalId: string | null;
  /** '*' for the operator; otherwise the runs the principal has grants in. */
  runScopes: '*' | string[];
  delegateGrants: DelegateGrant[];
}

/** Stable error codes for authorization failures (§5.6). */
export type AuthorizationErrorCode = 'visibility_forbidden' | 'delegate_control_forbidden' | 'run_access_forbidden' | 'principal_required';

import { ForbiddenError, appError } from './errors.js';
const authError = (code: AuthorizationErrorCode, message: string): Error & { code: AuthorizationErrorCode } =>
  appError(message, code) as Error & { code: AuthorizationErrorCode };

/** Parse `MUN_PRINCIPAL_TOKENS` (JSON map principalId → secret). Malformed
 * config resolves to no principals — a hard failure is preferable to a
 * silent auth bypass, so a malformed map throws loudly. */
function principalTokenMap(encoded: string | undefined): Map<string, string> {
  if (encoded === undefined || encoded.trim() === '') return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new Error('MUN_PRINCIPAL_TOKENS must be a JSON object mapping principalId to secret.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('MUN_PRINCIPAL_TOKENS must be a JSON object mapping principalId to secret.');
  }
  const map = new Map<string, string>();
  for (const [principalId, secret] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof secret !== 'string' || secret.length === 0) throw new Error(`MUN_PRINCIPAL_TOKENS entry ${principalId} must map to a non-empty secret.`);
    map.set(principalId, secret);
  }
  return map;
}

/**
 * Resolve the authenticated principal from request headers.
 *
 * `grantsFor(principalId)` supplies the authoritative delegate grants for a
 * principal (from the assignment store). A header can never supply grants:
 * without a matching principal secret the caller is a spectator even if it
 * presents `X-MUN-Delegate`.
 */
export function resolvePrincipal(
  headers: Record<string, unknown>,
  grantsFor: (principalId: string) => DelegateGrant[] = () => [],
): RequestPrincipal {
  const token = headers.authorization;
  const expected = process.env.MUN_OPERATOR_TOKEN;
  if (expected && typeof token === 'string' && token === `Bearer ${expected}`) {
    return { kind: 'operator', principalId: 'operator', runScopes: '*', delegateGrants: [] };
  }
  const tokens = principalTokenMap(process.env.MUN_PRINCIPAL_TOKENS);
  if (typeof token === 'string' && token.startsWith('Bearer ')) {
    const secret = token.slice('Bearer '.length);
    for (const [principalId, expectedSecret] of tokens) {
      if (secret === expectedSecret) {
        const delegateGrants = grantsFor(principalId);
        return { kind: 'delegate', principalId, runScopes: [...new Set(delegateGrants.map((grant) => grant.runId))], delegateGrants };
      }
    }
  }
  return { kind: 'spectator', principalId: null, runScopes: [], delegateGrants: [] };
}

/** Require an authenticated operator principal with access to `runId`. */
export function requireOperator(principal: RequestPrincipal, runId: string): void {
  if (principal.kind !== 'operator' || (principal.runScopes !== '*' && !principal.runScopes.includes(runId))) {
    throw authError('visibility_forbidden', 'Operator authentication is required for this committee action.');
  }
}

/** Require an authenticated operator principal (no run scope — for
 * server-level routes such as provider probes and settings). */
export function requireOperatorGlobal(principal: RequestPrincipal): void {
  if (principal.kind !== 'operator') {
    throw authError('visibility_forbidden', 'Operator authentication is required for this action.');
  }
}

/**
 * Require a delegate-control grant for `delegateId` in `runId` carrying
 * `permission`. The operator passes by design (impersonation is explicit at
 * the call site, which records the operator as the authorizing principal).
 */
export function requireDelegateGrant(principal: RequestPrincipal, runId: string, delegateId: string, permission: DelegatePermission): void {
  if (principal.kind === 'operator') return;
  const grant = principal.delegateGrants.find((item) => item.runId === runId && item.delegateId === delegateId);
  if (principal.kind !== 'delegate' || grant === undefined || !grant.permissions.includes(permission)) {
    throw authError('delegate_control_forbidden', `Delegate-control authorization is required to act as ${delegateId}.`);
  }
}

/**
 * Resolve the represented delegate from an `X-MUN-Delegate` request.
 *
 * The header selects ONE delegate from the caller's permitted grants; it
 * never creates authority. Returns `undefined` when the caller may not
 * represent the requested delegate (or requested none). The fine-grained
 * permission check happens separately via `requireDelegateGrant`.
 */
export function resolveRepresentedDelegate(principal: RequestPrincipal, runId: string, requestedDelegateId: string | undefined): string | undefined {
  if (requestedDelegateId === undefined) return undefined;
  if (principal.kind === 'operator') return requestedDelegateId;
  const grant = principal.delegateGrants.find((item) => item.runId === runId && item.delegateId === requestedDelegateId);
  if (principal.kind === 'delegate' && grant !== undefined) return requestedDelegateId;
  return undefined;
}

/** The grants a human/assisted controller assignment confers. */
export function permissionsForControllerType(_controllerType: 'human' | 'assisted'): DelegatePermission[] {
  return [...DELEGATE_PERMISSIONS];
}

export function resolveView(principal: RequestPrincipal, requested: MUNView): MUNView {
  if (requested === 'omniscient' && principal.kind !== 'operator') throw new ForbiddenError('Operator access is required.', 'visibility_forbidden');
  return requested;
}

/** Public mode may read only these moment/event visibilities (§12.2). */
export const PUBLIC_VISIBILITIES = ['public', 'system'] as const;
