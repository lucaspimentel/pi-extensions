#!/usr/bin/env python3
"""Descriptor-relative workspace copy stager for guard Gondolin.

The copy is built here and never writes the live checkout; whether the guest
mounts it writable is decided by the caller.
"""

import json
import os
import re
import shutil
import stat
import sys
import time
import unicodedata


class StageError(Exception):
    pass


def normalize_name(name: str, case_insensitive: bool) -> str:
    nfc = unicodedata.normalize("NFC", name)
    return nfc.casefold() if case_insensitive else nfc


def compile_patterns(patterns, case_insensitive: bool):
    flags = re.IGNORECASE if case_insensitive else 0
    return [re.compile(p, flags) for p in patterns]


def matches_any(name_nfc: str, regexes) -> bool:
    return any(r.fullmatch(name_nfc) is not None for r in regexes)


def copy_reg_fd(src_fd: int, dst_fd: int, max_remaining: int) -> int:
    total = 0
    while True:
        chunk = os.read(src_fd, 262144)
        if not chunk:
            break
        total += len(chunk)
        if total > max_remaining:
            raise StageError("snapshot byte cap exceeded during copy")
        view = memoryview(chunk)
        written = 0
        while written < len(view):
            n = os.write(dst_fd, view[written:])
            if n <= 0:
                raise StageError("short write while staging snapshot")
            written += n
    return total


def stage_dir(
    src_fd: int,
    dst_fd: int,
    depth: int,
    state: dict,
    cfg: dict,
    relative_path: tuple = (),
) -> None:
    if depth > cfg["max_depth"]:
        raise StageError(
            f"workspace directory depth exceeded cap ({cfg['max_depth']})"
        )

    with os.scandir(src_fd) as it:
        names = sorted(entry.name for entry in it)

    for name in names:
        if name in (".", ".."):
            continue

        norm = normalize_name(name, cfg["case_insensitive"])
        name_nfc = unicodedata.normalize("NFC", name)

        try:
            lst = os.stat(name, dir_fd=src_fd, follow_symlinks=False)
        except FileNotFoundError:
            continue

        entry_path = (*relative_path, norm)
        if entry_path in cfg["sensitive_paths"] or (lst.st_dev, lst.st_ino) in cfg["sensitive_ids"]:
            state["omitted_sensitive"] += 1
            continue

        mode = lst.st_mode

        if stat.S_ISLNK(mode):
            state["omitted_links"] += 1
            continue

        if stat.S_ISDIR(mode):
            if norm in cfg["prune_names"]:
                state["pruned_dirs"] += 1
                continue

            sub_src_fd = None
            sub_dst_fd = None
            try:
                sub_src_fd = os.open(
                    name,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=src_fd,
                )
                sub_st = os.fstat(sub_src_fd)
                if not stat.S_ISDIR(sub_st.st_mode):
                    raise StageError(f"directory {name!r} changed type during staging")
                if sub_st.st_ino != lst.st_ino or sub_st.st_dev != lst.st_dev:
                    raise StageError(f"directory {name!r} was replaced during staging")
                if sub_st.st_dev != cfg["root_dev"]:
                    state["omitted_cross_dev"] += 1
                    continue

                os.mkdir(name, 0o700, dir_fd=dst_fd)
                sub_dst_fd = os.open(
                    name,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=dst_fd,
                )
                stage_dir(sub_src_fd, sub_dst_fd, depth + 1, state, cfg, entry_path)
            finally:
                if sub_dst_fd is not None:
                    os.close(sub_dst_fd)
                if sub_src_fd is not None:
                    os.close(sub_src_fd)
            continue

        if not stat.S_ISREG(mode):
            state["omitted_specials"] += 1
            continue

        if norm == ".git":
            state["pruned_dirs"] += 1
            continue

        if lst.st_dev != cfg["root_dev"]:
            state["omitted_cross_dev"] += 1
            continue

        if lst.st_nlink > 1:
            state["omitted_links"] += 1
            continue

        if matches_any(name_nfc, cfg["mask_regexes"]) and not matches_any(
            name_nfc, cfg["exception_regexes"]
        ):
            state["omitted_masks"] += 1
            continue

        if state["files_copied"] + 1 > cfg["max_files"]:
            raise StageError(
                f"workspace file count exceeded cap ({cfg['max_files']})"
            )
        if state["bytes_copied"] + lst.st_size > cfg["max_bytes"]:
            raise StageError(
                f"workspace snapshot byte cap exceeded ({cfg['max_bytes']} bytes)"
            )

        src_file_fd = None
        dst_file_fd = None
        try:
            src_file_fd = os.open(
                name,
                os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                dir_fd=src_fd,
            )
            fst = os.fstat(src_file_fd)
            if not stat.S_ISREG(fst.st_mode):
                raise StageError(f"file {name!r} changed to non-regular file during staging")
            if fst.st_ino != lst.st_ino or fst.st_dev != lst.st_dev:
                raise StageError(f"file {name!r} was replaced during staging")
            if fst.st_dev != cfg["root_dev"]:
                raise StageError(f"file {name!r} crossed filesystem boundary during staging")
            if fst.st_nlink > 1:
                state["omitted_links"] += 1
                continue

            file_mode = 0o700 if (fst.st_mode & 0o111) else 0o600
            dst_file_fd = os.open(
                name,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                file_mode,
                dir_fd=dst_fd,
            )
            copied = copy_reg_fd(
                src_file_fd,
                dst_file_fd,
                cfg["max_bytes"] - state["bytes_copied"],
            )
            state["files_copied"] += 1
            state["bytes_copied"] += copied
        finally:
            if dst_file_fd is not None:
                os.close(dst_file_fd)
            if src_file_fd is not None:
                os.close(src_file_fd)


