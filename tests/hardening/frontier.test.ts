import { describe, it, expect } from "vitest";
import {
  compare,
  leaders,
  feedRoot,
  match,
  eligible,
  experiment,
  type Claim,
  type Watch,
  type Measurement,
} from "../../lib/frontier";
const claim: Claim = {
  id: "e1",
  model: "model",
  status: "approved",
  date: "2026-03-01",
  published: "2026-02-02",
  eligible: true,
  lane: "frontier",
  grade: "partner-verified",
  title: "Video verification against written evidence",
  baseline: "manual review",
  delta: "Assisted review",
  tags: ["video-perception", "verification"],
  link: "https://example.org/a",
};
const w: Watch = {
  name: "Library",
  id: "w1",
  reason: "video verification too expensive",
  test: "Review five recordings",
  status: "Deferred",
  target: "save two hours",
  focus: "",
};
const row: Measurement = {
  date: "2024-01-01",
  basis: "release",
  model: "model",
  revision: "abc",
  metric: "minutes",
  setup: "A",
  suite: "1",
  value: 5,
  low: 3,
  high: 7,
  official: true,
  source: "https://example.org",
};
describe("private history", () => {
  it("keeps historical, weak, future and unapproved evidence out of suggestions", () => {
    const now = Date.parse("2026-03-11");
    expect(eligible(claim, now)).toBe(true);
    for (const change of [
      { date: "2025-01-01" },
      { published: "2020-01-01" },
      { date: "2026-04-04" },
      { date: "" },
      { eligible: false },
      { grade: "vendor-reported" },
      { status: "proposed" },
      { lane: "anodyne" },
      { baseline: "" },
      { link: "javascript:x" },
    ])
      expect(eligible({ ...claim, ...change }, now)).toBe(false);
  });
  it("requires multiple shared terms and a capability term", () => {
    expect(match(claim, w)).toEqual(["video", "verification"]);
    expect(match(claim, { ...w, reason: "written evidence" })).toEqual([]);
    expect(match(claim, { ...w, reason: "verification" })).toEqual([]);
    expect(experiment(claim, w)).toContain(w.target);
  });
  it("rejects ambiguous network endpoints", () => {
    expect(feedRoot("machine.tail.ts.net:15443")).toBe(
      "https://machine.tail.ts.net:15443",
    );
    for (const value of [
      "127.0.0.1",
      "host.example.com",
      "test.a.ts.net:15443@host",
      "a.b.ts.net:15443/foo",
    ])
      expect(() => feedRoot(value)).toThrow();
  });
  it("only screens leaders in one cohort and keeps uncertain ties", () => {
    const b = {
      ...row,
      model: "b",
      date: "2026-01-01",
      low: 6,
      value: 8,
      high: 10,
    };
    const c = { ...b, model: "c", low: 8, value: 9 };
    expect(leaders([row, b, c])).toEqual([b, c]);
    expect(compare(row, b)).toContain("Overlapping");
    expect(compare(row, c)).toContain("Higher");
    for (const change of [
      { metric: "other" },
      { suite: "other" },
      { setup: "other" },
      { basis: "upload" },
    ]) {
      expect(compare(row, { ...b, ...change })).toContain("Different");
      expect(leaders([row, { ...b, ...change }])).toEqual([]);
    }
    expect(leaders([row, { ...b, low: undefined }])).toEqual([]);
  });
});
