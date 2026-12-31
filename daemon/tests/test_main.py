"""Tests for the CLI entry — argument parsing, list-tools, exec mode.

`exec` mode is the developer's local-test path: spin up the daemon, wait for
the extension, fire one tool, exit. We hit every observable: success path
with a fake extension, "no extension" timeout, bad args, and bad tool name.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import socket

# AsyncIterator no longer used after fixture became sync
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import websockets

from sallyport_daemon.__main__ import (
    _parse_kv,
    _reindent_for_humans,
    amain,
    find_sallyport_processes,
    parse_args,
    parse_ps_line,
)
from sallyport_daemon.protocol import Envelope, Signer

# asyncio_mode = "auto" in pyproject already auto-marks async tests — no
# module-level pytestmark is needed (and it would warn on sync tests here).

SECRET = bytes(32)


# ---------------------------------------------------------------------------
# _parse_kv
# ---------------------------------------------------------------------------


def test_parse_kv_strings() -> None:
    out = _parse_kv(["a=hello", "b=world"])
    assert out == {"a": "hello", "b": "world"}


def test_parse_kv_json_values() -> None:
    out = _parse_kv(["n=42", "ok=true", "arr=[1,2,3]", 'obj={"k":"v"}'])
    assert out == {"n": 42, "ok": True, "arr": [1, 2, 3], "obj": {"k": "v"}}


def test_parse_kv_string_fallback_for_unquoted_text() -> None:
    out = _parse_kv(["url=https://example.com"])
    assert out == {"url": "https://example.com"}


def test_parse_kv_value_with_equals_keeps_rest() -> None:
    out = _parse_kv(["q=a=b=c"])
    assert out == {"q": "a=b=c"}


def test_parse_kv_rejects_no_equals() -> None:
    with pytest.raises(ValueError, match="key=value"):
        _parse_kv(["badformat"])


def test_parse_kv_empty_list_returns_empty_dict() -> None:
    assert _parse_kv([]) == {}


# ---------------------------------------------------------------------------
# parse_args / list-tools
# ---------------------------------------------------------------------------


def test_parse_args_exec_minimal() -> None:
    ns = parse_args(["exec", "snapshot"])
    assert ns.command == "exec"
    assert ns.tool == "snapshot"
    assert ns.args == []


def test_parse_args_exec_with_args_and_wait() -> None:
    ns = parse_args(["--port", "9999", "exec", "navigate", "url=x", "--wait", "5"])
    assert ns.port == 9999
    assert ns.command == "exec"
    assert ns.tool == "navigate"
    assert ns.args == ["url=x"]
    assert ns.wait == 5.0


def test_parse_args_list_tools() -> None:
    ns = parse_args(["list-tools"])
    assert ns.command == "list-tools"


def test_parse_args_serve() -> None:
    ns = parse_args(["--port", "9999", "serve"])
    assert ns.command == "serve"
    assert ns.port == 9999


def test_parse_args_broker() -> None:
    ns = parse_args(["--port", "9999", "broker"])
    assert ns.command == "broker"
    assert ns.port == 9999


def test_parse_args_doctor() -> None:
    ns = parse_args(["doctor"])
    assert ns.command == "doctor"


def test_refuse_non_loopback_exits() -> None:
    from sallyport_daemon.__main__ import refuse_non_loopback

    # Loopback addresses are allowed and the call returns normally.
    refuse_non_loopback("127.0.0.1")
    refuse_non_loopback("127.0.0.2")
    refuse_non_loopback("::1")
    refuse_non_loopback("localhost")
    # Anything else exits with code 2.
    with pytest.raises(SystemExit) as exc_info:
        refuse_non_loopback("0.0.0.0")  # noqa: S104 - exact case we're refusing
    assert exc_info.value.code == 2
    with pytest.raises(SystemExit):
        refuse_non_loopback("192.168.1.1")
    with pytest.raises(SystemExit):
        refuse_non_loopback("not-a-host")


def test_setup_logging_does_not_crash() -> None:
    from sallyport_daemon.__main__ import setup_logging

    setup_logging(False)
    setup_logging(True)


def test_parse_kv_rejects_other_bad_inputs() -> None:
    """Belt-and-braces around _parse_kv's edge cases."""
    # An empty key still parses as {"": value}, which the schema layer
    # then rejects — _parse_kv itself only enforces the `=` requirement.
    out = _parse_kv(["=value"])
    assert out == {"": "value"}


def test_parse_args_default_no_subcommand() -> None:
    ns = parse_args([])
    assert ns.command is None


async def test_list_tools_prints_each_tool(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    secret_file = tmp_path / "s"
    ns = parse_args(["--secret-file", str(secret_file), "list-tools"])
    rc = await amain(ns)
    assert rc == 0
    out = capsys.readouterr().out
    # Smoke: every tool name in the daemon catalogue appears.
    for name in (
        "list_tabs",
        "navigate",
        "reload",
        "close_tab",
        "snapshot",
        "read_text",
        "click",
        "fill",
        "key_type",
        "send_keys",
        "screenshot",
        "evaluate",
        "fetch_in_page",
        "save_to_file",
    ):
        assert name in out
    # list-tools is fully offline — it must NOT create the HMAC secret as a
    # side effect (regression: it used to generate ~/.config/sallyport/secret
    # silently before printing the catalogue).
    assert not secret_file.exists()


async def test_doctor_reports_ok_and_prints_secret(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    """`doctor` on a clean setup passes every check, returns 0, and prints
    the base64 pairing block plus next-step guidance."""
    port = _free_port()
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "doctor"])
    rc = await amain(ns)
    assert rc == 0
    out = capsys.readouterr().out
    assert "Pairing secret" in out
    assert "claude mcp add sallyport" in out
    assert "free to bind" in out
    # The printed block must contain a valid base64 secret of >= 16 bytes.
    import base64

    found = False
    for line in out.splitlines():
        token = line.strip()
        if not token:
            continue
        with contextlib.suppress(Exception):
            found = len(base64.b64decode(token, validate=True)) >= 16
        if found:
            break
    assert found, "doctor did not print a usable base64 secret"


async def test_doctor_diagnoses_corrupt_secret(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    """An empty/corrupt secret file must be reported by `doctor` as a FAIL
    with remediation — never an uncaught traceback (doctor's whole job is to
    diagnose exactly this)."""
    bad = tmp_path / "secret"
    bad.write_bytes(b"")  # empty → load_or_create raises RuntimeError
    ns = parse_args(["--secret-file", str(bad), "doctor"])
    rc = await amain(ns)
    assert rc == 1
    out = capsys.readouterr().out
    assert "FAIL" in out
    assert "rm " in out  # remediation hint


async def test_bad_secret_exits_cleanly_for_non_doctor(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    """For non-doctor commands that need the secret, a corrupt secret exits 1
    with a clean stderr message instead of a traceback. (``list-tools`` is
    intentionally exempt — it never loads the secret.)"""
    bad = tmp_path / "secret"
    bad.write_bytes(b"not valid base64 @@@")
    ns = parse_args(["--secret-file", str(bad), "serve"])
    rc = await amain(ns)
    assert rc == 1
    err = capsys.readouterr().err
    assert "cannot use secret file" in err


async def test_doctor_flags_port_in_use(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    """If the port is already held, `doctor` fails the bind check and
    returns 1 with an actionable message."""
    # Hold the port for the duration of the check.
    held = socket.socket()
    held.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    held.bind(("127.0.0.1", 0))
    held.listen()
    port = int(held.getsockname()[1])
    try:
        ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "doctor"])
        rc = await amain(ns)
        assert rc == 1
        out = capsys.readouterr().out
        assert "FAIL" in out
        assert "cannot bind" in out
    finally:
        held.close()


async def test_doctor_registration_names_resolved_daemon_path(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`claude mcp add` gets an ABSOLUTE daemon path — a GUI-launched Claude Code
    often lacks ~/.local/bin on PATH, so a bare name fails to spawn later."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m.shutil, "which", lambda _name: "/opt/venv/bin/sallyport-daemon")
    port = _free_port()
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "doctor"])
    assert await amain(ns) == 0
    assert "claude mcp add sallyport /opt/venv/bin/sallyport-daemon" in capsys.readouterr().out


