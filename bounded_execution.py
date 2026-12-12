#!/usr/bin/env python3
"""Bounded Operator→Pi→Oscar file-scope and run-artifact helpers.

This module has no provider/auth behavior. Callers must obtain owner approval
before staging a workspace or starting a worker. Run artifacts contain metadata
only; worker response text and file contents are never persisted here.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

MAX_FILES = 12
MAX_FILE_BYTES = 128 * 1024
MAX_TOTAL_BYTES = 512 * 1024
RUN_ID_RE = re.compile(r"^run-[0-9a-f]{32}$")
_SECRET_NAME = re.compile(
    r"(?:^\.env(?:\.|$)|(?:secret|credential|token|password|private.?key)|"
    r"^(?:id_rsa|id_ed25519|authorized_keys|known_hosts)(?:\.|$)|"
    r"\.(?:pem|key|p12|pfx)$|^auth\.json$|^credentials(?:\.|$))",
    re.IGNORECASE,
)
_SECRET_CONTENT = re.compile(
    rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|"
    rb"\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|"
    rb"\bsk-[A-Za-z0-9_-]{20,}\b|"
    rb"(?i:\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)"
    rb"\s*[:=]\s*['\"]?[A-Za-z0-9._~+/-]{16,})"
)


class BoundedError(ValueError):
    """Input or run artifact violates the bounded execution contract."""


def _read_selected(root: Path, relative: str) -> bytes:
    """Read one regular file via directory fds with O_NOFOLLOW on every hop."""
    if not isinstance(relative, str) or not relative or "\\" in relative:
        raise BoundedError(f"invalid relative path: {relative!r}")
    if relative.startswith("/") or re.match(r"^[A-Za-z]:", relative):
        raise BoundedError(f"absolute path refused: {relative}")
    parts = relative.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise BoundedError(f"path traversal or empty component refused: {relative}")
    if any(part.startswith(".") for part in parts):
        raise BoundedError(f"hidden path refused: {relative}")
    if any(any(ch in part for ch in "*?[]{}") for part in parts):
        raise BoundedError(f"glob syntax refused: {relative}")
    if any(_SECRET_NAME.search(part) for part in parts):
        raise BoundedError(f"known secret/credential path refused: {relative}")

    flags_dir = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    flags_file = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fds: list[int] = []
    try:
        current = os.open(root, flags_dir)
        fds.append(current)
        for component in parts[:-1]:
            current = os.open(component, flags_dir, dir_fd=current)
            fds.append(current)
        file_fd = os.open(parts[-1], flags_file, dir_fd=current)
        fds.append(file_fd)
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode):
            raise BoundedError(f"not a regular file: {relative}")
        if info.st_size > MAX_FILE_BYTES:
            raise BoundedError(f"file exceeds {MAX_FILE_BYTES} byte limit: {relative}")
        chunks: list[bytes] = []
        remaining = MAX_FILE_BYTES + 1
        while remaining:
            chunk = os.read(file_fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        if len(data) > MAX_FILE_BYTES:
            raise BoundedError(f"file exceeds {MAX_FILE_BYTES} byte limit: {relative}")
        try:
            data.decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise BoundedError(f"file is not UTF-8 text: {relative}") from exc
        if b"\0" in data:
            raise BoundedError(f"binary/NUL content refused: {relative}")
        if _SECRET_CONTENT.search(data):
            raise BoundedError(f"known secret material refused: {relative}")
        return data
    except OSError as exc:
        if exc.errno in (getattr(os, "ELOOP", 40),):
            raise BoundedError(f"symlink refused: {relative}") from exc
        raise BoundedError(f"cannot safely read {relative}: {exc.strerror or exc}") from exc
    finally:
        for fd in reversed(fds):
            try:
                os.close(fd)
            except OSError:
                pass


def _canonical_root(source_root: str | os.PathLike[str]) -> Path:
    supplied = Path(source_root).expanduser()
    try:
        if supplied.is_symlink():
            raise BoundedError("source root symlink refused")
        root = supplied.resolve(strict=True)
        if not root.is_dir():
            raise BoundedError("source root must be an existing directory")
    except OSError as exc:
        raise BoundedError(f"source root unavailable: {exc}") from exc
    return root


def inspect_manifest(source_root: str | os.PathLike[str], paths: list[str]) -> list[dict[str, Any]]:
    if not isinstance(paths, list) or not paths or len(paths) > MAX_FILES:
        raise BoundedError(f"manifest must contain 1–{MAX_FILES} individual paths")
    if len(set(paths)) != len(paths):
        raise BoundedError("duplicate manifest path refused")
    root = _canonical_root(source_root)
    result: list[dict[str, Any]] = []
    total = 0
    for relative in paths:
        data = _read_selected(root, relative)
        total += len(data)
        if total > MAX_TOTAL_BYTES:
            raise BoundedError(f"manifest exceeds {MAX_TOTAL_BYTES} byte total limit")
        result.append({"path": relative, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    return result


def stage_workspace(
    source_root: str | os.PathLike[str],
    manifest: list[dict[str, Any]],
    workspace_path: str | os.PathLike[str],
) -> tuple[Path, str]:
    """Copy the exact previewed bytes to a fresh private workspace."""
    paths = [row.get("path") for row in manifest]
    current = inspect_manifest(source_root, paths)
    if current != manifest:
        raise BoundedError("selected source changed after preview; review a new manifest")
    workspace = Path(workspace_path)
    parent = workspace.parent.resolve(strict=True)
    if not parent.is_dir() or workspace.exists() or workspace.is_symlink():
        raise BoundedError("temporary workspace destination is unavailable")
    workspace.mkdir(mode=0o700)
    os.chmod(workspace, 0o700)
    try:
        root = _canonical_root(source_root)
        for row in manifest:
            data = _read_selected(root, row["path"])
            if hashlib.sha256(data).hexdigest() != row["sha256"] or len(data) != row["bytes"]:
                raise BoundedError("selected source changed while staging; no worker was started")
            target = workspace.joinpath(*PurePosixPath(row["path"]).parts)
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                view = memoryview(data)
                while view:
                    written = os.write(fd, view)
                    view = view[written:]
            finally:
                os.close(fd)
        return workspace, hashlib.sha256(os.urandom(32)).hexdigest()[:16]
    except BaseException:
        shutil.rmtree(workspace, ignore_errors=True)
        raise


def _run_dir(ledger_root: str | os.PathLike[str], run_id: str) -> Path:
    if not RUN_ID_RE.fullmatch(run_id):
        raise BoundedError("invalid run id")
    root = Path(ledger_root).resolve(strict=True)
    base = root / ".operator" / "runs"
    # Reject symlinked path components rather than following them.
    for path in (root / ".operator", base):
        if path.is_symlink():
            raise BoundedError("run store path must not be a symlink")
    return base / run_id


def _exact_keys(value: Any, required: set[str], optional: set[str] = frozenset()) -> bool:
    return isinstance(value, dict) and required <= value.keys() and value.keys() <= required | optional


def _valid_timestamp(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        from datetime import datetime

        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def _validate_export_record(record: Any, run_id: str) -> None:
    required = {
        "schema", "run_id", "backend", "status", "carrier", "worker", "manifest",
        "workspace_identity", "task_sha256", "tool_grant", "pi_dispatches", "oscar_dispatches",
        "max_turns", "timeout_ms", "retry_policy", "usage", "cost", "source_checks",
        "started_at", "terminal_at",
    }
    if not _exact_keys(record, required, {"error_code"}):
        raise BoundedError("run record has unknown or missing fields")
    if (record["schema"] != "operator-bounded-run/v1" or record["run_id"] != run_id
            or record["backend"] != "oscar-via-pi" or not isinstance(record["status"], str)
            or record["status"] not in {"completed", "incomplete", "blocked", "failed", "timed_out", "cancelled"}):
        raise BoundedError("run record identity or terminal status is invalid")
    for key in ("carrier", "worker"):
        if not _exact_keys(record[key], {"provider", "model"}) or any(
            not isinstance(record[key][name], str) or not record[key][name] or len(record[key][name]) > 180
            for name in ("provider", "model")
        ):
            raise BoundedError(f"run record {key} metadata is invalid")
    if record["worker"]["provider"] != "openai-codex":
        raise BoundedError("run record worker provider is invalid")
    if not isinstance(record["manifest"], list) or not 1 <= len(record["manifest"]) <= MAX_FILES:
        raise BoundedError("run record manifest is invalid")
    paths: list[str] = []
    for entry in record["manifest"]:
        if not _exact_keys(entry, {"path", "bytes", "sha256"}) or not isinstance(entry["path"], str):
            raise BoundedError("run record manifest entry is invalid")
        path = entry["path"]
        if (not path or path.startswith("/") or re.match(r"^[A-Za-z]:", path) or "\\" in path or any(
            part in ("", ".", "..") or part.startswith(".") or _SECRET_NAME.search(part) or any(ch in part for ch in "*?[]{}") for part in path.split("/")
        ) or not isinstance(entry["bytes"], int) or isinstance(entry["bytes"], bool)
                or not 0 <= entry["bytes"] <= MAX_FILE_BYTES
                or not isinstance(entry["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", entry["sha256"])):
            raise BoundedError("run record manifest entry is invalid")
        paths.append(path)
    if len(set(paths)) != len(paths) or sum(entry["bytes"] for entry in record["manifest"]) > MAX_TOTAL_BYTES:
        raise BoundedError("run record manifest exceeds bounds")
    if (not isinstance(record["workspace_identity"], str) or not re.fullmatch(r"[0-9a-f]{16}", record["workspace_identity"])
            or not isinstance(record["task_sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["task_sha256"])):
        raise BoundedError("run record hashes are invalid")
    if record["tool_grant"] != ["read_file"] or record["retry_policy"] != "none" or record["cost"] != "unknown":
        raise BoundedError("run record execution policy is invalid")
    for key in ("pi_dispatches", "oscar_dispatches", "max_turns", "timeout_ms"):
        if not isinstance(record[key], int) or isinstance(record[key], bool) or record[key] < 0:
            raise BoundedError("run record limits are invalid")
    if not _exact_keys(record["usage"], {"worker", "carrier"}):
        raise BoundedError("run record usage metadata is invalid")
    if record["usage"]["carrier"] is not None:
        raise BoundedError("carrier usage must remain unknown")
    worker_usage = record["usage"]["worker"]
    if worker_usage is not None and (not _exact_keys(worker_usage, set(), {"prompt_tokens", "completion_tokens", "cached_tokens", "cache_write_tokens"})
            or any(not isinstance(v, int) or isinstance(v, bool) or v < 0 for v in worker_usage.values())):
        raise BoundedError("worker usage metadata is invalid")
    checks = record["source_checks"]
    if (not _exact_keys(checks, {"required", "successful", "missing"})
            or checks["required"] != paths or not isinstance(checks["successful"], list)
            or not isinstance(checks["missing"], list)
            or any(not isinstance(path, str) for path in checks["successful"] + checks["missing"])
            or sorted(checks["successful"] + checks["missing"]) != sorted(paths)
            or set(checks["successful"]) & set(checks["missing"])):
        raise BoundedError("run record source checks are invalid")
    if not _valid_timestamp(record["started_at"]) or not _valid_timestamp(record["terminal_at"]):
        raise BoundedError("run record timestamps are invalid")
    if "error_code" in record and (not isinstance(record["error_code"], str) or record["error_code"] not in {"execution_error", "incomplete", "blocked", "timed_out", "cancelled"}):
        raise BoundedError("run record error code is invalid")


def _validate_export_trace(text: str, selected_paths: set[str]) -> None:
    allowed_usage = {"prompt_tokens", "completion_tokens", "cached_tokens", "cache_write_tokens"}
    for expected_seq, line in enumerate(text.splitlines(), 1):
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError as exc:
            raise BoundedError("trace contains malformed JSON") from exc
        if (not isinstance(event, dict) or not isinstance(event.get("seq"), int)
                or isinstance(event.get("seq"), bool) or event["seq"] != expected_seq):
            raise BoundedError("trace sequence or event shape is invalid")
        kind = event.get("event")
        if not isinstance(kind, str):
            raise BoundedError("trace contains unknown or non-metadata event fields")
        if kind == "dispatch.start":
            valid = _exact_keys(event, {"seq", "event", "backend"}) and event["backend"] == "oscar"
        elif kind in {"tool.call", "tool.result"}:
            valid = (_exact_keys(event, {"seq", "event", "tool", "path", "outcome"})
                     and event["tool"] == "read_file" and event["path"] in selected_paths
                     and event["outcome"] in ({"requested"} if kind == "tool.call" else {"success", "error", "refused"}))
        elif kind == "usage":
            valid = (_exact_keys(event, {"seq", "event"}, allowed_usage)
                     and all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for k, v in event.items() if k in allowed_usage)
                     and any(k in event for k in allowed_usage))
        elif kind == "worker.done":
            valid = _exact_keys(event, {"seq", "event", "outcome"}) and event["outcome"] in {"success", "error"}
        elif kind in {"approval.request", "protocol.error"}:
            valid = _exact_keys(event, {"seq", "event"})
        else:
            valid = False
        if not valid:
            raise BoundedError("trace contains unknown or non-metadata event fields")


def export_run(ledger_root: str | os.PathLike[str], run_id: str, destination: str | os.PathLike[str]) -> Path:
    run_dir = _run_dir(ledger_root, run_id)
    dest = Path(destination).expanduser()
    if dest.exists() or dest.is_symlink():
        raise BoundedError("export destination already exists")
    if run_dir.is_symlink() or not run_dir.is_dir():
        raise BoundedError("run directory is missing or a symlink")
    artifacts: dict[str, bytes] = {}
    for name in ("run.json", "trace.jsonl"):
        artifact = run_dir / name
        if artifact.is_symlink() or not artifact.is_file():
            raise BoundedError("run record is incomplete or contains a symlink")
        artifacts[name] = artifact.read_bytes()
    try:
        record = json.loads(artifacts["run.json"])
        trace_text = artifacts["trace.jsonl"].decode("utf-8", errors="strict")
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise BoundedError("run artifacts are malformed or not UTF-8") from exc
    _validate_export_record(record, run_id)
    _validate_export_trace(trace_text, {entry["path"] for entry in record["manifest"]})
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(dest, "x", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("run.json", artifacts["run.json"])
            archive.writestr("trace.jsonl", artifacts["trace.jsonl"])
        os.chmod(dest, 0o600)
    except BaseException:
        try:
            dest.unlink()
        except OSError:
            pass
        raise
    return dest


def delete_run(ledger_root: str | os.PathLike[str], run_id: str) -> None:
    run_dir = _run_dir(ledger_root, run_id)
    base = run_dir.parent.resolve(strict=False)
    if run_dir.parent.is_symlink() or run_dir.is_symlink():
        raise BoundedError("refusing to delete through a symlink")
    if run_dir.exists():
        try:
            metadata = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            metadata = {}
        if metadata.get("status") == "running":
            raise BoundedError("cannot delete a running bounded execution")
        resolved = run_dir.resolve(strict=True)
        if resolved.parent != base:
            raise BoundedError("run directory escaped the run store")
        shutil.rmtree(resolved)
    # Temporary paths are deterministic from the validated run id so an owner
    # can clean leftovers after a crash without storing host paths in metadata.
    temp_root = Path(tempfile.gettempdir()).resolve(strict=True)
    for suffix in ("workspace", "oscar-home", "response"):
        candidate = temp_root / f"operator-bounded-{run_id}-{suffix}"
        if candidate.is_symlink():
            candidate.unlink()
        elif candidate.exists():
            resolved = candidate.resolve(strict=True)
            if resolved.parent != temp_root:
                raise BoundedError("temporary run artifact escaped the system temp directory")
            if suffix == "response":
                if not resolved.is_file():
                    raise BoundedError("temporary response artifact is not a regular file")
                resolved.unlink()
            else:
                if not resolved.is_dir():
                    raise BoundedError("temporary workspace/home artifact is not a directory")
                shutil.rmtree(resolved)


def _main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    validate = sub.add_parser("validate")
    validate.add_argument("--source-root", required=True)
    validate.add_argument("--paths-json", required=True)
    stage = sub.add_parser("stage")
    stage.add_argument("--source-root", required=True)
    stage.add_argument("--manifest-json", required=True)
    stage.add_argument("--workspace", required=True)
    export = sub.add_parser("export")
    export.add_argument("--ledger-root", required=True)
    export.add_argument("--run-id", required=True)
    export.add_argument("--destination", required=True)
    delete = sub.add_parser("delete")
    delete.add_argument("--ledger-root", required=True)
    delete.add_argument("--run-id", required=True)
    args = parser.parse_args()
    try:
        if args.command == "validate":
            paths = json.loads(args.paths_json)
            print(json.dumps(inspect_manifest(args.source_root, paths), separators=(",", ":")))
        elif args.command == "stage":
            manifest = json.loads(args.manifest_json)
            workspace, identity = stage_workspace(args.source_root, manifest, args.workspace)
            print(json.dumps({"workspace": str(workspace), "identity": identity}, separators=(",", ":")))
        elif args.command == "export":
            print(export_run(args.ledger_root, args.run_id, args.destination))
        elif args.command == "delete":
            delete_run(args.ledger_root, args.run_id)
            print("deleted")
        return 0
    except (BoundedError, OSError, json.JSONDecodeError) as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(_main())
