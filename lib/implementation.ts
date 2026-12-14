import type { LocalProject } from "./local-db/schema";
import { parsePlan } from "./parsers/plan-steps";

export const fields = [
  "Goals",
  "Non-goals",
  "Constraints",
  "Assumptions",
  "Competing approaches",
  "Acceptance checks",
  "Unresolved decisions",
] as const;
export type Notes = Partial<Record<(typeof fields)[number], string>>;
export type Evidence = {
  requirement?: string;
  dependencies?: string;
  commit?: string;
  verification?: string;
};
export type Source = { heading: string; model: string };
export type Revision = {
  date: string;
  reason: string;
  request: string;
  spec: string;
  plan: string;
  notes: Notes;
  evidence: Record<string, Evidence>;
  sources: Source[];
};
export type Handoff = {
  notes?: Notes;
  evidence?: Record<string, Evidence>;
  sources?: Source[];
  versions?: Revision[];
  baseline?: Revision;
};
export function revision(p: LocalProject, reason: string): Revision {
  const h = p.specConfig?.handoff;
  return {
    date: new Date().toISOString(),
    reason,
    request: p.requestContent || p.initialIdea || "",
    spec: p.specContent || "",
    plan: p.planContent || "",
    notes: h?.notes || {},
    evidence: h?.evidence || {},
    sources: h?.sources || [],
  };
}
export function archive(h: Handoff, version: Revision): Handoff {
  const versions = [...(h.versions || []), version].slice(-6);
  while (
    versions.length > 1 &&
    new TextEncoder().encode(JSON.stringify(versions)).length > 1500000
  )
    versions.shift();
  return { ...h, versions };
}
export function withHistory(p: LocalProject, updates: Partial<LocalProject>) {
  const changed = (
    ["requestContent", "specContent", "planContent"] as const
  ).filter((k) => updates[k] !== undefined && updates[k] !== p[k]);
  if (!changed.length) {
    if (
      updates.specConfig &&
      !updates.specConfig.handoff &&
      p.specConfig?.handoff
    )
      return {
        ...updates,
        specConfig: { ...updates.specConfig, handoff: p.specConfig.handoff },
      };
    return updates;
  }
  const prior = revision(
    p,
    "Before editing " + changed.join(", ").replaceAll("Content", ""),
  );
  let h = archive(
    { ...p.specConfig?.handoff, ...updates.specConfig?.handoff },
    prior,
  );
  if (
    !h.baseline &&
    ((prior.spec && changed.includes("requestContent")) ||
      (prior.plan && changed.includes("specContent")))
  )
    h.baseline = prior;
  if (changed.includes("specContent") && !updates.specConfig?.handoff?.sources)
    h.sources = [];
  return {
    ...updates,
    specConfig: {
      sections: [],
      ...p.specConfig,
      ...updates.specConfig,
      handoff: h,
    },
  };
}
export function sections(text: string) {
  const starts: number[] = [0];
  let fence = "";
  for (const m of Array.from(
    text.matchAll(/^([ \t]*```|[ \t]*~~~|#{1,2}\s+).*$/gm),
  )) {
    const marker = m[1].trim().slice(0, 3);
    if (marker === "~~~" || marker === "```") {
      if (!fence || marker === fence) fence = fence ? "" : marker;
      continue;
    }
    if (!fence && m.index) starts.push(m.index);
  }
  return starts
    .map((start, i) => {
      const end = starts[i + 1] ?? text.length,
        content = text.slice(start, end);
      return {
        start,
        end,
        content,
        heading:
          content
            .split("\n")[0]
            .replace(/^#+\s*/, "")
            .trim() || "Introduction",
      };
    })
    .filter((s) => s.content.trim());
}
export function changedLines(before: string, after: string) {
  const a = before.split("\n"),
    b = after.split("\n");
  let left = 0,
    right = 0;
  while (left < a.length && left < b.length && a[left] === b[left]) left++;
  while (
    right < a.length - left &&
    right < b.length - left &&
    a[a.length - right - 1] === b[b.length - right - 1]
  )
    right++;
  return {
    removed: a.slice(left, a.length - right).join("\n"),
    added: b.slice(left, b.length - right).join("\n"),
  };
}
export function affected(
  change: ReturnType<typeof changedLines>,
  text: string,
) {
  const words = new Set(
    text.toLowerCase().match(new RegExp("[\\p{L}\\p{N}]{4,}", "gu")),
  );
  return (
    (change.removed + " " + change.added)
      .toLowerCase()
      .match(new RegExp("[\\p{L}\\p{N}]{4,}", "gu")) || []
  ).some((w) => words.has(w));
}
export function tasks(plan: string) {
  const seen = new Map<string, number>();
  return parsePlan(plan).flatMap((step) =>
    (step.tasks.length
      ? step.tasks
      : [{ title: step.title, completed: false }]
    ).map((t) => {
      const name = step.title + " / " + t.title;
      const n = (seen.get(name) || 0) + 1;
      seen.set(name, n);
      return {
        key: name + (n > 1 ? " #" + n : ""),
        dependencies: step.dependencies?.join(", "),
        completed: t.completed,
      };
    }),
  );
}
export function packet(p: LocalProject) {
  const v = revision(p, "Export"),
    h = p.specConfig?.handoff;
  const taskLines = tasks(v.plan).map((t) => {
    const e = v.evidence[t.key];
    return [
      "- [" + (t.completed ? "x" : " ") + "] " + t.key,
      "  - Requirement " + (e?.requirement || "unlinked"),
      "  - Depends on " + (e?.dependencies || t.dependencies || "unspecified"),
      "  - Commit " + (e?.commit || "unrecorded"),
      "  - Verification " + (e?.verification || "outstanding"),
    ].join("\n");
  });
  return [
    "# " + p.name + " · Implementation packet v1",
    "Exported " + v.date,
    "Baseline " +
      (h?.baseline?.reason === "Approved baseline"
        ? h.baseline.date
        : "unapproved"),
    h?.baseline &&
    (v.request !== h.baseline.request ||
      v.spec !== h.baseline.spec ||
      v.plan !== h.baseline.plan ||
      JSON.stringify(v.notes) !== JSON.stringify(h.baseline.notes))
      ? "Review pending changes before implementation."
      : "",
    ...fields.map((k) => "## " + k + "\n" + (v.notes[k] || "Undecided")),
    "## Request",
    v.request,
    "## Specification",
    v.spec,
    "## Section sources",
    ...v.sources.map((s) => "- " + s.heading + " — " + s.model),
    "## Implementation plan",
    v.plan,
    "## Task evidence",
    ...taskLines,
    "## Revision history",
    ...(h?.versions || []).map((x) => "- " + x.date + " · " + x.reason),
  ].join("\n\n");
}