async def test_doctor_registration_falls_back_to_module_form(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the console script isn't on PATH, the registration line uses the
    module form (never an empty/bare command)."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m.shutil, "which", lambda _name: None)
    port = _free_port()
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "doctor"])
    assert await amain(ns) == 0
    out = capsys.readouterr().out
    assert "claude mcp add sallyport" in out
    assert "-m sallyport_daemon" in out


def test_port_held_by_broker_detects_broker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """_port_held_by_broker is True for a positively-identified broker (a
    `broker` argv token) and False for a plain daemon / unknown holder."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(
        m, "_ps_snapshot", lambda: "100 1 03:00:00 /opt/venv/bin/sallyport-daemon broker\n"
    )
    assert m._port_held_by_broker(10086, tmp_path) is True  # noqa: SLF001
    monkeypatch.setattr(
        m, "_ps_snapshot", lambda: "100 1 03:00:00 /opt/venv/bin/sallyport-daemon\n"
    )
    assert m._port_held_by_broker(10086, tmp_path) is False  # noqa: SLF001


async def test_doctor_does_not_fail_on_live_broker(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A live broker holding the port is the multi-session setup broker mode
    exists for — doctor reports it OK (exit 0), not FAIL/exit 1."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_probe_bind", lambda host, port: (False, "cannot bind: in use"))
    monkeypatch.setattr(m, "_port_held_by_broker", lambda port, cfg: True)
    monkeypatch.setattr(m, "_describe_port_holder", lambda port, cfg: [])
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", "10086", "doctor"])
    assert await amain(ns) == 0
    out = capsys.readouterr().out
    assert "held by your broker" in out
    assert "Some checks FAILED" not in out


async def test_doctor_fails_on_a_broker_from_before_a_protocol_change(
    capsys: pytest.CaptureFixture[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After an update the old broker lives on, and no new session can attach."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_probe_bind", lambda host, port: (False, "cannot bind: in use"))
    monkeypatch.setattr(m, "_port_held_by_broker", lambda port, cfg: True)
    monkeypatch.setattr(m, "_describe_port_holder", lambda port, cfg: [])
    (tmp_path / "daemon-10086.pid").write_text('{"pid": 1, "version": "0.28.0", "mode": "broker"}')
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", "10086", "doctor"])
    assert await amain(ns) == 1
    assert "doctor --stop-broker" in capsys.readouterr().out


def test_shim_failure_message_names_causes_and_paths(tmp_path: Path) -> None:
    """A refused broker handshake surfaces as a bare BrokerError symptom; the
    shim message must translate it into the two real causes (secret mismatch,
    client cap) + the paths, since it can't fall back to standalone."""
    from sallyport_daemon.__main__ import _shim_failure_message
    from sallyport_daemon.broker import MAX_BROKER_CLIENTS, BrokerError

    sock = tmp_path / "broker-10086.sock"
    secret = tmp_path / "secret"
    msg = _shim_failure_message(
        BrokerError("broker closed before hello_ack"),
        sock_path=sock,
        secret_path=secret,
    )
    # Original symptom is preserved for diagnosis...
    assert "broker closed before hello_ack" in msg
    # ...wrapped with both actionable causes and the concrete paths.
    assert str(sock) in msg
    assert str(secret) in msg
    assert "secret" in msg
    assert f"MAX_BROKER_CLIENTS={MAX_BROKER_CLIENTS}" in msg
    # And it's explicit that standalone fallback isn't possible.
    assert "standalone" in msg


async def test_show_secret_prints_and_exits(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--show-secret"])
    rc = await amain(ns)
    assert rc == 0
    out = capsys.readouterr().out.strip()
    # First call creates a secret; output is base64 — must round-trip.
    import base64

    decoded = base64.b64decode(out, validate=True)
    assert len(decoded) >= 16


# ---------------------------------------------------------------------------
# exec mode
# ---------------------------------------------------------------------------


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def seed_secret(tmp_path: Path) -> Path:
    """Pre-seed the secret file so the test uses our fixed SECRET = 32 zero
    bytes (matches the FakeExtension below)."""
    import base64

    path = tmp_path / "secret"
    path.write_bytes(base64.b64encode(SECRET))
    return path


class _FakeExt:
    def __init__(self, url: str) -> None:
        self.url = url
        self.signer = Signer(SECRET)
        self.ws: Any = None

    async def __aenter__(self) -> _FakeExt:
        self.ws = await websockets.connect(self.url)
        challenge = json.loads(await self.ws.recv())["nonce"]
        await self._send("hello", {"challenge": challenge, "clientNonce": "n" * 24})
        ack = await self._recv()
        assert ack.type == "hello_ack"
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.ws.close()

    async def _send(self, type: str, body: Any, id: str | None = None) -> None:
        env = self.signer.sign(Envelope(type=type, body=body, id=id))
        await self.ws.send(json.dumps(env, separators=(",", ":")))

    async def _recv(self) -> Envelope:
        raw = await self.ws.recv()
        if isinstance(raw, bytes):
            raw = raw.decode()
        return self.signer.verify(json.loads(raw))

    async def serve_one_tool(self, response_data: Any) -> Envelope:
        """Receive one tool_call, send a successful tool_result, return the request."""
        req = await self._recv()
        assert req.type == "tool_call"
        await self._send("tool_result", {"ok": True, "data": response_data}, id=req.id)
        return req


async def test_exec_succeeds_when_extension_responds(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "list_tabs",
            "--wait",
            "3",
        ]
    )
    daemon = asyncio.create_task(amain(ns))

    # Wait for the daemon's WS server to come up, then play the extension.
    for _ in range(50):
        try:
            async with _FakeExt(f"ws://127.0.0.1:{port}/ws") as ext:
                await ext.serve_one_tool({"tabs": [{"tabId": 1, "url": "https://x"}]})
                break
        except (OSError, websockets.InvalidHandshake):
            await asyncio.sleep(0.05)
    else:
        daemon.cancel()
        raise RuntimeError("daemon did not start in time")

    rc = await asyncio.wait_for(daemon, timeout=3.0)
    assert rc == 0
    captured = capsys.readouterr()
    payload = json.loads(captured.out)
    assert payload == {"tabs": [{"tabId": 1, "url": "https://x"}]}


async def test_exec_times_out_when_no_extension(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "list_tabs",
            "--wait",
            "0.3",
        ]
    )
    rc = await amain(ns)
    assert rc == 3
    err = capsys.readouterr().err
    assert "did not connect" in err


async def test_exec_propagates_tool_error(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "navigate",
            "url=https://blocked.example",
            "--wait",
            "3",
        ]
    )
    daemon = asyncio.create_task(amain(ns))

    async def play_extension() -> None:
        for _ in range(50):
            try:
                async with _FakeExt(f"ws://127.0.0.1:{port}/ws") as ext:
                    req = await ext._recv()
                    assert req.type == "tool_call"
                    await ext._send(
                        "tool_result",
                        {
                            "ok": False,
                            "error": "blocked.example is not in the allowlist",
                            "code": "domain_not_allowed",
                        },
                        id=req.id,
                    )
                    return
            except (OSError, websockets.InvalidHandshake):
                await asyncio.sleep(0.05)
        raise RuntimeError("daemon did not start")

    await play_extension()
    rc = await asyncio.wait_for(daemon, timeout=3.0)
    assert rc == 5
    err = capsys.readouterr().err
    assert "domain_not_allowed" in err


