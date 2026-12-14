import { useState, useMemo } from "react";
import { compare, leaders, type Archive } from "@/lib/frontier";
import { sanitizeSafeHref } from "@/lib/primitives/url-safety";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
const unique = (rows: string[]) => Array.from(new Set(rows)).sort();
const fmt = (n: number) =>
  n.toLocaleString("en-GB", { maximumSignificantDigits: 4 });
export function History({ archive }: { archive: Archive }) {
  const { rows, models, pairs } = archive;
  const [name, setName] = useState("");
  const filtered = models.filter((m) =>
    [m.name, m.base, m.organization, m.domain]
      .join(" ")
      .toLowerCase()
      .includes(name.toLowerCase()),
  );

  const [metric, setMetric] = useState("p50 · human minutes");
  const [suite, setSuite] = useState("METR-Horizon-v1.1");
  const [setup, setSetup] = useState("");
  const [filter, setFilter] = useState("");
  const [provider, setProvider] = useState(false);
  const [before, setBefore] = useState("");
  const [count, setCount] = useState(40);
  const suites = useMemo(() => unique(rows.map((r) => r.suite)), [rows]);
  const pool = useMemo(
    () => rows.filter((r) => r.suite === suite),
    [rows, suite],
  );
  const metrics = unique(pool.map((r) => r.metric));
  const groups = useMemo(
    () => unique(pool.filter((r) => r.metric === metric).map((r) => r.setup)),
    [pool, metric],
  );
  const selected = groups.includes(setup)
    ? setup
    : groups.reduce(
        (best, next) =>
          pool.filter((r) => r.setup === next).length >
          pool.filter((r) => r.setup === best).length
            ? next
            : best,
        groups[0],
      );
  const data = pool.filter(
    (r) =>
      r.metric === metric &&
      r.setup === selected &&
      (!before || r.date <= before) &&
      (!provider || r.official) &&
      filter
        .toLowerCase()
        .split("|")
        .some((v) => r.model.toLowerCase().includes(v.trim())),
  );
  const plausible = leaders(data);
  const max = Math.max(0.01, ...data.map((r) => r.high ?? r.value));
  const chart = data.slice(-count).reverse();
  return (
    <section className="space-y-4">
      <h2 className="text-xl font-semibold">Historical benchmarks</h2>
      <p className="text-sm text-muted-foreground">
        Snapshot {archive.generated.slice(0, 10)} · Includes adapted data from{" "}
        <a className="underline" href="https://epoch.ai/benchmarks">
          Epoch AI, Capabilities &amp; benchmarking
        </a>{" "}
        and{" "}
        <a className="underline" href="https://epoch.ai/data/ai-models">
          AI models
        </a>{" "}
        under{" "}
        <a
          className="underline"
          href="https://creativecommons.org/licenses/by/4.0/"
        >
          CC BY 4.0
        </a>
        . Dates refer to models, not the date a score was known.
      </p>
      <details className="rounded border p-4">
        <summary className="cursor-pointer">
          Model catalog · {models.length.toLocaleString()} dated records
        </summary>
        <Input
          className="my-3"
          aria-label="Model catalog"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Search name, parent, organization or domain"
        />
        <p className="text-xs">
          Showing up to 100 of {filtered.length} · publication dates
        </p>
        {filtered.slice(0, 100).map((m, i) => (
          <div key={i} className="py-2 border-b text-sm break-words">
            <span className="text-muted-foreground">
              {m.date} · {m.organization} · {m.domain}{" "}
            </span>
            <strong>{m.name}</strong> {m.base && " · based on " + m.base} ·{" "}
            {m.access}{" "}
            {sanitizeSafeHref(m.link)?.startsWith("https://") && (
              <a
                className="underline"
                href={m.link}
                target="_blank"
                rel="noreferrer"
              >
                Source
              </a>
            )}
          </div>
        ))}
      </details>
      <details className="rounded border p-4">
        <summary className="cursor-pointer">
          Archived variant comparisons · {pairs.length} metric pairs
        </summary>
        <p className="text-sm py-2">
          Hugging Face model cards identify a single parent. Each pair shares
          leaderboard version, precision and template setting. Parent training
          revision and causality are unverified.
        </p>
        {pairs.map((r) => (
          <p
            className="text-sm py-2 border-b break-all"
            key={r.revision + r.metric + r.setup}
          >
            {r.parent} ({r.baseRevision.slice(0, 10)}) → {r.variant} (
            {r.revision.slice(0, 10)}) · {r.setup} · {r.metric} ·{" "}
            {fmt(r.before)} → {fmt(r.after)}
          </p>
        ))}
      </details>
      <p className="text-sm text-muted-foreground">
        {rows.length.toLocaleString()} archived measurements. Each view holds
        benchmark, metric and evaluation setup constant. Hub dates describe
        uploads. Historical results cannot enter the alert queue.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <label>
          Benchmark
          <select
            className="block rounded border bg-background p-2 w-full"
            value={suite}
            onChange={(e) => {
              setSuite(e.target.value);
              setMetric(
                unique(
                  rows
                    .filter((r) => r.suite === e.target.value)
                    .map((r) => r.metric),
                )[0],
              );
              setSetup("");
              setProvider(false);
            }}
          >
            {suites.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Metric
          <select
            className="block rounded border bg-background p-2 w-full"
            value={metric}
            onChange={(e) => setMetric(e.target.value)}
          >
            {metrics.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Evaluation setup
          <select
            className="block rounded border bg-background p-2 w-full"
            value={selected}
            onChange={(e) => setSetup(e.target.value)}
          >
            {groups.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          Models
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Compare families with | e.g. gpt | claude"
          />
        </label>
        <label>
          Through
          <Input
            type="date"
            value={before}
            onChange={(e) => setBefore(e.target.value)}
          />
        </label>
        {suite.startsWith("Open") && (
          <label className="self-center">
            <input
              type="checkbox"
              checked={provider}
              onChange={(e) => setProvider(e.target.checked)}
            />{" "}
            Official providers only
          </label>
        )}
      </div>
      <p className="text-sm">
        {data.length} measurements · {metric} · most recent first
      </p>
      {data.length >= 2 && (
        <p className="rounded-md bg-muted p-3 text-sm">
          First to last in selection · {fmt(data[0].value)} →{" "}
          {fmt(data[data.length - 1].value)} ·{" "}
          {compare(data[0], data[data.length - 1])}
        </p>
      )}
      {data[0]?.superseded && (
        <p>Retired benchmark · replaced by {data[0].superseded}</p>
      )}
      {plausible.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer">
            {plausible.length} possible leaders in this historical selection
          </summary>
          <p>
            Upper bound at least as high as the largest lower bound. This
            descriptive screen makes no claim of statistical significance.
          </p>
          {plausible.map((r) => (
            <p key={r.model + r.revision}>
              {r.model} · {fmt(r.value)}
            </p>
          ))}
        </details>
      )}
      <div className="divide-y">
        {chart.map((r) => (
          <article key={r.model + r.revision} className="py-3 space-y-1">
            <div className="flex items-start gap-4 justify-between text-sm">
              <div className="break-all">
                <strong>{r.model}</strong> · {r.basis} {r.date}
              </div>
              <span className="tabular-nums shrink-0">{fmt(r.value)}</span>
            </div>
            <div className="relative h-2 rounded bg-muted" aria-hidden>
              <div
                className="h-full bg-teal-600 rounded"
                style={{ width: (100 * r.value) / max + "%" }}
              />
              {r.low != null && r.high != null && (
                <div
                  className="absolute top-0 h-2 border-x-2 border-foreground bg-foreground/30"
                  style={{
                    left: (100 * r.low) / max + "%",
                    width: (100 * (r.high - r.low)) / max + "%",
                  }}
                />
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              {r.low != null && r.high != null
                ? "Interval " + fmt(r.low) + " – " + fmt(r.high)
                : "No interval supplied"}{" "}
              ·{" "}
              <a
                href={sanitizeSafeHref(r.source) || undefined}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Dataset
              </a>{" "}
              · {r.revision.slice(0, 12)} {r.tested && " · tested " + r.tested}
            </div>
          </article>
        ))}
      </div>
      {chart.length < data.length && (
        <Button variant="outline" onClick={() => setCount(count + 80)}>
          Show older results
        </Button>
      )}
    </section>
  );
}
