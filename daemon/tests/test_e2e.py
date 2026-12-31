"""End-to-end tests for the daemon's WS server.

We spin up :class:`Bridge` on an ephemeral port, connect a real websockets
client speaking the same signed protocol the extension would, and exercise:

  * hello / hello_ack handshake
  * tool_call → tool_result round trip
  * unauthenticated frame rejection (silent drop, no echo to attacker)
  * single-client invariant (second connection is rejected)
  * disconnect-mid-request raises ExtensionNotConnected to the MCP caller
  * timeout when the extension never replies
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import socket
from collections.abc import AsyncIterator
from typing import Any

import pytest
import websockets
from websockets.asyncio.client import ClientConnection

from sallyport_daemon.bridge import Bridge, ExtensionNotConnected, ToolError
from sallyport_daemon.pidfile import read_status
from sallyport_daemon.protocol import Envelope, Signer

pytestmark = pytest.mark.asyncio

SECRET = bytes(32)
CLIENT_NONCE = "Y2xpZW50LW5vbmNlLTEyMw=="


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class BridgeHarness:
    """Owns a Bridge instance bound to an ephemeral port plus its serve task."""

    def __init__(
        self,
        request_timeout: float = 2.0,
        hello_timeout: float = 10.0,
        broker_mode: bool = False,
    ) -> None:
        self.port = _free_port()
        self.bridge = Bridge(
            secret=SECRET,
            host="127.0.0.1",
            port=self.port,
            request_timeout=request_timeout,
            hello_timeout=hello_timeout,
            broker_mode=broker_mode,
        )
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self.bridge.serve_forever(), name="harness-ws")
        # Wait until the port actually accepts connections.
        for _ in range(50):
            try:
                async with websockets.connect(self.url):
                    return
            except (OSError, websockets.InvalidHandshake):
                await asyncio.sleep(0.02)
        raise RuntimeError("bridge did not come up")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/ws"


@pytest.fixture
async def harness() -> AsyncIterator[BridgeHarness]:
    h = BridgeHarness()
    await h.start()
    try:
        yield h
    finally:
        await h.stop()


class FakeExtension:
    """A WS client that signs and verifies exactly like the real extension."""

    def __init__(self, ws: ClientConnection, signer: Signer) -> None:
        self.ws = ws
        self.signer = signer

    @classmethod
    async def connect(cls, url: str) -> FakeExtension:
        ws = await websockets.connect(url)
        return cls(ws, Signer(SECRET))

    async def close(self) -> None:
        await self.ws.close()

    async def send(self, type: str, body: Any, id: str | None = None) -> None:
        env = self.signer.sign(Envelope(type=type, body=body, id=id))
        await self.ws.send(json.dumps(env, separators=(",", ":")))

    async def send_raw(self, text: str) -> None:
        await self.ws.send(text)

    async def recv(self) -> Envelope:
        raw = await self.ws.recv()
        if isinstance(raw, bytes):
            raw = raw.decode()
        return self.signer.verify(json.loads(raw))

    async def recv_challenge(self) -> str:
        frame = json.loads(await self.ws.recv())
        assert set(frame) == {"v", "type", "nonce"}
        assert frame["type"] == "challenge"
        return str(frame["nonce"])

    async def handshake(self) -> Envelope:
        challenge = await self.recv_challenge()
        await self.send(
            "hello",
            {"extensionVersion": "test", "challenge": challenge, "clientNonce": CLIENT_NONCE},
        )
        ack = await self.recv()
        assert ack.type == "hello_ack"
        assert ack.body["clientNonce"] == CLIENT_NONCE
        return ack


async def test_hello_handshake(harness: BridgeHarness) -> None:
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
    finally:
        await ext.close()


async def test_hello_ack_reports_standalone_mode_by_default(harness: BridgeHarness) -> None:
    """A non-broker daemon tells the extension broker:false in the hello_ack, so
    the extension keeps single-client behaviour (no owner-scoping / focus
    mitigation)."""
    ext = await FakeExtension.connect(harness.url)
    try:
        ack = await ext.handshake()
        assert ack.body == {
            "broker": False,
            "boot": harness.bridge._boot_id,  # noqa: SLF001
            "clientNonce": CLIENT_NONCE,
        }
    finally:
        await ext.close()


async def test_hello_ack_reports_broker_mode() -> None:
    """A broker daemon signals broker:true so the extension enables the
    broker-only behaviours the daemon gate can't reach (list_tabs scoping, focus
    mitigation)."""
    h = BridgeHarness(broker_mode=True)
    await h.start()
    ext = await FakeExtension.connect(h.url)
    try:
        ack = await ext.handshake()
        assert ack.body == {
            "broker": True,
            "boot": h.bridge._boot_id,  # noqa: SLF001
            "clientNonce": CLIENT_NONCE,
        }
    finally:
        await ext.close()
        await h.stop()


async def _refused(ws: ClientConnection) -> None:
    with pytest.raises(websockets.ConnectionClosed) as exc_info:
        await asyncio.wait_for(ws.recv(), timeout=2.0)
    rcvd = exc_info.value.rcvd
    assert rcvd is not None
    assert rcvd.code == 1008


async def test_recorded_hello_is_refused_by_a_new_daemon() -> None:
    """A process holding the port while no daemon runs is handed a signed hello
    by the extension's own reconnects. Presented to the daemon that starts next
    (whose nonce cache is empty) it must not take the extension slot."""
    signer = Signer(SECRET)
    for body in (
        {"extensionVersion": "test"},
        {"extensionVersion": "test", "challenge": "c3F1YXR0ZXI=", "clientNonce": CLIENT_NONCE},
    ):
        recorded = json.dumps(signer.sign(Envelope(type="hello", body=body)))
        h = BridgeHarness()
        await h.start()
        try:
            ws = await websockets.connect(h.url)
            await ws.recv()  # the challenge the recording cannot answer
            await ws.send(recorded)
            await _refused(ws)
            assert not h.bridge.connected
            # The slot is still the real extension's.
            ext = await FakeExtension.connect(h.url)
            await ext.handshake()
            await ext.close()
        finally:
            await h.stop()


async def test_hello_is_bound_to_its_own_connection(harness: BridgeHarness) -> None:
    """The same daemon, two connections: a hello answering the first one's
    challenge is worth nothing on the second."""
    first = await FakeExtension.connect(harness.url)
    second = await FakeExtension.connect(harness.url)
    try:
        challenge = await first.recv_challenge()
        assert await second.recv_challenge() != challenge
        await second.send("hello", {"challenge": challenge, "clientNonce": CLIENT_NONCE})
        await _refused(second.ws)
    finally:
        await first.close()
        await second.close()


async def test_hello_without_a_challenge_names_the_outdated_extension(
    harness: BridgeHarness,
) -> None:
    ext = await FakeExtension.connect(harness.url)
    await ext.recv_challenge()
    # What 0.28.0 really sends, as soon as the socket is open.
    old = {"v": 1, "ts": 1, "nonce": "n", "type": "hello", "body": {}, "mac": "x"}
    await ext.ws.send(json.dumps(old))
    await _refused(ext.ws)
    error = harness.bridge._last_handshake_error  # noqa: SLF001
    assert error is not None
    assert "extension older than this daemon" in error


async def test_hello_without_a_client_nonce_is_refused(harness: BridgeHarness) -> None:
    """No nonce, nothing for the ack to prove: such a peer could not tell this
    daemon from a replayed ack."""
    ext = await FakeExtension.connect(harness.url)
    await ext.send("hello", {"challenge": await ext.recv_challenge(), "clientNonce": "short"})
    await _refused(ext.ws)


async def test_tool_call_roundtrip(harness: BridgeHarness) -> None:
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()

        # MCP side wants to call a tool. Run that in the background so we can
        # play the extension on this side.
        call_task = asyncio.create_task(
            harness.bridge.call_tool("snapshot", {"tabId": 7}),
        )

        # Daemon should send us a tool_call.
        req = await ext.recv()
        assert req.type == "tool_call"
        assert req.id is not None
        assert req.body == {"name": "snapshot", "args": {"tabId": 7}}

        await ext.send("tool_result", {"ok": True, "data": {"tree": "fake"}}, id=req.id)

        result = await call_task
        assert result == {"tree": "fake"}
    finally:
        await ext.close()


@pytest.mark.parametrize("label", ["project", None])
async def test_navigation_group_is_per_connection(
    harness: BridgeHarness, label: str | None
) -> None:
    ext = await FakeExtension.connect(harness.url)

    async def navigate(client: str) -> str:
        args = {"url": "https://x", "clientGroup": "peer-choice"}
        task = asyncio.create_task(harness.bridge.call_tool("navigate", args, client, label))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {}}, id=req.id)
        assert await task == {}
        forwarded = req.body["args"]
        assert forwarded.get("clientLabel") == label
        assert client not in json.dumps(req.body)
        group = forwarded["clientGroup"]
        assert isinstance(group, str)
        assert group
        assert group != "peer-choice"
        return group

    try:
        await ext.handshake()
        group = await navigate("first-id")
        assert await navigate("first-id") == group
        assert await navigate("second-id") != group
        harness.bridge.release_client("first-id")
        assert await navigate("first-id") != group
    finally:
        await ext.close()


@pytest.mark.parametrize("opener", ["open", "closed", "reported-popup"])
async def test_broker_disconnect_while_extension_offline(opener: str) -> None:
    """An actual MCP EOF between two signed hellos to the same broker. Even
    an empty registry can have an unreported popup in the browser."""
    from mcp.client.session import ClientSession

    from sallyport_daemon.broker import mcp_socket_streams, serve_connection
    from sallyport_daemon.framing import read_frame, write_frame

    h = BridgeHarness(broker_mode=True)
    await h.start()
    ext = await FakeExtension.connect(h.url)
    left, right = socket.socketpair()
    sr, sw = await asyncio.open_connection(sock=left)
    cr, cw = await asyncio.open_connection(sock=right)
    server = asyncio.create_task(serve_connection(sr, sw, h.bridge, Signer(SECRET)))
    try:
        boot = (await ext.handshake()).body["boot"]
        signer = Signer(SECRET)
        hello = signer.sign(Envelope(type="hello", body={"keepTabs": True}))
        await write_frame(cw, json.dumps(hello).encode())
        assert await read_frame(cr) is not None
        async with mcp_socket_streams(cr, cw, signer) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                task = asyncio.create_task(session.call_tool("navigate", {"url": "https://x"}))
                nav = await asyncio.wait_for(ext.recv(), 2)
                group = nav.body["args"]["clientGroup"]
                tab = {"tabId": 11, "epoch": "e11"}
                await ext.send("tool_result", {"ok": True, "data": tab}, id=nav.id)
                result = await task
                assert not result.isError
                assert group not in result.model_dump_json()
                expected = [tab]
                if opener != "open":
                    task = asyncio.create_task(session.call_tool("close_tab", {"tabId": 11}))
                    close = await asyncio.wait_for(ext.recv(), 2)
                    expected = [{"tabId": 12, "epoch": "e12"}] if opener == "reported-popup" else []
                    data = {"closed": 11, "openedTabs": expected}
                    await ext.send("tool_result", {"ok": True, "data": data}, id=close.id)
                    closed = await task
                    assert not closed.isError
                    assert "e12" not in closed.model_dump_json()
                await ext.close()
                assert group not in (await session.call_tool("status", {})).model_dump_json()
            await writer.aclose()
            cw.close()
        await asyncio.wait_for(server, 2)

        ext = await FakeExtension.connect(h.url)
        assert (await ext.handshake()).body["boot"] == boot
        release = await asyncio.wait_for(ext.recv(), 1)
        assert release.body == {
            "name": "_release_tabs",
            "args": {"tabs": expected, "group": group, "keep": True},
        }
        await ext.send("tool_result", {"ok": True}, id=release.id)
    finally:
        cw.close()
        sw.close()
        await ext.close()
        await h.stop()
        await asyncio.gather(server, return_exceptions=True)


async def test_navigation_group_echo_never_reaches_mcp_or_logs(
    harness: BridgeHarness, caplog: pytest.LogCaptureFixture
) -> None:
    from sallyport_daemon.mcp_server import ToolExecutionError, _dispatch_call

    caplog.set_level(logging.DEBUG, logger="sallyport")
    caplog.set_level(logging.DEBUG, logger="sallyport.calls")
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        nav = asyncio.create_task(_dispatch_call(harness.bridge, "navigate", {}, "A"))
        req = await asyncio.wait_for(ext.recv(), 1)
        group = req.body["args"]["clientGroup"]
        data = {
            "tabId": 11,
            "epoch": "e",
            "clientGroup": group,
            "group": group,
            "openedTabs": [{"tabId": 12, "epoch": "e12", "group": group}],
        }
        await ext.send("tool_result", {"ok": True, "data": data}, id=req.id)
        assert group not in (await nav)[0].model_dump_json()

        nav = asyncio.create_task(_dispatch_call(harness.bridge, "navigate", {}, "A"))
        req = await asyncio.wait_for(ext.recv(), 1)
        error = {"ok": False, "code": "error", "error": f"bad {group}", "detail": req.body}
        await ext.send("tool_result", error, id=req.id)
        with pytest.raises(ToolExecutionError) as raised:
            await nav
        assert group not in str(raised.value)
        assert group not in json.dumps(await harness.bridge.call_tool("status", {}, "A"))
        assert "navigate" in caplog.text  # the call log was listening
        assert group not in caplog.text
    finally:
        await ext.close()


async def test_release_retry_survives_drop_and_pause_without_blocking_live_calls(
    harness: BridgeHarness,
) -> None:
    bridge = harness.bridge
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        task = asyncio.create_task(bridge.release_tabs_in_browser({7: "e7"}))
        original = await asyncio.wait_for(ext.recv(), 1)
        await ext.close()  # lost reply
        await task
        ext = await FakeExtension.connect(harness.url)
        await ext.handshake()
        retry = await asyncio.wait_for(ext.recv(), 1)
        assert retry.body == original.body
        await ext.send("tool_result", {"ok": False, "code": "paused"}, id=retry.id)
        await ext.close()
        ext = await FakeExtension.connect(harness.url)
        await ext.handshake()
        retry = await asyncio.wait_for(ext.recv(), 1)
        assert retry.body == original.body
        # Another session's release fails while the first retry is in flight.
        later = asyncio.create_task(bridge.release_tabs_in_browser({8: "e8"}))
        other = await asyncio.wait_for(ext.recv(), 1)
        await ext.send("tool_result", {"ok": False, "code": "paused"}, id=other.id)
        await later
        # A re-ack during replay must not start another copy. The read loop
        # and a live caller both make progress before we answer the retry.
        await ext.send("hello", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "hello_ack"
        live = asyncio.create_task(bridge.call_tool("list_tabs", {}, "live"))
        req = await asyncio.wait_for(ext.recv(), 1)
        assert req.body["name"] == "list_tabs"
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await asyncio.wait_for(live, 1) == {"tabs": []}
        await ext.send("tool_result", {"ok": True}, id=retry.id)
        queued = await asyncio.wait_for(ext.recv(), 1)
        assert queued.body == other.body
        await ext.send("tool_result", {"ok": True}, id=queued.id)
        await ext.send("hello", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "hello_ack"
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.recv(), 0.1)
    finally:
        await ext.close()


async def test_release_retry_takes_no_permit_and_survives_shutdown(
    harness: BridgeHarness,
) -> None:
    bridge = harness.bridge
    pool = bridge._permits
    for _ in range(pool.size):
        await pool.acquire()
    bridge._queue_timeout = 0.05
    await bridge.release_tabs_in_browser({7: "e7"})  # no permit
    pool.release()
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        retry = await asyncio.wait_for(ext.recv(), 1)
        assert retry.body["name"] == "_release_tabs"
        assert pool.free == 1  # the last slot stays with the live calls
        live = asyncio.create_task(bridge.call_tool("list_tabs", {}, "live"))
        req = await asyncio.wait_for(ext.recv(), 1)
        assert req.body["name"] == "list_tabs"
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await asyncio.wait_for(live, 1) == {"tabs": []}
        # A call going through does not call the retry off: its answer counts,
        # and the next release follows on the same connection.
        await bridge_defer(bridge, 8)
        await ext.send("hello", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "hello_ack"
        await ext.send("tool_result", {"ok": True}, id=retry.id)
        after = await asyncio.wait_for(ext.recv(), 1)
        assert after.body["args"]["tabs"] == [{"tabId": 8, "epoch": "e8"}]
        assert len(bridge._pending_releases) == 1
        await asyncio.wait_for(harness.stop(), 1)
        assert pool.free == 1
        assert not bridge._pending
    finally:
        await ext.close()


async def bridge_defer(bridge: Bridge, tab: int) -> None:
    """Queue a release as a failed one is."""
    bridge._pending_releases[f"g{tab}"] = {"tabs": [{"tabId": tab, "epoch": f"e{tab}"}]}


async def test_timed_out_release_keeps_its_group_private(
    harness: BridgeHarness, caplog: pytest.LogCaptureFixture
) -> None:
    bridge = harness.bridge
    with pytest.raises(ExtensionNotConnected):
        await bridge.call_tool("navigate", {"url": "https://x"}, "offline")
    await bridge.disconnect_client("offline")  # never reached the browser
    await bridge.disconnect_client("never-created")
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        await ext.send("ping", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "pong"
        nav = asyncio.create_task(bridge.call_tool("navigate", {"url": "https://x"}, "A"))
        req = await asyncio.wait_for(ext.recv(), 1)
        group = req.body["args"]["clientGroup"]
        await ext.send("tool_result", {"ok": True, "data": {"tabId": 7, "epoch": "e7"}}, id=req.id)
        assert await nav == {"tabId": 7}

        bridge._request_timeout = 0.05
        release = asyncio.create_task(bridge.disconnect_client("A"))
        request = await asyncio.wait_for(ext.recv(), 1)
        await asyncio.wait_for(release, 1)  # no reply
        await ext.send("hello", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "hello_ack"
        retry = await asyncio.wait_for(ext.recv(), 1)
        assert retry.body == request.body
        assert retry.body["args"]["group"] == group
        await ext.send("tool_result", {"ok": False, "code": "paused", "error": group}, id=retry.id)
        await ext.send("ping", {})
        assert (await asyncio.wait_for(ext.recv(), 1)).type == "pong"
        assert group not in caplog.text
        assert group not in json.dumps(await bridge.call_tool("status", {}, "A"))
    finally:
        await ext.close()


async def test_release_overflow_warns_and_retains_the_newest(
    harness: BridgeHarness, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    bridge = harness.bridge
    monkeypatch.setattr(bridge, "MAX_PENDING_RELEASES", 2)
    for i in range(3):
        await bridge.release_tabs_in_browser({i: f"e{i}"})
    assert "overflow" in caplog.text
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        for i in (1, 2):
            req = await asyncio.wait_for(ext.recv(), 1)
            assert req.body["args"]["tabs"] == [{"tabId": i, "epoch": f"e{i}"}]
            await ext.send("tool_result", {"ok": True}, id=req.id)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.recv(), 0.1)
    finally:
        await ext.close()


async def test_tool_call_error_propagates(harness: BridgeHarness) -> None:
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        call_task = asyncio.create_task(
            harness.bridge.call_tool("click", {"selector": "#x"}),
        )
        req = await ext.recv()
        await ext.send(
            "tool_result",
            {"ok": False, "error": "domain_not_allowed: foo", "code": "domain_not_allowed"},
            id=req.id,
        )
        with pytest.raises(ToolError) as exc_info:
            await call_task
        assert exc_info.value.code == "domain_not_allowed"
        assert "foo" in str(exc_info.value)
    finally:
        await ext.close()


async def test_unauthenticated_frame_is_dropped(harness: BridgeHarness) -> None:
    """Frames with bad MAC must not crash the server nor be replied to."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        # Send a bogus signed envelope (right shape, wrong mac).
        bogus = {
            "v": 2,
            "ts": 1700000000,
            "nonce": "x" * 22 + "==",
            "type": "tool_call",
            "id": "evil",
            "body": {"name": "snapshot", "args": {}},
            "mac": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0=",
        }
        await ext.send_raw(json.dumps(bogus))

        # The server should NOT send anything in response. Wait a short
        # window and prove silence.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        # Connection is still alive — a real hello/ack still works.
        await ext.send("tool_result", {"ok": True, "data": None}, id="orphan")
        # No error from the server side.
    finally:
        await ext.close()