async def test_serve_runs_ws_without_mcp(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    """`serve` mode must keep the WS server alive without requiring stdin.

    The MCP daemon mode dies on stdin EOF, which makes long-running use
    awkward. `serve` is the clean way to keep the extension paired without
    Claude Code."""
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "serve",
        ]
    )
    daemon = asyncio.create_task(amain(ns))

    # Wait for the WS to come up.
    connected = False
    for _ in range(50):
        try:
            async with _FakeExt(f"ws://127.0.0.1:{port}/ws") as ext:
                # Handshake works → daemon is alive and serving HMAC-authed WS.
                assert ext.signer is not None
                connected = True
                break
        except (OSError, websockets.InvalidHandshake):
            await asyncio.sleep(0.05)
    assert connected, "extension failed to connect to serve mode"

    # The daemon should still be running — cancel it explicitly.
    daemon.cancel()
    with contextlib.suppress(asyncio.CancelledError, Exception):
        await asyncio.wait_for(daemon, timeout=2.0)

    # Banner went to stderr.
    captured = capsys.readouterr()
    assert "serve mode" in captured.err


async def test_exec_local_tool_runs_without_extension(
    capsys: pytest.CaptureFixture[str],
    seed_secret: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Local-only tools (save_to_file) must not require an extension to
    connect. Regression test for a timing bug where exec mode
    unconditionally waited on bridge.connected even for tools routed
    locally in Bridge.call_tool."""
    monkeypatch.setenv("SALLYPORT_DOWNLOAD_DIR", str(tmp_path))
    port = _free_port()
    import base64 as _b64

    payload = _b64.b64encode(b"hi").decode()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "save_to_file",
            f"data={payload}",
            "filename=local-only.bin",
            "--wait",
            "1",  # extension would have to connect in <1s; it never does here
        ]
    )
    rc = await asyncio.wait_for(amain(ns), timeout=3.0)
    assert rc == 0
    out = capsys.readouterr().out
    payload_out = json.loads(out)
    assert payload_out["size"] == 2
    assert (tmp_path / "local-only.bin").read_bytes() == b"hi"


async def test_exec_truncates_large_blob_in_stdout(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    """A screenshot can be megabytes of base64. `exec` mode replaces any
    `data` field longer than 200 chars with a `<N bytes base64; truncated>`
    placeholder so the terminal stays readable — the full payload still
    reaches a real MCP client."""
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "screenshot",
            "--wait",
            "3",
        ]
    )
    daemon = asyncio.create_task(amain(ns))

    big_blob = "X" * 5000
    for _ in range(50):
        try:
            async with _FakeExt(f"ws://127.0.0.1:{port}/ws") as ext:
                await ext.serve_one_tool({"data": big_blob, "format": "png"})
                break
        except (OSError, websockets.InvalidHandshake):
            await asyncio.sleep(0.05)
    else:
        daemon.cancel()
        raise RuntimeError("daemon did not start in time")

    rc = await asyncio.wait_for(daemon, timeout=3.0)
    assert rc == 0
    out = capsys.readouterr().out
    payload = json.loads(out)
    assert "truncated" in payload["data"]
    assert "5000" in payload["data"]  # the byte-count hint
    assert big_blob not in out  # raw blob is NOT echoed


async def test_exec_rejects_bad_arg_format(
    capsys: pytest.CaptureFixture[str], seed_secret: Path
) -> None:
    port = _free_port()
    ns = parse_args(
        [
            "--secret-file",
            str(seed_secret),
            "--port",
            str(port),
            "exec",
            "navigate",
            "this-has-no-equals",
            "--wait",
            "0.3",
        ]
    )
    rc = await amain(ns)
    assert rc == 2
    err = capsys.readouterr().err
    assert "key=value" in err


# ---------------------------------------------------------------------------
# broker subcommand + default-mode shim auto-attach (P1 integration)
# ---------------------------------------------------------------------------


@pytest.fixture
def short_secret() -> Iterator[Path]:
    """A pre-seeded secret under a short /tmp dir. The broker's AF_UNIX socket
    path is derived from the secret-file dir, and macOS caps `sun_path` at ~104
    bytes — pytest's `tmp_path` is too long to bind a socket beside, so broker
    tests need a short base dir of their own."""
    import base64
    import shutil
    import tempfile

    d = tempfile.mkdtemp(prefix="sp", dir="/tmp")  # noqa: S108 - short path for AF_UNIX
    try:
        path = Path(d) / "secret"
        path.write_bytes(base64.b64encode(SECRET))
        yield path
    finally:
        shutil.rmtree(d, ignore_errors=True)


async def _wait_for_broker_socket(sock: Path, *, tries: int = 100) -> None:
    """Poll until the broker's AF_UNIX socket both exists and accepts, so any
    follower (a ClientSession or a shim) is guaranteed a live peer."""
    for _ in range(tries):
        if sock.exists():
            try:
                _r, w = await asyncio.open_unix_connection(str(sock))
            except OSError:
                pass
            else:
                w.close()
                with contextlib.suppress(OSError):
                    await w.wait_closed()
                return
        await asyncio.sleep(0.05)
    raise RuntimeError("broker socket never came up")


async def test_broker_subcommand_serves_mcp_over_socket(
    capsys: pytest.CaptureFixture[str], short_secret: Path
) -> None:
    """`broker` mode binds the AF_UNIX socket and answers MCP — `status` needs no
    extension — proving the subcommand wiring end to end: socket claim + accept
    loop + clientId-threaded `Server.run` + clean shutdown on cancel."""
    from mcp.client.session import ClientSession
    from mcp.types import TextContent

    from sallyport_daemon.broker import (
        _dump_json,
        _parse_json,
        broker_socket_path,
        mcp_socket_streams,
    )
    from sallyport_daemon.framing import read_frame, write_frame

    port = _free_port()
    sock = broker_socket_path(port, short_secret.parent)
    ns = parse_args(["--secret-file", str(short_secret), "--port", str(port), "broker"])
    daemon = asyncio.create_task(amain(ns))

    try:
        await _wait_for_broker_socket(sock)
        reader, writer = await asyncio.open_unix_connection(str(sock))
        signer = Signer(SECRET)
        await write_frame(writer, _dump_json(signer.sign(Envelope(type="hello", body={}))))
        ack = await asyncio.wait_for(read_frame(reader), timeout=5)
        assert ack is not None
        assert signer.verify(_parse_json(ack)).type == "hello_ack"
        async with mcp_socket_streams(reader, writer, signer) as (crs, cws):
            async with ClientSession(crs, cws) as session:
                await asyncio.wait_for(session.initialize(), timeout=10)
                result = await asyncio.wait_for(session.call_tool("status", {}), timeout=10)
                block = result.content[0]
                assert isinstance(block, TextContent)
                assert '"connected": false' in block.text
            await cws.aclose()
            writer.close()
    finally:
        daemon.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.wait_for(daemon, timeout=3.0)

    err = capsys.readouterr().err
    assert "broker mode" in err
    # The broker unlinks its socket on clean shutdown.
    assert not sock.exists()


async def test_shim_oversize_request_reaches_its_sdk_caller(short_secret: Path) -> None:
    """An error without the request id leaves ClientSession waiting forever."""
    import sys

    from mcp.client.session import ClientSession
    from mcp.client.stdio import StdioServerParameters, stdio_client
    from mcp.shared.exceptions import McpError

    from sallyport_daemon.bridge import Bridge
    from sallyport_daemon.broker import broker_socket_path, start_broker_server
    from sallyport_daemon.framing import MAX_FRAME_BYTES

    port = _free_port()
    sock = broker_socket_path(port, short_secret.parent)
    bridge = Bridge(secret=SECRET, host="127.0.0.1", port=port, broker_mode=True)
    args = ["--no-broker", "--secret-file", str(short_secret), "--port", str(port)]
    shim = StdioServerParameters(
        command=sys.executable,
        args=["-m", "sallyport_daemon", *args],
        env={"PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")},
    )
    async with await start_broker_server(bridge, SECRET, sock), stdio_client(shim) as streams:
        async with ClientSession(*streams) as session:
            await asyncio.wait_for(session.initialize(), timeout=10)
            call = session.call_tool("find", {"name": "x" * (MAX_FRAME_BYTES + 512)})
            with pytest.raises(McpError, match="bad_args") as err:
                await asyncio.wait_for(call, timeout=5)
            assert err.value.error.code == -32602
            result = await asyncio.wait_for(session.call_tool("status", {}), timeout=5)
            assert not result.isError


async def test_default_mode_attaches_to_running_broker_as_shim(
    capsys: pytest.CaptureFixture[str], short_secret: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Headline path: with a broker already running, a plain `sallyport-daemon`
    (no subcommand) detects the socket and runs as a thin stdio shim — binding no
    port of its own — relaying MCP through the broker. We feed an `initialize`
    on the shim's stdin and read the broker's answer back on its stdout."""
    import os
    import sys

    from sallyport_daemon.broker import broker_socket_path

    port = _free_port()
    sock = broker_socket_path(port, short_secret.parent)

    # The parent watchdog RETURNS IMMEDIATELY when the process was started under
    # init (its documented ppid==1 exemption). The shim must survive that: it is
    # a signal source, not a lifetime. Forcing the early return here reproduces
    # on every OS what only Linux CI showed — a shell-parented macOS run never
    # takes the exemption, so the shim looked fine while it was dying the moment
    # it attached anywhere the parent is PID 1 (container, service manager).
    async def _immediate_watchdog(_shutdown: object, **_kw: object) -> None:
        return None

    monkeypatch.setattr("sallyport_daemon.__main__._watch_parent", _immediate_watchdog)

    broker_ns = parse_args(["--secret-file", str(short_secret), "--port", str(port), "broker"])
    broker = asyncio.create_task(amain(broker_ns))

    cc_to_shim_r, cc_to_shim_w = os.pipe()  # test -> shim stdin (requests)
    shim_to_cc_r, shim_to_cc_w = os.pipe()  # shim stdout -> test (responses)

    class _FakeStd:
        def __init__(self, f: object) -> None:
            self.buffer = f

    try:
        await _wait_for_broker_socket(sock)

        # Replace stdio so the shim's `_open_stdio_streams` binds our pipes.
        monkeypatch.setattr(sys, "stdin", _FakeStd(os.fdopen(cc_to_shim_r, "rb", buffering=0)))
        monkeypatch.setattr(sys, "stdout", _FakeStd(os.fdopen(shim_to_cc_w, "wb", buffering=0)))

        shim_ns = parse_args(["--secret-file", str(short_secret), "--port", str(port)])
        shim = asyncio.create_task(amain(shim_ns))

        # Read the shim's relayed stdout via an asyncio reader on our end.
        loop = asyncio.get_running_loop()
        resp_reader = asyncio.StreamReader()
        await loop.connect_read_pipe(
            lambda: asyncio.StreamReaderProtocol(resp_reader),
            os.fdopen(shim_to_cc_r, "rb", buffering=0),
        )

        init_req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "loop-test", "version": "0"},
            },
        }
        os.write(cc_to_shim_w, (json.dumps(init_req) + "\n").encode())
        line = await asyncio.wait_for(resp_reader.readline(), timeout=10)
        resp = json.loads(line)
        assert resp["id"] == 1
        assert "result" in resp
        assert resp["result"]["protocolVersion"]  # the broker answered initialize
    finally:
        # EOF the shim's stdin so its relay returns, then cancel both daemons.
        with contextlib.suppress(OSError):
            os.close(cc_to_shim_w)
        for task in ("shim", "broker"):
            t = locals().get(task)
            if isinstance(t, asyncio.Task):
                t.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await asyncio.wait_for(t, timeout=3.0)

    assert "shim mode" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# zombie-daemon diagnostics: ps parsing, port-holder report, kill-stale,
