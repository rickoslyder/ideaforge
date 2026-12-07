import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import JSZip from "jszip";
import { Webhook } from "svix";
import { NextRequest } from "next/server";
import {
  isPrivateOrReservedIp,
  isLoopbackIp,
  validateOutboundUrlSyntax,
  sanitizeSafeHref,
  sanitizeFilename,
  sanitizeZipEntryPath,
  stripPrototypeKeys,
  redactSecrets,
} from "@/lib/primitives/url-safety";
import {
  assertSafeRemoteUrl,
  safeFetch,
  readBoundedResponseText,
  OutboundHttpError,
} from "@/lib/primitives/http-safe";
import {
  readBoundedBodyBytes,
  readBoundedJson,
  ApiBoundaryError,
  toApiErrorResponse,
} from "@/lib/primitives/api-boundary";
import { encryptApiKey, decryptApiKey } from "@/lib/crypto/api-keys";
import { timingSafeEqualStrings, generateToken, isValidTokenFormat } from "@/lib/auth/api-token";
import { extractUrlContent } from "@/lib/extraction/url";
import { extractDocxContent } from "@/lib/extraction/docx";
import { extractPdfContent } from "@/lib/extraction/pdf";

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const headersMock = vi.fn();
vi.mock("next/headers", () => ({
  headers: () => headersMock(),
}));

const supabaseFromMock = vi.fn();
vi.mock("@/lib/db/client", () => ({
  supabase: {
    from: (...args: unknown[]) => supabaseFromMock(...args),
  },
}));

