"""只读快照中的 AI 展示总结、来源读取与写门禁外部行为。"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.support import noticehub_sidecar
from noticehub.infrastructure.sqlite.store import Store
import ai_settings
import ai_summary


class ReadonlyAISummaryTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(prefix="todo-readonly-summary-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.plugin_data = self.root / "plugin-data"
        self.legacy_data = self.root / "legacy-data"
        self.legacy_store = Store(self.legacy_data / "digest.sqlite3")
        self.task_id = self._populate_legacy(self.legacy_data)
        self.legacy = SimpleNamespace(data_dir=self.legacy_data, env={}, env_file=None)
        ok, error, _saved = noticehub_sidecar.save_management_settings(
            self.plugin_data,
            {"ai_enabled": True, "ai_provider": "ollama"},
        )
        self.assertTrue(ok, error)
        self.sidecar = noticehub_sidecar.SnapshotStore(self.plugin_data, self.legacy)
        llm_patch = patch(
            "qq_digest.chat_completion",
            return_value=json.dumps(
                {
                    "shortTitle": "只读待办",
                    "summary": "只读快照展示总结",
                    "keyPoints": ["原文要点"],
                },
                ensure_ascii=False,
            ),
        )
        self.llm = llm_patch.start()
        self.addCleanup(llm_patch.stop)

    def _populate_legacy(self, data_dir: Path) -> int:
        store = Store(data_dir / "digest.sqlite3")
        task_id = store.upsert_task(
            task_key="legacy:stable-task",
            summary="只读待办标题",
            action="只读行动项",
            source="wechat",
            confidence=0.9,
        )
        self.assertTrue(task_id)
        store.insert_message(
            msg_id="wechat:group-a:1",
            group_id="group-a",
            group_name="只读群",
            content="只读原始消息",
            source_text="只读原始消息",
            source="wechat",
            ts="2026-12-06T10:00:00",
        )
        with closing(sqlite3.connect(data_dir / "digest.sqlite3")) as connection:
            with connection:
                connection.execute(
                    "INSERT INTO task_sources(task_id,msg_id,item_id,media) VALUES(?,?,?,1)",
                    (int(task_id), "wechat:group-a:1", "message"),
                )
        return int(task_id)

    def test_summary_and_sources_survive_repeated_snapshot_rebuilds(self) -> None:
        before = self.legacy_store.get_task(self.task_id)
        sources = self.sidecar.sources(self.task_id)
        self.assertTrue(sources["readOnly"])
        self.assertEqual(sources["sources"][0]["text"], "只读原始消息")

        first = self.sidecar.summary(self.task_id)
        self.assertTrue(first["ok"])
        self.assertFalse(first["cached"])
        self.assertIn("只读原始消息", self.llm.call_args.args[0][1]["content"])

        cache_path = self.plugin_data / "cache" / "ai-display-summary.sqlite3"
        self.assertTrue(cache_path.is_file())
        with self.assertRaises(ValueError):
            cache_path.relative_to(self.sidecar.snapshot_dir)
        with closing(
            sqlite3.connect(self.sidecar.snapshot_dir / "digest.sqlite3")
        ) as connection:
            tables = {
                row[0]
                for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            }
        self.assertNotIn("display_summaries", tables)

        for _ in range(3):
            self.sidecar.ensure(force=True)
            cached = self.sidecar.summary(self.task_id)
            self.assertTrue(cached["ok"])
            self.assertTrue(cached["cached"])
            self.assertEqual(cached["generatedAt"], first["generatedAt"])
            self.assertEqual(
                self.sidecar.sources(self.task_id)["sources"][0]["text"],
                "只读原始消息",
            )

        self.assertEqual(self.llm.call_count, 1)
        self.assertEqual(self.legacy_store.get_task(self.task_id), before)

    def test_all_task_mutations_keep_the_existing_readonly_error(self) -> None:
        self.sidecar.ensure(force=True)
        before = self.legacy_store.get_task(self.task_id)
        operations = {
            "create": lambda: self.sidecar.create("只读模式不能新建"),
            "done": lambda: self.sidecar.apply_action(self.task_id, "done"),
            "dismiss": lambda: self.sidecar.apply_action(self.task_id, "dismiss"),
            "delete": lambda: self.sidecar.apply_action(self.task_id, "delete"),
            "update": lambda: self.sidecar.update(self.task_id, "只读模式不能编辑"),
            "reorder": lambda: self.sidecar.reorder([self.task_id]),
            "pin": lambda: self.sidecar.set_pin(self.task_id, True),
            "important": lambda: self.sidecar.set_important(self.task_id, True),
        }
        for name, operation in operations.items():
            with self.subTest(operation=name):
                with self.assertRaises(noticehub_sidecar.SnapshotError) as raised:
                    operation()
                self.assertIn("只读", str(raised.exception))

        self.assertEqual(self.legacy_store.get_task(self.task_id), before)
        with closing(sqlite3.connect(self.legacy_data / "digest.sqlite3")) as connection:
            self.assertEqual(
                connection.execute("SELECT COUNT(*) FROM tasks").fetchone()[0],
                1,
            )

    def test_management_ai_settings_and_connection_remain_available(self) -> None:
        ok, error, saved = noticehub_sidecar.save_management_settings(
            self.plugin_data,
            {
                "ai_enabled": True,
                "ai_provider": "ollama",
                "ai_model": "readonly-test-model",
                "ai_timeout": 25,
            },
        )
        self.assertTrue(ok, error)
        self.assertIn("ai_model", saved)
        settings = noticehub_sidecar.management_settings(self.legacy, self.plugin_data)
        self.assertTrue(settings["configWritable"])
        self.assertEqual(settings["ai_model"], "readonly-test-model")

        self.llm.return_value = "已连通"
        result = ai_settings.test_ai_connection(self.plugin_data, settings)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["reply"], "已连通")
        self.assertTrue(self.llm.called)

    def test_shared_cache_isolates_snapshot_data_source_identity(self) -> None:
        first = self.sidecar.summary(self.task_id)
        self.assertFalse(first["cached"])

        second_data = self.root / "second-legacy-data"
        second_task_id = self._populate_legacy(second_data)
        second_legacy = SimpleNamespace(data_dir=second_data, env={}, env_file=None)
        second_sidecar = noticehub_sidecar.SnapshotStore(self.plugin_data, second_legacy)
        second = second_sidecar.summary(second_task_id)
        self.assertFalse(second["cached"])
        self.assertEqual(self.llm.call_count, 2)

        self.sidecar.ensure(force=True)
        again = self.sidecar.summary(self.task_id)
        self.assertTrue(again["cached"])
        self.assertEqual(self.llm.call_count, 2)
        with closing(
            sqlite3.connect(
                self.plugin_data / "cache" / "ai-display-summary.sqlite3"
            )
        ) as connection:
            identities = {
                row[0]
                for row in connection.execute(
                    "SELECT DISTINCT source_identity FROM display_summaries"
                )
            }
        self.assertEqual(
            identities,
            {
                ai_summary.data_source_identity("noticehub-legacy", self.legacy_data),
                ai_summary.data_source_identity("noticehub-legacy", second_data),
            },
        )

    def test_cache_identity_is_stable_across_working_directories(self) -> None:
        first = self.sidecar.summary(self.task_id)
        self.assertFalse(first["cached"])

        original_cwd = Path.cwd()
        other_cwd = self.root / "different-working-directory"
        other_cwd.mkdir()
        try:
            os.chdir(other_cwd)
            reopened = noticehub_sidecar.SnapshotStore(self.plugin_data, self.legacy)
            second = reopened.summary(self.task_id)
        finally:
            os.chdir(original_cwd)

        self.assertTrue(second["ok"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["generatedAt"], first["generatedAt"])
        self.assertEqual(self.llm.call_count, 1)

    def test_snapshot_refresh_and_source_read_do_not_wait_for_llm(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        outcomes: dict[str, object] = {}

        def slow_chat(*_args, **_kwargs):
            entered.set()
            if not release.wait(2):
                raise AssertionError("测试未释放模型请求")
            return json.dumps(
                {
                    "shortTitle": "刷新总结",
                    "summary": "刷新期间生成的总结",
                    "keyPoints": [],
                },
                ensure_ascii=False,
            )

        def run_summary() -> None:
            try:
                outcomes["summary"] = self.sidecar.summary(self.task_id)
            except Exception as error:  # noqa: BLE001 - 线程结果回主断言
                outcomes["error"] = error

        self.llm.side_effect = slow_chat
        worker = threading.Thread(target=run_summary)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            started = time.monotonic()
            self.assertIsNotNone(self.sidecar.ensure(force=True))
            elapsed = time.monotonic() - started
            sources = self.sidecar.sources(self.task_id)
        finally:
            release.set()
            worker.join(2)

        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", outcomes)
        self.assertTrue(outcomes["summary"]["ok"])
        self.assertLess(elapsed, 0.5)
        self.assertEqual(sources["sources"][0]["text"], "只读原始消息")

        self.sidecar.ensure(force=True)
        cached = self.sidecar.summary(self.task_id)
        self.assertTrue(cached["cached"])
        self.assertEqual(self.llm.call_count, 1)


if __name__ == "__main__":
    unittest.main()
