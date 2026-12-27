/**
 * search/query.ts - From what a person types to an FTS5 MATCH expression
 */

/**
 * Words that carry no search signal in a question. They are still searched
 * when the query holds nothing else.
 */
const QUERY_STOPWORDS = new Set(
  ("a an and are as at be been being but by can could did do does doing for from " +
    "had has have having he her hers him his how i if in into is it its itself me my " +
    "of on or our ours she should so some such than that the their theirs them then " +
    "there these they this those to us was we were what when where which while who " +
    "whom whose why will with would you your yours about after again before just").split(" ")
);

/**
 * Split a query on everything the `porter unicode61` tokenizer treats as a
 * boundary, so it tokenizes the same way the indexed text did. Without this,
 * "2026.4.10" collapsed to "2026410" and "node-llama-cpp" leaked into FTS5's
 * own grammar. Common words are dropped unless nothing else is left.
 */
export function queryTerms(query: string): string[] {
  const all = query
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0);
  // Apostrophes are boundaries in the index too: "didn't" is stored as didn + t.
  const useful = all.filter(
    (t) => !QUERY_STOPWORDS.has(t) && !/^(s|t|d|ll|re|ve|m|didn|don|doesn|isn|wasn|aren|won)$/.test(t)
  );
  return [...new Set(useful.length > 0 ? useful : all)];
}

/**
 * Build an FTS5 MATCH expression from a user query.
 *
 * Any word may match; bm25 puts the messages that hold more of the rarer words
 * first. Joining with AND meant every word of a question had to be in one
 * message, so 99% of full questions returned nothing (see
 * test/eval/locomo.eval.ts). To demand an exact run of words, quote it: every
 * "quoted phrase" must be present.
 *
 * Exported so `searchFiltered` builds its MATCH the same way.
 */
export function buildMemoryFTS5Query(query: string): string | null {
  const phrases: string[] = [];
  const rest = query.replace(/"([^"]+)"/g, (_, inner: string) => {
    const words = inner.split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
    if (words.length > 0) phrases.push(`"${words.join(" ").toLowerCase()}"`);
    return " ";
  });
  // Prefixes let "config" find "configuration"; on one or two letters they
  // would match half the index.
  const terms = queryTerms(rest).map((t) => (t.length > 2 ? `"${t}"*` : `"${t}"`));
  // "node-llama-cpp" or "src/memory.ts" also counts as one run of words, so
  // messages holding the whole name outrank ones holding its pieces.
  for (const name of rest.match(/[\p{L}\p{N}]+(?:[-_./:][\p{L}\p{N}]+)+/gu) ?? []) {
    terms.push(`"${name.split(/[^\p{L}\p{N}\p{M}]+/u).join(" ").toLowerCase()}"`);
  }
  const loose = terms.join(" OR ");
  if (phrases.length === 0) return loose || null;
  const must = phrases.join(" AND ");
  // The loose words only help ranking once the phrases are satisfied.
  return loose ? `${must} AND (${must} OR ${loose})` : must;
}

/**
 * Matches scoring under this share of the best match are dropped. Any word may
 * match, so without a floor one shared word would be enough to come back. On
 * LoCoMo 0.3 costs 0.6 points of session recall; see test/eval/locomo.eval.ts.
 */
export const WEAK_MATCH_FLOOR = 0.3;
