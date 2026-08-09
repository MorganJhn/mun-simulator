import CN from 'country-flag-icons/react/3x2/CN';
import FR from 'country-flag-icons/react/3x2/FR';
import IN from 'country-flag-icons/react/3x2/IN';
import RU from 'country-flag-icons/react/3x2/RU';
import US from 'country-flag-icons/react/3x2/US';
import type { ComponentType, HTMLAttributes, SVGProps } from 'react';

const COUNTRY_CODES: Record<string, string> = {
  China: 'CN',
  France: 'FR',
  India: 'IN',
  Russia: 'RU',
  'United States': 'US',
};

/** country-flag-icons' FlagComponent props are HTML+SVG attributes of a
 * hybrid `HTMLElement & SVGElement`; replicate the package's Props shape so
 * the SVG assets assign cleanly. */
type FlagProps = HTMLAttributes<HTMLElement & SVGElement> & SVGProps<HTMLElement & SVGElement>;
const FLAGS: Record<string, ComponentType<FlagProps>> = { CN, FR, IN, RU, US };

function countryCodeLetters(country: string): string {
  return country.replace(/[^a-zA-Z]/g, '').slice(0, 2).toUpperCase() || '—';
}

/** Small country flag with a stable text fallback for unsupported rosters. */
export function CountryFlag({ country, size = 24, className }: { country: string; size?: number; className?: string }) {
  const code = COUNTRY_CODES[country];
  const Flag = code ? FLAGS[code] : undefined;
  if (!Flag) {
    return <span className={`flag-avatar${className ? ` ${className}` : ''}`} aria-hidden="true" style={{ width: size, height: size, fontSize: size >= 28 ? 11 : 9 }}>{countryCodeLetters(country)}</span>;
  }
  return <Flag className={`country-flag${className ? ` ${className}` : ''}`} aria-hidden="true" style={{ width: size, height: Math.round(size * 2 / 3) }} />;
}
