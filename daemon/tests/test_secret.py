"""Tests for the shared-secret on-disk file: generation, persistence, perms."""

from __future__ import annotations

import base64
import errno
import os
import secrets
import stat
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from sallyport_daemon.secret import SECRET_BYTES, encode_b64, load_or_create


def test_create_generates_random_bytes(tmp_path: Path) -> None:
    secret, created = load_or_create(tmp_path / "secret")
    assert created is True
    assert len(secret) == SECRET_BYTES
    # Highly improbable for a CSPRNG to return all zeros.
    assert secret != b"\x00" * SECRET_BYTES


def test_create_writes_base64(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    secret, _ = load_or_create(path)
    on_disk = path.read_bytes().strip()
    decoded = base64.b64decode(on_disk, validate=True)
    assert decoded == secret


def test_load_existing_returns_same_bytes(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    secret1, created1 = load_or_create(path)
    assert created1 is True
    secret2, created2 = load_or_create(path)
    assert created2 is False
    assert secret1 == secret2


@pytest.mark.parametrize("hard_links", [True, False])
def test_simultaneous_first_starts_share_one_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hard_links: bool
) -> None:
    path = tmp_path / "secret"
    if not hard_links:
        monkeypatch.delattr(os, "link")
    other = []
    generate = secrets.token_bytes

    def interrupted_start(size: int) -> bytes:
        # Both starts found the path absent. Let the second finish first.
        monkeypatch.setattr(secrets, "token_bytes", generate)
        other.append(load_or_create(path))
        return generate(size)

    monkeypatch.setattr(secrets, "token_bytes", interrupted_start)
    first = load_or_create(path)
    stored = base64.b64decode(path.read_bytes(), validate=True)
    assert other == [(stored, True)]
    assert first == (stored, False)
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("hard_links", [True, False])
def test_restrictive_umask_still_leaves_a_readable_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hard_links: bool
) -> None:
    if not hard_links:
        monkeypatch.delattr(os, "link")
    path = tmp_path / "secret"
    previous = os.umask(0o777)
    try:
        secret, created = load_or_create(path)
    finally:
        os.umask(previous)
    assert created
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert load_or_create(path) == (secret, False)


@pytest.mark.parametrize("remaining", [0, 8])
def test_exclusive_create_cleans_up_a_failed_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, remaining: int
) -> None:
    path = tmp_path / "secret"
    monkeypatch.delattr(os, "link")
    fdopen = os.fdopen

    def full_disk(fd: int, mode: str) -> MagicMock:
        out = fdopen(fd, mode)

        def write(data: bytes) -> None:
            out.write(data[:remaining])
            out.flush()
            raise OSError(errno.ENOSPC, "disk full")

        fake = MagicMock()
        fake.__enter__.return_value.write = write
        fake.__exit__.side_effect = lambda *_: out.close()
        return fake

    with monkeypatch.context() as patched:
        patched.setattr(
            os, "fdopen", lambda fd, mode: (full_disk if mode == "wb" else fdopen)(fd, mode)
        )
        with pytest.raises(OSError, match="disk full"):
            load_or_create(path)
    assert not list(tmp_path.iterdir())
    assert load_or_create(path)[1] is True


def test_exclusive_create_keeps_a_complete_secret_when_sync_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Another start may already have read the file and be using that secret.
    path = tmp_path / "secret"
    monkeypatch.delattr(os, "link")
    sync = os.fsync
    seen = []

    def failed_sync(fd: int) -> None:
        if path.exists():
            seen.append(load_or_create(path)[0])
            raise OSError(errno.EIO, "sync failed")
        sync(fd)

    with monkeypatch.context() as patched:
        patched.setattr(os, "fsync", failed_sync)
        with pytest.raises(OSError, match="sync failed"):
            load_or_create(path)
    assert load_or_create(path) == (seen[0], False)


def test_empty_file_during_exclusive_create_is_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "secret"
    path.touch(mode=0o600)
    monkeypatch.setattr(time, "sleep", lambda delay: path.write_bytes(base64.b64encode(bytes(32))))
    assert load_or_create(path) == (bytes(32), False)


