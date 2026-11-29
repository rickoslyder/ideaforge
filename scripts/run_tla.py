#!/usr/bin/env python3
"""
Deterministic TLA+ TLC verification runner pinned to immutable tla2tools v1.7.4.

Verifies:
1. Jar SHA256 matches pinned v1.7.4 hash exactly.
2. Every *_Fixed.cfg passes with exit code 0 and ZERO dead actions under `-coverage 1`.
3. Every *_Buggy*.cfg fails with exit code 12 violating its exact expected non-TypeOK invariant.
4. Cleans up TLC metadir/states directories cleanly after every run.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

EXPECTED_JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"


@dataclass(frozen=True)
class ModelCheckCase:
    spec: str
    cfg: str
    expect_pass: bool
    expected_violated_invariant: str | None = None


CASES: list[ModelCheckCase] = [
    # OfflineSyncEngine
    ModelCheckCase("OfflineSyncEngine.tla", "OfflineSyncEngine_Fixed.cfg", True),
    ModelCheckCase(
        "OfflineSyncEngine.tla",
        "OfflineSyncEngine_BuggyOverlap.cfg",
        False,
        "SingleFlightMutualExclusion",
    ),
    ModelCheckCase(
        "OfflineSyncEngine.tla",
        "OfflineSyncEngine_BuggySilentOverwrite.cfg",
        False,
        "UnpushedLocalNeverSilentlyLost",
    ),
    ModelCheckCase(
        "OfflineSyncEngine.tla",
        "OfflineSyncEngine_BuggyUnboundedRetry.cfg",
        False,
        "BoundedRetryQuarantine",
    ),
    ModelCheckCase(
        "OfflineSyncEngine.tla",
        "OfflineSyncEngine_BuggyDuplicatePush.cfg",
        False,
        "IdempotentRemoteEntity",
    ),
    # ComparisonStreamLifecycle
    ModelCheckCase("ComparisonStreamLifecycle.tla", "ComparisonStreamLifecycle_Fixed.cfg", True),
    ModelCheckCase(
        "ComparisonStreamLifecycle.tla",
        "ComparisonStreamLifecycle_BuggyStaleChunk.cfg",
        False,
        "NoStaleChunkContamination",
    ),
    ModelCheckCase(
        "ComparisonStreamLifecycle.tla",
        "ComparisonStreamLifecycle_BuggyLeakOnAbort.cfg",
        False,
        "AbortReachesCleanTerminal",
    ),
    ModelCheckCase(
        "ComparisonStreamLifecycle.tla",
        "ComparisonStreamLifecycle_BuggyPartialMerge.cfg",
        False,
        "MergeRequiresCompletedColumns",
    ),
]


def resolve_tla_jar() -> Path:
    candidates: list[Path] = []
    env_jar = os.environ.get("TLA2TOOLS_JAR")
    if env_jar:
        candidates.append(Path(env_jar))
    candidates.append(Path.home() / ".local" / "share" / "tla" / "tla2tools-v1.7.4.jar")
    candidates.append(Path("/usr/local/share/tla/tla2tools-v1.7.4.jar"))

    for path in candidates:
        if path.is_file():
            return path

    searched = ", ".join(str(c) for c in candidates)
    raise FileNotFoundError(f"Could not find tla2tools-v1.7.4.jar in: {searched}")


def verify_jar_sha256(jar_path: Path) -> None:
    digest = hashlib.sha256()
    with jar_path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            digest.update(chunk)
    actual = digest.hexdigest()
    if actual != EXPECTED_JAR_SHA256:
        raise RuntimeError(
            f"TLA+ JAR SHA256 mismatch for {jar_path}:\n"
            f"  expected: {EXPECTED_JAR_SHA256}\n"
            f"  actual:   {actual}"
        )


def parse_coverage_actions(output: str) -> tuple[int, list[str]]:
    """
    Parse TLC `-coverage 1` action coverage lines and return (covered_count, dead_actions).
    Example TLC v1.7.4 lines:
      <LocalEdit line 61, col 1 to line 61, col 9 of module OfflineSyncEngine>: 14:53
    """
    seen = 0
    dead: list[str] = []
    action_re = re.compile(r"^<([A-Za-z0-9_]+)\s+line\s+\d+.*?>:\s+(\d+):(\d+)\s*$")
    for line in output.splitlines():
        m = action_re.match(line.strip())
        if not m:
            continue
        action_name = m.group(1)
        distinct_hits = int(m.group(2))
        total_hits = int(m.group(3))
        if action_name == "Init":
            continue
        seen += 1
        if distinct_hits == 0 and total_hits == 0:
            dead.append(action_name)
    return seen, dead


def parse_distinct_states(output: str) -> tuple[int | None, int | None]:
    m = re.search(r"(\d+)\s+states generated,\s+(\d+)\s+distinct states found", output)
    if m:
        return int(m.group(1)), int(m.group(2))
    return None, None


def run_case(jar_path: Path, tla_dir: Path, case: ModelCheckCase) -> tuple[bool, str]:
    spec_path = tla_dir / case.spec
    cfg_path = tla_dir / case.cfg
    if not spec_path.is_file():
        return False, f"Missing spec: {spec_path}"
    if not cfg_path.is_file():
        return False, f"Missing cfg: {cfg_path}"

    metadir = Path(tempfile.mkdtemp(prefix="tlc-meta-"))
    started = time.monotonic()
    try:
        cmd = [
            "java",
            "-XX:+UseParallelGC",
            "-cp",
            str(jar_path),
            "tlc2.TLC",
            "-workers",
            "auto",
            "-deadlock",
            "-metadir",
            str(metadir),
            "-config",
            str(cfg_path),
        ]
        if case.expect_pass:
            cmd.extend(["-coverage", "1"])
        cmd.append(str(spec_path))

        proc = subprocess.run(
            cmd,
            cwd=str(tla_dir),
            capture_output=True,
            text=True,
            check=False,
        )
        elapsed = time.monotonic() - started
        combined = proc.stdout + "\n" + proc.stderr
        gen_states, distinct_states = parse_distinct_states(combined)
        stats = (
            f"states={gen_states}, distinct={distinct_states}, {elapsed:.2f}s"
            if distinct_states is not None
            else f"{elapsed:.2f}s"
        )

        if case.expect_pass:
            if proc.returncode != 0:
                return False, f"FAIL {case.cfg}: expected rc=0, got rc={proc.returncode}\n{combined[-1200:]}"
            seen_actions, dead_actions = parse_coverage_actions(combined)
            if seen_actions == 0 or "The coverage statistics at" not in combined:
                return False, f"FAIL {case.cfg}: missing TLC coverage report or 0 parsed actions"
            if dead_actions:
                return False, f"FAIL {case.cfg}: dead actions detected under -coverage 1: {dead_actions}"
            return True, f"PASS {case.cfg} (rc=0, {seen_actions} actions covered, 0 dead, {stats})"

        # Expecting a specific invariant violation (rc=12)
        if proc.returncode != 12:
            return False, f"FAIL {case.cfg}: expected rc=12 (invariant violation), got rc={proc.returncode}\n{combined[-1200:]}"
        expected_inv = case.expected_violated_invariant or ""
        violated_pattern = f"Invariant {expected_inv} is violated."
        if violated_pattern not in combined:
            return False, (
                f"FAIL {case.cfg}: rc=12 but did not violate expected invariant '{expected_inv}'.\n"
                f"{combined[-1200:]}"
            )
        return True, f"PASS {case.cfg} (rc=12, caught {expected_inv}, {stats})"
    finally:
        shutil.rmtree(metadir, ignore_errors=True)
        # Ensure no stray states/ directory remains inside formal/tla
        stray_states = tla_dir / "states"
        if stray_states.exists():
            shutil.rmtree(stray_states, ignore_errors=True)


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    tla_dir = repo_root / "formal" / "tla"

    jar_path = resolve_tla_jar()
    verify_jar_sha256(jar_path)
    print(f"Verified TLA+ v1.7.4 JAR: {jar_path} (SHA256 OK)")

    failures: list[str] = []
    t0 = time.monotonic()

    for case in CASES:
        ok, msg = run_case(jar_path, tla_dir, case)
        print(msg)
        if not ok:
            failures.append(msg)

    total_elapsed = time.monotonic() - t0
    if failures:
        print(f"\nTLA+ verification FAILED ({len(failures)}/{len(CASES)} failed) in {total_elapsed:.2f}s", file=sys.stderr)
        return 1

    print(f"\nTLA+ verification PASSED ({len(CASES)}/{len(CASES)} models verified) in {total_elapsed:.2f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
