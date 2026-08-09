export type ReadableReasoningTrace = {
  markdown: string;
  summary: string;
  format: 'plain' | 'markdown' | 'json' | 'tagged';
};

const TEXT_KEYS = new Set([
  'analysis',
  'content',
  'decision',
  'explanation',
  'message',
  'plan',
  'rationale',
  'reasoning',
  'summary',
  'text',
  'thinking',
  'thought',
]);

const META_KEYS = new Set([
  'encrypted_content',
  'id',
  'index',
  'provider_request_id',
  'role',
  'signature',
  'status',
  'type',
]);

function labelFor(key: string): string {
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (character) => character.toUpperCase());
}

function stripOuterFence(value: string): string {
  const match = /^```(?:json|markdown|md|text)?\s*([\s\S]*?)\s*```$/i.exec(value.trim());
  return match?.[1]?.trim() ?? value.trim();
}

function tryJson(value: string): unknown | undefined {
  const candidate = stripOuterFence(value);
  if (!candidate.startsWith('{') && !candidate.startsWith('[') && !candidate.startsWith('"')) return undefined;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return undefined;
  }
}

function tryJsonLines(value: string): unknown[] | undefined {
  const lines = value.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return undefined;
  const parsed: unknown[] = [];
  for (const line of lines) {
    const candidate = line.startsWith('data:') ? line.slice(5).trim() : line;
    if (candidate === '[DONE]') continue;
    const item = tryJson(candidate);
    if (item === undefined) return undefined;
    parsed.push(item);
  }
  return parsed.length > 0 ? parsed : undefined;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function primaryText(value: unknown): string | undefined {
  const direct = scalar(value);
  if (direct !== undefined) return direct;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'content', 'reasoning', 'analysis', 'thinking', 'summary']) {
    const nested = scalar(record[key]);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function markdownForValue(value: unknown, depth = 0, heading?: string): string {
  if (depth > 8 || value === null || value === undefined) return '';
  const direct = scalar(value);
  if (direct !== undefined) {
    const nested = typeof value === 'string' ? tryJson(value) : undefined;
    const body = nested !== undefined ? markdownForValue(nested, depth + 1) : direct;
    return heading && !TEXT_KEYS.has(heading.toLowerCase()) ? `### ${labelFor(heading)}\n\n${body}` : body;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '';
    const simple = value.map(scalar);
    if (simple.every((item) => item !== undefined)) {
      const list = simple.map((item) => `- ${item}`).join('\n');
      return heading ? `### ${labelFor(heading)}\n\n${list}` : list;
    }
    const textItems = value.map(primaryText);
    if (textItems.every((item) => item !== undefined)) {
      const body = textItems.length === 1 ? textItems[0]! : textItems.map((item) => `- ${item}`).join('\n');
      return heading ? `### ${labelFor(heading)}\n\n${body}` : body;
    }
    const sections = value
      .map((item, index) => {
        const body = markdownForValue(item, depth + 1);
        if (!body) return '';
        return /^#{1,3}\s/m.test(body) ? body : `### ${heading ? labelFor(heading) : 'Step'} ${index + 1}\n\n${body}`;
      })
      .filter(Boolean);
    return sections.join('\n\n');
  }
  if (typeof value !== 'object') return String(value);

  const record = value as Record<string, unknown>;
  const entries = Object.entries(record).filter(([, item]) => item !== null && item !== undefined);
  const meaningful = entries.filter(([key]) => !META_KEYS.has(key.toLowerCase()));
  const source = meaningful.length > 0 ? meaningful : entries;
  const sections = source
    .map(([key, item]) => {
      const body = markdownForValue(item, depth + 1, key);
      if (!body) return '';
      if (TEXT_KEYS.has(key.toLowerCase())) {
        return key === 'text' || key === 'content' ? body : `### ${labelFor(key)}\n\n${body}`;
      }
      return body.startsWith('### ') ? body : `### ${labelFor(key)}\n\n${body}`;
    })
    .filter(Boolean);
  return sections.join('\n\n');
}

function parseTagged(value: string): string | undefined {
  const tagPattern = /<(analysis|reasoning|thinking|thought|summary|plan|decision|rationale)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const sections: string[] = [];
  for (const match of value.matchAll(tagPattern)) {
    const name = match[1];
    const body = match[2]?.trim();
    if (name && body) sections.push(`### ${labelFor(name)}\n\n${body}`);
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

function parseLabeled(value: string): string | undefined {
  const pattern = /^(analysis|reasoning|thinking|thought|summary|plan|decision|rationale)\s*:\s*(.*)$/gim;
  const matches = [...value.matchAll(pattern)];
  if (matches.length === 0) return undefined;
  const sections: string[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const name = match?.[1];
    const inline = match?.[2]?.trim() ?? '';
    const start = (match?.index ?? 0) + (match?.[0]?.length ?? 0);
    const end = matches[index + 1]?.index ?? value.length;
    const continuation = value.slice(start, end).trim();
    const body = [inline, continuation].filter(Boolean).join('\n');
    if (name && body) sections.push(`### ${labelFor(name)}\n\n${body}`);
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

function traceSummary(markdown: string): string {
  const text = markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*>]\s+/gm, '')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= 220) return text;
  const sentence = text.slice(0, 220).match(/^(.{60,220}?[.!?])(?:\s|$)/)?.[1];
  return `${sentence ?? text.slice(0, 217).trimEnd()}…`;
}

/** Convert provider reasoning into a safe readable form without assuming one adapter schema. */
export function parseReasoningTrace(raw: string): ReadableReasoningTrace {
  const source = stripOuterFence(raw);
  const json = tryJson(source);
  if (json !== undefined) {
    const markdown = markdownForValue(json).trim() || source;
    return { markdown, summary: traceSummary(markdown), format: 'json' };
  }
  const jsonLines = tryJsonLines(source);
  if (jsonLines !== undefined) {
    const markdown = markdownForValue(jsonLines).trim() || source;
    return { markdown, summary: traceSummary(markdown), format: 'json' };
  }
  const tagged = parseTagged(source);
  if (tagged) return { markdown: tagged, summary: traceSummary(tagged), format: 'tagged' };
  const labeled = parseLabeled(source);
  if (labeled) return { markdown: labeled, summary: traceSummary(labeled), format: 'tagged' };
  const format = /(^|\n)\s*(?:#{1,3}\s|[-*]\s|\d+[.)]\s|>\s)/.test(source) ? 'markdown' : 'plain';
  return { markdown: source, summary: traceSummary(source), format };
}
