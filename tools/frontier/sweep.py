"""Private, read-only collection. Untrusted discoveries never become approved claims."""

import datetime as dt
import json
import re
import subprocess
import time
import urllib.parse as url
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.error import HTTPError
import yaml
import epoch
import tempfile
from archive import HOME, now, fetch, read, write
from concurrent.futures import ThreadPoolExecutor

GB = Path.home() / ".local/bin/gbrain"
BANK = "hatch/artifacts/frontier-bank/"
HF = "https://huggingface.co"
HYPE = "https://hypedelta.rbnk.uk/api/"
DAYS = [0, 3, 7, 14, 30]
AUTHORS = "Qwen meta-llama google mistralai deepseek-ai openai zai-org microsoft nvidia moonshotai MiniMaxAI allenai".split()


def day():
    return dt.datetime.now(dt.timezone.utc).date()


def age(when, today=None):
    return ((today or day()) - dt.date.fromisoformat(when[:10])).days


def gb(*args):
    data = json.loads(
        subprocess.check_output(
            [GB, "--json", *args], timeout=45, stderr=subprocess.DEVNULL
        )
    )
    if "content" in data and isinstance(data["content"], list):
        return json.loads(data["content"][0]["text"])
    return data


def parsed_index(text):
    result = {}
    for line in text.splitlines():
        if not line.startswith("- ") or " | " not in line:
            continue
        key, model, lane, grade, status, title = line[2:].split(" | ", 5)
        if not re.fullmatch("[a-z0-9-]+--[a-z0-9-]+", key) or key in result:
            raise ValueError("bad index id")
        result[key] = dict(
            id=key, model=model, lane=lane, grade=grade, status=status, title=title
        )
    if not result:
        raise ValueError("unknown index format")
    return result


def detail(entry):
    slug = BANK + "entries/" + entry["id"].replace("--", "-")
    text = gb("get", slug)["compiled_truth"]
    data = yaml.safe_load(text.split("\n---\n")[1])
    if any(
        data.get(field) != entry[k]
        for field, k in [
            ("id", "id"),
            ("status", "status"),
            ("lane", "lane"),
            ("evidence_grade", "grade"),
            ("model", "model"),
        ]
    ):
        raise ValueError("mirror disagreement")
    sources = data["sources"]
    dates = [str(s["date"]) for s in sources if s.get("date")]
    return dict(
        entry,
        slug=slug,
        title=data["claim"],
        tags=data["capability_tags"],
        delta=data["viability_delta"],
        baseline=data["baseline"],
        applies=data["calibration_implications"],
        date=min(dates, default=""),
        link=sources[0]["url"],
    )


def eligible(row):
    try:
        return bool(
            row.get("lane") == "frontier"
            and row.get("status") == "approved"
            and row.get("grade") in ("partner-verified", "independently-replicated")
            and row.get("baseline")
            and row.get("delta")
            and row.get("tags")
            and row.get("link", "").startswith("https://")
            and 0 <= age(row["date"]) <= 90
            and 0 <= age(row["published"]) <= 90
        )
    except (KeyError, ValueError, TypeError):
        return False


def references(row):
    # Do not export chat text, page contents or provider tokens to the browser.
    hits = gb("search", " ".join(row["tags"][:3]), "-n", "18")
    prefixes = (
        "projects/",
        "shared/projects/",
        "conversations/",
        "shared/decisions/",
        "notes/",
    )
    terms = set(re.findall(r"[a-z]{5,}", " ".join(row["tags"]).lower())) - {
        "model",
        "using",
        "models",
        "agent",
        "agents",
        "native",
    }
    found = []
    for h in hits:
        slug = h.get("slug", "")
        if not slug.startswith(prefixes) or slug in found or "frontier-history" in slug:
            continue
        content = (slug + " " + h.get("chunk_text", "")).lower()
        overlap = terms.intersection(re.findall("[a-z]{5,}", content))
        if len(overlap) >= 2 or (
            overlap
            and re.search(
                r"defer|shelv|block|abandon|expensive|infeasible|archiv|could not|too slow",
                content,
            )
        ):
            found.append(slug)
    return found[:6]


def publication_dates(models):
    values = {}
    for m in models:
        values.setdefault(m["name"].casefold(), set()).add(m["date"])
    return {k: next(iter(d)) for k, d in values.items() if len(d) == 1}