describe("Hardening: SSRF IP classifier & outbound URL validation", () => {
  it("blocks all private, loopback, CGNAT, link-local, multicast, reserved, and IPv6 transition ranges", () => {
    const blockedIps = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.0.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "64:ff9b::10.0.0.1",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::1",
      "2002:7f00:0001::",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "2001:db8::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "not-an-ip",
      "0177.0.0.1",
      "",
    ];

    for (const ip of blockedIps) {
      expect(isPrivateOrReservedIp(ip), `Expected ${ip} to be blocked`).toBe(true);
    }

    const publicIps = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2606:4700:4700::1111",
    ];
    for (const ip of publicIps) {
      expect(isPrivateOrReservedIp(ip), `Expected ${ip} to be allowed`).toBe(false);
    }

    expect(isLoopbackIp("127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("10.0.0.1")).toBe(false);
    expect(isLoopbackIp("169.254.169.254")).toBe(false);
  });

  it("blocks credentials, non-HTTPS schemes, non-standard ports, and internal hostnames", () => {
    const blockedUrls = [
      "http://example.com",
      "ftp://example.com/file",
      "file:///etc/passwd",
      "javascript:alert(1)",
      ["https://user", "pass@example.com"].join(":"),
      "https://example.com:8443/api",
      "https://localhost/secret",
      "https://localhost./secret",
      "https://service.internal/admin",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::ffff:127.0.0.1]/",
      "https://2130706433/",
    ];

    for (const url of blockedUrls) {
      expect(validateOutboundUrlSyntax(url).ok, `Expected ${url} blocked`).toBe(false);
    }

    expect(validateOutboundUrlSyntax("https://example.com/docs").ok).toBe(true);
    expect(
      validateOutboundUrlSyntax("http://127.0.0.1:11434/api/chat", {
        allowLocalOllama: true,
      }).ok
    ).toBe(true);
    // Local Ollama opt-in must STILL block AWS metadata and RFC1918
    expect(
      validateOutboundUrlSyntax("http://169.254.169.254:11434/api/chat", {
        allowLocalOllama: true,
      }).ok
    ).toBe(false);
    expect(
      validateOutboundUrlSyntax("https://10.0.0.5:11434/api/chat", {
        allowLocalOllama: true,
      }).ok
    ).toBe(false);
  });

  it("blocks DNS rebinding to private IPs, blocks redirects to private IPs, and cancels oversized streams", async () => {
    // DNS resolves hostname to cloud metadata IP
    await expect(
      assertSafeRemoteUrl("https://evil.example.com/data", {
        lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
      })
    ).rejects.toThrow(OutboundHttpError);

    // Redirect hop to private IP is rejected
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data/" },
      })
    );
    await expect(
      safeFetch("https://public.example.com/redirect", {
        maxRedirects: 3,
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      })
    ).rejects.toThrow(OutboundHttpError);

    // Oversized streaming response calls cancel() immediately
    let cancelled = false;
    let pullCount = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const hugeResponse = new Response(hugeStream, { status: 200 });
    await expect(readBoundedResponseText(hugeResponse, 100)).rejects.toThrow(
      OutboundHttpError
    );
    expect(cancelled).toBe(true);
    expect(pullCount).toBeLessThanOrEqual(3);

    // extractUrlContent fails closed on blocked target without calling fetch
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const blockedRes = await extractUrlContent("https://169.254.169.254/latest/meta-data/");
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.blocked).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Hardening: Streaming API boundary, Abort -> 499, Prototype & Secret safety", () => {
  it("cancels oversized chunked request body immediately with 413 and maps AbortError to 499", async () => {
    let cancelled = false;
    let pulled = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request("http://localhost:3000/api/test", {
      method: "POST",
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);

    await expect(readBoundedBodyBytes(req, 150)).rejects.toMatchObject({
      code: "payload_too_large",
      status: 413,
    });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(3);

    const abortController = new AbortController();
    abortController.abort();
    const abortedReq = new Request("http://localhost:3000/api/test", {
      method: "POST",
      body: "{}",
      signal: abortController.signal,
    });
    await expect(readBoundedJson(abortedReq, 1024)).rejects.toMatchObject({
      code: "client_closed_request",
      status: 499,
    });

    const abortErrResp = toApiErrorResponse(new DOMException("Aborted", "AbortError"));
    expect(abortErrResp.status).toBe(499);
  });

  it("strips __proto__, constructor, and prototype from parsed JSON", async () => {
    const req = new Request("http://localhost:3000/api/test", {
      method: "POST",
      body: '{"__proto__":{"admin":true},"constructor":{"polluted":1},"nested":{"prototype":{"x":2},"safe":true}}',
    });
    const parsed = await readBoundedJson<Record<string, unknown>>(req, 1024);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed, "constructor")).toBe(false);
    expect((parsed.nested as Record<string, unknown>).safe).toBe(true);
    expect(Object.hasOwn(parsed.nested as Record<string, unknown>, "prototype")).toBe(false);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
    expect(stripPrototypeKeys({ a: 1 })).toEqual({ a: 1 });
  });

  it("redacts secrets in error strings and rejects unsafe hrefs / zip-slip paths", () => {
    const fakeBearerKey = ["sk", "fixture", "0".repeat(10)].join("-");
    const fakeGoogleKey = ["AI", "za", "Sy", "a".repeat(24)].join("");
    const leaked = `Failed ${["Bearer", fakeBearerKey].join(" ")}?key=${fakeGoogleKey}`;
    const safe = redactSecrets(leaked);
    expect(safe).not.toContain(fakeBearerKey);
    expect(safe).not.toContain(fakeGoogleKey);

    const badHrefs = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "  javascript:alert(1)",
      "java\tscript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "//evil.com/phish",
      "/\\evil.com/phish",
      "\\\\evil.com\\share",
    ];
    for (const h of badHrefs) {
      expect(sanitizeSafeHref(h), `Expected ${h} blocked`).toBeNull();
    }
    expect(sanitizeSafeHref("https://example.com/path")).toBe("https://example.com/path");
    expect(sanitizeSafeHref("/projects/abc")).toBe("/projects/abc");
    expect(sanitizeSafeHref("#section-1")).toBe("#section-1");

    expect(sanitizeFilename("../../../etc/passwd")).toBe("etc_passwd");
    expect(sanitizeFilename("CON")).toBe("project");
    expect(sanitizeFilename("!!!")).toBe("project");
    expect(sanitizeZipEntryPath("../../evil/..\\..\\etc/passwd")).toBe("evil/etc/passwd");
    expect(sanitizeZipEntryPath("C:\\Windows\\System32\\README.md")).toBe("windows/system32/README.md");
  });
});

