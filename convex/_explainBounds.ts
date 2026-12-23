import type { Explanation } from './explain';

/** Limits include UTF-8 JSON syntax, source text, diagnostics and metadata. */
export const EXPLAIN_OUTPUT_LIMITS = { decodedTokens: 256, bytes: 64 * 1024 } as const;
export const TRUNCATED_DIAGNOSTIC = 'Explanation truncated: output limit reached';
const encoder = new TextEncoder();
export const explanationBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/** Keep the same four manuals in input order on both sides of a rolling update. */
export function portabilityPages(data: Explanation) {
  const pages = new Map<string, { name: string; section: string; anchors: Set<string> }>();
  const tokens = data.stages.flatMap(stage => stage.tokens).sort((a, b) => a.start - b.start);
  for (const token of tokens) {
    if (token.kind !== 'option' || !token.page || !token.anchor) continue;
    const { name, section } = token.page;
    const key = `${name}(${section})`;
    if (!pages.has(key) && pages.size >= 4) continue;
    const page = pages.get(key) ?? { name, section, anchors: new Set<string>() };
    page.anchors.add(token.anchor);
    pages.set(key, page);
  }
  return pages;
}
