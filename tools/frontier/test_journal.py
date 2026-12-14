import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest.mock import patch
from journal import sync, authenticate
from serve import allowed


class JournalTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "test.sqlite"
        self.watch = dict(
            id="project:1",
            name="A",
            status="Deferred",
            reason="Cost",
            focus="",
            test="",
            target="",
        )
        self.decision = dict(
            key="k",
            at="2026-01-01T00:00:00.000Z",
            action="Started",
            note="a",
            summary="b",
        )

    def test_isolation_validation_retry(self):
        op = dict(id="1", kind="decision", value=self.decision)
        with self.assertRaises(ValueError):
            sync(self.path, "a", [op, dict(id="2", kind="remove", value=None)])
        self.assertEqual(sync(self.path, "a", [])["decisions"], [])
        sync(self.path, "a", [op])
        self.assertEqual(sync(self.path, "b", [])["decisions"], [])
        self.assertEqual(
            sync(self.path, "a", [op, dict(op, id="3")])["decisions"], [self.decision]
        )
        self.assertEqual(
            len(
                sync(
                    self.path,
                    "a",
                    [dict(op, value=dict(self.decision, action="Validated"))],
                )["decisions"]
            ),
            2,
        )

    def test_lost_reply_and_migration_after_delete(self):
        op = dict(id="1", kind="watch", value=self.watch)
        sync(self.path, "a", [op])
        self.assertEqual(sync(self.path, "a", [])["watches"], [self.watch])
        sync(self.path, "a", [dict(id="2", kind="remove", value=self.watch["id"])])
        self.assertFalse(
            sync(self.path, "a", [op, dict(op, id="3", kind="seed")])["watches"]
        )
        self.assertTrue(sync(self.path, "a", [dict(op, id="4")])["watches"])

    @patch.dict("os.environ", {"FRONTIER_OWNER": "owner"})
    def test_authorization(self):
        self.assertFalse(allowed({"Tailscale-User-Login": "other"}))
        self.assertFalse(
            allowed(
                {"Tailscale-User-Login": "owner", "Origin": "https://attacker.example"}
            )
        )
        with self.assertRaises(PermissionError):
            authenticate("fake")