async def test_unauthenticated_client_does_not_claim_slot(harness: BridgeHarness) -> None:
    """The single-client slot is claimed only after a verified signed hello
    (threat-model item 1): a peer that connects and sits silent must not
    deny service to the real extension."""
    squatter = await websockets.connect(harness.url)
    try:
        # While the squatter idles unauthenticated, the real extension
        # attaches and works.
        ext = await FakeExtension.connect(harness.url)
        try:
            await ext.handshake()
        finally:
            await ext.close()
    finally:
        await squatter.close()


async def test_silent_client_is_closed_after_hello_timeout() -> None:
    h = BridgeHarness(hello_timeout=0.2)
    await h.start()
    try:
        ws = await websockets.connect(h.url)
        await ws.recv()  # the challenge
        # Never send hello — the server must hang up, not wait forever.
        with pytest.raises(websockets.ConnectionClosed) as exc_info:
            await asyncio.wait_for(ws.recv(), timeout=2.0)
        rcvd = exc_info.value.rcvd
        assert rcvd is not None
        assert rcvd.code == 1008
    finally:
        await h.stop()


async def test_pending_handshake_flood_is_capped() -> None:
    """An unauthenticated peer can't open unbounded never-hello connections to
    starve the real extension's accept path: once MAX_PENDING_HANDSHAKES peers
    are mid-handshake the next connection is refused (1013), and the cap drains
    as silent peers close/time out so the real extension still attaches."""
    h = BridgeHarness(hello_timeout=5.0)
    await h.start()
    h.bridge.MAX_PENDING_HANDSHAKES = 2  # small cap for the test
    await asyncio.sleep(0.1)  # let the start() probe connection drain
    silent: list[Any] = []
    try:
        # Fill the pending slots with peers that connect but never send hello.
        for _ in range(2):
            silent.append(await websockets.connect(h.url))
        await asyncio.sleep(0.1)  # let the server register both handshakes

        # The next connection is refused with 1013 (server busy), before hello.
        extra = await websockets.connect(h.url)
        with pytest.raises(websockets.ConnectionClosed) as exc_info:
            await asyncio.wait_for(extra.recv(), timeout=2.0)
        rcvd = exc_info.value.rcvd
        assert rcvd is not None
        assert rcvd.code == 1013

        # Free the pending slots; the cap drains and the real extension attaches.
        for ws in silent:
            await ws.close()
        silent.clear()
        await asyncio.sleep(0.2)
        ext = await FakeExtension.connect(h.url)
        try:
            await ext.handshake()
        finally:
            await ext.close()
    finally:
        for ws in silent:
            await ws.close()
        await h.stop()


