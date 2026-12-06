"""侧车测试共用的夹具。

每个用例都在系统临时目录里现造一份「已迁移」的插件数据目录，侧车只读写这一份，
绝不碰本机真实的 active 数据目录，也不会去找旧群务台安装。
"""

from __future__ import annotations

import datetime as dt
import json
import shutil
import sys
import tempfile
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
BIN_DIR = PLUGIN_ROOT / "bin"

# 宿主把侧车当脚本启动，bin/ 里的模块彼此按裸名引用；测试照同样方式导入。
if str(BIN_DIR) not in sys.path:
    sys.path.insert(0, str(BIN_DIR))

import migration  # noqa: E402
import noticehub_sidecar  # noqa: E402
from noticehub.infrastructure.sqlite.store import Store  # noqa: E402
from noticehub.platform.timeutil import iso, now_local  # noqa: E402

RUN_ID = "test-run"


class TempPluginData:
    """一份临时插件数据目录：迁移指针指向其中的 active 数据目录。"""

    def __init__(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="todo-plugin-tests-"))
        self.active = (
            self.root
            / migration.MIGRATION_DIR
            / migration.RUNS_DIR
            / RUN_ID
            / migration.ACTIVE
            / "data"
        )
        self.active.mkdir(parents=True)
        # 与迁移完成后的 current.json 相同：applied 为真、active 指向 active 副本。
        (self.root / migration.MIGRATION_DIR / migration.CURRENT_NAME).write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "runId": RUN_ID,
                    "active": migration.ACTIVE,
                    "applied": True,
                }
            ),
            encoding="utf-8",
        )
        self.db = Store(self.active / "digest.sqlite3")

    def sidecar(self):
        """一个没有任何内存缓存的 SnapshotStore（弹层 RPC 背后就是它）。"""
        # legacy 传 None：不探测、不读取旧群务台安装。
        return noticehub_sidecar.SnapshotStore(self.root, None)

    def add_task(self, summary: str, *, days: float | None = None, status: str = "open") -> int:
        """直接往 active 库写一条待办，截止时间在 `days` 天后（None 表示没有截止）。"""
        deadline = "" if days is None else iso(now_local() + dt.timedelta(days=days))
        task_id = self.db.upsert_task(
            task_key=f"test:{summary}",
            summary=summary,
            deadline=deadline,
            source="dingtalk",
            status=status,
            confidence=0.9,
        )
        if not task_id:
            raise AssertionError(f"待办没有写入：{summary}")
        return int(task_id)

    def cleanup(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)