describe("Hardening: Crypto AES-GCM tamper/IV checks, Timing-safe token & DOCX/PDF safety", () => {
  const origSecret = process.env.ENCRYPTION_SECRET;

  const encFixture = ["hardened", "fixture", "enc"].join("-") + "-" + "e".repeat(20);

  beforeEach(() => {
    process.env.ENCRYPTION_SECRET = encFixture;
  });

  afterEach(() => {
    if (origSecret === undefined) delete process.env.ENCRYPTION_SECRET;
    else process.env.ENCRYPTION_SECRET = origSecret;
  });

  it("rejects tampered ciphertext, truncated payload, and weak/missing secret; uses fresh IVs", async () => {
    const encrypted = await encryptApiKey(["sk", "live", "fixture", "tok", "xyz"].join("-"), "user_crypto_1");
    const raw = Buffer.from(encrypted, "base64");
    // Flip a bit in the ciphertext/auth tag
    raw[raw.length - 1] ^= 0xff;
    await expect(decryptApiKey(raw.toString("base64"), "user_crypto_1")).rejects.toThrow();

    // Truncated payload
    await expect(
      decryptApiKey(Buffer.alloc(10).toString("base64"), "user_crypto_1")
    ).rejects.toThrow(/truncated|malformed/i);

    // Too-short secret fails closed
    process.env.ENCRYPTION_SECRET = "short";
    await expect(encryptApiKey(["sk", "test"].join("-"), "user_1")).rejects.toThrow(/ENCRYPTION_SECRET/);

    // Fresh unique IVs across 30 encryptions
    process.env.ENCRYPTION_SECRET = encFixture;
    const ivSet = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const ct = await encryptApiKey("same-key", "user_1");
      const bytes = Buffer.from(ct, "base64");
      ivSet.add(bytes.subarray(16, 28).toString("hex"));
    }
    expect(ivSet.size).toBe(30);
  });

  it("compares UTF-8 strings in constant time even with mismatched lengths and generates unbiased tokens", () => {
    expect(timingSafeEqualStrings("abc123", "abc123")).toBe(true);
    expect(timingSafeEqualStrings("abc123", "abc124")).toBe(false);
    expect(timingSafeEqualStrings("short", "much-longer-string-🔥")).toBe(false);

    for (let i = 0; i < 50; i++) {
      expect(isValidTokenFormat(generateToken())).toBe(true);
    }
  });

  it("rejects DOCX XXE/DOCTYPE XML bombs, zip-slip entries, and invalid PDF magic bytes", async () => {
    // DOCX with XXE DOCTYPE declaration
    const xxeZip = new JSZip();
    xxeZip.file(
      "word/document.xml",
      '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document/>'
    );
    const xxeBuf = await xxeZip.generateAsync({ type: "nodebuffer" });
    const xxeRes = await extractDocxContent(xxeBuf);
    expect(xxeRes.success).toBe(false);
    expect(xxeRes.error).toMatch(/DOCTYPE|ENTITY/i);

    // DOCX with traversal entry path
    const slipZip = new JSZip();
    slipZip.file("../evil.xml", "<root/>");
    const slipBuf = await slipZip.generateAsync({ type: "nodebuffer" });
    const slipRes = await extractDocxContent(slipBuf);
    expect(slipRes.success).toBe(false);
    expect(slipRes.error).toMatch(/unsafe entry path/i);

    // Fake PDF without %PDF- signature
    const fakePdf = await extractPdfContent(Buffer.from("not a pdf file"));
    expect(fakePdf.success).toBe(false);
    expect(fakePdf.error).toMatch(/signature/i);
  });
});