def bank(state, models):
    data = gb("get", BANK + "index")
    entries = parsed_index(data["compiled_truth"])
    dates = publication_dates(models)
    problems = []

    def enrich(entry):
        if entry["lane"] == "frontier" and entry["status"] == "approved":
            try:
                entry = detail(entry)
                entry["published"] = dates.get(entry["model"].casefold())
                if eligible(entry):
                    try:
                        entry["references"] = references(entry)
                    except Exception:
                        problems.append("search " + entry["id"])
            except Exception:
                problems.append(entry["id"])
        return entry

    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(enrich, entries.values()))
    state["bank"] = rows
    state["indexDate"] = data["updated_at"]
    state["mirrorErrors"] = problems
    return len(rows)


def news(source, key, title, link, date, **kwargs):
    return dict(
        source=source,
        id=source + ":" + key,
        title=title.strip()[:360],
        link=link,
        date=date[:10],
        **kwargs,
    )


def atom(source, endpoint):
    doc = ET.fromstring(fetch(endpoint))
    for item in doc.findall("{*}entry"):
        ident = item.findtext("{*}id")
        link = (
            item.find("{*}link")
            .get("href")
            .replace("http://arxiv.org", "https://arxiv.org")
        )
        title = " ".join(item.findtext("{*}title").split())
        yield news(
            source,
            re.sub(r"v\d+$", "", ident) if source == "arXiv" else ident,
            title,
            link,
            item.findtext("{*}published"),
            version=ident,
        )


def hf_models(**params):
    return json.loads(
        fetch(
            HF
            + "/api/models?"
            + url.urlencode(
                dict(
                    sort="createdAt",
                    direction=-1,
                    limit=60,
                    **{"expand[]": ["sha", "tags", "createdAt", "pipeline_tag"]},
                    **params,
                ),
                doseq=True,
            )
        )
    )


def checkpoint(m):
    return news(
        "Hub",
        m["id"],
        m["id"],
        HF + "/" + m["id"],
        m["createdAt"],
        revision=m.get("sha", ""),
        license=next(
            (x[8:] for x in m.get("tags", []) if x.startswith("license:")), "unknown"
        ),
        parents=[
            x[11:]
            for x in m.get("tags", [])
            if x.startswith("base_model:") and x.count(":") == 1
        ],
    )


def releases(owner):
    for m in hf_models(author=owner):
        if m.get("pipeline_tag") in (
            "text-generation",
            "image-text-to-text",
            "any-to-any",
        ) and not re.search("gguf|awq|gptq|fp8|int4|mlx|bnb", m["id"], re.I):
            yield checkpoint(m)


def github(repo):
    rows = json.loads(
        fetch("https://api.github.com/repos/" + repo + "/releases?per_page=6")
    )
    for m in rows:
        if m.get("published_at") and not m.get("draft"):
            yield news(
                "GitHub",
                repo + ":" + m["tag_name"],
                repo + " " + (m.get("name") or m["tag_name"]),
                m["html_url"],
                m["published_at"],
            )


def review():
    data = json.loads(
        fetch(
            "https://api2.openreview.net/notes?content.venueid=ICLR.cc%2F2026%2FConference&limit=30&sort=tmdate:desc"
        )
    )
    for r in data["notes"]:
        yield news(
            "OpenReview",
            r["id"],
            r["content"]["title"]["value"],
            "https://openreview.net/forum?id=" + r["forum"],
            str(dt.date.fromtimestamp(r["cdate"] / 1000)),
        )


def reviews_archive():
    data = json.loads(
        fetch(
            "https://api.openalex.org/works?filter=primary_location.source.id:S7407154486&sort=publication_date:desc&per_page=30"
        )
    )
    for m in data["results"]:
        link = m["primary_location"].get("landing_page_url") or ""
        if link.startswith("https://openreview.net/forum?"):
            yield news(
                "OpenReview archive", m["id"], m["title"], link, m["publication_date"]
            )


def social():
    # Reuse selected public links in Gbrain briefings, never copy raw private chat text.
    from datetime import timedelta

    for i in range(3):
        date = str(day() - timedelta(days=i))
        try:
            body = gb("get", "research-brief/" + date)["compiled_truth"]
        except Exception:
            continue
        for link in re.findall(
            r"https://(?:x[.]com/\w+/status/\d+|(?:www[.])?reddit[.]com/r/[\w/.-]+|(?:www[.])?youtube[.]com/watch[?]v=[\w-]+)",
            body,
        ):
            yield news("Brief links", link, link, link, date)


def reddit():
    data = json.loads(fetch("https://www.reddit.com/r/LocalLLaMA/new.json?limit=30"))
    for child in data["data"]["children"]:
        item = child["data"]
        yield news(
            "Reddit",
            item["id"],
            item["title"],
            "https://www.reddit.com" + item["permalink"],
            str(dt.date.fromtimestamp(item["created_utc"])),
        )


