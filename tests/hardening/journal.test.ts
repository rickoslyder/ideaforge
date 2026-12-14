import { it, expect, vi } from "vitest";
import { issueTicket, verifyTicket } from "@/lib/frontier-ticket";
it("issues time-limited, account-bound tickets and rejects tampering", () => {
  vi.stubEnv("CLERK_SECRET_KEY", "temporary-test-secret");
  try {
    const now = Date.now();
    const a = issueTicket("a", now);
    const b = issueTicket("b", now);
    expect(verifyTicket(a, now)).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyTicket(a, now)).not.toBe(verifyTicket(b, now));
    expect(verifyTicket(a, now + 60000)).toBeNull();
    expect(verifyTicket(a.slice(0, 64) + b.slice(64), now)).toBeNull();
    expect(verifyTicket("", now)).toBeNull();
    vi.stubEnv("CLERK_SECRET_KEY", "rotated");
    expect(verifyTicket(a, now)).toBeNull();
    expect(verifyTicket(issueTicket("a", now), now)).toBe(a.slice(0, 64));
  } finally {
    vi.unstubAllEnvs();
  }
});
