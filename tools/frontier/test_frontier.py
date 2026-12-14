import os
import unittest
from unittest.mock import patch
from tempfile import TemporaryDirectory
from pathlib import Path
import datetime as dt
import archive
import sweep
import serve
import lineage
import compare


class TestArchive(unittest.TestCase):
    def test_protocol_provenance(self):
        raw = b"""benchmark_name: METR-Horizon-v1.1
results:
  gpt2:
    release_date: 2019-02-14
    benchmark_name: METR-Horizon-v1.0
    scaffolds: ['original']
    metrics:
      p50_horizon_length: {estimate: 2, ci_low: 1, ci_high: 3}
"""
        (row,) = archive.metr(raw)
        self.assertEqual(row["suite"], "METR-Horizon-v1.0")
        self.assertEqual(archive.merge([row, row]), [row])
        self.assertEqual(len(archive.merge([row, dict(row, setup="new")])), 2)
        with self.assertRaises(ValueError):
            archive.merge([row, dict(row, value=4)])

    def test_archive_cannot_alert(self):
        historical = dict(date=str(sweep.day()), model="gpt2", value=99, source="METR")
        self.assertFalse(sweep.eligible(historical))

    def test_parentage(self):
        with TemporaryDirectory() as td, patch.object(lineage, "HOME", Path(td)):
            a = dict(
                model="org/base",
                suite="Open LLM Leaderboard v2",
                metric="BBH",
                setup="fp16",
                value=30,
                revision="a" * 40,
            )
            b = dict(a, model="org/abliterated", revision="b" * 40)
            key = b["model"] + "@" + b["revision"]
            archive.write(Path(td) / "parentage.json", {key: ["org/base"]})
            self.assertEqual(len(lineage.pairs([a, b])), 1)
            self.assertEqual(lineage.pairs([a, dict(b, setup="bf16")]), [])
            self.assertEqual(lineage.pairs([a, b, dict(a, revision="c" * 40)]), [])
            archive.write(Path(td) / "parentage.json", {key: ["org/base", "org/other"]})
            self.assertEqual(lineage.pairs([a, b]), [])

    def test_schedules(self):
        start = dt.date(2026, 1, 1)
        for n, stage in [
            (-1, None),
            (0, 0),
            (2, 0),
            (3, 3),
            (7, 7),
            (14, 14),
            (30, 30),
            (38, None),
        ]:
            self.assertEqual(
                sweep.due(str(start), [], start + dt.timedelta(days=n)), stage
            )
            self.assertIsNone(
                sweep.due(str(start), [stage], start + dt.timedelta(days=n))
            )

    def test_unknown_mirror(self):
        with self.assertRaises(ValueError):
            sweep.parsed_index("format changed")

    def test_fail_closed(self):
        row = dict(
            lane="frontier",
            status="approved",
            grade="partner-verified",
            date=str(sweep.day()),
            published=str(sweep.day()),
            baseline="old",
            delta="better",
            tags=["audio"],
            link="https://example.org",
        )
        self.assertTrue(sweep.eligible(row))
        for change in [
            dict(status="proposed"),
            dict(date="2024-01-01"),
            dict(published="2020-01-01"),
            dict(published=None),
            dict(date="not known"),
            dict(grade="creator-claim"),
            dict(lane="anodyne"),
            dict(baseline=""),
        ]:
            self.assertFalse(sweep.eligible(dict(row, **change)))
        with TemporaryDirectory() as td, patch.object(serve, "HOME", Path(td)):
            state = dict(
                generated=archive.now(),
                indexDate="2020-01-01",
                bank=[row],
                alerts={"id": True},
                health={"Frontier Bank": {"ok": True}},
                tracks={},
            )
            archive.write(Path(td) / "state.json", state)
            self.assertFalse(serve.snapshot()["bank"][0]["eligible"])
            self.assertEqual(serve.snapshot()["alerts"], {})

    def test_identity(self):
        with patch.dict(os.environ, FRONTIER_OWNER="reader"):
            headers = {"Tailscale-User-Login": "reader", "Origin": serve.ORIGIN}
            self.assertTrue(serve.allowed(headers))
            self.assertFalse(serve.allowed({}))
            self.assertFalse(
                serve.allowed(dict(headers, Origin="https://unrelated.example"))
            )
            self.assertFalse(serve.allowed({"Tailscale-User-Login": "other"}))

    def test_revision_and_lineage(self):
        parent = {"title": "Qwen/model"}
        rows = [
            dict(
                id="someone/model-abliterated",
                createdAt="2026-01-01",
                tags=["base_model:wrong/model"],
            ),
            dict(
                id="a/model-abliterated",
                createdAt="2026-01-01",
                tags=["base_model:Qwen/model"],
            ),
        ]
        with patch.object(sweep, "hf_models", return_value=rows):
            self.assertEqual(
                [x["title"] for x in sweep.investigate(parent)], ["a/model-abliterated"]
            )

    def test_no_download(self):
        with patch.object(compare, "local", return_value={"models": []}) as call:
            with self.assertRaises(ValueError):
                compare.run("base", "derivative")
            call.assert_called_once_with("tags")


if __name__ == "__main__":
    unittest.main()
