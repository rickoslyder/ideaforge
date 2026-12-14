"""Epoch AI, Capabilities & benchmarking (CC BY 4.0). Retain per-run identities."""

import csv
import io
import zipfile
import datetime as dt
import math

URL = "https://epoch.ai/data/benchmark_data.zip"
MODELS = "https://epoch.ai/data/all_ai_models.csv"


def csv_rows(raw):
    return csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8-sig"))


def dated(s):
    try:
        return dt.date.fromisoformat(s) <= dt.date.today()
    except (TypeError, ValueError):
        return False


def catalog(path):
    with path.open("rb") as raw:
        return [
            dict(
                name=r["Model"],
                date=r["Publication date"],
                domain=r["Domain"],
                base=r["Base model"],
                organization=r["Organization"],
                access=r["Model accessibility"],
                link=r["Link"],
            )
            for r in csv_rows(raw)
            if r["Model"] and dated(r["Publication date"])
        ]


def scores(path):
    with zipfile.ZipFile(path) as z:
        if sum(i.file_size for i in z.infolist()) > 80_000_000:
            raise ValueError("oversized Epoch archive")
        meta = {r["source_file"]: r for r in csv_rows(z.open("benchmark_metadata.csv"))}
        for name in z.namelist():
            if (
                not name.endswith(".csv")
                or "/" in name
                or name.endswith("_external.csv")
            ):
                continue
            for r in csv_rows(z.open(name)):
                if (
                    not r.get("mean_score")
                    or not r.get("id")
                    or not dated(r.get("Release date"))
                    or not r["Model version"]
                ):
                    continue
                value = float(r["mean_score"])
                if not 0 <= value <= 1:
                    continue
                bench = meta.get(name, {})
                yield dict(
                    model=r["Model version"],
                    revision=r["id"],
                    date=r["Release date"],
                    basis="release",
                    suite="Epoch AI runs",
                    setup=name,
                    metric=(bench.get("benchmark") or name[:-4]) + " · mean %",
                    value=round(value * 100, 5),
                    tested=r["Started at"][:10],
                    superseded=bench.get("superseded_by", ""),
                    official=True,
                    source=URL,
                )
        for r in csv_rows(z.open("epoch_capabilities_index/eci_scores.csv")):
            if not r["eci"] or not dated(r["date"]):
                continue
            row = dict(
                model=r["Model"],
                revision=r["Model"],
                date=r["date"],
                basis="release",
                suite="Epoch AI index",
                setup="Within this ECI snapshot only",
                metric="Epoch Capabilities Index",
                value=float(r["eci"]),
                official=True,
                source=URL,
            )
            if r["eci_ci_low"] and r["eci_ci_high"]:
                row.update(low=float(r["eci_ci_low"]), high=float(r["eci_ci_high"]))
                if not row["low"] <= row["value"] <= row["high"]:
                    continue
            if math.isfinite(row["value"]):
                yield row
