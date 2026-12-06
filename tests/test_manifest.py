"""插件清单的对外契约：藤蔓入口与「种下藤蔓」菜单。"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import build

PLUGIN_ROOT = Path(__file__).resolve().parents[1]


class ManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        self.manifest = json.loads((PLUGIN_ROOT / "plugin.json").read_text(encoding="utf-8"))

    def test_vine_is_an_autostarting_edge_window(self) -> None:
        windows = self.manifest["contributes"]["windows"]
        vine = next(window for window in windows if window["id"] == "vine")
        self.assertEqual(vine["role"], "edge")
        self.assertTrue(vine["autostart"])
        self.assertEqual(vine["width"], 480)
        self.assertEqual(vine["ui"], "ui/vine/index.html")
        self.assertTrue((PLUGIN_ROOT / vine["ui"]).is_file())

    def test_menu_plants_the_vine_and_starts_hidden(self) -> None:
        menu = self.manifest["contributes"]["menu"]
        self.assertEqual(menu["label"], "种下藤蔓")
        self.assertEqual(menu["icon"], "ui/icon-vine.png")
        self.assertIs(menu["hidden"], True)
        self.assertEqual(menu["window"], "vine")
        self.assertTrue((PLUGIN_ROOT / menu["icon"]).is_file())

    def test_existing_popup_entry_remains_available_until_final_cleanup(self) -> None:
        windows = self.manifest["contributes"]["windows"]
        self.assertEqual(windows[0]["id"], "popup")
        self.assertEqual(self.manifest["entry"]["ui"], "ui/index.html")

    def test_plugin_version_and_minimum_host_match_the_vine_contract(self) -> None:
        self.assertEqual(self.manifest["version"], "0.12.4")
        self.assertEqual(self.manifest["engines"]["pet"], ">=0.1.1, <0.2.0")
        readme = (PLUGIN_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn(f"当前版本 **{self.manifest['version']}**", readme)

    def test_task_sources_endpoint_is_declared(self) -> None:
        endpoints = {item["id"]: item for item in self.manifest["sidecar"]["endpoints"]}
        self.assertIn("tasks.sources", endpoints)
        self.assertEqual(endpoints["tasks.sources"]["method"], "POST")
        self.assertEqual(endpoints["tasks.sources"]["path"], "/api/tasks/sources")

    def test_important_endpoint_is_declared(self) -> None:
        endpoints = {item["id"]: item for item in self.manifest["sidecar"]["endpoints"]}
        self.assertIn("tasks.important", endpoints)
        self.assertEqual(endpoints["tasks.important"]["method"], "POST")
        self.assertEqual(endpoints["tasks.important"]["path"], "/api/tasks/important")

    def test_ai_settings_endpoints_are_declared(self) -> None:
        endpoints = {item["id"]: item for item in self.manifest["sidecar"]["endpoints"]}
        expected = {
            "ai.get": ("GET", "/api/ai/settings"),
            "ai.save": ("POST", "/api/ai/settings"),
            "ai.key": ("POST", "/api/ai/key"),
            "ai.test": ("POST", "/api/ai/test"),
            "ai.migrate": ("POST", "/api/ai/migrate"),
            "tasks.summary": ("POST", "/api/tasks/summary"),
        }
        for endpoint_id, (method, path) in expected.items():
            with self.subTest(endpoint=endpoint_id):
                self.assertIn(endpoint_id, endpoints)
                self.assertEqual(endpoints[endpoint_id]["method"], method)
                self.assertEqual(endpoints[endpoint_id]["path"], path)
        self.assertLessEqual(endpoints["tasks.summary"]["timeoutMs"], 25000)

    def test_package_contains_vine_and_ai_code_but_not_tests(self) -> None:
        files = {path.as_posix() for path in build.package_files()}
        self.assertIn("ui/vine/index.html", files)
        self.assertIn("ui/vine/vine.js", files)
        self.assertIn("ui/vine/logic.js", files)
        self.assertIn("ui/vine/settings.js", files)
        self.assertIn("ui/icon-vine.png", files)
        self.assertIn("ui/assets/vine/leaf-slim.webp", files)
        self.assertIn("ui/todo-shared.js", files)
        self.assertIn("ui/management/ai-settings.js", files)
        self.assertIn("bin/ai_settings.py", files)
        self.assertIn("bin/secret_repository.py", files)
        self.assertIn("runtime/noticehub/platform/llm_presets.py", files)
        self.assertIn("runtime/noticehub/platform/task_display_summary.py", files)
        self.assertIn("runtime/noticehub/application/task_sources.py", files)
        self.assertIn("bin/ai_summary.py", files)
        self.assertIn("bin/todo_flags.py", files)
        self.assertIn("ui/vine/ai-summary.js", files)
        self.assertFalse(any(path.startswith("tests/") for path in files))


if __name__ == "__main__":
    unittest.main()
