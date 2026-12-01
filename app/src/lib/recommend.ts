/** A dispatch either marks the option the worker would take or says why none can be recommended; a recommendable, reversible step is not a question. */
export const MARK = /[（(]推奨[)）]/;
export function requireRecommendation(options: string[], noRecommend?: string): void {
  const marked = options.filter((o) => MARK.test(o)).length;
  if (marked > 1) throw new Error("mark at most one option （推奨）");
  if (!marked && !noRecommend?.trim()) throw new Error("mark the recommended option （推奨）, or pass --no-recommend <why no option can be recommended>");
}
