import { describe, it, expect, vi } from "vitest";
import { syncIdentity } from "@/lib/sync/identity";
describe("Production compatibility", () => {
  it("uses a stable UUID per scope, record type and local identity", async () => {
    const id = await syncIdentity("projects", "one", "same");
    expect(id).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(await syncIdentity("projects", "one", "same")).toBe(id);
    expect(await syncIdentity("projects", "two", "same")).not.toBe(id);
    expect(await syncIdentity("messages", "one", "same")).not.toBe(id);
    expect(await syncIdentity("projects", "one", "other")).not.toBe(id);
  });
  it.each([true, false])(
    "probes only schema metadata and reports readiness %s",
    async (ok) => {
      vi.resetModules();
      const select = vi.fn().mockReturnThis();
      const db = {
        select,
        limit: vi.fn().mockReturnThis(),
        abortSignal: vi
          .fn()
          .mockResolvedValue(
            ok
              ? { status: 200 }
              : { status: 403, error: "internal diagnostic" },
          ),
      };
      vi.doMock("@/lib/db/client", () => ({
        getSupabase: () => ({ from: () => db }),
      }));
      const { GET } = await import("@/app/api/health/route");
      expect((await GET(new Request("https://fixture.test/api/health"))).status).toBe(200);
      expect(select).not.toHaveBeenCalled();
      const req = new Request("https://fixture.test/api/health?ready=1");
      const res = await GET(req);
      expect(res.status).toBe(ok ? 200 : 503);
      expect(await res.clone().json()).toMatchObject({ ready: ok });
      expect(await res.text()).not.toContain("internal diagnostic");
      await GET(req);
      expect(select).toHaveBeenCalledTimes(4);
      for (const args of select.mock.calls)
        expect(args[1]).toEqual({ head: true });
    },
  );
});
