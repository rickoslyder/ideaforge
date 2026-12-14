# Implementation workflow

## Release and recovery

Back up the target Supabase database. Apply migrations 001 and 002 if missing, then 003. The new unique indexes deliberately fail on duplicate local identifiers under the same owner or parent. Preserve both records for review if this happens. New sync inserts also derive stable primary keys from the verified owner or parent and the local identity, so concurrent retries are safe on the original schema. Indexes add protection for other writers. The sync API expects the database update timestamp trigger from 001. Release the API and client together. Test two signed-in profiles against a staging project before production. Existing open tabs should reload to use revision checks.

The dashboard scans authenticated projects, messages and attachments in pages of 25, ordered by server timestamp and ID. Startup, reconnect, visibility, manual sync and a one-minute foreground timer trigger a scan. Full scans detect removed child rows and prevent missed changes around a client clock cutoff. This favors small libraries. Large libraries will need change tracking to reduce traffic. Page responses are fetched before applying the snapshot in one IndexedDB transaction. Pushes compare the last known project revision on the server. An edit during push remains pending. Offline work and conflicts need persistent browser storage. The Recovery button exports both sides of the last ten resolved conflicts per project on that browser, including deleted projects. Keep the export private.

## Workflow

* Captures → Opportunities groups recurring words and tags from your own captures. Check the original sources before converting a capture.
* The paperclip saves extracted text and provenance to the synced project. Only checked, editable excerpts are added to the next model prompt. Use sources you can store with the project.
* Specification → Compare sends the same prompt to the selected models. Assemble completed sections in selection order, preview and save. Prices are estimates. Check reported token counts and the provider bill separately.
* Handoff records decisions, assumptions, acceptance checks, dependencies and commit evidence. Approve an explicit baseline. Changed lines and matching words flag sections and tasks for review. Regeneration is a paid model action where applicable. Review the diff before accepting. A task rename changes its evidence key. Previous evidence remains in the retained version. Recent history retains up to six versions with a soft 1.5 MB budget, plus the baseline. Export a packet or download a revision before extensive changes.

## Checks

Run `npm ci`, `npm test`, `npm run ratchets`, `npx playwright install chromium`, `npm run test:e2e` and `npm run build`. Set `CHROMIUM_PATH` to reuse an installed Chromium. The browser fixtures use real React components and IndexedDB with local HTTP responses. They do not authenticate to Clerk, mutate Supabase or spend provider credits.
