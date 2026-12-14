"""Private per-account journal. No session cookies or user IDs enter the database."""

import datetime as dt
import hashlib
import json
import re
import sqlite3
import urllib.request
from urllib.error import HTTPError, URLError
from contextlib import closing

ORIGIN = "https://ideaforge.rbnk.uk"
MAX_BODY = 2_000_000


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def authenticate(ticket):
    if not isinstance(ticket, str) or not re.fullmatch(
        r"[a-f0-9]{64}\.\d{13}\.[a-f0-9]{64}", ticket
    ):
        raise PermissionError
    req = urllib.request.Request(
        ORIGIN + "/api/frontier/verify",
        method="POST",
        headers={"X-Journal-Ticket": ticket},
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=8) as response:
            result = json.loads(response.read(1024))
    except HTTPError as exc:
        if exc.code in (401, 403):
            raise PermissionError from None
        raise ConnectionError from None
    except (URLError, ValueError):
        raise ConnectionError from None
    if not isinstance(result, dict) or result.get("account") != ticket.split(".")[0]:
        raise PermissionError
    return result["account"]


def validate(op):
    if (
        not isinstance(op, dict)
        or set(op) != {"id", "kind", "value"}
        or not isinstance(op["id"], str)
        or not re.fullmatch(r"[a-zA-Z0-9-]{1,64}", op["id"])
    ):
        raise ValueError
    kind, v = op["kind"], op["value"]
    if kind == "remove":
        if not isinstance(v, str) or not 1 <= len(v) <= 256:
            raise ValueError
        return
    if kind not in ("seed", "watch", "decision") or not isinstance(v, dict):
        raise ValueError
    keys = (
        "key at action summary note"
        if kind == "decision"
        else "id name status reason test target focus"
    )
    if set(v) != set(keys.split()) or any(
        not isinstance(x, str) or len(x) > 100000 for x in v.values()
    ):
        raise ValueError
    if kind == "decision":
        if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", v["at"]):
            raise ValueError
        dt.datetime.fromisoformat(v["at"])
    elif not 1 <= len(v["id"]) <= 256:
        raise ValueError


def sync(path, account, ops):
    if not isinstance(ops, list) or len(ops) > 50:
        raise ValueError
    for op in ops:
        validate(op)
    with closing(sqlite3.connect(path, timeout=5)) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS events(account TEXT,id TEXT,kind TEXT,data TEXT,PRIMARY KEY(account,id))"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS watches(account TEXT,id TEXT,data TEXT,PRIMARY KEY(account,id))"
        )
        db.execute("BEGIN IMMEDIATE")
        for op in ops:
            kind, v = op["kind"], op["value"]
            data = json.dumps(v, sort_keys=True, separators=(",", ":"))
            # A migration on another device can repeat the very same decision.
            key = (
                hashlib.sha256(data.encode()).hexdigest()
                if kind == "decision"
                else op["id"]
            )
            added = db.execute(
                "INSERT OR IGNORE INTO events VALUES(?,?,?,?)",
                (account, key, kind, data),
            ).rowcount
            if not added or kind == "decision":
                continue
            # Keep removals as tombstones so a stale browser cannot reseed them.
            if kind == "seed":
                db.execute(
                    "INSERT OR IGNORE INTO watches VALUES(?,?,?)",
                    (account, v["id"], data),
                )
            else:
                db.execute(
                    "INSERT OR REPLACE INTO watches VALUES(?,?,?)",
                    (
                        account,
                        v if kind == "remove" else v["id"],
                        None if kind == "remove" else data,
                    ),
                )
        watches = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT data FROM watches WHERE account=? AND data IS NOT NULL ORDER BY rowid DESC",
                (account,),
            )
        ]
        decisions = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT data FROM events WHERE account=? AND kind='decision' ORDER BY rowid DESC",
                (account,),
            )
        ]
        return {
            "watches": watches,
            "decisions": sorted(decisions, key=lambda d: d["at"], reverse=True),
        }