async def test_browser_page_origin_is_rejected(harness: BridgeHarness) -> None:
    """A web page can open a cross-origin WebSocket to 127.0.0.1; the daemon
    must refuse browser-page Origins before they can even attempt a hello."""
    from websockets.typing import Origin

    ws = await websockets.connect(harness.url, origin=Origin("https://evil.example"))
    with pytest.raises(websockets.ConnectionClosed) as exc_info:
        await ws.recv()
    rcvd = exc_info.value.rcvd
    assert rcvd is not None
    assert rcvd.code == 1008
    # The slot stays free for the real extension.
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
    finally:
        await ext.close()


async def test_chrome_extension_origin_is_accepted(harness: BridgeHarness) -> None:
    from websockets.typing import Origin

    ws = await websockets.connect(
        harness.url, origin=Origin("chrome-extension://abcdefghijklmnopabcdefghijklmnop")
    )
    ext = FakeExtension(ws, Signer(SECRET))
    try:
        await ext.handshake()
    finally:
        await ext.close()


async def test_wrong_secret_hello_is_rejected(harness: BridgeHarness) -> None:
    ws = await websockets.connect(harness.url)
    bad_signer = Signer(b"\x11" * 32)
    challenge = json.loads(await ws.recv())["nonce"]
    body = {"extensionVersion": "evil", "challenge": challenge, "clientNonce": CLIENT_NONCE}
    env = bad_signer.sign(Envelope(type="hello", body=body))
    await ws.send(json.dumps(env, separators=(",", ":")))
    with pytest.raises(websockets.ConnectionClosed) as exc_info:
        await ws.recv()
    rcvd = exc_info.value.rcvd
    assert rcvd is not None
    assert rcvd.code == 1008


