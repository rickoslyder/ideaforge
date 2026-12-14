import { useCallback, useEffect, useRef, useState } from "react";
import type { Decision, Journal, Watch } from "@/lib/frontier";

type Change =
  | { kind: "seed" | "watch"; value: Watch }
  | { kind: "remove"; value: string }
  | { kind: "decision"; value: Decision };
type Op = Change & { id: string };
type Cache = Journal & { pending: Op[] };
function operation(change: Change): Op {
  return { ...change, id: crypto.randomUUID() };
}
function apply(j: Journal, op: Op): Journal {
  if (op.kind === "decision")
    return { ...j, decisions: [op.value, ...j.decisions] };
  const id = op.kind === "remove" ? op.value : op.value.id;
  const others = j.watches.filter((w) => w.id !== id);
  if (op.kind === "seed" && others.length < j.watches.length) return j;
  return {
    ...j,
    watches: op.kind === "remove" ? others : [op.value, ...others],
  };
}
function read(key: string): Cache {
  const raw = localStorage.getItem(key);
  if (!raw) return { watches: [], decisions: [], pending: [] };
  const data = JSON.parse(raw);
  if (!Array.isArray(data.watches) || !Array.isArray(data.decisions))
    throw Error();
  if (!("pending" in data)) {
    const j: Journal = data;
    data.pending = [
      ...j.watches
        .slice()
        .reverse()
        .map((value) => operation({ kind: "seed", value })),
      ...j.decisions
        .slice()
        .reverse()
        .map((value) => operation({ kind: "decision", value })),
    ];
    localStorage.setItem(key, JSON.stringify(data));
  }
  if (!Array.isArray(data.pending)) throw Error();
  return data;
}
async function hostHash(root: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(new URL(root).host),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export function useJournal(owner: string, root: string) {
  const key = "frontier-v1:" + owner;
  const [journal, setJournal] = useState<Journal>({
    watches: [],
    decisions: [],
  });
  const [status, setStatus] = useState("Local journal");
  const sync = useRef(() => {});
  const display = useCallback(
    ({ watches, decisions }: Journal) => setJournal({ watches, decisions }),
    [],
  );
  useEffect(() => {
    try {
      display(read(key));
    } catch {
      setStatus("Cannot read the local journal. Check site storage.");
      return;
    }
    setStatus("Local journal");
    if (!root) return;
    const controller = new AbortController();
    const { signal } = controller;
    let active = false;
    const run = async () => {
      if (active || signal.aborted) return;
      active = true;
      try {
        await navigator.locks.request(key, { signal }, async () => {
          if (signal.aborted) return;
          setStatus("Syncing journal…");
          const before = read(key);
          const ops: Op[] = [];
          let bytes = 0;
          for (const op of before.pending.slice(0, 50)) {
            bytes += new Blob([JSON.stringify(op)]).size + 1;
            if (bytes > 1900000) break;
            ops.push(op);
          }
          if (!ops.length && before.pending.length) throw Error();
          const opts = {
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
          } as const;
          const auth = await fetch("/api/frontier/ticket", opts);
          if (!auth.ok) throw Error();
          const { owner: actor, ticket, collector } = await auth.json();
          if (
            actor !== owner ||
            !ticket ||
            collector !== (await hostHash(root))
          )
            throw Error();
          const r = await fetch(root + "/journal", {
            ...opts,
            method: "POST",
            credentials: "omit",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ticket, ops }),
          });
          if (!r.ok) throw Error();
          const data: Journal = await r.json();
          if (signal.aborted) return;
          if (!Array.isArray(data.watches) || !Array.isArray(data.decisions))
            throw Error();
          // New edits can arrive during either request. Only acknowledge the sent IDs.
          const sent = new Set(ops.map((o) => o.id));
          const pending = read(key).pending.filter((o) => !sent.has(o.id));
          const next = pending.reduce<Journal>(apply, data);
          localStorage.setItem(key, JSON.stringify({ ...next, pending }));
          display(next);
          if (pending.length) setTimeout(run, 0);
          else setStatus("Journal synced");
        });
      } catch {
        if (!signal.aborted)
          setStatus("Journal offline · changes saved locally");
      } finally {
        active = false;
      }
    };
    sync.current = run;
    void run();
    const interval = setInterval(run, 60000);
    window.addEventListener("online", run);
    return () => {
      controller.abort();
      sync.current = () => {};
      clearInterval(interval);
      window.removeEventListener("online", run);
    };
  }, [display, key, owner, root]);
  function save(change: Change) {
    try {
      const cached = read(key);
      const op = operation(change);
      const next = apply(cached, op);
      localStorage.setItem(
        key,
        JSON.stringify({ ...next, pending: [...cached.pending, op] }),
      );
      display(next);
      setStatus("Journal saved locally");
      sync.current();
      return true;
    } catch {
      setStatus("Could not save your edit. Check site storage.");
      return false;
    }
  }
  return { journal, status, save, retry: () => sync.current() };
}
