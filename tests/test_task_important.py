"""侧车「重要」标记：持久化、看板输出、确认短语与只读边界。

只走 SnapshotStore 的公开入口与 RPC 判定函数——弹层和管理页的 tasks.list /
tasks.important / tasks.action 背后就是它们。数据全部落在临时目录。
"""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

from tests.support import TempPluginData, noticehub_sidecar
from noticehub.infrastructure.sqlite.store import Store
import todo_flags

DONE_PHRASE = "我确认完成"
DELETE_PHRASE = "我确认删除"


def flag_rows(db: Path) -> dict[int, int]:
    with closing(sqlite3.connect(db)) as connection:
        tables = {
            row[0]
            for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        if todo_flags.TABLE not in tables:
            return {}
        return {
            int(task_id): int(important)
            for task_id, important in connection.execute(
                f"SELECT task_id, important FROM {todo_flags.TABLE}"
            )
        }


def task_in_board(board: dict, task_id: int) -> dict:
    for task in board["tasks"]:
        if task["id"] == task_id:
            return task
    raise AssertionError(f"看板里没有待办 {task_id}")


class ImportantFlagTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = TempPluginData()
        self.addCleanup(self.world.cleanup)
        self.sidecar = self.world.sidecar()
        self.db = self.world.active / "digest.sqlite3"

    def test_flag_is_persisted_in_a_plugin_owned_table_and_shown_on_the_board(self) -> None:
        first = self.world.add_task("交作业", days=1)
        second = self.world.add_task("取快递", days=2)

        self.assertFalse(task_in_board(self.sidecar.board(), first)["important"])
        result = self.sidecar.set_important(first, True)

        self.assertEqual(result["ok"], True)
        self.assertEqual(result["taskId"], first)
        self.assertIs(result["important"], True)
        self.assertIs(task_in_board(result["board"], first)["important"], True)
        self.assertIs(task_in_board(result["board"], second)["important"], False)

        # 标记落在插件自有表里，不碰上游 tasks 表的列。
        self.assertEqual(flag_rows(self.db), {first: 1})
        with closing(sqlite3.connect(self.db)) as connection:
            columns = {
                row[1] for row in connection.execute("PRAGMA table_info(tasks)")
            }
        self.assertNotIn("important", columns)

        # 换一个实例重新读取（重新生成快照）依然如此。
        reopened = self.world.sidecar().board()
        self.assertIs(task_in_board(reopened, first)["important"], True)
        self.assertIs(task_in_board(reopened, second)["important"], False)

    def test_clearing_the_flag_removes_the_row(self) -> None:
        task_id = self.world.add_task("写周报", days=1)
        self.sidecar.set_important(task_id, True)
        self.assertEqual(flag_rows(self.db), {task_id: 1})

        result = self.sidecar.set_important(task_id, False)

        self.assertIs(result["important"], False)
        self.assertIs(task_in_board(result["board"], task_id)["important"], False)
        self.assertEqual(flag_rows(self.db), {})

    def test_groups_and_pinned_views_carry_the_flag(self) -> None:
        task_id = self.world.add_task("回消息", days=0.5)
        board = self.sidecar.set_important(task_id, True)["board"]

        for group in board["groups"].values():
            for task in group:
                if task["id"] == task_id:
                    self.assertIs(task["important"], True)
        for task in board["tasks"]:
            self.assertIsInstance(task["important"], bool)

    def test_unknown_task_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            self.sidecar.set_important(987654, True)

        status, body = noticehub_sidecar.task_important_response(self.sidecar, 987654, True)
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])

    def test_flag_is_cleaned_up_when_the_task_is_deleted(self) -> None:
        task_id = self.sidecar.create("手动待办")["taskId"]
        other = self.world.add_task("保留的待办", days=1)
        self.sidecar.set_important(task_id, True)
        self.sidecar.set_important(other, True)
        self.assertEqual(flag_rows(self.db), {task_id: 1, other: 1})

        self.sidecar.apply_action(task_id, "delete", DELETE_PHRASE)

        self.assertEqual(flag_rows(self.db), {other: 1})
        self.assertIs(task_in_board(self.sidecar.board(), other)["important"], True)

    def test_flag_is_cleaned_up_when_a_finished_task_is_deleted(self) -> None:
        task_id = self.world.add_task("先完成再删除", days=1)
        self.sidecar.set_important(task_id, True)
        self.sidecar.apply_action(task_id, "done", DONE_PHRASE)

        self.sidecar.apply_action(task_id, "delete", DELETE_PHRASE)

        self.assertEqual(flag_rows(self.db), {})


class ImportantConfirmationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = TempPluginData()
        self.addCleanup(self.world.cleanup)
        self.sidecar = self.world.sidecar()

    def test_important_done_requires_the_exact_phrase(self) -> None:
        task_id = self.world.add_task("重要待办", days=1)
        self.sidecar.set_important(task_id, True)

        with self.assertRaises(noticehub_sidecar.ConfirmationRequired) as raised:
            self.sidecar.apply_action(task_id, "done")
        self.assertEqual(raised.exception.expected, DONE_PHRASE)
        self.assertIs(task_in_board(self.sidecar.board(), task_id)["status"], "open")

        status, body = noticehub_sidecar.task_action_response(self.sidecar, task_id, "done")
        self.assertEqual(status, 409)
        self.assertFalse(body["ok"])
        self.assertIs(body["confirmationRequired"], True)
        self.assertEqual(body["expectedConfirmation"], DONE_PHRASE)
        self.assertIn("重要", body["error"])

        # 近似但不精确的短语同样被拒绝。
        for wrong in ("我确认完成 ", "我确认删除", "确认完成", "", None, 1):
            with self.subTest(confirm=wrong):
                status, body = noticehub_sidecar.task_action_response(
                    self.sidecar, task_id, "done", wrong
                )
                self.assertEqual(status, 409)
                self.assertIs(body["confirmationRequired"], True)
                self.assertEqual(body["expectedConfirmation"], DONE_PHRASE)

        status, body = noticehub_sidecar.task_action_response(
            self.sidecar, task_id, "done", DONE_PHRASE
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertIs(task_in_board(body["board"], task_id)["status"], "done")

    def test_important_delete_requires_the_exact_phrase(self) -> None:
        task_id = self.sidecar.create("重要手动待办")["taskId"]
        self.sidecar.set_important(task_id, True)

        status, body = noticehub_sidecar.task_action_response(self.sidecar, task_id, "delete")
        self.assertEqual(status, 409)
        self.assertIs(body["confirmationRequired"], True)
        self.assertEqual(body["expectedConfirmation"], DELETE_PHRASE)
        self.assertIn("重要", body["error"])
        self.assertIs(task_in_board(self.sidecar.board(), task_id)["status"], "open")

        status, body = noticehub_sidecar.task_action_response(
            self.sidecar, task_id, "delete", DONE_PHRASE
        )
        self.assertEqual(status, 409)
        self.assertEqual(body["expectedConfirmation"], DELETE_PHRASE)

        status, body = noticehub_sidecar.task_action_response(
            self.sidecar, task_id, "delete", DELETE_PHRASE
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertNotIn(task_id, [task["id"] for task in body["board"]["tasks"]])

    def test_ordinary_tasks_are_not_affected(self) -> None:
        task_id = self.world.add_task("普通待办", days=1)

        status, body = noticehub_sidecar.task_action_response(self.sidecar, task_id, "done")

        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertNotIn("confirmationRequired", body)
        self.assertIs(task_in_board(body["board"], task_id)["status"], "done")

    def test_other_actions_on_important_tasks_need_no_phrase(self) -> None:
        dismiss_id = self.world.add_task("重要但只忽略", days=1)
        self.sidecar.set_important(dismiss_id, True)

        status, body = noticehub_sidecar.task_action_response(
            self.sidecar, dismiss_id, "dismiss"
        )

        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertNotIn("confirmationRequired", body)

        for action in ("snooze", "confirm", "reopen"):
            with self.subTest(action=action):
                task_id = self.world.add_task(f"重要但只{action}", days=1)
                self.sidecar.set_important(task_id, True)

                _status, body = noticehub_sidecar.task_action_response(
                    self.sidecar, task_id, action
                )

                self.assertNotIn("confirmationRequired", body)

    def test_clearing_the_flag_removes_the_confirmation_requirement(self) -> None:
        task_id = self.world.add_task("取消重要后直接完成", days=1)
        self.sidecar.set_important(task_id, True)
        self.sidecar.set_important(task_id, False)

        status, body = noticehub_sidecar.task_action_response(self.sidecar, task_id, "done")

        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])


class ImportantReadonlyTests(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(prefix="todo-important-readonly-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.legacy_data = self.root / "legacy-data"
        self.plugin_data = self.root / "plugin-data"
        self.legacy_store = Store(self.legacy_data / "digest.sqlite3")
        self.task_id = int(
            self.legacy_store.upsert_task(
                task_key="legacy:important-task",
                summary="只读待办",
                action="只读行动项",
                source="wechat",
                confidence=0.9,
            )
        )
        self.legacy = SimpleNamespace(
            data_dir=self.legacy_data, env={}, env_file=None
        )
        self.sidecar = noticehub_sidecar.SnapshotStore(self.plugin_data, self.legacy)

    def test_readonly_board_reports_no_important_task(self) -> None:
        board = self.sidecar.board()

        self.assertTrue(board["readOnly"])
        self.assertFalse(board["writable"])
        task = task_in_board(board, self.task_id)
        self.assertIs(task["important"], False)

    def test_important_write_is_rejected_and_never_touches_the_legacy_source(self) -> None:
        self.sidecar.ensure(force=True)

        with self.assertRaises(noticehub_sidecar.SnapshotError) as raised:
            self.sidecar.set_important(self.task_id, True)
        self.assertIn("只读", str(raised.exception))

        status, body = noticehub_sidecar.task_important_response(
            self.sidecar, self.task_id, True
        )
        self.assertEqual(status, 409)
        self.assertTrue(body["readOnly"])

        self.assertEqual(flag_rows(self.legacy_data / "digest.sqlite3"), {})
        self.assertEqual(flag_rows(self.sidecar.snapshot_dir / "digest.sqlite3"), {})


if __name__ == "__main__":
    unittest.main()
