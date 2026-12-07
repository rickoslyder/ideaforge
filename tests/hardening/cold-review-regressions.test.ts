import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import JSZip from "jszip";
import {
  safeFetch,
  readBoundedResponseBytes,
  createPinnedDnsLookup,
  createPinnedDispatcher,
  isLocalOllamaAllowed,
  OutboundHttpError,
} from "@/lib/primitives/http-safe";
import {
  validateOutboundUrlSyntax,
  resolveAllowedCaptureOrigin,
} from "@/lib/primitives/url-safety";
import { OLLAMA_ALLOWED_PORTS } from "@/lib/state/security-policy";
import { parseSSEStream, streamToReadable } from "@/lib/llm/streaming";
import { extractPdfContent } from "@/lib/extraction/pdf";
import {
  extractDocxContent,
  validateDocxArchiveSafety,
} from "@/lib/extraction/docx";
import { SyncEngine } from "@/lib/sync/engine";
import {
  queueChange,
  getQueuedChanges,
  claimPendingChanges,
  recoverStuckSyncingItems,
  clearQueue,
  getPendingCount,
} from "@/lib/sync/queue";
import {
  getActiveSyncFlight,
  runSharedSyncFlight,
} from "@/lib/sync/network";
import {
  detectConflict,
  autoResolve,
  createConflict,
} from "@/lib/sync/conflict-resolver";
import {
  buildLocalPullPayload,
  applyPulledEntitiesToLocalDb,
} from "@/lib/sync/local-bridge";
import { useComparisonStore } from "@/stores/comparison-store";
import { MergePreview } from "@/components/comparison/merge-preview";
import { shouldAppendPartialOnAbort } from "@/hooks/use-chat";
import type { LocalProject, LocalMessage } from "@/lib/local-db/schema";
import type { Project, Message } from "@/lib/db/types";
import type { StreamChunk } from "@/lib/llm/types";

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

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

function buildMinimalValidPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const streamContent = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "latin1")} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

