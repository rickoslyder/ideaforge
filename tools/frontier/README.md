# Frontier History

IdeaForge’s signed-in `/frontier` page reads two private snapshots directly from the user's tailnet. The collector runs separately from the Vercel application. No private snapshot, conversation text, model output or account token belongs in Git. The canonical Frontier Bank remains on Hatch. This integration reads its Gbrain mirror and cannot approve or overwrite Hatch entries.

## Data flow

- `archive.py` retains source bytes by SHA-256 and a daily manifest when run. It reads [METR time horizons](https://metr.org/time-horizons/), the pinned [Hugging Face Open LLM Leaderboard v2](https://huggingface.co/datasets/open-llm-leaderboard/contents) and [Epoch AI benchmarks](https://epoch.ai/benchmarks) and [AI model data](https://epoch.ai/data/ai-models). Epoch AI data is adapted under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The normalized tables include publication dates and parents, raw scores converted to percentages, ECI scores, and human-expert task durations in minutes.
- Each result keeps the benchmark version attached to that result. Model labels can be aliases. A label count is not a count of distinct underlying architectures. Hub dates describe uploads. Dates in the comparison filter describe models, so a chart can contain later retrospective measurements. Historical leaderboard metadata does not establish equivalence of hidden prompts, compute or implementation details.
- Only compare within the same metric, setup and suite. An interval overlap screen shows which rows could lead in the selection. It does not test statistical significance. Missing intervals disable the screen. Superseded series remain available. No history row ever emits an alert.
- `sweep.py` checks the compact Hatch index, full frontier entries, exact model publication dates, arXiv, named Hub authors, Hub derivatives, GitHub inference releases, YouTube, OpenReview, Reddit, public links in recent research briefs, and HypeDelta. Retrieval is bounded, so the discovery feed is a sample. Closed and open release observations are recorded separately. Snapshots at days 0, 3, 7, 14 and 30 retain revisions, related leads and declared descendants. After downtime only the latest due stage runs, never a fictional historical run. Up to 40 due releases are processed per sweep. Discovery retains up to 365 days, 730 for the OpenReview archive.
- Only recent approved frontier claims with a matching full record, named baseline, viability change, evidence URL, capability tags, partner or independent grade and unambiguous exact model publication date can reach project review. Both source and model must be within 90 days. The initial collection suppresses alerts. Newly eligible IDs with sources at most 30 days old are highlighted for seven days. The bank mirror must be no more than seven calendar days old. These rules prioritize precision and can miss genuine older breakthroughs. No accuracy or recall claim has been established on labeled project decisions.
- Project matching requires two distinct shared terms including a capability tag term. Gbrain search returns possible context identifiers. Project texts are matched in the browser. Saved watches, decisions and outcomes sync to the private collector. The browser keeps an account-scoped cache and retry queue. Wait for Journal synced or export before clearing site storage. Experiments enter normal project sync only after explicit creation.

## Installation

Use a private account with Python 3.12, systemd user services, a working Gbrain MCP CLI at `~/.local/bin/gbrain`, and an owner-associated Tailscale node. From this directory run the following.

```sh
./install.sh
systemctl --user start frontier-archive.service
systemctl --user start frontier-sweep.service
systemctl --user list-timers 'frontier*'
```

The installer copies the runtime under `~/.local/share/frontier-history/app`. The two refresh timers target Sunday 08:15 UTC and daily 09:15 and 21:15 UTC with up to five minutes of jitter. Confirm the login and DNS name in the private config before publishing the local Unix socket through a free Tailscale Serve port, 15443. The listener accepts only the configured owner identity and IdeaForge origin or direct navigation. The root redirects to IdeaForge with the host in the fragment. Click Connect to pair a browser. Disconnect removes that association.

```sh
tailscale serve --bg --https=15443 "unix:$HOME/.local/share/frontier-history/collector.sock"
~/.local/share/frontier-history/env/bin/python -m unittest -v
```

Disable only this service with `tailscale serve --https=15443 off` and `systemctl --user disable --now frontier-serve.service frontier-archive.timer frontier-sweep.timer`. Retain the data directory for rollback. Reinstall from a reviewed Git revision to replace the running scripts. Vercel releases do not automatically replace private workers.

## Variant checks

The historical comparison uses a single declared parent at the exact derivative revision, the same precision, weight type, metric and chat-template setting. It excludes ambiguous parentage and known compound modifications. A matched parent name does not prove which revision was used in training. Separate ability to answer, answer quality and calibration.

For a matched pair already installed in Ollama, run `~/.local/share/frontier-history/env/bin/python compare.py BASE_TAG VARIANT_TAG` with the actual local tags. Verify lineage separately. The runner checks distinct digests, family, parameter count, quantization and template settings. It never downloads weights. Seven benign prompts capture answers, completion status, time, resident VRAM and token counts. Review the answers in Releases. One paired run is exploratory and never changes Frontier Bank. No automatic model loading, arbitrary remote execution or paid-model calls are part of the schedule.

## Journal recovery and access

The browser sends changes only to the paired HTTPS host whose host:port SHA-256 matches the ticket endpoint's pin. To change it set `FRONTIER_COLLECTOR_SHA256` on the web deployment. The default pin matches the production collector. The signed-in app issues a 60-second ticket for the current Clerk account. The private collector requires the configured tailnet owner and exact web Origin, then verifies each ticket with the fixed IdeaForge endpoint. No project data goes to that verification endpoint. Disconnect stops journal sync and leaves both copies intact.

The first connection imports existing local decisions and watches. Decisions deduplicate by content. Watch edits follow server arrival order, with deletion markers preventing old imports from restoring removed watches. The append-only event table retains prior versions, including removed watches. Browser retry runs on changes, reconnect, manual sync and once a minute while the page is open. A different browser must pair with the same collector and sign in with the same account.

Back up `journal.sqlite3` in the private data directory via SQLite's online backup API. For recovery stop frontier-serve, preserve the current database, restore the backup with mode 0600, check `PRAGMA integrity_check` and restart the service. Never put the database or backups in Git.