# parent watchdog
# ---------------------------------------------------------------------------


def test_parse_args_doctor_kill_stale() -> None:
    assert parse_args(["doctor"]).kill_stale is False
    assert parse_args(["doctor", "--kill-stale"]).kill_stale is True


def test_parse_ps_line_valid() -> None:
    info = parse_ps_line("  123   456  02-03:04:05 /usr/bin/sallyport-daemon --port 10086")
    assert info is not None
    assert info.pid == 123
    assert info.ppid == 456
    assert info.etime == "02-03:04:05"
    assert info.command == "/usr/bin/sallyport-daemon --port 10086"
    assert info.orphaned is False


def test_parse_ps_line_orphan() -> None:
    info = parse_ps_line("99 1 01:02 sallyport-daemon")
    assert info is not None
    assert info.orphaned is True


def test_parse_ps_line_garbage() -> None:
    assert parse_ps_line("") is None
    assert parse_ps_line("too few") is None
    assert parse_ps_line("notanint 1 01:02 cmd") is None
    assert parse_ps_line("1 notanint 01:02 cmd") is None


PS_OUTPUT = """\
  100     1  03:00:00 /opt/venv/bin/sallyport-daemon
  200   150  00:05:00 /opt/venv/bin/python -m sallyport_daemon serve
  300     1  10:00:00 /usr/bin/some-other-tool
  400   399  00:00:01 grep sallyport-daemon-lookalike-but-own-pid
"""


def test_find_sallyport_processes_filters() -> None:
    procs = find_sallyport_processes(PS_OUTPUT, own_pid=400)
    assert [p.pid for p in procs] == [100, 200]
    assert [p.orphaned for p in procs] == [True, False]


def test_find_sallyport_processes_excludes_self() -> None:
    procs = find_sallyport_processes(PS_OUTPUT, own_pid=100)
    assert [p.pid for p in procs] == [200]


@pytest.mark.parametrize(
    "command",
    [
        "sallyport-daemon",
        "/opt/venv/bin/sallyport-daemon --port 10087",
        "/opt/python/Python.app/Contents/MacOS/Python /opt/homebrew/bin/sallyport-daemon --port 1",
        "/opt/python/Python.app/Contents/MacOS/Python -m sallyport_daemon --host 127.0.0.1",
        "python3.11 -u -X dev -m sallyport_daemon serve",
        "/U/me/Library/Application Support/pipx/venvs/s/bin/python /U/me/bin/sallyport-daemon",
        "uv run --directory /src/sallyport/daemon sallyport-daemon",
        "/opt/homebrew/bin/uvx sallyport-daemon --port 10087",
        "uv tool run --from /src/sallyport sallyport-daemon",
        "pipx run --python=3.12 sallyport-daemon",
        "uv run --frozen sallyport-daemon serve",
        "uv run --project /src/sallyport --no-sync -- sallyport-daemon",
    ],
)
def test_a_command_that_runs_the_daemon_is_recognised(command: str) -> None:
    assert [p.pid for p in find_sallyport_processes(f"7 1 01:00 {command}\n", own_pid=1)] == [7]