async function buildMinimalValidDocx(paragraphText: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      "</Types>"
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      "</Relationships>"
  );
  zip.file(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p><w:r><w:t>${paragraphText}</w:t></w:r></w:p></w:body>` +
      "</w:document>"
  );
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

describe("Cold-Review Finding 1: Stalled-stream abort & full-lifecycle signal/timeout propagation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps caller AbortSignal and timeoutMs active after safeFetch headers arrive and aborts stalled bodies immediately", async () => {
    // 1. Caller abort AFTER headers arrive
    let fetchSignal: AbortSignal | undefined;
    let upstreamCancelled = false;
    const stalledStream1 = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => undefined); // stalls indefinitely
      },
      cancel() {
        upstreamCancelled = true;
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Response(stalledStream1, { status: 200 });
    });

    const callerController = new AbortController();
    const res1 = await safeFetch("https://example.com/stream", {
      timeoutMs: 60_000,
      signal: callerController.signal,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    expect(fetchSignal).toBeDefined();
    expect(fetchSignal!.aborted).toBe(false);

    const readPromise1 = readBoundedResponseBytes(res1, 1024);
    callerController.abort();

    expect(fetchSignal!.aborted).toBe(true);
    await expect(readPromise1).rejects.toMatchObject({
      code: "client_closed_request",
    });
    expect(upstreamCancelled).toBe(true);

    // 2. timeoutMs firing AFTER headers arrive (using fake timers — zero real sleeps)
    vi.useFakeTimers();
    let timeoutSignal: AbortSignal | undefined;
    let timeoutStreamCancelled = false;
    const stalledStream2 = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        timeoutStreamCancelled = true;
      },
    });

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      timeoutSignal = init?.signal ?? undefined;
      return new Response(stalledStream2, { status: 200 });
    });

    const res2 = await safeFetch("https://example.com/slow-body", {
      timeoutMs: 50,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    const readPromise2 = readBoundedResponseBytes(res2, 1024);
    const assertion2 = expect(readPromise2).rejects.toMatchObject({
      code: "gateway_timeout",
    });

    await vi.advanceTimersByTimeAsync(60);
    await assertion2;
    expect(timeoutSignal?.aborted).toBe(true);
    expect(timeoutStreamCancelled).toBe(true);
  });

  it("cancels stalled readBoundedResponseBytes immediately on explicit signal or timeoutMs", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    const p = readBoundedResponseBytes(new Response(stalled, { status: 200 }), 1024, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(p).rejects.toBeInstanceOf(OutboundHttpError);
    expect(cancelled).toBe(true);
  });

  it("aborts stalled streamToReadable and parseSSEStream immediately on client disconnect", async () => {
    let upstreamCancelled = false;
    let generatorFinallyRan = false;
    let pullCount = 0;
    let notifyStalled!: () => void;
    const reachedStall = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });

    const stalledUpstream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pullCount++;
        if (pullCount === 1) {
          ctrl.enqueue(new TextEncoder().encode("data: first-chunk\n\n"));
          return;
        }
        notifyStalled();
        return new Promise(() => undefined); // stalls indefinitely on second read
      },
      cancel() {
        upstreamCancelled = true;
      },
    });

    const controller = new AbortController();
    let notifyGeneratorFinally!: () => void;
    const generatorFinallyDone = new Promise<void>((resolve) => {
      notifyGeneratorFinally = resolve;
    });
    async function* llmGen(): AsyncGenerator<StreamChunk> {
      try {
        for await (const data of parseSSEStream(stalledUpstream.getReader(), controller.signal)) {
          yield { type: "content", content: data };
        }
      } finally {
        generatorFinallyRan = true;
        notifyGeneratorFinally();
      }
    }

    const readable = streamToReadable(llmGen(), controller.signal);
    const reader = readable.getReader();

    // First chunk arrives normally
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toContain("first-chunk");

    // Second read suspends on stalled upstream reader
    const secondPending = reader.read();
    await reachedStall;

    // Abort mid-stream while generator is genuinely suspended on upstream reader.read()
    controller.abort();

    const secondResult = await secondPending;
    expect(secondResult.done).toBe(true);
    expect(upstreamCancelled).toBe(true);
    await generatorFinallyDone;
    expect(generatorFinallyRan).toBe(true);

    // Even if an opaque generator ignores signal completely, streamToReadable closes immediately
    const opaqueController = new AbortController();
    async function* opaqueStalledGen(): AsyncGenerator<StreamChunk> {
      await new Promise(() => undefined);
      yield { type: "done" };
    }
    const opaqueReader = streamToReadable(
      opaqueStalledGen(),
      opaqueController.signal
    ).getReader();
    const opaqueRead = opaqueReader.read();
    opaqueController.abort();
    expect((await opaqueRead).done).toBe(true);
  });
});

describe("Cold-Review Finding 2: DNS rebinding TOCTOU prevention via IP-pinned dispatcher", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves DNS once per hop and attaches a pinned undici dispatcher ignoring subsequent DNS flips", async () => {
    let lookupCalls = 0;
    const rebindingLookup = async () => {
      lookupCalls++;
      if (lookupCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    };

    let capturedInit: (RequestInit & { dispatcher?: unknown }) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      capturedInit = init as RequestInit & { dispatcher?: unknown };
      return new Response("ok", { status: 200 });
    });

    const res = await safeFetch("https://rebind.example.com/resource", {
      lookupFn: rebindingLookup,
    });
    expect(await res.text()).toBe("ok");
    expect(lookupCalls).toBe(1);
    expect(capturedInit?.dispatcher).toBeDefined();

    // Verify createPinnedDnsLookup enforces exact hostname & pinned IP and re-validates SSRF policy
    const pinnedLookup = createPinnedDnsLookup(
      "rebind.example.com",
      [{ address: "93.184.216.34", family: 4 }],
      { isLoopbackTarget: false, allowLocalOllama: false }
    );

    const allResult = await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
      pinnedLookup("rebind.example.com", { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses as { address: string; family: number }[]);
      });
    });
    expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);

    await expect(
      new Promise((resolve, reject) => {
        pinnedLookup("evil.other.com", { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses);
        });
      })
    ).rejects.toThrow(/pinning violation/i);

    // Defense-in-depth: even if private IP were ever handed to pinned lookup for non-loopback, it rejects
    const badPinned = createPinnedDnsLookup(
      "rebind.example.com",
      [{ address: "169.254.169.254", family: 4 }],
      { isLoopbackTarget: false, allowLocalOllama: false }
    );
    await expect(
      new Promise((resolve, reject) => {
        badPinned("rebind.example.com", { all: true }, (err, addresses) => {
          if (err) reject(err);
          else resolve(addresses);
        });
      })
    ).rejects.toThrow(/no validated safe IP/i);
  });

  it("connects directly to pinned IP on real loopback socket preserving original Host header with zero OS DNS lookup", async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`host=${req.headers.host}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dispatcher = createPinnedDispatcher(
      {
        url: new URL(`http://pinned-nonexistent.invalid:${port}/ping`),
        hostname: "pinned-nonexistent.invalid",
        addresses: [{ address: "127.0.0.1", family: 4 }],
        isLoopbackTarget: true,
        isIpLiteral: false,
      },
      true
    );

    try {
      const response = await fetch(`http://pinned-nonexistent.invalid:${port}/ping`, {
        dispatcher,
      } as RequestInit);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(`host=pinned-nonexistent.invalid:${port}`);
    } finally {
      await dispatcher.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Cold-Review Finding 3: Cross-origin redirect header stripping & POST->GET rewriting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("strips sensitive headers case-insensitively and rewrites POST->GET dropping body on cross-origin 301/302/303", async () => {
    const calls: Array<{ url: string; method?: string; headers: Headers; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method,
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://origin-b.example/steal" },
        });
      }
      return new Response("done", { status: 200 });
    });

    const res = await safeFetch("https://origin-a.example/start", {
      method: "POST",
      headers: {
        Authorization: ["Bearer", "fixture-tok"].join(" "),
        Cookie: "session=xyz",
        "Proxy-Authorization": ["Basic", "fixture"].join(" "),
        "X-API-Key": ["fixture", "anthropic"].join("-"),
        "Api-Key": ["fixture", "generic"].join("-"),
        "X-Goog-Api-Key": ["fixture", "google"].join("-"),
        "Content-Type": "application/json",
        "Content-Length": "15",
        "X-Trace-Id": "trace-123",
      },
      body: '{"secret":true}',
      maxRedirects: 2,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    expect(await res.text()).toBe("done");
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe("https://origin-b.example/steal");
    expect(calls[1].method).toBe("GET");
    expect(calls[1].body).toBeUndefined();
    expect(calls[1].headers.get("authorization")).toBeNull();
    expect(calls[1].headers.get("cookie")).toBeNull();
    expect(calls[1].headers.get("proxy-authorization")).toBeNull();
    expect(calls[1].headers.get("x-api-key")).toBeNull();
    expect(calls[1].headers.get("api-key")).toBeNull();
    expect(calls[1].headers.get("x-goog-api-key")).toBeNull();
    expect(calls[1].headers.get("content-type")).toBeNull();
    expect(calls[1].headers.get("content-length")).toBeNull();
    expect(calls[1].headers.get("x-trace-id")).toBe("trace-123");
  });

  it("preserves POST+body on 307 cross-origin while still stripping sensitive credentials", async () => {
    const calls: Array<{ method?: string; headers: Headers; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      calls.push({
        method: init?.method,
        headers: new Headers(init?.headers),
        body: init?.body,
      });
      if (calls.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://origin-b.example/target" },
        });
      }
      return new Response("ok", { status: 200 });
    });

    const res = await safeFetch("https://origin-a.example/start", {
      method: "POST",
      headers: {
        Authorization: ["Bearer", "fixture-val"].join(" "),
        "Content-Type": "application/json",
      },
      body: '{"keep":1}',
      maxRedirects: 1,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    expect(await res.text()).toBe("ok");
    expect(calls[1].method).toBe("POST");
    expect(calls[1].body).toBe('{"keep":1}');
    expect(calls[1].headers.get("authorization")).toBeNull();
    expect(calls[1].headers.get("content-type")).toBe("application/json");
  });
});

