"""Task AI 展示总结的来源装配、独立缓存与 sidecar 服务。

缓存只保存派生总结（短标题、摘要与关键信息），不保存 Task 原文或 API Key；Task
表和只读快照都不是缓存介质。缓存键同时覆盖数据源、Task 稳定标识、完整输入哈希、
模型/端点身份和提示词版本，避免不同来源或配置变化后串用旧总结。
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Mapping

import ai_settings
from noticehub.infrastructure.sqlite.store import Store
from noticehub.platform.llm_presets import get_llm_provider
from noticehub.platform.task_display_summary import (
    PROMPT_VERSION,
    generate_display_summary,
    truncate_task_input,
)
from noticehub.platform.timeutil import iso, now_local
from secret_repository import SecretRepositoryError

CACHE_RELATIVE_PATH = Path("cache") / "ai-display-summary.sqlite3"
SUMMARY_COOLDOWN_SECONDS = 5 * 60


class SummaryRequestCoordinator:
    """同一 sidecar 内共享的总结请求闸门与失败冷却。

    只保护短小的内存状态，不持有快照锁或网络请求锁。冷却按总结缓存键区分，
    因此 Task 内容或模型/端点变化后不会被旧失败误阻止。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._in_flight = False
        self._failures: dict[str, tuple[float, str, str]] = {}

    def try_begin(self, cache_key: str, *, force: bool = False) -> tuple[str, dict[str, Any] | None]:
        with self._lock:
            if self._in_flight:
                return "busy", None
            now = time.monotonic()
            expired = [key for key, (retry_at, _message, _code) in self._failures.items() if retry_at <= now]
            for key in expired:
                del self._failures[key]
            failure = self._failures.get(cache_key)
            if failure is not None and not force:
                retry_at, message, error_code = failure
                remaining = retry_at - now
                if remaining > 0:
                    return "cooldown", {
                        "error": message,
                        "errorCode": error_code,
                        "retryAfterSeconds": max(1, int(remaining + 0.999999)),
                    }
                del self._failures[cache_key]
            self._in_flight = True
            return "started", None

    def complete(self, cache_key: str, *, error: str = "", error_code: str = "") -> None:
        with self._lock:
            self._in_flight = False
            if error:
                self._failures[cache_key] = (
                    time.monotonic() + SUMMARY_COOLDOWN_SECONDS,
                    error,
                    error_code,
                )
            else:
                self._failures.pop(cache_key, None)


def cache_path(data_dir: Path) -> Path:
    return Path(data_dir) / CACHE_RELATIVE_PATH


def _text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _source_media_lines(source: Mapping[str, Any]) -> list[str]:
    """把可读媒体摘要变成确定性的非秘密输入，使媒体变化进入缓存键。"""
    lines: list[str] = []
    media = source.get("media")
    if isinstance(media, list):
        for item in media:
            if not isinstance(item, Mapping):
                continue
            fields = [
                f"kind={_text(item.get('kind')) or 'unknown'}",
                f"state={_text(item.get('state')) or 'unknown'}",
            ]
            for key in ("mime", "reason", "id"):
                value = _text(item.get(key))
                if value:
                    fields.append(f"{key}={value}")
            for key in ("size", "order"):
                value = item.get(key)
                if type(value) is int:
                    fields.append(f"{key}={value}")
            lines.append("[Media] " + " ".join(fields))
    if not lines:
        blocks = source.get("blocks")
        if isinstance(blocks, list):
            for block in blocks:
                if not isinstance(block, Mapping) or block.get("type") != "media":
                    continue
                fields = []
                for key in ("order", "id"):
                    value = block.get(key)
                    if isinstance(value, str) or type(value) is int:
                        fields.append(f"{key}={value}")
                lines.append("[Media block]" + (" " + " ".join(fields) if fields else ""))
    return lines


def build_task_input(task: Mapping[str, Any], source_result: Mapping[str, Any]) -> tuple[str, str]:
    """自动 Task 优先全部可读原文；否则使用标题、Action 和 Details。"""
    if _text(task.get("source")) != "manual":
        readable_sources = [
            source
            for source in (source_result.get("sources") or [])
            if isinstance(source, Mapping) and source.get("readable") is True
        ]
        if readable_sources:
            parts: list[str] = []
            for index, source in enumerate(readable_sources, 1):
                label = _text(source.get("label")) or _text(source.get("sourceName")) or "原始消息"
                timestamp = _text(source.get("time"))
                header = f"Original Source {index}: {label}" + (f" · {timestamp}" if timestamp else "")
                content = [_text(source.get("text"))] if _text(source.get("text")).strip() else []
                content.extend(_source_media_lines(source))
                if not content:
                    content.append("[来源没有可读文本或媒体元数据]")
                parts.append(f"{header}\n" + "\n".join(content))
            return "\n\n".join(parts), "original_source"

    fallback = source_result.get("fallback")
    if not isinstance(fallback, Mapping):
        fallback = task
    title = _text(fallback.get("title")) or _text(task.get("summary"))
    action = _text(fallback.get("action")) or _text(task.get("action"))
    raw_details = fallback.get("details")
    if not isinstance(raw_details, list):
        raw_details = task.get("details")
    details = [item for item in (raw_details or []) if isinstance(item, str) and item]
    parts = []
    if title:
        parts.append(f"Task Title:\n{title}")
    if action:
        parts.append(f"Action:\n{action}")
    if details:
        parts.append("Details:\n" + "\n".join(details))
    return "\n\n".join(parts), "task_fields"


