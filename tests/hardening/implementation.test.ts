import { describe, it, expect } from "vitest";
import {
  sections,
  changedLines,
  affected,
  packet,
  withHistory,
  tasks,
} from "@/lib/implementation";
import { parsePlan, serializePlan } from "@/lib/parsers/plan-steps";
import { calculateCost, formatCost } from "@/lib/pricing/estimate";
import type { LocalProject } from "@/lib/local-db/schema";
import { mergeProject } from "@/lib/sync/reconcile";
import { toSyncProject } from "@/lib/sync/local-bridge";
const p: LocalProject = {
  localId: "one",
  clerkUserId: "owner",
  name: "Test",
  specContent: "## Storage\nLocal cache",
  requestContent: "Save bookmarks",
  currentPhase: "plan",
  createdAt: new Date(),
  updatedAt: new Date(),
  syncStatus: "pending",
};
describe("Implementation workflow", () => {
  it("tracks changed requirements without losing approved decisions", () => {
    const approved = {
      ...p,
      specConfig: {
        sections: [],
        handoff: { notes: { Goals: "Read offline" } },
      },
    };
    const updated: LocalProject = {
      ...approved,
      ...withHistory(approved, { requestContent: "Save bookmarks offline" }),
    };
    expect(updated.specConfig?.handoff?.baseline?.request).toBe(
      "Save bookmarks",
    );
    expect(packet(updated)).toContain("Read offline");
    expect(packet(updated)).toContain("Review pending");
    expect(
      affected(
        changedLines("Save bookmarks", "Save bookmarks offline"),
        "Local offline cache",
      ),
    ).toBe(true);
  });
  it("preserves fenced code and section boundaries", () => {
    const text = "## One\n```\n## comment\n```\n\n## Two\nBody";
    const parts = sections(text);
    expect(parts.map((p) => p.heading)).toEqual(["One", "Two"]);
    expect(parts.map((p) => p.content).join("")).toBe(text);
  });
  it("retains dependencies and evidence through plan round trips", () => {
    const plan = serializePlan(
      parsePlan(
        JSON.stringify({
          steps: [
            { title: "Ship", tasks: ["Test"], dependencies: ["Build"] },
            { title: "Verify", tasks: ["Check"] },
          ],
        }),
      ),
    );
    expect(tasks(plan)).toHaveLength(2);
    expect(tasks(plan)[0].dependencies).toEqual("Build");
    const out = packet({
      ...p,
      planContent: plan,
      specConfig: {
        sections: [],
        handoff: {
          evidence: {
            "Ship / Test": {
              commit: "abc1234",
              verification: "passed",
              requirement: "R1",
            },
          },
        },
      },
    });
    for (const s of ["Build", "abc1234", "passed", "R1"])
      expect(out).toContain(s);
  });
  it("handles JSONB key reordering after a lost acknowledgement", () => {
    const project = {
      ...p,
      specConfig: { sections: [], handoff: { notes: { Goals: "Learn" } } },
    };
    const remote = toSyncProject(project);
    remote.spec_config = { handoff: project.specConfig.handoff, sections: [] };
    expect(mergeProject(project, remote).syncStatus).toBe("synced");
    expect(() =>
      mergeProject(p, { ...remote, clerk_user_id: "other" }),
    ).toThrow();
  });
  it("never quotes free inference for a missing price", () => {
    const cost = calculateCost("missing", 100, 500, {
      models: {},
      lastFetched: new Date().toISOString(),
      source: "fallback",
    });
    expect(formatCost(cost.totalCost)).toBe("Unknown");
  });
});

import { opportunities } from "@/lib/opportunities";
it("ranks recurring captures and counts the same source only once", () => {
  const c = {
    id: "a",
    title: "Improve library search",
    tags: null,
    source_url: "https://example.test/a",
    selected_text: null,
    idea: null,
  };
  const [top] = opportunities([
    { ...c, id: "c", title: "Other search" },
    c,
    { ...c, id: "b", source_url: c.source_url + "#link" },
  ]);
  expect(top.capture.id).toBe("a");
  expect(top.related.map((x) => x.id)).toEqual(["b"]);
  expect(top.sources).toBe(1);
});
