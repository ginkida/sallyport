"""MCP server: exposes the bridge tools to Claude Code over stdio.

Each tool here is a thin wrapper around :class:`Bridge.call_tool`. The MCP SDK
takes care of stdio framing and protocol details.
"""

from __future__ import annotations

import inspect
import json
import logging
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import ImageContent, TextContent, Tool

from .bridge import Bridge, ExtensionNotConnected, ToolError
from .error_taxonomy import format_error_hint

log = logging.getLogger("sallyport.mcp")


class ToolExecutionError(Exception):
    """Formatted tool failure. The SDK maps handler exceptions to isError=true.

    Return successful content normally, even if the page text starts with
    'Error'. Failure is determined by the bridge outcome, never by its prose.
    """


# Cap on the appended structured-detail JSON line. Producers cap their own
# detail (select_option bounds `available` to 50 options); this is a defensive
# ceiling so a future producer can't bloat the tool output — an oversized detail
# is dropped (the human message still carries the gist), never truncated into
# unparseable JSON.
MAX_DETAIL_JSON = 4000


# Server-level instructions: the rules that span tools. Clients may cut them at
# about 2 KB (hence the most important first, and the ceiling pinned in
# test_mcp_server.py) and some never show them at all, so nothing here may be the
# ONLY place a tool's own contract is stated — each tool stays usable alone.
INSTRUCTIONS = (
    "Sallyport drives the user's own Chrome, with their logins, on the domains they "
    "allowlisted.\n\n"
    "TABS. In broker mode (the usual one; `status` shows `mode`) every page call needs "
    "tabId, and only tabs this session opened work. navigate without tabId opens a tab "
    "and returns its id: keep it and pass it to every later call, the next navigate "
    "included, or you open one more tab each time. close_tab each tab when done. Tabs "
    "left open are closed when the session ends unless the user has used them, so point "
    "out a page they should keep.\n\n"
    "REFS. snapshot, find, reveal and observe return @eN refs, accepted wherever a "
    "selector is. A newer one of these calls on the same tab, a navigation, a reload or "
    "set_viewport kills all its earlier refs (bad_ref): use only the latest set, and "
    "locate several elements with ONE find (queries:[...]).\n\n"
    "FEWER CALLS. Action tools take waitFor (wait for the effect) and observe (return "
    "the resulting page's elements or text): one call instead of three. Never sleep in "
    "evaluate or wait for text that cannot appear; with nothing concrete to wait for "
    "use waitFor:{quietMs:500} or settle.\n\n"
    "CHOOSING. Known element: find. Look around: snapshot compact:true. Content: "
    "read_text. Appearance only: screenshot. Click with click, then mouse_click if "
    "nothing happened. Fields: fill.\n\n"
    "ERRORS read `Error [code]: message` plus a recovery hint: follow it. The allowlist, "
    "evaluate and password gates are the user's decisions: report them, do not work "
    "around them."
)

# Tool annotations are given as plain mappings, not `mcp.types.ToolAnnotations`:
# that class only exists from mcp 1.7 while pyproject allows 1.0. A newer SDK
# validates the mapping into the class; an older one passes it through as an
# extra field, so the wire form is the same.
#
# They must be HONEST, because a client may use readOnlyHint to skip a permission
# prompt or to run calls concurrently: read-only means the call changes neither
# the page, nor files, nor tabs. destructiveHint marks a call through which the
# user can lose something — including indirectly (a click can press Delete).
_READS: Any = {"readOnlyHint": True}
_ACTS: Any = {"readOnlyHint": False, "destructiveHint": False}
_CAN_LOSE_DATA: Any = {"readOnlyHint": False, "destructiveHint": True}

_SELECTOR_SCHEMA: dict[str, Any] = {"type": "string", "description": "CSS or @eN"}

# The wait conditions, shared by wait_for and the embedded waitFor.
_WAIT_PROPERTIES: dict[str, Any] = {
    "selector": _SELECTOR_SCHEMA,
    "text": {
        "anyOf": [
            {"type": "string"},
            {
                "type": "array",
                "items": {"type": "string"},
                "minItems": 1,
                "maxItems": 10,
            },
        ],
        "description": "Rendered-text substring, case-sensitive; array = any of",
    },
    "timeoutMs": {"type": "integer", "minimum": 0, "maximum": 30000, "default": 10000},
    "absent": {
        "type": "boolean",
        "default": False,
        "description": "Wait until gone",
    },
    "quietMs": {
        "type": "integer",
        "minimum": 250,
        "maximum": 10000,
        "description": (
            "Give up after this long without DOM changes (network not seen); alone = wait for quiet"
        ),
    },
}

# Embedded post-action wait, shared by every tool whose action is normally
# followed by "…and now wait for the page to react": navigate, reload,
# history_go, click, mouse_click, hover, fill, select_option, key_type,
# send_keys and scroll. Its text is repeated 11 times in the catalogue, so every
# word here costs eleven.
_WAIT_FOR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": _WAIT_PROPERTIES,
    "additionalProperties": False,
    "description": (
        "Then wait until selector and/or text (both if both given) shows. Adds wait:{found, "
        "elapsedMs, reason?, matchedText?}; found=false does not fail the action. reason: "
        "timeout, quiet (quietMs passed, still false), bad_ref (dead @eN), invalid_selector, "
        "domain_not_allowed (tab left the allowlist), not_loaded, error. budgetLimited: cut short "
        "by the call's ~50 s."
    ),
}

