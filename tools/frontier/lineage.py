"""Reconcile declared model parents at measured revisions. No remote code or model weights."""

import json
import re
import time
from collections import defaultdict
from archive import HOME, read, fetch, write
from urllib.parse import quote


def pairs(rows):
    by_name = defaultdict(list)
    for r in rows:
        if r["suite"] == "Open LLM Leaderboard v2":
            by_name[r["model"]].append(r)
    cache = read(HOME / "parentage.json", {})
    links = []
    for name, group in by_name.items():
        if "abliterat" not in name.lower():
            continue
        for revision in set(v["revision"] for v in group):
            key = name + "@" + revision
            if key not in cache:
                if not re.fullmatch(r"[\w.-]+/[\w.-]+", name) or not re.fullmatch(
                    "[a-f0-9]{40}", revision
                ):
                    continue
                try:
                    data = json.loads(
                        fetch(
                            "https://huggingface.co/api/models/"
                            + quote(name)
                            + "/revision/"
                            + revision
                        )
                    )
                    if data.get("sha") != revision:
                        continue
                    cache[key] = [
                        s[11:]
                        for s in data.get("tags", [])
                        if s.startswith("base_model:") and s.count(":") == 1
                    ]
                    write(HOME / "parentage.json", cache)
                except (OSError, ValueError):
                    continue
                finally:
                    time.sleep(0.18)
            if len(cache[key]) != 1:
                continue
            base = cache[key][0]
            if "abliterat" in base.lower() or re.search(
                "orpo|slerp|merge|gguf|dare|lora|mlx-", name, re.I
            ):
                continue
            for child in group:
                if child["revision"] != revision or "Merge" in child["setup"]:
                    continue
                same = [
                    r
                    for r in by_name.get(base, [])
                    if r["metric"] == child["metric"] and r["setup"] == child["setup"]
                ]
                if len(same) != 1:
                    continue
                links.append(
                    dict(
                        parent=base,
                        variant=name,
                        baseRevision=same[0]["revision"],
                        revision=revision,
                        setup=child["setup"],
                        metric=child["metric"],
                        before=same[0]["value"],
                        after=child["value"],
                    )
                )
    return links