def test_publication_error_cleans_up_without_creating_a_secret(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def failed_link(src: str, dst: Path) -> None:
        raise OSError(errno.EIO, "I/O error")

    monkeypatch.setattr(os, "link", failed_link)
    with pytest.raises(OSError, match="I/O error"):
        load_or_create(tmp_path / "secret")
    assert not list(tmp_path.iterdir())


def test_first_start_rechecks_a_symlink_that_won_the_race(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "secret"
    target = tmp_path / "other"
    original = base64.b64encode(bytes(32))
    target.write_bytes(original)
    link = os.link

    def raced_link(src: str, dst: Path) -> None:
        dst.symlink_to(target)
        link(src, dst)

    monkeypatch.setattr(os, "link", raced_link)
    with pytest.raises(RuntimeError, match="symlink"):
        load_or_create(path)
    assert target.read_bytes() == original
    assert set(tmp_path.iterdir()) == {path, target}


def test_created_file_is_chmod_600(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    load_or_create(path)
    mode = stat.S_IMODE(os.stat(path).st_mode)
    # On most filesystems we get exactly 0o600. On a few (mounted with relaxed
    # perms — eg. NTFS) we may not — accept anything tight enough.
    assert mode & 0o077 == 0, f"too-loose perms: {mode:o}"


def test_load_rejects_empty_file(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    path.write_bytes(b"")
    with pytest.raises(RuntimeError, match="empty"):
        load_or_create(path)


def test_load_rejects_non_base64(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    path.write_bytes(b"!!! definitely not base64 !!!")
    with pytest.raises(RuntimeError, match="base64"):
        load_or_create(path)


def test_load_rejects_short_secret(tmp_path: Path) -> None:
    path = tmp_path / "secret"
    path.write_bytes(base64.b64encode(b"\x00" * 8))
    with pytest.raises(RuntimeError, match="too short"):
        load_or_create(path)


def test_encode_b64_roundtrip() -> None:
    secret = bytes.fromhex("ab" * 32)
    b64 = encode_b64(secret)
    assert base64.b64decode(b64) == secret


def test_load_creates_parent_directory(tmp_path: Path) -> None:
    nested = tmp_path / "a" / "b" / "c" / "secret"
    load_or_create(nested)
    assert nested.exists()


@pytest.mark.skipif(os.name != "posix", reason="dir perms are POSIX-only")
def test_created_parent_dir_is_0700(tmp_path: Path) -> None:
    nested = tmp_path / "fresh" / "secret"
    load_or_create(nested)
    mode = stat.S_IMODE(os.stat(nested.parent).st_mode)
    assert mode == 0o700, f"parent dir mode {mode:04o} is not 0700"


def test_rejects_symlinked_secret_path(tmp_path: Path) -> None:
    real = tmp_path / "elsewhere"
    real.write_bytes(base64.b64encode(b"\x00" * 32))
    link = tmp_path / "secret"
    link.symlink_to(real)
    with pytest.raises(RuntimeError, match="symlink"):
        load_or_create(link)


# ---------------------------------------------------------------------------
# check_perms
# ---------------------------------------------------------------------------


def test_check_perms_returns_none_for_tight_file(tmp_path: Path) -> None:
    from sallyport_daemon.secret import check_perms

    path = tmp_path / "secret"
    load_or_create(path)
    # `load_or_create` chmods 600 — should be tight.
    assert check_perms(path) is None


def test_check_perms_warns_about_loose_file(tmp_path: Path) -> None:
    from sallyport_daemon.secret import check_perms

    path = tmp_path / "secret"
    load_or_create(path)
    os.chmod(path, 0o644)
    warning = check_perms(path)
    assert warning is not None
    assert "loose permissions" in warning
    assert "chmod 600" in warning


@pytest.mark.skipif(os.name != "posix", reason="dir perms are POSIX-only")
def test_check_perms_warns_about_writable_dir(tmp_path: Path) -> None:
    from sallyport_daemon.secret import check_perms

    path = tmp_path / "secret"
    load_or_create(path)
    # File stays tight (0600), but the parent dir becomes group/world-WRITABLE
    # (an attacker could replace the secret). That is what must warn.
    os.chmod(path.parent, 0o777)  # noqa: S103 - deliberately loosening to test the warning
    warning = check_perms(path)
    assert warning is not None
    assert "secret dir" in warning
    assert "writable" in warning
    assert "chmod 700" in warning


@pytest.mark.skipif(os.name != "posix", reason="dir perms are POSIX-only")
def test_check_perms_silent_on_traversable_but_unwritable_dir(tmp_path: Path) -> None:
    """A 0755 dir (OS default for ~/.config) with a 0600 secret inside is
    safe — traverse-only can't read the file — so doctor must not FAIL on it."""
    from sallyport_daemon.secret import check_perms

    path = tmp_path / "secret"
    load_or_create(path)
    os.chmod(path.parent, 0o755)  # noqa: S103 - the safe-but-traversable case
    assert check_perms(path) is None
