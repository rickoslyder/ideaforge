import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  detectConflict,
  createConflict,
  autoResolve,
  getDifferingFields,
} from "@/lib/sync/conflict-resolver";
import { mergeProjects, mergeMessages, createLocalIdMap } from "@/lib/sync/merge";
import { calculateBackoff, isRetryableError } from "@/lib/sync/retry";
import {
  queueChange,
  getQueuedChanges,
  removeFromQueue,
  markChangeRetried,
  getRetryableChanges,
  clearQueue,
} from "@/lib/sync/queue";
import { parsePlan, parsePlanFromJson, parsePlanFromMarkdown, serializePlan } from "@/lib/parsers/plan-steps";
import { parseRequestBlocks, extractRequest, hasRequestBlock } from "@/lib/parsers/request-block";
import { parseSpecIntoSections, parseIntoParagraphs } from "@/lib/parsers/spec-sections";
import { repairJson, tryParseJson } from "@/lib/parsers/retry-repair";
import type { Project, Message } from "@/lib/db/types";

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

describe("Characterization: lib/sync/*", () => {
  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true, writable: true });
    Object.defineProperty(globalThis, "localStorage", { value: mem, configurable: true, writable: true });
    clearQueue();
  });

  afterEach(() => {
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

  it("detects conflicts when both local and remote changed after lastSyncedAt", () => {
    const lastSync = "2026-01-01T10:00:00.000Z";
    const local = { id: "1", updated_at: "2026-01-01T11:00:00.000Z", name: "Local" };
    const remote = { id: "1", updated_at: "2026-01-01T12:00:00.000Z", name: "Remote" };

    expect(detectConflict(local, remote, lastSync)).toBe(true);
    expect(detectConflict(local, remote, null)).toBe(false);
    expect(detectConflict({ id: "1", updated_at: "2026-01-01T09:00:00.000Z" }, remote, lastSync)).toBe(false);

    const conflict = createConflict("project", "1", local, remote);
    expect(conflict.entityId).toBe("1");
    expect(getDifferingFields(local, remote)).toEqual(["name"]);

    expect(autoResolve(local, remote, "local-wins").winner).toBe("local");
    expect(autoResolve(local, remote, "remote-wins").winner).toBe("remote");
    expect(autoResolve(local, remote, "latest-wins").winner).toBe("remote");
  });

  it("merges projects and messages and builds local_id maps", () => {
    const baseProj: Project = {
      id: "p1",
      clerk_user_id: "u1",
      name: "Old",
      initial_idea: null,
      current_phase: "request",
      request_content: null,
      spec_content: null,
      spec_config: null,
      plan_content: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T01:00:00.000Z",
      deleted_at: null,
      local_id: "loc1",
      sync_status: "synced",
      last_synced_at: null,
    };
    const newerRemote: Project = { ...baseProj, name: "New", updated_at: "2026-01-01T02:00:00.000Z" };
    const merged = mergeProjects([baseProj], [newerRemote]);
    expect(merged).toHaveLength(1);
    expect(merged[0].name).toBe("New");

    const msg: Message = {
      id: "m1",
      project_id: "p1",
      phase: "request",
      role: "user",
      content: "hello",
      model: null,
      provider: null,
      input_tokens: null,
      output_tokens: null,
      cost: null,
      created_at: "2026-01-01T00:00:00.000Z",
      local_id: "mloc1",
      sync_status: "synced",
    };
    expect(mergeMessages([msg], [msg])).toHaveLength(1);
    expect(createLocalIdMap([{ id: "1", local_id: "loc1" }])).toEqual({ loc1: { id: "1", local_id: "loc1" } });
  });

  it("manages offline queue coalesce, retries, and removal", () => {
    const c1 = queueChange({
      entityType: "project",
      entityId: "p1",
      localId: "loc1",
      operation: "create",
      data: { name: "V1" },
    });
    expect(getQueuedChanges()).toHaveLength(1);

    // Update coalesces into create
    queueChange({
      entityType: "project",
      entityId: "p1",
      localId: "loc1",
      operation: "update",
      data: { name: "V2" },
    });
    const afterUpdate = getQueuedChanges();
    expect(afterUpdate).toHaveLength(1);
    expect(afterUpdate[0].operation).toBe("create");

    // Retries respect maxRetries
    markChangeRetried(c1.id, "net err");
    markChangeRetried(c1.id, "net err");
    markChangeRetried(c1.id, "net err");
    expect(getRetryableChanges(3)).toHaveLength(0);

    removeFromQueue(c1.id);
    expect(getQueuedChanges()).toHaveLength(0);
  });

  it("computes bounded backoff and classifies retryable errors", () => {
    const delay = calculateBackoff(5, { baseDelay: 1000, maxDelay: 5000, backoffFactor: 2 });
    expect(delay).toBeLessThanOrEqual(5000);
    expect(isRetryableError(new Response("err", { status: 503 }))).toBe(true);
    expect(isRetryableError(new Response("err", { status: 429 }))).toBe(true);
    expect(isRetryableError(new Response("err", { status: 400 }))).toBe(false);
    expect(isRetryableError(new TypeError("Failed to fetch"))).toBe(true);
  });
});

describe("Characterization: lib/parsers/*", () => {
  it("parses plans from JSON and Markdown and round-trips serialization", () => {
    const jsonPlan = '```json\n{"summary":"ok","steps":[{"title":"Setup repo","description":"Init","tasks":["npm init"],"category":"setup"}]}\n```';
    const parsedJson = parsePlanFromJson(jsonPlan);
    expect(parsedJson).not.toBeNull();
    expect(parsedJson![0].category).toBe("setup");

    const mdPlan = "## Step 1: Backend API\nBuild endpoints\n- [ ] Add route\n- [x] Add auth\n";
    const parsedMd = parsePlanFromMarkdown(mdPlan);
    expect(parsedMd).toHaveLength(1);
    expect(parsedMd[0].category).toBe("backend");
    expect(parsedMd[0].tasks[1].completed).toBe(true);

    expect(parsePlan(mdPlan)).toHaveLength(1);
    expect(serializePlan(parsedMd)).toContain("## Step 1: Backend API");
  });

  it("parses <request> blocks cleanly", () => {
    const text = "Intro\n<request>Build an app</request>\nOutro";
    expect(hasRequestBlock(text)).toBe(true);
    expect(extractRequest(text)).toBe("Build an app");
    const blocks = parseRequestBlocks(text);
    expect(blocks.map((b) => b.type)).toEqual(["text", "request", "text"]);
  });

  it("parses markdown spec headings and paragraphs", () => {
    const doc = "# Overview\nFirst paragraph\n\n## Architecture\nDetails here";
    const sections = parseSpecIntoSections(doc);
    expect(sections).toHaveLength(2);
    expect(sections[0].title).toBe("Overview");
    expect(sections[1].title).toBe("Architecture");

    const paras = parseIntoParagraphs(doc);
    expect(paras.length).toBeGreaterThanOrEqual(2);
  });

  it("repairs common malformed JSON responses", () => {
    expect(tryParseJson<{ a: number }>('```json\n{a: 1,}\n```')).toEqual({ a: 1 });
    expect(repairJson('{"a": [1, 2')).toBe('{"a": [1, 2]}');
  });
});