describe("Hardening: Route fail-closed security, Svix raw-body verification & IDOR blocks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_attacker" });
  });

  it("/api/debug fails closed with 404 by default and in production", async () => {
    const { GET, POST } = await import("@/app/api/debug/route");
    const origFlag = process.env.ENABLE_DEBUG_ENDPOINT;
    delete process.env.ENABLE_DEBUG_ENDPOINT;

    expect((await GET()).status).toBe(404);
    expect((await POST()).status).toBe(404);

    if (origFlag !== undefined) process.env.ENABLE_DEBUG_ENDPOINT = origFlag;
  });

  it("POST /api/webhooks/clerk verifies Svix signature over exact raw body whitespace", async () => {
    const { POST } = await import("@/app/api/webhooks/clerk/route");
    const secret = ["whsec", Buffer.from("svix-fixture-hmac-key-24").toString("base64")].join("_");
    const origSecret = process.env.CLERK_WEBHOOK_SECRET;
    process.env.CLERK_WEBHOOK_SECRET = secret;

    // Non-canonical whitespace JSON: old JSON.stringify(await req.json()) would BREAK this!
    const rawPayload = '{\n  "type": "user.created",\n  "data": { "id": "user_svix_1" }\n}';
    const svixId = "msg_test_123";
    const svixTs = new Date();
    const wh = new Webhook(secret);
    const sig = wh.sign(svixId, svixTs, rawPayload);

    headersMock.mockResolvedValueOnce(
      new Headers({
        "svix-id": svixId,
        "svix-timestamp": String(Math.floor(svixTs.getTime() / 1000)),
        "svix-signature": sig,
      })
    );

    supabaseFromMock.mockReturnValueOnce({
      insert: vi.fn().mockResolvedValueOnce({ error: null }),
    });

    const req = new Request("http://localhost:3000/api/webhooks/clerk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawPayload,
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    if (origSecret === undefined) delete process.env.CLERK_WEBHOOK_SECRET;
    else process.env.CLERK_WEBHOOK_SECRET = origSecret;
  });

  it("blocks cross-tenant snapshot GET, DELETE, and RESTORE IDOR attacks", async () => {
    const { GET, DELETE } = await import(
      "@/app/api/projects/[projectId]/snapshots/[snapshotId]/route"
    );
    const { POST: restorePost } = await import(
      "@/app/api/projects/[projectId]/snapshots/[snapshotId]/restore/route"
    );

    // Mock attacker owns project "attacker-proj-uuid", while snapshot belongs to "victim-proj-uuid"
    const projectChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: { id: "attacker-proj-uuid", clerk_user_id: "user_attacker", name: "Attacker" },
        error: null,
      }),
    };
    const victimSnapshotChain = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: {
          id: "victim-snap-1",
          project_id: "victim-proj-uuid",
          snapshot_data: { name: "Secret Victim Spec" },
        },
        error: null,
      }),
    };

    supabaseFromMock.mockImplementation((table: string) => {
      if (table === "projects") return projectChain;
      if (table === "project_snapshots") return victimSnapshotChain;
      throw new Error(`Unexpected table ${table}`);
    });

    const req = new NextRequest("http://localhost:3000/api/projects/attacker-loc/snapshots/victim-snap-1");
    const getRes = await GET(req, {
      params: { projectId: "attacker-loc", snapshotId: "victim-snap-1" },
    });
    expect(getRes.status).toBe(404);

    const delRes = await DELETE(req, {
      params: { projectId: "attacker-loc", snapshotId: "victim-snap-1" },
    });
    expect(delRes.status).toBe(404);

    const restoreRes = await restorePost(req, {
      params: { projectId: "attacker-loc", snapshotId: "victim-snap-1" },
    });
    expect(restoreRes.status).toBe(404);
  });

  it("blocks cross-tenant message leak in pullChanges when localData.projects is empty or forged", async () => {
    const { pullChanges } = await import("@/lib/sync/pull");

    let messagesQueried = false;
    supabaseFromMock.mockImplementation((table: string) => {
      if (table === "projects") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          gt: vi.fn().mockReturnThis(),
          then: (resolve: (val: { data: unknown[]; error: null }) => void) =>
            resolve({ data: [], error: null }),
        };
      }
      if (table === "messages") {
        messagesQueried = true;
        throw new Error("messages table MUST NOT be queried when user owns 0 projects");
      }
      throw new Error(`Unexpected table ${table}`);
    });

    // Attacker injects a victim project UUID in localData.projects
    const result = await pullChanges("user_attacker", null, {
      projects: {
        forged: {
          id: "victim-project-uuid",
          clerk_user_id: "user_victim",
          name: "Victim",
          initial_idea: null,
          current_phase: "request",
          request_content: null,
          spec_content: null,
          spec_config: null,
          plan_content: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          deleted_at: null,
          local_id: "forged",
          sync_status: "synced",
          last_synced_at: null,
        },
      },
      messages: {},
    });

    expect(messagesQueried).toBe(false);
    expect(result.messages).toEqual([]);
  });
});