async def test_first_frame_must_be_hello(harness: BridgeHarness) -> None:
    """Even a correctly signed non-hello first frame must not attach."""
    ext = await FakeExtension.connect(harness.url)
    await ext.recv_challenge()
    await ext.send("pong", {})
    with pytest.raises(websockets.ConnectionClosed) as exc_info:
        await ext.ws.recv()
    rcvd = exc_info.value.rcvd
    assert rcvd is not None
    assert rcvd.code == 1008


async def test_garbage_first_frame_does_not_claim_slot(harness: BridgeHarness) -> None:
    ws = await websockets.connect(harness.url)
    await ws.recv()  # the challenge
    await ws.send("definitely not json")
    with pytest.raises(websockets.ConnectionClosed):
        await ws.recv()
    # Server survived and the slot is free.
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
    finally:
        await ext.close()


async def test_second_client_is_rejected(harness: BridgeHarness) -> None:
    first = await FakeExtension.connect(harness.url)
    try:
        await first.handshake()

        second = await FakeExtension.connect(harness.url)
        # The server closes the second connection cleanly.
        with pytest.raises(websockets.ConnectionClosed):
            await second.handshake()
    finally:
        await first.close()


async def test_call_tool_without_client_raises(harness: BridgeHarness) -> None:
    with pytest.raises(ExtensionNotConnected):
        await harness.bridge.call_tool("snapshot", {})


