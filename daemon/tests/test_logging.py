"""What the daemon writes to its log: one line per call, no SDK noise."""

from __future__ import annotations

import logging

import pydantic
import pytest
from mcp.types import ClientRequest

from sallyport_daemon.__main__ import _RejectedRequestFilter
from sallyport_daemon.bridge import Bridge, ToolError


def test_a_rejected_sdk_request_is_logged_in_one_line() -> None:
    """The real failure, produced by the installed SDK's own models: a client
    probing `server/discover` before `initialize`."""
    with pytest.raises(pydantic.ValidationError) as exc:
        ClientRequest.model_validate({"method": "server/discover", "params": {"_meta": {}}})
    text = f"Failed to validate request: {exc.value}"
    assert text.count("\n") > 20

    record = logging.LogRecord("root", logging.WARNING, "x", 1, text, None, None)
    assert _RejectedRequestFilter().filter(record) is True
    assert record.getMessage() == (
        "Failed to validate request: method 'server/discover' is not supported"
    )


def test_the_rejected_request_filter_leaves_other_records_alone() -> None:
    for msg, args in (("ws: %s\nsecond line", ("x",)), ("Failed to validate request: short", None)):
        record = logging.LogRecord("root", logging.WARNING, "x", 1, msg, args, None)
        before = record.getMessage()
        assert _RejectedRequestFilter().filter(record) is True
        assert record.getMessage() == before
    # No method to name: the first line survives, the report does not.
    record = logging.LogRecord(
        "root",
        logging.WARNING,
        "x",
        1,
        "Failed to validate request: 2 errors\nPARAMS dump",
        None,
        None,
    )
    _RejectedRequestFilter().filter(record)
    assert record.getMessage() == "Failed to validate request: 2 errors"


async def test_each_call_is_logged_with_its_duration_and_never_its_args(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """One line per call: tool, outcome, ms, session. The args of a typing tool
    are a credential and an error text can quote the page, so neither may reach
    the log; a tool name is client text and is reduced to a plain token."""
    bridge = Bridge(secret=bytes(32), host="127.0.0.1", port=10086, broker_mode=True)
    with caplog.at_level(logging.INFO, logger="sallyport.calls"):
        with pytest.raises(ToolError):
            await bridge.call_tool("fill", {"tabId": 1, "value": "hunter2"}, "A", "taylor")
        with pytest.raises(ToolError):
            await bridge.call_tool("list_tabs\nFORGED ok", {}, "A")
        await bridge.call_tool("status", {}, "A")
    lines = [r.getMessage() for r in caplog.records if r.name == "sallyport.calls"]
    assert len(lines) == 2  # status is the introspection, not a call
    assert lines[0].startswith("fill tab_not_owned ")
    assert lines[0].endswith("ms [taylor]")
    assert "hunter2" not in "".join(lines)
    assert "\n" not in lines[1]