def data_source_identity(source_kind: str, source_path: Path) -> str:
    """只哈希稳定数据源身份，不把本机路径写入缓存行或 RPC。"""
    path = os.path.normcase(str(Path(source_path).resolve()))
    payload = json.dumps(
        {"kind": str(source_kind or ""), "path": path},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def model_endpoint_identity(settings: Mapping[str, Any]) -> str:
    payload = json.dumps(
        {
            "provider": str(settings.get("ai_provider") or ""),
            "model": str(settings.get("ai_model") or ""),
            "endpoint": str(settings.get("ai_endpoint") or ""),
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def task_fields_identity(task: Mapping[str, Any]) -> str:
    """Task 字段变化也要使缓存失效，即使自动任务当前只发送 Original Source。"""
    details = task.get("details")
    if not isinstance(details, list):
        details = []
    payload = json.dumps(
        {
            "source": _text(task.get("source")),
            "title": _text(task.get("summary")),
            "action": _text(task.get("action")),
            "details": [item for item in details if isinstance(item, str)],
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def build_summary_cache_key(
    *,
    source_identity: str,
    task_identity: str,
    input_hash: str,
    config_identity: str,
    task_fields_hash: str = "",
    prompt_version: str | None = None,
) -> str:
    prompt_version = prompt_version or PROMPT_VERSION
    payload = json.dumps(
        {
            "sourceIdentity": source_identity,
            "taskIdentity": task_identity,
            "inputHash": input_hash,
            "configIdentity": config_identity,
            "taskFieldsHash": task_fields_hash,
            "promptVersion": prompt_version,
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class SummaryCache:
    """sidecar 拥有的独立 SQLite 派生缓存。"""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        with self._connection() as connection:
            # 提示词版本升级后，旧派生行可能包含旧脱敏规则漏掉的密钥；缓存可独立
            # 重建，因此在读取前清除，并让 SQLite 覆盖已删除内容。
            connection.execute("PRAGMA secure_delete=ON")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS display_summaries (
                    cache_key TEXT PRIMARY KEY,
                    source_identity TEXT NOT NULL,
                    task_identity TEXT NOT NULL,
                    input_hash TEXT NOT NULL,
                    config_identity TEXT NOT NULL,
                    prompt_version TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    key_points TEXT NOT NULL,
                    generated_at TEXT NOT NULL,
                    input_truncated INTEGER NOT NULL DEFAULT 0,
                    short_title TEXT NOT NULL DEFAULT ''
                )
                """
            )
            # 旧缓存库没有 short_title 列；派生缓存可重建，直接补列而不是换库。
            columns = {
                str(row[1])
                for row in connection.execute("PRAGMA table_info(display_summaries)")
            }
            if "short_title" not in columns:
                connection.execute(
                    "ALTER TABLE display_summaries "
                    "ADD COLUMN short_title TEXT NOT NULL DEFAULT ''"
                )
            connection.execute(
                "DELETE FROM display_summaries WHERE prompt_version<>?",
                (PROMPT_VERSION,),
            )

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(str(self.path), timeout=15)

    @contextmanager
    def _connection(self) -> Iterator[sqlite3.Connection]:
        connection = self._connect()
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def get(self, cache_key: str) -> dict[str, Any] | None:
        with self._lock, self._connection() as connection:
            row = connection.execute(
                "SELECT summary,key_points,generated_at,input_truncated,short_title "
                "FROM display_summaries WHERE cache_key=?",
                (cache_key,),
            ).fetchone()
        if row is None:
            return None
        try:
            key_points = json.loads(row[1])
        except (TypeError, ValueError):
            return None
        if not isinstance(key_points, list):
            return None
        return {
            "summary": str(row[0] or ""),
            "keyPoints": [item for item in key_points if isinstance(item, str)],
            "generatedAt": str(row[2] or ""),
            "inputTruncated": bool(row[3]),
            "shortTitle": str(row[4] or ""),
        }

    def put(
        self,
        *,
        cache_key: str,
        source_identity: str,
        task_identity: str,
        input_hash: str,
        config_identity: str,
        prompt_version: str,
        summary: str,
        key_points: list[str],
        generated_at: str,
        input_truncated: bool,
        short_title: str = "",
    ) -> None:
        with self._lock, self._connection() as connection:
            connection.execute(
                """
                INSERT INTO display_summaries(
                    cache_key,source_identity,task_identity,input_hash,config_identity,
                    prompt_version,summary,key_points,generated_at,input_truncated,
                    short_title
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    summary=excluded.summary,
                    key_points=excluded.key_points,
                    generated_at=excluded.generated_at,
                    input_truncated=excluded.input_truncated,
                    short_title=excluded.short_title
                """,
                (
                    cache_key,
                    source_identity,
                    task_identity,
                    input_hash,
                    config_identity,
                    prompt_version,
                    summary,
                    json.dumps(key_points, ensure_ascii=False),
                    generated_at,
                    int(bool(input_truncated)),
                    str(short_title or ""),
                ),
            )


def _base_result(task_id: int, *, enabled: bool, input_truncated: bool = False) -> dict[str, Any]:
    return {
        "ok": True,
        "enabled": enabled,
        "taskId": int(task_id),
        "shortTitle": "",
        "summary": "",
        "keyPoints": [],
        "cached": False,
        "generatedAt": "",
        "inputTruncated": bool(input_truncated),
        "error": "",
        "errorCode": "",
        "cooldown": False,
        "retryAfterSeconds": 0,
    }


def _failure(
    task_id: int,
    message: str,
    *,
    input_truncated: bool = False,
    error_code: str = "summary_failed",
    cooldown: bool = False,
    retry_after_seconds: int = 0,
) -> dict[str, Any]:
    result = _base_result(task_id, enabled=True, input_truncated=input_truncated)
    result.update(
        ok=False,
        error=message,
        errorCode=error_code,
        cooldown=bool(cooldown),
        retryAfterSeconds=max(0, int(retry_after_seconds)),
    )
    return result


def _summary_error(error: Exception, api_key: str) -> tuple[str, str]:
    """把 provider 异常归一化为可理解且不含原文/密钥的展示错误。"""
    if isinstance(error, ValueError):
        return "invalid_response", "模型返回内容无法解析，请重新总结"
    message = ai_settings._friendly_llm_error(error, api_key)
    status = getattr(error, "status", 0)
    try:
        status = int(status or 0)
    except (TypeError, ValueError):
        status = 0
    raw = str(error or "")
    low = raw.lower()
    if isinstance(error, TimeoutError) or "timed out" in low or "timeout" in low or "超时" in message:
        return "timeout", message
    if status == 429 or "rate limit" in low or "quota" in low:
        return "rate_limit", message
    if status >= 500:
        return "provider_error", message
    if status:
        return "http_error", message
    if "json" in low or "结构" in raw:
        return "invalid_response", "模型返回内容无法解析，请重新总结"
    return "request_failed", message


def summarize_task(
    snapshot_store: Any,
    task_id: int,
    settings: Mapping[str, Any],
    *,
    force: bool = False,
    coordinator: SummaryRequestCoordinator | None = None,
) -> dict[str, Any]:
    """读取、生成并缓存单条 Task 展示总结；不修改 Task 或快照。

    ``coordinator`` 由 sidecar 持有，覆盖同一进程中的所有详情窗口。冷却仅存在
    于内存中，sidecar 重启后允许重新尝试。
    """
    if not settings.get("ai_enabled"):
        return _base_result(task_id, enabled=False)

    # 只在读取快照时持锁；网络请求期间释放，避免阻塞看板刷新和原文查看。
    with snapshot_store.lock:
        source_result = snapshot_store.sources(task_id)
        task = Store(snapshot_store.snapshot_dir / "digest.sqlite3").get_task(task_id)
        if task is None:
            raise KeyError("task not found")
        full_input, _input_mode = build_task_input(task, source_result)
        if not full_input.strip():
            return _failure(task_id, "这条待办没有可总结的内容", error_code="empty_input")
        input_hash = hashlib.sha256(full_input.encode("utf-8")).hexdigest()
        limited_input, input_truncated = truncate_task_input(full_input)
        source_path, source_kind, _label, _settings = snapshot_store.source()
        source_identity = data_source_identity(source_kind, source_path)
        task_identity = _text(task.get("task_key")) or f"task-id:{int(task.get('id') or 0)}"
        config_identity = model_endpoint_identity(settings)
        task_fields_hash = task_fields_identity(task)
        cache_key = build_summary_cache_key(
            source_identity=source_identity,
            task_identity=task_identity,
            input_hash=input_hash,
            config_identity=config_identity,
            task_fields_hash=task_fields_hash,
            prompt_version=PROMPT_VERSION,
        )

    cache: SummaryCache | None = None
    try:
        cache = SummaryCache(cache_path(snapshot_store.data_dir))
        if not force:
            cached = cache.get(cache_key)
            if cached is not None:
                result = _base_result(task_id, enabled=True, input_truncated=cached["inputTruncated"])
                result.update(
                    shortTitle=cached["shortTitle"],
                    summary=cached["summary"],
                    keyPoints=cached["keyPoints"],
                    cached=True,
                    generatedAt=cached["generatedAt"],
                )
                return result
    except (sqlite3.Error, OSError):
        # 缓存是派生数据；缓存库不可用时仍允许按需生成，Task 查看不受影响。
        cache = None

    requests = coordinator or SummaryRequestCoordinator()
    gate, detail = requests.try_begin(cache_key, force=force)
    if gate == "busy":
        return _failure(
            task_id,
            "另一个展示总结正在生成中，请稍后查看",
            input_truncated=input_truncated,
            error_code="summary_busy",
        )
    if gate == "cooldown" and detail is not None:
        return _failure(
            task_id,
            str(detail.get("error") or "上次总结失败，请稍后重试"),
            input_truncated=input_truncated,
            error_code=str(detail.get("errorCode") or "summary_failed"),
            cooldown=True,
            retry_after_seconds=int(detail.get("retryAfterSeconds") or 0),
        )

    def run() -> dict[str, Any]:
        provider = get_llm_provider(str(settings.get("ai_provider") or "")) or {}
        api_key = ""
        if provider.get("needs_key"):
            try:
                api_key = ai_settings.secret_repository(snapshot_store.data_dir).read_for_endpoint(
                    str(settings.get("ai_endpoint") or "")
                )
            except SecretRepositoryError as error:
                return _failure(
                    task_id,
                    "API Key 读取失败，请重新保存密钥",
                    input_truncated=input_truncated,
                    error_code="secret_unavailable",
                    cooldown=True,
                    retry_after_seconds=SUMMARY_COOLDOWN_SECONDS,
                )
            if not api_key:
                return _failure(
                    task_id,
                    "尚未配置 API Key，请先保存密钥",
                    input_truncated=input_truncated,
                    error_code="missing_api_key",
                    cooldown=True,
                    retry_after_seconds=SUMMARY_COOLDOWN_SECONDS,
                )

        try:
            generated = generate_display_summary(
                limited_input,
                api_key=api_key,
                model=str(settings.get("ai_model") or ""),
                endpoint=str(settings.get("ai_endpoint") or ""),
                timeout=int(settings.get("ai_timeout") or 20),
                backend="ollama" if provider.get("id") == "ollama" else "openai",
                # 模型漏掉 shortTitle 时用它兜底：卡片标题不能因为模型不守规矩而空着。
                fallback_title=_text(task.get("summary")),
            )
        except Exception as error:  # noqa: BLE001 - 页面需要可理解的失败而不是原始响应
            error_code, message = _summary_error(error, api_key)
            return _failure(
                task_id,
                message,
                input_truncated=input_truncated,
                error_code=error_code,
                cooldown=True,
                retry_after_seconds=SUMMARY_COOLDOWN_SECONDS,
            )

        generated_at = iso(now_local())
        if cache is not None:
            try:
                cache.put(
                    cache_key=cache_key,
                    source_identity=source_identity,
                    task_identity=task_identity,
                    input_hash=input_hash,
                    config_identity=config_identity,
                    prompt_version=PROMPT_VERSION,
                    summary=generated["summary"],
                    key_points=generated["keyPoints"],
                    generated_at=generated_at,
                    input_truncated=input_truncated,
                    short_title=generated["shortTitle"],
                )
            except (sqlite3.Error, OSError):
                pass
        result = _base_result(task_id, enabled=True, input_truncated=input_truncated)
        result.update(
            shortTitle=generated["shortTitle"],
            summary=generated["summary"],
            keyPoints=generated["keyPoints"],
            generatedAt=generated_at,
        )
        return result

    try:
        result = run()
    except Exception:  # noqa: BLE001 - 不把潜在敏感异常文本传到页面或日志
        result = _failure(
            task_id,
            "总结服务暂时不可用，请稍后重试",
            input_truncated=input_truncated,
            error_code="summary_unavailable",
            cooldown=True,
            retry_after_seconds=SUMMARY_COOLDOWN_SECONDS,
        )
    requests.complete(
        cache_key,
        error="" if result.get("ok") else str(result.get("error") or "总结失败"),
        error_code="" if result.get("ok") else str(result.get("errorCode") or "summary_failed"),
    )
    return result
