#!/usr/bin/env python3
"""rinse.py — scan an image, video, or text for AI-generation signals, locally.

Runs the detector in-process through the Flask app's test client: no server,
no HTTP, no network. The verdict you see is the one /predict/image/deep,
/predict/video/deep, /predict/storyscope and /predict/text/dna would return.

Usage:
    .venv/bin/python rinse.py photo.jpg
    .venv/bin/python rinse.py clip.mp4 --explain
    .venv/bin/python rinse.py essay.txt
    cat post.txt | .venv/bin/python rinse.py -
    .venv/bin/python rinse.py samples/ --json

Exit status:
    0  every scan completed
    1  a scan errored, or --fail-on-flagged tripped
    2  bad usage (argparse)

Caching is bypassed by default so a verdict is always freshly computed;
--use-cache opts back into the 30-day verdict cache. Scan-log rows are not
written unless --log is passed, so local scans of private text leave no trace.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import json
import mimetypes
import os
import sys
import time
from pathlib import Path

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".tif", ".tiff", ".avif",
}
VIDEO_EXTS = {".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi"}
TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".rst", ".csv", ".json", ".jsonl", ".log",
    ".html", ".htm", ".xml", ".yaml", ".yml", ".py", ".js", ".ts", ".tsx",
    ".jsx", ".css", ".sql", ".toml", ".ini", ".cfg",
}
KNOWN_EXTS = IMAGE_EXTS | VIDEO_EXTS | TEXT_EXTS

FLAGGED_TIERS = {"SYNTHETIC_AI", "SUSPICIOUS"}
TEXT_FLAG_SCORE = 50          # the score the text suites treat as "AI"
STORYSCOPE_MIN_CHARS = 80     # storyscope.detect.MIN_CHARS
# StoryScope reads plot-level structure and misfires on fragments (a plainly
# human 135-char paragraph scores 98 through the heuristic). The web app only
# runs it from 200 characters up; match that instead of the bare minimum.
STORYSCOPE_USEFUL_CHARS = 200
DNA_MIN_CHARS = 20

DEFAULT_MAX_CHARS = 60_000
DEFAULT_MAX_FILES = 200

# The detector resolves its asset cache (.detectzoo_data/, cache/, Dataset/)
# relative to the working directory, so the CLI pins it to the repo root and
# still accepts paths relative to wherever it was invoked from.
REPO_ROOT = Path(__file__).resolve().parent
START_CWD = Path.cwd()


def eprint(*parts: object) -> None:
    print(*parts, file=sys.stderr)


def _display(path: Path) -> str:
    """The path as the caller typed it, i.e. relative to the start directory."""
    try:
        shown = os.path.relpath(path, START_CWD)
    except ValueError:                      # different drive on Windows
        return str(path)
    return shown if not shown.startswith("..") else str(path)


# ---------------------------------------------------------------------------
# Output plumbing
# ---------------------------------------------------------------------------

@contextlib.contextmanager
def _stdout_to_stderr():
    """Point fd 1 at stderr for the duration of the block.

    The detector prints model-loading banners and a per-request "StoryScope[...]"
    line straight to stdout, and some of that comes from C++ (LiteRT) where a
    Python-level redirect cannot reach it. Remapping the file descriptor keeps
    stdout clean for results, so --json stays machine-readable.
    """
    sys.stdout.flush()
    try:
        saved = os.dup(1)
    except OSError:          # no real fd 1 (embedded/notebook use)
        yield
        return
    os.dup2(2, 1)
    try:
        yield
    finally:
        sys.stdout.flush()
        os.dup2(saved, 1)
        os.close(saved)


# ---------------------------------------------------------------------------
# Input discovery
# ---------------------------------------------------------------------------

def _mode_for(path: Path, override: str) -> tuple[str, str]:
    """Return (mode, error). Mode is "" when the file type is unknown."""
    if override != "auto":
        return override, ""
    ext = path.suffix.lower()
    if ext in IMAGE_EXTS:
        return "image", ""
    if ext in VIDEO_EXTS:
        return "video", ""
    if ext in TEXT_EXTS:
        return "text", ""
    # Unknown extension: UTF-8 text without NULs is treated as text, anything
    # else is reported rather than guessed at.
    try:
        head = path.open("rb").read(4096)
    except OSError as exc:
        return "", f"cannot read file: {exc}"
    if b"\x00" not in head:
        try:
            head.decode("utf-8")
            return "text", ""
        except UnicodeDecodeError:
            pass
    return "", "unsupported file type - pass --mode image|video|text"


def _collect_inputs(raw_paths: list[str], max_files: int) -> list[Path]:
    files: list[Path] = []
    seen: set[str] = set()
    for raw in raw_paths:
        if raw == "-":
            if "-" not in seen:
                seen.add("-")
                files.append(Path("-"))
            continue
        path = Path(raw).expanduser().resolve()
        if path.is_dir():
            for child in sorted(path.rglob("*")):
                if child.is_file() and child.suffix.lower() in KNOWN_EXTS:
                    key = str(child.resolve())
                    if key not in seen:
                        seen.add(key)
                        files.append(child.resolve())
        elif path.is_file():
            key = str(path.resolve())
            if key not in seen:
                seen.add(key)
                files.append(path.resolve())
        else:
            raise SystemExit(f"rinse: no such file or directory: {raw}")
    if len(files) > max_files:
        raise SystemExit(
            f"rinse: {len(files)} files matched; raise --max-files or narrow "
            f"the arguments (currently {max_files})"
        )
    return files


# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------

def _error_record(name: str, mode: str, message: str, elapsed: float = 0.0) -> dict:
    return {
        "path": name,
        "mode": mode,
        "status": "error",
        "error": message,
        "elapsed_s": round(elapsed, 2),
    }


def _data_uri(path: Path, fallback_mime: str) -> str:
    mime = mimetypes.guess_type(str(path))[0] or fallback_mime
    payload = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{payload}"


def scan_media(client, server, path: Path, mode: str, use_cache: bool) -> dict:
    name = str(path)
    started = time.time()
    cap = server.MAX_VIDEO_BYTES if mode == "video" else server.MAX_IMAGE_BYTES
    size = path.stat().st_size
    if size > cap:
        return _error_record(
            name, mode,
            f"file is {size / 1e6:.1f} MB; the {mode} limit is {cap / 1e6:.0f} MB",
            time.time() - started,
        )

    payload = {
        f"{mode}_base64": _data_uri(path, f"{mode}/jpeg" if mode == "image" else "video/mp4"),
        "no_cache": not use_cache,
    }
    endpoint = f"/predict/{mode}/deep"
    with _stdout_to_stderr():
        response = client.post(endpoint, json=payload)
    data = response.get_json() or {}
    elapsed = time.time() - started

    if response.status_code != 200 or "error" in data:
        return _error_record(
            name, mode,
            str(data.get("error") or f"detector returned HTTP {response.status_code}"),
            elapsed,
        )

    return {
        "path": name,
        "mode": mode,
        "status": "ok",
        "score": data.get("score"),
        "tier": data.get("tier"),
        "confidence": data.get("confidence"),
        "finding": data.get("short_label") or data.get("label"),
        "reasons": data.get("reasons") or [],
        "layers": data.get("breakdown") or {},
        "ai_artifact": data.get("ai_artifact"),
        "alteration": data.get("alteration"),
        "frames_analyzed": data.get("frames_analyzed"),
        "temporal_coverage": data.get("temporal_coverage"),
        "cached": data.get("cached"),
        "elapsed_s": round(elapsed, 2),
    }


def scan_text(client, name: str, text: str, max_chars: int) -> dict:
    started = time.time()
    text = text.strip()
    if len(text) < DNA_MIN_CHARS:
        return _error_record(
            name, "text",
            f"needs at least {DNA_MIN_CHARS} characters to score ({len(text)} given)",
            time.time() - started,
        )
    if len(text) > max_chars:
        return _error_record(
            name, "text",
            f"{len(text):,} characters exceeds --max-chars {max_chars:,}; "
            f"raise the limit to scan it whole (it is never silently truncated)",
            time.time() - started,
        )

    detectors: dict[str, dict] = {}
    errors: list[str] = []
    with _stdout_to_stderr():
        if len(text) >= STORYSCOPE_USEFUL_CHARS:
            res = client.post("/predict/storyscope", json={"text": text})
            body = res.get_json() or {}
            if res.status_code == 200 and "error" not in body:
                detectors["storyscope"] = {
                    "score": body.get("score"),
                    "label": body.get("label"),
                    "features": f"{body.get('features_extracted')}/{body.get('features_total')}",
                }
            else:
                errors.append(str(body.get("error") or f"storyscope HTTP {res.status_code}"))
        res = client.post("/predict/text/dna", json={"text": text})
        body = res.get_json() or {}
        if res.status_code == 200 and "error" not in body:
            detectors["dna"] = {"score": body.get("score"), "label": body.get("label")}
        else:
            errors.append(str(body.get("error") or f"dna HTTP {res.status_code}"))

    if not detectors:
        return _error_record(name, "text", "; ".join(errors) or "no detector returned a score",
                             time.time() - started)

    top_name, top = max(detectors.items(), key=lambda kv: kv[1].get("score") or 0)
    record = {
        "path": name,
        "mode": "text",
        "status": "ok",
        "score": top.get("score"),
        "tier": None,
        "confidence": None,
        # Text detectors disagree often; the headline is the loudest one, and
        # every detector's own score and label stay visible below it.
        "finding": f"{top.get('label')} ({top_name})",
        "detectors": detectors,
        "chars": len(text),
        "reasons": [],
        "elapsed_s": round(time.time() - started, 2),
    }
    if errors:
        record["detector_errors"] = errors
    if len(text) < STORYSCOPE_USEFUL_CHARS:
        record["note"] = (
            f"under {STORYSCOPE_USEFUL_CHARS} characters - the narrative detector is "
            "unreliable on fragments, so only DNA-DetectLLM voted"
        )
    return record


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def is_flagged(record: dict) -> bool:
    if record.get("status") != "ok":
        return False
    if record.get("mode") == "text":
        return (record.get("score") or 0) >= TEXT_FLAG_SCORE
    return record.get("tier") in FLAGGED_TIERS


def _score_cell(record: dict) -> str:
    score = record.get("score")
    return f"{score:>3}/100" if isinstance(score, int) else "   -/100"


def render_line(record: dict) -> str:
    name = record["path"] if len(record["path"]) <= 46 else "..." + record["path"][-43:]
    if record["status"] != "ok":
        return f"  {name:<46}  {record['mode']:<5}  ERROR  {record['error']}"
    if record.get("mode") == "text":
        parts = ", ".join(
            f"{key} {val.get('score')}" for key, val in (record.get("detectors") or {}).items()
        )
        return (
            f"  {name:<46}  text   {_score_cell(record)}  "
            f"{'FLAGGED' if is_flagged(record) else 'clean':<8}  {parts}"
        )
    return (
        f"  {name:<46}  {record['mode']:<5}  {_score_cell(record)}  "
        f"{(record.get('tier') or '-'):<14}  {record.get('confidence') or '-'}"
    )


def render_detail(record: dict, explain: bool) -> list[str]:
    out = [f"{record['path']}  ({record['mode']})"]
    if record["status"] != "ok":
        out.append(f"  error     {record['error']}")
        return out

    if record.get("mode") == "text":
        out.append(f"  chars     {record.get('chars'):,}")
        for key, val in (record.get("detectors") or {}).items():
            line = f"  {key:<9} {val.get('score'):>3}/100  {val.get('label')}"
            if val.get("features"):
                line += f"  ({val['features']} features)"
            out.append(line)
        verdict = "flagged as AI-written" if is_flagged(record) else "reads as human-written"
        out.append(f"  verdict   {verdict} (primary: {record.get('finding')})")
        if record.get("note"):
            out.append(f"  note      {record['note']}")
    else:
        out.append(
            f"  verdict   {record.get('tier') or 'NO TIER'}  "
            f"{record.get('score')}/100  confidence {record.get('confidence') or '-'}"
        )
        out.append(f"  finding   {record.get('finding') or '-'}")

        layers = record.get("layers") or {}
        if explain and layers:
            table = "  ".join(
                f"{name} {score}" for name, score in sorted(layers.items(), key=lambda kv: -kv[1])
            )
            out.append(f"  layers    {table}")

        artifact = record.get("ai_artifact") or {}
        alteration = record.get("alteration") or {}
        if explain and (artifact or alteration):
            out.append(
                f"  axes      ai_artifact {artifact.get('label', '-')} "
                f"({artifact.get('score', '-')}), "
                f"alteration {alteration.get('label', '-')} ({alteration.get('score', '-')})"
            )

        coverage = record.get("temporal_coverage") or {}
        if explain and coverage:
            out.append(
                f"  temporal  {coverage.get('flagged', 0)}/"
                f"{coverage.get('analyzed', 0)} windows flagged, "
                f"{record.get('frames_analyzed') or '-'} frames analyzed"
            )

        reasons = record.get("reasons") or []
        limit = len(reasons) if explain else 3
        for reason in reasons[:limit]:
            out.append(f"    - {reason}")
        if len(reasons) > limit:
            out.append(f"    ... {len(reasons) - limit} more (use --explain)")

    if record.get("cached"):
        out.append(f"  cached    {record['cached']}")
    if explain:
        out.append(f"  elapsed   {record.get('elapsed_s')}s")
    return out


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="rinse",
        description="Scan images, videos, and text for AI-generation signals, locally.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  rinse.py photo.jpg\n"
            "  rinse.py clip.mp4 --explain\n"
            "  cat essay.txt | rinse.py -\n"
            "  rinse.py samples/ --json | jq -c 'select(.status==\"ok\")'\n"
        ),
    )
    parser.add_argument("paths", nargs="+", help="files, directories, or - for stdin text")
    parser.add_argument(
        "--mode", choices=["auto", "text", "image", "video"], default="auto",
        help="force a detector instead of inferring it from the file (default: auto)",
    )
    parser.add_argument("--json", action="store_true", help="emit one JSON object per line")
    parser.add_argument(
        "--explain", "-x", action="store_true",
        help="show every layer score, both evidence axes, and the full reason list",
    )
    parser.add_argument(
        "--use-cache", action="store_true",
        help="allow the 30-day verdict cache (default: always recompute)",
    )
    parser.add_argument(
        "--log", action="store_true",
        help="write these scans to the server scan log (default: leave no trace)",
    )
    parser.add_argument(
        "--max-chars", type=int, default=DEFAULT_MAX_CHARS,
        help=f"longest text accepted, never truncated (default: {DEFAULT_MAX_CHARS:,})",
    )
    parser.add_argument(
        "--max-files", type=int, default=DEFAULT_MAX_FILES,
        help=f"cap on files a directory expands to (default: {DEFAULT_MAX_FILES})",
    )
    parser.add_argument(
        "--fail-on-flagged", action="store_true",
        help="exit 1 when any asset is flagged (for CI and pre-commit hooks)",
    )
    parser.add_argument("--quiet", "-q", action="store_true", help="only print the summary")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if not args.log:
        os.environ["SCAN_LOG"] = "0"

    inputs = _collect_inputs(args.paths, args.max_files)
    if not inputs:
        eprint("rinse: nothing to scan")
        return 2

    # Import (and scan) from the repo root so the model/dataset paths resolve.
    # Every input above is absolute, so nothing below depends on the old cwd.
    os.chdir(REPO_ROOT)
    with _stdout_to_stderr():
        import server
        client = server.app.test_client()

    if not server.DETECTZOO_AVAILABLE:
        eprint(
            "rinse: warning - the trained neural classifier did not load, so "
            "image/video verdicts run without that layer. Fix the model cache "
            "(.detectzoo_data/) for results that match the API."
        )

    records: list[dict] = []
    batch = len(inputs) > 1

    for path in inputs:
        if path == Path("-"):
            text = sys.stdin.read()
            if not args.json and not args.quiet:
                eprint("scanning stdin ...")
            record = scan_text(client, "<stdin>", text, args.max_chars)
        else:
            shown = _display(path)
            mode, problem = _mode_for(path, args.mode)
            if problem:
                record = _error_record(shown, mode or "unknown", problem)
            else:
                if not args.json and (batch or mode == "video"):
                    eprint(f"scanning {shown} ({mode}) ...")
                if mode == "text":
                    try:
                        text = path.read_text(encoding="utf-8", errors="replace")
                    except OSError as exc:
                        record = _error_record(shown, mode, f"cannot read file: {exc}")
                        text = None
                    if text is not None:
                        record = scan_text(client, shown, text, args.max_chars)
                else:
                    record = scan_media(client, server, path, mode, args.use_cache)
                    record["path"] = shown
        records.append(record)

    flagged = [r for r in records if is_flagged(r)]
    errors = [r for r in records if r["status"] != "ok"]

    if args.json:
        for record in records:
            print(json.dumps(record, ensure_ascii=False))
    elif not args.quiet:
        detail = args.explain or not batch
        for record in records:
            if detail:
                print("\n".join(render_detail(record, args.explain)))
                print()
            else:
                print(render_line(record))
        if batch:
            print()

    if batch or args.quiet:
        print(
            f"{len(records)} scanned  |  {len(flagged)} flagged  |  "
            f"{len(records) - len(flagged) - len(errors)} clean  |  {len(errors)} error(s)"
        )

    if errors:
        return 1
    if args.fail_on_flagged and flagged:
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        eprint("\ninterrupted")
        sys.exit(130)