@pytest.mark.parametrize(
    "command",
    [
        "tail -f /home/me/.config/sallyport/sallyport-daemon.log",
        "/usr/bin/vim /src/sallyport/daemon/src/sallyport_daemon/bridge.py",
        "tmux new -s sallyport-daemon",
        "/bin/bash -c while true; do sallyport-daemon doctor; done",
        "python3 -m pytest daemon/tests -k sallyport_daemon",
        "python3 watch.py sallyport-daemon",
        "uv run --directory /src/sallyport-daemon python watch.py",
        "uv run --directory sallyport-daemon python watch.py",
        "uv run python watch.py sallyport-daemon",
        "uv run --with sallyport-daemon python watch.py",
        "uv run --an-option-we-do-not-know sallyport-daemon python watch.py",
        "uv pip install sallyport-daemon",
        "uv run --project",
        "uv",
        "python3 -m",
        "rsync -a /src/sallyport_daemon host:",
    ],
)
def test_kill_stale_spares_a_process_that_only_mentions_the_daemon(
    command: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Orphaned like a leftover daemon, and its command line contains our name —
    but it is somebody's log tail, editor or terminal session."""
    import sallyport_daemon.__main__ as m

    line = f"100 1 03:00:00 {command}\n"
    killed: list[int] = []
    monkeypatch.setattr(m, "_ps_snapshot", lambda: line)
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(m.subprocess, "run", lambda *a, **k: _FakeRun(line))
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)
    m._run_kill_stale()
    assert m._terminate_stale_holder(10086, Path("/nonexistent")) is False
    assert m._reverify_stale_orphan(100) is False
    assert killed == []


class _FakeRun:
    """Minimal stand-in for subprocess.run's return value — only `.stdout` is
    read by `_reverify_stale_orphan`."""

    def __init__(self, stdout: str) -> None:
        self.stdout = stdout


def test_reverify_stale_orphan_still_matches(monkeypatch: pytest.MonkeyPatch) -> None:
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(
        m.subprocess, "run", lambda *a, **k: _FakeRun("100 1 03:00:05 sallyport-daemon\n")
    )
    assert m._reverify_stale_orphan(100) is True


def test_reverify_stale_orphan_pid_exited(monkeypatch: pytest.MonkeyPatch) -> None:
    """`ps -p <gone>` prints nothing (or just a header, filtered by parse_ps_line
    returning None) once the process no longer exists."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m.subprocess, "run", lambda *a, **k: _FakeRun(""))
    assert m._reverify_stale_orphan(100) is False


def test_reverify_stale_orphan_pid_recycled_to_unrelated_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The exact TOCTOU scenario this guards against: the orphan exited and the
    OS handed its pid to some other, unrelated process."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(
        m.subprocess, "run", lambda *a, **k: _FakeRun("100 1 00:00:01 /usr/bin/some-other-tool\n")
    )
    assert m._reverify_stale_orphan(100) is False


def test_reverify_stale_orphan_pid_recycled_to_a_live_sallyport_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Recycled to ANOTHER sallyport-daemon, but one with a live parent — not
    orphaned, so still must not be signalled."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(
        m.subprocess, "run", lambda *a, **k: _FakeRun("100 555 00:00:01 sallyport-daemon\n")
    )
    assert m._reverify_stale_orphan(100) is False


def test_reverify_stale_orphan_pid_recycled_to_a_broker(monkeypatch: pytest.MonkeyPatch) -> None:
    """A broker is orphan-by-design and must never be reverified as killable."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(
        m.subprocess, "run", lambda *a, **k: _FakeRun("100 1 03:00:05 sallyport-daemon broker\n")
    )
    assert m._reverify_stale_orphan(100) is False


def test_reverify_stale_orphan_ps_failure_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    import sallyport_daemon.__main__ as m

    def _raise(*a: object, **k: object) -> None:
        raise OSError("ps not found")

    monkeypatch.setattr(m.subprocess, "run", _raise)
    assert m._reverify_stale_orphan(100) is False


def test_is_broker_command() -> None:
    from sallyport_daemon.__main__ import _is_broker_command

    assert _is_broker_command("/opt/venv/bin/sallyport-daemon broker")
    assert _is_broker_command("/opt/venv/bin/python -m sallyport_daemon broker --port 10086")
    assert not _is_broker_command("/opt/venv/bin/sallyport-daemon serve")
    assert not _is_broker_command("/opt/venv/bin/sallyport-daemon")
    # A path component containing 'broker' must not trip it (token, not substring).
    assert not _is_broker_command("/home/u/broker-tools/sallyport-daemon serve")


def test_kill_stale_spares_orphaned_broker(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A detached broker re-parents to PID 1 (looks orphaned) but is long-lived
    by design — --kill-stale must report it and SIGTERM only the plain orphan."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(
        m,
        "_ps_snapshot",
        lambda: (
            "100 1 03:00:00 /opt/venv/bin/sallyport-daemon broker\n"
            "200 1 01:00:00 /opt/venv/bin/sallyport-daemon\n"
        ),
    )
    killed: list[int] = []
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: True)
    m._run_kill_stale()
    out = capsys.readouterr().out
    assert killed == [200]  # the plain orphan is reaped; the broker is spared
    assert "broker" in out.lower()


def test_terminate_stale_holder_spares_broker(monkeypatch: pytest.MonkeyPatch) -> None:
    """ensure_port_available must NOT reclaim the port from an orphaned broker —
    it is the intended long-lived holder, not a dead-session leftover."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(
        m, "_ps_snapshot", lambda: "100 1 03:00:00 /opt/venv/bin/sallyport-daemon broker\n"
    )
    killed: list[int] = []
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    assert m._terminate_stale_holder(10086, Path("/nonexistent")) is False
    assert killed == []


def test_describe_port_holder_labels_broker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A broker holding the port is labelled as long-lived-by-design, NOT as a
    stale orphan, and the kill-stale hint is suppressed for it."""
    import time as _time

    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(
        m, "_ps_snapshot", lambda: "100 1 03:00:00 /opt/venv/bin/sallyport-daemon broker\n"
    )
    pidfile = tmp_path / "daemon-10086.pid"
    pidfile.write_text(
        json.dumps(
            {
                "pid": 100,
                "port": 10086,
                "version": "0.4.0",
                "started_at": _time.time(),
                "mode": "broker",
            }
        )
    )
    text = "\n".join(m._describe_port_holder(10086, tmp_path))
    assert "broker" in text.lower()
    assert "ORPHANED" not in text
    assert "--kill-stale" not in text


