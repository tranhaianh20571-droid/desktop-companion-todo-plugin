"""Shared, read-only access to a legacy notice-hub installation.

Only non-secret configuration keys are retained. Database copies use SQLite's
backup API from a read-only source connection; the source is never opened for
writing.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
from dataclasses import dataclass
from pathlib import Path

DISCOVERY_SUFFIXES = ("DATA_DIR", "GROUP_ALIASES", "WECHAT_GROUP_ALIASES")
SECRET_MARKERS = (
    "TOKEN",
    "SECRET",
    "KEY",
    "COOKIE",
    "PASSWORD",
    "WEBHOOK",
    "OPENID",
    "APPID",
    "UID",
    "SELF_QQ",
)
CONFIG_PREFIXES = ("NOTICEHUB_", "QQ_DIGEST_")
NON_SECRET_KEYS = {
    "GROUPS",
    "GROUP_ALIASES",
    "WECHAT_GROUP_ALIASES",
    "DINGTALK_ENABLED",
    "DINGTALK_GROUP_WHITELIST",
    "DINGTALK_SCAN_INTERVAL_SECONDS",
    "WECHAT_ENABLED",
    "WECHAT_GROUP_WHITELIST",
    "WECHAT_SCAN_INTERVAL_SECONDS",
    "CHAOXING_ENABLED",
    "CHAOXING_GROUP_WHITELIST",
    "CHAOXING_SCAN_INTERVAL_SECONDS",
    "LAB_RULES",
    "DEADLINE_REMINDERS_ENABLED",
    "DEADLINE_MORNING",
    "QUIET_HOURS",
    "IMMEDIATE_GROUPS",
    "QUIET_GROUPS",
    "OFFICIAL_BOT_ENABLED",
    "FLOATBALL_ENABLED",
    "COMMUNITY_TELEMETRY",
    "UPDATE_CHANNEL",
}


@dataclass
class LegacySource:
    install_dir: Path
    data_dir: Path
    env_file: Path | None
    env: dict[str, str]


def _is_secret(key: str) -> bool:
    upper = key.upper()
    return any(marker in upper for marker in SECRET_MARKERS)


def read_env_file(path: Path, *, mode: str = "discovery") -> dict[str, str]:
    """Parse a .env without retaining secret values.

    discovery: only DATA_DIR / GROUP_ALIASES / WECHAT_GROUP_ALIASES.
    config: non-secret keys starting with NOTICEHUB_/QQ_DIGEST_ or in the allowlist.
    """
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    try:
        text = path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return values
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if not key:
            continue
        if mode == "discovery":
            if not any(key.endswith(suffix) for suffix in DISCOVERY_SUFFIXES):
                continue
        else:
            if _is_secret(key):
                continue
            upper = key.upper()
            if not (
                upper.startswith(CONFIG_PREFIXES)
                or upper in NON_SECRET_KEYS
                or any(upper.endswith(suffix) for suffix in DISCOVERY_SUFFIXES)
            ):
                continue
        values[key] = value.strip().strip("\"'")
    return values


def env_value(values: dict[str, str], suffix: str, default: str = "") -> str:
    for prefix in ("NOTICEHUB_", "QQ_DIGEST_"):
        key = prefix + suffix
        if key in values:
            return str(values[key])
    return default


def find_legacy() -> LegacySource | None:
    candidates: list[Path] = []
    explicit = os.environ.get("NOTICEHUB_HOME") or os.environ.get("PET_NOTICEHUB_HOME")
    if explicit:
        candidates.append(Path(explicit).expanduser())
    local_app = os.environ.get("LOCALAPPDATA")
    if local_app:
        programs = Path(local_app) / "Programs"
        for pattern in ("notice-hub-*", "QQ-Notice-Hub*"):
            try:
                found = sorted(
                    (path for path in programs.glob(pattern) if path.is_dir()),
                    key=lambda path: path.name.lower(),
                    reverse=True,
                )
            except OSError:
                found = []
            candidates.extend(found)
    seen: set[str] = set()
    for candidate in candidates:
        key = str(candidate.resolve()).lower()
        if key in seen:
            continue
        seen.add(key)
        env_file = candidate / ".env"
        env = read_env_file(env_file, mode="discovery")
        data_text = env_value(env, "DATA_DIR").strip()
        data_dir = Path(data_text).expanduser() if data_text else candidate / "data"
        if (data_dir / "digest.sqlite3").is_file():
            return LegacySource(
                install_dir=candidate,
                data_dir=data_dir,
                env_file=env_file if env_file.is_file() else None,
                env=env,
            )
    for name in ("NOTICEHUB_DATA_DIR", "QQ_DIGEST_DATA_DIR"):
        value = os.environ.get(name, "").strip()
        if not value:
            continue
        data_dir = Path(value).expanduser()
        if (data_dir / "digest.sqlite3").is_file():
            return LegacySource(
                install_dir=data_dir.parent,
                data_dir=data_dir,
                env_file=None,
                env={},
            )
    return None


def backup_database(source: Path, destination: Path) -> None:
    if not source.is_file():
        raise FileNotFoundError(f"missing database: {source.name}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        destination.unlink()
    source_connection = sqlite3.connect(
        source.resolve().as_uri() + "?mode=ro", uri=True, timeout=15
    )
    try:
        target_connection = sqlite3.connect(destination, timeout=15)
        try:
            source_connection.backup(target_connection)
            row = target_connection.execute("PRAGMA integrity_check").fetchone()
            if not row or str(row[0]).lower() != "ok":
                raise RuntimeError(f"integrity check failed: {source.name}")
        finally:
            target_connection.close()
    finally:
        source_connection.close()


def count_blobs(media_dir: Path) -> int:
    try:
        return sum(1 for _ in media_dir.glob("*.blob"))
    except OSError:
        return 0


def copy_media(source_data: Path, destination_data: Path) -> int:
    media = source_data / "source-media"
    target = destination_data / "source-media"
    target.mkdir(parents=True, exist_ok=True)
    if (media / "index.sqlite3").is_file():
        backup_database(media / "index.sqlite3", target / "index.sqlite3")
    count = 0
    try:
        blobs = list(media.glob("*.blob"))
    except OSError:
        blobs = []
    for blob in blobs:
        temporary = target / (blob.name + ".tmp")
        final = target / blob.name
        try:
            shutil.copy2(blob, temporary)
            os.replace(temporary, final)
            count += 1
        except OSError:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
    return count


def copy_snapshot(source_data: Path, destination_data: Path) -> dict:
    destination_data.mkdir(parents=True, exist_ok=True)
    backup_database(source_data / "digest.sqlite3", destination_data / "digest.sqlite3")
    blobs = copy_media(source_data, destination_data)
    # Local collector state that is not part of the database. Copied as local
    # data only; never packaged into the plugin zip.
    for name in ("chaoxing.cookie",):
        source = source_data / name
        if source.is_file():
            shutil.copy2(source, destination_data / name)
    return {"blobs": blobs}


def database_counts(path: Path) -> dict:
    """Read task counts from a database without creating or migrating it."""
    if not path.is_file():
        raise FileNotFoundError(f"missing database: {path.name}")
    connection = sqlite3.connect(
        path.resolve().as_uri() + "?mode=ro", uri=True, timeout=15
    )
    try:
        integrity = connection.execute("PRAGMA integrity_check").fetchone()
        if not integrity or str(integrity[0]).lower() != "ok":
            raise RuntimeError("integrity check failed")
        total = int(connection.execute("SELECT COUNT(*) FROM tasks").fetchone()[0])
        max_id = int(connection.execute("SELECT COALESCE(MAX(id), 0) FROM tasks").fetchone()[0])
        by_status = {
            str(row[0]): int(row[1])
            for row in connection.execute("SELECT status, COUNT(*) FROM tasks GROUP BY status")
        }
    finally:
        connection.close()
    return {"total": total, "maxId": max_id, "byStatus": by_status}


def file_signature(path: Path) -> dict:
    if not path.is_file():
        return {"exists": False}
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    stat = path.stat()
    return {
        "exists": True,
        "size": stat.st_size,
        "mtimeNs": stat.st_mtime_ns,
        "sha256": digest,
    }


def copy_config(source: LegacySource, destination_dir: Path) -> dict:
    """Copy only non-secret settings; never copy .env or secrets."""
    destination_dir.mkdir(parents=True, exist_ok=True)
    settings = (
        read_env_file(source.env_file, mode="config") if source.env_file else {}
    )
    payload = {
        "schemaVersion": 1,
        "source": "legacy-noticehub",
        "settings": settings,
        "keyCount": len(settings),
    }
    (destination_dir / "legacy-config.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return payload


def probe_present(path: Path) -> bool:
    if not path.is_file():
        return False
    connection = sqlite3.connect(
        path.resolve().as_uri() + "?mode=ro", uri=True, timeout=15
    )
    try:
        row = connection.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='plugin_migration_probe'"
        ).fetchone()
        return bool(row and int(row[0]) > 0)
    finally:
        connection.close()
