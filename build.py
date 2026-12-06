"""Build the todo plugin package.

Produces dist/todo-real-<version>.zip with plugin.json at the root. The zip is what
the desktop companion host installs, so it must contain only program code:

    plugin.json  bin/  ui/  runtime/noticehub  runtime/qq_digest.py  runtime/_vendor

`runtime/_vendor` is not kept in git. It is installed here from requirements.txt so
the package carries every third-party dependency it needs and does not depend on
whatever happens to be in the host machine's Python.

Usage:
    python build.py                     # install deps from PyPI, then zip
    python build.py --find-links DIR    # install from a local wheel directory (offline)
    python build.py --no-deps           # skip installing, reuse runtime/_vendor as-is

Requires Python 3.11+ (the sidecar is run by the host with `python.exe`).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "runtime"
VENDOR = RUNTIME / "_vendor"
DIST = ROOT / "dist"
REQUIREMENTS = ROOT / "requirements.txt"

PACKAGE_DIRS = ("bin", "ui", "runtime")
SKIP_DIRS = {"__pycache__", ".pytest_cache", ".git", "dist", "node_modules"}
SKIP_SUFFIXES = {".pyc", ".pyo"}
# Files that ship inside the package even though they are not program code.
# The PolyForm license requires anyone receiving a copy to also receive the
# license text, so the built zip carries LICENSE and NOTICE.md.
SHIPPED_ROOT_FILES = {"plugin.json", "LICENSE", "NOTICE.md"}


def install_dependencies(find_links: Path | None) -> None:
    """Install the pinned third-party packages into runtime/_vendor."""
    if VENDOR.exists():
        shutil.rmtree(VENDOR)
    VENDOR.mkdir(parents=True)
    command = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--target",
        str(VENDOR),
        "-r",
        str(REQUIREMENTS),
    ]
    if find_links is not None:
        # Offline or reproducible builds: never touch the network.
        command += ["--no-index", "--find-links", str(find_links)]
    subprocess.run(command, check=True)


def package_files() -> list[Path]:
    """Everything under bin/, ui/ and runtime/, plus the root files that ship.

    Development-only root files (build.py, requirements.txt, README, dotfiles)
    stay out of the package.
    """
    files: list[Path] = []
    for directory in PACKAGE_DIRS:
        for path in (ROOT / directory).rglob("*"):
            if not path.is_file():
                continue
            relative = path.relative_to(ROOT)
            if any(part in SKIP_DIRS for part in relative.parts):
                continue
            if path.suffix in SKIP_SUFFIXES:
                continue
            files.append(relative)
    files.extend(
        Path(name) for name in SHIPPED_ROOT_FILES if (ROOT / name).is_file()
    )
    return sorted(files, key=lambda path: path.as_posix())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--find-links", type=Path, default=None,
                        help="install dependencies from this wheel directory instead of PyPI")
    parser.add_argument("--no-deps", action="store_true",
                        help="do not install dependencies; package runtime/_vendor as-is")
    args = parser.parse_args()

    version = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))["version"]

    if not args.no_deps:
        install_dependencies(args.find_links)
    elif not VENDOR.is_dir():
        print("runtime/_vendor is missing; run without --no-deps first.", file=sys.stderr)
        return 2

    files = package_files()
    DIST.mkdir(exist_ok=True)
    output = DIST / f"todo-real-{version}.zip"
    if output.exists():
        output.unlink()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for relative in files:
            archive.write(ROOT / relative, relative.as_posix())

    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    print(f"package={output}")
    print(f"version={version}")
    print(f"files={len(files)}")
    print(f"bytes={output.stat().st_size}")
    print(f"sha256={digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