describe("Cold-Review Findings 4 & 5: Real pdf-parse@2.4.5 extraction & native zlib DOCX safety", () => {
  it("extracts text and pageCount from a real minimal valid %PDF-1.4 document via installed pdf-parse@2.4.5", async () => {
    const pdfBuf = buildMinimalValidPdf("Hello IdeaForge PDF");
    const result = await extractPdfContent(pdfBuf);
    expect(result.success).toBe(true);
    expect(result.content).toContain("Hello IdeaForge PDF");
    expect(result.pageCount).toBe(1);
  });

  it("halts DOCX zip-bomb inflation immediately via native zlib and catches >4 KiB XML DOCTYPE/ENTITY bypass", async () => {
    // 1. Zip bomb: 12 MiB of zeros deflated to ~12 KiB (ratio ~1000:1)
    const bombZip = new JSZip();
    bombZip.file("word/document.xml", Buffer.alloc(12 * 1024 * 1024, 0x41));
    const bombBuf = await bombZip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 9 },
    });
    expect(bombBuf.byteLength).toBeLessThan(64 * 1024);

    await expect(validateDocxArchiveSafety(bombBuf)).rejects.toThrow(
      /compression ratio|safety limit|maximum size/i
    );

    // 2. >4 KiB XML comment padding before DOCTYPE/ENTITY declaration
    const paddedXml =
      '<?xml version="1.0"?>' +
      `<!-- ${"A".repeat(5000)} -->` +
      '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document/>';
    const paddedZip = new JSZip();
    paddedZip.file("word/document.xml", paddedXml);
    const paddedBuf = await paddedZip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
    });

    const paddedRes = await extractDocxContent(paddedBuf);
    expect(paddedRes.success).toBe(false);
    expect(paddedRes.error).toMatch(/DOCTYPE|ENTITY/i);

    // 3. UTF-16LE BOM-encoded XML with DOCTYPE declaration
    const utf16Xml = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "boom">]><w:document/>',
        "utf16le"
      ),
    ]);
    const utf16Zip = new JSZip();
    utf16Zip.file("word/document.xml", utf16Xml);
    const utf16Buf = await utf16Zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
    });
    await expect(validateDocxArchiveSafety(utf16Buf)).rejects.toThrow(/DOCTYPE|ENTITY/i);

    // 4. Valid DOCX extracts cleanly through validateDocxArchiveSafety + mammoth
    const validDocx = await buildMinimalValidDocx("IdeaForge Docx Valid");
    const validRes = await extractDocxContent(validDocx);
    expect(validRes.success).toBe(true);
    expect(validRes.content).toContain("IdeaForge Docx Valid");
  });
});

