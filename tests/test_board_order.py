"""侧车看板顺序：用户置顶的待办永远排在最前。

只走 SnapshotStore 的公开入口——弹层和管理页的 tasks.list / tasks.reorder /
tasks.create / tasks.pin 背后就是它们。数据全部落在临时目录。
"""

from __future__ import annotations

import unittest

from tests.support import TempPluginData, noticehub_sidecar

ACTIVE = ("open", "candidate")


def active_ids(board: dict) -> list[int]:
    """看板 tasks 里还会列出来的待办（进行中与候选）的先后顺序。"""
    return [task["id"] for task in board["tasks"] if task["status"] in ACTIVE]


def pinned_first(order: list[int], pinned: list[int]) -> list[int]:
    """本单要的规则：置顶的提到最前，两边各自保持原来的先后。"""
    return [task_id for task_id in order if task_id in pinned] + [
        task_id for task_id in order if task_id not in pinned
    ]


class BoardOrderTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = TempPluginData()
        self.addCleanup(self.world.cleanup)
        self.sidecar = self.world.sidecar()

    def add_five(self) -> list[int]:
        """五条进行中的待办，落在不同截止视图里，服务端顺序稳定。"""
        return [
            self.world.add_task("交作业", days=3),
            self.world.add_task("取快递", days=-1),
            self.world.add_task("写周报", days=10),
            self.world.add_task("回消息", days=0.5),
            self.world.add_task("整理笔记"),
        ]

    # ── 看板输出 ──────────────────────────────────────────

    def test_pinned_tasks_come_first_and_keep_their_relative_order(self) -> None:
        self.add_five()
        # 还没置顶时的顺序，就是改动前的看板顺序。
        before = active_ids(self.sidecar.board())
        self.assertEqual(len(before), 5)
        pinned = [before[2], before[4]]
        for task_id in pinned:
            self.sidecar.set_pin(task_id, True)

        self.assertEqual(active_ids(self.sidecar.board()), pinned_first(before, pinned))
        # 换一个实例重新读取，顺序不变。
        self.assertEqual(active_ids(self.world.sidecar().board()), pinned_first(before, pinned))

    def test_pinned_open_task_precedes_unpinned_candidate(self) -> None:
        self.add_five()
        candidate = self.world.add_task("待确认的通知", days=1, status="candidate")
        before = active_ids(self.sidecar.board())
        self.assertEqual(before[0], candidate)  # 候选本来就排在进行中待办前面

        target = before[-1]
        self.sidecar.set_pin(target, True)

        self.assertEqual(active_ids(self.sidecar.board()), pinned_first(before, [target]))

    def test_manual_order_still_decides_order_within_each_group(self) -> None:
        a, b, c, d, e = self.add_five()
        self.sidecar.reorder([d, b, e, a, c])
        before = active_ids(self.sidecar.board())
        self.assertEqual(before, [d, b, e, a, c])

        self.sidecar.set_pin(e, True)
        self.sidecar.set_pin(b, True)

        self.assertEqual(active_ids(self.sidecar.board()), [b, e, d, a, c])

    def test_pin_and_unpin_take_effect_without_reorder(self) -> None:
        self.add_five()
        before = active_ids(self.sidecar.board())
        server_order = noticehub_sidecar.active_task_ids(self.sidecar.raw_board())

        first, second = before[2], before[4]
        self.sidecar.set_pin(first, True)
        self.assertEqual(active_ids(self.sidecar.board()), pinned_first(before, [first]))

        # 接口直接返回的看板同样已经分好组。
        result = self.sidecar.set_pin(second, True)
        self.assertEqual(active_ids(result["board"]), pinned_first(before, [first, second]))
        self.assertEqual(
            active_ids(self.world.sidecar().board()), pinned_first(before, [first, second])
        )

        self.sidecar.set_pin(first, False)
        self.assertEqual(active_ids(self.sidecar.board()), pinned_first(before, [second]))
        self.sidecar.set_pin(second, False)
        self.assertEqual(active_ids(self.sidecar.board()), before)

        # 置顶只靠输出时分组体现：手动排名没有被改写。
        self.assertEqual(
            noticehub_sidecar.active_task_ids(self.sidecar.raw_board()), server_order
        )

    def test_finishing_a_pinned_task_removes_it_from_the_front(self) -> None:
        self.add_five()
        before = active_ids(self.sidecar.board())
        target = before[0]
        rest = [task_id for task_id in before if task_id != target]
        self.sidecar.set_pin(target, True)
        self.assertEqual(active_ids(self.sidecar.board()), [target] + rest)

        self.sidecar.apply_action(target, "done")

        board = self.sidecar.board()
        self.assertEqual(active_ids(board), rest)
        # 已完成的仍在看板末尾，不会因为还带着置顶标记留在最前。
        self.assertEqual([task["id"] for task in board["tasks"]], rest + [target])

        # 重新打开后又回到最前。
        self.sidecar.apply_action(target, "reopen")
        self.assertEqual(active_ids(self.sidecar.board()), [target] + rest)

    # ── tasks.reorder ─────────────────────────────────────

    def test_reorder_keeps_pinned_first_even_when_request_is_not(self) -> None:
        a, b, c, d, e = self.add_five()
        self.sidecar.set_pin(b, True)
        self.sidecar.set_pin(d, True)

        # 请求把置顶的 b、d 排到了非置顶后面。
        request = [a, d, c, b, e]
        self.assertEqual(active_ids(self.sidecar.reorder(request)), [d, b, a, c, e])
        # 保存后重新读取（换一个实例）依然如此。
        self.assertEqual(active_ids(self.world.sidecar().board()), [d, b, a, c, e])
        # 保存下来的就是看到的顺序：取消置顶后 d 留在原处，不会跳到别的待办后面。
        self.sidecar.set_pin(d, False)
        self.assertEqual(active_ids(self.sidecar.board()), [b, d, a, c, e])

    def test_reorder_appends_tasks_missing_from_request(self) -> None:
        a, b, c, d, e = self.add_five()
        self.sidecar.reorder([a, b, c, d, e])
        self.sidecar.set_pin(c, True)

        # b、c、d 不在请求里：按现有顺序接在后面，置顶的 c 仍然提到最前。
        board = self.sidecar.reorder([e, a])

        self.assertEqual(active_ids(board), [c, e, a, b, d])
        self.assertEqual(active_ids(self.world.sidecar().board()), [c, e, a, b, d])
        # 追加的待办也是按规范化后的顺序保存的：取消置顶后 c 留在最前，不会掉到最后。
        self.sidecar.set_pin(c, False)
        self.assertEqual(active_ids(self.sidecar.board()), [c, e, a, b, d])

    # ── 新建手动待办 ──────────────────────────────────────

    def test_new_manual_task_lands_right_after_pinned_group(self) -> None:
        self.add_five()
        before = active_ids(self.sidecar.board())
        pinned = [before[1], before[3]]
        for task_id in pinned:
            self.sidecar.set_pin(task_id, True)

        result = self.sidecar.create("买打印纸")

        created = result["taskId"]
        expected = pinned + [created] + [
            task_id for task_id in before if task_id not in pinned
        ]
        self.assertEqual(active_ids(result["board"]), expected)
        self.assertEqual(active_ids(self.world.sidecar().board()), expected)

    def test_new_manual_task_is_first_when_nothing_is_pinned(self) -> None:
        self.add_five()
        before = active_ids(self.sidecar.board())

        first = self.sidecar.create("第一件")["taskId"]
        second = self.sidecar.create("第二件")["taskId"]

        self.assertEqual(active_ids(self.sidecar.board()), [second, first] + before)

    def test_new_manual_task_beats_manual_order_but_not_pinned(self) -> None:
        a, b, c, d, e = self.add_five()
        self.sidecar.reorder([b, c, a, e, d])
        self.sidecar.set_pin(b, True)

        created = self.sidecar.create("新来的")["taskId"]

        self.assertEqual(active_ids(self.sidecar.board()), [b, created, c, a, e, d])

    def test_unpinning_after_a_new_task_leaves_the_task_in_place(self) -> None:
        """新待办是插在置顶后面的：之后取消置顶，原来置顶的待办留在原位。"""
        a, b, c, d, e = self.add_five()
        self.sidecar.reorder([b, c, a, e, d])
        self.sidecar.set_pin(b, True)
        created = self.sidecar.create("新来的")["taskId"]
        self.assertEqual(active_ids(self.sidecar.board()), [b, created, c, a, e, d])

        self.sidecar.set_pin(b, False)

        self.assertEqual(active_ids(self.sidecar.board()), [b, created, c, a, e, d])
        self.assertEqual(active_ids(self.world.sidecar().board()), [b, created, c, a, e, d])


if __name__ == "__main__":
    unittest.main()
