"""Long-lived shared secret between daemon and extension.

Stored at ~/.config/sallyport/secret (chmod 600). First run generates it and
prints the base64 to stderr for the user to paste into the extension popup.
"""

from __future__ import annotations

import base64
import errno
import os
import secrets
import stat
import tempfile
import time
from pathlib import Path

SECRET_BYTES = 32
DEFAULT_PATH = Path.home() / ".config" / "sallyport" / "secret"


def _read_secret(path: Path) -> bytes:
    # A symlink at the secret path is never something we created. Reading
    # through it could load an attacker-planted target as the secret, and
    # writing through it (on create) could clobber a file outside our dir.
    # Out of the stated single-user model, but cheap to refuse.
    for attempt in range(11):
        if path.is_symlink():
            raise RuntimeError(f"secret path {path} is a symlink; refusing to use it")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(fd, "rb") as f:
            data = f.read().strip()
        if data:
            break
        # Only the exclusive-create fallback can expose an empty file
        # between open and write. A persistently empty file is still invalid.
        if attempt == 10:
            raise RuntimeError(f"secret file at {path} is empty")
        time.sleep(0.01)
    try:
        secret = base64.b64decode(data, validate=True)
    except Exception as exc:
        raise RuntimeError(f"secret file at {path} is not valid base64: {exc}") from exc
    if len(secret) < 16:
        raise RuntimeError(f"secret file at {path} is too short (< 16 bytes)")
    return secret


def _publish_secret(path: Path, data: bytes) -> None:
    """Publish a complete 0600 file without ever replacing another start's."""
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with tmp:
            if os.name == "posix":
                os.fchmod(tmp.fileno(), 0o600)  # a restrictive umask may remove owner access
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, path)
            return
        except (AttributeError, NotImplementedError):
            pass
        except OSError as exc:
            if exc.errno not in (errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EPERM):
                raise
        # Filesystems without hard links still need create-if-absent.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        complete = False
        try:
            with os.fdopen(fd, "wb") as out:
                if os.name == "posix":
                    os.fchmod(fd, 0o600)
                out.write(data)
                out.flush()
                complete = True  # from here another start may already use it
                os.fsync(fd)
        except BaseException:
            if not complete:
                path.unlink(missing_ok=True)
            raise
    finally:
        os.unlink(tmp.name)


def load_or_create(path: Path = DEFAULT_PATH) -> tuple[bytes, bool]:
    """Returns (secret_bytes, created_now)."""
    try:
        return _read_secret(path), False
    except FileNotFoundError:
        pass

    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        path.parent.chmod(0o700)
    except OSError:
        pass
    secret = secrets.token_bytes(SECRET_BYTES)
    try:
        _publish_secret(path, base64.b64encode(secret))
    except FileExistsError:
        return _read_secret(path), False
    return secret, True


def encode_b64(secret: bytes) -> str:
    return base64.b64encode(secret).decode("ascii")


def check_perms(path: Path) -> str | None:
    """Return a human warning if the secret file — or its parent directory —
    is readable by anyone other than the owner, else ``None``. Used to nudge
    the user post-load."""
    if os.name != "posix":
        return None
    try:
        mode = stat.S_IMODE(os.stat(path).st_mode)
    except OSError:
        return None
    if mode & 0o077 != 0:
        return f"secret file at {path} has loose permissions ({mode:04o}); run: chmod 600 {path}"
    try:
        dir_mode = stat.S_IMODE(os.stat(path.parent).st_mode)
    except OSError:
        return None
    # Only group/world *write* matters: that lets another user replace the
    # secret file. A merely traversable 0755 dir (the OS default for
    # ~/.config) cannot read the 0600 file inside, so we don't nag about it.
    if dir_mode & 0o022 != 0:
        return (
            f"secret dir {path.parent} is group/world-writable ({dir_mode:04o}); "
            f"run: chmod 700 {path.parent}"
        )
    return None
