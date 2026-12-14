import { test, expect } from "@playwright/test";
import { build } from "esbuild";

test("pair, match a constraint, save an experiment and review history", async ({
  page,
}) => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
 import React from "react"
 import {createRoot} from "react-dom/client"
 import Page from "./app/(dashboard)/frontier/page"
 import {getDb} from "./lib/local-db/client"
 window.projects=()=>getDb().projects.toArray()
 createRoot(document.getElementById("app")).render(<Page/>)`,
    },
    bundle: true,
    format: "iife",
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "fixture",
        setup(b) {
          b.onResolve(
            { filter: /^(@clerk\/nextjs|@\/hooks\/use-captures)$/ },
            () => ({ path: "auth", namespace: "fixture" }),
          );
          b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents:
              'export const useAuth=()=>({userId:"reader"});export const useCaptures=()=>({captures:[]})',
          }));
        },
      },
    ],
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const generated = new Date().toISOString();
  const claim = {
    date: generated.slice(0, 10),
    published: generated.slice(0, 10),
    title: "Verification against video evidence",
    id: "test",
    grade: "partner-verified",
    model: "Fixture",
    tags: ["video", "verification"],
    baseline: "manual",
    delta: "faster",
    link: "https://example.org",
    eligible: true,
    lane: "frontier",
    status: "approved",
  };
  await page.route("https://fixture.test/**", (r) =>
    r.fulfill({ contentType: "text/html", body: '<div id="app"></div>' }),
  );
  await page.route("https://a.b.ts.net:15443/**", (r) =>
    r.fulfill({
      headers: { "access-control-allow-origin": "https://fixture.test" },
      json: r.request().url().endsWith("history.json")
        ? {
            generated,
            models: [],
            pairs: [],
            rows: [
              {
                model: "Historical",
                metric: "p50 · human minutes",
                setup: "x",
                date: "2024-01-01",
                basis: "release",
                suite: "METR-Horizon-v1.1",
                revision: "r",
                value: 2,
              },
            ],
          }
        : {
            fresh: true,
            generated,
            bank: [claim, { ...claim, id: "bad", status: "proposed" }],
            health: {},
            items: {},
            alerts: {},
            mirrorErrors: [],
            tracks: {},
            evaluations: [],
          },
    }),
  );
  await page.goto("https://fixture.test/frontier#frontier=a.b.ts.net:15443");
  await page.addScriptTag({ content: result.outputFiles[0].text });
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  await expect(page.getByLabel("Private collector")).toHaveValue(
    "a.b.ts.net:15443",
  );
  await click("Connect");
  await expect(page.getByText(/1 for review/)).toBeVisible();
  await click("Projects");
  await page.getByLabel("Project name").fill("Tutor");
  await page
    .getByLabel("Constraint")
    .fill("Manual video verification is expensive");
  await click("Save and review");
  await expect(
    page.getByRole("button", { name: "Create experiment" }),
  ).toHaveCount(1);
  await click("Create experiment");
  await expect
    .poll(() => page.evaluate(async () => (await window.projects()).length))
    .toBe(1);
  await click("Decisions");
  await page.getByText(/Started · Tutor/).click();
  await page
    .getByPlaceholder("Observed result, cost and evidence")
    .fill("Saved 3 hours");
  await click("Record outcome");
  await expect(page.getByText(/Validated · Tutor/)).toBeVisible();
  await click("History");
  await expect(page.getByText("Historical", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
