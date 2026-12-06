#!/usr/bin/env python3
"""P4a-real-1：读取本机群务台真实数据的只读 sidecar。

边界：
- 只读打开旧库，用 SQLite backup API 生成插件数据目录内的快照；
- 不调用旧服务 HTTP、不读取 web token、不写入旧库或旧媒体目录；
- 只暴露看板/快照/迁移计划四个只读端点，不提供任何写操作；
- 插件包内不含用户数据；runtime/noticehub 是构建时复制的程序代码。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sqlite3
import sys
import urllib.error
import urllib.request
import webbrowser
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

MODE = "p4a-real-1"
SNAPSHOT_TTL_SECONDS = 3.0
FAILURE_BACKOFF_SECONDS = 5.0
SNAPSHOT_NAME = "readonly-snapshot"

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
RUNTIME_ROOT = PLUGIN_ROOT / "runtime"
VENDOR_ROOT = RUNTIME_ROOT / "_vendor"
MANAGEMENT_WEB_ROOT = RUNTIME_ROOT / "noticehub" / "web" / "web_static"
if VENDOR_ROOT.is_dir() and str(VENDOR_ROOT) not in sys.path:
    sys.path.insert(0, str(VENDOR_ROOT))
if str(RUNTIME_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNTIME_ROOT))
# 开发期可指向 notice-hub-source；正式包优先使用 runtime/noticehub。
DEV_ROOT = os.environ.get("NOTICEHUB_ROOT", "").strip()
if DEV_ROOT and Path(DEV_ROOT).is_dir():
    sys.path.insert(0, DEV_ROOT)

from noticehub.application.task_source_view import enrich_board, read_media as read_task_media  # noqa: E402
from noticehub.application.task_sources import read_task_sources  # noqa: E402
from noticehub.application.tasks import apply_task_action, list_task_board  # noqa: E402
from noticehub.domain.time import parse_iso  # noqa: E402
from noticehub.infrastructure.sqlite.store import Store  # noqa: E402
from noticehub.platform.config import parse_aliases, split_list  # noqa: E402
from noticehub.platform.timeutil import iso, now_local  # noqa: E402

try:
    from noticehub.platform.version import APP_VERSION  # noqa: E402
except Exception:  # noqa: BLE001 - 版本信息只用于展示
    APP_VERSION = ""

import ai_settings  # noqa: E402
import ai_summary  # noqa: E402
from legacy_io import backup_database, copy_media, env_value, find_legacy, read_env_file  # noqa: E402
from plugin_settings import load_overrides as load_plugin_overrides  # noqa: E402
from plugin_settings import save_overrides as save_plugin_overrides  # noqa: E402
import migration  # noqa: E402
from secret_repository import SecretRepositoryError  # noqa: E402
import todo_flags  # noqa: E402
import todo_order  # noqa: E402

MODE = "p4a-real-3"

# 重要待办的完成/删除必须带上精确短语；服务端判定，UI 勾选不能替代。
IMPORTANT_CONFIRMATIONS = {
    "done": "我确认完成",
    "delete": "我确认删除",
}


class ConfirmationRequired(ValueError):
    """重要待办缺少确认短语。HTTP 层据此返回 409 与可展示的确认要求。"""

    def __init__(self, expected: str, message: str) -> None:
        super().__init__(message)
        self.expected = expected
        self.payload = {
            "ok": False,
            "confirmationRequired": True,
            "expectedConfirmation": expected,
            "error": message,
        }

SOURCE_LABELS = {
    "dingtalk": "钉钉",
    "wechat": "微信",
    "qq": "QQ",
    "chaoxing": "学习通",
    "manual": "手动",
    "system": "系统",
}

TASK_DETAILS_MAX_LENGTH = 5000
_DETAILS_MISSING = object()


class SnapshotError(RuntimeError):
    pass


def normalize_details(value: object, *, strict: bool = True) -> list[str]:
    """把 RPC/数据库里的 Details 规范为字符串列表，不改动元素内部换行。"""
    if value is _DETAILS_MISSING:
        return []
    if value is None:
        if strict:
            raise ValueError("details 必须是文本数组")
        return []
    if isinstance(value, str):
        values = [value]
    elif isinstance(value, (list, tuple)):
        values = list(value)
    else:
        if strict:
            raise ValueError("details 必须是文本数组")
        return []
    details: list[str] = []
    for item in values:
        if not isinstance(item, str):
            if strict:
                raise ValueError("details 必须是文本数组")
            continue
        if item != "":
            details.append(item)
    if strict and len("\n".join(details)) > TASK_DETAILS_MAX_LENGTH:
        raise ValueError("详细信息请控制在 5000 字以内")
    return details


def load_board(snapshot_dir: Path, legacy: SimpleNamespace) -> dict:
    env = legacy.env if legacy is not None and getattr(legacy, "env", None) else {}
    settings = SimpleNamespace(
        group_aliases=parse_aliases(env_value(env, "GROUP_ALIASES")),
        wechat_group_aliases=parse_aliases(env_value(env, "WECHAT_GROUP_ALIASES")),
    )
    store = Store(snapshot_dir / "digest.sqlite3")
    board = list_task_board(store, settings, now=now_local())
    # Upstream `pinned` is every pinned row, finished ones included. A pinned
    # task that was completed/dismissed must not re-enter the popup's active
    # list: it would show as open again and never match the reorder set.
    board["pinned"] = [
        task
        for task in board.get("pinned") or []
        if str(task.get("status") or "open") in {"open", "candidate"}
    ]
    enrich_board(board, store, snapshot_dir)
    return board


def source_label(task: dict) -> str:
    key = str(task.get("source") or "")
    base = SOURCE_LABELS.get(key, key or "群务台")
    groups = [str(item) for item in (task.get("groups") or []) if str(item).strip()]
    if groups:
        return f"{base} · {groups[0]}"
    return base


def normalize_task(task: dict, group: str, important: bool = False) -> dict:
    summary = " ".join(str(task.get("summary") or "").split())
    status = str(task.get("status") or "open")
    if task.get("done"):
        state = "done"
    elif status == "candidate":
        state = "candidate"
    else:
        state = "open"
    groups = [str(item) for item in (task.get("groups") or []) if str(item).strip()]
    confidence = task.get("confidence")
    try:
        confidence = float(confidence) if confidence is not None else None
    except (TypeError, ValueError):
        confidence = None
    return {
        "id": int(task.get("id") or 0),
        "title": summary,
        "source": source_label(task),
        "sourceKey": str(task.get("source") or ""),
        "deadline": str(task.get("deadline_text") or task.get("deadline") or ""),
        "deadlineRaw": str(task.get("deadline") or ""),
        "status": state,
        "overdue": bool(task.get("overdue")),
        "urgent": bool(task.get("effective_urgent")),
        "pinned": bool(task.get("pinned")),
        # 重要标记是插件自有表里的派生状态；只读快照没有这张表时恒为 false。
        "important": bool(important),
        "groups": groups[:3],
        "group": group,
        "media": len(task.get("source_media") or []),
        "origin": bool(task.get("source_blocks") or task.get("source_media")),
        "confidence": confidence,
        "details": normalize_details(task.get("details"), strict=False),
        # 手动 Action 可达 500 字；看板若截断，藤蔓回退编辑会把原文永久缩短。
        "action": " ".join(str(task.get("action") or "").split()),
        "manual": str(task.get("source") or "") == "manual",
    }


def sort_by_order(tasks: list[dict], order: dict[int, int]) -> list[dict]:
    """Ranked tasks first by rank; unranked tasks keep their existing order."""
    indexed = list(enumerate(tasks))
    indexed.sort(
        key=lambda pair: (
            0 if order.get(int(pair[1].get("id") or 0)) is not None else 1,
            order.get(int(pair[1].get("id") or 0), 0),
            pair[0],
        )
    )
    return [task for _, task in indexed]


def active_task_ids(board: dict) -> list[int]:
    """Active task ids in board display order, deduplicated across groups."""
    ids: list[int] = []
    seen: set[int] = set()
    for key in ("candidates", "today", "week", "later", "pinned"):
        for task in board.get(key) or []:
            task_id = int(task.get("id") or 0)
            if task_id > 0 and task_id not in seen:
                seen.add(task_id)
                ids.append(task_id)
    return ids


def pinned_task_ids(board: dict) -> set[int]:
    """Ids of the pinned tasks that are still active (candidate/open)."""
    return {
        int(task.get("id") or 0)
        for key in ("candidates", "today", "week", "later", "pinned")
        for task in board.get(key) or []
        if todo_order.is_pinned(task)
    } - {0}


def apply_order_to_raw(board: dict, order: dict[int, int]) -> dict:
    for key in ("candidates", "today", "week", "later", "pinned"):
        board[key] = sort_by_order(list(board.get(key) or []), order)
    return board


def normalize_board(
    board: dict,
    meta: dict,
    order: dict[int, int] | None = None,
    flags: dict[int, bool] | None = None,
) -> dict:
    order = order or {}
    flags = flags or {}
    keys = ("candidates", "today", "week", "later", "done", "pinned")
    groups = {
        key: [
            normalize_task(task, key, flags.get(int(task.get("id") or 0), False))
            for task in (board.get(key) or [])
            if int(task.get("id") or 0) > 0
        ]
        for key in keys
    }
    for key in ("candidates", "today", "week", "later", "pinned"):
        groups[key] = sort_by_order(groups[key], order)
    active: list[dict] = []
    seen: set[int] = set()
    for key in ("candidates", "today", "week", "later", "pinned"):
        for task in groups[key]:
            if task["id"] in seen:
                continue
            seen.add(task["id"])
            active.append(task)
    active = sort_by_order(active, order)
    done = [task for task in groups["done"] if task["id"] not in seen]
    # 置顶固定在最前：置顶的在前、其余在后，两边各自保持上面算出的先后。
    # 已完成的不算置顶（见 todo_order.is_pinned），所以仍然排在 tasks 末尾。
    flattened = todo_order.pinned_first(active + done)
    stats = board.get("stats") or {}
    return {
        "ok": True,
        "readOnly": bool(meta.get("readOnly", True)),
        "writable": not bool(meta.get("readOnly", True)),
        "mode": MODE,
        "capabilities": {"taskDetails": True, "taskSources": True, "aiSummary": True},
        "source": {
            "kind": str(meta.get("sourceKind") or "noticehub-snapshot"),
            "label": str(meta.get("sourceLabel") or "本机群务台 · 只读快照"),
            "snapshotAt": meta.get("snapshotAt") or "",
            "stale": bool(meta.get("stale")),
            "staleReason": meta.get("staleReason") or "",
            "appVersion": meta.get("appVersion") or "",
        },
        "headline": str(board.get("headline") or ""),
        "subline": str(board.get("subline") or ""),
        "progress": int(board.get("progress") or 0),
        "stats": {
            "total": int(stats.get("total") or 0),
            "candidate": int(stats.get("candidate") or 0),
            "open": int(stats.get("open") or 0),
            "done": int(stats.get("done") or 0),
            "dismissed": int(stats.get("dismissed") or 0),
            "expired": int(stats.get("expired") or 0),
            "overdue": int(stats.get("overdue") or 0),
        },
        "groups": groups,
        "tasks": flattened,
    }


QQ_SETUP_LOCK = threading.Lock()
QQ_SETUP_STATE: dict = {
    "running": False,
    "stage": "idle",
    "note": "",
    "downloaded_bytes": 0,
    "total_bytes": 0,
    "result": None,
    "error": "",
    "sha256": "",
}


def _napcat_plugin_settings(data_dir: Path, legacy: SimpleNamespace | None):
    from dataclasses import replace
    from noticehub.platform.config import Settings
    from noticehub.qq import napcat_admin

    base = Settings.from_env(env_file=legacy.env_file if legacy is not None else None)
    if napcat_admin.find_roots():
        return base
    return replace(
        base,
        data_dir=data_dir,
        napcat_qr_path=data_dir / "cache" / "qrcode.png",
    )


def _qq_setup_progress(fields: dict) -> None:
    with QQ_SETUP_LOCK:
        stage = str(fields.get("stage") or QQ_SETUP_STATE.get("stage") or "working")
        QQ_SETUP_STATE["stage"] = stage
        if fields.get("downloaded_bytes") is not None:
            QQ_SETUP_STATE["downloaded_bytes"] = int(fields.get("downloaded_bytes") or 0)
        if fields.get("total_bytes") is not None:
            QQ_SETUP_STATE["total_bytes"] = int(fields.get("total_bytes") or 0)
        if fields.get("extracted") is not None:
            QQ_SETUP_STATE["note"] = f"解压 {fields.get('extracted')}/{fields.get('entries') or '—'}"
        elif fields.get("downloaded_bytes") is not None:
            got = int(fields.get("downloaded_bytes") or 0)
            total = int(fields.get("total_bytes") or 0)
            QQ_SETUP_STATE["note"] = f"下载 {got // 1024 // 1024} MB" + (f" / {total // 1024 // 1024} MB" if total else "")


def _qq_setup_worker(data_dir: Path, legacy: SimpleNamespace | None, accept_sha256: str) -> None:
    try:
        from noticehub.qq import napcat_admin

        settings = _napcat_plugin_settings(data_dir, legacy)
        result = napcat_admin.auto_setup(
            settings,
            accept_sha256=accept_sha256,
            on_progress=_qq_setup_progress,
        )
        with QQ_SETUP_LOCK:
            QQ_SETUP_STATE.update(
                running=False,
                stage="complete" if result.get("ok") else "error",
                note="NapCat 已启动，等待扫码" if result.get("ok") else str(result.get("error") or "安装失败")[:300],
                result=result,
                error="" if result.get("ok") else str(result.get("error") or "安装失败")[:300],
                sha256=str(result.get("expected_sha256") or result.get("sha256") or ""),
            )
    except Exception as error:  # noqa: BLE001
        with QQ_SETUP_LOCK:
            QQ_SETUP_STATE.update(running=False, stage="error", note=str(error)[:300], error=str(error)[:300])


def _local_napcat_groups(legacy: SimpleNamespace | None) -> list[dict]:
    """Best-effort local NapCat group list; never exposes the token."""
    env = legacy.env if legacy is not None and getattr(legacy, "env", None) else {}
    base = env_value(env, "NAPCAT_API_URL", "http://127.0.0.1:3001").strip().rstrip("/")
    token = (env_value(env, "NAPCAT_API_TOKEN").strip() or env_value(env, "ONEBOT_TOKEN").strip())
    try:
        parsed = urlparse(base)
    except ValueError:
        return []
    if parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        return []
    body = json.dumps({}).encode("utf-8")
    request = urllib.request.Request(
        base + "/get_group_list",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}" if token else "",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=2) as response:
            raw = response.read(2 * 1024 * 1024)
        payload = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError, urllib.error.URLError):
        return []
    if not isinstance(payload, dict) or (payload.get("status") not in (None, "ok") and payload.get("retcode") not in (None, 0)):
        return []
    data = payload.get("data")
    if not isinstance(data, list):
        return []
    result = []
    for item in data:
        if not isinstance(item, dict):
            continue
        group_id = str(item.get("group_id") or "").strip()
        if not group_id:
            continue
        result.append({
            "group_id": group_id,
            "name": str(item.get("group_name") or group_id),
            "member_count": int(item.get("member_count") or 0),
        })
    return result


class SnapshotStore:
    def __init__(self, data_dir: Path, legacy: SimpleNamespace | None) -> None:
        self.data_dir = data_dir
        self.legacy = legacy
        self.snapshot_dir = data_dir / SNAPSHOT_NAME
        self.lock = threading.RLock()
        self.meta: dict | None = self.read_meta()
        self.error = ""
        self.built_at = 0.0
        self.failed_at = 0.0
        self.log_lock = threading.Lock()
        self.log_file = ""
        self.summary_requests = ai_summary.SummaryRequestCoordinator()

    def set_log(self, path: str) -> None:
        self.log_file = path

    def log(self, message: str) -> None:
        if not self.log_file:
            return
        line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} pid={os.getpid()} {message}\n"
        try:
            with self.log_lock, open(self.log_file, "a", encoding="utf-8") as handle:
                handle.write(line)
        except OSError:
            pass

    def read_meta(self) -> dict | None:
        path = self.snapshot_dir / "snapshot.json"
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    def source(self) -> tuple[Path, str, str, SimpleNamespace]:
        """Resolve the current read source and its display label."""
        active = migration.active_source(self.data_dir)
        if active is not None:
            settings = self.legacy or SimpleNamespace(env={})
            return active, "plugin-active", "插件数据 · 已迁移", settings
        if self.legacy is None:
            raise SnapshotError("未找到旧群务台安装或 data/digest.sqlite3")
        return (
            self.legacy.data_dir,
            "noticehub-legacy",
            "旧群务台 · 只读快照",
            self.legacy,
        )

    def build(self) -> dict:
        source_data, source_kind, source_label, board_settings = self.source()
        started = time.time()
        staging = self.data_dir / (SNAPSHOT_NAME + ".new")
        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir(parents=True)
        try:
            backup_database(source_data / "digest.sqlite3", staging / "digest.sqlite3")
            blob_count = copy_media(source_data, staging)
            board = load_board(staging, board_settings)
            stats = board.get("stats") or {}
            meta = {
                "schemaVersion": 1,
                "mode": MODE,
                "readOnly": source_kind != "plugin-active",
                "sourceKind": source_kind,
                "sourceLabel": source_label,
                "snapshotAt": iso(now_local()),
                "appVersion": APP_VERSION,
                "stats": {
                    "total": int(stats.get("total") or 0),
                    "candidate": int(stats.get("candidate") or 0),
                    "open": int(stats.get("open") or 0),
                    "done": int(stats.get("done") or 0),
                    "dismissed": int(stats.get("dismissed") or 0),
                    "expired": int(stats.get("expired") or 0),
                    "overdue": int(stats.get("overdue") or 0),
                },
                "groupCounts": {
                    key: len(board.get(key) or [])
                    for key in ("candidates", "today", "week", "later", "done", "pinned")
                },
                "blobCount": blob_count,
            }
            (staging / "snapshot.json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            if self.snapshot_dir.exists():
                shutil.rmtree(self.snapshot_dir)
            os.replace(staging, self.snapshot_dir)
            self.log(
                f"snapshot rebuilt source={source_kind} "
                f"tasks={meta['stats']['total']} blobs={blob_count} "
                f"elapsed_ms={int((time.time() - started) * 1000)}"
            )
            return meta
        except Exception:
            try:
                shutil.rmtree(staging)
            except OSError:
                pass
            raise

    def ensure(self, force: bool = False) -> dict | None:
        with self.lock:
            now = time.time()
            if self.meta is not None and not force and now - self.built_at < SNAPSHOT_TTL_SECONDS:
                return self.meta
            if not force and self.failed_at and now - self.failed_at < FAILURE_BACKOFF_SECONDS:
                return self.meta
            try:
                self.meta = self.build()
                self.built_at = time.time()
                self.error = ""
                self.failed_at = 0.0
            except Exception as error:  # noqa: BLE001 - 失败要保留旧快照
                self.error = str(error)
                self.failed_at = time.time()
                self.log(f"snapshot failed: {self.error}")
                if self.meta is None:
                    self.meta = self.read_meta()
                if self.meta is not None:
                    self.meta = dict(self.meta)
                    self.meta["stale"] = True
                    self.meta["staleReason"] = self.error
            return self.meta

    def _read_board(self, force: bool = False) -> tuple[dict, dict, dict[int, int], dict[int, bool]]:
        with self.lock:
            meta = self.ensure(force)
            if meta is None:
                raise SnapshotError(self.error or "快照不可用")
            try:
                board = load_board(self.snapshot_dir, self.legacy)
            except Exception as error:  # noqa: BLE001 - 快照被替换时重建一次
                self.log(f"snapshot read failed, rebuilding: {error}")
                meta = self.ensure(force=True)
                if meta is None:
                    raise SnapshotError(str(error)) from error
                board = load_board(self.snapshot_dir, self.legacy)
            order = todo_order.read_order_map(self.snapshot_dir / "digest.sqlite3")
            flags = todo_flags.read_flag_map(self.snapshot_dir / "digest.sqlite3")
            return board, meta, order, flags

    def board(self, force: bool = False) -> dict:
        board, meta, order, flags = self._read_board(force)
        return normalize_board(board, meta, order, flags)

    def raw_board(self, force: bool = False) -> dict:
        board, _meta, order, _flags = self._read_board(force)
        return apply_order_to_raw(board, order)

    def read_media(self, task_id: int, media_id: str):
        with self.lock:
            meta = self.ensure(False)
            if meta is None:
                return None
            store = Store(self.snapshot_dir / "digest.sqlite3")
            return read_task_media(store, self.snapshot_dir, task_id, media_id)

    def detect_groups(self) -> dict:
        """Combine configured groups, task source IDs and local NapCat groups."""
        settings = management_settings(self.legacy, self.data_dir)
        mapping = {
            "qq": "groups",
            "dingtalk": "dingtalk_group_whitelist",
            "wechat": "wechat_group_whitelist",
            "chaoxing": "chaoxing_group_whitelist",
        }
        found: dict[str, dict[str, dict]] = {key: {} for key in mapping}
        for key, setting_key in mapping.items():
            for value in settings.get(setting_key) or []:
                group_id = str(value).strip()
                if group_id:
                    found[key][group_id] = {"id": group_id, "name": "未命名群"}
        # Names cached by the legacy crawler / NapCat and names seen in messages.
        try:
            db = sqlite3.connect(
                f"file:{(self.snapshot_dir / 'digest.sqlite3').as_posix()}?mode=ro",
                uri=True,
            )
            try:
                for row in db.execute("SELECT group_id,name FROM group_names"):
                    group_id = str(row[0] or "").strip()
                    name = str(row[1] or "").strip()
                    if group_id:
                        found["qq"][group_id] = {"id": group_id, "name": name or "未命名群"}
                for row in db.execute(
                    "SELECT source,group_id,MAX(group_name) FROM messages "
                    "WHERE group_id!='' GROUP BY source,group_id"
                ):
                    source = "qq" if str(row[0]) == "qqbot" else str(row[0])
                    group_id = str(row[1] or "").strip()
                    name = str(row[2] or "").strip()
                    if source in mapping and group_id:
                        found[source][group_id] = {"id": group_id, "name": name or "未命名群"}
            finally:
                db.close()
        except sqlite3.Error:
            pass
        for group_id, alias in (settings.get("wechat_group_aliases") or {}).items():
            group_id = str(group_id or "").strip()
            if group_id:
                found["wechat"][group_id] = {
                    "id": group_id,
                    "name": str(alias or "").strip() or "未命名群",
                }
        board = self.raw_board()
        for key in ("candidates", "today", "week", "later", "done", "pinned"):
            for task in board.get(key) or []:
                labels = [str(item) for item in (task.get("groups") or []) if str(item).strip()]
                name = labels[0] if labels else ""
                for group in task.get("source_blocks") or []:
                    if not isinstance(group, dict):
                        continue
                    source_id = str(group.get("source_id") or "")
                    parts = source_id.split(":")
                    source = "qq" if parts[0] == "qqbot" else parts[0]
                    if source not in mapping or len(parts) < 2:
                        continue
                    group_id = parts[1].strip()
                    if group_id:
                        found[source].setdefault(
                            group_id, {"id": group_id, "name": name or group_id}
                        )
        for item in _local_napcat_groups(self.legacy):
            group_id = item["group_id"]
            found["qq"][group_id] = {
                "id": group_id,
                "name": item["name"],
                "memberCount": item["member_count"],
            }
        try:
            from noticehub.receivers.chaoxing_receiver import ChaoxingClient

            source_dir = self.source()[0]
            cookie_path = source_dir / "chaoxing.cookie"
            cookie = cookie_path.read_text(encoding="utf-8").strip() if cookie_path.is_file() else ""
            if cookie:
                for course in ChaoxingClient(cookie, timeout=6).my_courses():
                    course_id = str(course.get("course_id") or "").strip()
                    if course_id:
                        found["chaoxing"][course_id] = {
                            "id": course_id,
                            "name": str(course.get("course_name") or "未命名群"),
                        }
        except Exception:  # noqa: BLE001 - 未登录/无网络时保留已保存列表
            pass
        result = {}
        for key, groups in found.items():
            selected = {str(item) for item in (settings.get(mapping[key]) or [])}
            result[mapping[key]] = sorted(
                (
                    {**item, "selected": item["id"] in selected}
                    for item in groups.values()
                ),
                key=lambda item: (item.get("name") or "", item["id"]),
            )
        return {"ok": True, "groups": result}

    def origin(self, task_id: int) -> dict:
        """Return the current task's ordered source blocks and media metadata.

        Text/cards are already allowlisted by source_blocks; media bytes are
        fetched separately so opening a detail does not load images eagerly.
        """
        board, _meta, _order, _flags = self._read_board(False)
        task = None
        for key in ("candidates", "today", "week", "later", "done", "pinned"):
            for item in board.get(key) or []:
                if int(item.get("id") or 0) == task_id:
                    task = item
                    break
            if task is not None:
                break
        if task is None:
            raise KeyError("task not found")
        blocks = []
        for group in task.get("source_blocks") or []:
            if not isinstance(group, dict):
                continue
            for block in group.get("blocks") or []:
                if not isinstance(block, dict):
                    continue
                kind = block.get("type")
                if kind in ("text", "card"):
                    text = str(block.get("text") or "")
                    if text:
                        blocks.append({"type": kind, "text": text})
                elif kind == "media":
                    order = block.get("order")
                    if type(order) is int and order >= 0:
                        item = {"type": "media", "order": order}
                        media_id = str(block.get("id") or "")
                        if re.fullmatch(r"[0-9a-fA-F]{64}", media_id):
                            item["id"] = media_id
                        blocks.append(item)
        media = []
        for item in task.get("source_media") or []:
            if not isinstance(item, dict):
                continue
            media.append(
                {
                    "id": str(item.get("id") or ""),
                    "kind": str(item.get("kind") or ""),
                    "state": str(item.get("state") or ""),
                    "reason": str(item.get("reason") or ""),
                    "mime": str(item.get("mime") or ""),
                    "size": int(item.get("size") or 0),
                    "order": int(item.get("order") or 0),
                }
            )
        return {"ok": True, "taskId": task_id, "blocks": blocks, "media": media}

    def sources(self, task_id: int) -> dict:
        """按需读取全部可读 Original Source；只读快照与活动库走同一装配入口。"""
        with self.lock:
            meta = self.ensure(False)
            if meta is None:
                raise SnapshotError(self.error or "快照不可用")
            store = Store(self.snapshot_dir / "digest.sqlite3")
            result = read_task_sources(store, task_id, self.snapshot_dir)
            if result is None:
                raise KeyError("task not found")
            result["readOnly"] = bool(meta.get("readOnly", True))
            return result

    def summary(self, task_id: int, force: bool = False) -> dict:
        """返回单条 Task 的 AI 展示总结；只写独立缓存，不修改 Task。"""
        settings = management_settings(self.legacy, self.data_dir)
        return ai_summary.summarize_task(
            self,
            int(task_id),
            settings,
            force=bool(force),
            coordinator=self.summary_requests,
        )

    def info(self, ensure_snapshot: bool = True) -> dict:
        with self.lock:
            meta = self.ensure(False) if ensure_snapshot else (self.meta or self.read_meta())
            source_kind, source_label, source_error = "noticehub-snapshot", "本机群务台 · 只读快照", ""
            try:
                _, source_kind, source_label, _ = self.source()
            except Exception as error:  # noqa: BLE001 - 健康检查要能报出迁移数据缺失
                source_kind, source_label = "unavailable", "迁移数据不可用"
                source_error = str(error)
            source = {
                "kind": str((meta or {}).get("sourceKind") or source_kind),
                "label": str((meta or {}).get("sourceLabel") or source_label),
                "snapshotAt": (meta or {}).get("snapshotAt") or "",
                "stale": bool((meta or {}).get("stale")),
                "appVersion": (meta or {}).get("appVersion") or "",
            }
            return {
                "ok": True,
                "readOnly": True,
                "mode": MODE,
                "source": source,
                "sourceReady": meta is not None and not source_error,
                "stats": (meta or {}).get("stats") or {},
                "groupCounts": (meta or {}).get("groupCounts") or {},
                "blobCount": int((meta or {}).get("blobCount") or 0),
                "lastError": source_error or self.error,
            }

    def _active_db(self) -> Path:
        active = migration.active_source(self.data_dir)
        if active is None:
            raise SnapshotError("迁移未完成，任务仍为只读")
        db = (Path(active) / "digest.sqlite3").resolve()
        try:
            db.relative_to(self.data_dir.resolve())
        except ValueError as error:
            raise SnapshotError("活动数据目录不在插件数据目录内") from error
        if not db.is_file():
            raise SnapshotError("活动数据不可用")
        return db

    @staticmethod
    def _task_from_board(board: dict, task_id: int) -> dict | None:
        for task in board.get("tasks") or []:
            if int(task.get("id") or 0) == int(task_id):
                return task
        return None

    def apply_action(self, task_id: int, action: str, confirm_text: object = None) -> dict:
        db = self._active_db()
        name = str(action or "").strip().lower()
        expected = IMPORTANT_CONFIRMATIONS.get(name)
        with self.lock:
            if expected and todo_flags.is_important(db, int(task_id)):
                if not isinstance(confirm_text, str) or confirm_text != expected:
                    raise ConfirmationRequired(
                        expected,
                        f"这条待办已标记为重要，{name} 前请先输入「{expected}」确认",
                    )
            store = Store(db)
            result = apply_task_action(store, int(task_id), action)
            self.ensure(force=True)
            return result

    def set_important(self, task_id: int, important: bool) -> dict:
        """标记或取消「重要」。只写插件活动库，只读快照永远返回 false。"""
        db = self._active_db()
        with self.lock:
            todo_flags.set_important(db, int(task_id), bool(important))
            self.ensure(force=True)
            board = self.board(False)
            return {
                "ok": True,
                "taskId": int(task_id),
                "important": bool(important),
                "board": board,
            }

    def reorder(self, task_ids: list[int]) -> dict:
        db = self._active_db()
        with self.lock:
            board = self.raw_board(False)
            current = active_task_ids(board)
            requested = [int(task_id) for task_id in task_ids]
            if len(requested) != len(set(requested)):
                raise ValueError("排序列表里有重复任务")
            if any(task_id <= 0 for task_id in requested):
                raise ValueError("任务 ID 无效")
            # The popup keeps its board while the window lives, so tasks can be
            # added or finished elsewhere between load and drop. Rebase instead
            # of rejecting: rank the ids this caller knows about in its order,
            # then append the remaining current tasks in their existing order.
            known = set(current)
            merged = [task_id for task_id in requested if task_id in known]
            seen = set(merged)
            merged.extend(task_id for task_id in current if task_id not in seen)
            # 置顶固定在最前：请求可能把非置顶排在置顶前面，保存前把置顶组整体
            # 提前，两组内部保持请求里的先后。存下的顺序就是用户看到的顺序，
            # 之后取消置顶时待办也留在原处。
            pinned = pinned_task_ids(board)
            merged = (
                [task_id for task_id in merged if task_id in pinned]
                + [task_id for task_id in merged if task_id not in pinned]
            )
            todo_order.write_order(db, merged)
            self.ensure(force=True)
            return self.board(False)

    def create(
        self,
        summary: str,
        deadline: str = "",
        note: str = "",
        request_id: str = "",
        details: object = _DETAILS_MISSING,
    ) -> dict:
        db = self._active_db()
        text = " ".join(str(summary or "").split())
        if not text:
            raise ValueError("请填写待办内容")
        if len(text) > 200:
            raise ValueError("待办内容请控制在 200 字以内")
        details_values = normalize_details(details)
        stamp = ""
        if deadline:
            parsed = parse_iso(str(deadline))
            if parsed is None:
                raise ValueError("截止时间格式不对，请重新选择")
            stamp = iso(parsed)
        note_text = " ".join(str(note or "").split())[:500]
        request_key = str(request_id or "")
        if len(request_key) > 128:
            raise ValueError("requestId 太长")
        key = ""
        if request_key:
            key = "manual:" + hashlib.sha256(request_key.encode("utf-8")).hexdigest()[:16]
        with self.lock:
            store = Store(db)
            existing = None
            if key:
                connection = sqlite3.connect(str(db), timeout=15)
                try:
                    row = connection.execute(
                        "SELECT id FROM tasks WHERE task_key=?", (key,)
                    ).fetchone()
                    if row is not None:
                        existing = int(row[0])
                finally:
                    connection.close()
            if existing is not None:
                self.ensure(force=True)
                board = self.board(False)
                return {
                    "ok": True,
                    "taskId": existing,
                    "duplicate": True,
                    "task": self._task_from_board(board, existing),
                    "board": board,
                }
            if not key:
                key = "manual:" + secrets.token_hex(8)
            task_id = store.upsert_task(
                task_key=key,
                summary=text,
                action=note_text,
                details=details_values,
                deadline=stamp,
                source="manual",
                confidence=1.0,
                classification_reason="插件弹层手动新建",
            )
            if not task_id:
                raise ValueError("待办没有写入")
            # 新待办落在非置顶组的最前，而不是全局最前：排在置顶的后面、其余
            # 有排名的待办前面。存下的顺序就是用户看到的顺序，之后取消置顶时
            # 待办留在原处，不会掉到新建的待办后面。
            todo_order.write_order(
                db, todo_order.order_with_task_behind_pinned(db, int(task_id))
            )
            self.ensure(force=True)
            board = self.board(False)
            return {
                "ok": True,
                "taskId": int(task_id),
                "duplicate": False,
                "task": self._task_from_board(board, int(task_id)),
                "board": board,
            }

    def update(
        self,
        task_id: int,
        summary: str,
        deadline: str = "",
        note: str = "",
        details: object = _DETAILS_MISSING,
    ) -> dict:
        db = self._active_db()
        text = " ".join(str(summary or "").split())
        if not text:
            raise ValueError("请填写待办内容")
        if len(text) > 200:
            raise ValueError("待办内容请控制在 200 字以内")
        details_values = (
            None if details is _DETAILS_MISSING else normalize_details(details)
        )
        stamp = ""
        if deadline:
            parsed = parse_iso(str(deadline))
            if parsed is None:
                raise ValueError("截止时间格式不对，请重新选择")
            stamp = iso(parsed)
        note_text = " ".join(str(note or "").split())[:500]
        with self.lock:
            connection = sqlite3.connect(str(db), timeout=15)
            try:
                connection.execute("PRAGMA foreign_keys=ON")
                connection.execute("BEGIN IMMEDIATE")
                row = connection.execute(
                    "SELECT source FROM tasks WHERE id=?", (int(task_id),)
                ).fetchone()
                if row is None:
                    raise ValueError("待办不存在")
                if str(row[0] or "") != "manual":
                    raise ValueError("只能编辑自己创建的待办")
                assignments = "summary=?, action=?, deadline=?, updated_at=?"
                parameters = [text, note_text, stamp, iso(now_local())]
                if details_values is not None:
                    assignments += ", details=?"
                    parameters.append(
                        json.dumps(details_values, ensure_ascii=False)
                    )
                connection.execute(
                    f"UPDATE tasks SET {assignments} WHERE id=? AND source='manual'",
                    (*parameters, int(task_id)),
                )
                connection.commit()
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()
            self.ensure(force=True)
            board = self.board(False)
            return {
                "ok": True,
                "taskId": int(task_id),
                "task": self._task_from_board(board, int(task_id)),
                "board": board,
            }

    def set_pin(self, task_id: int, pinned: bool) -> dict:
        db = self._active_db()
        with self.lock:
            store = Store(db)
            result = store.set_task_pinned(int(task_id), bool(pinned))
            if not result.get("ok"):
                raise ValueError(str(result.get("error") or "置顶失败"))
            self.ensure(force=True)
            board = self.board(False)
            return {
                "ok": True,
                "taskId": int(task_id),
                "task": self._task_from_board(board, int(task_id)),
                "board": board,
            }

    def migration_preflight(self) -> dict:
        return migration.preflight(self.legacy, self.data_dir, APP_VERSION)

    def migration_status(self) -> dict:
        return migration.status(self.data_dir)

    def migration_run(self) -> dict:
        return migration.run_dry_run(self.legacy, self.data_dir, APP_VERSION)

    def migration_apply(self, confirm: str) -> dict:
        return migration.apply(
            self.legacy, self.data_dir, APP_VERSION, confirm=confirm
        )

    def migration_rollback(self) -> dict:
        return migration.rollback(self.data_dir, APP_VERSION)


def task_action_response(
    store: "SnapshotStore",
    task_id: int,
    action: str,
    confirm_text: object = None,
) -> tuple[int, dict]:
    """`tasks.action` 的服务端判定：返回 (HTTP 状态码, JSON 响应体)。

    重要待办的完成/删除缺少确认短语时返回 409，并带上 `confirmationRequired`
    与 `expectedConfirmation`；普通待办不受影响。
    """
    try:
        result = store.apply_action(task_id, action, confirm_text)
        board = store.board(False)
    except ConfirmationRequired as error:
        store.log(f"task action id={task_id} action={action} confirmation required")
        return 409, dict(error.payload)
    except ValueError as error:
        return 400, {"ok": False, "error": str(error)}
    except SnapshotError as error:
        return 409, {"ok": False, "readOnly": True, "error": str(error)}
    except sqlite3.OperationalError as error:
        return 503, {"ok": False, "error": str(error)}
    except Exception as error:  # noqa: BLE001
        store.log(f"task action failed id={task_id} action={action}: {error}")
        return 500, {"ok": False, "error": str(error)}
    store.log(f"task action id={task_id} action={action} changed={result.get('ok')}")
    status = 200 if result.get("ok") else 409
    return status, {"ok": bool(result.get("ok")), "result": result, "board": board}


def task_important_response(
    store: "SnapshotStore",
    task_id: int,
    important: bool,
) -> tuple[int, dict]:
    """`tasks.important` 的服务端判定：返回 (HTTP 状态码, JSON 响应体)。"""
    try:
        result = store.set_important(task_id, important)
    except ValueError as error:
        return 400, {"ok": False, "error": str(error)}
    except SnapshotError as error:
        return 409, {"ok": False, "readOnly": True, "error": str(error)}
    except sqlite3.OperationalError as error:
        return 503, {"ok": False, "error": str(error)}
    except Exception as error:  # noqa: BLE001
        store.log(f"important failed id={task_id}: {error}")
        return 500, {"ok": False, "error": str(error)}
    store.log(f"important task={task_id} important={bool(important)}")
    return 200, result


class CollectorManager:
    """Own the headless collector only while the plugin is the active source."""

    def __init__(self, data_dir: Path, legacy: SimpleNamespace | None, log_file: str) -> None:
        self.data_dir = data_dir
        self.legacy = legacy
        self.log_file = log_file
        self.collector = None
        self.error = ""
        self.lock = threading.Lock()

    def _log_dir(self) -> Path:
        base = Path(self.log_file).parent if self.log_file else self.data_dir / "logs"
        return base / "collector"

    def start(self) -> dict:
        if os.environ.get("PET_PLUGIN_COLLECTOR", "1").strip() == "0":
            return {"running": False, "reason": "disabled by PET_PLUGIN_COLLECTOR=0"}
        active = migration.active_source(self.data_dir)
        if active is None:
            return {"running": False, "reason": "migration not applied"}
        with self.lock:
            if self.collector is not None:
                return self.collector.status()
            try:
                from collector import Collector

                env_file = self.legacy.env_file if self.legacy is not None else None
                collector = Collector(
                    active,
                    self._log_dir(),
                    env_file,
                    self.data_dir / "config" / "settings.json",
                )
                collector.start()
                self.collector = collector
                self.error = ""
                return collector.status()
            except Exception as error:  # noqa: BLE001 - 采集失败要能回传
                self.error = str(error)[:300]
                raise

    def stop(self) -> dict:
        with self.lock:
            if self.collector is None:
                return {"running": False}
            collector = self.collector
            self.collector = None
        try:
            collector.stop()
        except Exception:  # noqa: BLE001 - 退出路径不阻断回滚
            pass
        return {"running": False}

    def restart(self) -> dict:
        self.stop()
        return self.start()

    def status(self) -> dict:
        with self.lock:
            if self.collector is None:
                return {"running": False, "error": self.error}
            return self.collector.status()


def _truthy(value: str) -> bool:
    return str(value or "").strip().lower() in {"1", "true", "yes", "on", "y", "是"}


def _env_list(env: dict[str, str], suffix: str) -> list[str]:
    return [str(item) for item in split_list(env_value(env, suffix)) if str(item).strip()]


CONFIG_LOCK = threading.Lock()

# Only non-secret preferences may be persisted in the plugin data directory.
# Collectors and secrets stay with the legacy installation until the real
# migration gate; these values are shown back to the management page but do
# not start or stop any collector.
SETTING_TYPES = {
    "groups": "list",
    "dingtalk_enabled": "bool",
    "dingtalk_group_whitelist": "list",
    "wechat_enabled": "bool",
    "qq_enabled": "bool",
    "wechat_group_whitelist": "list",
    "wechat_group_aliases": "dict",
    "wechat_scan_interval_seconds": "interval",
    "wechat_dir": "text",
    "chaoxing_enabled": "bool",
    "chaoxing_group_whitelist": "list",
    "lab_rules": "bool",
    "deadline_reminders_enabled": "bool",
    "deadline_morning": "time",
    "quiet_hours": "quiet",
    "floatball_enabled": "bool",
    "community_telemetry": "bool",
    "catchup_enabled": "bool",
    "catchup_hours": "hours",
    "vine_entry_visible": "bool",
    "vine_tip_shown": "bool",
    "vine_peek_on_overdue": "bool",
    "ai_enabled": "ai",
    "ai_provider": "ai",
    "ai_model": "ai",
    "ai_endpoint": "ai",
    "ai_timeout": "ai",
    "tunnel_provider": "provider",
}


def _settings_path(data_dir: Path) -> Path:
    return Path(data_dir) / "config" / "settings.json"


def _load_overrides(data_dir: Path) -> dict:
    return load_plugin_overrides(_settings_path(data_dir))


def _save_overrides(data_dir: Path, overrides: dict) -> None:
    save_plugin_overrides(_settings_path(data_dir), overrides)


def _default_settings(legacy: SimpleNamespace | None) -> dict:
    env = (
        read_env_file(legacy.env_file, mode="config")
        if legacy is not None and legacy.env_file is not None
        else {}
    )
    has_cookie = bool(
        legacy is not None and (legacy.data_dir / "chaoxing.cookie").is_file()
    )
    return {
        "groups": _env_list(env, "GROUPS"),
        "dingtalk_enabled": _truthy(env_value(env, "DINGTALK_ENABLED", "0")),
        "dingtalk_group_whitelist": _env_list(env, "DINGTALK_GROUP_WHITELIST"),
        "wechat_enabled": _truthy(env_value(env, "WECHAT_ENABLED", "0")),
        "qq_enabled": _truthy(env_value(env, "ONEBOT_ENABLED", "0")),
        "wechat_group_whitelist": _env_list(env, "WECHAT_GROUP_WHITELIST"),
        "wechat_group_aliases": parse_aliases(env_value(env, "WECHAT_GROUP_ALIASES")),
        "wechat_scan_interval_seconds": 300,
        "wechat_dir": env_value(env, "WECHAT_DIR"),
        "chaoxing_enabled": _truthy(env_value(env, "CHAOXING_ENABLED", "0")),
        "chaoxing_group_whitelist": _env_list(env, "CHAOXING_GROUP_WHITELIST"),
        "chaoxing_cookie": {"has_cookie": has_cookie},
        "chaoxing_status": {
            "expired": False,
            "has_cookie": has_cookie,
            "last_sync_at": "",
        },
        "llm_provider": "",
        "llm_model": "",
        "llm_endpoint": "",
        "llm_has_key": False,
        "llm": {
            "provider": "",
            "model": "",
            "endpoint": "",
            "enabled": False,
            "key_set": False,
            "vision": False,
        },
        "push": {},
        "channels": [],
        "push_help": {},
        "napcat_dir": env_value(env, "NAPCAT_DIR"),
        "lab_rules": _truthy(env_value(env, "LAB_RULES", "1")),
        "deadline_reminders_enabled": _truthy(
            env_value(env, "DEADLINE_REMINDERS_ENABLED", "0")
        ),
        "deadline_morning": env_value(env, "DEADLINE_MORNING", "07:30"),
        "quiet_hours": env_value(env, "QUIET_HOURS"),
        "floatball_enabled": _truthy(env_value(env, "FLOATBALL_ENABLED", "0")),
        "community_telemetry": _truthy(env_value(env, "COMMUNITY_TELEMETRY", "0")),
        "update_channel": "stable",
        "patch_auto": False,
        "catchup_enabled": False,
        "catchup_hours": 24,
        "vine_entry_visible": True,
        "vine_tip_shown": False,
        "vine_peek_on_overdue": False,
        **ai_settings.AI_SETTING_DEFAULTS,
    }


def management_settings(legacy: SimpleNamespace | None, data_dir: Path) -> dict:
    settings = _default_settings(legacy)
    overrides = _load_overrides(data_dir)
    settings.update(
        {
            key: value
            for key, value in overrides.items()
            if key in SETTING_TYPES and key not in ai_settings.AI_SETTING_KEYS
        }
    )
    ai_changes: dict[str, object] = {}
    for key, value in overrides.items():
        if key not in ai_settings.AI_SETTING_KEYS:
            continue
        ok, _error, cleaned = ai_settings.validate_ai_setting(key, value)
        if ok:
            ai_changes[key] = cleaned
    try:
        settings.update(ai_settings.apply_ai_settings(settings, ai_changes))
    except ValueError:
        # 损坏的手工配置不能让整个管理页不可用；保留安全默认值。
        settings.update(ai_settings.AI_SETTING_DEFAULTS)
    settings.update(
        {
            "ok": True,
            "readOnly": False,
            "configWritable": True,
            "collector": "legacy",
            "settingsPath": "config/settings.json",
            "note": "配置保存在插件数据目录；采集和推送仍由旧群务台负责，插件版尚未接管采集。",
        }
    )
    settings["ai"] = ai_settings.ai_state(data_dir, settings, legacy)
    return settings


def _valid_setting(key: str, value) -> tuple[bool, str, object]:
    kind = SETTING_TYPES[key]
    if kind == "ai":
        return ai_settings.validate_ai_setting(key, value)
    if kind == "bool":
        return (True, "", value) if isinstance(value, bool) else (False, f"{key} 必须是布尔值", None)
    if kind == "list":
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            return False, f"{key} 必须是文本列表", None
        return True, "", [item.strip() for item in value if item.strip()]
    if kind == "dict":
        if not isinstance(value, dict) or any(
            not isinstance(k, str) or not isinstance(v, str) for k, v in value.items()
        ):
            return False, f"{key} 必须是文本映射", None
        return True, "", {str(k): str(v) for k, v in value.items() if str(k).strip()}
    if kind == "text":
        if not isinstance(value, str) or len(value) > 500:
            return False, f"{key} 必须是 500 字以内文本", None
        return True, "", value
    if kind == "interval":
        if isinstance(value, bool) or not isinstance(value, int) or not 30 <= value <= 86400:
            return False, f"{key} 必须在 30 到 86400 秒之间", None
        return True, "", value
    if kind == "hours":
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 8760:
            return False, f"{key} 必须在 1 到 8760 小时之间", None
        return True, "", value
    if kind == "time":
        if not isinstance(value, str) or not re.fullmatch(r"\d{2}:\d{2}", value):
            return False, f"{key} 必须是 HH:MM", None
        return True, "", value
    if kind == "quiet":
        if not isinstance(value, str):
            return False, f"{key} 必须是文本", None
        if value and not re.fullmatch(r"\d{2}:\d{2}-\d{2}:\d{2}", value):
            return False, f"{key} 必须是 HH:MM-HH:MM", None
        return True, "", value
    if kind == "provider":
        if value not in ("", "cloudflare", "tailscale"):
            return False, f"{key} 只支持 cloudflare/tailscale/空", None
        return True, "", value
    return False, f"{key} 不支持", None


def save_management_settings(data_dir: Path, payload: dict) -> tuple[bool, str, list[str]]:
    if not isinstance(payload, dict):
        return False, "设置必须是 JSON 对象", []
    saved: dict = {}
    for key, value in payload.items():
        if key not in SETTING_TYPES:
            return False, f"插件版暂不支持修改 {key}", []
        ok, error, cleaned = _valid_setting(key, value)
        if not ok:
            return False, error, []
        saved[key] = cleaned
    if not saved:
        return True, "", []
    with CONFIG_LOCK:
        overrides = _load_overrides(data_dir)
        if any(key in ai_settings.AI_SETTING_KEYS for key in saved):
            current = _default_settings(None)
            current.update(
                {
                    key: value
                    for key, value in overrides.items()
                    if key in SETTING_TYPES and key not in ai_settings.AI_SETTING_KEYS
                }
            )
            existing_ai: dict[str, object] = {}
            for key, value in overrides.items():
                if key not in ai_settings.AI_SETTING_KEYS:
                    continue
                ok, _error, cleaned = ai_settings.validate_ai_setting(key, value)
                if ok:
                    existing_ai[key] = cleaned
            current.update(ai_settings.apply_ai_settings(current, existing_ai))
            try:
                merged = ai_settings.apply_ai_settings(current, saved)
            except ValueError as error:
                return False, str(error), []
            for key in ai_settings.AI_SETTING_KEYS:
                if key in saved or (
                    "ai_provider" in saved and key in ("ai_endpoint", "ai_model")
                ):
                    overrides[key] = merged[key]
                    saved[key] = merged[key]
            overrides.update(
                {
                    key: value
                    for key, value in saved.items()
                    if key not in ai_settings.AI_SETTING_KEYS
                }
            )
        else:
            overrides.update(saved)
        _save_overrides(data_dir, overrides)
    return True, "", sorted(saved)


def management_status(settings: dict) -> dict:
    dingtalk_groups = len(settings.get("dingtalk_group_whitelist") or [])
    wechat_groups = len(settings.get("wechat_group_whitelist") or [])
    dingtalk_enabled = bool(settings.get("dingtalk_enabled"))
    wechat_enabled = bool(settings.get("wechat_enabled"))
    return {
        "dingtalk": {
            "state": "配置已保存" if dingtalk_enabled else "未启用",
            "running": False,
            "enabled": dingtalk_enabled,
            "groups": dingtalk_groups,
            "scan_state": "idle",
            "last_read_at": "",
            "last_error": "",
        },
        "wechat": {
            "state": "配置已保存" if wechat_enabled else "未启用",
            "running": False,
            "enabled": wechat_enabled,
            "groups": wechat_groups,
            "available": True,
            "scan_state": "idle",
            "last_read_at": "",
            "last_error": "",
            "manual_key": False,
            "storage_dir": settings.get("wechat_dir") or "",
            "hint": "",
        },
        "napcat": {
            "ok": True,
            "online": False,
            "running": False,
            "napcat_root": settings.get("napcat_dir") or "",
            "qr_stamp": "",
        },
        "chaoxing": {
            "ok": True,
            "expired": False,
            "has_cookie": bool((settings.get("chaoxing_cookie") or {}).get("has_cookie")),
            "last_sync_at": "",
            "banner_text": "",
            "login_url": "",
        },
    }


def management_meta(store: "SnapshotStore", legacy: SimpleNamespace | None, data_dir: Path) -> dict:
    info = store.info(ensure_snapshot=True)
    settings = management_settings(legacy, data_dir)
    return {
        "ok": True,
        "readOnly": False,
        "configWritable": True,
        "groups": settings.get("groups") or [],
        "channels": [],
        "reminders": "只读",
        "push_budget": "不限",
        "quiet_hours": settings.get("quiet_hours") or "",
        "stats": info.get("stats") or {},
        "providers": [],
        "llm": settings.get("llm") or {},
        "push": {},
        "push_help": {},
        "web_port": 0,
        "web_port_source": "plugin",
        "started_at": "",
        "channels": [],
    }


def management_page(plugin_id: str) -> bytes:
    page = MANAGEMENT_WEB_ROOT / "page.html"
    html = page.read_text(encoding="utf-8", errors="replace")
    shim = """<script>
