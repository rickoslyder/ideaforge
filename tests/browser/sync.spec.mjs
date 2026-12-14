import { test, expect } from "@playwright/test";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";

test("two browsers reconcile offline edits, interrupted scans and deletions", async ({
  browser,
}) => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
 export * from "./lib/local-db/hooks"
 export {getDb} from "./lib/local-db/client"
 export * from "./lib/sync/reconcile"
 `,
    },
    bundle: true,
    format: "iife",
    globalName: "client",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "auth",
        setup(b) {
          b.onResolve({ filter: /^@clerk\/nextjs$/ }, () => ({
            path: "auth",
            namespace: "fixture",
          }));
          b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents: 'export const useAuth=()=>({userId:"reader"})',
          }));
        },
      },
    ],
  });
  const server = { projects: [], messages: [], attachments: [] };
  let n = 0,
    fail = false,
    account = "reader";
  async function profile() {
    const page = await browser.newPage();
    await page.route("https://fixture.test/**", async (route) => {
      const req = route.request();
      if (req.method() === "GET")
        return route.fulfill({
          contentType: "text/html",
          body: "<title>IdeaForge</title>",
        });
      const body = req.postDataJSON();
      if (body.table) {
        if (fail && body.table === "messages") return route.abort();
        const all = server[body.table],
          offset = body.cursor
            ? all.findIndex((x) => x.id === body.cursor.id) + 1
            : 0;
        const rows = all.slice(offset, offset + 1);
        return route.fulfill({
          json: {
            user: account,
            rows,
            next: rows.length
              ? { time: rows[0].updated_at, id: rows[0].id }
              : null,
          },
        });
      }
      expect(body.owner).toBe("reader");
      const c = body.changes[0],
        table = server[c.entityType + "s"];
      const old = table.find((x) => x.local_id === c.localId);
      const now = new Date(1700000000000 + 1000 * ++n).toISOString();
      if (c.entityType === "project")
        expect(c.data.baseVersion).toEqual(old?.updated_at ?? null);
      const item = {
        ...c.data,
        local_id: c.localId,
        id: old?.id ?? randomUUID(),
        created_at: old?.created_at ?? now,
        updated_at: now,
      };
      if (old) table.splice(table.indexOf(old), 1);
      if (c.operation !== "delete" || c.entityType === "project")
        table.push(item);
      return route.fulfill({
        json: {
          results: [
            { changeId: c.id, success: true, entityId: item.id, version: now },
          ],
        },
      });
    });
    await page.addInitScript({
      content:
        outputFiles[0].text +
        ';window.client=client;window.sync=()=>client.syncDrafts("reader",new AbortController().signal);window.db=client.getDb();',
    });
    await page.goto("https://fixture.test/");
    return page;
  }
  const a = await profile(),
    b = await profile();
  const id = await a.evaluate(async () => {
    const p = await client.createLocalProject("reader", {
      name: "Reader",
      initialIdea: "Track finished books",
    });
    await client.updateLocalProject(p.localId, { specContent: "Original" });
    await client.createLocalMessage(p.localId, {
      role: "user",
      phase: "spec",
      content: "Use OPDS",
    });
    await client.createLocalAttachment(p.localId, {
      name: "book",
      type: "file",
      extractedContent: "excerpt",
      extractionStatus: "completed",
    });
    await client.createLocalProject("reader", { name: "Second page" });
    await sync();
    return p.localId;
  });
  await b.evaluate(() => sync());
  expect(await b.evaluate(() => db.projects.count())).toBe(2);
  expect(await b.evaluate(() => db.messages.count())).toBe(1);
  expect(await b.evaluate(() => db.attachments.count())).toBe(1);
  await a.context().setOffline(true);
  await a.evaluate(
    (id) => client.updateLocalProject(id, { specContent: "Offline" }),
    id,
  );
  await b.evaluate(async (id) => {
    await client.updateLocalProject(id, { specContent: "Remote" });
    await client.deleteLocalAttachment(
      (await db.attachments.toArray())[0].localId,
    );
    await sync();
  }, id);
  server.messages.length = 0;
  await a.context().setOffline(false);
  fail = true;
  expect(
    await a.evaluate(() =>
      sync().then(
        () => false,
        () => true,
      ),
    ),
  ).toBe(true);
  expect(await a.evaluate(() => db.attachments.count())).toBe(1);
  await a.reload();
  fail = false;
  expect((await a.evaluate(() => sync())).conflicts).toHaveLength(1);
  await a.reload();
  expect(
    await a.evaluate(
      async (id) => (await db.projects.get(id)).remoteConflict.spec_content,
      id,
    ),
  ).toBe("Remote");
  await a.evaluate(async () => {
    await client.decide("reader", (await sync()).conflicts[0], "local");
    await sync();
  });
  await b.evaluate(() => sync());
  expect(
    await b.evaluate(async (id) => (await db.projects.get(id)).specContent, id),
  ).toBe("Offline");
  expect(await a.evaluate(() => db.messages.count())).toBe(0);
  expect(await a.evaluate(() => db.attachments.count())).toBe(0);
  await a.evaluate(
    (id) =>
      client.updateLocalProject(id, { specContent: "Keep this version too" }),
    id,
  );
  await b.evaluate(async (id) => {
    await client.deleteLocalProject(id);
    await sync();
  }, id);
  await a.evaluate(async () =>
    client.decide("reader", (await sync()).conflicts[0], "remote"),
  );
  await a.reload();
  const p = await a.evaluate((id) => db.projects.get(id), id);
  expect(p.deletedAt).toBeTruthy();
  expect(p.recovery).toHaveLength(2);
  expect(p.recovery[1].local.spec_content).toBe("Keep this version too");
  account = "another";
  expect(
    await a.evaluate(() =>
      sync().then(
        () => false,
        () => true,
      ),
    ),
  ).toBe(true);
});
