"""Reproducible, versioned backfill. This module has no path to the live queue."""

from pathlib import Path
import math
import json
import os
import hashlib
import datetime as dt
import tempfile
import urllib.request
import yaml
import epoch

HOME = Path(
    os.environ.get("FRONTIER_DIR", Path.home() / ".local/share/frontier-history")
)
HF = "https://huggingface.co/datasets/open-llm-leaderboard/contents/resolve/9c09a7cae43334062a82cb164f2ef255013dafa2/data/train-00000-of-00001.parquet"
PIN = "f13a7061e63133bc8745d89f8c7a56148584940ede22d3b27e21cad1e078dca5"
TASKS = ["IFEval", "BBH", "MATH Lvl 5", "GPQA", "MUSR", "MMLU-PRO"]


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def fetch(url, cap=8_000_000):
    req = urllib.request.Request(
        url, headers={"User-Agent": "FrontierHistory/1.0 (research catalog)"}
    )
    with urllib.request.urlopen(req, timeout=18) as res:
        data = res.read(cap + 1)
    if len(data) > cap:
        raise ValueError("oversized feed")
    return data


def write(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as t:
        json.dump(obj, t, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    os.replace(t.name, path)


def read(path, default=None):
    return json.loads(path.read_text()) if path.exists() else default


def metr(data):
    out = []
    doc = yaml.safe_load(data)
    for key, r in doc["results"].items():
        version = r["benchmark_name"]
        if version not in ("METR-Horizon-v1.0", "METR-Horizon-v1.1"):
            raise ValueError(version)
        for prob in ("p50", "p80"):
            m = r["metrics"].get(prob + "_horizon_length")
            if not m:
                continue
            vals = [m.get(k) for k in ("estimate", "ci_low", "ci_high")]
            if any(x is not None and (not math.isfinite(x) or x < 0) for x in vals):
                raise ValueError(key)
            if vals[0] is None:
                continue
            out.append(
                dict(
                    model=key,
                    date=str(r["release_date"]),
                    basis="release",
                    suite=version,
                    setup=json.dumps(r["scaffolds"], separators=(",", ":")),
                    metric=prob + " · human minutes",
                    value=vals[0],
                    low=vals[1],
                    high=vals[2],
                    official=True,
                    revision=key,
                    source="https://metr.org/assets/benchmark_results_"
                    + version[-3:].replace(".", "_")
                    + ".yaml",
                )
            )
    return out


def hf(file):
    import duckdb

    con = duckdb.connect(config={"threads": 2})
    rows = con.read_parquet(str(file))
    cols = rows.columns
    out = []
    for row in rows.fetchall():
        r = dict(zip(cols, row))
        if r["Flagged"] or not r["Model sha"] or not r["Upload To Hub Date"]:
            continue
        when = dt.date.fromisoformat(r["Upload To Hub Date"])
        for task in TASKS:
            val = r[task + " Raw"]
            if val is None or not math.isfinite(val) or not 0 <= val <= 1:
                continue
            out.append(
                dict(
                    model=r["fullname"],
                    revision=r["Model sha"],
                    date=str(when),
                    basis="Hub upload",
                    suite="Open LLM Leaderboard v2",
                    metric=task + " · raw %",
                    value=round(val * 100, 6),
                    setup=f"{r['Precision']} / {r['Weight type']} / chat template {r['Chat Template']}",
                    official=bool(r["Official Providers"]),
                    source=HF,
                )
            )
    con.close()
    return out


def merge(rows):
    unique = {}
    for r in rows:
        k = tuple(r[t] for t in ["model", "revision", "suite", "metric", "setup"])
        if k in unique and r != unique[k]:
            raise ValueError(f"conflicting scores for {k}")
        unique[k] = r
    return sorted(unique.values(), key=lambda x: (x["date"], x["model"], x["metric"]))


def run():
    files = HOME / "sources"
    files.mkdir(mode=0o700, parents=True, exist_ok=True)
    sources = {}

    def snapshot(url, pin=None):
        raw = fetch(url, cap=20_000_000)
        sha = hashlib.sha256(raw).hexdigest()
        if pin and sha != pin:
            raise ValueError("snapshot checksum mismatch")
        file = files / (sha + Path(url).suffix)
        file.write_bytes(raw)
        sources[url] = sha
        return file

    rows = hf(snapshot(HF, PIN))
    for v in ["1_0", "1_1"]:
        rows.extend(
            metr(
                snapshot(
                    f"https://metr.org/assets/benchmark_results_{v}.yaml"
                ).read_bytes()
            )
        )
    rows.extend(epoch.scores(snapshot(epoch.URL)))
    models = epoch.catalog(snapshot(epoch.MODELS))
    rows = merge(rows)
    from lineage import pairs

    comparisons = pairs(rows)
    previous = read(HOME / "history.json", {})
    if len(rows) < len(previous.get("rows", [])) * 0.95:
        raise ValueError("unexpected drop in coverage")
    write(files / ("snapshot-" + now()[:10] + ".json"), sources)
    write(
        HOME / "history.json",
        {
            "generated": now(),
            "sources": sources,
            "rows": rows,
            "models": models,
            "pairs": comparisons,
        },
    )
    print(len(rows), "measurements", len({r["model"] for r in rows}), "model labels")


if __name__ == "__main__":
    run()
