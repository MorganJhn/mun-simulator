/**
 * Wire types for the Exa search API (`POST https://api.exa.ai/search`), per the
 * canonical Search API Reference response schema. Types only — no runtime code.
 * @module @deepseek-ai/dsh-web-search-exa/types
 */
/** One entry of Exa's flat `results[]`. */
export interface ExaResult {
    title?: string | null;
    url: string;
    id?: string;
    publishedDate?: string | null;
    author?: string | null;
    image?: string;
    favicon?: string;
    /** Full page content as markdown, when `contents.text` was requested. */
    text?: string;
    /** Key excerpts, when `contents.highlights` was requested. */
    highlights?: string[];
    highlightScores?: number[];
    /** LLM-generated summary, when `contents.summary` was requested. */
    summary?: string;
}
/** One grounding citation (`output.grounding[].citations[]`). */
export interface ExaCitation {
    url?: string;
    title?: string;
}
/** One field-level grounding entry (`output.grounding[]`). */
export interface ExaGrounding {
    field?: string;
    citations?: ExaCitation[];
    confidence?: 'low' | 'medium' | 'high';
}
/** Synthesized output, present when `outputSchema` was requested. */
export interface ExaOutput {
    /** String for `{"type": "text"}` schemas; otherwise an object matching the schema. */
    content?: string | Record<string, unknown> | unknown[];
    grounding?: ExaGrounding[];
}
/** Exa's search response envelope. */
export interface ExaSearchResponse {
    requestId?: string;
    searchType?: string;
    results?: ExaResult[];
    output?: ExaOutput;
    costDollars?: {
        total?: number;
    };
}
/** Exa's error response envelope (canonical shape: `{ "error": "..." }`). */
export interface ExaError {
    error?: string;
    message?: string;
}