def test_describe_port_holder_names_pid_version_and_age(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """When lsof/ps/pidfile all cooperate, the report carries PID, version,
    start age, uptime, and the ORPHANED marker with the kill-stale hint."""
    import time as _time

    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(
        m,
        "_ps_snapshot",
        lambda: "100 1 03:00:00 /opt/venv/bin/sallyport-daemon\n",
    )
    pidfile = tmp_path / "daemon-10086.pid"
    pidfile.write_text(
        json.dumps(
            {
                "pid": 100,
                "port": 10086,
                "version": "0.3.2",
                "started_at": _time.time() - 7200,
            }
        )
    )
    lines = m._describe_port_holder(10086, tmp_path)
    text = "\n".join(lines)
    assert "PID 100" in text
    assert "sallyport 0.3.2" in text
    assert "started 2.0h ago" in text
    assert "up 03:00:00" in text
    assert "ORPHANED" in text
    assert "--kill-stale" in text


def test_describe_port_holder_degrades_without_ps_match(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A holder that isn't a sallyport process (or ps failed) still gets a
    PID line; no orphan hint is invented."""
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [555])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "")
    lines = m._describe_port_holder(10086, tmp_path)
    assert any("PID 555" in line for line in lines)
    assert not any("--kill-stale" in line for line in lines)


def test_describe_port_holder_empty_without_lsof(monkeypatch: pytest.MonkeyPatch) -> None:
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_listening_pids", lambda port: [])
    assert m._describe_port_holder(10086, Path("/nonexistent")) == []


def test_describe_extension_connection_connected(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import time as _time

    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    status_path(tmp_path, 10086).write_text(
        json.dumps(
            {
                "pid": 100,
                "connected": True,
                "clientAttachedAt": _time.time() - 30,
                "clientsTotal": 1,
            }
        )
    )
    # The recorded PID is the process actually listening on the port.
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    text = "\n".join(m._describe_extension_connection(tmp_path, 10086))
    assert "extension: connected" in text
    assert "for " in text


def test_describe_extension_connection_not_connected_names_last_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import time as _time

    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    status_path(tmp_path, 10086).write_text(
        json.dumps(
            {
                "pid": 100,
                "connected": False,
                "clientAttachedAt": None,
                "lastHandshakeError": "authentication failed: bad mac",
                "lastHandshakeErrorAt": _time.time() - 4,
            }
        )
    )
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    text = "\n".join(m._describe_extension_connection(tmp_path, 10086))
    assert "NOT connected" in text
    assert "last rejected handshake: authentication failed: bad mac" in text


def test_describe_extension_connection_pid_not_listening_is_empty(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """PID reuse after a crash that skipped remove_status: the file's PID is
    alive but is NOT the process holding the port — must be treated as stale,
    mirroring _describe_port_holder's lsof cross-check."""
    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    status_path(tmp_path, 10086).write_text(json.dumps({"pid": 100, "connected": True}))
    monkeypatch.setattr(m, "_listening_pids", lambda port: [55555])  # someone else holds it
    monkeypatch.setattr(m, "_pid_alive", lambda pid: True)
    assert m._describe_extension_connection(tmp_path, 10086) == []


def test_describe_extension_connection_stale_pid_is_empty(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """No lsof (empty listeners) + a dead recorded PID: the daemon that wrote
    it is gone, so `doctor` must report nothing rather than a dead connection."""
    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    status_path(tmp_path, 10086).write_text(json.dumps({"pid": 999999, "connected": True}))
    monkeypatch.setattr(m, "_listening_pids", lambda port: [])
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)
    assert m._describe_extension_connection(tmp_path, 10086) == []


def test_describe_extension_connection_missing_is_empty(tmp_path: Path) -> None:
    import sallyport_daemon.__main__ as m

    assert m._describe_extension_connection(tmp_path, 10086) == []


async def test_doctor_reports_live_extension_connection(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    """When a status file from a live daemon exists, `doctor` surfaces the
    extension connection state alongside its other checks."""
    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    port = _free_port()
    status_path(tmp_path, port).write_text(
        json.dumps({"pid": 100, "connected": False, "lastHandshakeError": "no signed hello"})
    )
    # Simulate the daemon (PID 100) holding the port so the cross-check passes.
    monkeypatch.setattr(m, "_listening_pids", lambda p: [100])
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "doctor"])
    await amain(ns)
    out = capsys.readouterr().out
    assert "extension: NOT connected" in out
    assert "last rejected handshake: no signed hello" in out


async def test_refused_start_does_not_clobber_foreign_status_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A second daemon that is refused at the single-instance guard must NOT
    overwrite the live holder's status file — its set_status_path now runs only
    after the guard succeeds (regression for the pre-guard clobber)."""
    import sallyport_daemon.__main__ as m
    from sallyport_daemon.pidfile import status_path

    port = _free_port()
    live = status_path(tmp_path, port)
    original = json.dumps({"pid": 4242, "connected": True, "clientsTotal": 1})
    live.write_text(original)

    def _refuse(host: str, p: int, cfg: Path) -> None:
        raise SystemExit(2)

    monkeypatch.setattr(m, "ensure_port_available", _refuse)
    ns = parse_args(["--secret-file", str(tmp_path / "s"), "--port", str(port), "serve"])
    with pytest.raises(SystemExit):
        await amain(ns)
    assert live.read_text() == original  # untouched by the refused daemon


def test_kill_stale_terminates_only_orphans(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """SIGTERM goes to orphaned daemons only; live-session daemons are listed
    and left alone."""
    import signal as _signal

    import sallyport_daemon.__main__ as m

    killed: list[tuple[int, int]] = []
    monkeypatch.setattr(m, "_ps_snapshot", lambda: PS_OUTPUT)
    monkeypatch.setattr(m.os, "getpid", lambda: 400)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append((pid, sig)))
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: True)
    m._run_kill_stale()
    out = capsys.readouterr().out
    assert killed == [(100, _signal.SIGTERM)]
    assert "KILL  PID 100" in out
    assert "LEFT  PID 200" in out
    assert "WARN" not in out


def test_kill_stale_reports_survivors(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 400)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: None)
    monkeypatch.setattr(m, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(m.time, "monotonic", _FakeMonotonic())
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: True)
    m._run_kill_stale()
    out = capsys.readouterr().out
    assert "WARN  PID 100 ignored SIGTERM" in out


def test_kill_stale_skips_a_pid_that_no_longer_re_verifies(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """TOCTOU guard: if the pid no longer re-verifies as the same orphaned
    daemon right before the kill (exited + recycled between the batch ps
    snapshot and now), --kill-stale must skip it, not blindly SIGTERM
    whatever now has that pid."""
    import sallyport_daemon.__main__ as m

    killed: list[int] = []
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 400)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: False)
    m._run_kill_stale()
    out = capsys.readouterr().out
    assert killed == []
    assert "SKIP  PID 100" in out


class _FakeMonotonic:
    """Advances one second per call so the SIGTERM-wait loop exits at once."""

    def __init__(self) -> None:
        self.t = 0.0

    def __call__(self) -> float:
        self.t += 1.0
        return self.t


def test_kill_stale_without_ps(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_ps_snapshot", lambda: "")
    m._run_kill_stale()
    assert "nothing scanned" in capsys.readouterr().out


async def test_watch_parent_triggers_on_reparent() -> None:
    """When the parent dies (getppid flips to 1), the watchdog sets the
    shutdown event and exits."""
    from sallyport_daemon.__main__ import _watch_parent

    shutdown = asyncio.Event()
    calls = {"n": 0}

    def fake_getppid() -> int:
        calls["n"] += 1
        return 1 if calls["n"] >= 3 else 4242

    await asyncio.wait_for(
        _watch_parent(shutdown, interval=0.01, getppid=fake_getppid), timeout=5.0
    )
    assert shutdown.is_set()


async def test_watch_parent_exempt_when_started_under_init() -> None:
    """A daemon deliberately started under init/launchd (initial ppid == 1)
    must not immediately shut itself down."""
    from sallyport_daemon.__main__ import _watch_parent

    shutdown = asyncio.Event()
    await asyncio.wait_for(_watch_parent(shutdown, interval=0.01, getppid=lambda: 1), timeout=5.0)
    assert not shutdown.is_set()


async def test_watch_parent_exits_on_shutdown() -> None:
    """The watchdog ends promptly when shutdown is set by someone else —
    it must not keep the drain phase waiting."""
    from sallyport_daemon.__main__ import _watch_parent

    shutdown = asyncio.Event()
    task = asyncio.create_task(_watch_parent(shutdown, interval=30.0, getppid=lambda: 4242))
    await asyncio.sleep(0.05)
    shutdown.set()
    await asyncio.wait_for(task, timeout=5.0)
    assert not task.cancelled()


# --- ensure_port_available: single-instance startup guard --------------------


def test_ensure_port_available_passes_when_free(monkeypatch: pytest.MonkeyPatch) -> None:
    import sallyport_daemon.__main__ as m

    monkeypatch.setattr(m, "_probe_bind", lambda host, port: (True, "free"))
    m.ensure_port_available("127.0.0.1", 10086, Path("/nonexistent"))  # no exit, no raise


def test_ensure_port_available_evicts_stale_orphan(monkeypatch: pytest.MonkeyPatch) -> None:
    """A port held by an ORPHANED sallyport daemon is reclaimed (SIGTERM); the
    re-probe then succeeds and startup proceeds."""
    import signal as _signal

    import sallyport_daemon.__main__ as m

    probes = {"n": 0}

    def fake_probe(host: str, port: int) -> tuple[bool, str]:
        probes["n"] += 1
        return (probes["n"] > 1, "")  # busy first, free after eviction

    killed: list[tuple[int, int]] = []
    monkeypatch.setattr(m, "_probe_bind", fake_probe)
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 999)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append((pid, sig)))
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)
    monkeypatch.setattr(m.time, "sleep", lambda *a: None)
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: True)

    m.ensure_port_available("127.0.0.1", 10086, Path("/nonexistent"))
    assert killed == [(100, _signal.SIGTERM)]
    assert probes["n"] == 2  # re-probed after the eviction


def test_ensure_port_available_reprobes_when_stale_holder_already_exited(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end regression for the return-value fix: the stale pid exits on
    its own right before `_reverify_stale_orphan`'s re-check (nothing gets
    signalled), but startup must still re-probe and succeed rather than
    refuse over a port that's actually free by then."""
    import sallyport_daemon.__main__ as m

    probes = {"n": 0}

    def fake_probe(host: str, port: int) -> tuple[bool, str]:
        probes["n"] += 1
        return (probes["n"] > 1, "")  # busy first, free on the re-probe

    killed: list[int] = []
    monkeypatch.setattr(m, "_probe_bind", fake_probe)
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 999)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: False)
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)  # gone by re-check time

    m.ensure_port_available("127.0.0.1", 10086, Path("/nonexistent"))
    assert killed == []  # nothing to signal — it already exited on its own
    assert probes["n"] == 2  # still re-probed, and startup proceeds


