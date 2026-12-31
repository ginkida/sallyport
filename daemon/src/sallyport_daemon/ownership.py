"""Per-client tab ownership for broker mode (security invariant #13).

In broker mode N MCP clients share one extension/browser. A client may act only
on tabs IT created; the human's tabs and other clients' tabs stay invisible and
untouchable. This module is the broker-side AUTHORITATIVE registry + gate — the
extension is identity-blind (one anonymous peer to the daemon) and only a
defense-in-depth layer, so all ownership policy lives here.

Keyed ``(clientId, tabId, epoch)``: Chrome recycles tab ids, so a create-time
``epoch`` — minted by the extension at ``chrome.tabs.create`` and echoed in the
result — disambiguates a reused id from the original tab. ``tabId`` alone is
never a safe key; ``(tabId, epoch)`` is.

Standalone mode (``clientId is None``) bypasses the gate entirely — there is one
client and today's behaviour (including the extension's active-tab fallback) is
preserved.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, TypeGuard

from .bridge import ToolError

# Tools that may MINT a new owned tab (``tabId`` optional). A tabId-less call to
# one of these creates a tab the caller then owns; with a ``tabId`` it targets an
# existing owned tab like any other.
CREATE_CAPABLE = frozenset({"navigate"})

# Tool that DESTROYS a tab: on success its tabId leaves the owned set, so a long
# session that opens and closes many tabs doesn't accumulate dead ownership
# entries until the client disconnects.
CLOSE_TOOL = "close_tab"

# Extension tools that reach the browser but carry NO ownership requirement.
# ``list_tabs`` is metadata-only; it is owner-SCOPED (result post-filtered to the
# caller's tabs) rather than owner-GATED. Everything else that reaches the gate
# requires an owned tab — a fail-safe default for any future tab-touching tool.
UNGATED_TOOLS = frozenset({"list_tabs"})

# Field injected into a forwarded tool_call's args so the extension can confirm
# its local ``epochByTab[tabId]`` matches what the broker believes it owns — the
# tabId-recycling defence. Absent when the broker has no epoch on record yet.
EPOCH_ARG = "expectedEpoch"

# Field injected into EVERY forwarded tool_call carrying the calling session's
# short human label (see ``broker.py:sanitise_label``). Purely cosmetic: it
# gives the extension something to write in the audit log so a human can
# tell who did what. It is NOT an identity: it is peer-declared, so it must
# never reach a gate. Ownership keys on the server-minted ``clientId``, which
# never leaves the daemon.
CLIENT_LABEL_ARG = "clientLabel"

# Opaque per-connection grouping key for create-capable calls only.
CLIENT_GROUP_ARG = "clientGroup"


def _is_tab_id(value: Any) -> TypeGuard[int]:
    """A Chrome tab id is an int — but NOT a bool. ``isinstance(True, int)`` is
    True and ``True == 1``/``False == 0``, so a JSON ``true`` would collide with
    tab id 1 in the owned-tab dict (``True in {1: ...}`` is True) and slip the
    ownership gate onto a tab the client doesn't own. ``type(x) is int`` excludes
    bool, closing that hole (security invariant #13)."""
    return type(value) is int


@dataclass
class OwnedTab:
    """One owned tab. ``epoch`` is the extension's create-time marker (None until
    the extension echoes it); ``window`` is presentation only — ownership never
    keys on it (the human may drag a tab between windows)."""

    epoch: str | None
    opened_at: float
    window: int | None = None


class OwnershipRegistry:
    """``clientId -> {tabId -> OwnedTab}``. Lives on the shared :class:`Bridge`;
    one instance serves all broker connections (the Bridge owns the one
    extension).

    No internal locking, for two separate reasons that must both hold:

    * WITHIN a client, the composite ``ensure_owns → await round-trip →
      record_result`` is a check-then-act across a suspension point. It is made
      atomic by that client's serial lane (``scheduling.LaneRegistry``), which
      replaced the old global call lock and spans exactly the same region.
    * ACROSS clients, every method here is synchronous with no ``await`` inside,
      and each client mutates only its own ``self._owned[client_id]`` sub-dict,
      so under single-threaded asyncio no interleaving is observable.

    ``release_client`` runs on disconnect after the MCP SDK has joined that
    connection's handler tasks, so it cannot race an in-flight call either."""

    def __init__(self) -> None:
        self._owned: dict[str, dict[int, OwnedTab]] = {}

    def owns(self, client_id: str, tab_id: Any) -> bool:
        return _is_tab_id(tab_id) and tab_id in self._owned.get(client_id, {})

    def epoch_for(self, client_id: str, tab_id: int) -> str | None:
        tab = self._owned.get(client_id, {}).get(tab_id)
        return tab.epoch if tab is not None else None

    def owned_tab_ids(self, client_id: str) -> set[int]:
        return set(self._owned.get(client_id, {}))

    def record_create(
        self,
        client_id: str,
        tab_id: Any,
        epoch: Any,
        *,
        opened_at: float,
        window: Any = None,
    ) -> None:
        """Upsert ownership of a (possibly new) tab the client just created.
        Idempotent for an in-place re-navigate. Never clobbers a known ``epoch``
        with ``None`` — an in-place navigate echoes the tabId but mints no new
        epoch, so a missing epoch in the result means 'unchanged', not 'cleared'.
        """
        if not _is_tab_id(tab_id):
            return
        tabs = self._owned.setdefault(client_id, {})
        existing = tabs.get(tab_id)
        eff_epoch = epoch if isinstance(epoch, str) else (existing.epoch if existing else None)
        eff_window = window if isinstance(window, int) else (existing.window if existing else None)
        tabs[tab_id] = OwnedTab(epoch=eff_epoch, opened_at=opened_at, window=eff_window)

    def drop_tab(self, client_id: str, tab_id: int) -> None:
        owned = self._owned.get(client_id)
        if owned is not None:
            owned.pop(tab_id, None)

    def release_client(self, client_id: str) -> dict[int, OwnedTab]:
        """Drop a client's whole ownership set on disconnect and return it, so
        the caller can move those tabs to an orphan pool. v1 keeps the tabs open
        and merely unowned — the human can use or close them."""
        return self._owned.pop(client_id, {})


def ensure_owns(
    registry: OwnershipRegistry,
    client_id: str | None,
    name: str,
    args: dict[str, Any],
) -> dict[str, Any]:
    """Broker-mode ownership gate, run before the extension round-trip.

    Returns the args to forward — augmented with :data:`EPOCH_ARG` for an owned
    tab whose epoch is known, so the extension can confirm it. Raises
    ``ToolError(tab_required | tab_not_owned)``. No-op in standalone
    (``client_id is None``): returns ``args`` unchanged so today's single-client
    behaviour (incl. the extension's active-tab fallback) is preserved.
    """
    if client_id is None:
        return args
    if name in UNGATED_TOOLS:
        return args
    tab_id = args.get("tabId")
    if name in CREATE_CAPABLE and tab_id is None:
        return args  # create-own: the result's (tabId, epoch) is recorded after
    if tab_id is None:
        raise ToolError(
            f"{name} requires an explicit tabId in broker mode — the active-tab "
            "fallback is disabled; pass the tabId of a tab you created "
            "(navigate with newTab:true makes one)",
            code="tab_required",
        )
    if not registry.owns(client_id, tab_id):
        # ONE code collapses 'not yours' / 'never existed' / 'recycled to another
        # tab' so it can't be used as an existence/content oracle for the human's
        # live tabIds. Echoes no url/title (mirror Bridge's domain refusal).
        raise ToolError("tab is not owned by this client", code="tab_not_owned")
    epoch = registry.epoch_for(client_id, tab_id)
    if epoch is None:
        return args  # owned but epoch not yet known (reconciling) — forward as-is
    return {**args, EPOCH_ARG: epoch}


def record_result(
    registry: OwnershipRegistry,
    client_id: str | None,
    name: str,
    result: Any,
    *,
    opened_at: float,
) -> bool:
    """After a successful create-capable call, record the (possibly new) owned
    tab from its result data. No-op in standalone or for non-create tools.
    Returns whether the call added a tab the client did not own before.

    Recording from ``navigate``'s result is safe: an in-place navigate only
    targets an already-owned tab (the gate enforced it), and ``newTab`` mints a
    fresh tab — so this can never grant ownership of a foreign/human tab."""
    if client_id is None or name not in CREATE_CAPABLE:
        return False
    if not isinstance(result, dict):
        return False
    tab_id = result.get("tabId")
    if not _is_tab_id(tab_id):
        return False
    created = not registry.owns(client_id, tab_id)
    registry.record_create(
        client_id,
        tab_id,
        result.get("epoch"),
        opened_at=opened_at,
        window=result.get("window"),
    )
    return created


# From this many open tabs on, a result that just OPENED another one says how
# many the session now holds. A tabId-less ``navigate`` in broker mode always
# opens a tab, so an agent that forgets to pass the id back opens one per step;
# the tool description says so, but a number in the result of the very call that
# did it is what gets noticed. Below the threshold it is noise.
OPEN_TABS_NOTE_AT = 5


def note_open_tabs(
    registry: OwnershipRegistry, client_id: str | None, result: Any, *, created: bool
) -> Any:
    """Add ``openTabs`` to the result of a call that just opened the client's
    Nth tab, N >= ``OPEN_TABS_NOTE_AT``. Advisory only — the registry counts the
    tabs this client opened and has not closed (or been told are gone), which
    is the number the agent can act on."""
    if client_id is None or not created or not isinstance(result, dict):
        return result
    count = len(registry.owned_tab_ids(client_id))
    if count < OPEN_TABS_NOTE_AT:
        return result
    return {**result, "openTabs": count}


def forget_gone_tab(
    registry: OwnershipRegistry, client_id: str | None, args: dict[str, Any], code: str | None
) -> None:
    """Evict a tab the extension just reported gone (``tab_gone``: closed by the
    human, the tab reaper or another path, or its id recycled). The client can
    never use the id again, and until now only a successful ``close_tab`` or the
    disconnect shrank the registry — so a long session that lost tabs to the
    reaper kept every dead id, and the open-tab count above would be wrong. A
    later call naming it answers ``tab_not_owned``, which says the same thing."""
    if client_id is None or code != "tab_gone":
        return
    # ``navigate {tabId: T, newTab: true}`` opens a NEW tab, and a ``tab_gone``
    # from it is about that new tab (closed before it loaded) — T is alive.
    if args.get("newTab"):
        return
    tab_id = args.get("tabId")
    if _is_tab_id(tab_id):
        registry.drop_tab(client_id, tab_id)


def record_opened_tabs(
    registry: OwnershipRegistry,
    client_id: str | None,
    result: Any,
    *,
    opened_at: float,
) -> None:
    """Record tabs the PAGE opened during a call — a ``target="_blank"`` link, a
    ``window.open``, an OAuth popup — which the extension adopted for the tab
    that spawned them (``ownership.ts:adoptOpenedTab``).

    Not gated on ``CREATE_CAPABLE``: the trigger is the page reacting to an
    interaction, and any tool that touches a page can be that interaction. A
    fixed list of "tools that might open a tab" would be wrong the day it was
    written.

    That is safe because of where the ids come from, not because of which tool
    reported them: the extension adopts a tab only when its OPENER is one of its
    own agent tabs and a call on that opener was running or had just ended (a tab
    the person opens from it stays theirs), and this call had already passed
    ``ensure_owns`` on that opener before it ran. So the only ownership this can grant is of a tab
    spawned by a tab the client already owned. A malformed or empty list records
    nothing."""
    if client_id is None or not isinstance(result, dict):
        return
    opened = result.get("openedTabs")
    if not isinstance(opened, list):
        return
    for entry in opened:
        if not isinstance(entry, dict):
            continue
        registry.record_create(
            client_id,
            entry.get("tabId"),
            entry.get("epoch"),
            opened_at=opened_at,
        )


def strip_opened_tab_epochs(result: Any) -> Any:
    """Drop the ownership epochs from an ``openedTabs`` list before the agent
    sees it — same reasoning as the ``epoch`` stripped off a ``navigate``
    result: it is registry bookkeeping with no meaning to the caller. The tab
    IDS stay, and they are the point: without them the agent knows a tab opened
    but cannot name it."""
    if not isinstance(result, dict):
        return result
    opened = result.get("openedTabs")
    if not isinstance(opened, list):
        return result
    cleaned = [
        {k: v for k, v in entry.items() if k == "tabId"} if isinstance(entry, dict) else entry
        for entry in opened
    ]
    return {**result, "openedTabs": cleaned}


def record_close(
    registry: OwnershipRegistry,
    client_id: str | None,
    name: str,
    args: dict[str, Any],
) -> None:
    """Evict an owned tab from the registry after a SUCCESSFUL ``close_tab`` so a
    long open/close-heavy session doesn't grow ``self._owned[clientId]`` without
    bound (the only other shrink path is ``release_client`` on disconnect). No-op
    in standalone or for any other tool. Call only after the gate AND the call
    succeeded — the tabId is the owned one ``ensure_owns`` already validated."""
    if client_id is None or name != CLOSE_TOOL:
        return
    tab_id = args.get("tabId")
    if _is_tab_id(tab_id):
        registry.drop_tab(client_id, tab_id)


def scope_list_tabs(
    registry: OwnershipRegistry,
    client_id: str | None,
    data: Any,
) -> Any:
    """Owner-scope a ``list_tabs`` result to the caller's owned tabs — the
    daemon-side half of the two-layer filter (the extension filters too).

    FAIL-CLOSED: an unknown/empty ``client_id`` or empty owned-set yields an
    EMPTY tab list, NEVER the whole profile — a single filter bug must not leak
    the human's banking/email/SSO tab metadata. No-op in standalone
    (``client_id is None``)."""
    if client_id is None:
        return data
    if not isinstance(data, dict) or not isinstance(data.get("tabs"), list):
        return data
    owned = registry.owned_tab_ids(client_id)
    data["tabs"] = [t for t in data["tabs"] if isinstance(t, dict) and t.get("tabId") in owned]
    return data