# Embedded post-action OBSERVATION, shared by every tool that changes the page.
# Its whole reason for existing: navigate and reload invalidate every @eN, and
# an action's own result says almost nothing about the resulting page — so the
# agent's next call was a snapshot it had no way to avoid. Folding it in turns
# act → look into one call, i.e. removes a whole model turn from every step of
# a task. Repeated 11 times, like the wait above.
_OBSERVE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "snapshot": {
            "type": "string",
            "enum": ["compact", "tree"],
            "description": "compact (preferred): actionable elements only",
        },
        "text": {"type": "boolean", "default": False},
        "maxChars": {"type": "integer", "minimum": 1, "maximum": 20000, "default": 2000},
    },
    "additionalProperties": False,
    "description": (
        "Then return the resulting page, after waitFor. Needs snapshot and/or text:true. "
        "Adds observed:{elements|tree, text?, ...}; its @eN replace all earlier ones. "
        "truncated: text cut, continue with read_text offset=nextOffset. snapshotTruncated: "
        "elements missing. skipped: not read (domain_not_allowed, tab_gone, budget, "
        "not_loaded). error: only the look failed."
    ),
}

# Shared schema for every tool's `tabId` so the broker-mode rule (invariant #13)
# is visible in the schema the model reads, not learned reactively from a
# tab_required error on the first call. `status` reports which mode you're in.
_TAB_ID_SCHEMA: dict[str, Any] = {
    "type": "integer",
    "description": (
        "From navigate. Required in broker mode (own tabs only); standalone default: active tab"
    ),
}

# navigate, reload and history_go: what a quiet leave (extension quiet-leave.ts)
# does to the page being left.
_QUIET_LEAVE = (
    "Leaving a page in your own tab shows no 'Leave site?' prompt and loses unsaved input (unless "
    "the user has used the tab): beforeunload listeners added with addEventListener still run but "
    "cannot stop it, an onbeforeunload handler does NOT run."
)

_ROLE_SCHEMA: dict[str, Any] = {
    "oneOf": [
        {"type": "string"},
        {"type": "array", "items": {"type": "string"}},
    ],
}

