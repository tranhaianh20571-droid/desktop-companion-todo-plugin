"""Headless notice-hub collector owned by the todo plugin.

The sidecar starts this only after a hard migration has been applied and the
legacy service is stopped. It reuses the bundled noticehub runtime, writes to
the plugin-owned active data directory, disables the legacy web UI, and keeps
the original collectors/pushers so the data keeps flowing.
"""

from __future__ import annotations

import logging
import socket
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

from noticehub.platform.config import Settings, ensure_dirs
from noticehub.platform.logging_setup import setup_logging
from noticehub.receivers.chaoxing_receiver import chaoxing_status

from plugin_settings import load_overrides as load_plugin_overrides

LOGGER = logging.getLogger("plugin.collector")
COLLECTOR_PORTS = (8765, 8766)


class CollectorError(RuntimeError):
    pass


def _port_busy(port: int) -> bool:
    try:
        with socket.socket() as sock:
            sock.settimeout(0.3)
            return sock.connect_ex(("127.0.0.1", port)) == 0
    except OSError:
        return False


def _load_overrides(path: Path) -> dict[str, Any]:
    return load_plugin_overrides(path)


class Collector:
    """One DigestService instance on plugin-owned data."""

    def __init__(
        self,
        active_data: Path,
        log_dir: Path,
        env_file: Path | None,
        settings_path: Path,
    ) -> None:
        self.active_data = active_data
        self.log_dir = log_dir
        self.env_file = env_file
        self.settings_path = settings_path
        self.service: Any = None
        self.thread: threading.Thread | None = None
        self.stop_event = threading.Event()
        self.error = ""
        self.started_at = 0.0
        self.last_tick = 0.0
        self.last_error = ""

    def _settings(self) -> Settings:
        settings = Settings.from_env(env_file=self.env_file)
        overrides = dict(_load_overrides(self.settings_path))
        if "qq_enabled" in overrides:
            overrides["onebot_enabled"] = bool(overrides.pop("qq_enabled"))
        if "groups" in overrides:
            overrides["group_whitelist"] = overrides.pop("groups")
        if overrides:
            allowed = {
                "onebot_enabled",
                "group_whitelist",
                "dingtalk_enabled",
                "dingtalk_group_whitelist",
                "wechat_enabled",
                "wechat_group_whitelist",
                "wechat_group_aliases",
                "wechat_dir",
                "wechat_scan_interval_seconds",
                "chaoxing_enabled",
                "chaoxing_group_whitelist",
                "lab_rules",
                "deadline_reminders_enabled",
                "deadline_morning",
                "community_telemetry",
                "catchup_enabled",
                "catchup_hours",
                "candidate_push_enabled",
                "weekly_review_enabled",
                "quiet_hours",
                "push_daily_budget",
                "window_minutes",
                "poll_seconds",
            }
            settings = replace(
                settings,
                **{key: value for key, value in overrides.items() if key in allowed},
            )
        cookie = self.active_data / "chaoxing.cookie"
        cookie_text = ""
        if cookie.is_file():
            try:
                cookie_text = cookie.read_text(encoding="utf-8").strip()
            except OSError:
                cookie_text = ""
        wechat_key_path = self.active_data / "wechat.key"
        wechat_key = ""
        if wechat_key_path.is_file():
            try:
                wechat_key = wechat_key_path.read_text(encoding="utf-8").strip()
            except OSError:
                wechat_key = ""
        return replace(
            settings,
            data_dir=self.active_data,
            log_dir=self.log_dir,
            web_enabled=False,
            patch_auto=False,
            floatball_enabled=False,
            napcat_qr_path=self.active_data / "qrcode.png",
            chaoxing_cookie=cookie_text or settings.chaoxing_cookie,
            wechat_key=wechat_key or settings.wechat_key,
            env_file=self.env_file,
        )

    def start(self) -> dict:
        if self.thread is not None and self.thread.is_alive():
            return self.status()
        busy = [port for port in COLLECTOR_PORTS if _port_busy(port)]
        if busy:
            raise CollectorError(f"端口被占用：{busy}；旧服务可能仍在运行")
        from noticehub.delivery.service import DigestService

        settings = self._settings()
        ensure_dirs(settings)
        setup_logging(settings.log_dir, level=logging.INFO, console=False)
        self.service = DigestService(settings)
        self.service.start()
        self.stop_event.clear()
        self.started_at = time.time()
        self.thread = threading.Thread(target=self._loop, name="plugin-collector", daemon=True)
        self.thread.start()
        LOGGER.info(
            "collector started data=%s onebot=%s dingtalk=%s wechat=%s chaoxing=%s",
            self.active_data,
            settings.onebot_enabled,
            settings.dingtalk_enabled,
            settings.wechat_enabled,
            settings.chaoxing_enabled,
        )
        return self.status()

    def _loop(self) -> None:
        assert self.service is not None
        poll = max(5, int(self.service.settings.poll_seconds or 20))
        ticks = 0
        while not self.stop_event.wait(poll):
            try:
                self.service.tick()
                self.last_tick = time.time()
                self.last_error = ""
                ticks += 1
                if ticks % max(1, int(60 / poll)) == 0:
                    status = self.status()
                    LOGGER.info(
                        "collector tick counts=%s readers=%s",
                        status.get("counts"),
                        status.get("readers"),
                    )
            except Exception as error:  # noqa: BLE001 - 单轮失败不结束采集
                self.last_error = str(error)[:300]
                LOGGER.exception("collector tick failed")

    def stop(self) -> None:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=8)
        self.thread = None
        if self.service is not None:
            try:
                self.service.stop()
            except Exception:  # noqa: BLE001 - 退出路径只记日志
                LOGGER.exception("collector stop failed")
            self.service = None

    def _readers(self, service: Any) -> dict:
        result: dict[str, Any] = {}
        for name in ("_dingtalk_reader", "_wechat_reader", "_chaoxing_reader"):
            reader = getattr(service, name, None)
            if reader is None:
                continue
            if name == "_chaoxing_reader":
                # 学习通保存同步结果在 settings，线程状态在 reader.thread。
                thread = reader.thread
                alive = thread is not None and thread.is_alive()
                sync = chaoxing_status(reader.settings)
                result["chaoxing_reader"] = {
                    "alive": alive,
                    "last_read_at": sync["last_sync_at"],
                    "last_error": sync["last_error"] if alive else "",
                }
                continue
            status = getattr(reader, "status", None)
            if isinstance(status, dict):
                result[name.lstrip("_")] = {
                    "alive": bool(getattr(reader, "is_alive", False)),
                    "scan_state": status.get("scan_state", ""),
                    "scan_stage": status.get("scan_stage", ""),
                    "last_read_at": status.get("last_read_at", ""),
                    "last_error": status.get("last_error", ""),
                }
            else:
                result[name.lstrip("_")] = {
                    "alive": bool(getattr(reader, "is_alive", False))
                }
        return result

    def status(self) -> dict:
        service = self.service
        settings = getattr(service, "settings", None)
        running = bool(self.thread is not None and self.thread.is_alive())
        counts: dict = {}
        if service is not None:
            try:
                counts = service.store.counts()
            except Exception:  # noqa: BLE001 - 状态查询不影响采集
                counts = {}
        return {
            "running": running,
            "dataDir": str(self.active_data),
            "startedAt": self.started_at,
            "lastTick": self.last_tick,
            "lastError": self.last_error,
            "channels": list(settings.push_channels()) if settings is not None else [],
            "counts": counts,
            "readers": self._readers(service) if service is not None else {},
            "onebot": bool(getattr(settings, "onebot_enabled", False)),
            "dingtalk": bool(getattr(settings, "dingtalk_enabled", False)),
            "wechat": bool(getattr(settings, "wechat_enabled", False)),
            "chaoxing": bool(getattr(settings, "chaoxing_enabled", False)),
            "web": bool(getattr(settings, "web_enabled", False)),
        }