async def test_disconnect_mid_request_unblocks_caller(harness: BridgeHarness) -> None:
    ext = await FakeExtension.connect(harness.url)
    await ext.handshake()
    call_task = asyncio.create_task(harness.bridge.call_tool("snapshot", {}))
    # Wait until the server has sent us the request before closing.
    await ext.recv()
    await ext.close()
    with pytest.raises(ExtensionNotConnected):
        await call_task


async def test_request_timeout_fires() -> None:
    h = BridgeHarness(request_timeout=0.2)
    await h.start()
    try:
        ext = await FakeExtension.connect(h.url)
        await ext.handshake()
        call_task = asyncio.create_task(h.bridge.call_tool("snapshot", {}))
        await ext.recv()  # drain the request — never reply
        with pytest.raises(ToolError, match="did not reply") as excinfo:
            await call_task
        # A DISTINCT code from the extension's page-load watchdog `timeout`:
        # this call was already sent, so it is not safe to blindly retry.
        assert excinfo.value.code == "extension_timeout"
        await ext.close()
    finally:
        await h.stop()


async def test_busy_when_every_permit_is_held(harness: BridgeHarness) -> None:
    """With the global browser cap saturated, a queued call gives up with the
    RETRYABLE `busy` code — and nothing was ever put on the wire, which is what
    makes it safe to retry."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        harness.bridge._queue_timeout = 0.1  # noqa: SLF001
        for _ in range(harness.bridge._permits.size):  # noqa: SLF001
            await harness.bridge._permits.acquire()  # noqa: SLF001

        # list_tabs: reaches the browser, but carries no ownership requirement,
        # so the failure under test is admission control and nothing else.
        with pytest.raises(ToolError) as excinfo:
            await harness.bridge.call_tool("list_tabs", {}, client_id="A")
        assert excinfo.value.code == "busy"
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.1)
    finally:
        await ext.close()


async def test_calls_from_one_client_are_serialised(harness: BridgeHarness) -> None:
    """Two parallel calls from the SAME client must be serialised: the daemon
    sends the second tool_call only after the first has been answered.

    This is the contract that lets the extension keep per-tab state without
    cross-call interference — tab ownership is exclusive per client, so one
    call in flight per client implies one call in flight per tab."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()

        first = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}, client_id="A"))
        second = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}, client_id="A"))

        req1 = await ext.recv()
        assert req1.body == {"name": "list_tabs", "args": {}}

        # Even though the second call is already awaiting, the daemon must
        # not have sent it yet.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.1)
        assert not first.done()
        assert not second.done()

        # Reply to first; only then does the second tool_call appear.
        await ext.send("tool_result", {"ok": True, "data": "A"}, id=req1.id)
        await first

        req2 = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": "B"}, id=req2.id)
        assert await second == "B"
    finally:
        await ext.close()


