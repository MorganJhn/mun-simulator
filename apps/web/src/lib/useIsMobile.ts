import { useEffect, useState } from 'react';

export function useIsMobile(breakpoint = 640): boolean {
  // Task 8: narrow OR short viewports get the shell — landscape phones
  // (e.g. 844x390) mount it too, with compact CSS from mobile.css.
  // Comma = OR in media queries; change events fire for either leg.
  const query = `(max-width: ${breakpoint}px), (max-height: 500px)`;
  const [mobile, setMobile] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent): void => setMobile(e.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return mobile;
}
