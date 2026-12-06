"""多行 Details 的侧车外部行为：创建、更新、看板返回与旧 note 兼容。"""

from __future__ import annotations

import unittest

from tests.support import TempPluginData


class TaskDetailsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = TempPluginData()
        self.addCleanup(self.world.cleanup)
        self.sidecar = self.world.sidecar()

    @staticmethod
    def task(board: dict, task_id: int) -> dict:
        return next(item for item in board["tasks"] if item["id"] == task_id)

    def test_create_and_board_preserve_multiline_details_exactly(self) -> None:
        details = ["第一行\n\n第三行\n第四行\n第五行"]

        result = self.sidecar.create(
            "整理验收清单",
            note="逐项核对",
            details=details,
        )

        task_id = result["taskId"]
        self.assertEqual(result["task"]["details"], details)
        self.assertEqual(result["task"]["action"], "逐项核对")
        reopened = self.world.sidecar().board()
        self.assertEqual(self.task(reopened, task_id)["details"], details)
        self.assertEqual(
            reopened["capabilities"],
            {"taskDetails": True, "taskSources": True, "aiSummary": True},
        )

    def test_update_preserves_newlines_and_can_explicitly_clear_details(self) -> None:
        task_id = self.sidecar.create("旧标题", details=["旧内容"])["taskId"]
        updated = ["一\n二\n\n四"]

        result = self.sidecar.update(
            task_id,
            "新标题",
            note="新备注",
            details=updated,
        )

        self.assertEqual(result["task"]["details"], updated)
        self.assertEqual(self.task(self.world.sidecar().board(), task_id)["details"], updated)
        cleared = self.sidecar.update(task_id, "新标题", note="新备注", details=[])
        self.assertEqual(cleared["task"]["details"], [])
        self.assertEqual(self.task(self.world.sidecar().board(), task_id)["details"], [])

    def test_legacy_note_only_requests_keep_action_mapping_and_existing_details(self) -> None:
        created = self.sidecar.create("旧客户端新建", note="旧备注")
        task_id = created["taskId"]
        self.assertEqual(created["task"]["details"], [])
        self.assertEqual(created["task"]["action"], "旧备注")

        self.sidecar.update(task_id, "已有详情", note="行动项", details=["第一行\n第二行"])
        updated = self.sidecar.update(task_id, "旧客户端更新", note="更新备注")
        self.assertEqual(updated["task"]["action"], "更新备注")
        self.assertEqual(updated["task"]["details"], ["第一行\n第二行"])

    def test_long_legacy_action_survives_board_and_details_fallback_save(self) -> None:
        action = "行" * 500
        task_id = self.world.db.upsert_task(
            task_key="test:long-legacy-action",
            summary="长行动项",
            action=action,
            source="manual",
        )

        task = self.task(self.world.sidecar().board(), task_id)
        self.assertEqual(task["details"], [])
        self.assertEqual(task["action"], action)
        updated = self.sidecar.update(
            task_id,
            task["title"],
            note=task["action"],
            details=[task["action"]],
        )
        self.assertEqual(updated["task"]["action"], action)
        self.assertEqual(updated["task"]["details"], [action])

    def test_long_action_equal_to_title_is_not_truncated_before_dedup(self) -> None:
        title = "相" * 200
        created = self.sidecar.create(title, note=title)
        self.assertEqual(created["task"]["title"], title)
        self.assertEqual(created["task"]["action"], title)

    def test_title_and_details_length_limits_are_rejected_without_writing(self) -> None:
        with self.assertRaisesRegex(ValueError, "200 字"):
            self.sidecar.create("题" * 201)
        with self.assertRaisesRegex(ValueError, "5000 字"):
            self.sidecar.create("太长", details=["详" * 5001])
        self.assertEqual(self.sidecar.board()["tasks"], [])

        accepted = self.sidecar.create("题" * 200, details=["详" * 5000])
        self.assertEqual(accepted["task"]["title"], "题" * 200)
        self.assertEqual(accepted["task"]["details"], ["详" * 5000])

        with self.assertRaisesRegex(ValueError, "200 字"):
            self.sidecar.update(accepted["taskId"], "题" * 201)
        with self.assertRaisesRegex(ValueError, "5000 字"):
            self.sidecar.update(accepted["taskId"], "题" * 200, details=["详" * 5001])
        unchanged = self.task(self.world.sidecar().board(), accepted["taskId"])
        self.assertEqual(unchanged["title"], "题" * 200)
        self.assertEqual(unchanged["details"], ["详" * 5000])

    def test_details_requires_text_entries(self) -> None:
        with self.assertRaisesRegex(ValueError, "文本数组"):
            self.sidecar.create("非法详情", details=[1])
        self.assertEqual(self.sidecar.board()["tasks"], [])

    def test_legacy_task_keeps_empty_details_and_action_for_display_fallback(self) -> None:
        task_id = self.world.db.upsert_task(
            task_key="test:legacy-action",
            summary="旧任务",
            action="原行动项",
            source="manual",
        )

        task = self.task(self.world.sidecar().board(), task_id)
        self.assertEqual(task["details"], [])
        self.assertEqual(task["action"], "原行动项")

    def test_structured_details_keep_list_boundaries_and_internal_newlines(self) -> None:
        details = ["事实一\n补充", "事实二"]
        task_id = self.world.db.upsert_task(
            task_key="test:structured-details",
            summary="自动任务",
            details=details,
            source="dingtalk",
        )

        task = self.task(self.world.sidecar().board(), task_id)
        self.assertEqual(task["details"], details)


if __name__ == "__main__":
    unittest.main()