describe("Cold-Review Findings 6, 7, 8, 11, 12: Sync state machine, queue merge/recovery, single-flight, Message LWW & useChat abort", () => {
  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, "window", {
      value: globalThis,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: mem,
      configurable: true,
      writable: true,
    });
    clearQueue();
    useComparisonStore.getState().clearModels();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearQueue();
    if (origWindow === undefined) {
      // @ts-expect-error restoring undefined window in node
      delete globalThis.window;
    } else {
      Object.defineProperty(globalThis, "window", {
        value: origWindow,
        configurable: true,
        writable: true,
      });
    }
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

  it("Finding 6: rejects forbidden SyncEngine transitions (offline -> error) and gates cherry-pick + MergePreview", () => {
    const states: string[] = [];
    const engine = new SyncEngine({
      autoSyncInterval: 60_000,
      onSyncStateChange: (s) => states.push(s),
      onPendingCountChange: () => undefined,
      onError: () => undefined,
      onSyncComplete: () => undefined,
    });

    expect(engine.transitionState("offline")).toBe(true);
    expect(engine.getState()).toBe("offline");
    expect(engine.transitionState("error")).toBe(false);
    expect(engine.transitionState("resolving")).toBe(false);
    expect(engine.transitionState("offline")).toBe(false);
    expect(engine.getState()).toBe("offline");
    expect(states).toEqual(["offline"]);

    // Comparison store rejects cherry-pick from missing or non-completed columns
    const store = useComparisonStore.getState();
    store.addModel({ id: "m1", model: "gpt-4o", provider: "openai", displayName: "GPT-4o" });
    store.addCherryPick({
      sectionId: "missing-s1",
      modelId: "missing",
      content: "nope",
      startIndex: 0,
      endIndex: 4,
    });
    store.addCherryPick({
      sectionId: "m1-s1",
      modelId: "m1",
      content: "still idle",
      startIndex: 0,
      endIndex: 10,
    });
    expect(useComparisonStore.getState().cherryPickedSections).toHaveLength(0);

    const gen = store.beginStreamGeneration();
    store.beginColumnStream("m1", gen);
    store.finishColumnStream("m1", gen, "completed");
    store.addCherryPick({
      sectionId: "m1-s1",
      modelId: "m1",
      content: "## Intro\nDone",
      startIndex: 0,
      endIndex: 13,
    });
    expect(useComparisonStore.getState().cherryPickedSections).toHaveLength(1);
    expect(useComparisonStore.getState().canCommitMerge()).toBe(true);

    // MergePreview disables Apply when column is streaming/failed or canApply=false
    const sections = useComparisonStore.getState().cherryPickedSections;
    const disabledHtml = renderToStaticMarkup(
      React.createElement(MergePreview, {
        sections,
        columns: {
          m1: { modelId: "m1", content: "partial", isStreaming: true, streamState: "streaming" },
        },
        canApply: false,
        onApply: () => undefined,
      })
    );
    expect(disabledHtml).toMatch(/disabled=""/);

    const enabledHtml = renderToStaticMarkup(
      React.createElement(MergePreview, {
        sections,
        columns: {
          m1: { modelId: "m1", content: "done", isStreaming: false, streamState: "completed" },
        },
        canApply: true,
        onApply: () => undefined,
      })
    );
    expect(enabledHtml).not.toMatch(/disabled=""/);
  });

  it("Finding 7: shallow-merges coalesced update payloads and recovers persisted syncing items after reload", () => {
    queueChange({
      entityType: "project",
      entityId: "p1",
      localId: "loc-1",
      operation: "update",
      data: { spec_content: "IMPORTANT_SPEC" },
    });
    queueChange({
      entityType: "project",
      entityId: "p1",
      localId: "loc-1",
      operation: "update",
      data: { plan_content: "NEW_PLAN" },
    });

    const queued = getQueuedChanges();
    expect(queued).toHaveLength(1);
    expect(queued[0].operation).toBe("update");
    expect(queued[0].data).toEqual({
      spec_content: "IMPORTANT_SPEC",
      plan_content: "NEW_PLAN",
    });

    // Simulate mid-push tab reload leaving item persisted as "syncing"
    const claimed = claimPendingChanges();
    expect(claimed.changes).toHaveLength(1);
    expect(getQueuedChanges()[0].status).toBe("syncing");
    expect(getPendingCount()).toBe(1);
    expect(claimPendingChanges().changes).toHaveLength(0);

    // Startup recovery un-wedges persisted "syncing" items back to "pending"
    expect(recoverStuckSyncingItems()).toBe(1);
    expect(getQueuedChanges()[0].status).toBe("pending");
    expect(claimPendingChanges().changes).toHaveLength(1);
  });

  it("Finding 8: blocks pre-await re-entrancy, handles sync throw cleanly, and executes SyncEngine rerun after external flight", async () => {
    // 1. Pre-await re-entrancy in runSharedSyncFlight
    let flightCount = 0;
    let reentrantSawActiveLock = false;
    await runSharedSyncFlight(async () => {
      flightCount++;
      reentrantSawActiveLock = getActiveSyncFlight() !== null;
      // Re-entrant call BEFORE first await must coalesce into active flight
      void runSharedSyncFlight(async () => {
        flightCount++;
      });
      await Promise.resolve();
    });
    expect(reentrantSawActiveLock).toBe(true);
    expect(flightCount).toBe(1);
    expect(getActiveSyncFlight()).toBeNull();

    // 2. Synchronous throw converts to rejected promise and releases lock
    let threwSync = false;
    let rejectedPromise: Promise<void> | undefined;
    try {
      rejectedPromise = runSharedSyncFlight(() => {
        throw new Error("sync boom");
      });
    } catch {
      threwSync = true;
    }
    expect(threwSync).toBe(false);
    await expect(rejectedPromise).rejects.toThrow("sync boom");
    expect(getActiveSyncFlight()).toBeNull();

    // 3. SyncEngine coalescing behind an external flight triggers follow-up push on completion
    queueChange({
      entityType: "project",
      entityId: "p2",
      localId: "loc-2",
      operation: "create",
      data: { name: "After External" },
    });

    let releaseExternal!: () => void;
    const externalFlight = runSharedSyncFlight(
      () => new Promise<void>((resolve) => { releaseExternal = resolve; })
    );

    let pushCalled = false;
    let notifySyncComplete!: () => void;
    const syncCompleted = new Promise<void>((resolve) => {
      notifySyncComplete = resolve;
    });

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
      pushCalled = true;
      const itemId = getQueuedChanges()[0].id;
      return new Response(
        JSON.stringify({
          total: 1,
          successful: 1,
          failed: 0,
          results: [{ changeId: itemId, success: true }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const engine = new SyncEngine({
      autoSyncInterval: 60_000,
      onSyncStateChange: () => undefined,
      onPendingCountChange: () => undefined,
      onError: () => undefined,
      onSyncComplete: () => notifySyncComplete(),
    });

    const returned = engine.sync();
    expect(returned).toBe(externalFlight);
    expect(pushCalled).toBe(false);

    releaseExternal();
    await externalFlight;
    await syncCompleted;

    expect(pushCalled).toBe(true);
    expect(getQueuedChanges()).toHaveLength(0);
  });

  it("Finding 11: falls back to created_at for Message conflict/LWW and bridges Dexie local data on pull", async () => {
    const localMsg = {
      id: "m1",
      created_at: "2026-01-02T00:00:00.000Z",
      content: "local text",
      sync_status: "pending",
    };
    const remoteMsg = {
      id: "m1",
      created_at: "2026-01-03T00:00:00.000Z",
      content: "remote text",
      sync_status: "synced",
    };

    expect(detectConflict(localMsg, remoteMsg, "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(autoResolve(localMsg, remoteMsg, "latest_wins").winner).toBe("remote");
    const conflict = createConflict("message", "m1", localMsg, remoteMsg);
    expect(conflict.localUpdatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(conflict.remoteUpdatedAt).toBe("2026-01-03T00:00:00.000Z");

    // Local Dexie pull payload + apply
    const localProjects: LocalProject[] = [
      {
        localId: "loc-p1",
        remoteId: "rem-p1",
        clerkUserId: "u1",
        name: "Local Pending Name",
        currentPhase: "spec",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-02T00:00:00.000Z"),
        syncStatus: "pending",
      },
    ];
    const localMessages: LocalMessage[] = [];
    const payload = buildLocalPullPayload(localProjects, localMessages);
    expect(Object.keys(payload.projects)).toEqual(["loc-p1"]);
    expect(payload.projects["loc-p1"].name).toBe("Local Pending Name");

    const writtenProjects: LocalProject[] = [];
    const writtenMessages: LocalMessage[] = [];
    const mockDb = {
      projects: {
        toArray: async () => localProjects,
        bulkPut: async (items: LocalProject[]) => { writtenProjects.push(...items); },
      },
      messages: {
        toArray: async () => localMessages,
        bulkPut: async (items: LocalMessage[]) => { writtenMessages.push(...items); },
      },
    };

    const pulledProjects: Project[] = [
      {
        id: "rem-p1",
        clerk_user_id: "u1",
        name: "Remote Overwrite Attempt",
        initial_idea: null,
        current_phase: "spec",
        request_content: null,
        spec_content: null,
        spec_config: null,
        plan_content: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-05T00:00:00.000Z",
        deleted_at: null,
        local_id: "loc-p1",
        sync_status: "synced",
        last_synced_at: "2026-01-05T00:00:00.000Z",
      },
      {
        id: "rem-p2",
        clerk_user_id: "u1",
        name: "Brand New Remote Project",
        initial_idea: null,
        current_phase: "request",
        request_content: null,
        spec_content: null,
        spec_config: null,
        plan_content: null,
        created_at: "2026-01-04T00:00:00.000Z",
        updated_at: "2026-01-04T00:00:00.000Z",
        deleted_at: null,
        local_id: "loc-p2",
        sync_status: "synced",
        last_synced_at: "2026-01-04T00:00:00.000Z",
      },
    ];
    const pulledMessages: Message[] = [
      {
        id: "rem-m1",
        project_id: "rem-p2",
        phase: "request",
        role: "assistant",
        content: "Pulled message",
        model: null,
        provider: null,
        input_tokens: null,
        output_tokens: null,
        cost: null,
        created_at: "2026-01-04T01:00:00.000Z",
        local_id: "loc-m1",
        sync_status: "synced",
      },
    ];

    const applied = await applyPulledEntitiesToLocalDb(
      mockDb,
      localProjects,
      localMessages,
      pulledProjects,
      pulledMessages
    );
    expect(applied.projectsApplied).toBe(2);
    expect(applied.messagesApplied).toBe(1);
    // Pending local edit protected while new remote project & message are persisted!
    expect(writtenProjects.find((p) => p.localId === "loc-p1")?.name).toBe("Local Pending Name");
    expect(writtenProjects.find((p) => p.localId === "loc-p2")?.name).toBe("Brand New Remote Project");
    expect(writtenMessages[0].projectLocalId).toBe("loc-p2");
    expect(writtenMessages[0].content).toBe("Pulled message");
  });

  it("Finding 12: guards useChat partial-message append strictly against stop reason, generation, mount, and projectId/phase", () => {
    const base = {
      abortReason: "stop" as const,
      mounted: true,
      requestGeneration: 3,
      currentGeneration: 4,
      requestProjectId: "proj-A",
      currentProjectId: "proj-A",
      requestPhase: "spec" as const,
      currentPhase: "spec" as const,
      fullContent: "partial response",
    };

    expect(shouldAppendPartialOnAbort(base)).toBe(true);
    expect(shouldAppendPartialOnAbort({ ...base, abortReason: "clear" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, abortReason: "superseded" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, abortReason: "switch" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, abortReason: "unmount" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, mounted: false })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, currentProjectId: "proj-B" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, currentPhase: "plan" })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, currentGeneration: 5 })).toBe(false);
    expect(shouldAppendPartialOnAbort({ ...base, fullContent: "" })).toBe(false);
  });
});

describe("Cold-Review Findings 10 & 14: Strict NODE_ENV=development opt-in, Ollama port 11434 only, scoped CORS & env alignment", () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origOllama = process.env.ALLOW_LOCAL_OLLAMA;
  const origDebug = process.env.ENABLE_DEBUG_ENDPOINT;

  beforeEach(() => {
    authMock.mockResolvedValue({ userId: "user_dev_1" });
  });

  afterEach(() => {
    const env = process.env as Record<string, string | undefined>;
    if (origNodeEnv === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = origNodeEnv;
    if (origOllama === undefined) delete env.ALLOW_LOCAL_OLLAMA;
    else env.ALLOW_LOCAL_OLLAMA = origOllama;
    if (origDebug === undefined) delete env.ENABLE_DEBUG_ENDPOINT;
    else env.ENABLE_DEBUG_ENDPOINT = origDebug;
  });

  it("Finding 10: fails closed for unset/staging NODE_ENV and restricts loopback Ollama strictly to port 11434", async () => {
    const env = process.env as Record<string, string | undefined>;
    delete env.ALLOW_LOCAL_OLLAMA;

    delete env.NODE_ENV;
    expect(isLocalOllamaAllowed()).toBe(false);

    env.NODE_ENV = "staging";
    expect(isLocalOllamaAllowed()).toBe(false);

    env.NODE_ENV = "production";
    expect(isLocalOllamaAllowed()).toBe(false);

    env.NODE_ENV = "development";
    expect(isLocalOllamaAllowed()).toBe(true);

    // /api/debug requires explicit NODE_ENV === "development" AND ENABLE_DEBUG_ENDPOINT === "true"
    const { GET } = await import("@/app/api/debug/route");
    env.ENABLE_DEBUG_ENDPOINT = "true";

    env.NODE_ENV = "staging";
    expect((await GET()).status).toBe(404);

    delete env.NODE_ENV;
    expect((await GET()).status).toBe(404);

    env.NODE_ENV = "development";
    expect((await GET()).status).toBe(200);

    // Ollama port allowlist strictly 11434 (no loopback 80/443!)
    expect(OLLAMA_ALLOWED_PORTS).toEqual([11434]);
    expect(
      validateOutboundUrlSyntax("http://127.0.0.1:80/admin", { allowLocalOllama: true }).ok
    ).toBe(false);
    expect(
      validateOutboundUrlSyntax("https://127.0.0.1:443/admin", { allowLocalOllama: true }).ok
    ).toBe(false);
    expect(
      validateOutboundUrlSyntax("http://localhost/admin", { allowLocalOllama: true }).ok
    ).toBe(false);
    expect(
      validateOutboundUrlSyntax("http://127.0.0.1:11434/api/chat", { allowLocalOllama: true }).ok
    ).toBe(true);
    expect(
      validateOutboundUrlSyntax("https://ollama.example.com/api/chat", { allowLocalOllama: true }).ok
    ).toBe(true);
  });

  it("Finding 14: restricts CORS preflight origins (no wildcard *) and aligns .env.production.example to ENCRYPTION_SECRET", () => {
    expect(
      resolveAllowedCaptureOrigin("https://app.example.com", "https://app.example.com")
    ).toBe("https://app.example.com");
    expect(
      resolveAllowedCaptureOrigin(
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "https://app.example.com",
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
      )
    ).toBe("chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    expect(
      resolveAllowedCaptureOrigin("https://evil.example", "https://app.example.com", "*")
    ).toBeNull();
    expect(
      resolveAllowedCaptureOrigin("null", "https://app.example.com", "null")
    ).toBeNull();

    const repoRoot = path.resolve(process.cwd());
    const middlewareSrc = fs.readFileSync(path.join(repoRoot, "middleware.ts"), "utf8");
    expect(middlewareSrc).not.toContain('"Access-Control-Allow-Origin": "*"');
    expect(middlewareSrc).toContain("isCaptureRoute");

    const envProdExample = fs.readFileSync(
      path.join(repoRoot, ".env.production.example"),
      "utf8"
    );
    expect(envProdExample).toContain("ENCRYPTION_SECRET=");
    expect(envProdExample).not.toContain("ENCRYPTION_KEY=");
  });
});
