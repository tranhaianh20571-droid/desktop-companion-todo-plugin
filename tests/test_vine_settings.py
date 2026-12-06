"""藤蔓入口偏好：默认值、校验与持久化都只落在临时数据目录。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from tests.support import noticehub_sidecar


class VineSettingsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="todo-vine-settings-")
        self.addCleanup(self.temporary.cleanup)
        self.data_dir = Path(self.temporary.name)

    def settings(self) -> dict:
        return noticehub_sidecar.management_settings(None, self.data_dir)

    def test_vine_preferences_have_expected_defaults(self) -> None:
        settings = self.settings()
        self.assertIs(settings["vine_entry_visible"], True)
        self.assertIs(settings["vine_tip_shown"], False)
        self.assertIs(settings["vine_peek_on_overdue"], False)

    def test_saving_vine_preferences_persists_across_sidecar_instances(self) -> None:
        ok, error, saved = noticehub_sidecar.save_management_settings(
            self.data_dir,
            {
                "vine_entry_visible": False,
                "vine_tip_shown": True,
                "vine_peek_on_overdue": True,
            },
        )

        self.assertTrue(ok, error)
        self.assertEqual(
            saved,
            ["vine_entry_visible", "vine_peek_on_overdue", "vine_tip_shown"],
        )
        reloaded = self.settings()
        self.assertIs(reloaded["vine_entry_visible"], False)
        self.assertIs(reloaded["vine_tip_shown"], True)
        self.assertIs(reloaded["vine_peek_on_overdue"], True)

    def test_partial_save_keeps_other_vine_preferences(self) -> None:
        self.assertTrue(
            noticehub_sidecar.save_management_settings(
                self.data_dir, {"vine_tip_shown": True}
            )[0]
        )
        ok, error, _ = noticehub_sidecar.save_management_settings(
            self.data_dir, {"vine_entry_visible": False}
        )

        self.assertTrue(ok, error)
        settings = self.settings()
        self.assertIs(settings["vine_entry_visible"], False)
        self.assertIs(settings["vine_tip_shown"], True)
        self.assertIs(settings["vine_peek_on_overdue"], False)

    def test_vine_preferences_reject_non_boolean_values_without_saving(self) -> None:
        ok, error, saved = noticehub_sidecar.save_management_settings(
            self.data_dir, {"vine_entry_visible": "false"}
        )

        self.assertFalse(ok)
        self.assertIn("vine_entry_visible", error)
        self.assertEqual(saved, [])
        self.assertIs(self.settings()["vine_entry_visible"], True)


if __name__ == "__main__":
    unittest.main()