def hype(state):
    try:
        raw = fetch(HYPE + "health/pipeline")
    except HTTPError as exc:
        if exc.code != 503:
            raise
        raw = exc.read(16384)
    status = json.loads(raw)
    state["hype"] = {
        k: status.get(k)
        for k in (
            "ok",
            "reasons",
            "lastSynthesisDate",
            "pendingCount",
            "overdueSourceCount",
        )
    }
    claims = json.loads(fetch(HYPE + "claims?days=365&limit=100"))["claims"]
    for c in claims:
        if c.get("supporting_quote") and c.get("source_url"):
            yield news(
                "HypeDelta",
                c["id"],
                c["claim_text"],
                c["source_url"],
                c["extracted_at"],
                degraded=not status.get("ok"),
            )


def due(when, done, today=None):
    elapsed = age(when, today)
    if elapsed < 0 or elapsed > 37:
        return None
    latest = max(d for d in DAYS if d <= elapsed)
    return latest if latest not in done else None


def variant_type(name):
    for kind, pattern in [
        ("abliterated", "abliterat"),
        ("quantised", "gguf|awq|gptq|fp8|mlx|int4"),
        ("fine-tune", "lora|tune|dpo"),
    ]:
        if re.search(pattern, name, re.I):
            return kind
    return "derivative"


def investigate(parent):
    name = parent["title"]
    matches = []
    for m in hf_models(search=name.split("/")[-1]):
        child = checkpoint(m)
        if name not in child["parents"] or child["title"] == name:
            continue
        matches.append(dict(child, kind=variant_type(child["title"])))
    return matches


