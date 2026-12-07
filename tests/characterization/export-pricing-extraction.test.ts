import { describe, it, expect, vi, afterEach } from "vitest";
import JSZip from "jszip";
import { exportToMarkdown, exportPhaseToMarkdown } from "@/lib/export/markdown";
import { exportToJson, exportPhaseToJson } from "@/lib/export/json";
import { sanitizeFilename } from "@/lib/export/clipboard";
import { exportToZip } from "@/lib/export/zip";
import { chunkContent, summarizeChunks } from "@/lib/extraction/chunker";
import { extractUrlContent } from "@/lib/extraction/url";
import { calculateCost, estimateTokenCount, calculateComparisonCost } from "@/lib/pricing/estimate";
import { getPricingForModel } from "@/lib/pricing/fetch";
import type { ProjectDetail } from "@/types/project";
import type { PricingData } from "@/lib/pricing/types";

const sampleProject: ProjectDetail = {
  localId: "loc-proj-1",
  remoteId: "rem-proj-1",
  name: "My Great Project",
  currentPhase: "spec",
  requestContent: "Build a note app",
  specContent: "# Spec\nDetails",
  planContent: "## Step 1: Init",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-02T00:00:00.000Z"),
};

describe("Characterization: lib/export/*", () => {
  it("exports markdown and json formats consistently", () => {
    const md = exportToMarkdown(sampleProject);
    expect(md).toContain("# My Great Project");
    expect(md).toContain("## Request");
    expect(md).toContain("## Specification");

    expect(exportPhaseToMarkdown(sampleProject, "request")).toContain("Build a note app");

    const json = JSON.parse(exportToJson(sampleProject));
    expect(json.project.name).toBe("My Great Project");

    const phaseJson = JSON.parse(exportPhaseToJson(sampleProject, "spec"));
    expect(phaseJson.phase).toBe("spec");
    expect(phaseJson.content).toBe("# Spec\nDetails");
  });

  it("sanitizes filenames and builds valid zip archives", async () => {
    expect(sanitizeFilename("My Great Project!")).toBe("my_great_project");
    const blob = await exportToZip(sampleProject, "markdown");
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const files = Object.keys(zip.files);
    expect(files.some((f) => f.endsWith("README.md"))).toBe(true);
    expect(files.some((f) => f.endsWith("metadata.json"))).toBe(true);
    expect(files.some((f) => f.endsWith("01_request.md"))).toBe(true);
  });
});

describe("Characterization: lib/extraction/*", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns single chunk for short content and summarizes chunks", () => {
    const chunks = chunkContent("short text", { maxChunkSize: 100, overlap: 0 });
    expect(chunks).toHaveLength(1);
    expect(summarizeChunks(chunks)).toBe("short text");

    const multi = chunkContent("a".repeat(25), { maxChunkSize: 10, overlap: 0 });
    expect(multi).toHaveLength(3);
    expect(summarizeChunks(multi)).toContain("[Part 1/3]");
  });

  it("extracts URL content via Jina Reader when available", async () => {
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Extracted article text", { status: 200 })
    );
    const result = await extractUrlContent("https://example.com/article", {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(mockFetch).toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.content).toBe("Extracted article text");
  });
});

describe("Characterization: lib/pricing/*", () => {
  const pricingData: PricingData = {
    models: {
      "gpt-4o": {
        model: "gpt-4o",
        inputCostPer1kTokens: 0.005,
        outputCostPer1kTokens: 0.015,
        contextWindow: 128000,
      },
      "gpt-4o-mini": {
        model: "gpt-4o-mini",
        inputCostPer1kTokens: 0.00015,
        outputCostPer1kTokens: 0.0006,
        contextWindow: 128000,
      },
    },
    lastFetched: "2026-01-01T00:00:00.000Z",
    source: "fallback",
  };

  it("estimates tokens and model costs deterministically", () => {
    expect(estimateTokenCount("12345678")).toBe(2);
    expect(getPricingForModel(pricingData, "gpt-4o")?.inputCostPer1kTokens).toBe(0.005);

    const est = calculateCost("gpt-4o", 1000, 1000, pricingData);
    expect(est.totalCost).toBeCloseTo(0.02, 6);

    const cmp = calculateComparisonCost(["gpt-4o", "gpt-4o-mini"], "hello world", 500, pricingData);
    expect(cmp.cheapest).toBe("gpt-4o-mini");
    expect(cmp.mostExpensive).toBe("gpt-4o");
  });
});
