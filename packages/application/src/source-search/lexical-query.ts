const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how',
  'in', 'into', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to',
  'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
]);

export type LexicalQueries = { terms: string[]; strict: string; relaxed: string };

export function buildLexicalQueries(query: string): LexicalQueries {
  const raw = query.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu) ?? [];
  const unique = [...new Set(raw)];
  const contentTerms = unique.filter((term) => !STOP_WORDS.has(term));
  const terms = contentTerms.length > 0 ? contentTerms : unique;
  const quoted = terms.map((term) => `"${term}"*`);
  return {
    terms,
    strict: quoted.join(' AND '),
    relaxed: quoted.join(' OR '),
  };
}
