"""插件设置装配：侧车写出的包装结构与旧扁平结构都能进入运行时。"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.support import noticehub_sidecar
from collector import Collector


class CapturingDigestService:
    """记录 Collector 实际交给 DigestService 的运行时 Settings。"""

    latest_settings = None

    def __init__(self, settings) -> None:
        type(self).latest_settings = settings
        self.settings = settings
        self.store = SimpleNamespace(counts=lambda: {})

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def tick(self) -> None:
        pass


class SettingsAssemblyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="todo-settings-assembly-")
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.data_dir = root / "plugin-data"
        self.active_dir = root / "active"
        self.active_dir.mkdir()
        self.log_dir = root / "logs"
        self.env_file = root / "empty.env"
        self.env_file.write_text("", encoding="utf-8")
        self.settings_path = self.data_dir / "config" / "settings.json"

    def write_settings(self, value: object) -> None:
        self.settings_path.parent.mkdir(parents=True, exist_ok=True)
        self.settings_path.write_text(
            json.dumps(value, ensure_ascii=False), encoding="utf-8"
        )

    def runtime_settings(self):
        # 不继承宿主环境，也不读取真实 .env；只允许临时空环境文件参与装配。
        with (
            patch.dict(os.environ, {}, clear=True),
            patch("collector._port_busy", return_value=False),
            patch("collector.ensure_dirs"),
            patch("collector.setup_logging"),
            patch.dict(
                sys.modules,
                {
                    "noticehub.delivery.service": SimpleNamespace(
                        DigestService=CapturingDigestService
                    )
                },
            ),
        ):
            collector = Collector(
                self.active_dir,
                self.log_dir,
                self.env_file,
                self.settings_path,
            )
            try:
                collector.start()
                return CapturingDigestService.latest_settings
            finally:
                collector.stop()

    def test_collector_reads_sidecar_wrapper_across_instances(self) -> None:
        ok, error, _ = noticehub_sidecar.save_management_settings(
            self.data_dir,
            {
                "qq_enabled": True,
                "groups": ["123456"],
                "dingtalk_group_whitelist": ["dingtalk-group"],
                "wechat_dir": "D:\\WeChat Files",
                "wechat_scan_interval_seconds": 600,
                "lab_rules": False,
                "deadline_morning": "08:45",
                "community_telemetry": True,
                "vine_entry_visible": False,
            },
        )
        self.assertTrue(ok, error)

        payload = json.loads(self.settings_path.read_text(encoding="utf-8"))
        self.assertEqual(payload["schemaVersion"], 1)
        self.assertIsInstance(payload["settings"], dict)
        self.assertEqual(payload["settings"]["groups"], ["123456"])

        for _ in range(2):
            settings = self.runtime_settings()
            self.assertIs(settings.onebot_enabled, True)
            self.assertEqual(settings.group_whitelist, ["123456"])
            self.assertEqual(settings.dingtalk_group_whitelist, ["dingtalk-group"])
            self.assertEqual(settings.wechat_dir, "D:\\WeChat Files")
            self.assertEqual(settings.wechat_scan_interval_seconds, 600)
            self.assertIs(settings.lab_rules, False)
            self.assertEqual(settings.deadline_morning, "08:45")
            self.assertIs(settings.community_telemetry, True)
            self.assertFalse(hasattr(settings, "vine_entry_visible"))

    def test_saving_groups_overrides_legacy_env_and_survives_restarts(self) -> None:
        self.env_file.write_text("NOTICEHUB_GROUPS=legacy-qq\n", encoding="utf-8")

        ok, error, saved = noticehub_sidecar.save_management_settings(
            self.data_dir, {"groups": [" 123456 ", "", "654321"]}
        )
        self.assertTrue(ok, error)
        self.assertEqual(saved, ["groups"])
        self.assertEqual(
            noticehub_sidecar.management_settings(None, self.data_dir)["groups"],
            ["123456", "654321"],
        )

        for _ in range(2):
            settings = self.runtime_settings()
            self.assertEqual(settings.group_whitelist, ["123456", "654321"])

        ok, error, _ = noticehub_sidecar.save_management_settings(
            self.data_dir, {"groups": []}
        )
        self.assertTrue(ok, error)
        self.assertEqual(
            noticehub_sidecar.management_settings(None, self.data_dir)["groups"], []
        )
        self.assertEqual(self.runtime_settings().group_whitelist, [])

    def test_ai_display_settings_do_not_change_collector_llm_config(self) -> None:
        ok, error, _ = noticehub_sidecar.save_management_settings(
            self.data_dir,
            {
                "ai_enabled": True,
                "ai_provider": "deepseek",
                "ai_model": "deepseek-flash",
                "ai_endpoint": "https://api.deepseek.com/chat/completions",
                "ai_timeout": 35,
            },
        )
        self.assertTrue(ok, error)

        settings = self.runtime_settings()
        self.assertIs(settings.llm_enabled, True)
        self.assertEqual(settings.dashscope_api_key, "")
        self.assertEqual(settings.dashscope_model, "qwen-plus")
        self.assertEqual(
            settings.dashscope_endpoint,
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        )
        self.assertFalse(hasattr(settings, "ai_enabled"))
        self.assertFalse(hasattr(settings, "ai_provider"))

    def test_collector_and_management_read_legacy_flat_settings(self) -> None:
        self.write_settings(
            {
                "qq_enabled": True,
                "groups": ["legacy-qq-group"],
                "wechat_enabled": True,
                "wechat_group_whitelist": ["wechat-group"],
                "chaoxing_group_whitelist": ["course-group"],
            }
        )

        settings = self.runtime_settings()
        self.assertIs(settings.onebot_enabled, True)
        self.assertEqual(settings.group_whitelist, ["legacy-qq-group"])
        self.assertIs(settings.wechat_enabled, True)
        self.assertEqual(settings.wechat_group_whitelist, ["wechat-group"])
        self.assertEqual(settings.chaoxing_group_whitelist, ["course-group"])

        management = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertIs(management["qq_enabled"], True)
        self.assertEqual(management["groups"], ["legacy-qq-group"])
        self.assertIs(management["wechat_enabled"], True)
        self.assertEqual(management["wechat_group_whitelist"], ["wechat-group"])
        self.assertEqual(management["chaoxing_group_whitelist"], ["course-group"])

    def test_saving_legacy_flat_settings_upgrades_without_losing_preferences(self) -> None:
        self.write_settings(
            {
                "qq_enabled": True,
                "groups": ["legacy-qq-group"],
                "dingtalk_group_whitelist": ["legacy-group"],
                "vine_entry_visible": False,
            }
        )

        ok, error, _ = noticehub_sidecar.save_management_settings(
            self.data_dir, {"wechat_enabled": True}
        )
        self.assertTrue(ok, error)

        payload = json.loads(self.settings_path.read_text(encoding="utf-8"))
        self.assertEqual(payload["schemaVersion"], 1)
        self.assertEqual(
            payload["settings"],
            {
                "qq_enabled": True,
                "groups": ["legacy-qq-group"],
                "dingtalk_group_whitelist": ["legacy-group"],
                "vine_entry_visible": False,
                "wechat_enabled": True,
            },
        )

        management = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertIs(management["qq_enabled"], True)
        self.assertEqual(management["groups"], ["legacy-qq-group"])
        self.assertIs(management["wechat_enabled"], True)
        self.assertIs(management["vine_entry_visible"], False)

        settings = self.runtime_settings()
        self.assertIs(settings.onebot_enabled, True)
        self.assertEqual(settings.group_whitelist, ["legacy-qq-group"])
        self.assertIs(settings.wechat_enabled, True)
        self.assertEqual(settings.dingtalk_group_whitelist, ["legacy-group"])

    def test_unknown_and_secret_keys_are_filtered_from_runtime_settings(self) -> None:
        self.write_settings(
            {
                "schemaVersion": 1,
                "settings": {
                    "qq_enabled": False,
                    "unknown_preference": "ignored",
                    "api_key": "not-a-real-key",
                    "dashscope_api_key": "not-a-real-key",
                    "onebot_token": "not-a-real-token",
                    "web_token": "not-a-real-web-token",
                    "chaoxing_cookie": "not-a-real-cookie",
                    "wechat_key": "not-a-real-key",
                },
            }
        )

        settings = self.runtime_settings()
        self.assertIs(settings.onebot_enabled, False)
        self.assertEqual(settings.onebot_token, "")
        self.assertEqual(settings.web_token, "")
        self.assertEqual(settings.chaoxing_cookie, "")
        self.assertEqual(settings.wechat_key, "")
        self.assertEqual(settings.dashscope_api_key, "")
        self.assertFalse(hasattr(settings, "unknown_preference"))
        self.assertFalse(hasattr(settings, "api_key"))

        management = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertNotIn("unknown_preference", management)
        self.assertNotIn("api_key", management)
        self.assertNotIn("dashscope_api_key", management)
        self.assertNotIn("onebot_token", management)
        self.assertNotIn("web_token", management)
        self.assertEqual(management["chaoxing_cookie"], {"has_cookie": False})
        self.assertNotIn("wechat_key", management)

    def test_saving_invalid_groups_is_rejected_without_writing(self) -> None:
        for value in ("123456", ["123456", 654321], None):
            with self.subTest(value=value):
                ok, error, saved = noticehub_sidecar.save_management_settings(
                    self.data_dir, {"groups": value}
                )
                self.assertFalse(ok)
                self.assertIn("groups", error)
                self.assertEqual(saved, [])
                self.assertFalse(self.settings_path.exists())

    def test_saving_unknown_or_secret_keys_is_rejected_without_writing(self) -> None:
        for key in (
            "unknown_preference",
            "api_key",
            "dashscope_api_key",
            "onebot_token",
            "web_token",
            "chaoxing_cookie",
            "wechat_key",
        ):
            with self.subTest(key=key):
                ok, error, saved = noticehub_sidecar.save_management_settings(
                    self.data_dir, {key: "not-a-real-secret"}
                )
                self.assertFalse(ok)
                self.assertIn(key, error)
                self.assertEqual(saved, [])
                self.assertFalse(self.settings_path.exists())


if __name__ == "__main__":
    unittest.main()
