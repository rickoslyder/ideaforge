"""Private snapshot and journal API. Tailscale Serve supplies the verified identity."""

from http.server import BaseHTTPRequestHandler
from socketserver import ThreadingUnixStreamServer
import os
import json
import gzip
import sqlite3
from archive import HOME, read
from sweep import eligible, age

from journal import ORIGIN, MAX_BODY, authenticate, sync


def allowed(headers):
    return (
        bool(os.getenv("FRONTIER_OWNER"))
        and headers.get("Tailscale-User-Login") == os.getenv("FRONTIER_OWNER")
        and headers.get("Origin", ORIGIN) == ORIGIN
    )


def snapshot():
    state = read(HOME / "state.json")
    state.pop("seen", None)
    fresh = (
        0 <= age(state["generated"]) <= 1
        and 0 <= age(state.get("indexDate", "1970-01-01")) <= 7
        and state["health"]["Frontier Bank"]["ok"]
    )
    for r in state["bank"]:
        r["eligible"] = fresh and eligible(r)
    state["fresh"] = fresh
    if not fresh:
        state["alerts"] = {}
    for t in state["tracks"].values():
        t["runs"] = [r for r in t["runs"] if r["revision"]]
    state["evaluations"] = read(HOME / "evaluations.json", [])
    return state


class Feed(BaseHTTPRequestHandler):
    def address_string(self):
        return "tailnet"

    def headers_for(self):
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Vary", "Origin, Accept-Encoding")
        self.send_header("X-Content-Type-Options", "nosniff")

    def do_OPTIONS(self):
        if not allowed(self.headers):
            return self.send_error(403)
        self.send_response(204)
        self.headers_for()
        self.send_header(
            "Access-Control-Allow-Methods", "POST" if self.path == "/journal" else "GET"
        )
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_POST(self):
        if self.path != "/journal":
            return self.send_error(404)
        if not allowed(self.headers) or self.headers.get("Origin") != ORIGIN:
            return self.send_error(403)
        if self.headers.get_content_type() != "application/json":
            return self.send_error(415)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BODY:
                return self.send_error(413)
            self.connection.settimeout(15)
            request = json.loads(self.rfile.read(size))
            if not isinstance(request, dict):
                raise ValueError
            account = authenticate(request.get("ticket"))
            body = json.dumps(
                sync(HOME / "journal.sqlite3", account, request.get("ops"))
            ).encode()
        except PermissionError:
            return self.send_error(401)
        except (ValueError, RecursionError):
            return self.send_error(400)
        except (OSError, sqlite3.Error):
            return self.send_error(503)
        self.send_response(200)
        self.headers_for()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not allowed(self.headers):
            return self.send_error(403)
        if self.path == "/history.json":
            body = (HOME / "history.json").read_bytes()
        elif self.path == "/signal.json":
            body = json.dumps(snapshot(), allow_nan=False).encode()
        elif self.path == "/":
            self.send_response(302)
            self.send_header(
                "Location", ORIGIN + "/frontier#frontier=" + os.environ["FRONTIER_HOST"]
            )
            self.end_headers()
            return
        else:
            return self.send_error(404)
        self.send_response(200)
        self.headers_for()
        if "gzip" in self.headers.get("Accept-Encoding", ""):
            body = gzip.compress(body, compresslevel=2)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    path = HOME / "collector.sock"
    path.unlink(missing_ok=True)
    os.umask(0o077)
    with ThreadingUnixStreamServer(str(path), Feed) as server:
        server.serve_forever()