def test_terminate_stale_holder_skips_a_pid_recycled_to_a_live_process(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Same TOCTOU guard as --kill-stale, on the automatic startup eviction
    path — this one runs on every daemon launch, not just a diagnostic
    command, so the stakes for signalling the wrong pid are higher.

    Here the pid still belongs to SOME live process (just not our orphan
    target anymore) — nothing was signalled AND nothing plausibly changed
    about the port, so the caller should not bother re-probing."""
    import sallyport_daemon.__main__ as m

    killed: list[int] = []
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: False)
    monkeypatch.setattr(m, "_pid_alive", lambda pid: True)
    assert m._terminate_stale_holder(10086, Path("/nonexistent")) is False
    assert killed == []


def test_terminate_stale_holder_reprobes_when_a_candidate_already_exited(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression: if the stale pid exits on its own in the window between the
    initial `ps` snapshot and `_reverify_stale_orphan`'s re-check (the exact
    race this whole mechanism narrows), nothing gets signalled — but the port
    is nearly certainly free the instant that process exited. The old
    `return bool(signalled)` treated this identically to "nothing safe to
    evict" and skipped the caller's re-probe entirely, refusing to start over
    a port that had, in all likelihood, just become free."""
    import sallyport_daemon.__main__ as m

    killed: list[int] = []
    monkeypatch.setattr(m, "_listening_pids", lambda port: [100])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "100 1 03:00:00 sallyport-daemon\n")
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(m, "_reverify_stale_orphan", lambda pid: False)
    monkeypatch.setattr(m, "_pid_alive", lambda pid: False)  # gone by the time we re-check
    assert m._terminate_stale_holder(10086, Path("/nonexistent")) is True
    assert killed == []


