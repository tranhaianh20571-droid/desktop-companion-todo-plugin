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
