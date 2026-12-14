import { test, expect } from "@playwright/test";
import { build } from "esbuild";

test("merge provider sections, approve decisions, selectively regenerate and export", async ({
  page,
}) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
 import React from "react"
 import {createRoot} from "react-dom/client"
 import Handoff from "./app/(dashboard)/projects/[projectId]/handoff/page"
 import {ComparisonContainer} from "./components/comparison/comparison-container"
 import {useComparisonStore} from "./stores/comparison-store"
 import {createLocalProject,updateLocalProject} from "./lib/local-db/hooks"
 import {getDb} from "./lib/local-db/client"
 const root=createRoot(document.getElementById("app"))
 const store=useComparisonStore.getState()
 for(const id of ["model-a","model-b"])store.addModel({id,model:id,provider:"openai",displayName:id})
 async function run(){
 const p=await createLocalProject("reader",{name:"Read"})
 const id=p.localId
 window.updateRequest=()=>updateLocalProject(id,{requestContent:"Save notes offline"})
 window.current=()=>getDb().projects.get(id)
 await updateLocalProject(id,{requestContent:"Save notes",planContent:"## Step 1: Save\\n- [ ] Store notes"})
 root.render(<ComparisonContainer prompt="Save notes" onMerge={async(specContent,sources)=>{
 await updateLocalProject(id,{specContent,specConfig:{sections:[],handoff:{sources}}})
 root.render(<Handoff params={{projectId:id}}/>)
 }}/>)
 }
 run()
 `,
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
            { filter: /^(@clerk\/nextjs|@\/hooks\/use-model-config)$/ },
            () => ({ path: "auth", namespace: "fixture" }),
          );
          b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents:
              'export const useAuth=()=>({userId:"reader"});export const useModelConfig=()=>({getModelForPhase:()=>"model-a"})',
          }));
        },
      },
    ],
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://fixture.test/**", async (route) => {
    if (route.request().url().endsWith("/chat")) {
      const { stream, model } = route.request().postDataJSON();
      if (!stream)
        return route.fulfill({
          json: { model, content: "## Storage\nSave offline" },
        });
      const content =
        "## Storage\n" + model + " cache\n\n## Testing\n" + model + " checks";
      return route.fulfill({
        contentType: "text/event-stream",
        body:
          "data: " +
          JSON.stringify({ type: "content", content }) +
          '\n\ndata: {"type":"done","inputTokens":12,"outputTokens":16}\n\n',
      });
    }
    if (route.request().url().includes("/api/"))
      return route.fulfill({ status: 503 });
    return route.fulfill({
      contentType: "text/html",
      body: '<div id="app"></div>',
    });
  });
  await page.goto("https://fixture.test/");
  await page.addScriptTag({ content: outputFiles[0].text });
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click({ timeout: 4000 });
  await click("Generate");
  await page.getByLabel("Storage · model-a").check({ timeout: 4000 });
  await page.getByLabel("Testing · model-b").check();
  await click("Save merged specification");
  await page
    .getByLabel("Goals", { exact: true })
    .fill("Preserve reading history");
  await click("Approve current version");
  await expect(page.getByText("Approved and saved locally.")).toBeVisible();
  await page.evaluate(() => window.updateRequest());
  await expect(page.getByText(/Request changed/)).toBeVisible();
  await page
    .locator("summary")
    .filter({ hasText: /^Storage/ })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Regenerate this section" })
    .first()
    .click();
  await click("Accept replacement");
  await expect
    .poll(() => page.evaluate(async () => (await window.current()).specContent))
    .toContain("Save offline");
  const p = await page.evaluate(() => window.current());
  expect(p.specContent).toContain("model-b checks");
  expect(p.specConfig.handoff.baseline.sources.map((s) => s.model)).toEqual([
    "model-a",
    "model-b",
  ]);
  expect(p.specConfig.handoff.notes.Goals).toEqual("Preserve reading history");
  const download = page.waitForEvent("download");
  await click("Export packet");
  expect((await download).suggestedFilename()).toBe("implementation-v1.md");
  expect(errors).toEqual([]);
});