(function(){
  window.__PLUGIN_MODE__ = true;
  window.__PLUGIN_BLOCKED__ = 0;
  try { localStorage.setItem('nh_setup_wizard_seen', '1'); } catch (error) {}
  try { localStorage.setItem('qq_digest_journey_hidden', '1'); } catch (error) {}
  var pluginId = "__PLUGIN_ID__";
  var prefix = "/" + pluginId + "/management";
  var originalFetch = window.fetch.bind(window);
  var blocked = [
    [/^\/api\/selfcheck/, {ok:true,last_push_at:''}],
    [/^\/api\/tunnel/, {ok:false,enabled:false,providers:{}}],
    [/^\/api\/pair/, {ok:false,pending:[]}],
    [/^\/api\/update/, {ok:false,channel:'stable',patch_auto:false}],
    [/^\/api\/calendar/, {ok:false}],
    [/^\/api\/sync/, {ok:false}],
    [/^\/api\/hosting/, {hosting_active:false,napcat_running:false,napcat_online:false,user_qq_running:false}],
    [/^\/api\/history/, {ok:false,groups:[],items:[]}],
    [/^\/api\/inbox/, {items:[],total:0}],
    [/^\/api\/lab/, {ok:false,rules:[]}],
    [/^\/api\/donate/, {ok:false}],
    [/^\/api\/community/, {ok:false}],
    [/^\/api\/app/, {ok:false}],
    [/^\/api\/onboarding/, {ok:false}],
    [/^\/api\/subscriptions/, {ok:false,error:'插件版未启用'}],
    [/^\/api\/firewall/, {ok:false}],
    [/^\/api\/napcat\/(install|autosetup|launch|restart)/, {ok:false,error:'插件版未启用'}],
    [/^\/api\/session\/exchange/, {ok:false}]
  ];
  window.fetch = function(input, init){
    var raw = typeof input === 'string' ? input : (input && input.url) || '';
    var url = new URL(raw, location.href);
    var path = url.pathname;
    if (path.indexOf('/api/') === 0) {
      for (var i = 0; i < blocked.length; i += 1) {
        if (blocked[i][0].test(path)) {
          window.__PLUGIN_BLOCKED__ += 1;
          return Promise.resolve(new Response(JSON.stringify(blocked[i][1]), {status:200, headers:{'Content-Type':'application/json'}}));
        }
      }
      return originalFetch(prefix + path + url.search, init);
    }
    return originalFetch(input, init);
  };
  window.addEventListener('load', function(){
    var badge = document.createElement('div');
    badge.textContent = '插件版 · 配置可保存';
    badge.style.cssText = 'position:fixed;top:8px;right:8px;z-index:2000;padding:4px 10px;border-radius:999px;background:rgba(20,30,25,.78);color:#f3f5fa;font:12px sans-serif;border:1px solid rgba(255,255,255,.18);pointer-events:none';
    document.body.appendChild(badge);
  });
  window.addEventListener('load', function(){
    setTimeout(function(){
      fetch('/api/tasks').then(function(response){ return response.json(); }).then(function(data){
        var groups = {};
        ['today','week','later','done','candidates','pinned'].forEach(function(key){ groups[key] = (data[key] || []).length; });
        return fetch('/__p4b_report', {method:'POST', body: JSON.stringify({
          when: new Date().toISOString(),
          phase: 'loaded',
          title: document.title,
          pluginMode: !!window.__PLUGIN_MODE__,
          headline: (document.getElementById('headline') || {}).textContent || '',
          taskCards: document.querySelectorAll('li.task').length,
          stats: data.stats || {},
          groups: groups,
          blockedRequests: window.__PLUGIN_BLOCKED__ || 0
        })});
      }).catch(function(error){
        return fetch('/__p4b_report', {method:'POST', body: JSON.stringify({
          when: new Date().toISOString(), phase: 'error', error: String(error).slice(0, 200)
        })});
      });
    }, 2200);
  });
})();
</script>"""
    shim = shim.replace("__PLUGIN_ID__", plugin_id)
    return html.replace("<head>", "<head>" + shim, 1).encode("utf-8")


def static_file(relative: str) -> tuple[bytes, str] | None:
    if not relative or ".." in relative or relative.startswith("/"):
        return None
    path = (MANAGEMENT_WEB_ROOT / relative).resolve()
    try:
        path.relative_to(MANAGEMENT_WEB_ROOT.resolve())
    except ValueError:
        return None
    if not path.is_file():
        return None
    content_type = "application/octet-stream"
    if path.suffix == ".js":
        content_type = "application/javascript; charset=utf-8"
    elif path.suffix == ".css":
        content_type = "text/css; charset=utf-8"
    elif path.suffix == ".svg":
        content_type = "image/svg+xml"
    elif path.suffix == ".json" or path.name == "manifest.webmanifest":
        content_type = "application/manifest+json; charset=utf-8"
    return path.read_bytes(), content_type


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--log-file", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--plugin-id", default="com.desktopcompanion.todo")
    args = parser.parse_args()
    plugin_id = str(args.plugin_id)

    token = sys.stdin.readline().strip()
    if not token:
        return 2

    data_dir = Path(args.data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    legacy = find_legacy()
    store = SnapshotStore(data_dir, legacy)
    store.set_log(args.log_file)
    key_migration = ai_settings.migrate_legacy_llm_key(data_dir, legacy)
    if not key_migration.get("ok"):
        store.log(
            "AI key migration failed: "
            + str(key_migration.get("reason") or "unknown")
        )
    elif key_migration.get("migrated"):
        store.log("AI key migrated from legacy .env")
    collectors = CollectorManager(data_dir, legacy, args.log_file)
    migration_lock = threading.Lock()
    store.log(
        f"starting mode={MODE} legacy={'found' if legacy else 'missing'} "
        f"app_version={APP_VERSION or 'unknown'}"
    )

    class Handler(BaseHTTPRequestHandler):
        def _send(self, status: int, body: dict) -> None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(payload)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(payload)

        def _send_bytes(self, status: int, body: bytes, content_type: str) -> None:
            self.send_response(status)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(body)))
            self.send_header("cache-control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _auth(self) -> bool:
            return hmac.compare_digest(str(self.headers.get("X-Token", "")), token)

        def _path(self) -> str:
            return urlparse(self.path).path

        def do_GET(self) -> None:  # noqa: N802
            if not self._auth():
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            path = self._path()
            if path == "/health":
                info = store.info(ensure_snapshot=False)
                try:
                    applied = migration.active_source(data_dir) is not None
                except migration.MigrationError:
                    applied = False
                self._send(
                    200,
                    {
                        "ok": True,
                        "token_ok": True,
                        "pid": os.getpid(),
                        "mode": MODE,
                        "readOnly": True,
                        "sourceReady": info["sourceReady"],
                        "sourceKind": info["source"]["kind"],
                        "migrationApplied": applied,
                        "collector": collectors.status(),
                        "snapshotAt": info["source"]["snapshotAt"],
                        "stats": info["stats"],
                        "lastError": info["lastError"],
                    },
                )
                return
            if path == "/index.html":
                self._send_bytes(200, management_page(plugin_id), "text/html; charset=utf-8")
                return
            if path.startswith("/js/") or path in ("/icon.svg", "/manifest.webmanifest"):
                item = static_file(path.lstrip("/"))
                if item is None:
                    self._send(404, {"ok": False, "error": "not found"})
                else:
                    self._send_bytes(200, item[0], item[1])
                return
            if path == "/api/tasks":
                try:
                    self._send(200, store.raw_board(False))
                except Exception as error:  # noqa: BLE001 - 返回可操作错误
                    self._send(503, {"ok": False, "readOnly": True, "error": str(error)})
                return
            if path == "/api/board":
                try:
                    self._send(200, store.board(False))
                except Exception as error:  # noqa: BLE001
                    self._send(503, {"ok": False, "readOnly": True, "error": str(error)})
                return
            media = re.fullmatch(
                r"/api/tasks/([1-9][0-9]{0,17})/media/([0-9a-fA-F]{64})", path
            )
            if media:
                item = store.read_media(int(media.group(1)), media.group(2))
                if item is None:
                    self._send(404, {"ok": False, "error": "图片不存在或已不可用"})
                else:
                    mime, data = item
                    self._send_bytes(200, data, mime)
                return
            if path == "/api/overview":
                try:
                    self._send(200, store.raw_board(False))
                except Exception as error:  # noqa: BLE001
                    self._send(503, {"ok": False, "error": str(error)})
                return
            if path == "/api/meta":
                self._send(200, management_meta(store, legacy, data_dir))
                return
            if path == "/api/login/qq/status":
                try:
                    from noticehub.qq import napcat_admin

                    settings = _napcat_plugin_settings(data_dir, legacy)
                    boot = napcat_admin.detect_boot(Path(settings.data_dir))
                    if not boot and legacy is not None:
                        boot = napcat_admin.detect_boot(Path(legacy.data_dir))
                    qr = napcat_admin.qrcode_bytes(settings)
                    if not qr and legacy is not None:
                        from noticehub.platform.config import Settings as NapcatSettings

                        qr = napcat_admin.qrcode_bytes(NapcatSettings.from_env(env_file=legacy.env_file))
                    api_online = False
                    try:
                        api_online = bool(napcat_admin.probe_api_url(
                            str(getattr(settings, "napcat_api_url", "") or ""),
                            str(getattr(settings, "napcat_api_token", "") or ""),
                        ))
                    except Exception:  # noqa: BLE001
                        api_online = False
                    self._send(200, {
                        "ok": True,
                        "installed": bool(boot),
                        "root": str(boot.get("boot_exe") or "") if boot else "",
                        "dataDir": str(boot.get("data_dir") or "") if boot else "",
                        "running": api_online,
                        "apiOnline": api_online,
                        "qrAvailable": bool(qr),
                    })
                except Exception as error:  # noqa: BLE001
                    self._send(200, {"ok": False, "installed": False, "running": False, "qrAvailable": False, "error": str(error)[:300]})
                return
            if path == "/api/login/qq/setup/status":
                with QQ_SETUP_LOCK:
                    self._send(200, {"ok": True, "job": dict(QQ_SETUP_STATE)})
                return
            if path == "/api/login/qq/qr":
                try:
                    from noticehub.platform.config import Settings
                    from noticehub.qq import napcat_admin

                    if legacy is None:
                        raise RuntimeError("没有找到旧群务台/NapCat 配置")
                    settings = _napcat_plugin_settings(data_dir, legacy)
                    raw = napcat_admin.qrcode_bytes(settings)
                    if not raw and legacy is not None:
                        raw = napcat_admin.qrcode_bytes(Settings.from_env(env_file=legacy.env_file))
                    if not raw:
                        self._send(200, {"ok": False, "error": "未找到 QQ 登录二维码；请先启动 QQ/NapCat 到扫码页后重试"})
                        return
                    self._send(200, {
                        "ok": True,
                        "stamp": napcat_admin.qr_stamp(settings),
                        "dataUrl": "data:image/png;base64," + base64.b64encode(raw).decode("ascii"),
                    })
                except Exception as error:  # noqa: BLE001
                    self._send(200, {"ok": False, "error": str(error)[:300]})
                return
            if path == "/api/groups/detect":
                try:
                    self._send(200, store.detect_groups())
                except Exception as error:  # noqa: BLE001
                    store.log(f"group detect failed: {error}")
                    self._send(500, {"ok": False, "error": str(error)[:300], "groups": {}})
                return
            if path == "/api/settings":
                self._send(200, management_settings(legacy, data_dir))
                return
            if path == "/api/ai/settings":
                self._send(200, management_settings(legacy, data_dir))
                return
            if path == "/api/health":
                self._send(200, {"ok": True, "readOnly": True, "mode": MODE})
                return
            status_payload = management_status(management_settings(legacy, data_dir))
            status_routes = {
                "/api/dingtalk/status": "dingtalk",
                "/api/wechat/status": "wechat",
                "/api/napcat/status": "napcat",
                "/api/chaoxing/status": "chaoxing",
            }
            if path in status_routes:
                self._send(200, status_payload[status_routes[path]])
                return
            if path == "/api/chaoxing/cookie/status":
                has_cookie = bool(
                    legacy is not None and (legacy.data_dir / "chaoxing.cookie").is_file()
                )
                self._send(
                    200,
                    {
                        "ok": True,
                        "has_cookie": has_cookie,
                        "result": "插件版管理页",
                        "last_checked_at": "",
                        "error": "",
                    },
                )
                return
            if path == "/api/notices":
                self._send(200, {"items": [], "total": 0})
                return
            if path == "/api/announcements":
                self._send(200, {"items": []})
                return
            if path in ("/api/groups/suggest", "/api/qq/groups/status"):
                self._send(200, {"groups": []})
                return
            if path == "/api/snapshot":
                self._send(200, store.info())
                return
            if path == "/api/migration/preflight":
                self._send(200, store.migration_preflight())
                return
            if path == "/api/migration/status":
                payload = store.migration_status()
                payload["collector"] = collectors.status()
                self._send(200, payload)
                return
            self._send(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._auth():
                self._send(401, {"ok": False, "error": "unauthorized"})
                return
            length = int(self.headers.get("content-length", "0") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            path = self._path()
            def read_payload():
                try:
                    value = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    return None
                return value if isinstance(value, dict) else None

            def parse_task_id(value):
                try:
                    task_id = int(value)
                except (TypeError, ValueError):
                    return None
                return task_id if task_id > 0 else None

            action_match = re.fullmatch(r"/api/tasks/([1-9][0-9]{0,17})", path)
            if action_match or path == "/api/tasks/action":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "任务动作必须是合法 JSON"})
                    return
                task_id = (
                    int(action_match.group(1))
                    if action_match
                    else parse_task_id(payload.get("taskId") or payload.get("id"))
                )
                action = str(payload.get("action") or "").strip().lower()
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                if not action:
                    self._send(400, {"ok": False, "error": "缺少任务动作"})
                    return
                status_code, body = task_action_response(
                    store, task_id, action, payload.get("confirmText")
                )
                self._send(status_code, body)
                return
            if path == "/api/tasks/origin":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "原文参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                try:
                    result = store.origin(task_id)
                except KeyError:
                    self._send(404, {"ok": False, "error": "找不到这条待办"})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"origin failed id={task_id}: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                self._send(200, result)
                return
            if path == "/api/tasks/sources":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "来源参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                try:
                    result = store.sources(task_id)
                except KeyError:
                    self._send(404, {"ok": False, "error": "找不到这条待办"})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"sources failed id={task_id}: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                self._send(200, result)
                return
            if path == "/api/tasks/summary":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "总结参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                force = payload.get("force", False)
                if type(force) is not bool:
                    self._send(400, {"ok": False, "error": "force 必须是布尔值"})
                    return
                try:
                    result = store.summary(task_id, force=force)
                except KeyError:
                    self._send(404, {"ok": False, "error": "找不到这条待办"})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"summary failed id={task_id}: {type(error).__name__}")
                    self._send(500, {"ok": False, "error": "总结服务暂时不可用"})
                    return
                self._send(200, result)
                return
            if path == "/api/tasks/media":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "图片参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                media_id = str(payload.get("mediaId") or "")
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                if not re.fullmatch(r"[0-9a-fA-F]{64}", media_id):
                    self._send(400, {"ok": False, "error": "图片 ID 无效"})
                    return
                try:
                    item = store.read_media(task_id, media_id)
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"media failed id={task_id}: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                if item is None:
                    self._send(404, {"ok": False, "error": "图片不可用"})
                    return
                mime, raw = item
                encoded = base64.b64encode(raw).decode("ascii")
                self._send(
                    200,
                    {
                        "ok": True,
                        "mime": mime,
                        "size": len(raw),
                        "dataUrl": f"data:{mime};base64,{encoded}",
                    },
                )
                return
            if path == "/api/tasks/reorder":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "排序参数必须是合法 JSON"})
                    return
                task_ids = payload.get("taskIds")
                if not isinstance(task_ids, list):
                    self._send(400, {"ok": False, "error": "taskIds 必须是数组"})
                    return
                try:
                    ids = [int(item) for item in task_ids]
                except (TypeError, ValueError):
                    self._send(400, {"ok": False, "error": "taskIds 必须是整数数组"})
                    return
                if any(task_id <= 0 for task_id in ids):
                    self._send(400, {"ok": False, "error": "taskIds 必须是正整数"})
                    return
                try:
                    board = store.reorder(ids)
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"reorder failed: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                store.log(f"reorder tasks={len(ids)}")
                self._send(200, {"ok": True, "board": board})
                return
            if path == "/api/tasks/create":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "待办内容必须是合法 JSON"})
                    return
                try:
                    result = store.create(
                        payload.get("summary"),
                        str(payload.get("deadline") or ""),
                        str(payload.get("note") or ""),
                        str(payload.get("requestId") or ""),
                        payload["details"] if "details" in payload else _DETAILS_MISSING,
                    )
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"create failed: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                store.log(
                    f"create task={result.get('taskId')} duplicate={bool(result.get('duplicate'))}"
                )
                self._send(200, result)
                return
            if path == "/api/tasks/update":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "待办内容必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                try:
                    result = store.update(
                        task_id,
                        payload.get("summary"),
                        str(payload.get("deadline") or ""),
                        str(payload.get("note") or ""),
                        payload["details"] if "details" in payload else _DETAILS_MISSING,
                    )
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"update failed id={task_id}: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                store.log(f"update task={task_id}")
                self._send(200, result)
                return
            if path == "/api/tasks/pin":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "置顶参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                pinned = payload.get("pinned")
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                if type(pinned) is not bool:
                    self._send(400, {"ok": False, "error": "pinned 必须是布尔值"})
                    return
                try:
                    result = store.set_pin(task_id, pinned)
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except SnapshotError as error:
                    self._send(409, {"ok": False, "readOnly": True, "error": str(error)})
                    return
                except sqlite3.OperationalError as error:
                    self._send(503, {"ok": False, "error": str(error)})
                    return
                except Exception as error:  # noqa: BLE001
                    store.log(f"pin failed id={task_id}: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                    return
                store.log(f"pin task={task_id} pinned={pinned}")
                self._send(200, result)
                return
            if path == "/api/tasks/important":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "重要标记参数必须是合法 JSON"})
                    return
                task_id = parse_task_id(payload.get("taskId"))
                important = payload.get("important")
                if task_id is None:
                    self._send(400, {"ok": False, "error": "任务 ID 无效"})
                    return
                if type(important) is not bool:
                    self._send(400, {"ok": False, "error": "important 必须是布尔值"})
                    return
                status_code, body = task_important_response(store, task_id, important)
                self._send(status_code, body)
                return
            if path == "/api/settings":
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    self._send(400, {"ok": False, "error": "设置必须是合法 JSON"})
                    return
                ok, error, saved = save_management_settings(data_dir, payload)
                if not ok:
                    self._send(400, {"ok": False, "error": error})
                    return
                result = management_settings(legacy, data_dir)
                result["saved"] = saved
                self._send(200, result)
                return
            if path == "/api/ai/settings":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "AI 设置必须是合法 JSON"})
                    return
                if set(payload) - ai_settings.AI_SETTING_KEYS:
                    self._send(400, {"ok": False, "error": "AI 设置包含不支持的字段"})
                    return
                ok, error, saved = save_management_settings(data_dir, payload)
                if not ok:
                    self._send(400, {"ok": False, "error": error})
                    return
                result = management_settings(legacy, data_dir)
                result["saved"] = saved
                self._send(200, result)
                return
            if path == "/api/ai/key":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "密钥参数必须是合法 JSON"})
                    return
                try:
                    key_result = ai_settings.save_api_key(data_dir, payload)
                except ValueError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                except SecretRepositoryError as error:
                    self._send(400, {"ok": False, "error": str(error)})
                    return
                result = management_settings(legacy, data_dir)
                result.update(key_result)
                result["saved"] = ["ai_api_key"]
                self._send(200, result)
                return
            if path == "/api/ai/test":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "测试参数必须是合法 JSON"})
                    return
                result = ai_settings.test_ai_connection(
                    data_dir, management_settings(legacy, data_dir), payload
                )
                self._send(200, result)
                return
            if path == "/api/ai/migrate":
                migration_result = ai_settings.migrate_legacy_llm_key(data_dir, legacy)
                result = management_settings(legacy, data_dir)
                result["migration"] = migration_result
                self._send(200, result)
                return
            if path == "/api/login/chaoxing/auto":
                try:
                    from noticehub.receivers import browser_cookie
                    from noticehub.receivers.chaoxing_receiver import ChaoxingClient

                    result = browser_cookie.read_chaoxing_cookie()
                    cookie = str(result.get("cookie") or "").strip()
                    if not result.get("ok") or not cookie:
                        self._send(200, {
                            "ok": False,
                            "category": str(result.get("category") or "browser_unavailable"),
                            "error": str(result.get("error") or "没有读取到学习通登录信息"),
                            "next_step": str(result.get("next_step") or "请先在浏览器登录学习通后重试。"),
                        })
                        return
                    courses = ChaoxingClient(cookie, timeout=8).my_courses()
                    source_dir, source_kind, _label, _settings = store.source()
                    if source_kind != "plugin-active":
                        raise RuntimeError("需要先完成迁移，登录信息只写入插件数据目录")
                    cookie_path = source_dir / "chaoxing.cookie"
                    cookie_path.write_text(cookie, encoding="utf-8")
                    try:
                        os.chmod(cookie_path, 0o600)
                    except OSError:
                        pass
                    self._send(200, {
                        "ok": True,
                        "source": str(result.get("source") or ""),
                        "courses": len(courses),
                    })
                except Exception as error:  # noqa: BLE001
                    self._send(200, {"ok": False, "error": f"自动读取学习通失败：{error}"})
                return
            if path == "/api/login/qq/setup":
                payload = read_payload() or {}
                accept_sha256 = str(payload.get("acceptSha256") or "").strip().lower()[:64]
                with QQ_SETUP_LOCK:
                    if QQ_SETUP_STATE.get("running"):
                        self._send(200, {"ok": True, "job": dict(QQ_SETUP_STATE)})
                        return
                    QQ_SETUP_STATE.update(
                        running=True,
                        stage="start",
                        note="正在准备 NapCat",
                        downloaded_bytes=0,
                        total_bytes=0,
                        result=None,
                        error="",
                        sha256="",
                    )
                threading.Thread(
                    target=_qq_setup_worker,
                    args=(data_dir, self.legacy, accept_sha256),
                    daemon=True,
                ).start()
                self._send(200, {"ok": True, "job": dict(QQ_SETUP_STATE)})
                return
            if path == "/api/login/qq/download":
                try:
                    from noticehub.qq import napcat_admin

                    url = napcat_admin.download_url()
                    if not url:
                        raise RuntimeError("没有可用的 NapCat 下载地址")
                    if not webbrowser.open(url):
                        raise RuntimeError("无法打开默认浏览器")
                    self._send(200, {"ok": True, "url": url})
                except Exception as error:  # noqa: BLE001
                    self._send(200, {"ok": False, "error": str(error)[:300]})
                return
            if path == "/api/login/chaoxing":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "登录信息必须是合法 JSON"})
                    return
                cookie = str(payload.get("cookie") or "").strip()
                if not cookie or len(cookie) > 8192:
                    self._send(400, {"ok": False, "error": "Cookie 为空或过长"})
                    return
                try:
                    from noticehub.receivers.chaoxing_receiver import ChaoxingClient

                    courses = ChaoxingClient(cookie, timeout=8).my_courses()
                    source_dir, source_kind, _label, _settings = store.source()
                    if source_kind != "plugin-active":
                        raise RuntimeError("需要先完成迁移，登录信息只写入插件数据目录")
                    cookie_path = source_dir / "chaoxing.cookie"
                    cookie_path.write_text(cookie, encoding="utf-8")
                    try:
                        os.chmod(cookie_path, 0o600)
                    except OSError:
                        pass
                except Exception as error:  # noqa: BLE001
                    self._send(400, {"ok": False, "error": f"学习通登录校验失败：{error}"})
                    return
                self._send(200, {"ok": True, "courses": len(courses)})
                return
            if path == "/api/login/wechat":
                payload = read_payload()
                if payload is None:
                    self._send(400, {"ok": False, "error": "微信登录信息必须是合法 JSON"})
                    return
                key_text = str(payload.get("key") or "").strip()
                if key_text:
                    try:
                        from noticehub.receivers.wechat_receiver import parse_manual_key

                        parse_manual_key(key_text)
                    except ValueError as error:
                        self._send(400, {"ok": False, "error": str(error)})
                        return
                directory = str(payload.get("dir") or "").strip()
                if len(directory) > 500:
                    self._send(400, {"ok": False, "error": "微信数据目录过长"})
                    return
                try:
                    source_dir, source_kind, _label, _settings = store.source()
                    if source_kind != "plugin-active":
                        raise RuntimeError("需要先完成迁移，登录信息只写入插件数据目录")
                    key_path = source_dir / "wechat.key"
                    if key_text:
                        key_path.write_text(key_text, encoding="utf-8")
                        try:
                            os.chmod(key_path, 0o600)
                        except OSError:
                            pass
                    elif payload.get("clearKey") and key_path.exists():
                        key_path.unlink()
                    if directory or payload.get("clearDir"):
                        ok, error, _saved = save_management_settings(
                            data_dir, {"wechat_dir": directory}
                        )
                        if not ok:
                            self._send(400, {"ok": False, "error": error})
                            return
                except Exception as error:  # noqa: BLE001
                    self._send(400, {"ok": False, "error": f"保存微信登录信息失败：{error}"})
                    return
                self._send(200, {"ok": True, "hasKey": bool(key_text) or key_path.exists(), "dir": directory})
                return
            if path == "/api/login/qq/qr":
                try:
                    from noticehub.platform.config import Settings
                    from noticehub.qq import napcat_admin

                    if self.legacy is None:
                        raise RuntimeError("没有找到旧群务台/NapCat 配置")
                    settings = Settings.from_env(env_file=self.legacy.env_file)
                    raw = napcat_admin.qrcode_bytes(settings)
                    if not raw:
                        self._send(200, {"ok": False, "error": "未找到 QQ 登录二维码；请先启动 QQ/NapCat 到扫码页后重试"})
                        return
                    self._send(200, {
                        "ok": True,
                        "stamp": napcat_admin.qr_stamp(settings),
                        "dataUrl": "data:image/png;base64," + base64.b64encode(raw).decode("ascii"),
                    })
                except Exception as error:  # noqa: BLE001
                    self._send(200, {"ok": False, "error": str(error)[:300]})
                return
            if path in ("/api/collector/start", "/api/collector/stop", "/api/collector/restart"):
                action = path.rsplit("/", 1)[-1]
                try:
                    if action == "start":
                        status = collectors.start()
                    elif action == "stop":
                        status = collectors.stop()
                    else:
                        status = collectors.restart()
                except Exception as error:  # noqa: BLE001
                    store.log(f"collector {action} failed: {error}")
                    self._send(500, {"ok": False, "error": str(error)[:300], "collector": collectors.status()})
                    return
                ok = action == "stop" or bool(status.get("running"))
                self._send(200, {"ok": ok, "collector": status})
                return
            if path == "/api/snapshot/refresh":
                try:
                    meta = store.ensure(force=True)
                    if meta is None:
                        self._send(503, {"ok": False, "error": store.error or "快照不可用"})
                        return
                    self._send(200, store.info())
                except Exception as error:  # noqa: BLE001
                    self._send(503, {"ok": False, "error": str(error)})
                return
            if path == "/api/migration/apply":
                if not migration_lock.acquire(blocking=False):
                    self._send(409, {"ok": False, "error": "迁移正在运行"})
                    return
                try:
                    try:
                        payload = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        self._send(400, {"ok": False, "error": "确认参数必须是合法 JSON"})
                        return
                    confirm = str(payload.get("confirm") or "") if isinstance(payload, dict) else ""
                    store.log("apply requested")
                    result = store.migration_apply(confirm)
                    store.ensure(force=True)
                    try:
                        collector_status = collectors.start()
                    except Exception as error:  # noqa: BLE001 - 数据已迁移，采集错误单独回传
                        collector_status = {"running": False, "error": str(error)[:300]}
                        store.log(f"collector start failed: {error}")
                    result["collector"] = collector_status
                    store.log(
                        f"apply finished state={result.get('state') or 'ok'} "
                        f"run={result.get('runId') or ''} "
                        f"collector={collector_status.get('running')}"
                    )
                    self._send(200, result)
                except migration.MigrationError as error:
                    store.log(f"apply failed: {error}")
                    self._send(409, {"ok": False, "error": str(error)})
                except Exception as error:  # noqa: BLE001
                    store.log(f"apply error: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                finally:
                    migration_lock.release()
                return
            if path in ("/api/migration/run", "/api/migration/rollback"):
                if not migration_lock.acquire(blocking=False):
                    self._send(409, {"ok": False, "error": "迁移演练正在运行"})
                    return
                try:
                    store.log(f"{path.rsplit('/', 1)[-1]} requested")
                    if path.endswith("/rollback"):
                        collectors.stop()
                    result = (
                        store.migration_run()
                        if path.endswith("/run")
                        else store.migration_rollback()
                    )
                    store.ensure(force=True)
                    store.log(
                        f"{path.rsplit('/', 1)[-1]} finished "
                        f"state={result.get('state') or 'ok'} run={result.get('runId') or ''}"
                    )
                    self._send(200, result)
                except migration.MigrationError as error:
                    store.log(f"{path.rsplit('/', 1)[-1]} failed: {error}")
                    self._send(409, {"ok": False, "error": str(error)})
                except Exception as error:  # noqa: BLE001
                    store.log(f"{path.rsplit('/', 1)[-1]} error: {error}")
                    self._send(500, {"ok": False, "error": str(error)})
                finally:
                    migration_lock.release()
                return
            # 只读阶段：任何写路径都拒绝。
            self._send(403, {"ok": False, "readOnly": True, "error": "read-only phase"})

        def log_message(self, _format: str, *_args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    store.log(f"listening on 127.0.0.1:{args.port}")
    threading.Thread(target=server.serve_forever, daemon=True).start()

    # 预热快照；健康检查不等待它，窗口可以先打开再显示加载状态。
    def warm() -> None:
        try:
            store.ensure(False)
        except Exception as error:  # noqa: BLE001
            store.log(f"warmup failed: {error}")

    threading.Thread(target=warm, daemon=True).start()

    def start_collector() -> None:
        try:
            result = collectors.start()
            if result.get("running"):
                store.log("collector started from applied migration")
        except Exception as error:  # noqa: BLE001 - 采集起不来不阻断只读看板
            store.log(f"collector startup failed: {error}")

    threading.Thread(target=start_collector, daemon=True).start()

    while True:
        line = sys.stdin.readline()
        if line.strip() == "shutdown":
            store.log("shutdown requested")
            break
        if line == "":
            time.sleep(0.2)

    collectors.stop()
    server.shutdown()
    server.server_close()
    store.log("stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