def main() -> int:
    started = time.monotonic()
    raw = sys.stdin.read()
    req = json.loads(raw)

    workspace = req["workspace"]
    dest = req["dest"]
    tmp_dest = req["tmp_dest"]
    case_insensitive = bool(req.get("case_insensitive", False))

    root_fd = None
    tmp_fd = None
    try:
        root_fd = os.open(
            workspace,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
        )
        root_st = os.fstat(root_fd)
        if not stat.S_ISDIR(root_st.st_mode):
            raise StageError("workspace is not a directory")
        expected_dev = req.get("expected_dev")
        expected_ino = req.get("expected_ino")
        if expected_dev is not None and root_st.st_dev != expected_dev:
            raise StageError("workspace device changed before staging")
        if expected_ino is not None and root_st.st_ino != expected_ino:
            raise StageError("workspace inode changed before staging")

        os.mkdir(tmp_dest, 0o700)
        tmp_fd = os.open(
            tmp_dest,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
        )

        normalized_workspace = normalize_name(os.path.normpath(workspace), case_insensitive)
        sensitive_paths = set()
        sensitive_ids = set()
        for sensitive in req["sensitive_paths"]:
            normalized = normalize_name(os.path.normpath(sensitive), case_insensitive)
            if os.path.commonpath((normalized_workspace, normalized)) == normalized:
                raise StageError("workspace resolves to a sensitive host location")
            if os.path.commonpath((normalized_workspace, normalized)) == normalized_workspace:
                sensitive_paths.add(tuple(os.path.relpath(normalized, normalized_workspace).split(os.sep)))
            try:
                st = os.stat(sensitive, follow_symlinks=False)
                sensitive_ids.add((st.st_dev, st.st_ino))
            except (FileNotFoundError, NotADirectoryError):
                pass
        if (root_st.st_dev, root_st.st_ino) in sensitive_ids:
            raise StageError("workspace resolves to a sensitive host location")

        cfg = {
            "root_dev": root_st.st_dev,
            "sensitive_paths": sensitive_paths,
            "sensitive_ids": sensitive_ids,
            "case_insensitive": case_insensitive,
            "prune_names": {
                normalize_name(n, case_insensitive) for n in req.get("prune_names", [])
            },
            "mask_regexes": compile_patterns(
                req.get("mask_regexes", []), case_insensitive
            ),
            "exception_regexes": compile_patterns(
                req.get("exception_regexes", []), case_insensitive
            ),
            "max_bytes": int(req["max_bytes"]),
            "max_files": int(req["max_files"]),
            "max_depth": int(req["max_depth"]),
        }
        state = {
            "files_copied": 0,
            "bytes_copied": 0,
            "omitted_masks": 0,
            "omitted_sensitive": 0,
            "omitted_links": 0,
            "omitted_specials": 0,
            "omitted_cross_dev": 0,
            "pruned_dirs": 0,
        }

        stage_dir(root_fd, tmp_fd, 0, state, cfg)

        os.close(tmp_fd)
        tmp_fd = None
        os.close(root_fd)
        root_fd = None

        os.rename(tmp_dest, dest)
        state["duration_ms"] = round((time.monotonic() - started) * 1000, 2)
        sys.stdout.write(json.dumps({"ok": True, "stats": state}))
        return 0
    except Exception as exc:
        if tmp_fd is not None:
            try:
                os.close(tmp_fd)
            except OSError:
                pass
        if root_fd is not None:
            try:
                os.close(root_fd)
            except OSError:
                pass
        shutil.rmtree(tmp_dest, ignore_errors=True)
        shutil.rmtree(dest, ignore_errors=True)
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
