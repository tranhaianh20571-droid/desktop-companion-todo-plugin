"""Plugin-owned "important" flag for todo tasks.

The flag lives in the plugin active DB only, in its own table. Like
``todo_order`` it never touches the upstream notice-hub schema or
``PRAGMA user_version``, so an older package or a legacy install can still open
the database, and a read-only snapshot without the table simply reports "no
task is important".

Only the plugin active DB is ever written: the legacy source library and the
read-only snapshot are opened read-only at most.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from pathlib import Path

TABLE = "plugin_todo_flags"


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _connect(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(str(path), timeout=15)
    connection.execute("PRAGMA foreign_keys=ON")
    return connection


def _open_readonly(path: Path) -> sqlite3.Connection | None:
    """Open a snapshot copy for reading only; a missing/locked DB means no flags."""
    target = Path(path)
    if not target.is_file():
        return None
    try:
        uri = target.resolve().as_uri() + "?mode=ro"
        return sqlite3.connect(uri, uri=True, timeout=5)
    except (OSError, sqlite3.Error):
        try:
            return sqlite3.connect(str(target), timeout=5)
        except sqlite3.Error:
            return None


def _has_table(connection: sqlite3.Connection) -> bool:
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (TABLE,)
    ).fetchone()
    return row is not None


def ensure_schema(path: Path) -> None:
    """Create the flag table in the active DB. Never called on legacy or snapshots."""
    connection = _connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            f"CREATE TABLE IF NOT EXISTS {TABLE} ("
            "task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,"
            "important INTEGER NOT NULL,"
            "updated_at TEXT NOT NULL)"
        )
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def read_flag_map(path: Path) -> dict[int, bool]:
    """Read every important flag from a snapshot copy.

    A missing table, a missing database or a read error all mean "no task is
    important": the flag is plugin-owned derived state, never a hard dependency
    of the board.
    """
    connection = _open_readonly(path)
    if connection is None:
        return {}
    try:
        if not _has_table(connection):
            return {}
        rows = connection.execute(f"SELECT task_id, important FROM {TABLE}").fetchall()
    except sqlite3.Error:
        return {}
    finally:
        connection.close()
    return {
        int(task_id): bool(important)
        for task_id, important in rows
        if int(task_id) > 0
    }


def is_important(path: Path, task_id: int) -> bool:
    """Whether one task carries the flag in an active DB. Never writes."""
    connection = _open_readonly(path)
    if connection is None:
        return False
    try:
        if not _has_table(connection):
            return False
        row = connection.execute(
            f"SELECT important FROM {TABLE} WHERE task_id=?", (int(task_id),)
        ).fetchone()
    except sqlite3.Error:
        return False
    finally:
        connection.close()
    return bool(row and row[0])


def set_important(path: Path, task_id: int, important: bool) -> bool:
    """Persist or clear the flag of an existing task.

    Clearing removes the row, so a task that is no longer important leaves no
    trace. Raises ``ValueError`` when the task does not exist.
    """
    key = int(task_id)
    ensure_schema(path)
    connection = _connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT 1 FROM tasks WHERE id=?", (key,)).fetchone()
        if row is None:
            raise ValueError("待办不存在")
        if important:
            connection.execute(
                f"INSERT INTO {TABLE} (task_id, important, updated_at) VALUES (?, 1, ?) "
                "ON CONFLICT(task_id) DO UPDATE SET important=1, "
                "updated_at=excluded.updated_at",
                (key, _now()),
            )
        else:
            connection.execute(f"DELETE FROM {TABLE} WHERE task_id=?", (key,))
        # 标记随待办删除自然清理（外键级联）；这里再兜一次，防止删除发生在
        # 没有开启外键的连接里而留下孤儿行。
        connection.execute(f"DELETE FROM {TABLE} WHERE task_id NOT IN (SELECT id FROM tasks)")
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()
    return bool(important)