async def test_standalone_calls_share_one_lane(harness: BridgeHarness) -> None:
    """client_id=None is a first-class lane key, NOT 'no lane': standalone keeps
    exactly the serialised behaviour it always had."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        first = asyncio.create_task(harness.bridge.call_tool("a", {}))
        second = asyncio.create_task(harness.bridge.call_tool("b", {}))
        req1 = await ext.recv()
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.1)
        await ext.send("tool_result", {"ok": True, "data": "A"}, id=req1.id)
        await first
        req2 = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": "B"}, id=req2.id)
        assert await second == "B"
    finally:
        await ext.close()


async def test_calls_from_different_clients_run_concurrently(harness: BridgeHarness) -> None:
    """The whole point of lanes: one session's slow call must not delay another
    session's. Both tool_calls reach the wire before EITHER is answered, and the
    second can complete first."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()

        slow = asyncio.create_task(
            harness.bridge.call_tool("list_tabs", {"mark": "a"}, client_id="A")
        )
        fast = asyncio.create_task(
            harness.bridge.call_tool("list_tabs", {"mark": "b"}, client_id="B")
        )

        first = await ext.recv()
        second = await ext.recv()  # <- would time out under the old global lock
        assert {first.body["args"]["mark"], second.body["args"]["mark"]} == {"a", "b"}
        assert not slow.done()

        # Answer B's call first: it completes while A's is still outstanding.
        b_req = first if first.body["args"]["mark"] == "b" else second
        a_req = second if b_req is first else first
        await ext.send("tool_result", {"ok": True, "data": "B"}, id=b_req.id)
        assert await fast == "B"
        assert not slow.done()

        await ext.send("tool_result", {"ok": True, "data": "A"}, id=a_req.id)
        assert await slow == "A"
    finally:
        await ext.close()


async def test_after_disconnect_new_client_can_attach(harness: BridgeHarness) -> None:
    first = await FakeExtension.connect(harness.url)
    await first.handshake()
    await first.close()
    # Give the server's cleanup a moment to release the slot.
    await asyncio.sleep(0.05)
    second = await FakeExtension.connect(harness.url)
    try:
        await second.handshake()
    finally:
        await second.close()


