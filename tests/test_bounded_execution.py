from __future__ import annotations

import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path

from bounded_execution import (
    BoundedError,
    delete_run,
    export_run,
    inspect_manifest,
    stage_workspace,
)


class BoundedManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="operator-bounded-test-")
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.source.mkdir()
        (self.source / "a.txt").write_text("alpha\n", encoding="utf-8")
        (self.source / "nested").mkdir()
        (self.source / "nested" / "b.txt").write_text("beta\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_manifest_is_exact_utf8_and_staging_copies_only_selected_bytes(self) -> None:
        manifest = inspect_manifest(self.source, ["a.txt", "nested/b.txt"])
        self.assertEqual([entry["path"] for entry in manifest], ["a.txt", "nested/b.txt"])
        parent = self.root / "tmp"
        parent.mkdir()
        workspace, identity = stage_workspace(self.source, manifest, parent / "workspace")
        self.assertEqual(len(identity), 16)
        self.assertEqual((workspace / "a.txt").read_text(), "alpha\n")
        self.assertEqual((workspace / "nested" / "b.txt").read_text(), "beta\n")
        self.assertEqual(sorted(p.relative_to(workspace).as_posix() for p in workspace.rglob("*") if p.is_file()), ["a.txt", "nested/b.txt"])
        self.assertEqual((workspace.stat().st_mode & 0o777), 0o700)

    def test_rejects_traversal_absolute_globs_hidden_and_duplicates(self) -> None:
        for path in ("../outside", "/etc/passwd", "a*.txt", ".hidden", "nested/../a.txt", ""):
            with self.subTest(path=path), self.assertRaises(BoundedError):
                inspect_manifest(self.source, [path])
        with self.assertRaises(BoundedError):
            inspect_manifest(self.source, ["a.txt", "a.txt"])

    def test_rejects_symlinks_secret_names_non_utf8_and_known_secret_content(self) -> None:
        (self.source / "link.txt").symlink_to(self.source / "a.txt")
        (self.source / "token.txt").write_text("not a token", encoding="utf-8")
        (self.source / "bad.txt").write_bytes(b"\xff\xfe")
        (self.source / "key.txt").write_text("-----BEGIN PRIVATE KEY-----\n", encoding="utf-8")
        (self.source / "generic.txt").write_text(
            'api_key = "fixture-secret-value-1234567890"\n', encoding="utf-8"
        )
        for path in ("link.txt", "token.txt", "bad.txt", "key.txt", "generic.txt"):
            with self.subTest(path=path), self.assertRaises(BoundedError):
                inspect_manifest(self.source, [path])
        with self.assertRaises(BoundedError):
            inspect_manifest(self.source.parent, ["source/link.txt"])

    def test_enforces_file_count_each_file_and_total_caps(self) -> None:
        for index in range(13):
            (self.source / f"f{index}.txt").write_text("x", encoding="utf-8")
        with self.assertRaises(BoundedError):
            inspect_manifest(self.source, [f"f{i}.txt" for i in range(13)])
        (self.source / "large.txt").write_bytes(b"a" * (128 * 1024 + 1))
        with self.assertRaises(BoundedError):
            inspect_manifest(self.source, ["large.txt"])
        for index in range(5):
            (self.source / f"total{index}.txt").write_bytes(b"a" * (120 * 1024))
        with self.assertRaises(BoundedError):
            inspect_manifest(self.source, [f"total{i}.txt" for i in range(5)])

    def test_staging_detects_change_after_preview(self) -> None:
        manifest = inspect_manifest(self.source, ["a.txt"])
        (self.source / "a.txt").write_text("changed", encoding="utf-8")
        parent = self.root / "tmp"
        parent.mkdir()
        with self.assertRaises(BoundedError):
            stage_workspace(self.source, manifest, parent / "workspace")
        self.assertEqual(list(parent.iterdir()), [])


class BoundedRunStoreTests(unittest.TestCase):
    @staticmethod
    def _valid_record(run_id: str) -> dict[str, object]:
        return {
            "schema": "operator-bounded-run/v1",
            "run_id": run_id,
            "backend": "oscar-via-pi",
            "status": "completed",
            "carrier": {"provider": "fixture", "model": "fixture-model"},
            "worker": {"provider": "openai-codex", "model": "fixture-worker"},
            "manifest": [{"path": "a.txt", "bytes": 6, "sha256": "a" * 64}],
            "workspace_identity": "b" * 16,
            "task_sha256": "c" * 64,
            "tool_grant": ["read_file"],
            "pi_dispatches": 1,
            "oscar_dispatches": 1,
            "max_turns": 8,
            "timeout_ms": 1_200_000,
            "retry_policy": "none",
            "usage": {"worker": {"prompt_tokens": 2}, "carrier": None},
            "cost": "unknown",
            "source_checks": {"required": ["a.txt"], "successful": ["a.txt"], "missing": []},
            "started_at": "2026-12-12T00:00:00.000Z",
            "terminal_at": "2026-12-12T00:00:01.000Z",
        }

    def test_export_and_delete_keep_metadata_trace_only(self) -> None:
        with tempfile.TemporaryDirectory(prefix="operator-run-store-") as temp:
            root = Path(temp)
            run_id = "run-" + "a" * 32
            run = root / ".operator" / "runs" / run_id
            run.mkdir(parents=True)
            metadata = self._valid_record(run_id)
            (run / "run.json").write_text(json.dumps(metadata), encoding="utf-8")
            (run / "trace.jsonl").write_text('{"seq":1,"event":"dispatch.start","backend":"oscar"}\n{"seq":2,"event":"tool.result","tool":"read_file","path":"a.txt","outcome":"success"}\n{"seq":3,"event":"worker.done","outcome":"success"}\n', encoding="utf-8")
            destination = root / "export.zip"
            export_run(root, run_id, destination)
            with zipfile.ZipFile(destination) as archive:
                self.assertEqual(set(archive.namelist()), {"run.json", "trace.jsonl"})
                self.assertNotIn(b"worker_output", archive.read("run.json"))
            with self.assertRaises(BoundedError):
                export_run(root, run_id, destination)
            temp_root = Path(tempfile.gettempdir())
            leftover_home = temp_root / f"operator-bounded-{run_id}-oscar-home"
            leftover_workspace = temp_root / f"operator-bounded-{run_id}-workspace"
            leftover_response = temp_root / f"operator-bounded-{run_id}-response"
            leftover_home.mkdir()
            leftover_workspace.mkdir()
            leftover_response.write_text("fixture only", encoding="utf-8")
            delete_run(root, run_id)
            self.assertFalse(run.exists())
            self.assertFalse(leftover_home.exists())
            self.assertFalse(leftover_workspace.exists())
            self.assertFalse(leftover_response.exists())

    def test_export_rejects_worker_prose_unknown_fields_and_non_metadata_trace(self) -> None:
        cases = (
            ("record prose", lambda record: record.update(worker_output="secret text"), '{"seq":1,"event":"worker.done","outcome":"success"}\n'),
            ("unknown record field", lambda record: record.update(debug="unexpected"), '{"seq":1,"event":"worker.done","outcome":"success"}\n'),
            ("trace content injection", lambda record: None, '{"seq":1,"event":"tool.result","tool":"read_file","path":"a.txt","outcome":"success","content":"private file bytes"}\n'),
            ("unknown trace event", lambda record: None, '{"seq":1,"event":"custom","payload":"untrusted"}\n'),
            ("malformed trace", lambda record: None, '{not-json\n'),
        )
        for label, mutate_record, trace in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory(prefix="operator-run-store-") as temp:
                root = Path(temp)
                run_id = "run-" + "d" * 32
                run = root / ".operator" / "runs" / run_id
                run.mkdir(parents=True)
                record = self._valid_record(run_id)
                mutate_record(record)
                (run / "run.json").write_text(json.dumps(record), encoding="utf-8")
                (run / "trace.jsonl").write_text(trace, encoding="utf-8")
                with self.assertRaises(BoundedError):
                    export_run(root, run_id, root / "export.zip")
                self.assertFalse((root / "export.zip").exists())

    def test_rejects_malformed_run_ids_and_symlink_store(self) -> None:
        with tempfile.TemporaryDirectory(prefix="operator-run-store-") as temp:
            root = Path(temp)
            with self.assertRaises(BoundedError):
                delete_run(root, "../bad")
            store = root / ".operator" / "runs"
            store.parent.mkdir()
            outside = root / "outside"
            outside.mkdir()
            store.symlink_to(outside, target_is_directory=True)
            with self.assertRaises(BoundedError):
                delete_run(root, "run-" + "b" * 32)


if __name__ == "__main__":
    unittest.main()
