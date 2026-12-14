"use client";
import { useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useLocalProjects } from "@/lib/local-db/hooks";
import { useProjects } from "@/hooks/use-projects";
import { useCaptures } from "@/hooks/use-captures";
import { sanitizeSafeHref } from "@/lib/primitives/url-safety";
import {
  eligible,
  experiment,
  feedRoot,
  match,
  type Journal,
  type Archive,
  type Signal,
  type Watch,
} from "@/lib/frontier";
import { History } from "./history";

const empty = {
  id: "",
  name: "",
  status: "Deferred",
  reason: "",
  test: "",
  target: "",
  focus: "",
};
const tabs = [
  "Review",
  "Projects",
  "History",
  "Discovery",
  "Releases",
  "Decisions",
];
function Source({ url, label }: { url?: string; label: string }) {
  const href = sanitizeSafeHref(url);
  return href?.startsWith("https://") ? (
    <a
      className="underline underline-offset-2 break-words"
      href={href}
      target="_blank"
      rel="noreferrer"
    >
      {label}
    </a>
  ) : (
    <span>{label}</span>
  );
}
export default function Page() {
  const { userId } = useAuth();
  return userId ? <Workspace key={userId} owner={userId} /> : null;
}
function Workspace({ owner }: { owner: string }) {
  const storage = "frontier-v1:" + owner;
  const [journal, setJournal] = useState<Journal>({
    watches: [],
    decisions: [],
  });
  const [host, setHost] = useState("");
  const [root, setRoot] = useState("");
  const [signal, setSignal] = useState<Signal>();
  const [rows, setRows] = useState<Archive>();
  const [error, setError] = useState("");
  const [tab, setTab] = useState("Review");
  const [source, setSource] = useState("");
  const [limit, setLimit] = useState(60);
  const [term, setTerm] = useState("");
  const [w, setWatch] = useState<Watch>(empty);
  const [busy, setBusy] = useState("");
  const projects = useLocalProjects(owner);
  const { captures } = useCaptures();
  const { createProject } = useProjects();
  useEffect(() => {
    try {
      const saved = localStorage.getItem(storage);
      if (saved) setJournal(JSON.parse(saved));
      const paired = localStorage.getItem(storage + ":host") || "";
      const incoming = new URLSearchParams(location.hash.slice(1)).get(
        "frontier",
      );
      setHost(incoming || paired);
      if (paired && (!incoming || paired === incoming))
        setRoot(feedRoot(paired));
    } catch {
      setError("Could not read your local workspace. Check site storage.");
    }
  }, [storage]);
  useEffect(() => {
    if (!root) return;
    const controller = new AbortController();
    const refresh = async () => {
      try {
        const result = await fetch(root + "/signal.json", {
          signal: controller.signal,
          credentials: "omit",
          cache: "no-store",
        });
        if (!result.ok) throw Error();
        const body: Signal = await result.json();
        if (!Array.isArray(body.bank) || !body.health || !body.items)
          throw Error();
        setSignal(body);
        setError("");
        localStorage.setItem(storage + ":host", new URL(root).host);
      } catch {
        if (!controller.signal.aborted) {
          setSignal(undefined);
          setError(
            "Private feed unavailable. Check your tailnet connection and the collector identity.",
          );
        }
      }
    };
    void refresh();
    const timer = setInterval(refresh, 30 * 60 * 1000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [root, storage]);
  useEffect(() => {
    if (tab !== "History" || !root || rows) return;
    const c = new AbortController();
    fetch(root + "/history.json", { signal: c.signal, credentials: "omit" })
      .then((r) => r.json())
      .then((data) => {
        if (!Array.isArray(data.rows)) throw Error();
        setRows(data);
      })
      .catch(() => {
        if (!c.signal.aborted) setError("History could not be loaded.");
      });
    return () => c.abort();
  }, [tab, root, rows]);
  function save(next: Journal) {
    try {
      localStorage.setItem(storage, JSON.stringify(next));
      setJournal(next);
      return true;
    } catch {
      setError("Storage is full. Export the journal before removing data.");
      return false;
    }
  }
  function record(key: string, action: string, summary: string, note = "") {
    return save({
      ...journal,
      decisions: [
        { key, action, summary, note, at: new Date().toISOString() },
        ...journal.decisions,
      ],
    });
  }
  const fresh =
    signal?.fresh && Date.now() - Date.parse(signal.generated) < 48 * 3600000;
  const claims = fresh ? signal.bank.filter((c) => eligible(c)) : [];
  const existing = projects
    .filter((p) => !p.initialIdea?.includes("Evidence reference — "))
    .map((p) => ({
      ...empty,
      id: "project:" + p.localId,
      name: p.name,
      status: "Active",
      reason: [p.initialIdea, p.requestContent, p.specContent, p.planContent]
        .filter(Boolean)
        .join(" ")
        .slice(0, 8000),
    }));
  const inbox = captures.map((p) => ({
    ...empty,
    id: "capture:" + p.id,
    name: p.title,
    status: "Capture",
    reason: [p.idea, p.selected_text, p.tags?.join(" ")]
      .join(" ")
      .slice(0, 4000),
  }));
  const watches = [...journal.watches, ...existing, ...inbox].filter(
    (v, i, a) => a.findIndex((x) => x.id === v.id) === i,
  );
  const matches = claims
    .flatMap((c) =>
      watches.flatMap((project) => {
        const why = match(c, project);
        const key = JSON.stringify([
          c.id,
          project.id,
          project.reason,
          project.test,
          project.target,
        ]);
        return why.length ? [{ c, project, why, key }] : [];
      }),
    )
    .filter((m) => !journal.decisions.some((d) => d.key === m.key));
  const discoveries = Object.values(signal?.items || {})
    .filter(
      (r) =>
        (!source || r.source === source) &&
        r.title.toLowerCase().includes(term.toLowerCase()),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <header className="space-y-2">
        <h1 className="text-3xl font-semibold">Capability history</h1>
        <p className="text-muted-foreground">
          Revisit project constraints as the evidence changes. Review each match
          before creating a project.
        </p>
      </header>
      {!signal ? (
        <form
          className="rounded-lg border p-5 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            try {
              const next = feedRoot(host);
              if (root === next) location.reload();
              else setRoot(next);
            } catch (err) {
              setError(String(err));
            }
          }}
        >
          <h2 className="font-semibold">Connect your private collector</h2>
          <p className="text-sm">
            The browser reads your tailnet feed directly. Project text stays in
            IdeaForge. Use a host you control.
          </p>
          <Input
            aria-label="Private collector"
            value={host}
            onChange={(e) => setHost(e.target.value.trim())}
            placeholder="host.tailnet.ts.net:15443"
          />
          <Button>Connect</Button>
        </form>
      ) : (
        <div className="flex flex-wrap gap-3 justify-between items-center rounded-lg border p-4 text-sm">
          <span>
            {signal.bank.length} bank entries · {claims.length} for review ·{" "}
            {matches.length} matches ·{" "}
            {new Date(signal.generated).toLocaleString()}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              localStorage.removeItem(storage + ":host");
              setSignal(undefined);
              setRoot("");
              setRows(undefined);
              setHost("");
              history.replaceState(null, "", location.pathname);
            }}
          >
            Disconnect
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <nav className="flex flex-wrap gap-1">
        {tabs.map((t) => (
          <Button
            key={t}
            size="sm"
            variant={tab === t ? "default" : "ghost"}
            onClick={() => setTab(t)}
          >
            {t}
          </Button>
        ))}
      </nav>
      {tab === "Projects" && (
        <section className="space-y-4">
          <h2 className="text-xl font-semibold">What stopped this project?</h2>
          <p className="text-sm text-muted-foreground">
            Active projects and inbox captures are matched automatically. Add a
            dormant repository, rejected idea or specific blocker below. Your
            watch list and decisions stay in this browser.
          </p>
          <form
            className="grid gap-3 rounded-lg border p-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!w.reason.trim() || !w.name.trim()) return;
              if (
                save({
                  ...journal,
                  watches: [
                    { ...w, id: w.id || crypto.randomUUID() },
                    ...journal.watches.filter((v) => v.id !== w.id),
                  ],
                })
              ) {
                setWatch(empty);
                setTab("Review");
              }
            }}
          >
            <Input
              required
              placeholder="Project name"
              aria-label="Project name"
              value={w.name}
              onChange={(e) => setWatch({ ...w, name: e.target.value })}
            />
            <select
              aria-label="Project status"
              className="rounded border bg-background p-2"
              value={w.status}
              onChange={(e) => setWatch({ ...w, status: e.target.value })}
            >
              {["Active", "Capture", "Deferred", "Abandoned", "Rejected"].map(
                (v) => (
                  <option key={v}>{v}</option>
                ),
              )}
            </select>
            <Textarea
              required
              aria-label="Constraint"
              placeholder="Why was it deferred? e.g. Video verification required manual review of every episode."
              value={w.reason}
              onChange={(e) => setWatch({ ...w, reason: e.target.value })}
            />
            {(["test", "target", "focus"] as const).map((field, i) => (
              <Input
                key={field}
                aria-label={field}
                value={w[field]}
                placeholder={
                  [
                    "Smallest useful experiment",
                    "Pass criterion and budget",
                    "Mindsight Focus ID for Athena (optional)",
                  ][i]
                }
                onChange={(e) => setWatch({ ...w, [field]: e.target.value })}
              />
            ))}
            <Button>Save and review</Button>
          </form>
          {watches.map((v) => (
            <div key={v.id} className="flex items-center justify-between gap-3">
              <span>
                {v.name} · {v.status}
              </span>
              <div>
                <Button size="sm" variant="outline" onClick={() => setWatch(v)}>
                  Edit
                </Button>
                {journal.watches.includes(v) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      save({
                        ...journal,
                        watches: journal.watches.filter((x) => x.id !== v.id),
                      })
                    }
                  >
                    Remove watch
                  </Button>
                )}
              </div>
            </div>
          ))}
        </section>
      )}
      {signal && tab === "Review" && (
        <section className="space-y-4">
          {!fresh && (
            <p role="alert">
              The bank mirror or collector is stale. Review suggestions are
              paused.
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            Recent approved claims with partner or independent evidence. These
            are candidates for a test. They do not establish demand or global
            leadership.
          </p>
          {!matches.length && (
            <p>
              No unreviewed matches.{" "}
              <button className="underline" onClick={() => setTab("Projects")}>
                Add a constraint
              </button>
            </p>
          )}
          {matches.map(({ key, c, project, why }) => {
            const plan = experiment(c, project);
            return (
              <article key={key} className="space-y-3 p-5 border rounded-lg">
                <p className="text-sm text-teal-700 dark:text-teal-300">
                  {project.status} · matched {why.join(", ")}
                </p>
                <h3 className="text-xl font-semibold">{project.name}</h3>
                <p className="whitespace-pre-line text-sm break-words">
                  {plan}
                </p>
                <div className="flex gap-2 flex-wrap">
                  <Button
                    disabled={!!busy}
                    onClick={async () => {
                      setBusy(key);
                      try {
                        const p = await createProject({
                          name: "Test · " + project.name,
                          initialIdea: plan,
                        });
                        record(key, "Started", plan, p.localId);
                      } catch {
                        setError("Could not create the experiment.");
                      } finally {
                        setBusy("");
                      }
                    }}
                  >
                    Create experiment
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => record(key, "Deferred", plan)}
                  >
                    Defer
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => record(key, "Rejected", plan)}
                  >
                    Reject
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      navigator.clipboard
                        .writeText(plan)
                        .catch(() =>
                          setError(
                            "Clipboard unavailable. Select the experiment text to copy.",
                          ),
                        )
                    }
                  >
                    Copy for Mindsight
                  </Button>
                  {project.focus && (
                    <Source
                      url={
                        "https://athena.rbnk.uk/practice?tab=shelf#" +
                        new URLSearchParams({
                          focus: project.focus,
                          project: project.name,
                        })
                      }
                      label="Open Athena with Focus"
                    />
                  )}
                </div>
              </article>
            );
          })}
          <h2 className="font-semibold text-lg">Evidence to review</h2>
          {claims.map((c) => (
            <details key={c.id} className="border rounded-lg p-4">
              <summary className="cursor-pointer">
                {signal.alerts[c.id] && "New · "}
                {c.model} · {c.grade} · {c.date}
                <p>{c.title}</p>
              </summary>
              <p className="mt-3">{c.baseline}</p>
              <p className="my-2">{c.delta}</p>
              <p>{c.applies}</p>
              <Source url={c.link} label="Original evidence" />
              {!!c.references?.length && (
                <div className="mt-3 text-xs break-all">
                  Possible context in Gbrain
                  {c.references.map((v) => (
                    <div
                      key={v}
                      className="flex items-center justify-between gap-2"
                    >
                      <span>{v}</span>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setWatch({
                            ...empty,
                            name: v.split("/").at(-1) || v,
                            reason: "",
                            test: "Review " + v + " against " + c.id,
                          });
                          setTab("Projects");
                        }}
                      >
                        Track constraint
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </details>
          ))}
          <details>
            <summary className="cursor-pointer">
              All bank entries including unverified proposals
            </summary>
            {signal.bank.map((c) => (
              <p key={c.id} className="my-3 text-sm">
                {c.status} · {c.grade} · {c.model} · {c.title}
              </p>
            ))}
          </details>
        </section>
      )}
      {tab === "History" &&
        (rows ? (
          <History archive={rows} />
        ) : (
          <p>
            {root ? "Loading archived results…" : "Connect to see the archive."}
          </p>
        ))}
      {signal && tab === "Discovery" && (
        <section className="space-y-4">
          <p>
            Unverified leads · {discoveries.length} results. These never trigger
            project alerts.
          </p>
          {signal.hype && !signal.hype.ok && (
            <p role="status">
              HypeDelta degraded · {signal.hype.pendingCount} pending · last
              synthesis {signal.hype.lastSynthesisDate}
            </p>
          )}
          <details>
            <summary className="cursor-pointer">
              Feed health ·{" "}
              {Object.values(signal.health).filter((h) => !h.ok).length}{" "}
              unavailable · {signal.mirrorErrors.length} mirror errors
            </summary>
            {Object.entries(signal.health).map(([k, v]) => (
              <p className="text-sm" key={k}>
                {k} · {v.ok ? v.count + " received" : v.error} · last success{" "}
                {v.last || "unknown"}
              </p>
            ))}
          </details>
          <div className="flex flex-wrap gap-2">
            <select
              aria-label="Feed"
              className="bg-background border p-2 rounded"
              value={source}
              onChange={(e) => setSource(e.target.value)}
            >
              <option value="">All feeds</option>
              {Array.from(
                new Set(Object.values(signal.items).map((r) => r.source)),
              )
                .sort()
                .map((v) => (
                  <option key={v}>{v}</option>
                ))}
            </select>
            <Input
              className="max-w-sm"
              aria-label="Search discoveries"
              placeholder="Search papers, models and releases"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
          </div>
          <details>
            <summary className="cursor-pointer">
              Related evidence to investigate ·{" "}
              {signal.reviewQueue?.length || 0}
            </summary>
            {signal.reviewQueue?.map((q) => (
              <p className="text-sm my-3" key={q.id + q.claim}>
                {q.claim} · shared terms {q.terms.join(", ")} ·{" "}
                <Source
                  url={signal.items[q.id]?.link}
                  label={signal.items[q.id]?.title || q.id}
                />
              </p>
            ))}
          </details>
          {discoveries.slice(0, limit).map((r) => (
            <p key={r.id} className="text-sm break-all">
              {r.source} · {r.date} · <Source url={r.link} label={r.title} />
            </p>
          ))}
          {discoveries.length > limit && (
            <Button variant="outline" onClick={() => setLimit(limit + 60)}>
              Show more leads
            </Button>
          )}
        </section>
      )}
      {signal && tab === "Releases" && (
        <section className="space-y-4">
          <p>
            Publication and Hub upload checks on days 0, 3, 7, 14 and 30.
            Declared derivatives require separate testing. An upload date may
            precede public release.
          </p>
          {signal.evaluations.map((v) => (
            <details key={v.date}>
              <summary>
                {v.base} vs {v.variant} · {v.date}
              </summary>
              {v.results.map((r) => (
                <p className="my-2 text-sm" key={r.axis + r.model}>
                  {r.axis} · {r.model} · {r.seconds}s ·{" "}
                  {r.residentVramBytes ?? "unknown"} VRAM bytes · {r.stop} ·{" "}
                  {r.answer}
                </p>
              ))}
            </details>
          ))}
          {Object.entries(signal.tracks).map(([key, t]) => (
            <details className="border rounded-lg p-4" key={key}>
              <summary className="cursor-pointer break-all">
                {signal.items[key]?.title} · {signal.items[key]?.source} ·{" "}
                {t.error || "days checked " + t.done.join(", ")} ·{" "}
                {t.runs.at(-1)?.matches.filter((v) => v.kind === "abliterated")
                  .length || 0}{" "}
                abliterated
              </summary>
              {t.runs.map((r) => (
                <div key={r.date} className="text-sm my-3 space-y-2">
                  <p>
                    Day {r.stage} · {r.date} · {r.revision.slice(0, 10)} ·{" "}
                    {signal.items[key]?.license}
                  </p>
                  {r.claims?.map((id) => (
                    <p key={id}>
                      Bank · {signal.bank.find((c) => c.id === id)?.status} ·{" "}
                      {id}
                    </p>
                  ))}
                  {r.benchmarks?.map((m) => (
                    <p key={m.suite + m.metric + m.revision}>
                      {m.suite} · {m.metric} · {m.value}
                    </p>
                  ))}
                  {r.related.map(
                    (id) =>
                      signal.items[id] && (
                        <p key={id}>
                          <Source
                            url={signal.items[id].link}
                            label={signal.items[id].title}
                          />
                        </p>
                      ),
                  )}
                  {r.matches.map((m) => (
                    <p key={m.id} className="break-all">
                      {m.kind} · <Source url={m.link} label={m.title} /> ·{" "}
                      {m.revision?.slice(0, 10)}
                    </p>
                  ))}
                </div>
              ))}
            </details>
          ))}
        </section>
      )}
      {tab === "Decisions" && (
        <section className="space-y-4">
          <Button
            variant="outline"
            onClick={() => {
              const a = document.createElement("a");
              a.href = URL.createObjectURL(
                new Blob([JSON.stringify(journal)], {
                  type: "application/json",
                }),
              );
              a.download = "project-decisions.json";
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            }}
          >
            Export journal
          </Button>
          {journal.decisions.map((d, i) => (
            <details key={d.at + i} className="border rounded-lg p-4">
              <summary className="cursor-pointer">
                {d.action} · {d.summary.split("\n")[0]} · {d.at.slice(0, 10)}
              </summary>
              <p className="whitespace-pre-line text-sm my-2">{d.summary}</p>
              {d.action === "Started" ? (
                <a
                  className="underline"
                  href={"/projects/" + encodeURIComponent(d.note) + "/request"}
                >
                  Open experiment
                </a>
              ) : (
                <p>{d.note}</p>
              )}
              <form
                className="flex flex-wrap gap-2 mt-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = new FormData(e.currentTarget);
                  record(
                    d.key,
                    String(form.get("result")),
                    d.summary,
                    String(form.get("note")),
                  );
                  e.currentTarget.reset();
                }}
              >
                <select
                  className="bg-background border rounded"
                  name="result"
                  aria-label="Outcome"
                >
                  {["Validated", "Failed", "Inconclusive"].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
                <Input
                  name="note"
                  required
                  placeholder="Observed result, cost and evidence"
                />
                <Button>Record outcome</Button>
              </form>
            </details>
          ))}
        </section>
      )}
    </div>
  );
}