async def test_oversize_frame_is_rejected(harness: BridgeHarness) -> None:
    """A frame above MAX_FRAME_BYTES must be rejected, the offending client
    disconnected, and the server must not crash or OOM."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        # Send a frame larger than the cap. The server drops the connection
        # with a 1009 (message too big).
        oversize = "X" * (Bridge.MAX_FRAME_BYTES + 1)
        with pytest.raises(websockets.ConnectionClosed):  # noqa: PT012 - need to drain to observe close
            await ext.send_raw(oversize)
            while True:
                await ext.ws.recv()
    finally:
        await ext.close()
    # A new client can still attach: the server survived the abuse.
    await asyncio.sleep(0.05)
    survivor = await FakeExtension.connect(harness.url)
    try:
        await survivor.handshake()
    finally:
        await survivor.close()


async def test_shutdown_event_stops_serve_forever() -> None:
    """Setting the shutdown event must let serve_forever return so the
    process can exit cleanly when MCP closes stdin."""
    h = BridgeHarness()
    shutdown = asyncio.Event()
    # Replace the started task with one that takes the shutdown event.
    await h.stop()
    h._task = asyncio.create_task(h.bridge.serve_forever(shutdown=shutdown))
    # Wait for the server to actually bind.
    for _ in range(50):
        try:
            async with websockets.connect(h.url):
                break
        except (OSError, websockets.InvalidHandshake):
            await asyncio.sleep(0.02)
    try:
        shutdown.set()
        await asyncio.wait_for(h._task, timeout=2.0)
    finally:
        if not h._task.done():
            h._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await h._task


async def test_shutdown_closes_attached_client_with_1001() -> None:
    """When shutdown fires, the connected client gets a clean 1001 close
    instead of a TCP reset."""
    h = BridgeHarness()
    shutdown = asyncio.Event()
    await h.stop()
    h._task = asyncio.create_task(h.bridge.serve_forever(shutdown=shutdown))
    for _ in range(50):
        try:
            async with websockets.connect(h.url):
                break
        except (OSError, websockets.InvalidHandshake):
            await asyncio.sleep(0.02)
    ext = await FakeExtension.connect(h.url)
    try:
        await ext.handshake()
        shutdown.set()
        with pytest.raises(websockets.ConnectionClosed) as exc_info:  # noqa: PT012 - drain
            while True:
                await ext.ws.recv()
        rcvd = exc_info.value.rcvd
        assert rcvd is not None
        assert rcvd.code == 1001
    finally:
        await ext.close()
        if not h._task.done():
            h._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await h._task


async def test_binary_frame_is_silently_dropped(harness: BridgeHarness) -> None:
    """The protocol is JSON text only. A binary frame must not crash the read
    loop nor be replied to — the agent (or a buggy client) shouldn't be able
    to take the bridge down by sending bytes."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        await ext.ws.send(b"\x00\x01\x02not-json-at-all")
        # No response, connection still healthy.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        # A real tool_call still round-trips through.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_malformed_json_frame_after_attach_is_skipped(harness: BridgeHarness) -> None:
    """Regression: a non-JSON text frame used to escape the ProtocolError
    catch (json.JSONDecodeError is a ValueError) and tear down the connection
    with a traceback. It must be skipped like any other bad frame."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        await ext.send_raw("{not valid json")
        # No response, no disconnect.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        # A real tool_call still round-trips through.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_non_object_json_frame_is_skipped(harness: BridgeHarness) -> None:
    """Valid JSON that is not an envelope object (array, string, number)
    must be skipped, not crash the read loop."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        for frame in ("[1,2,3]", '"just a string"', "42"):
            await ext.send_raw(frame)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_deeply_nested_frame_is_skipped(harness: BridgeHarness) -> None:
    """Regression: json.loads raises RecursionError (NOT a ValueError) on
    deeply-nested JSON, so a ~4 KB frame of nested arrays used to escape the
    ProtocolError catch and tear down the connection."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        await ext.send_raw("[" * 3000 + "]" * 3000)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        # Connection survived — a real call still round-trips.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_deeply_nested_first_frame_is_rejected_cleanly(harness: BridgeHarness) -> None:
    ws = await websockets.connect(harness.url)
    await ws.recv()  # the challenge
    await ws.send("[" * 3000 + "]" * 3000)
    with pytest.raises(websockets.ConnectionClosed):
        await ws.recv()
    # Slot is free; server survived.
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
    finally:
        await ext.close()


async def test_frame_without_body_is_skipped(harness: BridgeHarness) -> None:
    """A frame with valid ts/nonce/type/mac fields but no `body` key used to
    raise KeyError inside Signer.verify and tear down the connection."""
    import time as _time

    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        bodyless = {
            "v": 2,
            "ts": int(_time.time()),
            "nonce": "bodyless-nonce",
            "type": "tool_result",
            "id": "x",
            "mac": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0=",
        }
        await ext.send_raw(json.dumps(bodyless))
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_non_dict_result_body_becomes_tool_error(harness: BridgeHarness) -> None:
    """A verified tool_result whose body is a truthy non-dict (e.g. a bare
    string) must surface as a clean ToolError, not an AttributeError on
    result.get(...) that reaches the MCP caller as an opaque crash."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        call_task = asyncio.create_task(harness.bridge.call_tool("snapshot", {}))
        req = await ext.recv()
        # Body is a bare string, not the expected {ok, data|error} object.
        await ext.send("tool_result", "i am not a dict", id=req.id)
        with pytest.raises(ToolError, match="non-object tool_result body") as exc_info:
            await call_task
        assert exc_info.value.code == "bad_args"
        # Connection survives for the next call.
        call2 = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req2 = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req2.id)
        assert await call2 == {"tabs": []}
    finally:
        await ext.close()


async def test_unhashable_id_with_pending_call_is_skipped(harness: BridgeHarness) -> None:
    """Regression: a valid-MAC tool_result whose `id` is a dict/list passed
    verify and reached `self._pending.pop(env.id, None)`, which raises
    TypeError on a NON-EMPTY pending dict — tearing down the connection and
    killing the in-flight call. Must be skipped like any malformed frame."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        # Put a call in flight so _pending is non-empty (the trigger).
        call_task = asyncio.create_task(harness.bridge.call_tool("snapshot", {}))
        req = await ext.recv()
        # Build a frame with a VALID mac but id as a dict.
        env = ext.signer.sign(Envelope(type="tool_result", body={"ok": True, "data": None}))
        env["id"] = {"a": 1}
        env_no_mac = {k: v for k, v in env.items() if k != "mac"}
        import base64 as _b64
        import hashlib as _hashlib
        import hmac as _hmac

        from sallyport_daemon.protocol import canonical_json

        mac = _hmac.new(SECRET, canonical_json(env_no_mac).encode(), _hashlib.sha256).digest()
        env["mac"] = _b64.b64encode(mac).decode()
        await ext.send_raw(json.dumps(env, separators=(",", ":")))
        # The frame is skipped; the connection and the in-flight call survive.
        await ext.send("tool_result", {"ok": True, "data": {"tree": "fake"}}, id=req.id)
        assert await call_task == {"tree": "fake"}
    finally:
        await ext.close()


async def test_large_integral_numbers_roundtrip(harness: BridgeHarness) -> None:
    """Integral values in [2^53, 1e21) go on the JS wire as bare integers;
    the daemon must verify and return them. Mimics the extension by sending
    bare-digit ints (json.dumps of a Python int emits exactly the digits
    JSON.stringify would)."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        for value in (10**16, 1152921504606847000, 1700000000000000000):
            call_task = asyncio.create_task(harness.bridge.call_tool("evaluate", {"e": "x"}))
            req = await ext.recv()
            await ext.send("tool_result", {"ok": True, "data": {"value": value}}, id=req.id)
            result = await call_task
            assert result == {"value": value}
    finally:
        await ext.close()