def test_ensure_port_available_refuses_live_holder(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A port held by a LIVE-session daemon (parent alive) is never auto-killed;
    the guard refuses with a clear message naming the holder and exits 2."""
    import sallyport_daemon.__main__ as m

    killed: list[tuple[int, int]] = []
    monkeypatch.setattr(m, "_probe_bind", lambda host, port: (False, "busy"))
    monkeypatch.setattr(m, "_listening_pids", lambda port: [200])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "200 150 00:05:00 sallyport-daemon serve\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 999)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append((pid, sig)))

    with pytest.raises(SystemExit) as exc:
        m.ensure_port_available("127.0.0.1", 10086, Path("/nonexistent"))
    assert exc.value.code == 2
    assert killed == []  # a live daemon is someone's working bridge — left alone
    err = capsys.readouterr().err
    assert "already in use" in err
    assert "PID 200" in err


def test_ensure_port_available_refuses_non_sallyport_holder(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A non-sallyport process on the port is reported and refused, never killed."""
    import sallyport_daemon.__main__ as m

    killed: list[tuple[int, int]] = []
    monkeypatch.setattr(m, "_probe_bind", lambda host, port: (False, "busy"))
    monkeypatch.setattr(m, "_listening_pids", lambda port: [777])
    monkeypatch.setattr(m, "_ps_snapshot", lambda: "777 1 01:00 some-other-server\n")
    monkeypatch.setattr(m.os, "getpid", lambda: 999)
    monkeypatch.setattr(m.os, "kill", lambda pid, sig: killed.append((pid, sig)))

    with pytest.raises(SystemExit) as exc:
        m.ensure_port_available("127.0.0.1", 10086, Path("/nonexistent"))
    assert exc.value.code == 2
    assert killed == []


# --- auto-broker: the default that keeps a SECOND session from being toolless ---


def test_auto_broker_is_on_by_default_and_opt_outable(monkeypatch: Any) -> None:
    from sallyport_daemon.__main__ import auto_broker_enabled

    monkeypatch.delenv("SALLYPORT_NO_BROKER", raising=False)
    assert auto_broker_enabled(parse_args([])) is True
    assert auto_broker_enabled(parse_args(["--no-broker"])) is False

    monkeypatch.setenv("SALLYPORT_NO_BROKER", "1")
    assert auto_broker_enabled(parse_args([])) is False
    monkeypatch.setenv("SALLYPORT_NO_BROKER", "0")
    assert auto_broker_enabled(parse_args([])) is True
    monkeypatch.setenv("SALLYPORT_NO_BROKER", "")
    assert auto_broker_enabled(parse_args([])) is True


def test_session_label_defaults_to_the_working_directory(monkeypatch: Any, tmp_path: Path) -> None:
    from sallyport_daemon.__main__ import session_label

    workdir = tmp_path / "my project"
    workdir.mkdir()
    monkeypatch.chdir(workdir)
    assert session_label(parse_args([])) == "my-project"
    assert session_label(parse_args(["--session-label", "checkout flow"])) == "checkout-flow"


def test_broker_spawn_argv_stays_recognisable_to_the_reapers(tmp_path: Path) -> None:
    """Two hard constraints on the spawned broker's argv: `_is_broker_command`
    must see a standalone `broker` token (else `doctor --kill-stale` reaps a live
    broker out from under every attached session), and `find_sallyport_processes`
    must be able to see the process at all."""
    from sallyport_daemon.__main__ import _is_broker_command, broker_spawn_argv

    args = parse_args(["--port", "10999", "--secret-file", str(tmp_path / "secret")])
    argv = broker_spawn_argv(args)
    command = " ".join(argv)

    assert _is_broker_command(command)
    assert argv[-1] == "broker"
    found = find_sallyport_processes(f"111 1 00:01 {command}\n", own_pid=999)
    assert len(found) == 1
    assert found[0].pid == 111
    # And it carries this session's own port/secret so the broker serves the
    # same bridge the session would have started itself.
    assert "10999" in argv
    assert str(tmp_path / "secret") in argv


def test_spawn_broker_detaches_all_three_std_fds(monkeypatch: Any, tmp_path: Path) -> None:
    """Inheriting stdout would put a SECOND writer on the MCP wire and hold the
    pipe open past our exit (Claude Code never sees EOF); inheriting stdin would
    let the broker eat MCP request bytes meant for us."""
    import subprocess as _subprocess

    from sallyport_daemon.__main__ import spawn_broker

    captured: dict[str, Any] = {}

    class _FakePopen:
        returncode = None

        def __init__(self, argv: list[str], **kwargs: Any) -> None:
            captured["argv"] = argv
            captured["kwargs"] = kwargs

        def poll(self) -> None:
            return None

    monkeypatch.setattr(_subprocess, "Popen", _FakePopen)
    args = parse_args(["--port", "10999", "--secret-file", str(tmp_path / "secret")])
    assert spawn_broker(args, tmp_path) is not None

    kwargs = captured["kwargs"]
    assert kwargs["stdin"] is _subprocess.DEVNULL
    assert kwargs["stdout"] is _subprocess.DEVNULL
    assert kwargs["stderr"] is not None
    assert kwargs["stderr"] is not _subprocess.DEVNULL
    assert kwargs["start_new_session"] is True
    assert kwargs["close_fds"] is True
    # Its stderr goes to a 0600 log beside the secret, so a failed start is
    # diagnosable rather than silent.
    log = tmp_path / "broker-10999.log"
    assert log.exists()
    assert log.stat().st_mode & 0o777 == 0o600


@pytest.fixture
def short_tmp_dir() -> Iterator[Path]:
    """A short config dir: macOS caps an AF_UNIX path at ~104 bytes, and pytest's
    tmp_path is far too long for a broker socket to bind under."""
    import shutil
    import tempfile

    d = tempfile.mkdtemp(prefix="spm", dir="/tmp")  # noqa: S108 - AF_UNIX needs a short path
    try:
        yield Path(d)
    finally:
        shutil.rmtree(d, ignore_errors=True)


@pytest.mark.asyncio
async def test_attach_refuses_an_unbindable_socket_path_without_spawning(
    monkeypatch: Any, tmp_path: Path
) -> None:
    """Too long for sun_path: say so and fall back to standalone rather than
    spawn a broker that cannot bind and then wait out the whole start budget."""
    from sallyport_daemon.__main__ import attach_or_start_broker

    deep = tmp_path / ("d" * 90) / ("e" * 90)
    called = False

    def _never(*_a: Any, **_kw: Any) -> None:
        nonlocal called
        called = True
        return None

    monkeypatch.setattr("sallyport_daemon.__main__.spawn_broker", _never)
    assert await attach_or_start_broker(parse_args([]), deep) is None
    assert called is False


@pytest.mark.asyncio
async def test_concurrent_sessions_spawn_exactly_one_broker(
    monkeypatch: Any, short_tmp_dir: Path
) -> None:
    """N sessions launching at once must elect ONE spawner. The elected session
    holds the spawn lock for its whole wait, so a sibling cannot re-check
    "still no broker" and start a second one while the first is coming up."""
    from sallyport_daemon.__main__ import attach_or_start_broker

    spawns = 0

    class _AliveChild:
        returncode = None

        def poll(self) -> None:
            return None  # still starting for the whole (short) budget

    def _count(*_a: Any, **_kw: Any) -> Any:
        nonlocal spawns
        spawns += 1
        return _AliveChild()

    monkeypatch.setattr("sallyport_daemon.__main__.spawn_broker", _count)
    monkeypatch.setattr("sallyport_daemon.__main__.BROKER_START_BUDGET_S", 0.6)
    args = parse_args(["--port", "10999"])
    results = await asyncio.gather(*(attach_or_start_broker(args, short_tmp_dir) for _ in range(4)))
    assert results == [None, None, None, None]
    assert spawns == 1


class TestExecReindent:
    """`exec` prints for a human; the MCP layer serialises for a model.

    `_format_result` minifies a large result because every byte is re-read on
    every later turn of a task. A person running `exec` has the opposite need
    and none of that cost, so the CLI puts the indentation back — and only
    there, so the model's copy stays small.
    """

    def test_large_json_block_is_reindented(self) -> None:
        payload = {"tree": [{"role": "button", "name": f"n{i}"} for i in range(300)]}
        compact = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        out = _reindent_for_humans(compact)
        assert "\n" in out
        assert json.loads(out) == payload

    def test_already_pretty_json_is_reproduced_byte_for_byte(self) -> None:
        # Why it is safe to skip re-checking _format_result's size threshold
        # here: re-indenting an already-indented result is the identity.
        pretty = json.dumps(
            {"tabId": 7, "url": "https://example.com/"}, ensure_ascii=False, indent=2
        )
        assert _reindent_for_humans(pretty) == pretty

    def test_non_json_text_is_untouched(self) -> None:
        # A read_text page dump or an error line must survive verbatim, however
        # long — re-indentation applies to JSON results, not to prose.
        prose = 'Error [bad_ref]: click: ref "@e12" no longer resolves'
        assert _reindent_for_humans(prose) == prose
        long_prose = "x" * 9000
        assert _reindent_for_humans(long_prose) == long_prose

    def test_long_but_unparseable_json_like_text_is_untouched(self) -> None:
        broken = "{" + "y" * 9000
        assert _reindent_for_humans(broken) == broken


# ---------------------------------------------------------------------------
# exec exit code follows the MCP result's isError flag, not the text
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("text", "is_error", "expected_rc"),
    [
        ("Error 404 — page not found", False, 0),  # a successful read_text of an error PAGE
        ("Error [domain_not_allowed]: x", True, 5),
        ("nothing wrong here", True, 5),  # failure text need not start with 'Error'
    ],
)
async def test_exec_via_broker_exit_code_follows_iserror_not_prose(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    text: str,
    is_error: bool,
    expected_rc: int,
) -> None:
    """The MCP layer decides failure via `isError`; `exec` used to re-derive it
    from `text.startswith("Error")`, so a page whose text began "Error 404"
    exited 5 while a failure phrased otherwise exited 0. The flag is now carried
    back from the broker and is the ONLY thing the exit code rests on."""
    import argparse

    from sallyport_daemon import __main__ as main_mod

    async def fake_call(*_args: Any, **_kwargs: Any) -> tuple[list[dict[str, Any]], bool]:
        return [{"type": "text", "text": text}], is_error

    monkeypatch.setattr(main_mod, "call_tool_via_broker", fake_call)
    ns = argparse.Namespace(tool="read_text", args=["tabId=7"])
    rc = await main_mod._run_exec_via_broker(ns, b"s" * 32, tmp_path / "broker.sock")
    assert rc == expected_rc
    assert text in capsys.readouterr().out


def test_print_exec_content_does_not_classify(capsys: pytest.CaptureFixture[str]) -> None:
    """Printing is printing: the helper no longer returns a verdict a caller
    could mistake for the tool outcome."""
    from sallyport_daemon.__main__ import _print_exec_content

    assert _print_exec_content([{"type": "text", "text": "Error: looks scary"}]) is None
    assert "Error: looks scary" in capsys.readouterr().out
