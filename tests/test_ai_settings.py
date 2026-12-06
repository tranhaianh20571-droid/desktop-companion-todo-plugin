"""插件 AI 设置、DPAPI 密钥库与旧 Key 迁移的外部行为测试。"""

from __future__ import annotations

import base64
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tests.support import noticehub_sidecar
import ai_settings
from secret_repository import DpapiSecretRepository, DpapiUnavailableError


class FakeCipher:
    """让迁移与文件行为测试不依赖平台；DPAPI 本身另有 Windows 往返测试。"""

    def protect(self, plaintext: bytes) -> bytes:
        return b"fake-cipher:" + plaintext

    def unprotect(self, ciphertext: bytes) -> bytes:
        if not ciphertext.startswith(b"fake-cipher:"):
            raise ValueError("bad ciphertext")
        return ciphertext[len(b"fake-cipher:") :]


class FakeResponse:
    def __init__(self, payload: dict) -> None:
        self.payload = json.dumps(payload, ensure_ascii=False).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self) -> bytes:
        return self.payload


class AISettingsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="todo-ai-settings-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.data_dir = self.root / "plugin-data"
        self.repository = DpapiSecretRepository(
            ai_settings.secret_path(self.data_dir), cipher=FakeCipher()
        )
        self.repository_patch = patch(
            "ai_settings.secret_repository", return_value=self.repository
        )
        self.repository_patch.start()
        self.addCleanup(self.repository_patch.stop)

    def legacy(self, text: str) -> SimpleNamespace:
        path = self.root / ".env"
        path.write_text(text, encoding="utf-8")
        return SimpleNamespace(env_file=path)

    def test_ai_settings_default_off_and_return_only_key_tail(self) -> None:
        settings = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertIs(settings["ai_enabled"], False)
        self.assertEqual(settings["ai_provider"], "deepseek")
        self.assertEqual(settings["ai_timeout"], 20)
        self.assertIs(settings["ai"]["hasKey"], False)
        self.assertEqual(settings["ai"]["keyTail"], "")
        self.assertIn("providers", settings["ai"])
        self.assertIn("隐私", settings["ai"]["privacy"])
        self.assertIn("可读原始消息", settings["ai"]["privacy"])
        self.assertIn("配置的 LLM 端点", settings["ai"]["privacy"])

    def test_nonsecret_ai_settings_persist_and_provider_switch_fills_defaults(self) -> None:
        ok, error, saved = noticehub_sidecar.save_management_settings(
            self.data_dir,
            {"ai_enabled": True, "ai_provider": "ollama", "ai_timeout": 35},
        )
        self.assertTrue(ok, error)
        self.assertIn("ai_endpoint", saved)
        self.assertIn("ai_model", saved)
        settings = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertIs(settings["ai_enabled"], True)
        self.assertEqual(settings["ai_provider"], "ollama")
        self.assertEqual(settings["ai_endpoint"], "http://127.0.0.1:11434/v1/chat/completions")
        self.assertEqual(settings["ai_model"], "qwen3:8b")
        self.assertEqual(settings["ai_timeout"], 35)

    def test_secret_fields_are_rejected_from_normal_settings(self) -> None:
        for key in ("apiKey", "ai_api_key", "dashscope_api_key"):
            with self.subTest(key=key):
                ok, error, saved = noticehub_sidecar.save_management_settings(
                    self.data_dir, {key: "not-a-real-secret"}
                )
                self.assertFalse(ok)
                self.assertIn(key, error)
                self.assertEqual(saved, [])
        self.assertFalse(noticehub_sidecar._settings_path(self.data_dir).exists())

    def test_invalid_ai_settings_are_rejected_without_writing(self) -> None:
        cases = (
            {"ai_timeout": 4},
            {"ai_timeout": True},
            {"ai_endpoint": "file:///tmp/key"},
            {"ai_endpoint": "https://user:password@example.com/v1/chat/completions"},
            {"ai_provider": "off"},
            {"ai_model": ""},
        )
        for payload in cases:
            with self.subTest(payload=payload):
                ok, error, saved = noticehub_sidecar.save_management_settings(
                    self.data_dir, payload
                )
                self.assertFalse(ok)
                self.assertTrue(error)
                self.assertEqual(saved, [])
        self.assertFalse(noticehub_sidecar._settings_path(self.data_dir).exists())

    def test_saved_key_is_dpapi_file_only_and_management_response_is_redacted(self) -> None:
        secret = "sk-test-1234567890"
        result = ai_settings.save_api_key(
            self.data_dir,
            {
                "apiKey": secret,
                "provider": "deepseek",
                "endpoint": "https://api.deepseek.com/chat/completions",
            },
        )
        self.assertTrue(result["ok"])
        self.assertIs(result["hasKey"], True)
        self.assertEqual(result["keyTail"], "7890")
        self.assertEqual(result["keyProvider"], "deepseek")
        self.assertEqual(
            result["keyEndpoint"], "https://api.deepseek.com/chat/completions"
        )
        self.assertTrue(self.repository.read() == secret, "密钥往返不一致")
        raw = ai_settings.secret_path(self.data_dir).read_text(encoding="utf-8")
        self.assertFalse(secret in raw, "密钥库文件包含明文")
        settings = noticehub_sidecar.management_settings(None, self.data_dir)
        self.assertIs(settings["ai"]["hasKey"], True)
        self.assertEqual(settings["ai"]["keyTail"], "7890")
        self.assertFalse(secret in json.dumps(settings), "管理响应包含明文密钥")
        self.assertFalse(noticehub_sidecar._settings_path(self.data_dir).exists())

    def test_manual_key_save_requires_provider_and_endpoint_binding(self) -> None:
        with self.assertRaises(ValueError):
            ai_settings.save_api_key(self.data_dir, {"apiKey": "sk-unbound-0000"})
        self.assertFalse(ai_settings.secret_path(self.data_dir).exists())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI 往返仅在 Windows 验证")
    def test_windows_dpapi_roundtrip_and_ciphertext_is_not_plaintext(self) -> None:
        secret = "sk-dpapi-roundtrip-1234"
        repository = DpapiSecretRepository(self.root / "dpapi" / "key.json")
        state = repository.save(
            secret,
            provider="aliyun_bailian",
            endpoint="https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        )
        self.assertIs(state["hasKey"], True)
        self.assertEqual(state["keyTail"], "1234")
        self.assertTrue(repository.read() == secret, "DPAPI 往返不一致")
        raw = repository.path.read_text(encoding="utf-8")
        self.assertFalse(secret in raw, "DPAPI 文件包含明文")
        payload = json.loads(raw)
        self.assertEqual(payload["algorithm"], "windows-dpapi")
        self.assertEqual(payload["schemaVersion"], 1)

    def test_non_windows_refuses_to_save_cloud_key_without_plaintext_fallback(self) -> None:
        repository = DpapiSecretRepository(self.root / "unsupported" / "key.json")
        with patch("secret_repository.os.name", "posix"):
            with self.assertRaises(DpapiUnavailableError):
                repository.save("sk-should-not-be-written")
        self.assertFalse(repository.path.exists())

    def test_empty_key_store_migrates_legacy_key_without_modifying_env(self) -> None:
        legacy = self.legacy(
            "# keep this line\n"
            "NOTICEHUB_LLM_API_KEY=\"sk-legacy-1234567890\"\n"
            "NOTICEHUB_GROUPS=group-a\n"
        )
        before = legacy.env_file.read_bytes()
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertTrue(result["ok"])
        self.assertIs(result["migrated"], True)
        self.assertTrue(
            self.repository.read() == "sk-legacy-1234567890", "旧 Key 未复制"
        )
        state = self.repository.public_state()
        self.assertEqual(state["keyProvider"], "aliyun_bailian")
        self.assertEqual(
            state["keyEndpoint"],
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        )
        self.assertTrue(before == legacy.env_file.read_bytes(), ".env 被修改")

    def test_nonempty_key_store_is_not_overwritten_by_migration(self) -> None:
        legacy = self.legacy("NOTICEHUB_LLM_API_KEY=sk-old-9999\n")
        ai_settings.save_api_key(
            self.data_dir,
            {
                "apiKey": "sk-new-1234",
                "provider": "deepseek",
                "endpoint": "https://api.deepseek.com/chat/completions",
            },
        )
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertTrue(result["ok"])
        self.assertIs(result["migrated"], False)
        self.assertEqual(result["reason"], "already_configured")
        self.assertTrue(self.repository.read() == "sk-new-1234", "新 Key 被旧 Key 覆盖")

    def test_migration_binds_key_to_legacy_endpoint(self) -> None:
        legacy = self.legacy(
            "NOTICEHUB_LLM_API_KEY=sk-custom-1111\n"
            "NOTICEHUB_LLM_ENDPOINT=https://llm.example/v1/chat/completions\n"
        )
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertTrue(result["migrated"])
        state = self.repository.public_state()
        self.assertEqual(state["keyProvider"], "custom")
        self.assertEqual(
            state["keyEndpoint"], "https://llm.example/v1/chat/completions"
        )

    def test_migration_rejects_legacy_endpoint_with_embedded_credentials(self) -> None:
        legacy = self.legacy(
            "NOTICEHUB_LLM_API_KEY=sk-legacy-1111\n"
            "NOTICEHUB_LLM_ENDPOINT=https://user:password@llm.example/v1/chat/completions\n"
        )
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "invalid_legacy_endpoint")
        self.assertFalse(ai_settings.secret_path(self.data_dir).exists())

    def test_stored_key_is_never_sent_to_a_different_endpoint(self) -> None:
        secret = "sk-bound-2468"
        ai_settings.save_api_key(
            self.data_dir,
            {
                "apiKey": secret,
                "provider": "deepseek",
                "endpoint": "https://api.deepseek.com/chat/completions",
            },
        )
        settings = noticehub_sidecar.management_settings(None, self.data_dir)
        settings["ai_endpoint"] = "https://other.example/v1/chat/completions"
        with patch("urllib.request.urlopen") as urlopen:
            result = ai_settings.test_ai_connection(self.data_dir, settings)
        self.assertIs(result["ok"], False)
        self.assertIn("绑定其他端点", result["error"])
        self.assertFalse(urlopen.called, "跨端点时不应发起请求")

        settings["ai_endpoint"] = "https://api.deepseek.com/chat/completions"
        captured = {}

        def fake_urlopen(request, timeout):
            captured["request"] = request
            return FakeResponse(
                {"choices": [{"message": {"content": "已连通"}}]}
            )

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = ai_settings.test_ai_connection(self.data_dir, settings)
        self.assertTrue(result["ok"])
        self.assertTrue(
            captured["request"].get_header("Authorization") == f"Bearer {secret}",
            "同端点未使用已保存密钥",
        )

    def test_unbound_legacy_key_store_requires_rebinding(self) -> None:
        self.repository.save("sk-unbound-1357")
        result = ai_settings.test_ai_connection(
            self.data_dir,
            noticehub_sidecar.management_settings(None, self.data_dir),
        )
        self.assertIs(result["ok"], False)
        self.assertIn("绑定其他端点", result["error"])

    def test_endpoint_check_and_decrypt_use_one_key_store_snapshot(self) -> None:
        def payload(secret: str, endpoint: str) -> dict:
            return {
                "schemaVersion": 1,
                "algorithm": "windows-dpapi",
                "ciphertext": base64.b64encode(
                    b"fake-cipher:" + secret.encode("utf-8")
                ).decode("ascii"),
                "keyTail": secret[-4:],
                "provider": "custom",
                "endpoint": endpoint,
            }

        snapshots = iter(
            [
                payload("old", "https://a.example/v1/chat/completions"),
                payload("new", "https://b.example/v1/chat/completions"),
            ]
        )
        with patch.object(
            self.repository, "_read_payload", side_effect=lambda: next(snapshots)
        ) as read_payload:
            result = self.repository.read_for_endpoint(
                "https://a.example/v1/chat/completions"
            )
        self.assertTrue(result == "old", "没有使用校验时的同一份密钥快照")
        self.assertEqual(read_payload.call_count, 1)

    def test_manual_save_wins_over_concurrent_migration(self) -> None:
        legacy = self.legacy("NOTICEHUB_LLM_API_KEY=sk-old-9999\n")
        migration_checked_empty = threading.Event()
        release_migration = threading.Event()
        manual_started = threading.Event()
        manual_save_entered = threading.Event()
        manual_save_done = threading.Event()
        original_read = ai_settings._read_legacy_llm_config
        original_save = self.repository.save
        outcomes: dict[str, object] = {}

        def signaled_save(secret, **kwargs):
            if secret == "sk-new-1234":
                manual_save_entered.set()
            state = original_save(secret, **kwargs)
            if secret == "sk-new-1234":
                manual_save_done.set()
            return state

        def delayed_read(env_file):
            migration_checked_empty.set()
            if not release_migration.wait(2):
                raise AssertionError("迁移测试超时")
            return original_read(env_file)

        def run_migration() -> None:
            try:
                outcomes["migration"] = ai_settings.migrate_legacy_llm_key(
                    self.data_dir, legacy
                )
            except Exception as error:  # noqa: BLE001 - 线程结果回主断言
                outcomes["migration_error"] = type(error).__name__

        def run_manual() -> None:
            manual_started.set()
            try:
                outcomes["manual"] = ai_settings.save_api_key(
                    self.data_dir,
                    {
                        "apiKey": "sk-new-1234",
                        "provider": "deepseek",
                        "endpoint": "https://api.deepseek.com/chat/completions",
                    },
                )
            except Exception as error:  # noqa: BLE001 - 线程结果回主断言
                outcomes["manual_error"] = type(error).__name__

        with (
            patch(
                "ai_settings._read_legacy_llm_config", side_effect=delayed_read
            ),
            patch.object(self.repository, "save", side_effect=signaled_save),
        ):
            migration_thread = threading.Thread(target=run_migration)
            manual_thread = threading.Thread(target=run_manual)
            migration_thread.start()
            self.assertTrue(migration_checked_empty.wait(2))
            manual_thread.start()
            self.assertTrue(manual_started.wait(2))
            if manual_save_entered.wait(0.1):
                # 旧实现会在迁移暂停时完成手动保存，随后被旧 Key 覆盖。
                self.assertTrue(manual_save_done.wait(1))
            release_migration.set()
            migration_thread.join(2)
            manual_thread.join(2)

        self.assertFalse(migration_thread.is_alive())
        self.assertFalse(manual_thread.is_alive())
        self.assertNotIn("migration_error", outcomes)
        self.assertNotIn("manual_error", outcomes)
        self.assertTrue(
            self.repository.read() == "sk-new-1234",
            "并发迁移覆盖了用户刚保存的新 Key",
        )

    def test_legacy_key_priority_matches_runtime_settings(self) -> None:
        legacy = self.legacy(
            "NOTICEHUB_LLM_API_KEY=\n"
            "QQ_DIGEST_LLM_API_KEY=sk-qq-2222\n"
            "DASHSCOPE_API_KEY=sk-dashscope-3333\n"
        )
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertTrue(result["migrated"])
        self.assertTrue(
            self.repository.read() == "sk-dashscope-3333",
            "新名为空时没有按运行时规则回退 DASHSCOPE_API_KEY",
        )

        second = DpapiSecretRepository(
            self.root / "second" / "key.json", cipher=FakeCipher()
        )
        legacy = self.legacy(
            "QQ_DIGEST_LLM_API_KEY=sk-qq-2222\n"
            "DASHSCOPE_API_KEY=sk-dashscope-3333\n"
        )
        with patch("ai_settings.secret_repository", return_value=second):
            result = ai_settings.migrate_legacy_llm_key(self.root / "second", legacy)
        self.assertTrue(result["migrated"])
        self.assertTrue(second.read() == "sk-qq-2222", "旧名字段优先级不正确")

        third = DpapiSecretRepository(
            self.root / "third" / "key.json", cipher=FakeCipher()
        )
        legacy = self.legacy(
            "NOTICEHUB_LLM_API_KEY=sk-new-4444\n"
            "QQ_DIGEST_LLM_API_KEY=sk-qq-2222\n"
            "DASHSCOPE_API_KEY=sk-dashscope-3333\n"
        )
        with patch("ai_settings.secret_repository", return_value=third):
            result = ai_settings.migrate_legacy_llm_key(self.root / "third", legacy)
        self.assertTrue(result["migrated"])
        self.assertTrue(third.read() == "sk-new-4444", "新字段优先级不正确")

    def test_corrupt_key_store_is_not_treated_as_empty_or_overwritten(self) -> None:
        path = ai_settings.secret_path(self.data_dir)
        path.parent.mkdir(parents=True)
        path.write_text("not-json", encoding="utf-8")
        legacy = self.legacy("NOTICEHUB_LLM_API_KEY=sk-old-9999\n")
        result = ai_settings.migrate_legacy_llm_key(self.data_dir, legacy)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["reason"], "secret_store_error")
        self.assertEqual(path.read_text(encoding="utf-8"), "not-json")

    def test_connection_test_sends_only_fixed_prompt_and_never_returns_key(self) -> None:
        secret = "sk-connection-5678"
        captured = {}

        def fake_urlopen(request, timeout):
            captured["request"] = request
            captured["timeout"] = timeout
            return FakeResponse(
                {"choices": [{"message": {"content": "已连通"}}]}
            )

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = ai_settings.test_ai_connection(
                self.data_dir,
                noticehub_sidecar.management_settings(None, self.data_dir),
                {"apiKey": secret, "ai_timeout": 7},
            )
        self.assertTrue(result["ok"])
        request = captured["request"]
        self.assertEqual(captured["timeout"], 7)
        self.assertTrue(
            request.get_header("Authorization") == f"Bearer {secret}",
            "认证头不正确",
        )
        body = json.loads(request.data.decode("utf-8"))
        self.assertEqual(
            body["messages"], [{"role": "user", "content": "只回复三个字：已连通"}]
        )
        self.assertEqual(body["max_tokens"], 16)
        self.assertFalse(secret in request.data.decode("utf-8"), "请求体包含密钥")
        self.assertFalse(secret in json.dumps(result), "测试响应包含密钥")

    def test_connection_test_maps_invalid_key_without_echoing_it(self) -> None:
        secret = "sk-invalid-9999"

        def fake_urlopen(_request, timeout):
            raise urllib.error.HTTPError(
                "https://example.com", 401, "Unauthorized", {}, io.BytesIO(b"")
            )

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = ai_settings.test_ai_connection(
                self.data_dir,
                noticehub_sidecar.management_settings(None, self.data_dir),
                {"apiKey": secret},
            )
        self.assertIs(result["ok"], False)
        self.assertIn("API Key", result["error"])
        self.assertFalse(secret in json.dumps(result), "错误响应包含密钥")


if __name__ == "__main__":
    unittest.main()