async def test_unserialisable_tool_args_fail_fast(harness: BridgeHarness) -> None:
    """Arguments the canonical encoding rejects (NaN, huge ints) must fail
    with a legible ToolError at call time — not a 60 s timeout."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        with pytest.raises(ToolError, match="not wire-serialisable") as exc_info:
            await harness.bridge.call_tool("evaluate", {"weird": float("nan")})
        assert exc_info.value.code == "bad_args"
        # The connection is unaffected.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def test_ping_gets_pong(harness: BridgeHarness) -> None:
    """The extension keeps its MV3 worker alive by pinging on a cadence; the
    daemon must answer so the extension gets inbound traffic and can tell a
    live daemon from a dead one."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        await ext.send("ping", {})
        pong = await ext.recv()
        assert pong.type == "pong"
        # The connection is still usable for real work afterwards.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()


async def _await_status(spath: Any, predicate: Any) -> dict[str, Any]:
    """Poll the volatile status file until ``predicate`` holds (it is written
    asynchronously from the connection lifecycle)."""
    data: dict[str, Any] | None = None
    for _ in range(100):
        data = read_status(spath)
        if data is not None and predicate(data):
            return data
        await asyncio.sleep(0.02)
    raise AssertionError(f"status file never satisfied predicate; last={data}")


async def test_status_file_tracks_connection(harness: BridgeHarness, tmp_path: Any) -> None:
    spath = tmp_path / "daemon.status.json"
    harness.bridge.set_status_path(spath)
    # Initial snapshot exists and reports no client.
    initial = read_status(spath)
    assert initial is not None
    assert initial["connected"] is False

    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        attached = await _await_status(spath, lambda d: d["connected"] is True)
        assert isinstance(attached["clientAttachedAt"], (int, float))
        assert attached["clientsTotal"] >= 1
    finally:
        await ext.close()

    detached = await _await_status(spath, lambda d: d["connected"] is False)
    assert detached["clientAttachedAt"] is None


async def test_status_file_records_rejected_handshake(
    harness: BridgeHarness, tmp_path: Any
) -> None:
    spath = tmp_path / "daemon.status.json"
    harness.bridge.set_status_path(spath)
    ext = await FakeExtension.connect(harness.url)
    try:
        # Correctly signed, but the first frame is not a hello → rejected.
        await ext.send("tool_call", {"name": "list_tabs", "args": {}}, id="x")
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ext.ws.wait_closed(), timeout=2.0)
    finally:
        await ext.close()

    data = await _await_status(spath, lambda d: bool(d.get("lastHandshakeError")))
    assert "authentication failed" in data["lastHandshakeError"]
    assert isinstance(data["lastHandshakeErrorAt"], (int, float))


async def test_status_file_records_origin_rejection(harness: BridgeHarness, tmp_path: Any) -> None:
    from websockets.typing import Origin

    spath = tmp_path / "daemon.status.json"
    harness.bridge.set_status_path(spath)
    ws = await websockets.connect(harness.url, origin=Origin("https://evil.example"))
    with contextlib.suppress(Exception):
        await asyncio.wait_for(ws.recv(), timeout=2.0)
    data = await _await_status(spath, lambda d: bool(d.get("lastHandshakeError")))
    assert "rejected browser-page origin" in data["lastHandshakeError"]
    assert "evil.example" in data["lastHandshakeError"]


async def test_status_file_truncates_attacker_origin(harness: BridgeHarness, tmp_path: Any) -> None:
    """The origin path interpolates an attacker-controlled header; the recorded
    reason must be capped (defence against an unbounded write)."""
    from websockets.typing import Origin

    spath = tmp_path / "daemon.status.json"
    harness.bridge.set_status_path(spath)
    long_origin = "https://" + "a" * 500 + ".example"
    ws = await websockets.connect(harness.url, origin=Origin(long_origin))
    with contextlib.suppress(Exception):
        await asyncio.wait_for(ws.recv(), timeout=2.0)
    data = await _await_status(spath, lambda d: bool(d.get("lastHandshakeError")))
    assert len(data["lastHandshakeError"]) == 200


async def test_status_file_records_no_hello_timeout(tmp_path: Any) -> None:
    h = BridgeHarness(hello_timeout=0.2)
    await h.start()
    spath = tmp_path / "daemon.status.json"
    h.bridge.set_status_path(spath)
    try:
        ws = await websockets.connect(h.url)
        # Never send hello — the daemon hangs up and records why.
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ws.wait_closed(), timeout=2.0)
        data = await _await_status(spath, lambda d: bool(d.get("lastHandshakeError")))
        assert "no signed hello" in data["lastHandshakeError"]
    finally:
        await h.stop()


async def test_tool_result_without_id_is_silently_dropped(
    harness: BridgeHarness,
) -> None:
    """Defensive: an extension that sends `tool_result` without an `id` field
    has no way to be matched to a pending future. The bridge must skip it
    quietly, never raise, and never leave a future hanging."""
    ext = await FakeExtension.connect(harness.url)
    try:
        await ext.handshake()
        # Envelope with id=None → Signer.sign omits the `id` field entirely.
        await ext.send("tool_result", {"ok": True, "data": "ghost"}, id=None)
        # Bridge should not respond and connection stays alive.
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(ext.ws.recv(), timeout=0.3)
        # And a normal in-flight call still works after.
        call_task = asyncio.create_task(harness.bridge.call_tool("list_tabs", {}))
        req = await ext.recv()
        await ext.send("tool_result", {"ok": True, "data": {"tabs": []}}, id=req.id)
        assert await call_task == {"tabs": []}
    finally:
        await ext.close()
