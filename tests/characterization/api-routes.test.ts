import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

const pushChangesMock = vi.fn();
vi.mock("@/lib/sync/push", () => ({
  pushChanges: (...args: unknown[]) => pushChangesMock(...args),
}));

const pullChangesMock = vi.fn();
const fullPullMock = vi.fn();
vi.mock("@/lib/sync/pull", () => ({
  pullChanges: (...args: unknown[]) => pullChangesMock(...args),
  fullPull: (...args: unknown[]) => fullPullMock(...args),
}));

const extractUrlMock = vi.fn();
vi.mock("@/lib/extraction/url", () => ({
  extractUrlContent: (...args: unknown[]) => extractUrlMock(...args),
}));

const headersMock = vi.fn();
vi.mock("next/headers", () => ({
  headers: () => headersMock(),
}));

vi.mock("@/lib/db/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

describe("Characterization: API Route Handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_test_1" });
  });

  it("GET /api/health returns healthy status", async () => {
    const { GET } = await import("@/app/api/health/route");
    const res = await GET(new NextRequest("https://fixture.test/api/health"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("healthy");
  });

  it("POST /api/extract/url rejects missing/invalid URL and returns extracted content", async () => {
    const { POST } = await import("@/app/api/extract/url/route");

    const badReq = new NextRequest("http://localhost:3000/api/extract/url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "not-a-url" }),
    });
    const badRes = await POST(badReq);
    expect(badRes.status).toBe(400);

    extractUrlMock.mockResolvedValueOnce({
      success: true,
      content: "Hello extracted world",
      title: "Example",
      source: "direct",
    });

    const okReq = new NextRequest("http://localhost:3000/api/extract/url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    const okRes = await POST(okReq);
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.success).toBe(true);
    expect(okBody.content).toBe("Hello extracted world");
  });

  it("POST /api/webhooks/clerk fails closed when secret or svix headers are missing", async () => {
    const { POST } = await import("@/app/api/webhooks/clerk/route");
    const origSecret = process.env.CLERK_WEBHOOK_SECRET;

    delete process.env.CLERK_WEBHOOK_SECRET;
    const req1 = new Request("http://localhost:3000/api/webhooks/clerk", {
      method: "POST",
      body: "{}",
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(500);

    process.env.CLERK_WEBHOOK_SECRET = [
      "whsec",
      Buffer.from("fixture-webhook-key-" + "0".repeat(12)).toString("base64"),
    ].join("_");
    headersMock.mockResolvedValueOnce(new Headers());
    const req2 = new Request("http://localhost:3000/api/webhooks/clerk", {
      method: "POST",
      body: "{}",
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(400);

    if (origSecret === undefined) delete process.env.CLERK_WEBHOOK_SECRET;
    else process.env.CLERK_WEBHOOK_SECRET = origSecret;
  });

  it("POST /api/sync/push and /api/sync/pull enforce auth and validate payload", async () => {
    const { POST: pushPost } = await import("@/app/api/sync/push/route");
    const { POST: pullPost } = await import("@/app/api/sync/pull/route");

    authMock.mockResolvedValueOnce({ userId: null });
    const unauthRes = await pushPost(
      new Request("http://localhost:3000/api/sync/push", {
        method: "POST",
        body: JSON.stringify({ changes: [] }),
      })
    );
    expect(unauthRes.status).toBe(401);

    const emptyRes = await pushPost(
      new Request("http://localhost:3000/api/sync/push", {
        method: "POST",
        body: JSON.stringify({ changes: [] }),
      })
    );
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ total: 0, successful: 0, failed: 0, results: [] });

    fullPullMock.mockResolvedValueOnce({
      projects: [],
      messages: [],
      conflicts: [],
      lastSyncedAt: "2026-01-01T00:00:00.000Z",
    });
    const pullRes = await pullPost(
      new Request("http://localhost:3000/api/sync/pull", {
        method: "POST",
        body: JSON.stringify({ fullSync: true }),
      })
    );
    expect(pullRes.status).toBe(200);
    expect(fullPullMock).toHaveBeenCalledWith("user_test_1");
  });
});
