export function normalizeText(value: string): string { return value.replace(/\r\n?/g, '\n').normalize('NFC'); }
export function codePointLength(value: string): number { return [...normalizeText(value)].length; }
import { createHash } from 'node:crypto';
export function contentHash(value: string): string { return createHash('sha256').update(normalizeText(value), 'utf8').digest('hex'); }
export function countWords(value: string): number { return [...new Intl.Segmenter('en', { granularity: 'word' }).segment(value)].filter((part) => part.isWordLike).length; }
export function truncateWords(value: string, count: number): string { let seen = 0; let end = value.length; for (const part of new Intl.Segmenter('en', { granularity: 'word' }).segment(value)) { if (part.isWordLike) { seen += 1; if (seen === count) { end = part.index + part.segment.length; break; } } } return value.slice(0, end); }