def run():
    state = read(
        HOME / "state.json", {"items": {}, "tracks": {}, "health": {}, "bank": []}
    )

    def monitor(label, fn):
        try:
            count = fn()
            state["health"][label] = dict(last=now(), count=count, ok=True)
        except Exception as e:
            state["health"][label] = dict(
                last=state["health"].get(label, {}).get("last"),
                ok=False,
                error=type(e).__name__ + str(getattr(e, "code", "")),
            )

    archive = read(HOME / "history.json", {})

    def recent_models():
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "models.csv"
            p.write_bytes(fetch(epoch.MODELS, cap=20_000_000))
            models = epoch.catalog(p)
            if len(models) < 0.95 * len(archive.get("models", [])):
                raise ValueError("model catalog truncated")
            archive["models"] = models
            return len(models)

    monitor("Epoch publication dates", recent_models)
    monitor("Frontier Bank", lambda: bank(state, archive.get("models", [])))
    if not state["health"]["Frontier Bank"]["ok"]:
        state["bank"] = []
    feeds = {
        "Brief links": social,
        "OpenReview archive": reviews_archive,
        "HypeDelta": lambda: hype(state),
        "Reddit": reddit,
        "OpenReview": review,
        "YouTube": lambda: atom(
            "YouTube",
            "https://www.youtube.com/feeds/videos.xml?channel_id=UCbfYPyITQ-7l4upoX8nvctg",
        ),
        "arXiv": lambda: atom(
            "arXiv",
            "https://export.arxiv.org/api/query?search_query=cat%3Acs.AI+OR+cat%3Acs.CL+OR+cat%3Acs.LG+OR+cat%3Acs.DC+OR+cat%3Acs.RO&sortBy=submittedDate&sortOrder=descending&max_results=100",
        ),
        "Hub recent": lambda: (
            checkpoint(m)
            for m in hf_models()
            if m.get("pipeline_tag") in ("text-generation", "image-text-to-text")
        ),
        "Hub variants": lambda: (
            checkpoint(m) for m in hf_models(search="abliterated")
        ),
    }
    for repo in [
        "ggml-org/llama.cpp",
        "vllm-project/vllm",
        "huggingface/transformers",
        "sgl-project/sglang",
    ]:
        feeds[repo] = lambda repo=repo: github(repo)
    for owner in AUTHORS:
        feeds["Hub " + owner] = lambda owner=owner: releases(owner)
    for label, feed in feeds.items():

        def collect():
            rows = list(feed())
            for r in rows:
                if (
                    0
                    <= age(r["date"])
                    <= (730 if r["source"] == "OpenReview archive" else 365)
                ):
                    state["items"][r["id"]] = r
            return len(rows)

        monitor(label, collect)
    # Catch up only the newest due checkpoint after downtime. Rotate retries fairly.
    items = state["items"]
    # Add named releases from the independent publication catalog. Their evidence
    # stays separate from Hub checkpoint dates and curated claims.
    for info in archive.get("models", []):
        if not (
            0 <= age(info["date"]) <= 37
            and "Language" in info["domain"]
            and info["link"].startswith("https://")
        ):
            continue
        row = news(
            "Epoch releases",
            info["organization"] + ":" + info["name"],
            info["name"],
            info["link"],
            info["date"],
            revision=info["date"],
        )
        items[row["id"]] = row
    tracks = state["tracks"]
    for t in tracks.values():
        # Retry incomplete metadata snapshots, retaining the receipt from each attempt.
        t["done"] = [
            d
            for d in t["done"]
            if any(r["revision"] and r["stage"] == d for r in t["runs"])
        ]
    candidates = [
        r
        for r in items.values()
        if (
            r["source"] == "Epoch releases"
            or (
                r["source"] == "Hub"
                and r["title"].split("/")[0] in AUTHORS
                and variant_type(r["title"]) == "derivative"
            )
        )
        and due(r["date"], tracks.get(r["id"], {}).get("done", [])) is not None
    ]
    for parent in sorted(
        candidates, key=lambda r: tracks.get(r["id"], {}).get("attempt", "")
    )[:40]:
        t = tracks.setdefault(parent["id"], {"done": [], "runs": []})
        d = due(parent["date"], t["done"])
        t["attempt"] = now()
        try:
            if parent["source"] == "Hub" and not re.fullmatch(
                "[a-f0-9]{40}", parent["revision"]
            ):
                raise ValueError("unknown revision")
            matches = investigate(parent) if parent["source"] == "Hub" else []
            for child in list(items.values()):
                if parent["title"] in child.get("parents", []) and child["id"] not in {
                    m["id"] for m in matches
                }:
                    matches.append(dict(child, kind=variant_type(child["title"])))
            linked = [
                i["id"]
                for i in items.values()
                if i["id"] != parent["id"]
                and i["source"] not in ("Hub", "Epoch releases")
                and re.sub("[^a-z0-9]", "", parent["title"].split("/")[-1].lower())
                in re.sub("[^a-z0-9]", "", i["title"].lower())
            ]
            t["runs"].append(
                dict(
                    stage=d,
                    date=now(),
                    revision=parent["revision"],
                    matches=matches,
                    related=linked,
                    claims=[
                        c["id"]
                        for c in state["bank"]
                        if c["model"].lower() == parent["title"].lower()
                    ],
                    benchmarks=[
                        dict(
                            suite=m["suite"],
                            metric=m["metric"],
                            value=m["value"],
                            revision=m["revision"],
                        )
                        for m in archive.get("rows", [])
                        if m["model"].lower() == parent["title"].lower()
                    ],
                )
            )
            t["done"].append(d)
            t.pop("error", None)
        except Exception as e:
            t["error"] = type(e).__name__
        time.sleep(0.25)
    state["generated"] = now()
    # Persist only run metadata and identifiers for later source review, never HTML.
    state["reviewQueue"] = []
    for item in items.values():
        if (
            item["source"] not in ("arXiv", "GitHub", "YouTube", "OpenReview", "Reddit")
            or age(item["date"]) > 21
        ):
            continue
        terms = set(re.findall(r"[a-z]{3,}", item["title"].lower()))
        for claim in state["bank"]:
            tags = set(
                re.findall(r"[a-z]{3,}", " ".join(claim.get("tags", [])).lower())
            ) - {"model", "models", "agent", "agents", "native", "end", "using"}
            overlap = terms.intersection(tags)
            if len(overlap) >= 2:
                state["reviewQueue"].append(
                    dict(id=item["id"], claim=claim["id"], terms=sorted(overlap))
                )

    if state["health"]["Frontier Bank"]["ok"]:
        seen = state.get("seen")
        active = {r["id"] for r in state["bank"] if eligible(r)}
        state["alerts"] = {
            k: v
            for k, v in state.get("alerts", {}).items()
            if k in active and age(v) <= 7
        }
        if seen is not None:
            for key in active.difference(seen):
                if age(next(r["date"] for r in state["bank"] if r["id"] == key)) <= 30:
                    state["alerts"][key] = now()
        state["seen"] = sorted(active.union(seen or []))
    else:
        state["alerts"] = {}
    state["items"] = {
        k: v
        for k, v in items.items()
        if age(v["date"]) <= (730 if v["source"] == "OpenReview archive" else 365)
    }
    state["tracks"] = {k: v for k, v in tracks.items() if k in state["items"]}
    write(HOME / "state.json", state)
    print(
        len(state["bank"]),
        "bank entries,",
        len(items),
        "discovery records,",
        len(tracks),
        "release schedules",
    )
    print(
        "degraded:",
        [k for k, v in state["health"].items() if not v["ok"]],
        state.get("mirrorErrors"),
    )
    if not state["health"]["Frontier Bank"]["ok"]:
        raise SystemExit(1)


if __name__ == "__main__":
    run()
