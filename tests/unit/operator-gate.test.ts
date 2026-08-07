/**
 * Operator-console bootstrap decision unit tests (corrective revision §3.5):
 * a build without VITE_OPERATOR_TOKEN fails closed — it can never silently
 * become a spectator/public workspace.
 */
import { describe, expect, it } from 'vitest';
import { operatorConsoleMode } from '../../apps/web/src/operator-gate.js';

describe('operatorConsoleMode (§3.5)', () => {
  it('a configured token mounts the operator console', () => {
    expect(operatorConsoleMode('operator-token')).toBe('console');
  });

  it('no token renders the configuration error, never a public workspace', () => {
    expect(operatorConsoleMode(undefined)).toBe('unconfigured');
    expect(operatorConsoleMode('')).toBe('unconfigured');
  });
});
