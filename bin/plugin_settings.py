"""插件设置文件的共享读写。

侧车与 Collector 都运行在 ``bin/`` 下，因此共用这一层避免包装结构升级后
出现两套解析规则。读取端同时支持当前的 ``schemaVersion/settings`` 包装结构
和旧版扁平结构；写入端统一使用带版本号的包装结构。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Mapping

SETTINGS_SCHEMA_VERSION = 1


def load_overrides(path: Path) -> dict[str, Any]:
    """读取设置覆盖；损坏或结构不支持的文件按空配置处理。"""
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(value, dict):
        return {}
    if "settings" in value or "schemaVersion" in value:
        settings = value.get("settings")
        return dict(settings) if isinstance(settings, dict) else {}
    return dict(value)


def save_overrides(path: Path, overrides: Mapping[str, Any]) -> None:
    """原子写入当前版本的包装结构。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": SETTINGS_SCHEMA_VERSION,
        "settings": dict(overrides),
    }
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    os.replace(temporary, path)
