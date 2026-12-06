"""Task 的可读 Original Source 装配。

来源列表 RPC 与 AI 展示总结共用这一入口：只读取 ``task_sources`` 明确关联的
消息，不猜 ``task_key``；消息被清理时保留缺失标记并返回 Task 字段回退。
文本与媒体继续使用来源缓存已有的脱敏和白名单策略，不读取发送者等敏感字段。
"""
from __future__ import annotations

import re
import sqlite3
from typing import Any

from noticehub.application.source_blocks import display_source_text
from noticehub.application.source_media import SourceMediaCache
from noticehub.domain.time import iso, parse_iso

_MEDIA_ID = re.compile(r"[0-9a-fA-F]{64}")
_SOURCE_NAMES = {
    "onebot": ("qq", "QQ"),
    "qqbot": ("qq", "QQ"),
    "qq": ("qq", "QQ"),
    "dingtalk": ("dingtalk", "钉钉"),
    "wechat": ("wechat", "微信"),
    "chaoxing": ("chaoxing", "学习通"),
    "manual": ("manual", "手动"),
    "system": ("system", "系统"),
}


def _text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _source_label(source: str, group_id: str, group_name: str) -> tuple[str, str, str]:
    key, name = _SOURCE_NAMES.get(source, (source or "other", source or "群务台"))
    group = display_source_text(group_name or group_id).strip()
    return key, name, group


def _message_time(row: dict[str, Any]) -> str:
    return iso(parse_iso(row.get("ts"))) or iso(parse_iso(row.get("received_at")))


def _clean_blocks(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    result: list[dict[str, Any]] = []
    for block in value:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind in ("text", "card"):
            text = _text(block.get("text"))
            if text:
                result.append({"type": kind, "text": text})
        elif kind == "media":
            order = block.get("order")
            if type(order) is int and order >= 0:
                item: dict[str, Any] = {"type": "media", "order": order}
                media_id = _text(block.get("id"))
                if _MEDIA_ID.fullmatch(media_id):
                    item["id"] = media_id
                result.append(item)
    return result


def _blocks_text(blocks: list[dict[str, Any]]) -> str:
    return "\n".join(
        block["text"]
        for block in blocks
        if block.get("type") in ("text", "card") and block.get("text")
    )


def _media_summary(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    result: list[dict[str, Any]] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        media_id = _text(item.get("id"))
        if not _MEDIA_ID.fullmatch(media_id):
            continue
        order = item.get("order")
        try:
            size = int(item.get("size") or 0)
        except (TypeError, ValueError, OverflowError):
            size = 0
        result.append(
            {
                "id": media_id,
                "kind": _text(item.get("kind")),
                "state": _text(item.get("state")),
                "reason": _text(item.get("reason")),
                "mime": _text(item.get("mime")),
                "size": size,
                "order": order if type(order) is int and order >= 0 else 0,
            }
        )
    return result


def _cache_views(
    data_dir: Any, source_ids: list[str]
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]]]:
    if not source_ids:
        return {}, {}
    try:
        cache = SourceMediaCache(data_dir)
        media_rows = cache.list_for_sources(source_ids)
        block_groups = cache.list_blocks_for_sources(source_ids)
        media: dict[str, list[dict[str, Any]]] = {}
        for item in media_rows:
            if not isinstance(item, dict):
                continue
            source_id = _text(item.get("source_id"))
            if source_id:
                media.setdefault(source_id, []).extend(_media_summary([item]))
        blocks = {
            _text(group.get("source_id")): _clean_blocks(group.get("blocks"))
            for group in block_groups
            if isinstance(group, dict) and _text(group.get("source_id"))
        }
    except (OSError, ValueError, sqlite3.Error):
        # 缓存不可用时，消息文本仍可读；媒体入口继续由既有 RPC 返回不可用。
        return {}, {}
    return media, blocks


def read_task_sources(store: Any, task_id: int, data_dir: Any) -> dict[str, Any] | None:
    """返回 Task 的全部可读来源、缺失来源和 Task 字段回退。

    ``sources`` 只包含仍存在的消息，按可读时间再按来源标识稳定排序；
    ``missingSources`` 单独标记已被清理的悬空关联。没有任何可读文本或媒体时，
    ``fallbackUsed`` 为真，调用方应使用 ``fallback`` 中的 Task 字段。
    """
    task = store.get_task(task_id)
    if task is None:
        return None
    rows = [] if _text(task.get("source")) == "manual" else store.task_source_messages(task_id)
    if not rows:
        return {
            "ok": True,
            "taskId": int(task_id),
            "sources": [],
            "missingSources": [],
            "sourceCount": 0,
            "readableCount": 0,
            "fallbackUsed": True,
            "fallback": {
                "title": _text(task.get("summary")),
                "action": _text(task.get("action")),
                "details": list(task.get("details") or []),
            },
        }

    # 与既有媒体原文 RPC 使用同一媒体授权范围：只有 media=1 的来源可读缓存。
    media_source_ids = [
        _text(row.get("source_id"))
        for row in rows
        if row.get("source") is not None and row.get("media_enabled")
    ]
    media_by_source, blocks_by_source = _cache_views(data_dir, media_source_ids)

    sources: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []
    for row in rows:
        source_id = _text(row.get("source_id"))
        if row.get("source") is None:
            missing.append({"id": source_id, "reason": "message_missing"})
            continue
        source_key, source_name, group = _source_label(
            _text(row.get("source")),
            _text(row.get("group_id")),
            _text(row.get("group_name")),
        )
        blocks = blocks_by_source.get(source_id, [])
        media = media_by_source.get(source_id, [])
        text = _blocks_text(blocks)
        if not text.strip():
            raw_text = _text(row.get("source_text"))
            if not raw_text.strip():
                raw_text = _text(row.get("content"))
            text = display_source_text(raw_text)
        label = f"{source_name} · {group}" if group else source_name
        sources.append(
            {
                "id": source_id,
                "source": source_key,
                "sourceName": source_name,
                "group": group,
                "label": label,
                "time": _message_time(row),
                "text": text,
                "blocks": blocks,
                "media": media,
                "readable": bool(
                    text.strip() or media or any(block["type"] == "media" for block in blocks)
                ),
            }
        )

    sources.sort(key=lambda item: (item["time"], item["id"]))
    missing.sort(key=lambda item: item["id"])
    readable_count = sum(1 for item in sources if item["readable"])
    return {
        "ok": True,
        "taskId": int(task_id),
        "sources": sources,
        "missingSources": missing,
        "sourceCount": len(sources) + len(missing),
        "readableCount": readable_count,
        "fallbackUsed": readable_count == 0,
        "fallback": {
            "title": _text(task.get("summary")),
            "action": _text(task.get("action")),
            "details": list(task.get("details") or []),
        },
    }
