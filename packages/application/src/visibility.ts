/**
 * Request principal + authorization model (remediation §5, Phase A).
 *
 * Two principal kinds:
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
 *
 * Anything else is unauthenticated: `resolvePrincipal` returns `null`.
 *
 * Committee-public records are a first-class BACKEND contract: routes
 * explicitly classified `public_record` resolve an anonymous caller to the
 * limited `spectator` principal (see `spectatorPrincipal`). The spectator
 * is a backend authorization concept — never a user-selectable application
 * mode — with no operator privileges, no delegate grants, no mutation
 * authority, and no access to diagnostics/private documents. Every other
 * guard continues to reject anonymous callers.
 *
 * There is no user-selectable view. Read projections are expressed with
 * `ProjectionAudience` — `operator_audit` for the operator console,
 * `committee_public_record` for public-record routes/exports, and
 * `delegate_private` for delegate-scoped read models — never a request
 * mode.
 */

/** Internal projection audiences — never user-selectable request modes.
 *
 * - `operator_audit`: the full operator record.
 * - `committee_public_record`: public/system-visible committee facts only
 *   (transcript generation, export projections, privacy verification).
 * - `delegate_private`: a delegate's own private projection (reserved for
 *   future delegate-scoped read models).
 */
export type ProjectionAudience = 'operator_audit' | 'committee_public_record' | 'delegate_private';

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

/** The limited principal behind anonymous callers on `public_record`-class
 * routes (§post-remediation Revision A). Synthesized at the HTTP layer only
 * for routes explicitly classified as committee-public reads; it carries no
 * operator scope, no grants, and no mutation authority. It is never stored
 * and never accepted by `requireAuthenticated`/`requireOperator`. */
export function spectatorPrincipal(): RequestPrincipal {
  return { kind: 'spectator', principalId: null, runScopes: [], delegateGrants: [] };
}

/** Stable error codes for authorization failures (§5.6). */
export type AuthorizationErrorCode = 'visibility_forbidden' | 'delegate_control_forbidden' | 'run_access_forbidden' | 'principal_required';

import { appError } from './errors.js';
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
 * Resolve the authenticated principal from request headers. Returns `null`
 * when the request carries no valid operator token and no valid principal
 * secret — unauthenticated callers are REJECTED by every guard; there is
 * no anonymous public fallback.
 *
 * `grantsFor(principalId)` supplies the authoritative delegate grants for a
 * principal (from the assignment store). A header can never supply grants:
 * without a matching principal secret the caller is unauthenticated even if
 * it presents `X-MUN-Delegate`.
 */
export function resolvePrincipal(
  headers: Record<string, unknown>,
  grantsFor: (principalId: string) => DelegateGrant[] = () => [],
): RequestPrincipal | null {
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
  return null;
}

/** Require ANY authenticated principal (operator or delegate). Delegates
 * are only admitted to explicitly delegate-scoped APIs; operator routes use
 * `requireOperator`/`requireOperatorGlobal`. The spectator principal is
 * never authenticated — it exists only on public_record routes, which never
 * call this guard. */
export function requireAuthenticated(principal: RequestPrincipal | null): void {
  if (principal === null || principal.kind === 'spectator') {
    throw authError('principal_required', 'Authentication is required for this action.');
  }
}

/** Require an authenticated operator principal with access to `runId`. */
export function requireOperator(principal: RequestPrincipal | null, runId: string): void {
  if (principal === null) {
    throw authError('principal_required', 'Operator authentication is required for this committee action.');
  }
  if (principal.kind !== 'operator' || (principal.runScopes !== '*' && !principal.runScopes.includes(runId))) {
    throw authError('visibility_forbidden', 'Operator authentication is required for this committee action.');
  }
}

/** Require an authenticated operator principal (no run scope — for
 * server-level routes such as provider probes and settings). */
export function requireOperatorGlobal(principal: RequestPrincipal | null): void {
  if (principal === null) {
    throw authError('principal_required', 'Operator authentication is required for this action.');
  }
  if (principal.kind !== 'operator') {
    throw authError('visibility_forbidden', 'Operator authentication is required for this action.');
  }
}

/**
 * Require a delegate-control grant for `delegateId` in `runId` carrying
 * `permission`. The operator passes by design (impersonation is explicit at
 * the call site, which records the operator as the authorizing principal).
 */
export function requireDelegateGrant(principal: RequestPrincipal | null, runId: string, delegateId: string, permission: DelegatePermission): void {
  if (principal === null) {
    throw authError('principal_required', 'Authentication is required to act as a delegate.');
  }
  if (principal.kind === 'operator') return;
  const grant = principal.delegateGrants.find((item) => item.runId === runId && item.delegateId === delegateId);
  if (grant === undefined || !grant.permissions.includes(permission)) {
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
export function resolveRepresentedDelegate(principal: RequestPrincipal | null, runId: string, requestedDelegateId: string | undefined): string | undefined {
  if (requestedDelegateId === undefined) return undefined;
  if (principal === null) return undefined;
  if (principal.kind === 'operator') return requestedDelegateId;
  const grant = principal.delegateGrants.find((item) => item.runId === runId && item.delegateId === requestedDelegateId);
  if (grant !== undefined) return requestedDelegateId;
  return undefined;
}

/** The grants a human/assisted controller assignment confers. */
export function permissionsForControllerType(_controllerType: 'human' | 'assisted'): DelegatePermission[] {
  return [...DELEGATE_PERMISSIONS];
}

/** Domain moment/event visibilities that belong to the committee public
 * record projection (`committee_public_record`): the subset any
 * public-facing transcript/export may carry. This is domain visibility —
 * retained for export generation and privacy verification, never a
 * user-selectable application mode. */
export const PUBLIC_VISIBILITIES = ['public', 'system'] as const;
