/**
 * Task 1 + 8 (mobile layout): `useIsMobile` unit test.
 *
 * Query contract (Task 8): `(max-width: <bp>px), (max-height: 500px)` — narrow
 * OR short viewports mount the shell so landscape phones get compact mode.
 * (Task 1 pinned bare `(max-width: 640px)`; the height leg is required for
 * the 844x390 landscape objective.)
 * Adaptation note: the plan names
 * `apps/web/src/components/__tests__/useIsMobile.test.tsx`, but that path is
 * outside the root vitest `include` (`tests/unit/**` only) and its testing
 * stack (@testing-library/react, jsdom) is not installed — a test there can
 * neither run nor pass. This test lives in `tests/unit` in the repo's
 * runnable node-env style and pins the plan's Step 1 contract (matchMedia
 * mocked to matches:true → true; matches:false → false) plus the default
 * 640 px query, via `renderToString` (effects never run on the server, so
 * only the initializer path is exercised here; the change-listener path is
 * covered by the Task 1 e2e matchMedia probe in a real browser).
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { useIsMobile } from '../../apps/web/src/lib/useIsMobile.js';

interface MockMql {
  matches: boolean;
  media: string;
  addEventListener: () => void;
  removeEventListener: () => void;
}

type WindowHolder = { window?: unknown };

/** Install a stub `window.matchMedia`; returns a restore function. */
function installWindow(matches: boolean, seen: string[]): () => void {
  const holder = globalThis as unknown as WindowHolder;
  const had = Object.prototype.hasOwnProperty.call(holder, 'window');
  const previous = holder.window;
  holder.window = {
    matchMedia: (query: string): MockMql => {
      seen.push(query);
      return { matches, media: query, addEventListener: () => {}, removeEventListener: () => {} };
    },
  };
  return () => {
    if (!had) delete holder.window;
    else holder.window = previous;
  };
}

function Probe({ breakpoint = 640 }: { breakpoint?: number }): React.ReactElement {
  const mobile = useIsMobile(breakpoint);
  return createElement('span', null, mobile ? 'mobile' : 'desktop');
}

function rendered(breakpoint?: number): string {
  return renderToString(createElement(Probe, breakpoint === undefined ? {} : { breakpoint }));
}

describe('useIsMobile', () => {
  it('returns true when the narrow-or-short query matches', () => {
    const seen: string[] = [];
    const restore = installWindow(true, seen);
    try {
      expect(rendered()).toContain('mobile');
      expect(seen).toEqual(['(max-width: 640px), (max-height: 500px)']);
    } finally {
      restore();
    }
  });

  it('returns false when the narrow-or-short query does not match', () => {
    const seen: string[] = [];
    const restore = installWindow(false, seen);
    try {
      expect(rendered()).toContain('desktop');
      expect(seen).toEqual(['(max-width: 640px), (max-height: 500px)']);
    } finally {
      restore();
    }
  });

  it('honours a custom breakpoint param', () => {
    const seen: string[] = [];
    const restore = installWindow(true, seen);
    try {
      expect(rendered(900)).toContain('mobile');
      expect(seen).toEqual(['(max-width: 900px), (max-height: 500px)']);
    } finally {
      restore();
    }
  });
});
