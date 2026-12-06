"""Task 来源列表 RPC 的外部行为：多来源、缺失回退、只读快照与脱敏。"""
from __future__ import annotations

import json
import sqlite3
import unittest
from types import SimpleNamespace

from tests.support import TempPluginData
from tests.support import noticehub_sidecar
from noticehub.application.source_media import SourceMediaCache
from noticehub.infrastructure.sqlite.store import Store


class TaskSourcesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.world = TempPluginData()
        self.addCleanup(self.world.cleanup)
        self.sidecar = self.world.sidecar()

    def task(
        self,
        *,
        summary: str = "汇总待办",
        action: str = "行动项",
        details: list[str] | None = None,
        source: str = "qq",
    ) -> int:
        task_id = self.world.db.upsert_task(
            task_key="digest:task-not-a-message-id",
            summary=summary,
            action=action,
            details=details or [],
            source=source,
            confidence=0.9,
        )
        self.assertTrue(task_id)
        return int(task_id)

    def link(self, task_id: int, msg_id: str, *, item_id: str = "message", media: int = 1) -> None:
        with sqlite3.connect(self.world.active / "digest.sqlite3") as connection:
            connection.execute(
                "INSERT OR REPLACE INTO task_sources(task_id,msg_id,item_id,media) VALUES(?,?,?,?)",
                (task_id, msg_id, item_id, media),
            )

    def message(self, msg_id: str, text: str, **kwargs) -> None:
        self.world.db.insert_message(
            msg_id=msg_id,
            group_id=kwargs.pop("group_id", "group-a"),
            content=kwargs.pop("content", text),
            source_text=text,
            **kwargs,
        )

    def test_multiple_sources_use_task_sources_and_stable_time_order(self) -> None:
        task_id = self.task()
        self.message(
            "msg-late",
            "晚到的原始消息",
            ts="2026-12-06T10:00:00",
            received_at="2026-12-06T10:05:00",
            group_name="项目群",
        )
        self.message(
            "msg-early",
            "早到的原始消息",
            ts="2026-12-06T09:00:00",
            received_at="2026-12-06T09:05:00",
            group_name="项目群",
        )
        self.link(task_id, "msg-late")
        self.link(task_id, "msg-early", item_id="digest-item")
        self.link(task_id, "msg-late", item_id="second-item")

        result = self.sidecar.sources(task_id)

        self.assertTrue(result["ok"])
        self.assertEqual(result["sourceCount"], 2)
        self.assertEqual(result["readableCount"], 2)
        self.assertFalse(result["fallbackUsed"])
        self.assertEqual([item["id"] for item in result["sources"]], ["msg-early", "msg-late"])
        self.assertEqual(result["sources"][0]["time"], "2026-12-06T09:00:00")
        self.assertEqual(result["sources"][0]["label"], "QQ · 项目群")
        self.assertEqual(result["sources"][0]["text"], "早到的原始消息")
        board_task = next(item for item in self.sidecar.board()["tasks"] if item["id"] == task_id)
        self.assertNotIn("sources", board_task)

    def test_single_source_returns_text_time_and_whitelisted_fields(self) -> None:
        task_id = self.task()
        self.message(
            "onebot:group-a:1",
            "单条原文",
            source="onebot",
            ts="2026-12-06T08:30:00",
            sender_id="private-sender-id",
            sender_name="隐私发送者",
            event="private-event",
        )
        self.link(task_id, "onebot:group-a:1")

        result = self.sidecar.sources(task_id)
        source = result["sources"][0]

        self.assertEqual(source["id"], "onebot:group-a:1")
        self.assertEqual(source["source"], "qq")
        self.assertEqual(source["text"], "单条原文")
        self.assertEqual(source["time"], "2026-12-06T08:30:00")
        self.assertEqual(source["media"], [])
        self.assertEqual(source["blocks"], [])
        payload = json.dumps(result, ensure_ascii=False)
        for private_field in ("private-sender-id", "隐私发送者", "private-event", "content"):
            self.assertNotIn(private_field, payload)

    def test_missing_messages_are_marked_and_task_fields_are_the_fallback(self) -> None:
        task_id = self.task(action="请核对", details=["第一行\n第二行"])
        self.message("readable", "仍然可读")
        self.link(task_id, "readable")
        self.link(task_id, "already-deleted")

        partial = self.sidecar.sources(task_id)
        self.assertEqual([item["id"] for item in partial["sources"]], ["readable"])
        self.assertEqual(partial["missingSources"], [{"id": "already-deleted", "reason": "message_missing"}])
        self.assertFalse(partial["fallbackUsed"])

        with sqlite3.connect(self.world.active / "digest.sqlite3") as connection:
            connection.execute("DELETE FROM messages WHERE msg_id=?", ("readable",))
        self.sidecar.ensure(force=True)
        missing = self.sidecar.sources(task_id)

        self.assertEqual(missing["sources"], [])
        self.assertEqual(
            missing["missingSources"],
            [
                {"id": "already-deleted", "reason": "message_missing"},
                {"id": "readable", "reason": "message_missing"},
            ],
        )
        self.assertTrue(missing["fallbackUsed"])
        self.assertEqual(
            missing["fallback"],
            {"title": "汇总待办", "action": "请核对", "details": ["第一行\n第二行"]},
        )

    def test_manual_task_without_sources_returns_details_and_action_directly(self) -> None:
        created = self.sidecar.create(
            "手动待办",
            note="折叠备注",
            details=["第一行\n\n第三行"],
        )

        result = self.sidecar.sources(created["taskId"])

        self.assertEqual(result["sources"], [])
        self.assertEqual(result["missingSources"], [])
        self.assertTrue(result["fallbackUsed"])
        self.assertFalse(result["readOnly"])
        self.assertEqual(
            result["fallback"],
            {"title": "手动待办", "action": "折叠备注", "details": ["第一行\n\n第三行"]},
        )

    def test_readonly_snapshot_can_read_sources_across_rebuilds(self) -> None:
        legacy_data = self.world.root / "legacy-data"
        legacy_data.mkdir()
        legacy_store = Store(legacy_data / "digest.sqlite3")
        task_id = legacy_store.upsert_task(
            task_key="legacy:task",
            summary="只读待办",
            action="只读行动项",
            source="wechat",
        )
        legacy_store.insert_message(
            msg_id="wechat:group-a:1",
            group_id="group-a",
            group_name="只读群",
            content="只读原文",
            source_text="只读原文",
            source="wechat",
            ts="2026-12-06T11:00:00",
        )
        with sqlite3.connect(legacy_data / "digest.sqlite3") as connection:
            connection.execute(
                "INSERT INTO task_sources(task_id,msg_id,item_id,media) VALUES(?,?,?,1)",
                (task_id, "wechat:group-a:1", "message"),
            )
        plugin_data = self.world.root / "readonly-plugin-data"
        legacy = SimpleNamespace(data_dir=legacy_data, env={}, env_file=None)
        sidecar = noticehub_sidecar.SnapshotStore(plugin_data, legacy)

        first = sidecar.sources(task_id)
        self.assertTrue(first["readOnly"])
        self.assertEqual(first["sources"][0]["text"], "只读原文")
        self.assertEqual(first["sources"][0]["label"], "微信 · 只读群")
        sidecar.ensure(force=True)
        second = sidecar.sources(task_id)
        self.assertEqual(second["sources"], first["sources"])
        with self.assertRaises(noticehub_sidecar.SnapshotError):
            sidecar.create("只读模式不能新建")

    def test_source_text_reuses_url_credential_and_inline_media_redaction(self) -> None:
        task_id = self.task()
        text = (
            "公开链接 https://example.com/article?id=12\n"
            "私链 http://127.0.0.1/private?token=abc\n"
            "密码 password=super-secret\n"
            "内联 data:image/png;base64,AAAA\n"
            "兼容 base64://BBBB\n"
            "身份 https://user:pass@example.com/x\n"
        )
        self.message("redacted", text)
        self.link(task_id, "redacted")

        result = self.sidecar.sources(task_id)
        source_text = result["sources"][0]["text"]

        self.assertIn("https://example.com/article?id=12", source_text)
        self.assertIn("[链接已省略]", source_text)
        self.assertIn("[凭据已省略]", source_text)
        self.assertIn("[媒体数据已省略]", source_text)
        for secret in ("super-secret", "token=abc", "user:pass", "AAAA", "BBBB"):
            self.assertNotIn(secret, source_text)

    def test_cached_blocks_media_summary_and_legacy_origin_remain_compatible(self) -> None:
        task_id = self.task(source="qqbot")
        msg_id = "qqbot:group-a:media-1"
        self.message(msg_id, "消息表原文", source="qqbot", group_id="group-a")
        self.link(task_id, msg_id)
        cache = SourceMediaCache(self.world.active)
        cache.capture_record(
            {
                "msg_id": msg_id,
                "group_id": "group-a",
                "source": "qqbot",
                "source_blocks": [
                    {"type": "text", "text": "缓存原文 https://example.com?id=1\npassword=hidden"},
                    {"type": "media", "order": 0},
                    {"type": "card", "text": "卡片标题"},
                ],
            }
        )
        media_id = "a" * 64
        with sqlite3.connect(self.world.active / "source-media" / "index.sqlite3") as connection:
            connection.execute(
                "INSERT INTO slots(sid,pos,id,kind,state,reason,digest,mime,size) "
                "VALUES(?,?,?,?,?,?,?,?,?)",
                (msg_id, 0, media_id, "image", "missing", "no_bytes", None, "", 0),
            )

        origin = self.sidecar.origin(task_id)
        sources = self.sidecar.sources(task_id)
        source = sources["sources"][0]

        expected_text = "缓存原文 https://example.com?id=1\n[凭据已省略]"
        self.assertEqual(
            origin,
            {
                "ok": True,
                "taskId": task_id,
                "blocks": [
                    {"type": "text", "text": expected_text},
                    {"type": "media", "order": 0, "id": media_id},
                    {"type": "card", "text": "卡片标题"},
                ],
                "media": [
                    {
                        "id": media_id,
                        "kind": "image",
                        "state": "missing",
                        "reason": "no_bytes",
                        "mime": "",
                        "size": 0,
                        "order": 0,
                    }
                ],
            },
        )
        self.assertEqual(source["text"], expected_text + "\n卡片标题")
        self.assertEqual(source["blocks"], origin["blocks"])
        self.assertEqual(source["media"], origin["media"])
        self.assertEqual(self.sidecar.origin(task_id), origin)


if __name__ == "__main__":
    unittest.main()
