export interface Claim {
  id: string;
  model: string;
  title: string;
  lane: string;
  grade: string;
  status: string;
  eligible: boolean;
  date?: string;
  published?: string;
  tags?: string[];
  link?: string;
  baseline?: string;
  delta?: string;
  applies?: string;
  references?: string[];
}
export interface Finding {
  id: string;
  source: string;
  title: string;
  link: string;
  date: string;
  version?: string;
  kind?: string;
  revision?: string;
  license?: string;
}
export interface Receipt {
  stage: number;
  date: string;
  revision: string;
  matches: Finding[];
  related: string[];
  benchmarks?: {
    suite: string;
    metric: string;
    value: number;
    revision: string;
  }[];
  claims?: string[];
}
export interface Signal {
  generated: string;
  indexDate: string;
  fresh: boolean;
  bank: Claim[];
  reviewQueue?: { id: string; claim: string; terms: string[] }[];
  alerts: Record<string, string>;
  items: Record<string, Finding>;
  tracks: Record<string, { done: number[]; runs: Receipt[]; error?: string }>;
  health: Record<
    string,
    { ok: boolean; last?: string; error?: string; count?: number }
  >;
  mirrorErrors: string[];
  hype?: {
    ok: boolean;
    reasons?: string[];
    lastSynthesisDate: string;
    pendingCount: number;
    overdueSourceCount: number;
  };
  evaluations: {
    date: string;
    base: string;
    variant: string;
    results: {
      axis: string;
      model: string;
      answer: string;
      seconds: number;
      residentVramBytes?: number;
      stop: string;
    }[];
  }[];
}
export interface Measurement {
  tested?: string;
  superseded?: string;
  model: string;
  revision: string;
  date: string;
  basis: string;
  suite: string;
  metric: string;
  value: number;
  low?: number;
  high?: number;
  setup: string;
  source: string;
  official: boolean;
}
export interface Watch {
  id: string;
  name: string;
  reason: string;
  status: string;
  test: string;
  target: string;
  focus: string;
}
export interface Decision {
  key: string;
  at: string;
  action: string;
  note: string;
  summary: string;
}
export type Journal = { watches: Watch[]; decisions: Decision[] };
export function feedRoot(host: string) {
  if (!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:15443$/.test(host))
    throw Error("Use the private Tailscale host supplied by your collector.");
  return "https://" + host;
}
export function eligible(c: Claim, now = Date.now()) {
  const days = (now - Date.parse(c.date || "")) / 86400000;
  return (
    c.eligible &&
    c.status === "approved" &&
    c.lane === "frontier" &&
    ["independently-replicated", "partner-verified"].includes(c.grade) &&
    days >= 0 &&
    days < 91 &&
    now >= Date.parse(c.published || "") &&
    now - Date.parse(c.published || "") < 91 * 86400000 &&
    !!c.delta &&
    !!c.baseline &&
    !!c.link?.startsWith("https://")
  );
}
const stop = new Set(
  "model models evaluation native using with agent agents this that from have this cost time your about project target test".split(
    " ",
  ),
);
function terms(text: string) {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(
      (x) => !stop.has(x),
    ),
  );
}
export function match(c: Claim, w: Watch) {
  const constraint = terms(w.reason);
  const tags = terms((c.tags || []).join(" "));
  const words = terms([c.title, c.baseline, c.delta].join(" "));
  const matches = Array.from(constraint).filter(
    (x) => tags.has(x) || words.has(x),
  );
  return matches.some((x) => tags.has(x)) && matches.length >= 2 ? matches : [];
}
export function experiment(c: Claim, w: Watch) {
  return [
    w.name,
    w.status + " · " + w.reason,
    c.model + " · " + c.grade + " · " + c.date,
    c.title,
    c.link,
    "Earlier approach — " + c.baseline,
    "What changed — " + c.delta,
    "Test — " +
      (w.test ||
        "Compare the same ten representative cases with the current workflow. Record errors, elapsed time and total cost."),
    "Accept if — " +
      (w.target ||
        "Quality is at least as good with no new critical errors and time or cost falls by at least 20%."),
    "Evidence reference — " + c.id,
  ].join("\n\n");
}
export function compare(a: Measurement, b: Measurement) {
  if (
    a.suite !== b.suite ||
    a.setup !== b.setup ||
    a.metric !== b.metric ||
    a.basis !== b.basis
  )
    return "Different protocols";
  if (a.date >= b.date) return "No chronological ordering";
  if (a.high == null || b.high == null || a.low == null || b.low == null)
    return "Descriptive only · no intervals";
  if (a.high < b.low) return "Higher · separated intervals";
  if (b.high < a.low) return "Lower · separated intervals";
  return "Overlapping intervals";
}

export interface Archive {
  generated: string;
  models: {
    name: string;
    date: string;
    domain: string;
    base: string;
    organization: string;
    access: string;
    link: string;
  }[];
  rows: Measurement[];
  pairs: {
    parent: string;
    variant: string;
    metric: string;
    setup: string;
    baseRevision: string;
    revision: string;
    before: number;
    after: number;
  }[];
}
// An observed lead in a single series is never evidence for changing the live bank.
export function leaders(rows: Measurement[]) {
  if (!rows.length) return [];
  const latest = rows.reduce((best, row) =>
    row.value > best.value ? row : best,
  );
  if (
    rows.some(
      (r) =>
        r.setup !== latest.setup ||
        r.metric !== latest.metric ||
        r.suite !== latest.suite ||
        r.basis !== latest.basis ||
        r.high == null ||
        r.low == null,
    )
  )
    return [];
  const threshold = Math.max(...rows.map((r) => r.low!));
  return rows.filter((r) => r.high! >= threshold);
}