# Mirrors the tool registry in extension/src/tools.ts. The whole catalogue is
# context a session pays for on every turn (test_mcp_server.py caps its size), so
# a description says what changes what the agent should DO and nothing else:
# rationale belongs in the extension source, recovery advice for an error code in
# error_taxonomy.py, which reaches the agent exactly when the error does. The
# first sentence identifies the tool: clients rank deferred tools by it.
TOOLS: list[Tool] = [
    Tool(
        name="list_tabs",
        description=(
            "List open browser tabs (tabId, url, title, active, windowId). In broker mode "
            "only the tabs THIS session opened, plus those its pages opened (a "
            "target=_blank link, window.open, an OAuth popup): these are yours too, and "
            "are reported as openedTabs:[{tabId}] by the call that triggered them."
        ),
        inputSchema={"type": "object", "properties": {}, "additionalProperties": False},
        annotations=_READS,
    ),
    Tool(
        name="navigate",
        description=(
            "Open a URL in a browser tab, new or existing. The domain must be allowlisted by the "
            "user. tabId navigates that tab: do this to continue in a tab you have. newTab=true, "
            "or no tabId in broker mode, opens a NEW tab; no tabId in standalone replaces the "
            "active tab's page. Pass waitFor for the content you need ('loaded' rarely means "
            "'rendered' on an SPA) and observe:{snapshot:'compact'} for its elements: the tab's "
            "earlier @eN are dead. The result's url is where the tab really landed; "
            "redirectedFrom appears when that is not what you asked for (login, consent wall, "
            "shortener). stillLoading=true: waitFor held before the page finished loading; go on "
            "(if a click then does nothing, the app was not ready: settle, retry). "
            "loaded=false: a new tab's page is slow; keep using this tabId (retry on no_url), do "
            "not navigate again. openTabs: how many tabs you hold; close some. Call close_tab "
            "when done with a tab. In broker mode your least recently used tabs are closed past a "
            "limit (then: tab_gone) and the rest when your session ends, unless the user has used "
            "them: point out a page they should keep. " + _QUIET_LEAVE
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "newTab": {"type": "boolean", "default": False},
                "tabId": {
                    "type": "integer",
                    "description": (
                        "Tab to reuse (broker mode: one of yours). Omit: a new tab in broker "
                        "mode, the active tab in standalone"
                    ),
                },
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["url"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="close_tab",
        description=(
            "Close a tab by tabId. Do it as soon as you are done: an open tab is a live page in "
            "the user's browser. In broker mode the tabs you leave open are closed when your "
            "session ends, except those the user has used. A tab you opened closes without a "
            "'Leave site?' prompt and unsaved input on it is lost, unless the user has used it or "
            "has it in front of them. In standalone mode the tab's URL must be in the allowlist."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "tabId": {
                    "type": "integer",
                    "description": (
                        "The tab to close; always required. In broker mode only a tab this "
                        "session opened"
                    ),
                }
            },
            "required": ["tabId"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="reload",
        description=(
            "Reload a tab; bypassCache=true skips the HTTP cache. Earlier @eN are dead: pass "
            "waitFor and observe. redirectedFrom means it landed elsewhere (usually an expired "
            "session); stillLoading=true: waitFor held before the page finished loading. "
            + _QUIET_LEAVE
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "tabId": _TAB_ID_SCHEMA,
                "bypassCache": {"type": "boolean", "default": False},
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="history_go",
        description=(
            "Go back or forward in a tab's history. steps hops several entries in one jump. The "
            "landing page must be allowlisted, else nothing moves; no_history says how far the "
            "history reaches. On a timeout the hop may already have landed: check with read_text "
            "or snapshot, do not just retry. navigation_cancelled: the page's beforeunload prompt "
            "was dismissed and the tab did not move (arm handle_dialog to accept it). Earlier @eN "
            "are dead: pass observe. " + _QUIET_LEAVE
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "direction": {"type": "string", "enum": ["back", "forward"]},
                "steps": {"type": "integer", "minimum": 1, "default": 1},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["direction"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="snapshot",
        description=(
            "Snapshot the page as an accessibility tree in which interactive elements carry refs "
            "(@e1, @e2) that other tools accept instead of a CSS selector. compact=true returns "
            "only a flat `elements` list {ref, role, name, value?, type?}: much smaller, use it "
            "to find something to click. selector limits it to one subtree (a DOM walk: no field "
            "values). For elements you can name `find` is cheaper; for content, read_text. Each "
            "snapshot kills the tab's "
            "earlier @eN. truncated=true: caps hit (2000 nodes, 400 elements), so what you want "
            "may be missing; narrow with selector, compact or find. type='password' marks a "
            "password field (reported in DOM-sourced snapshots). Iframe content is NOT included: "
            "`frames` lists the child frames' origins. read_text, find and click cannot reach it "
            "either: open the frame's URL in its own tab (it must be allowlisted itself). mode: "
            "auto also walks the DOM when the accessibility tree looks empty and keeps the better "
            "one; `source` says which."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "tabId": _TAB_ID_SCHEMA,
                "mode": {
                    "type": "string",
                    "enum": ["auto", "a11y", "dom"],
                    "default": "auto",
                },
                "compact": {"type": "boolean", "default": False},
                "selector": {
                    "type": "string",
                    "description": "Only this subtree (CSS selector or @eN)",
                },
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="read_text",
        description=(
            "Read the visible text of the page, or of one element given its @eN ref (better "
            "on chat-style SPAs). A result cut at maxChars has truncated=true, totalChars "
            "and nextOffset: continue with offset=<nextOffset>, do not re-read from the "
            "start with a bigger maxChars. Iframe text is NOT included: if the text looks "
            "short or empty and `frames` lists origins, the content is there; open that "
            "frame's URL in its own tab (it must be allowlisted itself)."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "ref": {"type": "string", "description": "@eN; omit for the whole page"},
                "maxChars": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200000,
                    "default": 20000,
                },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "default": 0,
                    "description": "Start here: the previous call's nextOffset",
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="get_state",
        description=(
            "Check whether elements exist, are visible, where they are and what they say, without "
            "a snapshot. An array of up to 10 selectors is checked at once, returning "
            "{elements:[{selector, ...}]}; one malformed CSS selector fails the whole call "
            "(bad_args). A missing element is not an error: {exists:false, reason: not_found | "
            "unknown_ref (this @eN is dead) | detached}. {exists:null, reason:'unknown'}: could "
            "not tell, NOT gone; ask again or re-snapshot. Found: {exists:true, visible, tag, "
            "text, box?, inViewport?, ...}, box in the CSS px mouse_click takes, text cut at "
            "maxChars (truncated). It judges the FIRST match; for a repeated selector such as "
            ".spinner use wait_for, which weighs all. It never reads a field's value: a "
            "full-page snapshot with source=a11y shows it."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": {
                    "description": "CSS selector or @eN, or an array of them",
                    "oneOf": [
                        {"type": "string"},
                        {
                            "type": "array",
                            "items": {"type": "string"},
                            "minItems": 1,
                            "maxItems": 10,
                        },
                    ],
                },
                "maxChars": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20000,
                    "default": 2000,
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "required": ["selector"],
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="console_tail",
        description=(
            "Read a tab's recent console errors, warnings and uncaught exceptions (e.g. a click "
            "whose handler threw). Returns {enabled, entries:[{ts, level, text, origin}], "
            "truncated?}, oldest first. enabled=false means capture is off in the popup. "
            "Capture starts at the first tool call on the tab, without history. Only known, "
            "allowlisted execution context origins are reported."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 50},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="network_tail",
        description=(
            "Read a tab's recent XHR/fetch responses with their bodies: the exact data behind "
            "canvas/WebGL charts and dashboards, which have no readable DOM. Returns {enabled, "
            "entries:[{ts, method, url, urlTruncated?, status, type, contentType, size, origin, "
            "body?, bodyTruncated?, bodyPending?, bodyOmitted?, bodyOmissionReason?}], "
            "truncated?}, oldest first. enabled=false: the user has not turned on 'capture API "
            "responses' in the extension popup. There is no history: RELOAD the tab once it is "
            "on, then read. The data API's own host must be allowlisted too. Narrow with filter "
            "and a small limit: a body is cut at ~256 KiB (bodyTruncated), and when the result is "
            "too big the oldest bodies are dropped (bodyOmitted). urlTruncated: url is only a "
            "prefix, do not fetch it. bodyPending: read again shortly. These bodies cannot be "
            "recovered by reading again: bodyOmissionReason='capture_busy' (too many at once), "
            "bodyOmissionReason='cache_limit' (cache full), bodyOmissionReason='unavailable' "
            "(Chrome holds none: empty, over ~10 MB, or pushed out). Replay only a safe, "
            "idempotent GET with fetch_in_page; never repeat a POST/PUT/DELETE or a signed or "
            "one-shot request to see its body."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "filter": {"type": "string", "description": "URL substring, e.g. 'api'"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="handle_dialog",
        description=(
            "See and answer native JS dialogs (alert/confirm/prompt/beforeunload), which freeze "
            "the page and are invisible to other tools. Dialogs are answered automatically as "
            "they open: alert OK, all others cancel. To accept one, ARM the answer BEFORE the "
            "action that opens it: action:'accept' (promptText for a prompt), then e.g. click "
            "Delete. The arm applies once to this origin's next dialog. Navigation, Pause or "
            "switching handling off clears it. With no action, returns "
            "{enabled, armed, recent:[{ts, type, "
            "message, origin, response, armed}]}, oldest first. enabled=false: the user has not "
            "turned on 'auto-handle JS dialogs' in the extension popup, so a dialog freezes the "
            "page until they click it. One already open when handling started is not answered."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["accept", "dismiss"],
                    "description": "Answer for the NEXT dialog, once",
                },
                "promptText": {
                    "type": "string",
                    "maxLength": 2048,
                    "description": "Answer to a prompt(); needs action:'accept'",
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 20},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="click",
        description=(
            "Click an element (DOM .click()). First choice for buttons and links; if the page "
            "does not react (pointer-event routers, canvas, drag-and-drop) use mouse_click. @eN "
            "is more reliable than CSS on SPAs. Fails instead of pretending when nothing could be "
            "clicked: element_disabled (enable it first), bad_ref/not_found. hidden=true: the "
            "element has no size but was clicked anyway. openedTabs:[{tabId}]: the click opened "
            "new tabs, yours to use and close."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["selector"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="mouse_click",
        description=(
            "Click with real mouse events. Use it when `click` has no effect: pointer-event SPAs, "
            "canvas, drag-and-drop libraries, games. Give EITHER selector (aimed at a point where "
            "the element is on top) OR x+y in viewport CSS px. covered=true: another element lay "
            "over the target and got the click; hitTarget describes it and hitTargetRef is its "
            "@eN. clicksSent < clickCount: the page navigated or stalled in between. not_visible: the target "
            "has no size or stays outside the viewport. In an iframe, its own site must be on "
            "the allowlist."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "x": {"type": "number", "minimum": 0},
                "y": {"type": "number", "minimum": 0},
                "button": {
                    "type": "string",
                    "enum": ["left", "middle", "right"],
                    "default": "left",
                },
                "clickCount": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 3,
                    "default": 1,
                },
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="hover",
        description=(
            "Hover the mouse over an element or point without clicking, for :hover menus, "
            "tooltips and row actions. Give EITHER selector OR x+y in viewport CSS px. Pass "
            "waitFor for the menu, then click the item promptly: the hover lasts only until the "
            "next mouse move. covered/hitTarget/hitTargetRef: another element lies on top "
            "(hitTargetRef is its @eN)."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "x": {"type": "number", "minimum": 0},
                "y": {"type": "number", "minimum": 0},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="fill",
        description=(
            "Fill an input, textarea or contenteditable with text, replacing its content. "
            "Password fields are refused unless allowPassword=true. method 'value' (default) sets "
            "the value and falls back to typing if the page reverts it (fallbackFrom='value'); "
            "use 'insertText' when an editor ignores or concatenates text (Telegram, Slack, "
            "draft.js). Result mode 'value': set and verified. Typed text adds applied (absent = "
            "not verified) and len, the field's length: 'yes' it is there; 'no' the field is "
            "EMPTY, try another way; "
            "'unclear' the content differs from your text: len shorter than sent means characters "
            "were dropped (failed), otherwise an input mask probably reformatted it, so check "
            "before retyping. focus_moved: the page moved focus meanwhile, check before retrying. "
            "An iframe is refused (wrong_element) unless its whole document is an editor on an "
            "allowlisted origin."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "value": {"type": "string"},
                "method": {
                    "type": "string",
                    "enum": ["value", "insertText"],
                    "default": "value",
                },
                "allowPassword": {"type": "boolean", "default": False},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["selector", "value"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="select_option",
        description=(
            "Select an option of a native <select> dropdown; its popup cannot be driven by clicks "
            "or keys. Give EXACTLY ONE of value, label (visible text) or index; an array for "
            "<select multiple>. wrong_element: a custom combobox (react-select, MUI); open it "
            "with click and click the option. not_found lists the available options. Returns {ok, "
            "selected:[{index, value, label}], applied, ...}, selected being what the element "
            "holds afterwards. applied: 'yes'; 'no' the page chose something else, do not blindly "
            "retry; 'unclear' re-rendered, check with get_state. A later revert by the page is "
            "not detected."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "value": {
                    "description": "The option's value attribute",
                    "oneOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ],
                },
                "label": {
                    "description": "The option's visible text",
                    "oneOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ],
                },
                "index": {
                    "description": "0-based",
                    "oneOf": [
                        {"type": "integer", "minimum": 0},
                        {"type": "array", "items": {"type": "integer", "minimum": 0}},
                    ],
                },
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["selector"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="key_type",
        description=(
            "Type text into whatever element HAS FOCUS; no selector, focus does not move. "
            "For a named field use `fill`; use this only in an editor you have already "
            "clicked into. No key events fire: for Enter, Escape or shortcuts use "
            "send_keys. Refused on a focused password field unless allowPassword=true, and "
            "with no_editable_focus when nothing focused can take text (after a navigate "
            "nothing is; a read-only field counts too). In an iframe, its own site "
            "must be on the allowlist."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "allowPassword": {"type": "boolean", "default": False},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["text"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="send_keys",
        description=(
            "Press keys or shortcuts on whatever element HAS FOCUS; no selector. keys: 'Enter', "
            "'Mod+A' (Cmd on macOS, Ctrl elsewhere), 'Shift+Tab'; several separated by spaces: "
            "'Enter Escape'. To put text in a field use `fill`. Refused on a focused password "
            "field unless allowPassword=true, and in an iframe whose site is not on the "
            "allowlist."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "keys": {"type": "string"},
                "allowPassword": {"type": "boolean", "default": False},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "required": ["keys"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="screenshot",
        description=(
            "Take a screenshot of the viewport, returned as an image. Only for how the page "
            "LOOKS; otherwise snapshot, find or read_text. Set maxWidth (e.g. 800) to keep the "
            "image small, or region to crop. tab_not_visible: the window is covered or minimised, "
            "or the display is asleep; read_text, snapshot and print_to_pdf still work. "
            "bringToFront=true takes the user's focus; broker mode refuses it."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "format": {"type": "string", "enum": ["png", "jpeg"], "default": "png"},
                "quality": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 100,
                    "description": "jpeg only; default 80",
                },
                "bringToFront": {"type": "boolean", "default": False},
                "maxWidth": {
                    "type": "integer",
                    "minimum": 16,
                    "description": "Max width of the returned image in its own pixels",
                },
                "region": {
                    "type": "object",
                    "properties": {
                        "x": {"type": "number"},
                        "y": {"type": "number"},
                        "width": {"type": "number"},
                        "height": {"type": "number"},
                    },
                    "required": ["x", "y", "width", "height"],
                    "additionalProperties": False,
                    "description": "Crop, in viewport CSS px",
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        # Not read-only: it makes the tab the active one of its agent window (the
        # page sees that as a visibility change), and bringToFront takes the
        # user's focus. Two at once in one window would also fight over which tab
        # is active.
        annotations=_ACTS,
    ),
    Tool(
        name="set_viewport",
        description=(
            "Emulate a device viewport (mobile, tablet, desktop) in one tab to check responsive "
            "layouts, without resizing windows. preset: mobile-small 375x667, mobile 393x852, "
            "mobile-large 412x915, tablet 820x1180, desktop 1280x800, desktop-wide 1920x1080; or "
            "width+height. SET IT BEFORE navigating, or reload after: the server and the page's "
            "load-time JS branch on it. It holds for this tab until reset:true (pass alone); a "
            "new tab starts without it. No arguments = read the current state. mobile honours the "
            "page's <meta viewport>; touch affects detection only, clicks stay mouse events. "
            "width x height x deviceScaleFactor^2 is at most 4096^2. Returns {mode, page, note?}: "
            "page is what the page itself reports, note explains a width it set. Earlier @eN are "
            "dead."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "preset": {
                    "type": "string",
                    "enum": [
                        "mobile-small",
                        "mobile",
                        "mobile-large",
                        "tablet",
                        "desktop",
                        "desktop-wide",
                    ],
                    "description": "The other arguments override its fields",
                },
                "width": {
                    "type": "integer",
                    "minimum": 50,
                    "maximum": 4096,
                    "description": "CSS px, with height",
                },
                "height": {
                    "type": "integer",
                    "minimum": 50,
                    "maximum": 4096,
                    "description": "CSS px, with width",
                },
                "deviceScaleFactor": {
                    "type": "number",
                    "exclusiveMinimum": 0,
                    "maximum": 3,
                    "description": "Default 1, or the preset's",
                },
                "mobile": {"type": "boolean"},
                "touch": {"type": "boolean"},
                "orientation": {
                    "type": "string",
                    "enum": ["portrait", "landscape"],
                    "description": "Swaps width/height if needed",
                },
                "mobileUserAgent": {
                    "type": "boolean",
                    "description": (
                        "Send a mobile Chrome user agent (default: on for mobile/tablet "
                        "presets and mobile=true)"
                    ),
                },
                "reset": {"type": "boolean"},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="print_to_pdf",
        description=(
            "Save the page as a PDF file in ~/Downloads/sallyport/ (or "
            "SALLYPORT_DOWNLOAD_DIR). Works on a hidden tab. Returns {path, size, filename, "
            "renamedFrom?}, not the content; an existing file is never overwritten, so use "
            "the returned filename. pdf_too_large: over ~9 MiB."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "filename": {
                    "type": "string",
                    "description": "Single name, no path; default print-<UTC timestamp>.pdf",
                },
                "landscape": {"type": "boolean", "default": False},
                "printBackground": {"type": "boolean", "default": True},
                "scale": {"type": "number", "minimum": 0.1, "maximum": 2, "default": 1},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="wait_for",
        description=(
            "Wait until an element is visible and/or text appears, or with absent=true until it "
            "is gone (spinner, modal). Right after an action use its waitFor instead: one call "
            "less. Give selector and/or text (both must hold), or quietMs alone to wait until the "
            "DOM stops changing (not with absent). A CSS selector is present if ANY match is laid "
            "out, gone only when NONE is; so the first match, which click and fill use, may still "
            "be hidden. Transparent or visibility:hidden counts as visible: for a fade wait on a "
            "state class (.modal.show). Returns {found, elapsedMs, reason?, matchedText?}; "
            "found=false is not an error. reason: timeout, or quiet = no DOM change for quietMs, "
            "never while the tab is loading. A request in flight is NOT seen: before repeating an "
            "action, check its effect or wait with a larger quietMs. "
            "budgetLimited=true: cut short by the call's ~50 s total. Fails with bad_args on "
            "malformed CSS and domain_not_allowed if the page leaves the allowlist meanwhile."
        ),
        inputSchema={
            "type": "object",
            "properties": {**_WAIT_PROPERTIES, "tabId": _TAB_ID_SCHEMA},
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="reveal",
        description=(
            "Scroll a virtualized list until a target element appears and gets an @eN. container "
            "is the element that SCROLLS (a CSS selector is more robust than @eN); the target is "
            "given as in find (role/name/nameExact/value). Returns {found, matches?, steps, "
            "reason?}; reason: stall (reached the end), max_steps, timeout. Each step takes "
            "~0.5-1.5 s, so raise timeoutMs for a long list; budgetLimited=true: cut short by the "
            "call's ~50 s total. Kills the tab's earlier @eN."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "container": _SELECTOR_SCHEMA,
                "role": _ROLE_SCHEMA,
                "name": {"type": "string"},
                "nameExact": {"type": "boolean", "default": False},
                "value": {"type": "string"},
                "direction": {
                    "type": "string",
                    "enum": ["down", "up"],
                    "default": "down",
                },
                "mode": {
                    "type": "string",
                    "enum": ["auto", "a11y", "dom"],
                    "default": "auto",
                },
                "maxSteps": {"type": "integer", "minimum": 1, "maximum": 40, "default": 20},
                "timeoutMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 30000,
                    "default": 10000,
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "required": ["container"],
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="scroll",
        description=(
            "Scroll the page or a container, or bring an element into view. selector alone: bring "
            "that element into view. dx/dy (CSS px, negative = left/up) or to='top'|'bottom' (not "
            "both): scroll the page, or the selector's element if given. Returns {mode, x, y, "
            "scrollHeight, atBottom} (into view: {mode, x, y}). For an infinite feed repeat with "
            "waitFor for the new items until atBottom; the values are read after the wait. To "
            "hunt for one item in a virtualized list use reveal."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": {
                    "type": "string",
                    "description": "Element to show, or container to scroll (CSS or @eN)",
                },
                "dx": {"type": "number"},
                "dy": {"type": "number"},
                "to": {"type": "string", "enum": ["top", "bottom"]},
                "tabId": _TAB_ID_SCHEMA,
                "waitFor": _WAIT_FOR_SCHEMA,
                "observe": _OBSERVE_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="find",
        description=(
            "Find interactive elements by role, name or value and get their @eN refs, instead of "
            "guessing CSS or taking a snapshot. Matching ignores case; all given fields must "
            "match; best match first. Returns {source, matches:[{ref, role, name, value, type, "
            "score}], total, truncated?}; no matches is not an error. truncated: the page was too "
            "big, some may be missing. Plain text is not searched: use read_text, or wait_for "
            "text. Each find kills the tab's earlier @eN, so locate several elements with ONE "
            "call: queries:[{role, name, ...}, ...] returns results:[{query, matches, total}]. "
            "timeoutMs polls until EVERY query matches, for elements not rendered yet, so leave "
            "out a query you expect to find nothing (for gone use wait_for absent:true). "
            "budgetLimited=true: cut short by the call's ~50 s total."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "queries": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 10,
                    "description": "Several searches at once; not with top-level role/name/value",
                    "items": {
                        "type": "object",
                        "properties": {
                            "role": _ROLE_SCHEMA,
                            "name": {"type": "string"},
                            "nameExact": {"type": "boolean", "default": False},
                            "value": {"type": "string"},
                            "limit": {
                                "type": "integer",
                                "minimum": 1,
                                "maximum": 50,
                                "default": 10,
                            },
                        },
                        "additionalProperties": False,
                    },
                },
                "timeoutMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 30000,
                    "default": 0,
                    "description": "0 = look once",
                },
                "role": {**_ROLE_SCHEMA, "description": "List = any of them"},
                "name": {"type": "string", "description": "Substring of the accessible name"},
                "nameExact": {"type": "boolean", "default": False},
                "value": {"type": "string", "description": "Substring of the value"},
                "mode": {
                    "type": "string",
                    "enum": ["auto", "a11y", "dom"],
                    "default": "auto",
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 10},
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="settle",
        description=(
            "Wait until the page stops changing: no DOM mutation for stableMs. Use it only when "
            "there is NOTHING concrete to wait for (else wait_for); right after an action, "
            "waitFor:{quietMs} on that action saves this call. It does not see iframes, shadow "
            "roots, CSS animations or network activity. Returns {settled, elapsedMs}. "
            "settled=false is not an error: the page never went quiet (a live feed, a ticking "
            "clock), or with reason='budget' too little of the call's ~50 s was left to measure. "
            "An explicit timeoutMs must be at least max(stableMs, 250) + 250."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "stableMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 10000,
                    "default": 500,
                },
                "timeoutMs": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 30000,
                    "default": 10000,
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "additionalProperties": False,
        },
        annotations=_READS,
    ),
    Tool(
        name="evaluate",
        description=(
            "Run JavaScript in the page and return {type, value} of its last expression; a "
            "promise is awaited. Works only on domains where the user enabled evaluate "
            "(evaluate_not_allowed otherwise): prefer find, read_text, click, fill, "
            "network_tail, fetch_in_page. Do not start with a setTimeout sleep: put waitFor "
            "on the preceding action. For await or return wrap the code: (async () => "
            "{...})(). The value must be JSON-serialisable. evaluate_timeout: the promise "
            "did not settle within ~50 s."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "tabId": _TAB_ID_SCHEMA,
            },
            "required": ["code"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="fetch_in_page",
        description=(
            "Fetch a URL from inside the page, with its cookies and login: download an image or "
            "file, or call an API. The PAGE's host must be allowlisted. For a response the page "
            "has already received use network_tail. saveAs=<filename> writes the body to "
            "~/Downloads/sallyport/ and returns {status, contentType, mode, path, size, filename, "
            "renamedFrom?} without the data: use it for binary data or a file to upload. Without "
            "it you get {status, contentType, headers, mode, data}, mode 'text' or 'base64'. Over "
            "~9 MiB fails with fetch_too_large, with saveAs too: use a Range header. "
            "fetch_timeout: a response that never ends (stream, long-poll)."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "url": {"type": "string"},
                "method": {"type": "string", "default": "GET"},
                "headers": {"type": "object", "additionalProperties": {"type": "string"}},
                "body": {"type": "string"},
                "returnAs": {
                    "type": "string",
                    "enum": ["auto", "text", "base64"],
                    "description": "Default auto (by content type); base64 with saveAs",
                },
                "saveAs": {"type": "string", "description": "Single file name, no path"},
                "tabId": _TAB_ID_SCHEMA,
            },
            "required": ["url"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="upload",
        description=(
            "Attach local files to an <input type=file>. Every path must be absolute and inside "
            "~/Downloads/sallyport/ (or SALLYPORT_DOWNLOAD_DIR), else unsafe_path; fetch_in_page "
            "saveAs writes there. wrong_element: not a file input. Several paths need an input "
            "with `multiple` (bad_args). Returns {ok, count, files, applied, accepted?}, accepted "
            "being the names the input now holds. applied: 'yes'; 'no' the page rejected or "
            "filtered them (size, type): do NOT submit, fix the file; 'unclear' the input was "
            "replaced, check the page."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "selector": _SELECTOR_SCHEMA,
                "paths": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                },
                "tabId": _TAB_ID_SCHEMA,
            },
            "required": ["selector", "paths"],
            "additionalProperties": False,
        },
        annotations=_CAN_LOSE_DATA,
    ),
    Tool(
        name="save_to_file",
        description=(
            "Save base64 data you already hold as a file in ~/Downloads/sallyport/ (or "
            "SALLYPORT_DOWNLOAD_DIR). To download something use fetch_in_page with saveAs: "
            "the bytes then never enter your context. Returns {path, size, filename, "
            "renamedFrom?}; an existing file is never overwritten, the new one is renamed "
            "(report-1.pdf), so use the returned filename."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "data": {"type": "string", "description": "base64"},
                "filename": {
                    "type": "string",
                    "description": "Single name: no slashes, no leading dot",
                },
            },
            "required": ["data", "filename"],
            "additionalProperties": False,
        },
        annotations=_ACTS,
    ),
    Tool(
        name="status",
        description=(
            "Check the bridge's health: extension connected or not, mode, last failures. Answers "
            "at once even while other calls run; if connected=false skip browser work. Returns "
            "{connected, mode, version, pendingCalls, maxConcurrentCalls, lastCalls, lastError, "
            "lastHandshakeError, lastHandshakeErrorAt}. mode 'broker': every page call needs a "
            "tabId you opened; 'standalone': the active tab is the default. lastCalls [{tool, ok, "
            "ms, code?}] and lastError {tool, code, error} are this session's own. `busy` errors: "
            "maxConcurrentCalls calls of all sessions were already running. lastHandshakeError: "
            "why the extension was rejected (wrong secret, clock skew)."
        ),
        inputSchema={"type": "object", "properties": {}, "additionalProperties": False},
        annotations=_READS,
    ),
]


async def _dispatch_call(
    bridge: Bridge,
    name: str,
    arguments: dict[str, Any] | None,
    client_id: str | None = None,
    client_label: str | None = None,
) -> list[TextContent | ImageContent]:
    """Run a tool through the bridge and wrap the outcome as MCP content.

    Extracted from `build_server` so the error/format branches can be unit-
    tested directly without standing up an MCP stdio server.
    """
    try:
        data = await bridge.call_tool(name, arguments or {}, client_id, client_label)
    except ExtensionNotConnected as exc:
        # Tag + hint it like a ToolError so a looping agent can branch on
        # [not_connected] (poll status until it auto-reconnects) instead of a
        # bare, unclassifiable line that burns the tool timeout.
        text = f"Error [{exc.code}]: {exc}"
        hint = format_error_hint(exc.code)
        if hint:
            text = f"{text}\n{hint}"
        raise ToolExecutionError(text) from exc
    except ToolError as exc:
        tag = f" [{exc.code}]" if exc.code else ""
        text = f"Error{tag}: {exc}"
        # Append a compact, machine-readable recovery hint on a NEW line when the
        # code has one — the human error line above stays byte-identical.
        hint = format_error_hint(exc.code)
        if hint:
            text = f"{text}\n{hint}"
        # Append structured failure detail (e.g. select_option's available
        # options) as a compact JSON line so the agent can branch on it without
        # parsing the prose. Skip an oversized blob rather than emit a truncated
        # (unparseable) one — the human message still carries the gist.
        detail = getattr(exc, "detail", None)
        if detail is not None:
            dumped = json.dumps(detail, ensure_ascii=False, separators=(",", ":"))
            if len(dumped) <= MAX_DETAIL_JSON:
                text = f"{text}\ndetail: {dumped}"
        raise ToolExecutionError(text) from exc
    image = _as_image_content(name, data)
    if image is not None:
        return image
    return [TextContent(type="text", text=_format_result(data))]


def _as_image_content(name: str, data: Any) -> list[TextContent | ImageContent] | None:
    """Screenshot results become a native MCP image block (the client renders
    it inline) instead of a wall of base64 text the model can't see. Anything
    that doesn't look like the extension's screenshot shape falls back to the
    text path — never crash a result we already paid a round-trip for."""
    if name != "screenshot" or not isinstance(data, dict):
        return None
    blob = data.get("data")
    fmt = data.get("format")
    if not isinstance(blob, str) or not blob or fmt not in ("png", "jpeg"):
        return None
    approx_bytes = len(blob) * 3 // 4
    return [
        ImageContent(type="image", data=blob, mimeType=f"image/{fmt}"),
        TextContent(type="text", text=f"screenshot: {fmt}, ~{approx_bytes} bytes"),
    ]


def _new_server() -> Server:
    """`Server` grew its `instructions` argument after mcp 1.0, the oldest version
    pyproject allows: there the server just starts without them."""
    if "instructions" in inspect.signature(Server.__init__).parameters:
        return Server("sallyport", instructions=INSTRUCTIONS)
    return Server("sallyport")


def build_server(
    bridge: Bridge, client_id: str | None = None, client_label: str | None = None
) -> Server:
    """Build the MCP server. In broker mode `client_id` is the per-connection
    identity threaded into every tool call (tab ownership / diagnostics scope)
    and `client_label` is that session's cosmetic name for the audit log; the
    stdio/standalone path leaves both None, unchanged."""
    server: Server = _new_server()

    @server.list_tools()  # type: ignore[no-untyped-call]
    async def _list_tools() -> list[Tool]:
        return TOOLS

    @server.call_tool()
    async def _call_tool(name: str, arguments: dict[str, Any]) -> list[TextContent | ImageContent]:
        return await _dispatch_call(bridge, name, arguments, client_id, client_label)

    return server


# Above this much compact JSON, a result is served minified.
#
# Indentation is paid per node per key, and a snapshot tree is nothing but
# nested nodes: on a realistic heavy-SPA a11y tree the pretty form measured
# ~40-45 % more tokens than the compact one for byte-identical content. That is
# not a one-off cost — the result sits in the transcript and is re-read on every
# subsequent turn of the task, so it compounds.
#
# It is a threshold rather than a blanket switch because the two costs point in
# opposite directions at different sizes. On a small result (navigate, status, a
# single get_state) the token saving is a rounding error while the readability
# loss is real, and a misread result costs a whole round-trip — which would
# swamp any saving. On a large one the reverse holds: nobody reads a 900-node
# tree by eye anyway, and the tokens are the entire cost. Human `exec` output is
# re-indented on the way out (__main__.py) so the CLI is unaffected either way.
_PRETTY_JSON_MAX_BYTES = 4096


def _format_result(data: Any) -> str:
    if data is None:
        return "ok"
    if isinstance(data, str):
        return data
    try:
        compact = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return repr(data)
    if len(compact) > _PRETTY_JSON_MAX_BYTES:
        return compact
    try:
        return json.dumps(data, ensure_ascii=False, indent=2)
    except (TypeError, ValueError):  # pragma: no cover - compact already succeeded
        return compact


async def run_stdio(bridge: Bridge) -> None:
    server = build_server(bridge)
    async with stdio_server() as (read_stream, write_stream):
        await server.run(read_stream, write_stream, server.create_initialization_options())
