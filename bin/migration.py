"""P4a-real-2 migration dry-run.

The dry-run copies the legacy notice-hub data into the plugin data directory,
verifies counts/hashes, starts a sandbox sidecar against the migrated copy,
then rolls the pointer back to the baseline. It never stops the legacy
service and never writes to the legacy installation.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import legacy_io

MODE = "p4a-real-3"
MIGRATION_DIR = "migration"
RUNS_DIR = "runs"
CURRENT_NAME = "current.json"
BASELINE = "baseline"
MIGRATED = "migrated"
ACTIVE = "active"
LEGACY = "legacy"
APPLY_CONFIRM = "MIGRATE"
LEGACY_PORTS = (8765, 8766)
SIDECAR = Path(__file__).resolve().parent / "noticehub_sidecar.py"
HEALTH_TIMEOUT_SECONDS = 20.0


class MigrationError(RuntimeError):
    pass


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _port_listening(port: int = 8766) -> bool:
    try:
        with socket.socket() as sock:
            sock.settimeout(0.3)
            return sock.connect_ex(("127.0.0.1", port)) == 0
    except OSError:
        return False


def legacy_ports() -> dict[str, bool]:
    return {str(port): _port_listening(port) for port in LEGACY_PORTS}


def legacy_service_running() -> bool:
    return any(legacy_ports().values())


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def _root(data_dir: Path) -> Path:
    return data_dir / MIGRATION_DIR


def _run_root(data_dir: Path, run_id: str) -> Path:
    return _root(data_dir) / RUNS_DIR / run_id


def _current(data_dir: Path) -> dict | None:
    return _read_json(_root(data_dir) / CURRENT_NAME)


def _write_current(data_dir: Path, run_id: str, active: str, **extra) -> dict:
    payload = {
        "schemaVersion": 1,
        "mode": MODE,
        "runId": run_id,
        "active": active,
        "updatedAt": _now(),
        **extra,
    }
    _write_json(_root(data_dir) / CURRENT_NAME, payload)
    _write_json(_run_root(data_dir, run_id) / CURRENT_NAME, payload)
    return payload


def _source_bytes(data_dir: Path) -> int:
    total = 0
    for path in (
        data_dir / "digest.sqlite3",
        data_dir / "source-media" / "index.sqlite3",
    ):
        if path.is_file():
            total += path.stat().st_size
    total += sum(path.stat().st_size for path in (data_dir / "source-media").glob("*.blob"))
    return total


def _media_index_present(data_dir: Path) -> bool:
    return (data_dir / "source-media" / "index.sqlite3").is_file()


def _blob_names(data_dir: Path) -> list[str]:
    try:
        return sorted(path.name for path in (data_dir / "source-media").glob("*.blob"))
    except OSError:
        return []


def preflight(legacy: legacy_io.LegacySource | None, plugin_data_dir: Path, app_version: str = "") -> dict:
    if legacy is None:
        return {
            "ok": False,
            "mode": MODE,
            "dryRun": True,
            "stopsLegacy": False,
            "canRun": False,
            "sourceReady": False,
            "error": "未找到旧群务台安装或 data/digest.sqlite3",
        }
    try:
        counts = legacy_io.database_counts(legacy.data_dir / "digest.sqlite3")
    except Exception as error:  # noqa: BLE001 - 返回可操作错误
        return {
            "ok": False,
            "mode": MODE,
            "dryRun": True,
            "stopsLegacy": False,
            "canRun": False,
            "sourceReady": False,
            "error": f"读取旧库失败：{error}",
        }
    source_bytes = _source_bytes(legacy.data_dir)
    estimate = source_bytes * 2 + 10 * 1024 * 1024
    try:
        if not plugin_data_dir.exists():
            plugin_data_dir.mkdir(parents=True, exist_ok=True)
        free = shutil.disk_usage(plugin_data_dir).free
    except OSError:
        free = 0
    blobs = legacy_io.count_blobs(legacy.data_dir / "source-media")
    ports = legacy_ports()
    try:
        applied = active_source(plugin_data_dir) is not None
    except MigrationError:
        applied = False
    # Once applied, the plugin's own collector owns 8765, so a listening port
    # is no longer evidence that the legacy service is still running.
    stopped = not any(ports.values()) or applied
    return {
        "ok": True,
        "mode": MODE,
        "dryRun": True,
        "stopsLegacy": False,
        "canRun": free >= estimate,
        "canApply": free >= estimate and stopped and not applied,
        "applied": applied,
        "sourceReady": True,
        "source": {
            "installName": legacy.install_dir.name,
            "appVersion": app_version,
        },
        "counts": counts,
        "blobs": blobs,
        "mediaIndexPresent": _media_index_present(legacy.data_dir),
        "disk": {
            "freeBytes": free,
            "estimatedNeedBytes": estimate,
            "ok": free >= estimate,
        },
        "legacyPortListening": _port_listening(8766),
        "legacyPorts": ports,
        "legacyStopped": stopped,
        "note": "演练只复制到插件数据目录，不停止旧群务台、不修改旧库；正式迁移要求旧服务已停止。",
    }


def _verify_counts(expected: dict, actual: dict, label: str) -> None:
    if int(expected.get("total") or 0) != int(actual.get("total") or 0):
        raise MigrationError(f"{label} 待办数不一致")
    if int(expected.get("maxId") or 0) != int(actual.get("maxId") or 0):
        raise MigrationError(f"{label} 最大 ID 不一致")
    if {str(k): int(v) for k, v in (expected.get("byStatus") or {}).items()} != {
        str(k): int(v) for k, v in (actual.get("byStatus") or {}).items()
    }:
        raise MigrationError(f"{label} 状态计数不一致")


def _verify_sandbox_stats(expected: dict, stats: dict, label: str) -> None:
    by_status = {str(k): int(v) for k, v in (expected.get("byStatus") or {}).items()}
    for key in ("candidate", "open", "done", "dismissed", "expired"):
        if int(stats.get(key) or 0) != by_status.get(key, 0):
            raise MigrationError(f"{label} 的 {key} 计数不一致")


def _probe_marker(path: Path) -> str:
    if not path.is_file():
        return ""
    connection = sqlite3.connect(
        path.resolve().as_uri() + "?mode=ro", uri=True, timeout=15
    )
    try:
        row = connection.execute(
            "SELECT marker FROM plugin_migration_probe LIMIT 1"
        ).fetchone()
        return str(row[0]) if row else ""
    except sqlite3.Error:
        return ""
    finally:
        connection.close()


def _add_probe(path: Path, marker: str) -> None:
    connection = sqlite3.connect(path, timeout=15)
    try:
        connection.execute(
            "CREATE TABLE IF NOT EXISTS plugin_migration_probe(marker TEXT NOT NULL)"
        )
        connection.execute("DELETE FROM plugin_migration_probe")
        connection.execute("INSERT INTO plugin_migration_probe(marker) VALUES (?)", (marker,))
        connection.commit()
    finally:
        connection.close()


def _sample_blob_hashes(data_dir: Path, limit: int = 5) -> dict[str, str]:
    names = _blob_names(data_dir)[:limit]
    return {
        name: legacy_io.file_signature(data_dir / "source-media" / name)["sha256"]
        for name in names
    }


def _http_json(port: int, path: str, token: str, method: str = "GET", body: bytes | None = None) -> tuple[int, dict]:
    headers = {"X-Token": token}
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", data=body, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, {"raw": raw[:200]}


def sandbox_check(work_dir: Path, data_dir: Path, app_version: str = "") -> dict:
    """Start the real sidecar against a copied data directory and query its board."""
    if not (data_dir / "digest.sqlite3").is_file():
        raise MigrationError("沙箱数据缺少 digest.sqlite3")
    work_dir.mkdir(parents=True, exist_ok=True)
    install = work_dir / "install"
    plugin_data = work_dir / "plugin-data"
    log_file = work_dir / "sidecar.log"
    install.mkdir(parents=True, exist_ok=True)
    plugin_data.mkdir(parents=True, exist_ok=True)
    (install / ".env").write_text(f"NOTICEHUB_DATA_DIR={data_dir}\n", encoding="utf-8")
    token = "sandbox-" + uuid.uuid4().hex
    port = _free_port()
    env = os.environ.copy()
    env.pop("NOTICEHUB_ROOT", None)
    env["NOTICEHUB_HOME"] = str(install)
    process = subprocess.Popen(
        [
            sys.executable,
            str(SIDECAR),
            "--port",
            str(port),
            "--log-file",
            str(log_file),
            "--data-dir",
            str(plugin_data),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        text=True,
        env=env,
    )
    assert process.stdin is not None
    process.stdin.write(token + "\n")
    process.stdin.flush()
    try:
        deadline = time.time() + HEALTH_TIMEOUT_SECONDS
        health: dict = {}
        while time.time() < deadline:
            try:
                status, payload = _http_json(port, "/health", token)
                if status == 200:
                    health = payload
                    break
            except Exception:  # noqa: BLE001 - 启动期重试
                pass
            time.sleep(0.15)
        if not health:
            raise MigrationError("沙箱 sidecar 健康检查超时")
        status, tasks = _http_json(port, "/api/tasks", token)
        if status != 200:
            raise MigrationError(f"沙箱看板读取失败：{tasks.get('error') or status}")
        return {
            "ok": True,
            "stats": tasks.get("stats") or {},
            "groupCounts": {
                key: len(tasks.get("groups", {}).get(key) or [])
                for key in ("candidates", "today", "week", "later", "done", "pinned")
            },
            "readOnly": bool(tasks.get("readOnly")),
            "mode": tasks.get("mode"),
            "sourceReady": bool(health.get("sourceReady")),
        }
    finally:
        try:
            process.stdin.write("shutdown\n")
            process.stdin.flush()
        except Exception:  # noqa: BLE001
            pass
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def active_source(plugin_data_dir: Path) -> Path | None:
    """Return the plugin-owned production data directory, if the gate passed.

    Only an applied run may override the legacy source. Dry-run pointers keep
    the sidecar on the legacy installation.
    """
    current = _current(plugin_data_dir)
    if not current or not bool(current.get("applied")):
        return None
    if str(current.get("active") or "") != ACTIVE:
        return None
    run_id = str(current.get("runId") or "")
    data_dir = _run_root(plugin_data_dir, run_id) / ACTIVE / "data"
    if not (data_dir / "digest.sqlite3").is_file():
        raise MigrationError("迁移后的插件数据目录缺少 digest.sqlite3")
    return data_dir


def apply(
    legacy: legacy_io.LegacySource | None,
    plugin_data_dir: Path,
    app_version: str = "",
    confirm: str = "",
) -> dict:
    """Hard migration gate: freeze legacy, build the plugin-owned active copy.

    The legacy installation is never written. The caller must have stopped the
    legacy service; ports 8765/8766 must be free so the copy is cold and the
    plugin cannot accidentally run beside the old collector.
    """
    if confirm != APPLY_CONFIRM:
        raise MigrationError(f"正式迁移需要确认码 {APPLY_CONFIRM}")
    if active_source(plugin_data_dir) is not None:
        raise MigrationError("已经正式迁移；如需回滚请使用回滚操作")
    pre = preflight(legacy, plugin_data_dir, app_version)
    if legacy is None or not pre.get("canRun"):
        raise MigrationError(pre.get("error") or "预检未通过")
    if legacy_service_running():
        raise MigrationError("旧服务仍在运行（8765/8766），请先停止旧群务台")
    run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    run_root = _run_root(plugin_data_dir, run_id)
    baseline_data = run_root / BASELINE / "data"
    active_data = run_root / ACTIVE / "data"
    steps: list[dict] = []

    def step(name: str, status: str, detail: str = "") -> None:
        steps.append({"name": name, "status": status, "detail": detail, "at": _now()})

    legacy_before = {
        "digest": legacy_io.file_signature(legacy.data_dir / "digest.sqlite3"),
        "media": legacy_io.file_signature(legacy.data_dir / "source-media" / "index.sqlite3"),
    }
    try:
        step("preflight", "passed", "旧服务已停止，源库可读")
        legacy_io.copy_snapshot(legacy.data_dir, baseline_data)
        legacy_io.copy_config(legacy, run_root / BASELINE / "config")
        baseline_counts = legacy_io.database_counts(baseline_data / "digest.sqlite3")
        baseline_blobs = legacy_io.count_blobs(baseline_data / "source-media")
        if baseline_counts != pre["counts"] or baseline_blobs != pre["blobs"]:
            raise MigrationError("冷快照计数与预检不一致，旧服务可能仍在写入")
        step("snapshot", "passed", "baseline 冷快照已生成")

        shutil.copytree(run_root / BASELINE, run_root / ACTIVE)
        _add_probe(active_data / "digest.sqlite3", run_id)
        active_counts = legacy_io.database_counts(active_data / "digest.sqlite3")
        _verify_counts(baseline_counts, active_counts, "active")
        if _probe_marker(baseline_data / "digest.sqlite3"):
            raise MigrationError("baseline 不应包含迁移标记")
        if _probe_marker(active_data / "digest.sqlite3") != run_id:
            raise MigrationError("active 缺少迁移标记")
        step("stage", "passed", "active 已生成并写入标记")

        baseline_hashes = _sample_blob_hashes(baseline_data)
        active_hashes = _sample_blob_hashes(active_data)
        active_blobs = legacy_io.count_blobs(active_data / "source-media")
        if baseline_blobs != active_blobs:
            raise MigrationError("媒体文件数不一致")
        if baseline_hashes != active_hashes:
            raise MigrationError("媒体抽样哈希不一致")
        step("verify", "passed", "计数与媒体抽样一致")

        active_sandbox = sandbox_check(run_root / "sandbox-active", active_data, app_version)
        if int(active_sandbox["stats"].get("total") or 0) != int(baseline_counts["total"]):
            raise MigrationError("迁移后沙箱看板计数不一致")
        _verify_sandbox_stats(baseline_counts, active_sandbox["stats"], "sandbox-active")
        step("start_new", "passed", "沙箱 sidecar 读取 active 成功")

        legacy_after = {
            "digest": legacy_io.file_signature(legacy.data_dir / "digest.sqlite3"),
            "media": legacy_io.file_signature(legacy.data_dir / "source-media" / "index.sqlite3"),
        }
        if legacy_before != legacy_after:
            raise MigrationError("旧库在迁移期间发生变化")
        step("legacy_check", "passed", "旧库与媒体索引未变")

        current = _write_current(
            plugin_data_dir,
            run_id,
            ACTIVE,
            applied=True,
            appliedAt=_now(),
            previousActive=str((_current(plugin_data_dir) or {}).get("active") or ""),
        )
        payload = {
            "schemaVersion": 1,
            "mode": MODE,
            "runId": run_id,
            "state": "applied",
            "applied": True,
            "active": ACTIVE,
            "startedAt": steps[0]["at"],
            "finishedAt": _now(),
            "source": pre["source"],
            "counts": baseline_counts,
            "blobs": baseline_blobs,
            "baseline": {
                "counts": baseline_counts,
                "blobs": baseline_blobs,
                "probe": False,
                "blobHashes": baseline_hashes,
            },
            "activeData": {
                "path": str(active_data),
                "counts": active_counts,
                "blobs": active_blobs,
                "probe": run_id,
                "blobHashes": active_hashes,
                "sandbox": active_sandbox,
            },
            "checks": {
                "countsEqual": True,
                "maxIdEqual": True,
                "blobsEqual": baseline_hashes == active_hashes,
                "legacyUnchanged": True,
                "legacyStopped": True,
                "newDataPreserved": True,
                "merged": False,
                "active": ACTIVE,
            },
            "pointer": current,
            "steps": steps,
            "note": "正式迁移完成：插件数据目录成为唯一新源；旧安装保持原样，可回滚到旧源。",
        }
        _write_json(run_root / "migration.json", payload)
        return payload
    except Exception as error:  # noqa: BLE001 - 失败必须留下诊断且不切换指针
        step("failed", "failed", str(error)[:300])
        previous = _current(plugin_data_dir) or {}
        payload = {
            "schemaVersion": 1,
            "mode": MODE,
            "runId": run_id,
            "state": "failed",
            "applied": False,
            "active": str(previous.get("active") or ""),
            "startedAt": steps[0]["at"] if steps else _now(),
            "finishedAt": _now(),
            "source": pre.get("source") or {},
            "preflight": pre,
            "counts": pre.get("counts") or {},
            "blobs": pre.get("blobs") or 0,
            "steps": steps,
            "error": str(error)[:500],
            "checks": {"legacyUnchanged": None, "newDataPreserved": None, "merged": False},
        }
        _write_json(run_root / "migration.json", payload)
        if previous:
            try:
                _write_current(
                    plugin_data_dir,
                    str(previous.get("runId") or run_id),
                    str(previous.get("active") or ""),
                    applied=bool(previous.get("applied")),
                    failedAt=_now(),
                )
            except OSError:
                pass
        raise MigrationError(str(error)) from error


def run_dry_run(
    legacy: legacy_io.LegacySource | None,
    plugin_data_dir: Path,
    app_version: str = "",
) -> dict:
    pre = preflight(legacy, plugin_data_dir, app_version)
    if legacy is None or not pre.get("canRun"):
        raise MigrationError(pre.get("error") or "预检未通过")
    run_id = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    run_root = _run_root(plugin_data_dir, run_id)
    baseline_data = run_root / BASELINE / "data"
    migrated_data = run_root / MIGRATED / "data"
    steps: list[dict] = []

    def step(name: str, status: str, detail: str = "") -> None:
        steps.append({"name": name, "status": status, "detail": detail, "at": _now()})

    legacy_before = {
        "digest": legacy_io.file_signature(legacy.data_dir / "digest.sqlite3"),
        "media": legacy_io.file_signature(legacy.data_dir / "source-media" / "index.sqlite3"),
    }
    try:
        step("preflight", "passed", "源库可读")
        legacy_io.copy_snapshot(legacy.data_dir, baseline_data)
        legacy_io.copy_config(legacy, run_root / BASELINE / "config")
        baseline_counts = legacy_io.database_counts(baseline_data / "digest.sqlite3")
        baseline_blobs = legacy_io.count_blobs(baseline_data / "source-media")
        source_moved = baseline_counts != pre["counts"] or baseline_blobs != pre["blobs"]
        step(
            "snapshot",
            "passed" if not source_moved else "warning",
            "baseline 已生成"
            + ("；源库在预检后发生变化，以快照计数为准" if source_moved else ""),
        )

        shutil.copytree(run_root / BASELINE, run_root / MIGRATED)
        _add_probe(migrated_data / "digest.sqlite3", run_id)
        migrated_counts = legacy_io.database_counts(migrated_data / "digest.sqlite3")
        _verify_counts(baseline_counts, migrated_counts, "migrated")
        baseline_probe = _probe_marker(baseline_data / "digest.sqlite3")
        migrated_probe = _probe_marker(migrated_data / "digest.sqlite3")
        if baseline_probe:
            raise MigrationError("baseline 不应包含迁移标记")
        if migrated_probe != run_id:
            raise MigrationError("migrated 缺少迁移标记")
        step("stage", "passed", "migrated 已生成并写入标记")

        baseline_hashes = _sample_blob_hashes(baseline_data)
        migrated_hashes = _sample_blob_hashes(migrated_data)
        migrated_blobs = legacy_io.count_blobs(migrated_data / "source-media")
        if baseline_blobs != migrated_blobs:
            raise MigrationError("媒体文件数不一致")
        if baseline_hashes != migrated_hashes:
            raise MigrationError("媒体抽样哈希不一致")
        step("verify", "passed", "计数与媒体抽样一致")

        _write_current(plugin_data_dir, run_id, MIGRATED, migratedAt=_now())
        migrated_sandbox = sandbox_check(run_root / "sandbox-migrated", migrated_data, app_version)
        if int(migrated_sandbox["stats"].get("total") or 0) != int(baseline_counts["total"]):
            raise MigrationError("迁移后沙箱看板计数不一致")
        _verify_sandbox_stats(baseline_counts, migrated_sandbox["stats"], "sandbox-migrated")
        step("start_new", "passed", "沙箱 sidecar 读取 migrated 成功")

        _write_current(plugin_data_dir, run_id, BASELINE, rolledBackAt=_now())
        baseline_sandbox = sandbox_check(run_root / "sandbox-baseline", baseline_data, app_version)
        if int(baseline_sandbox["stats"].get("total") or 0) != int(baseline_counts["total"]):
            raise MigrationError("回滚后沙箱看板计数不一致")
        _verify_sandbox_stats(baseline_counts, baseline_sandbox["stats"], "sandbox-baseline")
        if _probe_marker(baseline_data / "digest.sqlite3"):
            raise MigrationError("回滚后的 baseline 不应包含迁移标记")
        if _probe_marker(migrated_data / "digest.sqlite3") != run_id:
            raise MigrationError("迁移后的数据未保留")
        step("rollback", "passed", "指针回到 baseline，新数据保留不合并")

        legacy_after = {
            "digest": legacy_io.file_signature(legacy.data_dir / "digest.sqlite3"),
            "media": legacy_io.file_signature(legacy.data_dir / "source-media" / "index.sqlite3"),
        }
        legacy_unchanged = legacy_before == legacy_after
        step(
            "legacy_check",
            "passed" if legacy_unchanged else "warning",
            "旧库与媒体索引未变"
            if legacy_unchanged
            else "旧服务仍在运行，源库可能自行变化；本次未写入旧库",
        )

        payload = {
            "schemaVersion": 1,
            "mode": MODE,
            "runId": run_id,
            "state": "passed",
            "active": BASELINE,
            "startedAt": steps[0]["at"],
            "finishedAt": _now(),
            "source": pre["source"],
            "preflight": pre,
            "counts": baseline_counts,
            "blobs": baseline_blobs,
            "sourceMovedDuringSnapshot": source_moved,
            "baseline": {
                "counts": baseline_counts,
                "blobs": baseline_blobs,
                "probe": bool(baseline_probe),
                "blobHashes": baseline_hashes,
            },
            "migrated": {
                "counts": migrated_counts,
                "blobs": migrated_blobs,
                "probe": migrated_probe,
                "blobHashes": migrated_hashes,
            },
            "sandbox": {
                "migrated": migrated_sandbox,
                "baseline": baseline_sandbox,
            },
            "checks": {
                "countsEqual": True,
                "maxIdEqual": True,
                "blobsEqual": baseline_hashes == migrated_hashes,
                "legacyUnchanged": legacy_unchanged,
                "newDataPreserved": True,
                "merged": False,
                "active": BASELINE,
            },
            "steps": steps,
            "note": "演练完成：migrated 已生成并验证，随后回滚到 baseline；旧服务与旧库未被修改。",
        }
        _write_json(run_root / "migration.json", payload)
        return payload
    except Exception as error:  # noqa: BLE001 - 失败也要留下诊断
        step("failed", "failed", str(error)[:300])
        payload = {
            "schemaVersion": 1,
            "mode": MODE,
            "runId": run_id,
            "state": "failed",
            "active": BASELINE if (baseline_data / "digest.sqlite3").is_file() else "none",
            "startedAt": steps[0]["at"] if steps else _now(),
            "finishedAt": _now(),
            "source": pre.get("source") or {},
            "preflight": pre,
            "counts": pre.get("counts") or {},
            "blobs": pre.get("blobs") or 0,
            "steps": steps,
            "error": str(error)[:500],
            "checks": {"legacyUnchanged": None, "newDataPreserved": None, "merged": False},
        }
        _write_json(run_root / "migration.json", payload)
        # 失败时确保插件指针不指向未验证的新数据。
        try:
            active = BASELINE if (baseline_data / "digest.sqlite3").is_file() else "none"
            _write_current(plugin_data_dir, run_id, active, failedAt=_now())
        except OSError:
            pass
        raise MigrationError(str(error)) from error


def status(plugin_data_dir: Path) -> dict:
    current = _current(plugin_data_dir)
    ports = legacy_ports()
    if not current:
        return {
            "ok": True,
            "mode": MODE,
            "hasRun": False,
            "active": "",
            "applied": False,
            "legacyPorts": ports,
            "legacyStopped": not any(ports.values()),
            "canRollback": False,
            "note": "还没有迁移演练记录。",
        }
    run_id = str(current.get("runId") or "")
    run_root = _run_root(plugin_data_dir, run_id)
    migration = _read_json(run_root / "migration.json") or {}
    applied = bool(current.get("applied"))
    active = str(current.get("active") or "")
    active_path = ""
    if applied and active == ACTIVE:
        try:
            active_path = str(active_source(plugin_data_dir) or "")
        except MigrationError:
            active_path = ""
    # 8765 belongs to the plugin collector once applied; only 8766 can still
    # indicate a legacy web service running beside it.
    legacy_stopped = not any(ports.values()) or (applied and not ports.get("8766"))
    return {
        "ok": True,
        "mode": MODE,
        "hasRun": True,
        "active": active,
        "applied": applied,
        "activeSource": active_path,
        "legacyPorts": ports,
        "legacyStopped": legacy_stopped,
        "canRollback": bool(applied or migration.get("state") == "passed"),
        "runId": run_id,
        "state": migration.get("state") or "",
        "source": migration.get("source") or {},
        "preflight": migration.get("preflight") or {},
        "counts": migration.get("counts") or {},
        "blobs": migration.get("blobs") or 0,
        "sourceMovedDuringSnapshot": bool(migration.get("sourceMovedDuringSnapshot")),
        "baseline": migration.get("baseline") or {},
        "migrated": migration.get("migrated") or {},
        "sandbox": migration.get("sandbox") or {},
        "checks": migration.get("checks") or {},
        "steps": migration.get("steps") or [],
        "error": migration.get("error") or "",
        "updatedAt": current.get("updatedAt") or "",
        "note": migration.get("note") or "演练记录已读取。",
    }


def rollback(plugin_data_dir: Path, app_version: str = "") -> dict:
    current = _current(plugin_data_dir)
    if not current:
        raise MigrationError("还没有可回滚的迁移记录")
    run_id = str(current.get("runId") or "")
    run_root = _run_root(plugin_data_dir, run_id)
    if bool(current.get("applied")):
        # Real migration rollback: stop using the plugin copy and point back to
        # the untouched legacy installation. The old service must be restarted
        # by the operator afterwards.
        _write_current(
            plugin_data_dir,
            run_id,
            LEGACY,
            applied=False,
            rolledBackAt=_now(),
        )
        payload = status(plugin_data_dir)
        payload["rolledBack"] = True
        payload["restartLegacy"] = True
        payload["note"] = "已回滚到旧数据源；请重新启动旧群务台服务。"
        return payload
    baseline_data = run_root / BASELINE / "data"
    if not (baseline_data / "digest.sqlite3").is_file():
        raise MigrationError("baseline 数据不存在，无法回滚")
    baseline_sandbox = sandbox_check(run_root / "sandbox-rollback", baseline_data, app_version)
    _write_current(plugin_data_dir, run_id, BASELINE, applied=False, rolledBackAt=_now())
    payload = status(plugin_data_dir)
    payload["rolledBack"] = True
    payload["sandbox"]["rollback"] = baseline_sandbox
    return payload
