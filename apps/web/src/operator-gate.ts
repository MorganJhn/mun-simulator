/** Operator-console bootstrap decision (corrective revision §3.5): a build
 * without VITE_OPERATOR_TOKEN must FAIL CLOSED — it can never silently
 * become a spectator/public workspace. The decision is pure so unit tests
 * can cover both branches without a DOM. */
export type OperatorConsoleMode = 'console' | 'unconfigured';

export function operatorConsoleMode(token: string | undefined): OperatorConsoleMode {
  return token ? 'console' : 'unconfigured';
}
