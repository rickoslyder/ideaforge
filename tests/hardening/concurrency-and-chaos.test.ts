import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import JSZip from "jszip";
import { SyncEngine } from "@/lib/sync/engine";
import { runSharedSyncFlight } from "@/lib/sync/network";
import {
  queueChange,
  getQueuedChanges,
  getQuarantinedChanges,
  getRetryableChanges,
  claimPendingChanges,
  reconcilePushResults,
  clearQueue,
} from "@/lib/sync/queue";
import { advanceSyncWatermark, autoResolve } from "@/lib/sync/conflict-resolver";
import { mergeProjects } from "@/lib/sync/merge";
import { useComparisonStore } from "@/stores/comparison-store";
import { chunkContent } from "@/lib/extraction/chunker";
import { exportToZip } from "@/lib/export/zip";
import { tryParseJson } from "@/lib/parsers/retry-repair";
import { parsePlan } from "@/lib/parsers/plan-steps";
import { parseSpecIntoSections } from "@/lib/parsers/spec-sections";
import { getPricingForModel } from "@/lib/pricing/fetch";
import type { PricingData } from "@/lib/pricing/types";
import type { Project } from "@/lib/db/types";

// Deterministic seeded PRNG (Mulberry32) — zero Math.random flakiness, zero real sleep()
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("Chaos & Property: Offline Sync Engine single-flight, queue lifecycle & conflict determinism", () => {
  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true, writable: true });
    Object.defineProperty(globalThis, "localStorage", { value: mem, configurable: true, writable: true });
    clearQueue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearQueue();
    if (origWindow === undefined) {
      // @ts-expect-error restoring undefined window in node
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    }
    if (origLocalStorage === undefined) {
      // @ts-expect-error restoring undefined localStorage in node
      delete globalThis.localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true });
    }
  });

  it("enforces single-flight sync lock with zero overlapping push requests and drains succeeded items", async () => {
    queueChange({
      entityType: "project",
      entityId: "p1",
      localId: "loc-1",
      operation: "create",
      data: { name: "Alpha" },
    });

    let inFlightCount = 0;
    let maxConcurrent = 0;
    let resolveFetch!: (res: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      inFlightCount++;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      return new Promise<Response>((resolve) => {
        resolveFetch = (resp) => {
          inFlightCount--;
          resolve(resp);
        };
      });
    });

    const states: string[] = [];
    const engine = new SyncEngine({
      autoSyncInterval: 60000,
      onSyncStateChange: (s) => states.push(s),
      onPendingCountChange: () => undefined,
      onError: () => undefined,
      onSyncComplete: () => undefined,
    });

    const p1 = engine.sync();
    const p2 = engine.sync();
    const p3 = engine.forceSync();
    let hookWorkRanConcurrently = false;
    const p4 = runSharedSyncFlight(async () => {
      hookWorkRanConcurrently = true;
    });

    // All overlapping calls (including external hook calls) share the exact single flight
    expect(maxConcurrent).toBe(1);
    expect(hookWorkRanConcurrently).toBe(false);
    const currentId = getQueuedChanges()[0].id;
    resolveFetch(
      new Response(
        JSON.stringify({
          total: 1,
          successful: 1,
          failed: 0,
          results: [{ changeId: currentId, success: true }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );

    await Promise.all([p1, p2, p3, p4]);
    expect(maxConcurrent).toBe(1);
    expect(hookWorkRanConcurrently).toBe(false);
    expect(getQueuedChanges()).toHaveLength(0);
    expect(states).toContain("syncing");
    expect(states[states.length - 1]).toBe("idle");
  });

  it("seeded chaos: concurrent edits during push, retry quarantine, and monotonic watermarks hold across 200 steps", () => {
    const rng = mulberry32(0x1dea0001);
    let watermark: string | null = "2026-01-01T00:00:00.000Z";
    const entityIds = ["loc-a", "loc-b", "loc-c"];

    for (let step = 0; step < 200; step++) {
      const action = Math.floor(rng() * 5);
      const localId = entityIds[Math.floor(rng() * entityIds.length)];

      if (action === 0) {
        const ops = ["create", "update", "delete"] as const;
        queueChange({
          entityType: "project",
          entityId: localId,
          localId,
          operation: ops[Math.floor(rng() * ops.length)],
          data: { name: `Step-${step}` },
        });
      } else if (action === 1) {
        const { changes, claimedRevisions } = claimPendingChanges(3);
        // Simulate possible concurrent local edit before reconciliation
        if (changes.length > 0 && rng() < 0.3) {
          queueChange({
            entityType: "project",
            entityId: changes[0].localId,
            localId: changes[0].localId,
            operation: "update",
            data: { name: `Concurrent-${step}` },
          });
        }
        const results = changes.map((c) => ({
          changeId: c.id,
          success: rng() > 0.45,
          retryable: rng() > 0.2,
          error: "simulated transient failure",
        }));
        reconcilePushResults(results, claimedRevisions, 3);
      } else if (action === 2) {
        // Invariant: retryable changes NEVER include quarantined items or retryCount >= 3
        const retryable = getRetryableChanges(3);
        for (const item of retryable) {
          expect(item.retryCount).toBeLessThan(3);
          expect(item.status).toBe("pending");
        }
        for (const poisoned of getQuarantinedChanges()) {
          expect(poisoned.status).toBe("failed");
        }
      } else if (action === 3) {
        // Monotonic watermark never regresses even when server clock or candidates lag
        const randomOffsetMs = Math.floor((rng() - 0.5) * 100_000);
        const candidate = new Date(Date.parse(watermark!) + randomOffsetMs).toISOString();
        const next = advanceSyncWatermark(watermark, [candidate], candidate);
        expect(Date.parse(next)).toBeGreaterThanOrEqual(Date.parse(watermark!));
        watermark = next;
      } else {
        // Pending local edits are never silently overwritten by remote merge
        const localProj: Project = {
          id: "id-1",
          clerk_user_id: "u1",
          name: `Local-${step}`,
          initial_idea: null,
          current_phase: "request",
          request_content: null,
          spec_content: null,
          spec_config: null,
          plan_content: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T01:00:00.000Z",
          deleted_at: null,
          local_id: "loc-1",
          sync_status: "pending",
          last_synced_at: null,
        };
        const remoteProj: Project = {
          ...localProj,
          name: `Remote-${step}`,
          updated_at: "2026-01-01T02:00:00.000Z",
          sync_status: "synced",
        };
        const merged = mergeProjects([localProj], [remoteProj]);
        expect(merged[0].name).toBe(`Local-${step}`);
        // Equal timestamp tie breaks to local deterministically
        const tie = autoResolve(
          { updated_at: "2026-01-01T01:00:00.000Z", name: "L" },
          { updated_at: "2026-01-01T01:00:00.000Z", name: "R" },
          "latest-wins"
        );
        expect(tie.winner).toBe("local");
      }
    }
  });
});

describe("Chaos & Property: Comparison stream generation fencing & merge soundness", () => {
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    useComparisonStore.getState().clearModels();
  });

  afterEach(() => {
    if (origLocalStorage === undefined) {
      // @ts-expect-error restoring undefined localStorage in node
      delete globalThis.localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        value: origLocalStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it("seeded interleavings: stale stream chunks never contaminate newer or aborted comparison runs", () => {
    const rng = mulberry32(0xc0ffee42);
    const store = useComparisonStore.getState();
    store.addModel({ id: "m1", model: "gpt-4o", provider: "openai", displayName: "GPT-4o" });
    store.addModel({ id: "m2", model: "claude-3-5-sonnet", provider: "anthropic", displayName: "Claude" });

    const activeWorkers: Array<{ modelId: string; gen: number }> = [];

    for (let step = 0; step < 150; step++) {
      const s = useComparisonStore.getState();
      const op = Math.floor(rng() * 6);

      if (op === 0) {
        const gen = s.beginStreamGeneration();
        s.beginColumnStream("m1", gen);
        s.beginColumnStream("m2", gen);
        activeWorkers.push({ modelId: "m1", gen }, { modelId: "m2", gen });
      } else if (op === 1 && activeWorkers.length > 0) {
        // Pick ANY worker (possibly stale from an older generation!) and attempt chunk delivery
        const w = activeWorkers[Math.floor(rng() * activeWorkers.length)];
        const currentGenBefore = useComparisonStore.getState().activeGeneration;
        const applied = s.applyColumnChunk(w.modelId, w.gen, {
          content: `gen:${w.gen}:step:${step}`,
        });

        if (w.gen !== currentGenBefore) {
          expect(applied).toBe(false);
        }
        const col = useComparisonStore.getState().columns[w.modelId];
        if (col && col.content) {
          // INVARIANT: column content ALWAYS belongs to col.streamGeneration
          expect(col.content.startsWith(`gen:${col.streamGeneration}:`)).toBe(true);
        }
      } else if (op === 2 && activeWorkers.length > 0) {
        const w = activeWorkers[Math.floor(rng() * activeWorkers.length)];
        const terminal = rng() < 0.7 ? "completed" : "failed";
        s.finishColumnStream(w.modelId, w.gen, terminal, terminal === "failed" ? "err" : undefined);
      } else if (op === 3) {
        s.invalidateGeneration();
        // INVARIANT: after abort/invalidation, ZERO columns remain streaming
        for (const col of Object.values(useComparisonStore.getState().columns)) {
          expect(col.isStreaming).toBe(false);
        }
      } else if (op === 4) {
        const modelId = rng() < 0.5 ? "m1" : "m2";
        s.addCherryPick({
          sectionId: `${modelId}-sec-0`,
          modelId,
          content: "Selected content",
          startIndex: 0,
          endIndex: 16,
        });
      } else {
        // INVARIANT: merge commit allowed ONLY if >=1 cherry-pick AND every source column is completed
        const canMerge = s.canCommitMerge();
        const picks = useComparisonStore.getState().cherryPickedSections;
        const cols = useComparisonStore.getState().columns;
        const expected =
          picks.length > 0 &&
          picks.every((p) => cols[p.modelId]?.streamState === "completed");
        expect(canMerge).toBe(expected);
      }
    }
  });
});

describe("Property & Fuzz: Chunker termination, Zip-Slip export, Prototype keys & Parsers", () => {
  it("chunkContent ALWAYS terminates and covers the full string even with large overlap", () => {
    const rng = mulberry32(0x99887766);
    for (let i = 0; i < 60; i++) {
      const len = 1 + Math.floor(rng() * 5000);
      const maxChunkSize = i < 5 ? i - 2 : 20 + Math.floor(rng() * 2000); // includes <=0, 1, 2
      const overlap = Math.floor(rng() * 2500) - 50; // includes >= maxChunkSize and < 0
      const text = "word ".repeat(Math.ceil(len / 5)).slice(0, len);

      const chunks = chunkContent(text, { maxChunkSize, overlap });
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      expect(chunks[0].start).toBe(0);
      expect(chunks[chunks.length - 1].end).toBe(text.length);
      for (let j = 1; j < chunks.length; j++) {
        expect(chunks[j].start).toBeGreaterThan(chunks[j - 1].start);
      }
    }
  });

  it("zip export sanitizes adversarial project names against zip-slip", async () => {
    const adversarialNames = [
      "../../../etc/passwd",
      "..\\..\\Windows\\System32",
      "CON",
      "NUL",
      "a\0b/../../../evil",
      "/////",
      "",
    ];

    for (const name of adversarialNames) {
      const blob = await exportToZip({
        localId: "loc-1",
        name,
        currentPhase: "request",
        requestContent: "req",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      });
      const zip = await JSZip.loadAsync(await blob.arrayBuffer());
      for (const entryPath of Object.keys(zip.files)) {
        expect(entryPath).not.toContain("..");
        expect(entryPath.startsWith("/")).toBe(false);
        expect(entryPath).not.toContain("\\");
        expect(entryPath).not.toContain("\0");
      }
    }
  });

  it("handles Object.prototype keys in pricing lookup and fuzzes parsers without crashing", () => {
    const pricing: PricingData = {
      models: {
        "gpt-4o": {
          model: "gpt-4o",
          inputCostPer1kTokens: 0.005,
          outputCostPer1kTokens: 0.015,
        },
      },
      lastFetched: "2026-01-01T00:00:00.000Z",
      source: "fallback",
    };

    for (const protoKey of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(getPricingForModel(pricing, protoKey)).toBeNull();
    }

    // Fuzz parsers with malformed/truncated/adversarial inputs
    const fuzzInputs = [
      '{"__proto__":{"x":1},"steps":"not-an-array"}',
      '{"steps":[{"title":"ok","tasks":null}]}',
      '{"a":"unclosed string\\',
      '[[[[[[[[[[[[[[[[[[',
      '```json\n{"summary": "x", "steps": [{"title": "T", "description": "D", "tasks": ["a"]}\n```',
      "# Heading\nDuplicate\n## Heading\nDuplicate\n### Sub\n",
      "",
      "\n\n\n",
    ];

    for (const input of fuzzInputs) {
      expect(() => tryParseJson(input)).not.toThrow();
      expect(() => parsePlan(input)).not.toThrow();
      expect(() => parseSpecIntoSections(input)).not.toThrow();
    }

    // Verify parseSpecIntoSections character offsets are strictly monotonic and accurate
    const doc = "# Intro\nHello\n## Body\nHello\n";
    const secs = parseSpecIntoSections(doc);
    expect(secs).toHaveLength(2);
    expect(secs[0].startIndex).toBe(0);
    expect(secs[1].startIndex).toBe(doc.indexOf("## Body"));
    expect(secs[0].endIndex).toBeLessThan(secs[1].startIndex);
  });
});
