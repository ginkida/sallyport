"""Static recovery hints for tool-error codes.

A frozen, repo-authored table keyed by the stable ``BridgeError`` / ``ToolError``
code strings (the same tokens that already round-trip on the wire). When a tool
call fails with a known code, :func:`format_error_hint` yields one compact,
machine-readable line that the MCP layer appends *after* the human ``Error
[code]: message`` text (the human line stays byte-identical). It tells a tight
autonomous loop whether the failure is worth retrying and how to recover —
"when I see code X do Y" — without per-tool wiring.

Security: this is purely advisory and keyed only by the daemon's own verified
code constants — a compromised page controls only the ``code`` string, which
already round-trips today, and the daemon still enforces every gate on each
actual retry. The recovery text deliberately describes only **user-driven
popup steps** or **structured-tool alternatives**; it NEVER suggests flipping
``allowPassword`` / ``allowEvaluate`` as an automatic action, so it can't be
read as a way to talk the bridge into weakening invariant #4 or #5. Codes that
are *success, not error* (``wait_for`` / ``settle`` returning ``found:false`` /
``settled:false``) deliberately have no entry — they never reach the error path.
"""

from __future__ import annotations

from collections.abc import Mapping
from types import MappingProxyType

# code -> compact recovery line. Each value embeds a `retryable=yes|no` flag so
# a loop can branch programmatically, followed by the human-actionable recovery.
_ERROR_HINTS: Mapping[str, str] = MappingProxyType(
    {
        "domain_not_allowed": (
            "retryable=no; the page's domain isn't in the allowlist. If the tab was on an "
            "allowlisted page when the call started, it navigated there DURING the call "
            "(a redirect, an SSO bounce, an off-site link) — navigate back to an "
            "allowlisted page instead of asking to widen the allowlist. Otherwise the user "
            "must add it in the extension popup (Allowlist tab); list_tabs shows which "
            "tabs you can already drive. If the message names a frame inside the page, the "
            "page itself is fine: that input would have landed in an embedded site that is "
            "not allowed (a payment form, a widget) — leave that part to the user."
        ),
        "page_navigating": (
            "retryable=yes; the tab is on its way to another page (or busy) and did not "
            "answer in time. The message says what was held back; if the call could have "
            "acted before that (a double click, several keys), check the page first. Retry "
            "the same call once it has loaded, or navigate elsewhere if it never does."
        ),
        "page_changed": (
            "retryable=yes; the page kept navigating while it was being read, so nothing "
            "reliable came back — wait_for something on the page you expect, then retry. If "
            "it was evaluate or fetch_in_page, check first whether it took effect."
        ),
        "evaluate_not_allowed": (
            "retryable=no; this domain hasn't enabled evaluate — prefer the structured "
            "tools (click/fill/read_text/find/fetch_in_page); enabling evaluate is a "
            "user decision in the popup, not something to retry."
        ),
        "password_field": (
            "retryable=no; refusing to type into a password field — this needs explicit "
            "user intent, not an automatic retry; pick a non-password field if that was a "
            "mis-target."
        ),
        "tab_not_visible": (
            "retryable=yes; the tab produced no frame in time. screenshot already "
            "activates an agent tab inside its own (unfocused) window, so this means "
            "the window is fully occluded or minimised, or the display is asleep — "
            "none of which an agent can fix. Prefer snapshot/read_text (no frame "
            "needed at all) or print_to_pdf (renders a hidden tab). Check the popup's "
            "'keep automated tabs awake' setting is on: turning it off also stops the "
            "tab painting. In standalone you may also pass bringToFront=true, which "
            "visibly steals the user's focus and is refused in broker mode "
            "(bringtofront_forbidden)."
        ),
        "pdf_too_large": (
            "retryable=no; the generated PDF exceeds the bridge frame cap — shrink the "
            "page first (smaller scale, print stylesheet) or capture the needed region "
            "with screenshot instead."
        ),
        "fetch_too_large": (
            "retryable=no; the response body exceeds the bridge frame cap, and saveAs "
            "does not help — the bytes still cross the wire before the daemon writes "
            "them. Fetch a smaller asset, or pull it in pieces with a Range header."
        ),
        "screenshot_too_large": (
            "retryable=no as-is; the capture exceeds the bridge frame cap — retry WITH "
            "maxWidth or region to shrink it, or format=jpeg; if you emulated a device, "
            "lower deviceScaleFactor via set_viewport."
        ),
        "viewport_failed": (
            "retryable=maybe; the browser refused the device-metrics emulation or the page "
            "had no execution context to read it back (mid-navigation, error page) — settle "
            "or wait_for the load, then retry set_viewport."
        ),
        "not_visible": (
            "retryable=maybe; the target either has zero size / isn't laid out yet, OR it "
            "is laid out but measures outside the viewport AFTER mouse_click/hover already "
            "scrolled to it (the message says which, and the browser discards events aimed "
            "off-screen). Not rendered yet → wait_for (or settle) until it is, or "
            "re-snapshot to pick a visible element. Still off-viewport → plain scrolling "
            "will not fix it: open whatever reveals the element (a drawer/menu toggle), or "
            "reveal a virtualised container."
        ),
        "bad_ref": (
            "retryable=yes; the @eN ref is stale (the page re-rendered or navigated) — run "
            "snapshot/find for a fresh ref then retry; get_state reports {exists:false} "
            "without erroring."
        ),
        "not_found": (
            "retryable=yes; no element matched — confirm it has rendered with find or "
            "wait_for, then retry with a fresh selector/@eN."
        ),
        "element_disabled": (
            "retryable=no as-is; the control is disabled (its own disabled attribute, a "
            "<fieldset disabled> around it, or a disabled <optgroup>), so the "
            "browser dispatches no click at all — satisfy whatever enables it (fill the "
            "required fields, dismiss the blocking state) and wait_for it to become "
            "enabled, then retry; an identical immediate retry does nothing."
        ),
        "wrong_element": (
            "retryable=no; the target isn't the expected element type (e.g. select_option "
            "on a custom combobox — open it with click/mouse_click and pick the option with "
            "click, find/reveal locate it; or fill on a frame that is not an editor — target "
            "the field itself)."
        ),
        "focus_moved": (
            "retryable=maybe; focus left the fill target while typing (a page script moved "
            "it), so the text was stopped or went to another document. Check the page with "
            "snapshot, then fill the field again; do not assume anything was typed."
        ),
        "not_focusable": (
            "retryable=maybe; the fill target couldn't take focus (a wrapper div, a "
            "disabled/detached node) so insertText would type elsewhere — target the actual "
            "input/textarea/contenteditable (snapshot/find it), or use method:value."
        ),
        "unsafe_path": (
            "retryable=no; the path is outside the sandbox — place the file under "
            "~/Downloads/sallyport/ (or SALLYPORT_DOWNLOAD_DIR) and retry; save_to_file "
            "writes there."
        ),
        "filesystem_error": (
            "retryable=maybe; save_to_file couldn't create the download dir or write the "
            "file (permission denied, read-only volume, or disk full — the message says "
            "which) — free or fix ~/Downloads/sallyport/ (or set SALLYPORT_DOWNLOAD_DIR to a "
            "writable dir), then retry."
        ),
        "attach_debugger_conflict": (
            "retryable=yes; another client holds the tab (DevTools open / another extension "
            "/ a tab mid-drag) — close DevTools or retry shortly."
        ),
        "attach_target_closed": (
            "retryable=no; the target tab is gone — re-run list_tabs and pick a live tab, "
            "or navigate with newTab=true."
        ),
        "attach_forbidden_url": (
            "retryable=no; this page can't be debugged (chrome://, devtools://, the web "
            "store) — operate on a normal http(s) tab instead."
        ),
        "attach_failed": (
            "retryable=yes; the debugger attach failed — retry once; if it persists, check "
            "the tab is a normal page and reload it."
        ),
        "unserialisable_result": (
            "retryable=no; the result couldn't be serialised for the wire — narrow the "
            "request (scope a snapshot, lower maxChars) so the payload is smaller/plainer."
        ),
        "no_editable_focus": (
            "retryable=no; key_type inserts into whatever holds focus and nothing there can "
            "take text. After a navigate that is <body>: click the field first, or use "
            "fill(selector, value), which focuses it for you. A focused read-only or "
            "disabled field will not change by clicking it again: drive the widget its own "
            "way (its picker, select_option, find)."
        ),
        "result_too_large": (
            "retryable=no; the result was too big to send and was refused before it could "
            "drop the shared browser connection — ask for less: snapshot(compact:true) or "
            "selector, read_text(maxChars), screenshot(maxWidth/region), fetch_in_page(saveAs)."
        ),
        "tab_required": (
            "retryable=yes; broker mode has no active-tab fallback — pass an explicit tabId "
            "of a tab you created (navigate with newTab:true makes one; list_tabs shows the "
            "tabs you own), then retry."
        ),
        "tab_not_owned": (
            "retryable=no; you can only drive tabs you created — not another client's or the "
            "human's; create one with navigate(newTab:true) or pick one from list_tabs "
            "(which shows only your tabs)."
        ),
        "tab_gone": (
            "retryable=no; the tab you targeted has closed or its id was recycled — open a "
            "fresh one with navigate(newTab:true); list_tabs shows the tabs still available."
        ),
        "window_create_failed": (
            "retryable=maybe; the browser couldn't open the dedicated agent window (broker "
            "mode opens agent tabs in their own non-focused window) — retry "
            "navigate(newTab:true); if it persists the browser may be low on resources, so "
            "check the Sallyport popup shows the extension attached."
        ),
        "bringtofront_forbidden": (
            "retryable=no; broker mode won't foreground a tab (it would steal the human's "
            "focus) — snapshot/read_text need no visible tab; screenshot works only when the "
            "tab is already the active one in its window."
        ),
        "not_connected": (
            "retryable=yes; no extension is attached right now — it auto-reconnects with "
            "backoff, so poll the status builtin until connected=true instead of burning the "
            "tool timeout; if it never connects, open Chrome and check the Sallyport popup is "
            "paired and not paused."
        ),
        "bad_args": (
            "retryable=no; the arguments don't match the tool's schema (the message says which "
            "field) — fix the call before retrying; an identical retry fails the same way."
        ),
        "bad_key": (
            "retryable=no; send_keys got an unrecognised key or modifier (the message names "
            "it) — keys are single letters/digits, Enter/Escape/Tab/Backspace/Delete/Space, "
            "arrows, Home/End/PageUp/PageDown or F1-F12; modifiers are mod/ctrl/cmd/shift/alt; "
            "fix the spec, an identical retry fails the same way."
        ),
        "paused": (
            "retryable=no while paused; the user paused Sallyport from the popup — ask them to "
            "click Resume, then retry (poll status to see when it clears)."
        ),
        "no_active_tab": (
            "retryable=yes; there's no active tab to fall back to — pass an explicit tabId "
            "(list_tabs shows candidates) or navigate(newTab:true) to make one, then retry."
        ),
        "snapshot_failed": (
            "retryable=yes; the snapshot couldn't be built (the page was mid-render or "
            "navigating) — settle or wait_for a concrete selector, then re-snapshot."
        ),
        "fetch_failed": (
            "retryable=maybe; the in-page fetch failed (network error, CORS, or a blocked "
            "request) — verify the URL and that its host is allowlisted, then retry."
        ),
        "fetch_timeout": (
            "retryable=no as-is; the response never finished within the call's budget (a "
            "stream, a long-poll, or a stalled server). The tab is free again. Fetch a "
            "finite resource, or read the stream's effect from the page instead."
        ),
        "evaluate_timeout": (
            "retryable=no as-is; the evaluated code never settled within the call's budget "
            "(an await on a promise that never resolves). The tab is free again. Return "
            "sooner, or poll for the effect with wait_for."
        ),
        "eval_threw": (
            "retryable=no; the evaluated JavaScript threw (the message carries the page error) "
            "— fix the script before retrying; an identical retry throws the same way."
        ),
        "no_url": (
            "retryable=maybe; the tab has no committed URL yet. If navigate just returned "
            "loaded=false for this tab, its page is still loading — retry with the SAME tabId "
            "shortly, do not navigate again (that opens another tab). Otherwise it is a "
            "blank/new tab — navigate it to a page first, then retry."
        ),
        "unknown_tool": (
            "retryable=no; no tool by that name is registered — check the advertised tool list; "
            "a retry with the same name won't succeed."
        ),
        "timeout": (
            "retryable=maybe; the page-load watchdog fired (up to 30 s, less when the call had "
            "already spent its budget) without the tab reaching 'complete' — thrown by an "
            "in-place navigate (tabId given), reload (bypassCache or not) and history_go, which "
            "all share the same watchdog. The page may just be slow/heavy, or stuck loading; "
            "wait_for/settle on a concrete selector instead of relying on full page load. An "
            "in-place navigate or a reload is safe to retry with the same tabId. A navigate that "
            "OPENED a tab never ends here: it returns the new tabId with loaded=false — keep "
            "using that tab rather than navigating again, which would open another. For "
            "history_go, do NOT blindly retry: "
            "Page.navigateToHistoryEntry fires and can complete BEFORE this watchdog does, so a "
            "timeout likely means the hop already landed and only 'reached complete' timed out — "
            "retrying would move further than intended. Instead read_text/snapshot the tab to see "
            "where it actually landed, or wait_for/settle a concrete selector."
        ),
        "extension_timeout": (
            "retryable=no; the call reached the extension but no reply came back inside the "
            "daemon's request window — the browser action may STILL be running (or may have "
            "already completed), so a blind retry can double-act (navigate twice, click twice). "
            "Read the tab's actual state first with snapshot/read_text/get_state, then decide. "
            "Distinct from `timeout`, which is the extension's own page-load watchdog."
        ),
        "busy": (
            "retryable=yes; every browser slot was occupied by other sessions for the whole "
            "queue window, so this call was never sent — nothing happened in the browser, which "
            "is what makes an immediate retry safe. Back off (exponentially) and retry: there is "
            "deliberately NO per-caller signal for how contended the browser is — reporting one "
            "would be a live read on how busy the other sessions are. `status.maxConcurrentCalls` "
            "is the only number here, and it is a constant: how many calls the browser runs at "
            "once across ALL sessions."
        ),
        "no_history": (
            "retryable=no; the tab's session history doesn't reach that far in that direction "
            "(the message says how far it does) — reduce steps, flip direction, or navigate to "
            "an explicit URL instead; an identical retry fails the same way."
        ),
        "navigation_cancelled": (
            "retryable=maybe; history_go's hop did not actually happen — the tab is still on "
            "its previous page, most likely because a beforeunload prompt was dismissed (by "
            "handle_dialog's default policy, or a human). Check where you actually are with "
            "read_text/snapshot before deciding whether to retry; if you need to leave the page "
            "regardless, arm handle_dialog to accept the NEXT beforeunload first."
        ),
        "focus_probe_failed": (
            "retryable=maybe; fill/key_type/send_keys couldn't verify where the text would go "
            "(the CDP frame/AX/DOM focus walk returned incomplete data, or the page did not "
            "answer it in time — busy or hung) — when the message says the page did not "
            "answer, retry once it responds (check it with read_text/snapshot first); "
            "otherwise use fill with an explicit field selector/ref, or inspect the field "
            "with snapshot/get_state. If fill says the text was sent, check the field before "
            "retrying."
        ),
        "error": (
            "retryable=maybe; an unclassified tool failure (the message carries whatever detail "
            "is available) — re-check the call's arguments and target tab/element before retrying; "
            "if it recurs identically, treat it as non-retryable."
        ),
    }
)


def format_error_hint(code: str | None) -> str | None:
    """Return the compact ``hint: …`` recovery line for *code*, or ``None`` when
    the code has no entry (unknown, or a success-not-error condition). The MCP
    layer appends the returned line after the human error text."""
    if not code:
        return None
    entry = _ERROR_HINTS.get(code)
    return f"hint: {entry}" if entry else None


def known_codes() -> frozenset[str]:
    """The set of codes carrying a recovery hint — exposed for the anti-rot test
    that pins these against the real thrown-code universe."""
    return frozenset(_ERROR_HINTS)
