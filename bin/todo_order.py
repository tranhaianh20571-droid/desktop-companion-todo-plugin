"""Plugin-owned manual order for the todo popup.

The order lives in the plugin active DB only. It is intentionally a separate
table: the upstream notice-hub schema and PRAGMA user_version stay untouched,
so an older 0.8.x package or a legacy install can still open the database.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Iterable

TABLE = "plugin_todo_order"

# 候选与进行中：只有这两种状态的待办算「置顶」；已完成的即使还带着标记也不算。
ACTIVE_STATUSES = frozenset({"open", "candidate"})


def is_pinned(task: dict) -> bool:
    """Whether a board task counts as pinned when ordering.

    Only an active task does. A finished row keeps its flag so reopening
    restores the pin, but it must not sit ahead of open work.
    """
    status = str(task.get("status") or "open")
    return bool(task.get("pinned")) and status in ACTIVE_STATUSES


def pinned_first(tasks: list[dict]) -> list[dict]:
    """Pinned tasks first; each side keeps the order it had."""
    return (
        [task for task in tasks if is_pinned(task)]
        + [task for task in tasks if not is_pinned(task)]
    )


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _connect(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(str(path), timeout=15)
    connection.execute("PRAGMA foreign_keys=ON")
    return connection


def ensure_schema(path: Path) -> None:
    connection = _connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            f"CREATE TABLE IF NOT EXISTS {TABLE} ("
            "task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,"
            "sort_order INTEGER NOT NULL,"
            "updated_at TEXT NOT NULL)"
        )
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def read_order_map(path: Path) -> dict[int, int]:
    """Read ranks from a snapshot copy. Missing table/DB means "no manual order"."""
    if not path.is_file():
        return {}
    connection: sqlite3.Connection | None = None
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        connection = sqlite3.connect(uri, uri=True, timeout=5)
    except (OSError, sqlite3.Error):
        try:
            connection = sqlite3.connect(str(path), timeout=5)
        except sqlite3.Error:
            return {}
    try:
        row = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (TABLE,)
        ).fetchone()
        if row is None:
            return {}
        rows = connection.execute(
            f"SELECT task_id, sort_order FROM {TABLE}"
        ).fetchall()
        return {
            int(task_id): int(order)
            for task_id, order in rows
            if int(task_id) > 0
        }
    except sqlite3.Error:
        return {}
    finally:
        connection.close()


def write_order(path: Path, task_ids: Iterable[int]) -> None:
    """Persist a complete active order. Done tasks keep their old rank."""
    ids = [int(task_id) for task_id in task_ids if int(task_id) > 0]
    ensure_schema(path)
    connection = _connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        stamp = _now()
        for rank, task_id in enumerate(ids):
            connection.execute(
                f"INSERT INTO {TABLE} (task_id, sort_order, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(task_id) DO UPDATE SET sort_order=excluded.sort_order, "
                "updated_at=excluded.updated_at",
                (task_id, rank, stamp),
            )
        connection.execute(
            f"DELETE FROM {TABLE} WHERE task_id NOT IN (SELECT id FROM tasks)"
        )
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def order_with_task_behind_pinned(path: Path, task_id: int) -> list[int]:
    """The order to save when `task_id` is new: first among the unpinned tasks.

    Ranked tasks that are still active keep their relative order; the new task
    goes after the pinned ones and before every other ranked task. What is
    saved is then what the board shows, so unpinning a task later leaves it
    where it was instead of dropping it behind tasks created since. Finished
    tasks and tasks that were never ranked are left alone.
    """
    ensure_schema(path)
    connection = _connect(path)
    try:
        rows = connection.execute(
            f"SELECT o.task_id, t.status, t.pinned FROM {TABLE} o "
            "JOIN tasks t ON t.id = o.task_id ORDER BY o.sort_order"
        ).fetchall()
    finally:
        connection.close()
    new_id = int(task_id)
    ranked: list[tuple[int, bool]] = []
    for ranked_id, status, flag in rows:
        if int(ranked_id) == new_id or str(status or "open") not in ACTIVE_STATUSES:
            continue
        ranked.append((int(ranked_id), is_pinned({"status": status, "pinned": flag})))
    return (
        [other for other, is_pin in ranked if is_pin]
        + [new_id]
        + [other for other, is_pin in ranked if not is_pin]
    )


def put_task_rank(path: Path, task_id: int, rank: int) -> None:
    ensure_schema(path)
    connection = _connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            f"INSERT INTO {TABLE} (task_id, sort_order, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(task_id) DO UPDATE SET sort_order=excluded.sort_order, "
            "updated_at=excluded.updated_at",
            (int(task_id), int(rank), _now()),
        )
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()
