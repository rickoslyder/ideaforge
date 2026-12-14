import type { QuickCapture } from "@/lib/db/types";

type Capture = Pick<
  QuickCapture,
  "id" | "title" | "idea" | "source_url" | "selected_text" | "tags"
>;
const stop = new Set(
  "these those about where which their there could should would might really using first other https create project build making".split(
    " ",
  ),
);
function terms(c: Capture) {
  const text = [c.title, c.idea, c.selected_text?.slice(0, 1200)]
    .join(" ")
    .toLowerCase();
  return new Set([
    ...(text.match(/[a-z0-9]{5,}/g) || []).filter((w) => !stop.has(w)),
    ...(c.tags || [])
      .map((t) => "#" + t.trim().toLowerCase())
      .filter((t) => t.length > 1),
  ]);
}
// Rank repeated topics transparently. Repetition in a personal inbox is a
// discovery aid and is never represented as market demand.
export function opportunities<T extends Capture>(captures: T[]) {
  const index = new Map<string, Set<string>>();
  const words = captures.map((c) => {
    const tokens = terms(c);
    for (const token of Array.from(tokens)) {
      if (!index.has(token)) index.set(token, new Set());
      index.get(token)!.add(c.id);
    }
    return tokens;
  });
  return captures
    .map((capture, i) => {
      const matches = Array.from(words[i]).filter(
        (word) => index.get(word)!.size > 1,
      );
      const counts = new Map<string, number>();
      for (const word of matches)
        index.get(word)!.forEach((id) => {
          if (id !== capture.id)
            counts.set(
              id,
              (counts.get(id) || 0) + (word.startsWith("#") ? 2 : 1),
            );
        });
      const related = captures.filter((c) => (counts.get(c.id) || 0) >= 2);
      const sources = new Set(
        [capture, ...related]
          .map((c) => c.source_url?.split("#")[0])
          .filter(Boolean),
      );
      return {
        capture,
        related,
        sources: sources.size,
        topics: matches
          .filter((word) => related.some((c) => index.get(word)!.has(c.id)))
          .slice(0, 6),
      };
    })
    .sort(
      (a, b) => b.related.length - a.related.length || b.sources - a.sources,
    );
}
