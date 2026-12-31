# Changelog

All notable changes to this project are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); the project
uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.29.1] — 2027-01-01

Fixes from a review of 0.29.0. Same wire protocol as 0.29.0. Coming from 0.28 or
older, update the daemon and the extension together.

### Security

- **Clicks are held to the right iframe on scaled pages too.** On a page shown
  at another scale (a wide page under a mobile `set_viewport`, a page that sets
  its own `initial-scale`) `mouse_click` and `hover` checked a different point
  than the one they clicked, so a click could reach a frame of a site off the
  allowlist. The same went for a frame inside an allowed frame under an emulated
  pixel ratio.
- A double or triple click whose first click navigates stops there. The next
  press used to be sent to whatever was under the pointer by then: a frame
  nobody had checked, or a control on the next page. The result says how many
  were sent (`clicksSent`).
- The extension obeys nothing on a connection whose handshake timed out. A frame
  still queued on it at that moment was run, though the daemon had never proved
  it knew the secret of THIS connection.

### Fixed

- A finished session leaves no tabs behind in the cases that were missed: a page
  opened by one of its tabs after its last call, a tab it was still opening when
  it disconnected, and everything it had when the extension was not connected at
  that moment (the release is now sent again once it reconnects).
  `close_tab` reports the pages the closed tab had opened (`openedTabs`), so they
  can still be used.
- A session's release waits for a call still running on the tab, so that call can
  no longer go on driving a tab that was handed back to you. A tab you bring to
  the front at the last moment is kept.
- `find`, `screenshot`, `print_to_pdf`, `console_tail`, `network_tail` and
  `handle_dialog` no longer hang, and block the tab for later calls, while the
  tab is on its way to a page that does not answer. The last three also name the
  page the tab arrived at and refuse one off the allowlist.
- A call whose time ran out no longer acts afterwards in the cases 0.29.0 left:
  `close_tab`, `navigate` and `reload` queued behind a stuck call, typing,
  `fill` and `upload` into a page that answered a check too late, a window opened
  behind that of another session, a dialog answer prepared too late, and
  `screenshot` with `bringToFront`. `evaluate` and `fetch_in_page` send their
  code only to a page that is answering: a busy one used to run it after the
  timeout was reported. `fetch_timeout` now says the request may have been sent.
- `screenshot` no longer switches tabs in your window when you drag the agent's
  tab there just before the picture is taken.

### Known gap

- A page opened by an agent tab that is not the active one in its window is still
  not tracked, and stays open after the session: Chrome names another tab as its
  opener. 0.29.0 did the same.

## [0.29.0] — 2027-01-01

**Update the daemon and the extension together.** The handshake changed (below),
so this is wire protocol 2: an old one of either does not connect to a new one of
the other, and says so in the popup and in `doctor`.

### Security

- `console_tail` checks the origin of the browser execution context that
  logged each message or exception. A script URL can no longer give a page
  or frame another site's origin. Entries without a known context are dropped.
- Turning off **auto-handle JS dialogs** or pressing **Pause** stops automatic
  answers and clears pending answers on all tabs, including idle tabs.
- Sessions with the same or missing label now get separate windows. Opening
  a tab at the limit can no longer close another live session's tab.
- **A recorded handshake can no longer be replayed.** A local process listening
  on the daemon's port while the daemon was down could keep the extension's
  signed `hello` and present it to the daemon once it was back. Now the daemon
  opens every connection with a fresh challenge the `hello` must answer, and the
  extension obeys nothing until the daemon has answered a nonce of its own.
- **A navigation in progress no longer slips a page past the allowlist.** Until
  the next page arrives a tab still carries the address of the last one, and
  Chrome holds what is asked of it and answers from the NEXT page. So a click on
  a link to a site off the allowlist, followed by `read_text`, `evaluate`,
  `fetch_in_page`, a wait or an `observe`, was checked against the old address
  and ran on the new page. Tools now wait for the navigation to land (up to
  10 s, then `page_navigating`), check that page, and check again after reading
  (`page_changed` if it would not hold still). Results and the audit log name
  the page that was actually read.
- **Clicks and keys are held to the allowlist of the iframe they land in.** An
  allowed page embedding another site (a payment form, an SSO widget) let
  `mouse_click`, `hover`, `key_type` and `send_keys` act inside it. Such input
  is now refused with `domain_not_allowed` unless the embedded site is allowed
  too. So are frames with no checkable address (sandboxed ones, the PDF
  viewer), also with `allowPassword`.
- **A tab you open from an agent's tab stays yours.** Cmd/Ctrl+T or a Cmd-clicked
  link there used to hand the new tab to the agent: listed, readable if its site
  was allowed, and closed with the session. (A link you Cmd-click while the agent
  acts on that very tab, or within 5 s after, still counts as opened by it.)
- `doctor --kill-stale` and the clean-up at startup stop only processes that
  really are a Sallyport daemon. Any orphaned process that merely mentioned the
  name in its arguments (an editor, `tail` on its log) could be sent SIGTERM.

### Fixed

- A result that exceeds the broker's 16 MiB frame limit after JSON escaping
  returns `result_too_large`. An argument the broker cannot encode, such as
  half an emoji, returns `bad_args`. Both errors leave the session usable.
- Two simultaneous first starts now use the same pairing secret.
- `console_tail` no longer returns messages from before capture was turned on,
  and no longer repeats old ones when Chrome restarts the extension's worker.
- After such a restart the tab limit still closes the least recently used tab.
- Two settings changed at the same moment are both kept.
- `find` answers "not found, out of time" instead of failing when the call's time
  runs out between two polls.
- A call whose time ran out while the page was busy no longer acts afterwards,
  when its caller has already been told that it failed.
- `send_keys` says how many keys were sent when it stops part-way, and
  `key_type`/`send_keys` name the frame they typed into in the audit log.
- A `waitFor` with both a selector and a text could be satisfied by two pages,
  one for each, across a navigation.
- A pidfile or status file holding valid JSON of the wrong shape no longer makes
  the daemon fail while removing it.
- Development dependencies with published advisories updated.

## [0.28.0] — 2026-12-22

### Changed

- **`navigate` and `reload` no longer wait for the whole page.** With a
  `waitFor` that names something to appear, they go on as soon as the NEW
  document shows it, instead of first waiting for every image, tracker and font.
  The result then says `stillLoading:true`. The old page is never mistaken for
  the new one (the document's identity is checked, not just its address), a page
  off the allowlist is not read, and the page's deferred scripts have run, so
  its buttons work. On a page with one hanging image: 3.1 s → under 0.1 s.
- **Every call is cheaper once the extension has been in use for a while.** The
  audit log was one array, read and rewritten whole on every call; each row now
  has its own storage key (still the last 500; an existing log is converted by
  the first call). The replay cache was rewritten whole on every frame; the copy
  kept for a restarted worker now holds the last 10 minutes of nonces, ten times
  longer than a captured frame stays valid. The in-memory cache still holds
  4096. In a real Chromium with both full, a simple call went from 40–70 ms to
  8–17 ms.
- **The tool catalogue is half its size** (about 105,000 → 55,000 characters),
  and that is context every session pays for. Rules that span tools moved to the
  server's `instructions`. Several descriptions that were wrong or missing were
  corrected on the way (what `close_tab` and session end do to your tabs, what
  kills an `@eN`, where a field's value can be read).
- A page that has stopped answering (an open `alert()`, a busy loop) now costs a
  wait or a navigation its own time limit instead of hanging the call.
- A present-condition wait looks once more in its first quarter of a second.

### Added

- `waitFor` / `wait_for`: `text` may be a list of up to 10 strings, any of which
  ends the wait (`matchedText` says which): "either the dashboard or the login
  form" in one call.
- `waitFor` / `wait_for`: `quietMs` gives up once the page has stopped changing
  (`reason:'quiet'`) instead of sitting out the whole timeout for text that will
  never come; alone, it waits for the page to go quiet. It watches the DOM, not
  the network: a slow request with no spinner looks quiet.
- Tool annotations (`readOnlyHint`, `destructiveHint`), so a client can tell a
  look from an action.
- The daemon logs one line per call: tool, outcome, duration and session label.
  Never arguments or error text. The MCP SDK's own per-request chatter is
  quieter.
- `npm run bench:browser`: repeatable per-call latency in a real Chromium.

## [0.27.0] — 2026-11-10

### Changed

- **A session's agent tabs are now closed when it ends** (was: left open and
  unowned unless you ticked "close a session's tabs when it disconnects"). No
  later session can reach a finished session's tabs, so left open they only
  piled up — each a live renderer in your browser until you swept the popup or
  the 20-tab ceiling evicted them. A tab you engaged with — activated in a
  focused window, or dragged into one of your own — is never closed this way: it
  stays open and is merely no longer driven (debugger detached, unmuted). The
  popup switch is now the opposite one, **keep a session's tabs open after it
  disconnects** (off by default); the old `closeAgentTabsOnDisconnect` value is
  ignored. With the old switch on, a tab you had looked at was closed too (with
  its prompt); it is now kept. The tab you have in front of you at that moment
  (active tab of the focused window) is kept as well, and a click into an agent
  tab that woke the extension's sleeping worker is no longer lost before the
  ownership map is loaded. `sallyport-daemon exec` through a broker asks for
  its tab to be left open (its session is that one call), as before. This
  cleanup only ever closes a tab quietly (no `beforeunload` prompt, with a
  last-moment check that you have not engaged with it); a tab it cannot close
  that way — DevTools is open on it — stays open, detached, for the tab reaper
  or the popup's sweep. A paused bridge closes nothing.

- Keep-awake naps. An agent tab that has had no activity for 90 seconds stops
  being kept "focused and visible" (the focus emulation is dropped) and is
  woken again by the next tool call. The emulation is a visible capturer: a
  background agent tab kept rendering frames and running animations and
  unthrottled timers for the whole session, idle gaps included — about 40 % of
  a core on an animated page, measured. A page left alone that long now sees
  itself hidden, as any background tab does, until the agent returns to it.
- A `navigate` that opens a tab reports `openTabs` once the session holds five
  or more — how many tabs it has opened and not closed. In broker mode a
  `navigate` without `tabId` always opens a tab, so an agent that never passes
  the id back opens one per step; the number arrives in the result of the call
  that did it.

### Fixed

- Tabs stop being driven when the daemon stays gone. With no connection for a
  minute (daemon stopped or crashed, bridge paused, secret cleared) the
  extension detaches its debugger session from every tab — until now they kept
  Chrome's "started debugging this browser" bar, their CDP state, and the
  DevTools-open status that keeps a tab out of Memory Saver for as long as the
  browser ran, because the release is something only a live daemon sends. The
  tabs stay open; if the same daemon comes back, its agents re-attach on their
  next call (refs from before are `bad_ref`, a `set_viewport` emulation is
  cleared).
- The daemon forgets a tab the extension reports gone (`tab_gone`). Only a
  successful `close_tab` or the disconnect used to shrink a session's owned
  set, so tabs closed by the human or the tab reaper stayed on record for the
  session's lifetime. A later call naming such a tab answers `tab_not_owned`.
- Agent tabs no longer outlive a daemon that died. A broker that crashed, was
  killed, or was stopped for an upgrade (`doctor --stop-broker`) took its tab
  ownership registry with it and sent no release: its sessions' tabs stayed
  open, debugger-attached and kept awake, no session of the next daemon could
  name them, and the tab reaper would not take them either. The daemon now
  names its process in `hello_ack` (`boot`), and when the extension connects to
  a different one than last time, it releases every agent tab that existed at
  that moment exactly as a disconnect would (closed, or handed back if you
  engaged with it or keep tabs). Inert against an older daemon. If you point the
  extension at a second daemon while the first still runs, the first one's tabs
  are released too.

## [0.26.1] — 2026-10-05

### Fixed

- Agents no longer pull you into their tabs to click "Close" / "Leave". A page
  with a `beforeunload` handler that had seen a click or typing — which an
  agent's input is — made Chrome ask before the page went away, and to ask,
  Chrome activated the agent tab and focused its window (bringing Chrome to the
  front on macOS), then held the close or navigation until someone answered:
  `close_tab`, the tab reaper, `_release_tabs` with
  `closeAgentTabsOnDisconnect`, the popup's agent-tab sweep, and an in-place
  `navigate`/`reload`/`history_go`. Answering the prompt over CDP does not help —
  Chrome raises the window before the answer lands (measured on Chrome 154). For
  a tab the agent created and you have not engaged with, closes now go through
  `Target.closeTarget`, which skips `beforeunload` (unload still runs), and
  in-place navigations first make the page's `beforeunload` handlers unable to
  cancel the leave: they stay registered and still run (a draft save in one
  still happens), but `preventDefault()` and `returnValue` are swallowed for
  that event, and an `onbeforeunload` handler is lifted off for the leave and
  does not run (the agent-facing tool descriptions say so). The
  page's listeners are never removed, so a zone.js (Angular) page keeps its
  guard intact, a `once` listener stays one-shot, and a guard the page drops
  meanwhile — by `removeEventListener` or by aborting its `AbortSignal` — stays
  dropped. The disarm covers that one leave only: the page has its guard back
  as soon as Chrome has asked it, so if you close the tab or follow a link from
  it while the navigation is still pending (a slow server, a 204, a download),
  you get the prompt; and a copy of the disarm the page wrapped, cached or froze
  in place stops working at the restore instead of keeping the page unable to
  ask for good. Wherever the page stays — a pushState history entry, a
  navigation or reload that threw, never committed or was cancelled — it gets
  its say back, and a page left for another one gets it back if it returns
  from the back/forward cache. A `#hash` navigate is not touched: Chrome raises no
  prompt for it. A disarm that misses its deadline never lands later behind the
  agent's back. A navigation still pending on the tab (a retry after a
  navigate stuck on a server that never answered) is stopped first, since
  Chrome holds the page's commands until it commits and the disarm could not
  land otherwise. The tab reaper never falls back to a prompt-raising removal: a
  tab it cannot close quietly stays open. Your tabs, an agent tab you activated or dragged into your own
  window, and the tab you have in front of you (the active tab of the focused
  window — typing there fires no event that would mark the tab yours) keep
  Chrome's prompt; an agent window that still holds focus once the 2 s grace
  after its creation is over marks its tab yours — including a session's very
  first window, before any agent tab existed. Without a debugger foothold
  (DevTools open on the tab) it falls back to the previous behaviour; a link
  click or form submit that leaves a page is not covered (SECURITY.md).
- Creating an agent window no longer brings a backgrounded Chrome to the front.
  If the new window took focus, the previously focused window was re-focused —
  even when that window only was the last one used and you were in another app,
  in which case focusing it activated Chrome. It is now re-focused only when the
  new window really holds focus (Chrome is then already the frontmost app).
  Window creations of different sessions now run one at a time, so two
  sessions starting together can no longer hand focus to each other's agent
  window instead of yours.

## [0.26.0] — 2026-10-02

### Security

- An `@eN` ref could act on an element of a DIFFERENT page (present in every
  release whose refs are backendNodeIds). After a navigation the page started
  itself — a link to another site, a form submit, a script redirect — no tool
  had wiped the ref map, and the new renderer process numbers its nodes from 1
  again, so an old ref resolved to a live node of the new page: `click`,
  `fill`, `mouse_click`, `read_text`, `get_state` and `wait_for` on it acted on
  or reported that foreign node, and answered `ok:true`. Each ref is now
  stamped with the main-frame loader id of the document it was minted in and
  refused as `bad_ref` ("issued for a different page … navigated") once the
  tab shows another document; `get_state` answers
  `{exists:false, reason:'unknown_ref'}`, an absent-wait counts the node as
  gone. `pushState` keeps the loader id, so SPA routing keeps its refs. Costs
  one `Page.getFrameTree` per ref resolve and per snapshot (no `Page.enable`;
  one per `get_state` call however many refs it checks). When the document
  cannot be confirmed — a ref minted while the browser would not say, an answer
  lost to a navigation committing, or a renderer that does not answer within
  3 s (the question is bounded, and never outlives the call's budget) — the
  answer is UNKNOWN, not "navigated": an action refuses it as `bad_ref`
  ("could not confirm … nothing was done"), an absent-wait keeps polling
  rather than report a still-visible node gone, a present-wait on a ref that
  was minted without a stamp refuses at once (it could never be confirmed, so
  waiting would only end in a retry-inviting `timeout`), and `get_state` answers
  `{exists:null, reason:'unknown'}` rather than `{exists:false}`.
- `@eN` numbering no longer restarts at `e1` on a live tab. A navigate,
  reload, history hop, viewport change or debugger detach (including the
  human's Cancel on the debugging bar) used to reset the counter, so the next
  snapshot could re-issue an id the agent still held, naming a different
  element of the same page. The map is still wiped; the counter now restarts
  only when the tab is closed. The same rebind followed a restart of the
  extension's service worker (or an extension reload), which wiped the
  in-memory counter while the page lived on: each tab's high-water mark — the
  highest id handed out, exactly — is now kept in `chrome.storage.local`,
  written before any id it covers is returned (one small write per call that
  minted ids, none otherwise), and a new worker counts on from the very next
  id, so a restart costs no ids.
  A storage failure at that seam no longer outlasts the call it hit: a refused
  write is retried by the next call (it used to leave the ids it was for with
  no persisted mark), a refused load is retried instead of memoised for the
  worker's life, and a worker that never loaded writes nothing — its snapshot
  held only the tabs it had touched and replaced the stored map whole, erasing
  every other live tab's mark for later workers too.

### Added

- `network_tail` reports `bodyOmissionReason: "unavailable"` when Chrome
  holds no body for a response: it was dropped from the capture buffer (a
  response over about 10 MB decoded is never kept — about 5 MB if it contains
  any non-Latin-1 text, which Chrome stores as UTF-16 — and older ones are
  pushed out once the tab's buffer fills; see the buffer cap below), or none
  was ever stored (typically an empty response). The entry keeps its metadata;
  re-reading cannot recover the body, and the tool description now says to
  re-fetch only a request that is safe to repeat, never a POST or a signed
  one-shot call. This is the one agent-visible change of the memory work
  below: a response past the cap used to come back as a 256 KiB prefix, now it
  comes back with no body.

### Changed

- Idle tabs give their browser memory back. A CDP session keeps what a call
  turned on for the whole attachment, and several tools turn on expensive
  things: any accessibility query (`snapshot`, `find`, `reveal`, `observe`,
  and the focus checks of `fill`, `key_type` and `send_keys`) leaves Chrome
  maintaining a full accessibility tree for the document (measured: +16–31 MB
  on a static page, up to 80 → 464 MB on a churning single-page app, and DOM
  updates up to 1.9× slower while it lives); any DOM lookup leaves the DOM
  agent streaming every mutation into the extension; and the page objects a
  call looked at stay pinned. Once a tab has had no CDP traffic for 10 s, the
  extension now releases them: the per-call object group, the DOM agent (if
  it was used), the accessibility tree (if it was built), and, while console
  capture is on, the logged arguments Chrome keeps for it. A burst of calls
  stays warm; the release happens between bursts, runs through the tab's call
  queue so it never lands inside a call, and waits at most 2 s on a hung page.
  Tabs still attached when the extension's worker restarts are swept on
  start; a tab only DevTools holds (Chrome reports it attached too) gets one
  probing command and is then left alone. A command Chrome never answers (an
  `evaluate` of a promise that never settles, a screenshot of a minimised
  window) stops holding the release back after 60 s, when the daemon has long
  given up on its call, and is forgotten then. A tab whose debugger session
  ended while it stayed open (the human's Cancel, a detach) keeps no release
  state or timer, even when a late command of the call that was running
  arrives after the detach. Tool output is unchanged.
- Page objects a call resolves (a selector or `@eN` target, the probes of
  `get_state`, `read_text`, `scroll`, `mouse_click`, `evaluate`,
  `fetch_in_page`, `screenshot`, `set_viewport`, …) now go into one object
  group that the idle release frees. Before, each lived until its page's
  context died or the debugger detached, which kept unmounted parts of a
  single-page app alive (measured: +69k DOM nodes, +40 MB). `snapshot`'s DOM
  probe and `mouse_click`'s aim probe also release their own group when the
  page throws on the first command.
- Network capture: Chrome's capture buffer is capped at 48 MB per tab and
  10 MB per response (Chrome's defaults are 200 MB and 20 MB), and at most 16
  body reads are in flight across all tabs (was 32; still 4 per tab).
- Turning console or network capture off now frees the browser-side state at
  once instead of at detach: `Network.disable`, and for the console a release
  of the logged-argument group followed by `Runtime.disable` (which alone frees
  nothing). A tab attached before a worker restart gets the same release on its
  next call. The human's own DevTools console is never cleared.
- Capture buffers (network bodies and urls, console lines, dialog messages)
  store cut strings as independent copies. A 256 KiB body prefix used to keep
  the whole multi-MiB response alive in the extension's worker, so the body
  cache limits bounded what was returned, not what was held. A long url is
  stored clipped, with its origin (which the allowlist filter reads) taken from
  the full url.

### Fixed

- `fill`, `key_type` and `send_keys` no longer hang the call on a page that
  never answers the focus check. The accessibility query runs under a deadline
  (at most 5 s, never more than the call has left) and fails closed as
  `focus_probe_failed` before anything is typed; an answer that arrives later
  types nothing, and the attempted text is redacted in the audit log as for
  any other focus refusal. The recovery hint for `focus_probe_failed` now
  covers `fill` and says when a retry can help.
- Documentation no longer claims that keep-awake leaves a background tab
  hidden and unpainted, or that attaching the debugger disables the
  back/forward cache. Keep-awake's focus emulation makes Chrome treat the tab
  as visible: it renders and runs timers unthrottled while attached, which
  is also what lets `screenshot` capture a background tab.

## [0.25.1] — 2026-10-01

### Security

- `fill` could type into a password field through a same-origin `<iframe>`
  whose document autofocuses one (present since at least 0.24.0): Chrome
  applies a frame's pending autofocus only at `Input.insertText`, so the
  check that ran before the insert saw the frame's `<body>` and passed. `fill`
  no longer asks "is wherever focus went safe?" but "is focus ON the target it
  was told to fill?", answered by the browser, and fences the insert itself:
  - a frame element is not a target. A frame whose whole document is an
    editor (contenteditable body or designMode) is filled by targeting that
    body, and only when the frame's OWN origin is on the allowlist; any other
    frame, and any frame whose document this tab cannot reach (out-of-process,
    not loaded), is refused as `wrong_element`;
  - after `focus()`, `Accessibility.queryAXTree` over the target's subtree must
    show the focused node (it sees through closed shadow roots and does not
    descend into frames), that node must hold text, and it must not be a
    password field unless `allowPassword` — otherwise `not_focusable`,
    `no_editable_focus` or `password_field`, before anything is typed;
  - during the insert, a capture listener in an isolated world on the
    target's window checks, at both `beforeinput` and `textInput`, that every
    root on the field's path (the document and each shadow root, closed ones
    included) still has it focused, and cancels the insert if not
    (`focus_moved`) — so focus moved by a page's own `beforeinput` handler, or
    between two fields inside one component, is caught.
  The page-JavaScript walk to the "deepest focused element" that the old gate
  relied on is gone, and the insertText read-back now reads exactly the field
  the browser reported, never "whatever is focused after the write" (a form
  that advanced to its CVV field had that field's length reported). All of
  these refusals redact the attempted value in the audit log, like
  `password_field`. A refusal after `focus()` can leave the field cleared.


## [0.25.0] — 2026-10-01

### Changed

- `reveal` waits between scroll steps on its container's subtree instead of
  the whole document. With 0.24.1's mutation-based settle, any churn on the
  page (a ticking clock, a progress attribute, a ticker) cost every step its
  full 1.5 s budget; the wait now drops to about 0.5–0.75 s once the list
  itself has finished rendering. Changes inside the container, text included
  (virtualisers that recycle row nodes rewrite their text), still hold the
  step. A step that reaches the end of the container waits on the whole
  document instead, because an infinite feed's next page often loads behind an
  indicator outside the list, and a scoped wait would snapshot before the rows
  land and report `stall`. If the page navigates mid-wait, or the container
  cannot be observed, the wait falls back to the whole document rather than
  going blind. `settle` itself stays document-wide. The browser test reveals a
  row in a virtualised list while a clock ticks outside it.

### Fixed

- A `fetch_in_page` on a response that never finishes (an event stream, a
  long-poll, a stalled server), or an `evaluate` awaiting a promise that never
  settles, held its tab forever: the daemon gave up at 60 s, but the call sat
  in the tab's call queue, and every later call on that tab — `close_tab`
  included — queued behind it until the tab died. Both are now bounded by
  what is left of the call's budget and fail as `fetch_timeout` /
  `evaluate_timeout`, freeing the tab; the in-page fetch also aborts itself
  (`AbortSignal.timeout`, a number the extension computed, not agent input,
  and skipped on a page whose `AbortSignal` polyfill lacks it). A call whose
  budget was already spent before the step does not send the request or code
  at all, so a POST can never land behind a reported timeout.

- One console line, dialog message or network body holding half of a
  surrogate pair — cut there by the capture's own length cap, or produced by
  the page's script — made that tab's `console_tail`, `handle_dialog` or
  `network_tail` fail as `unserialisable_result` on EVERY later read until the
  entry aged out of the ring (the signer refuses lone surrogates). The three
  caps now cut surrogate-safe and replace any lone half with U+FFFD at
  capture time (`text.ts:wellFormedCut`).

- `find` and `reveal` returned each match's `name` and `value` uncapped: a
  textarea's whole draft, or a card link named by its entire text, went into
  the result verbatim, up to 50 matches across 10 queries. They now get the
  200-character, surrogate-safe cut `snapshot compact` already applies to the
  same shape (matching still runs over the full strings). `get_state`'s
  description no longer claims its `visible` matches `wait_for`'s: it checks
  the first match, while `wait_for` weighs every one.

- `fill` with `method: 'value'` on a `<textarea>` always failed its value
  write: it called the `<input>` prototype's native setter, which throws on a
  textarea, so every such fill fell back to typing and answered
  `mode: 'insertText', fallbackFrom: 'value', tag: ''` — the shape that
  means "a framework reverted your value". It now uses the element's own
  class's setter, chosen by `instanceof` rather than the tag name (an XHTML
  page reports a lowercase `textarea`, which also broke the clear step).

- `wait_for`, `settle`, `reveal` and `find` called on their own still gave
  themselves a fresh timeout of up to 30 s, so one queued behind another call
  on the same tab could run past the daemon's 60 s and come back as
  `extension_timeout`. They now spend what is left of the call's 50 s budget
  and report `budgetLimited: true` when it cut them, as embedded waits do
  (a `settle` left too little time to fit its quiet window answers
  `reason: 'budget'` rather than calling the page busy). A
  `find` polling with `timeoutMs` no longer fails outright when a tick lands
  in a navigation (the "click submit, then find the heading" case it exists
  for): that tick is skipped and the next reads the new page, and a
  navigation on the last tick is a clear "retry on the new page" error rather
  than a raw CDP message. `scroll` in
  into-view mode no longer reports position 0,0 when the page gave no
  reading.

- `fill` by `@eN` straight after a `snapshot` refused an ordinary text field
  as `password_field`, and the error told the agent to pass
  `allowPassword=true`. The password gate read the node through
  `DOM.requestNode`, which answers nodeId 0 until something has fetched the
  DOM document, and an a11y snapshot never does; the gate then failed
  closed. It now reads the node with `DOM.describeNode` (as the keystroke
  gate already did), which needs no fetched document. The shared password
  classifier (also used by `key_type`/`send_keys`) got stricter on the way:
  any element whose `type` attribute is `password` counts, not only an
  `<input>` — a design-system `<x-pass type="password">` whose real field sits
  in a closed shadow root is refused — and every attribute is read, so a decoy
  duplicate `type` ahead of the real one cannot mask it. The real-Chrome test
  fills a field by ref from a fresh snapshot, and checks that the password
  field reached the same way, and a closed-shadow password component, are
  still refused.

- `select_option` reported `applied: 'no'` ("the page overrode it") for
  selections that had landed: a multi-select whose values were listed in a
  different order than the document holds them, or with a value listed twice.
  And choosing by `label` or `index` between options that share a value (a
  placeholder and "Other", both `''`) selected the first of them, then blamed
  the page. Single-select now applies by index, and the read-back compares
  sets. An option inside `<optgroup disabled>` is now refused like any other
  disabled option, where it used to be selected by script.

- `click` answered `ok: true` for clicks that never happened: on an SVG or
  MathML target (no `.click()` of its own, so the probe threw and its empty
  result read as success) and on a button inside `<fieldset disabled>`
  (`.disabled` is false there, yet the browser dispatches nothing). SVG/MathML
  targets now get the click event `.click()` would have fired (a
  `PointerEvent`, as Chrome's own), a control disabled by any means
  (`:disabled`) is `element_disabled`, and a click that throws in the page is
  an error. `key_type` into a focused read-only or disabled field (a date
  picker's `<input readonly>`) was likewise reported as typed; it is now
  `no_editable_focus`, with advice to drive the widget itself rather than
  "click the field first", which would only refocus the same locked field.

- A `navigate` that opened a new tab (broker-mode create-own, `newTab`, or a
  `chrome://` source) and whose page did not reach "complete" before the load
  watchdog failed with `timeout` before the tab's ownership was recorded. The
  tab stayed open in the agent window, owned by nobody: invisible to
  `list_tabs`, the popup's sweep and the reaper, and unnameable by its own
  agent, whom the `timeout` hint then told to retry, opening another. The
  ownership epoch is now minted before the load wait, and such a navigate
  succeeds with `loaded: false` and the new `tabId`; its url is the one
  requested (an uncommitted tab reports ''), and an embedded wait or observe
  says `not_loaded` rather than failing on a page that does not exist yet. An
  in-place navigate still fails with `timeout`, and the `timeout` and `no_url`
  hints now say which is which. A tab closed during its load is `tab_gone`
  at once (the load watchdog now also listens for the tab's removal, which
  also stops `reload`/`history_go` waiting out the clock on a closed tab)
  and drops the epoch minted for it. `not_loaded` is reserved for a page
  that never committed: one that rendered but kept a request hanging (so
  never reached "complete") still gets its embedded wait and observe. The 50 s
  call budget made this likelier (the watchdog can be as short as 1 s on an
  overdrawn call), so it is fixed before that ships.

- Waits now report what actually happened:
  - a navigation mid-tick (a click that submits, then `waitFor` text) no
    longer fails the wait with a raw CDP error; the tick counts as unread and
    the next one reads the new page, and an unread tick never counts as the
    text being gone;
  - an `@eN` the page destroys during a present-wait fails at once as
    `bad_ref` instead of polling out its budget and answering `timeout`
    ("longer may help");
  - a text wait matches RENDERED text only: before hydration a SPA's body is
    an empty root plus inline script state (or hidden outright), and "wait
    for 'Dashboard'" matched the JSON in that script before anything
    rendered;
  - a folded embedded-wait failure reports how long it ran, not `0`;
  - `wait_for` and `settle` report the url their last read came from, not the
    one the call started on (the result and the audit row);
  - `settle` could run out the clock on a static page and call it "never
    quiesced": when its `timeoutMs` could not fit the `stableMs` window, or
    when per-tick latency pushed the window's closing sample a few ms past
    the last poll. A window that closes inside the budget now gets its closing
    sample; an explicit timeout that cannot fit the window is `bad_args`, and a
    defaulted one is stretched to fit;
  - the `domain_not_allowed` recovery hint names the other cause: a tab that
    navigated off the allowlist DURING the call should go back, not have the
    allowlist widened for wherever it drifted.

- `reveal` and `scroll` on a container or page with `scroll-behavior: smooth`
  (Bootstrap 5 sets it on `:root`, Tailwind's `scroll-smooth` on anything)
  read the scroll position back before the browser's animation had moved it.
  `reveal` saw no movement and answered `stall` on its first step, on a list
  it never got to scroll; `scroll` reported the position it started from.
  Both probes now scroll with `behavior: 'instant'`, as `scroll`'s
  into-view mode already did, and fall back to the native setter when a
  page's own `scrollTo` throws or does not move the element. A probe that
  gives no reading at all is now an error, where it used to read as position
  zero: `scroll` answered `atBottom: true` and `reveal` answered `stall`.

- `scroll` with an embedded `waitFor` computed `atBottom` and `scrollHeight`
  before the wait. The wait is usually for the next batch of a lazy-loaded
  feed, which is exactly what makes the page taller, so a harvest loop was
  told it had reached the bottom of a feed that had just grown. The geometry
  is now re-read after the wait, provided the allowlist still covers the
  page.

- A call could run past the daemon's 60 s request timeout: `navigate`,
  `reload` and `history_go` may spend 30 s loading, and an embedded `waitFor`
  then got a fresh 30 s on top, followed by an unbounded `observe` snapshot
  (`send_keys` typing many segments on a heavy page could do the same). The
  agent received `extension_timeout` ("may still be running") for work that
  had finished, and in broker mode a tab the call had just created was never
  recorded as owned, so its agent could not name it. Every call now has a 50 s
  budget, counted from when the extension received it (time queued behind
  another call on the same tab included). An embedded wait gets only what is
  left, 5 s less when an `observe` follows, and reports `budgetLimited: true`
  with the time it actually had. An `observe` that would start after the
  budget reports `skipped: 'budget'` instead of reading. The page-load
  watchdog shrinks to what is left too, with a 1 s floor, so an overdrawn call
  fails fast with the retryable `timeout`.

- `wait_for` and every embedded `waitFor` judged a CSS selector by its FIRST
  match only. With one spinner per widget, hidden by a class as each finished,
  `absent=true` answered "gone" as soon as the first one hid while the rest
  still spun; a hidden mobile copy ahead of the visible desktop one made a
  present-wait time out. A selector is now present when any match is laid out
  and gone only when none is. The check runs as one fixed in-page probe over
  every match (the selector passed as a structured argument, only
  `{visible, total}` coming back), because asking CDP for every match would
  push most of a large document to the extension four times a second. A
  malformed selector in a standalone `wait_for` now fails as `bad_args`
  rather than a generic `error` (embedded waits keep reporting
  `invalid_selector`), and a navigation between the probe's two calls is
  ridden out instead of failing the wait. The browser test covers a hidden
  first match followed by a visible one, and a malformed selector.

- `navigate`, `reload` and `history_go` could report `timeout` after 30 s for
  a page that had loaded in milliseconds. The load watchdog read the tab first
  and subscribed to its updates second; a load that completed in between fired
  its one "complete" event to nobody. It now subscribes before reading. Found
  as a 50 % failure rate of the real-Chrome test after an unrelated fixture
  change shifted the timing.

## [0.24.1] — 2026-09-30

### Fixed

- `settle` now observes child, text and attribute mutations in the top-level
  document instead of comparing element counts and HTML lengths. Equal-length
  edits and changes reverted between polls restart the quiet window, so a live
  page no longer reports ready merely because its size stayed constant. This
  also applies to the waits between `reveal` scroll steps. No page text or
  attribute values are read by this observer. Observers disconnect on success,
  timeout or failure, with a fallback expiry if the extension worker disappears.
  A navigation during the wait (`click` on a submit button, then `settle`)
  still continues on the new page: the lost tick restarts the quiet window and
  a fresh observer is installed after the next allowlist check. A
  page whose own script breaks observer creation reads as unsettled rather than
  being sampled through the thrown exception. Trade-off: a page with perpetual
  small DOM churn (a ticking clock, a progress attribute) no longer settles
  where the old size signal missed the churn, and each `reveal` step on such a
  page spends its full per-step settle budget (1.5 s). The MCP browser test
  covers equal-length text/attribute edits, changes reverted between polls, a
  quiet page afterwards, and a navigation mid-wait.

- The isolated browser-test page now installs the capture-settings listener,
  so disabling capture clears that page's buffers as it does in the production
  worker. Browser tests disable background throttling for deterministic fixture
  updates and include tab state and Chrome diagnostics when setup fails.

## [0.24.0] — 2026-09-18

### Added

- `npm run test:e2e` adds the full MCP stdio → daemon → HMAC WebSocket → Chrome
  route to the browser test, using an isolated daemon and test secret. Covers
  tool discovery, authentication, form actions, allowlist/password refusals and
  audit redaction.

- Accessible popup section navigation: labelled tabs and panels, selected
  states, one Tab stop, ArrowLeft/ArrowRight cycling and Home/End navigation,
  with visible keyboard focus. Long session names wrap within the popup.
  The browser smoke test verifies focus, selection, hidden panels and overflow.

- Agent tabs are grouped by their creating session in the popup, with active,
  finished, and human-viewed states. A separate **Close finished sessions’ tabs**
  action preserves active sessions and tabs the human viewed. Cleanup rechecks
  ownership epochs and human interest before each removal; partial failures
  and skipped tabs are reported separately instead of counting every candidate
  as closed. The browser smoke test exercises this flow through the real popup.

- A real-browser capture smoke test (`CHROME_BIN=... npm run test:browser` in
  `extension/`, Node 22+). Uses an isolated temporary Chromium profile and a
  localhost fixture to verify console/network capture, opt-out, re-enable,
  and debugger detach/re-attach.

### Changed

- Network capture now bounds retained body payloads across tabs: 10 MiB per
  tab and 40 MiB total, measured in the same wire bytes as the existing
  per-result budget and derived from it (a tab retains at most what one
  `network_tail` result can carry, so the budget stays the one authority on
  body size and the cache is purely the cross-tab memory bound). It prefers
  newer responses within the same tab and never evicts another tab's bodies.
  Metadata survives with `bodyOmissionReason: "cache_limit"` and a truncated
  result. Cleanup and ring eviction release capacity; late reads cannot
  repopulate evicted entries.

- Switching console or network capture off now clears all capture buffers
  immediately, including idle tabs and pending body reads. Enabling still
  starts capture on the next tool call.
- Network capture limits body reads *in flight* to 4 per tab and 32 globally,
  including reads still pending from previous attachments. Reads past that wait
  in a per-tab FIFO (bounded by the ring size) and drain as slots free up, so a
  dashboard's burst of simultaneous widget requests still yields every body.
  Only an overflowing queue answers `bodyOmitted: true`,
  `bodyOmissionReason: "capture_busy"` and marks the tool result `truncated`.
  `bodyPending: true` distinguishes a queued or unfinished read from an omitted
  body. Entries stay in response-completion order even when body reads finish
  out of order; returned snapshots stay fixed.

### Fixed

- MCP tool failures now set `isError: true` through the SDK's error handling.
  Previously a domain/password refusal or disconnected extension returned
  ordinary successful text content. Stable error codes, recovery hints and
  structured details are preserved; successful page text beginning with
  "Error" remains a successful result. `sallyport-daemon exec` keys its exit
  code (5 = tool error) off that same flag, carried back from the broker,
  instead of guessing from whether the text starts with "Error".

- The popup's agent-tab cleanup no longer reports a tab that had already been
  closed (by you, or by the tab reaper) as "could not be closed"; it counts as
  skipped, like any other candidate whose state changed under the sweep.

- Explicit debugger detach now clears refs, capture buffers, dialog state and
  tracked viewport scale. Chrome does not emit `onDetach` for the extension's
  own detach call; relying on that event left stale state across re-attachment.

- Console and network capture now ignore events for tabs without an active
  capture. Late network body reads cannot repopulate cleared buffers after
  detach or contaminate a subsequent attachment. Failed capture setup clears
  partial data, and a late failure from an old attachment cannot reset a newer
  capture. Regression tests cover opt-in, cleanup, setup failure, and re-attach.

## [0.23.0] — 2026-09-01

### Added

- **A ceiling on how many tabs the agents may leave lying around**
  (`maxAgentTabs`, popup → Settings, default 20; 0 turns it off). Running this
  for real, the loudest thing wrong with it was mundane: nothing ever bounded
  the number of agent tabs. In broker mode a `navigate` with no `tabId` CREATES
  a tab, so an agent working through twenty pages leaves twenty of them; a
  finished session hands its tabs back rather than closing them (deliberately —
  they are usually the result you wanted to see); and no later session can even
  name them, because tabs are owner-scoped. After a day the human has a browser
  full of tabs nobody will ever touch again.

  So the create path now reaps before it creates. The policy
  (`ownership.ts:planEviction`, pure and unit-tested) is written to never be the
  thing that loses work:

  - a tab the HUMAN engaged with is never a candidate, at any pressure — the
    browser tells us which those are (activated in a window they had in front of
    them, or dragged into one of their own windows), and the mark is one-way;
  - a live OTHER session's tabs are never candidates: this runs on someone
    else's create, and evicting them would break an agent mid-task;
  - orphans go first — a tab whose session has exited can never be named again
    — and only then the creating session's own least-recently-used tabs, which
    is the one case where the loser is the caller itself;
  - it frees exactly enough room to land at the cap, never more — and of tabs
    that are still in play it retires at most ONE per create. The cap is global
    while a session only controls its own tabs, so with several agents running
    the excess can be far larger than anything this caller caused; taking all of
    it would make a session that opens one more page destroy its whole working
    set to satisfy a number two other sessions filled up. One per create is
    self-correcting: a single session settles exactly at the cap, and a browser
    already over it stops growing rather than collapsing.

  The focused-window condition is what makes the "human looked at it" signal
  usable rather than noise: `screenshot` makes an agent tab active INSIDE its
  own unfocused window (that is why it costs no focus) and fires the very same
  event, so without the check an agent would immortalise its own tabs by
  screenshotting them. A focus event on a window we created a moment ago is
  discounted too — `windows.create({focused:false})` is a request rather than a
  guarantee, and the flash before we restore the human's window would otherwise
  read as interest.

  An evicted tab leaves the daemon's registry stale, which is an already-handled
  case: the next call naming it fails `confirmEpoch` with `tab_gone`, whose
  recovery hint is "open a fresh one". Bounded and best-effort throughout —
  `chrome.tabs.remove` resolves only once the tab is GONE, and a page with a
  `beforeunload` handler can hold that open indefinitely, so a doomed tab that
  will not die costs one extra tab rather than hanging the agent's navigate
  behind it.

- **The popup says which agent tabs are dead.** "Agent tabs" now marks the ones
  whose session has ended (`— session ended`). "Which of these is still in use"
  is the only question a human sweeping that list actually has, and the list
  could not answer it.

### Fixed

- **`upload` reported the paths it SENT, not the files the input took.**
  `DOM.setFileInputFiles` dispatches `input` and `change`, which is the point —
  the page reacts as if a human had picked the file. It also means the page's
  own handler gets to reject it (wrong type, too large, over a quota) and clear
  the input in the same tick, and the result still came back `ok:true` with the
  file listed. The agent then submitted a form with nothing attached, which
  fails somewhere else entirely, several steps later.

  It now reads the element back and reports what it HOLDS (`accepted`) with an
  `applied` verdict — `yes`, `no` (the page took something else, or nothing), or
  `unclear` (the input was replaced right after the write, so nothing is
  claimed). Names only, never content: the agent supplied the paths, so nothing
  new is disclosed. Synchronous, for the reason `fill` and `select_option` give
  — rAF and timers are throttled in a background tab, so waiting for a later
  reading would hang a driven tab in an unfocused agent window.

- **`upload` half-attached to a single-file input.** Several paths against an
  `<input type=file>` with no `multiple` attribute now fail with `bad_args`
  naming the count, instead of sending them all and reporting success for
  whatever the browser decided to keep. The same refusal, for the same reason,
  as `select_option`'s `not_multiple`.

- **The download sandbox silently overwrote whatever was already there.** Every
  write went through `Path.write_bytes`, so a second `save_to_file`,
  `print_to_pdf` or `fetch_in_page(saveAs)` under a name already taken replaced
  the earlier artefact — and both calls reported success. Agents reuse names
  (`report.pdf`, `page.html`, `data.json`) the way anyone does, so a five-page
  sweep could leave one file, with no error anywhere and nothing in the result
  hinting that four others had existed.

  Nothing is overwritten now: the writer creates the file EXCLUSIVELY and, when
  the name is taken, moves on to `report-1.pdf`, `report-2.pdf` and so on. That
  also settles the check-then-write race for free — two clients racing the same
  name cannot both win it, which a stat-then-write would not have guaranteed.
  The result reports the name actually written, plus `renamedFrom` when it
  differs, in the same shape and for the same reason as `navigate`'s
  `redirectedFrom`: an agent holding the requested string needs to learn it is
  not the name to look for. The note is produced by the writer rather than its
  three callers — one of them would eventually forget, and forgetting is exactly
  the failure being fixed.

  The trade is deliberate: a caller that MEANT to replace a file now gets a
  second one. In a download directory a human sweeps that is cheap, while a
  destroyed artefact is not, and the numbered-variant behaviour is what a
  browser's own downloads do — which is the mental model this directory already
  borrows. A name whose 200 numbered variants are all taken fails loudly rather
  than inventing a 201st.

- **`read_text` was the one reading tool still silent about frames.** `snapshot`
  learned to report them, but the tool an agent reaches for FIRST did not: on a
  checkout, an SSO step or an embedded dashboard it returned the shell's text —
  or `text: ''` — with no reason given, and an empty string is the least
  informative answer the tool can produce. A whole-page read now carries the
  same `frames` list (origins only, for the reasons the snapshot change gives),
  including on both empty-read paths, where the silence was worst. A `ref` read
  is left alone: it is explicitly about one node.

  The frame lookup moved into its own leaf module (`tools/frames.ts`) so
  `snapshot.ts` and `dom.ts` can share it without the graph growing an edge
  between them — `imports.test.ts` keeps that honest.

- **`mouse_click`/`hover` told the agent to do the thing they had just done.**
  When the aimed point lands outside the viewport they refuse, because the
  browser discards an event aimed off-screen — and the refusal said "scroll it
  into view (scroll/reveal) and retry". But `findClickPoint` already scrolls the
  element into view (instantly, so the rect it measures is the post-scroll one)
  before measuring anything. So the one case this fires in is the case where
  scrolling did NOT help, and the advice was a loop: scroll, retry, same
  refusal, scroll again.

  The message now says what is actually true — the element was scrolled to and
  still measures outside — and names the situations that produce it: positioned
  or transformed off-canvas, or inside a region clipped by `overflow:hidden` (a
  closed drawer, an off-screen menu panel), or a virtualised container that has
  to be paged. Those want a different action: open whatever reveals it, or
  `reveal`, never another `scroll`. The `not_visible` recovery hint in the error
  taxonomy carried the same wrong advice and now matches.

- **`key_type` reported success for text that went nowhere.** It inserts into
  whatever holds focus, and when nothing editable does — the state right after
  a navigate, or after clicking something that is not a field — focus sits on
  `<body>`. Which is not an `<input type=password>`, so the keystroke gate waved
  it through, `Input.insertText` landed nowhere, and the tool answered
  `ok:true, length:N`. The agent believed it had typed and found out several
  steps later, if at all.

  The gate now also asks whether the focused node can hold text at all, and
  refuses with `no_editable_focus` naming what IS focused — because the fix is a
  click (or `fill`, which focuses the field itself), not a retry. The
  classification is aligned with what `insertText` can actually do rather than
  with "the element looks interactive": a `<div tabindex=0>` listening for
  keydown receives nothing from an insert, since no key events are dispatched,
  so refusing it is correct rather than cautious. It leans the other way on
  genuinely unusual fields — an unrecognised `<input type>` is allowed to try,
  because refusing a call that would have worked is the worse error.

  `send_keys` is deliberately NOT held to the same rule: Escape, arrow
  navigation and a site's own single-key shortcuts are all meaningful with
  nothing editable focused. And the check now runs even under
  `allowPassword=true`, which used to skip the whole walk — the silent no-op it
  hides is the same either way.

- **`select_option` reported the option it MEANT to select, not the one the
  element ended up holding.** It set the value, fired `input` + `change`, and
  then built its `selected` answer out of the plan — the option list it had read
  before the write. So a page that resets the value in its own `change` handler,
  a `<select>` whose value setter is intercepted, or one the handler replaces
  outright all came back as `ok:true` naming the option you asked for, while the
  page showed the old one. That is the silent-wrong-answer shape `fill`'s
  readback was built to kill, in the tool where the page is most likely to have
  opinions about what you picked.

  It now reads the element back after the events and reports what it actually
  holds, plus `applied`: `'yes'` (it holds the plan), `'no'` (it holds something
  else — `selected` says what, so the agent can re-check its assumption instead
  of retrying blindly) or `'unclear'` (the node was detached right after the
  write, so nothing is claimed and the request is echoed).

  Synchronous, deliberately. A `requestAnimationFrame` or a timer would also
  catch a framework that reverts a tick later, but rAF does not fire in a
  background tab and timers are throttled there — so a driven tab sitting in an
  unfocused agent window would hang instead of answering. An async revert
  therefore surfaces on the agent's next read, which the tool description now
  says outright; it is the same limit `fill`'s readback has.

- **A tab the PAGE opened belonged to nobody.** A `target="_blank"` link, a
  `window.open`, an OAuth popup — the browser makes that tab, not the extension,
  so it carried no ownership epoch, and everything downstream treated it as a
  stranger. Owner-scoped `list_tabs` filtered it out at both layers, the daemon
  answered `tab_not_owned` for it, the popup's "Agent tabs" sweep never listed
  it and the tab reaper never counted it. The agent was left looking at a result
  it could not follow up on, and the human got a tab that nothing in the system
  tracked — the accumulation the reaper was built to bound, arriving by the one
  door it does not watch.

  Such a tab is now ADOPTED for the session that owns the opener and reported
  back as `openedTabs: [{tabId}]` on the call that triggered it, which is the
  same route `navigate`'s own create takes into the daemon's registry — nothing
  new is trusted. The reasoning that makes it safe is about where the ids come
  from rather than which tool reported them: the extension adopts only when the
  OPENER is one of its own agent tabs, and that call had already passed
  `ensure_owns` on the opener. So the only ownership this can grant is of a tab
  spawned by a tab the client already owned.

  Reported centrally in `runTool` rather than per tool: a click is the usual
  cause, but a keypress, a select, or a script the page runs on any interaction
  can do it too, and a list of "tools that might open a tab" would have been
  wrong the day it was written. It is read after the tool returns, so an
  embedded `waitFor` has already given the page its time to open one. The epoch
  is stripped before the agent sees the list — the tab ID is the point, and
  without it the agent knows a tab opened but cannot name it.

- **A page whose content lives in an iframe read as an empty shell, with
  nothing saying why.** Both walks stop at a frame boundary — the document
  behind it is a separate one, and for a cross-origin frame a separate process —
  and both then erased the evidence: the DOM walk had `IFRAME` in its skip list,
  and the a11y builder pruned the frame host as an empty leaf (no name, no
  children, not actionable). So on a checkout, an SSO step, an embedded
  dashboard or a CMS editor the agent got a snapshot with nothing to click and
  no stated reason, and went looking for a bug in its own selectors.

  Frames are now visible in three places, each best-effort and independent: the
  DOM walk emits an `iframe` leaf named by the `src` (no ref — nothing here can
  act on it); the a11y builder keeps a frame host even when it is otherwise
  empty; and `snapshot` reports the page's child-frame **origins** in `frames`.
  Origins, not urls: a frame's current location routinely carries a token or an
  account identifier (an OAuth step lands on one), and the parent document —
  which the caller may already read in full — can only see the `src` it set, not
  where the frame navigated itself. The `src` still rides along in the DOM
  walk's leaf, where it is exactly the parent's own attribute and no more.

  The tool description now says what cannot be reached and what to do instead
  (open the frame URL in its own tab, allowlisted in its own right). Reaching
  INTO frames is a bigger change — refs would have to carry a frame identity and
  every resolve would have to target the right session, the way `focus.ts`
  already does for the password gate — and is deliberately not attempted here.
  `Page.getFrameTree` is one browser-side call per explicit `snapshot`, never
  inside `buildSnapshotTree`, which `find` and `reveal` run in a loop.

- **`snapshot`'s primary path had no size bound at all — and an oversize result
  does not fail one call, it drops the shared browser connection.** The DOM
  fallback has been bounded since it was written (400 elements, 2000 nodes, 200
  chars per name — "keep the probe's output well under the 16 MiB frame cap even
  on pathological pages"). The a11y walk, which runs on nearly every snapshot,
  emitted whatever `Accessibility.getFullAXTree` returned. On a long feed, a big
  table or a docs page that is tens of thousands of nodes with paragraph-sized
  names.

  The cheap half of the damage is the agent's context: an unbounded tree is
  `read_text` with no `maxChars`, and `read_text` caps at 20k for exactly this
  reason. The expensive half is that past 16 MiB the `tool_result` frame is
  refused by the daemon with a 1009 close — which does not fail the call, it
  drops the SINGLE shared extension client (invariant #8) and takes every
  concurrent session's in-flight work with it.

  `snapshot` and the `observe` folded into an action now emit under the same
  caps as the DOM walk, setting `truncated: true` (a flag both shapes already
  carried) when nodes or elements are dropped — a trimmed name does not raise
  it, because the DOM walk has always cut names silently with the ellipsis as
  the signal, and flagging that would fire on nearly every snapshot. The caps apply to what is EMITTED, never to what is
  walked: `find` and `reveal` match over the whole tree and return at most
  `limit` matches, so bounding the walk would have made a target past the cap
  unfindable — a real regression for the long lists `reveal` exists to serve.
  Strings are cut off a surrogate pair, because a lone half does not fail one
  name, it discards the whole result as `unserialisable_result`.

- **The extension now refuses to SEND a frame the daemon would refuse.** The
  per-tool caps (screenshot, print_to_pdf, fetch_in_page, and now snapshot) each
  guard one known payload; nothing guarded the wire itself, so any tool finding
  a new way to be enormous still cost everyone the shared connection. An
  outgoing `tool_result` over 15 MiB is now degraded — before it reaches the
  socket — to a signed `result_too_large` error naming the knobs that make it
  smaller, exactly as an unsignable result already degraded to
  `unserialisable_result`. The daemon is answered either way, so no caller waits
  out its 60 s timeout. The size test is exact only when it has to be: UTF-8
  never spends more than three bytes per UTF-16 code unit, so a short-enough
  string skips the encode that would otherwise copy megabytes on every result.

### Security

- **The long-running loops now re-check the allowlist on every tick, not once at
  entry.** `find` already did, with the reasoning written next to it: a poll can
  run for thirty seconds, the page is free to navigate under it, and one entry
  check would otherwise license reading whatever the tab drifted onto
  (invariant #3). The other three loops never got the same treatment —
  `wait_for` and every embedded `waitFor` (eleven tools), `settle`, and
  `reveal`.

  `reveal` was the sharp one: it scrolls and re-snapshots up to forty times and
  RETURNS what it reads — roles and names out of each pass — so a page that
  moved mid-scroll had its content read and reported under a check made forty
  scrolls earlier. The waits leak less (a boolean per tick), but the drift is
  routine rather than exotic: the click a `waitFor` follows is often the thing
  that takes the tab off-site, and an SSO bounce or a consent wall mid-wait is
  ordinary.

  All four now share one helper (`gates.ts:ensureStillAllowed`) so they cannot
  drift apart again. A page that leaves the allowlist mid-loop stops the loop
  with `domain_not_allowed`; for an embedded `waitFor` that folds into
  `wait.reason` as a new named value rather than the generic `error`, because
  "the tab is somewhere it should not be" is a different instruction to the
  agent than "not true yet". A vanished tab now answers `tab_gone` there too,
  instead of a raw CDP error. It costs one `chrome.tabs.get` plus one allowlist
  read per tick — the price `find` has always paid.

- **`reveal` reports the url it actually read.** It returned the url the call
  STARTED on, which after forty scrolls and up to thirty seconds could describe
  a page it had left — and wrote that stale url into the audit row. `find`
  already reported what it read.

### Changed

- **`_release_tabs` no longer releases a session's tabs one at a time.** Each
  tab costs a bounded-but-real wait — `detach` alone gives the renderer up to
  two seconds to answer the viewport-emulation clear — so serially, a session
  with forty tabs could outrun the daemon's 60 s request timeout. The session
  that opened the most tabs was therefore exactly the one whose release got
  dropped, and every one of its tabs kept its debugger session, its disabled
  bfcache and its focus emulation. Now released in bounded parallel batches
  (8 at a time — these are CDP round-trips to one browser, not free).

- **A handed-back tab is now marked an orphan** rather than just keeping its
  epoch. Same visible behaviour (it stays open, it stays in the popup's sweep),
  but the fact that its session has exited is now recorded — which is what lets
  the reaper take it first and the popup say so. Not a close: the human may
  still want it, and if they so much as look at it, it stops being a candidate
  for good.

- **`navigate` and `close_tab` now tell the model to clean up after itself.**
  `navigate` says to pass back the `tabId` it was given when continuing on the
  same page instead of opening another tab for every step, and that the tab
  ceiling exists; `close_tab` says to call it as soon as a tab is done with,
  because what an agent leaves open is what a human has to sweep up. The tool
  descriptions are the only instructions the model reliably reads.

- **Dropped the `activeTab` permission.** It grants temporary host access to
  the tab the user just acted on, and the extension already holds
  `<all_urls>` host permissions plus `tabs` — so it never granted anything
  that wasn't already granted, and the context-menu handler reads
  `info.pageUrl`/`info.linkUrl` (which come with the menu event) rather than
  leaning on it. A permission that buys nothing is pure surface: it widens
  what the install prompt claims and what a reader has to reason about.

## [0.22.0] — 2026-08-12

### Added

- **`observe` — an optional post-action look at the page**, on the eleven tools
  that already carry the embedded `waitFor`. Every action tool used to end
  blind: `navigate`/`reload`/`history_go` invalidate every `@eN` you hold, so a
  follow-up `snapshot` was structural rather than a choice, and a `click`
  returns a tag and a hundred characters of text. Each of those follow-ups is a
  whole model turn — seconds of latency plus a full context re-read. `observe`
  folds it into the action's own result: `{snapshot: 'compact'|'tree',
  text: true, maxChars}` → `observed:{source, elements|tree, text?}`.

  Same discipline as `waitFor`: opt-in, additive, and unable to fail the action
  it follows — an observation that blows up comes back as `observed.error`,
  because the click already happened and calling it a failure would be a lie.
  Runs after the wait, so it describes the page once it has settled.

  It re-checks the allowlist against the page it is about to read rather than
  leaning on the gate the tool already ran. That is load-bearing exactly once:
  `navigate` gates the URL it was *asked* for, and the page can redirect
  somewhere else. Without `observe`, that redirect is caught on the agent's next
  call, since every tool gates the tab's *current* url — observing inside the
  navigate would have been the one path that read a page the allowlist never
  approved. A refusal comes back as `observed.skipped`, and nothing is read.

- **The DOM-path snapshot mints refs in parallel.** One `DOM.describeNode` per
  interactive element, issued one at a time, meant hundreds of serial CDP
  round-trips per snapshot — and `reveal` repeats the whole walk once per scroll
  step, so it could spend its entire budget minting refs it never returns. They
  now go out in bounded batches. Numbering is unchanged by construction: the
  describes may complete in any order, but `@eN` is assigned afterwards walking
  the document-ordered list. (This is safe where the same trick was not for
  `get_state`: `DOM.getDocument` discards every nodeId handed out so far,
  `describeNode` invalidates nothing and we read only the browser-owned
  `backendNodeId`.)
- **The tool catalogue is ~7 KB smaller.** The shared `waitFor` and `observe`
  schema descriptions ride on eleven tools each, so a sentence of rationale
  there costs eleven times over; that and `set_viewport`'s design story moved
  into the repo docs, where they were already written. What stays is the
  contract the model reads: every gate, bound, result field and behavioural
  warning. (The first pass at this did drop three of `set_viewport`'s — when to
  call it relative to navigating, how long the override lasts, and that
  `touch:true` does not turn clicks into taps — and they are back. A sentence
  that changes what the agent *does* is not rationale, however much it reads
  like it.)
- **`find` takes a batch of predicates and an optional wait.** Locating several
  controls is one intention — "the composer, the send button, the row I am
  replying to" — that cost three model turns *and* three full accessibility-tree
  walks for the same answer. `queries: [{role, name, …}]` (up to 10) answers
  from one call and one walk. The matcher is pure and extension-side, so the
  extra predicates cost microseconds and not one extra CDP command.
  `timeoutMs` polls until every query has matched, for the "it has not rendered
  yet" case where there is no selector to `wait_for` — at 500 ms a tick, because
  each one is a whole tree rather than `wait_for`'s three cheap CDP calls.

### Changed

- Three extractions to keep the tool graph acyclic, all forced by `observe`
  needing to build a snapshot while being imported by the action tools:
  `resolveSelectorOrRef` into `resolve.ts`, the page-text cutting into
  `text.ts`, and `resolveTab`/`getTabOrGone` into `tab-resolve.ts`. The same
  reason `poll.ts` exists. `read_text`'s ref branch now uses the shared resolver
  rather than its own copy, and a test walks the import graph and fails on a
  cycle — the previous three fixes were comments claiming the graph was fine,
  and one of them was wrong for a while.

### Fixed

- **`mouse_click`/`hover` refuse an aim point outside the viewport.** `visible`
  is width>0 && height>0 — *size*, not position — so an element scrolled out of
  view, translated off-canvas or clipped by an overflow container passed it
  while the browser silently discarded the dispatched event, and the tool
  reported `ok:true` for a click that never happened. Coordinate mode has been
  guarded for exactly this reason all along; selector mode was not. The check
  fails open when the viewport cannot be measured. The aim probe's
  `scrollIntoView` is now explicitly instant, so the rect it measures is the
  settled one — on a page with `scroll-behavior: smooth` it was reading the
  position the element was about to leave, which mis-aimed the dispatch too.
- **`observe` cut page text with a raw slice**, so an emoji at the cap left a
  lone surrogate — which the signer refuses, discarding the **entire** tool
  result. That broke the one promise `observe` makes: the agent would be told an
  action that *did* happen had failed (and would retry it — a double submit),
  and in broker mode the discarded body carried the `epoch` of a tab the call
  had just created, leaving it permanently unowned and unclosable. It now shares
  `read_text`'s surrogate-safe cut. The DOM walker's own name cap had the same
  edge and is fixed with it.
- **`mouse_click`/`hover` returned a `hitTargetRef` that the observation in the
  same response had already invalidated.** The overlay ref is now minted after
  the observation, in the ref space the result actually ships.
- **`observe` reported a partial element list as complete** — it dropped the
  snapshot walker's `truncated` flag and reused that name for text truncation.
  The two are now separate (`snapshotTruncated` vs `truncated` + `nextOffset`).
- **`find`'s poll re-checks the allowlist on every tick** and reports the URL it
  actually read. A poll may run for 30 s, and one check at entry would let the
  walk read whatever the tab drifted onto — the same hole `observe` had, in the
  one other place that reads the page repeatedly under a single gate.
- `find` refuses `queries` together with a top-level predicate instead of
  inheriting `limit` while silently dropping `role`/`name`/`value`.
- `observed.skipped` distinguishes `domain_not_allowed` from `tab_gone` instead
  of collapsing an unrelated failure into the gate's answer.
- **`scroll(selector)` reported the position it was leaving, not the one it
  reached**, on any page with `scroll-behavior: smooth` — its probe read
  `scrollX`/`scrollY` immediately after an animated `scrollIntoView`. The scroll
  is now explicitly instant, so the reported offset is the settled one. (Same
  edge as the aim probe above, same one-word fix.)
- **`not_visible`'s recovery hint now names the scrolled-away case first.** It
  only ever said "wait_for until it renders", which can never resolve an element
  that is rendered and simply outside the viewport — the failure the check above
  newly reports.

## [0.21.0] — 2026-08-12

### Added

- **`fetch_in_page` takes `saveAs`**, writing the response body straight into
  the download sandbox instead of returning it. The tool exists to pull assets
  out of a logged-in page, and those are routinely images or archives: base64
  inflates them by a third and every byte then sat in the model's context,
  re-read on every later turn, for a payload it cannot look at anyway. The
  result becomes `{status, contentType, mode, path, size, filename}`. It also
  replaces the `fetch_in_page` → `save_to_file` pair with one call. Same
  sandbox guards as `save_to_file` (invariant #10), refused **before** the
  browser round-trip when the name is unusable — there is no point downloading
  five megabytes only to decline to write them. It defaults `returnAs` to
  `base64`, because a body destined for a file must not go through the text
  path: that UTF-8-decodes the bytes and replaces every invalid sequence with
  U+FFFD, silently and irreversibly.
- **`read_text` takes `offset` and reports `nextOffset`.** The cut was always
  reported but never resumable: reading past character 20 000 meant re-reading
  from zero with a bigger cap, paying for the same characters twice and leaving
  both copies in the context. `maxChars` now also has a ceiling (200 000), so
  one call can no longer put an unbounded page in the window permanently.

### Fixed

- **`fill(method:'insertText')` reports whether the text actually landed.**
  `method:'value'` was already hardened against silently no-opping, and its
  remedy is to fall through to `insertText` — which verified nothing at all, so
  a `maxlength`, an input mask or an editor swallowing the composition gave the
  same false `ok:true`. Both insertText paths now read back and report
  `applied` plus `len` (the field's length after the write, **never** its
  contents); skipped when `allowPassword` is set, i.e. on the only nodes where
  a length could describe a credential.
- **`fetch_in_page` now has a payload ceiling** (`fetch_too_large`). It was the
  one bulk-payload tool without one, and an oversize result does not fail the
  call — it trips the daemon's frame cap, which 1009-closes the **shared**
  extension leg and takes every concurrent session's in-flight call with it.
  `not_connected` is retryable, so a well-behaved agent would then reconnect and
  do it again. `print_to_pdf` and `screenshot` already self-policed; this is the
  third. The authoritative check is **extension-side** and measures the
  *serialised* size — canonical JSON escapes a control character to six bytes,
  so a text body well under any decoded-byte ceiling can still blow the frame —
  with a cheap in-page check kept only as an early-out, because nothing
  load-bearing may rest on a number the page reports. `saveAs` does not raise the
  ceiling: the bytes still cross the bridge before the daemon writes them, and
  the error says so.
- **The password gate follows focus into a same-origin frame.** `fill` gates the
  resolved node, then re-gates the node `Input.insertText` will actually reach —
  but that walk only descended shadow roots. `fill(selector='iframe.login')`
  resolves to the frame *element*, which is not a password field, so the gate
  passed; `focus()` then moved into the frame and the write landed on whatever
  was focused there, which can be an `<input type=password>` the gate never
  inspected. The walk now steps through same-origin frames too (a cross-origin
  one stops at the frame, which is the honest answer) and re-gates the leaf.
- **`fill`'s read-back asks both plausible write targets.** Reading only the
  resolved node misses a `delegatesFocus` shadow host; reading only the focused
  leaf misses a field inside a frame, where the main document's `activeElement`
  is the frame element and a perfectly successful fill reads as "nothing
  landed". It now reads the node and the true focused leaf and reports the
  answer that found the text. `applied` is `yes`/`no`/`unclear`, where `unclear`
  means unverified rather than failed: `len` below what was sent means
  characters were dropped, `len` at or above it means the field most likely
  reformatted the input in place — an input mask, where the fill did work.
- **`read_text` no longer cuts through a surrogate pair.** JS string indices are
  UTF-16 code units, so a slice landing inside an emoji left a lone surrogate —
  which the wire protocol refuses to sign, failing the entire read as
  `unserialisable_result`. On a chat SPA, the exact thing this tool is for, that
  is not a rare boundary.

## [0.20.0] — 2026-08-12

### Build

- The build backend is pinned to `hatchling<1.32`: 1.32 stamps wheels
  `Metadata-Version: 2.5`, which the twine inside the SHA-pinned publish action
  rejects at upload time — after the tag and GitHub Release already exist. The
  workflow's own `twine check` does not catch it, because it installs the newest
  twine, which accepts 2.5. 2.4 is all this project needs.

An efficiency pass on what it costs an agent to drive the bridge. Three costs,
in order of what they actually cost: a round-trip (a whole model turn — seconds
of latency plus a full context re-read), a token in a tool result (re-read on
every later turn of the task), and wall-clock inside one call. Nothing here
touches a security invariant; several items make a silent wrong answer into a
loud, branchable one, which is the same saving by another route.

### Added

- **`get_state` accepts up to 10 selectors at once.** Verifying an action is
  rarely one assertion — "the dialog is gone AND the row appeared AND Save is
  enabled" is three, and one selector per call meant three model turns to check
  one click. With an array the answer is `{elements:[{selector, …}]}` in the
  order asked. The single-selector form answers exactly as before. The probes
  run sequentially over one shared document handle: what the batch buys is the
  MCP call it replaces, and interleaving CDP commands against one tab is what
  the per-tab serialisation exists to prevent.
- **Embedded `waitFor` on `reload`, `scroll`, `key_type` and `send_keys`**, the
  four action tools that lacked it. `send_keys 'Enter'` is the submit of most
  search and login flows, and `reload`'s own contract says the previous
  snapshot's refs are dead — so both were *guaranteed* to be followed by a
  `wait_for`. `scroll` + `waitFor` halves a lazy-load harvest loop.
- **`redirectedFrom`** on `navigate` and `reload` when the tab did not end up
  where it was sent.

### Changed

- **`navigate` and `reload` report the URL the tab ACTUALLY landed on**, not the
  one they were asked for. An SSO bounce, a consent wall, a shortener or an
  expired session was previously invisible until some later call surprised the
  agent — and the wrong URL went into the audit row too.
- **Large tool results serialise compactly** (past ~4 KB), which measured 40–45 %
  fewer tokens on a realistic snapshot tree for byte-identical content. It is a
  threshold rather than a blanket switch because the two costs point opposite
  ways at different sizes: on a small result the saving is a rounding error
  while a misread costs a whole round-trip. `sallyport-daemon exec` re-indents
  on the way out, so the CLI is unaffected.
- **`key_type` and `send_keys` now say what they target.** Both type into
  whatever currently has focus and take no selector; the descriptions said
  neither, so they were picked for named-field writes that `fill` should own —
  a wrong-tool call that ends in a `focus_probe_failed` reading like an internal
  bug.
- **`settle` no longer costs a guaranteed extra poll tick.** Its stability
  window is backdated to the earlier of the two equal readings, since their
  being equal is what proves the DOM held still *across* that interval. An
  already-static page proved a 500 ms window by t=500 but was only told so at
  t=750 — paid again on every one of `reveal`'s up-to-40 scroll steps. Two
  genuinely equal readings are still required.

### Fixed

- **`@eN` refs are monotonic per tab.** `snapshot` → `find` → `click @e5` used
  to silently rebind: the second walk restarted numbering at `e1`, so the ref
  still resolved — to a *different* element, in the human's own logged-in
  profile, reported as success. Ids now keep counting, so a stale ref MISSES and
  fails as `bad_ref`, whose recovery hint already says "re-snapshot". Numbering
  still restarts on a real navigation, and a snapshot's own discarded internal
  passes cost no ids.
- **A destroyed `@eN` fails as `bad_ref`, malformed CSS as `bad_args`.** Both
  used to escape as the raw CDP rejection, i.e. code `error`, whose hint says
  "if it recurs identically, treat it as non-retryable" — the exact opposite of
  what a stale ref needs. The selector message names `:has-text()`, `:contains()`
  and `text=` as Playwright syntax and points at `find`.
- **`wait_for` on a ref whose node is gone fails immediately** instead of
  burning the whole timeout (up to 30 s) and then blaming `reason:'timeout'`,
  which tells the agent to wait longer. `absent:true` is untouched — there a
  destroyed node is precisely the condition being waited for.
- **`click` refuses a disabled or detached target** with `element_disabled`
  instead of reporting a guaranteed no-op as `{ok:true}`. Chrome dispatches no
  click at all on a `disabled` control, and an embedded `waitFor` cannot rescue
  it — it just times out. A zero-size element is still clicked and merely
  flagged: a synthetic `.click()` on a hidden `<input type=file>` is how upload
  flows are built.

## [0.19.0] — 2026-07-31

### Added

- **`set_viewport` — device/viewport emulation per tab**, so an agent can
  answer "does this render on a phone" instead of only ever measuring whatever
  size the window happens to be. This is DevTools' device mode over structured
  CDP (`Emulation.setDeviceMetricsOverride` + `setTouchEmulationEnabled`), not a
  window resize, and the difference is the whole point: it is per **tab**, so it
  disturbs neither the human's windows nor the session's other tabs; it can
  produce a device pixel ratio of 3 and the mobile `<meta name=viewport>`
  handling that no window size can; and it needs no focus, so it works in the
  unfocused agent window broker mode opens.

  Presets — `mobile-small` (375×667), `mobile` (393×852), `mobile-large`
  (412×915), `tablet` (820×1180), `desktop` (1280×800), `desktop-wide`
  (1920×1080) — or explicit `width`+`height` in CSS px, with optional
  `deviceScaleFactor` (≤ 3), `mobile`, `touch` and `orientation`
  (`portrait`/`landscape` orients the size you gave rather than being a third
  source of truth). Sizes come from Chrome's own `EmulatedDevices` list but are
  named by breakpoint: a preset called `iphone-15` would age badly and imply a
  fidelity the emulation does not have. `reset: true` (alone) restores the real
  viewport; **no arguments at all reads** what the page currently sees.

  `mobile: true` is what makes the page honour its `<meta name=viewport>`, and
  `touch: true` is what makes `(pointer: coarse)`, `(hover: none)` and
  `ontouchstart` match — both are real layout inputs, not decoration. The
  mobile presets also present a **mobile Chrome user agent with matching UA
  client hints** (`mobileUserAgent: false` opts out), because a server that
  branches on the UA would otherwise keep sending its desktop bundle and the
  agent would measure that and report a layout bug that isn't there. The UA is
  derived from the browser's own — same Chrome, presented as the Android build,
  never a Safari/WebKit string: claiming a different *engine* would make a
  server ship code this browser does not run. Client-hint metadata is sent with
  it deliberately; overriding the UA string alone makes Chrome send no
  `Sec-CH-UA` headers at all, which is both less useful and more conspicuous
  than not spoofing. Every call states the UA **in full** rather than latching:
  a later `desktop` preset (or `mobileUserAgent: false`) puts the real one back,
  so a tab can never end up reporting a desktop viewport while still identifying
  as a phone — which would send the UA-sniffing server's mobile bundle to be
  measured at desktop width, the same wrong verdict in reverse.

  Set it **before** navigating (or reload after) — the UA and the mobile flag
  change what the server sends and how the page's own load-time JS branches. The
  override survives `navigate`/`reload` on that tab (Chrome's emulation handler
  is browser-side and outlives the renderer swap) and ends at `reset`, tab close,
  or bridge detach; a *new* tab starts unemulated. Refs (`@eN`) are invalidated
  exactly as `navigate`/`reload` invalidate them: a breakpoint change remounts
  DOM, so a ref minted at 1280 px is meaningless at 393 px.

  The result reports what the **page** actually says (`width`, `height`,
  `deviceScaleFactor`, `screen*`, `orientation`, `touch`, `maxTouchPoints`,
  `userAgent`) rather than echoing the request — and when the page's layout
  viewport differs from the emulated width the result says so in a `note`
  instead of leaving it looking like the emulation was ignored. The note
  deliberately does **not** name a cause: a page with `<meta name=viewport>`
  choosing its own layout width is nothing to see, but a page *without* one
  falling back to ~980 px on a mobile device is itself the "not mobile-ready"
  finding the tool was pointed at, and an explanation that assumed the first
  would have explained away the second.

  Allowlist-gated like every page-touching tool, owner-gated in broker mode, and
  no `evaluate` flag: every command is structured CDP, and the single read-back
  probe is a fixed literal with no interpolation. `Emulation.setEmitTouchEventsForMouse`
  is deliberately **not** used — it would make Chrome swallow every injected
  mouse event, silently breaking `mouse_click` and `hover` — so clicks stay real
  mouse events even with `touch: true`.

### Fixed

- **`detach` now clears device emulation before dropping the debugger session.**
  Ending the session is not enough: Chrome's teardown path is the one that never
  calls `ClearDeviceEmulationSize()`, so the browser-side view can stay at the
  emulated dimensions with no way back short of closing the tab. Every hand-back
  path (`_release_tabs`, tab hand-off, `set_viewport reset`) now goes through an
  explicit `Emulation.clearDeviceMetricsOverride` while the session is still
  alive — bounded by a 2 s deadline on the teardown path, because those commands
  are answered by the *renderer* and a tab wedged on an unanswered `confirm()`
  would otherwise strand every tab queued behind it in the sequential hand-back
  loop (`chrome.debugger.detach` is browser-side and always completes, so it now
  runs either way; `set_viewport reset` stays unbounded, so a genuine failure
  there still surfaces). The one case that cannot be covered is the human
  clicking **Cancel** on Chrome's debugging bar while an emulation is active —
  there is no session left to send the undo on; close and reopen the tab.

- **`screenshot`'s `maxWidth` now means what it says.** It was applied against
  the viewport's CSS width, but Chrome sizes a clipped capture as
  `round(clip.width × clip.scale × deviceScaleFactor)` — the device scale factor
  multiplies *on top of* the scale. So `maxWidth: 800` came back 1600 px wide on
  any Retina display (four times the intended byte count and context cost), and
  would have come back 2400 px on a `set_viewport` tab at dpr 3. It is now
  measured in pixels of the returned image and divides the ratio out. Nothing
  changes on an ordinary 1× display.

  The ratio comes from browser-owned data: the emulation the extension itself
  applied, or else `Page.getLayoutMetrics`' physical-to-CSS ratio. The page is
  asked too (`window.devicePixelRatio`, a fixed literal — no agent
  interpolation, no `evaluate` flag), but only to RAISE that floor, never to
  lower it: it covers the one honest blind spot (a service-worker restart drops
  the emulation record while the emulation itself survives, and layout metrics
  deliberately keep reporting the *real* device scale factor while an emulation
  is active), and a page that shadows the property still cannot make the image
  come back wider than asked. Every reading is sanity-bounded.

- **`screenshot`'s clip is now converted from CSS px to DIP.** `region`
  coordinates are `getBoundingClientRect` CSS px, but `Page.captureScreenshot`'s
  clip is in device-independent px — CSS px times the browser's ctrl+/- zoom,
  which Chrome remembers per site. On a zoomed tab the capture was therefore
  cropped to a 1/zoom sub-rectangle of the region asked for. The rect is also
  floored to whole DIP now: Chrome truncates the clip when it computes the image
  size but rounds it when it resizes the view, and a fractional clip that makes
  those disagree lands on a crop path that fills the shortfall by *tiling* page
  content rather than padding it.

- **`screenshot` now refuses a capture the wire cannot carry** (12 MiB of
  base64, the same ceiling `print_to_pdf` already used) with
  `screenshot_too_large`, naming `maxWidth`/`region`/`format=jpeg` as the way
  out. An oversize frame never failed just that call: the daemon answers it with
  a 1009 close, which in broker mode drops the *shared* extension leg for every
  attached session. A desktop viewport at DPR 1 never came close, which is why
  the guard did not exist; emulating a phone at DPR 3 (or a HiDPI display, which
  already captures at 2×) makes it reachable.

## [0.18.1] — 2026-07-30

### Fixed

- **`localhost` could not be added to the allowlist through the Add field**,
  though the matcher has always supported it, a test is named for it, and
  SECURITY.md offers it as the reason host-only entries match any port. The
  validator required at least one dot, so the project's own flagship example —
  and the only shape a local dev server needs — was refused. `*.localhost` and
  `*.test` (Herd/Valet) went the same way. (A host could always be added by one
  click from the popup's "+ Allow this site", which skipped validation
  entirely — that inconsistency is fixed too: both add paths now share one gate.)

  The allowlist pattern rule is now stated once and enforced at **both** layers —
  `validatePattern` for typing and `hostMatches` at enforcement time, so an entry
  that arrives from an older build or a hand-edited store is inert rather than
  honoured. Until now invariant #3's "bare `*` is rejected" held only because the
  matcher happens to have no `*`-only branch.

  What is accepted: a wildcard with two labels of its own (`*.example.com`), or
  over a reserved never-resolving name (`*.localhost`, `*.test`, `*.invalid`,
  `*.example`); a dotless host that is one of those names; any exact host with a
  dot; and a bracketed IPv6 literal (`[::1]`, the half of the loopback dev case
  that was still missing — the daemon's own loopback set is
  `{127.0.0.1, ::1, localhost}`).

  What is refused, and why: `*.com` and the more tempting `*.dev` / `*.app` /
  `*.io` span a whole public TLD. `*.local` and `*.internal` are refused even
  though they are equally unroutable, because unroutable is not the same as
  trusted — `.local` is mDNS, where resolution is unauthenticated and
  first-responder-wins, so it would cover every device on whatever network the
  machine is attached to, and `.internal` is split-horizon corporate/cloud DNS,
  i.e. an entire intranet the human is already logged into. Both keep their
  scoped forms (`*.corp.local`) and exact hosts (`nas.local`), which is what a
  homelab actually needs. A dotless host that is not reserved (`wiki`, `git`,
  `jira`) resolves via the DHCP search list, LLMNR or NBT-NS — unauthenticated
  and different on every network. A wildcard over an IP literal is refused
  because an IP has no subdomains and `*.0.0.1` would reach `1.0.0.1`.
  The `http(s)://` form gets the same host check: `*` is not a forbidden host
  code point, so `https://*.com/*` parses with hostname `*.com` and reaches the
  identical matcher — without that, the whole rule was nine characters from a
  bypass.

  Still open by design, now written down in SECURITY.md: a two-label wildcard can
  span a public suffix or a shared-tenant host (`*.co.uk`, `*.github.io`,
  `*.vercel.app`, `*.pages.dev`), so anyone able to register a free subdomain
  there becomes an allowlisted origin. Closing it needs the Public Suffix List
  bundled into the extension rather than a label count. Prefer an exact host.

  Note `localhost`, `127.0.0.1` and `[::1]` are distinct hosts to the matcher;
  add each one that reaches your server.

## [0.18.0] — 2026-07-30

### Added

- **Popup setting: "close a session's tabs when it disconnects."** Off by
  default, and deliberately so — an agent's tabs are usually the result you
  wanted to see, and closing half-finished work is exactly the loss
  `close_tab`'s allowlist gate exists to prevent. It is useful for **ephemeral**
  agents: a dispatched one-shot run is a fresh MCP session every time, so each
  run's tabs are orphaned on exit and no later session can reach them (tabs are
  owner-scoped), which means they accumulate until a human sweeps them from the
  popup's **Agent tabs** panel.

  The switch is **global** and cannot be otherwise — the extension is
  identity-blind by design and the session label never reaches this path — so
  with it on, every disconnecting session's tabs are closed, including your own
  interactive one. Closing a tab additionally requires the daemon's recorded
  ownership epoch to match the one the extension minted, so a recycled tab id
  cannot destroy a live tab belonging to a different session; on a mismatch the
  tab is handed back instead. It does no allowlist re-check, so an agent tab is
  closed wherever it has since navigated.

### Changed

- The `busy` recovery hint no longer tells an agent to check its own
  `pendingCalls` — that counter is populated only after a browser slot is
  taken, so a call rejected with `busy` never appears in it and reads 0. There
  is deliberately no per-caller contention signal (it would be a live read on
  how busy the other sessions are), so the hint now says: back off and retry.

## [0.17.0] — 2026-07-29

### Added

- **A shared broker now starts itself.** Plain `sallyport-daemon` no longer
  binds the WebSocket port directly: it attaches to a running broker, starting
  one in the background if there isn't one yet, and relays this session's MCP
  over it. That makes "several Claude Code sessions plus the human, one
  browser" the default rather than something you had to set up. Before this,
  the second session on a machine simply exited — the first one held the port —
  so it had no browser tools at all, and the first session's agent drove
  whatever tab the human happened to be looking at. Opt out with `--no-broker`
  or `SALLYPORT_NO_BROKER=1` for the old single-session behaviour.

  Concurrent launches elect exactly one spawner through a held `flock`, and the
  broker takes a second `flock` before binding, because `start_unix_server`
  unlinks whatever socket file is at the path — live or not — so two brokers
  racing one path would both "succeed", the loser silently stealing the path
  from a listener that keeps running on an unlinked inode. If no broker can be
  reached within the start budget the session falls back to standalone, so a
  broker problem never leaves a session with no bridge at all.

- **`doctor --stop-broker`** — the supported way to stop or restart a broker.
  It is deliberately exempt from `--kill-stale` (it is long-lived by design and
  re-parents to PID 1), so the only remedy used to be a hand-written `kill`.
  Related: the broker publishes its version in the socket handshake and a shim
  warns when it differs from the session's own, since an auto-started broker
  happily outlives a `pip install -U` and serves its build to every session.

- **Per-session agent windows, and audit rows that say which session.** Each
  session's tabs open in their own non-focused window, and every audit entry
  carries that session's label (its working-directory name by default,
  `--session-label` to override). The popup shows it as a chip, filters on it,
  and gains an **Agent tabs** section listing what each session left open with
  a "close all" button. The label is cosmetic and peer-declared: ownership
  still keys on the server-minted `clientId`, which never leaves the daemon.

  Agent windows are ordinary windows **in your own Chrome profile** — same
  cookie jar, same logins. An agent working on a site you are signed into is
  signed in too. This is now pinned by a test: the separation Sallyport
  provides is about *who may drive which tab*, never about identity.

### Changed

- **Agents no longer block each other.** The daemon's single global call lock
  is replaced by one serial lane per session plus a FIFO pool capping calls in
  flight (default 8). Lane first, then permit — the reverse lets a client that
  pipelines calls hold permits while blocked on its own lane and starve
  everyone else. Because tab ownership is exclusive per session, "one call in
  flight per session" still implies "one call in flight per tab", which is what
  the extension's per-tab state actually needs. `client_id=None` is a
  first-class lane key, so standalone behaves exactly as before.

  The extension had to change with it: it chained every inbound frame on one
  promise *and awaited the tool body inside that chain*, so it was a hard
  serial queue no matter what the daemon did — one session's 30 s `wait_for`
  delayed every other session's next call for its full duration. Frame
  verification and control frames stay strictly ordered (the `hello_ack` →
  broker-mode guarantee is unchanged); a `tool_call` is now started inside that
  ordered link and left to run.

- **`screenshot` works for background agent tabs.** It makes the target tab the
  active tab *of its own unfocused window* — which costs you no focus at all,
  unlike `bringToFront` — and races the capture against an 8 s deadline instead
  of hanging out the daemon's 60 s request window. Only the first tab of an
  agent window was ever the selected one, so every later tab was uncaptureable
  purely as an artefact of how we opened it. `bringToFront` still means "really
  foreground this" and is still refused in broker mode.

- **`status` diagnostics are per-session.** The recent-call ring and last error
  are stored per client instead of filtered out of one shared ring, so a chatty
  session can no longer evict a quiet one's diagnostics — and there is nothing
  left to filter on the way out. `status` also reports `maxConcurrentCalls`.

- **`exec` routes through a live broker** instead of fighting it for the port,
  so the documented shell-level debugging layer keeps working now that a broker
  is normally running. Exit codes are unchanged.

- **A disconnected session's tabs stop being driven.** They stay open (closing
  an agent's half-finished work is the loss invariant #12 exists to prevent),
  but the debugger is detached, so Chrome's "started debugging this browser"
  bar, the disabled back/forward cache and the sticky focus emulation no longer
  outlive the session that caused them. Nothing ever detached before.

- Unchecking **keep automated tabs awake** now takes effect immediately on
  every attached tab. It previously only reached a tab the next time something
  drove it — which, for an idle tab, was never.

- Agent tabs are muted on creation, and creating an agent window restores
  whatever window you had focused (`focused:false` is a request to the window
  manager, not a guarantee).

### Fixed

- **A broker whose WebSocket bind failed still served sessions.** It never
  observed that task, so it published its socket anyway and every attached
  session's calls failed `not_connected` forever while `doctor` cheerfully
  reported "port held by your broker". It now waits for the bind before
  publishing, and exits if the browser leg dies later.
- Broker shutdown closes attached sessions before `wait_closed()` (which, from
  Python 3.12, waits for them — with a shim attached that never returns) and
  unlinks the socket only if it is still the inode it bound, so a clobbered
  predecessor cannot delete a live successor's socket.
- A shim whose broker went away exited 0, indistinguishable from a normal
  session end. It now says so and exits non-zero.
- **Two sessions printing in the same second overwrote each other's PDF.**
  `print_to_pdf`'s default filename had one-second resolution and the write was
  an unconditional overwrite, so the later write won and *both* callers were
  handed that path — one of them reading a PDF rendered from the other's page.
  Default names now carry a random suffix.
- Sandbox writes (`save_to_file`, `print_to_pdf`) moved off the event-loop
  thread. With calls running concurrently, a multi-MiB blocking write stalled
  the WebSocket read loop — delaying every other session's results — and the
  `status` builtin that is supposed to answer during a slow call.
- `appendAudit` was a read-modify-write across two storage round-trips with no
  lock, so overlapping calls silently dropped audit entries. Serialised.
- The agent window could be created twice under concurrent `navigate` calls
  (both the `loaded` flag set before its own await and the null-check-then-
  create were check-then-act across a suspension point), leaving orphaned
  windows — the exact clutter the dedicated window exists to prevent.
- `network_tail`'s in-flight request map was global with a global cap, so a
  request-heavy tab evicted another session's entries and those responses were
  silently never recorded. It is now keyed and capped per tab.
- A `ConnectionClosed` while sending a tool call escaped as an untagged MCP
  protocol error with no recovery hint; it is now `not_connected` like every
  other "the extension isn't there" failure.
- `close_tab` refused to close an agent's OWN tab once the page redirected off
  the allowlist (an SSO bounce, a shortener, an error page), guaranteeing tab
  accumulation. In broker mode the daemon has already proved ownership, which
  is a stronger answer to "may I destroy this tab" than the allowlist; the
  check is unchanged everywhere else.
- The daemon's request timeout threw with **no error code at all**, so it got
  no recovery hint. It is now `extension_timeout`, documented as *not* safe to
  blindly retry (the call was sent and may already have acted) — distinct from
  the extension's page-load `timeout` watchdog. A call that never reached the
  browser because every slot was busy fails `busy`, which *is* safe to retry.

## [0.16.0] — 2026-07-18

### Added

- **`print_to_pdf` tool — save the page as a PDF file.** `Page.printToPDF`
  (structured CDP only, no page JavaScript — same trust shape as
  `screenshot`, so the allowlist suffices and no per-domain `allowEvaluate`
  is needed) renders the tab with `landscape` / `printBackground` / `scale`
  (0.1–2) mapping straight to the CDP parameters. Unlike `screenshot` it
  needs no visible tab: print rendering doesn't wait for a compositor frame,
  so background broker-mode agent tabs are printable too. The base64 payload
  crosses the bridge once and the daemon decodes it straight into the
  `~/Downloads/sallyport/` sandbox (the same filename validation and
  containment re-check as `save_to_file`), so the MCP caller only ever sees
  `{path, size, filename}` — the binary never enters model context. A
  generated PDF over 12 MiB of base64 is refused extension-side with
  `pdf_too_large` before it can trip the 16 MiB WS frame cap and
  1009-close the connection, stranding the call entirely.

## [0.15.1] — 2026-07-12

### Security

- Serialized extension-side HMAC verification so concurrent copies of one
  authenticated frame cannot both pass the nonce-cache check while WebCrypto
  is yielding. Exactly one copy now succeeds and the other is rejected as a
  replay. The same FIFO critical section now covers signing, secret changes,
  unpair clearing, and verification: an in-flight async `setSecret` can no
  longer resume after `clear` and resurrect a stale key, nor can a cache/key
  swap interleave with an old frame verification.
- Persisted the extension's receive-side nonce cache in
  `chrome.storage.session`, keyed to a digest of the pairing secret, so MV3
  service-worker eviction no longer resets replay protection.
- Replaced the page-JavaScript keystroke password probe with a fail-closed CDP
  walk: all frames are enumerated, focused accessibility nodes are resolved to
  browser DOM nodes, and their real attributes are inspected. `key_type` and
  `send_keys` now catch password fields inside closed shadow roots and
  same/cross-origin iframes, while hostile page getters are no longer involved.
  Site-isolated cross-origin frames (OOPIFs) are inspected through temporary
  flat child protocol sessions; failure to resolve or attach the exact iframe
  target remains fail-closed.

## [0.15.0] — 2026-07-10

### Added

- **`history_go` tool — the browser's back/forward buttons.** After following
  a link an agent often has no way back: the previous page's URL is gone from
  its context, so it re-derives it or gets stuck — while the browser remembers
  the whole trail. `history_go` walks it: `direction: back|forward`, `steps`
  hops several entries in one jump (intermediate pages never load), embedded
  `waitFor` covers the SPA render gap, refs invalidate like `navigate`.
  Structured CDP only: `Page.getNavigationHistory` names the LANDING entry's
  URL before anything moves, so the destination is allowlist-gated exactly
  like an explicit `navigate` (going "back" can't become a side door to a
  non-allowlisted page sitting in the history), and the page being left is
  gated like `reload`. Neither `domain_not_allowed` nor `no_history` echoes
  the blocked entry's hostname — `history_go`'s `tabId`-less standalone
  fallback can target the human's active tab, and naming a blocked history
  entry would turn a `steps` sweep into a hostname oracle over the human's
  non-allowlisted browsing history (the same avoidance `tab_not_owned` takes
  for tab identity). A malformed `Page.getNavigationHistory` response fails
  with a classified `error` instead of crashing, and a short bounded poll
  closes the race where a CDP-issued hop can complete before the shared
  page-load watchdog's own `chrome.tabs.get` check catches up. That
  watchdog's `timeout` hint now names all three tools that throw it, and
  warns that — unlike `navigate`/`reload` — `history_go` isn't safe to
  blindly retry on a timeout: the hop can already have landed. Conversely, a
  `beforeunload` prompt dismissed mid-hop (the default policy, unless
  `handle_dialog` was armed to accept it) leaves the tab exactly where it
  started with every timing check still reading as success — `history_go`
  verifies the tab actually LEFT its starting page before reporting success,
  failing with `navigation_cancelled` instead. That check compares the
  landed URL against where the tab STARTED, not an exact match against the
  target history entry's URL: attaching CDP disables the back/forward cache,
  so a hop is always a live navigation that can legitimately redirect (a
  session-gated page bouncing to `/login`, an http→https or
  www-normalizing redirect) — an exact-match check would misreport a
  perfectly successful hop as cancelled. A successful call reports the URL
  the tab actually landed on, not the assumed target.

- **`handle_dialog` tool + opt-in JS-dialog auto-handling.** A native JS
  dialog (`alert`/`confirm`/`prompt`/`beforeunload`) freezes the page's JS —
  every subsequent wait/click times out — and the dialog itself is browser UI
  no CDP input event can click (in broker mode it pops in the non-focused
  agent window where nobody is looking). New popup setting "auto-handle JS
  dialogs" (off by default; the third `chrome.debugger.onEvent` surface,
  lazy `Page.enable` per the SECURITY.md checklist) answers every dialog the
  moment it opens — alert → OK, everything else → the safe cancel — and
  records it to a per-tab ring (≤20 entries, message capped at 512 chars,
  origin-tagged, cleared on tab close/detach). Unlike the console/network
  capture settings, which only stop future recording, unchecking this one
  mid-session actively `Page.disable`s and drops any pending arm on every
  enabled tab — since this feature acts on the page, off has to mean off. That
  revoke is UNCONDITIONAL (the same shape as keep-awake's `releaseKeepAwake`),
  not gated on ephemeral in-memory state: an MV3 service-worker restart wipes
  that state while the underlying `chrome.debugger` session survives it, so a
  gated revoke would silently leave dialogs auto-answered forever after a
  restart even though the user unchecked the setting.
  The new allowlist-gated `handle_dialog` tool reads the ring (origin-filtered
  to the allowlist, fail-closed, `truncated` flag on a filtered/limited read)
  and can ARM a one-shot `accept`/`dismiss` (+`promptText` for `prompt()`) for
  the tab's **next** dialog: arm accept, then click the button that opens
  `confirm('Delete?')`, or let a `beforeunload`-blocked navigation proceed.
  The arm is bound to the origin it was allowlist-checked against when armed
  and refuses to fire for a dialog from any other origin (fail-closed if
  either is unresolvable) — a cross-origin iframe on the same tab can't
  hijack an escalated accept or `promptText`; a non-matching dialog gets the
  safe default and leaves the arm live for the one it was actually meant for.
  An arm is also invalidated the instant the tab's top-level frame commits to
  a new document — `dialog-capture.ts` listens for CDP's own
  `Page.frameNavigated` rather than only hooking `navigate`/`reload`/
  `history_go`, so it uniformly covers every way a tab can move on (a plain
  link click, a form submit, a page's own JS redirect) and can't race a
  same-origin dialog on the FRESH page the way clearing after the fact would.
  `navigate`/`reload` now also `attach()` unconditionally (previously only
  when a `waitFor` was given, and only after the load finished) so a dialog
  the destination page opens immediately on its OWN load is caught too, not
  just from whatever tool call happens to come next — but BEST-EFFORT: a
  failed attach (most commonly `attach_debugger_conflict`, from DevTools
  already open on that exact tab — routine, since this project's whole model
  is an agent driving the user's own live Chrome profile) is swallowed
  rather than blocking the navigation, so a plain navigate/reload that needs
  no CDP at all keeps working exactly as before. `promptText` travels as a
  structured CDP argument (no interpolation), and in broker mode the tool is
  owner-gated like every tab-touching call.

## [0.14.5] — 2026-07-07

Follow-up security patch closing gaps surfaced by an independent review of
0.14.4's hardening pass. No wire change (`PROTOCOL_VERSION` stays `1`),
drop-in over 0.14.4.

### Security

- **The fail-closed `focus_probe_failed` path (0.14.4) now redacts the audit
  log too.** `key_type`/`send_keys` correctly blocked the keystroke when the
  password probe couldn't rule out a password field, but the attempted text
  still reached the persisted, popup-exportable audit log — only the
  confirmed `password_field` code triggered the existing force-redaction.
  `runTool`'s catch block now force-redacts on either code.
- **Audit-log object keys are now truncated, not just values.** An object
  whose property NAME was itself huge (e.g. an attacker-controlled HTTP
  header name via `fetch_in_page`) bypassed `MAX_AUDIT_STRING` entirely,
  since only values were ever passed through `truncateAuditString`.
- **Audit-log truncation of wide objects no longer eagerly materializes the
  whole object before applying its budget.** The object branch used
  `Object.entries(v)`, which builds an array of every own key/value pair
  before a single one is checked against `MAX_AUDIT_ITEMS` — costing CPU
  proportional to the object's width even when the stored result was
  already correctly capped. It now walks keys via `for...in` and stops the
  moment the budget is exhausted (SECURITY.md notes the residual, accepted
  gap: enumerating a plain object's own keys is inherently a full-width pass
  in the JS runtime, so this reduces the cost, it doesn't make it O(1)).
- **The automatic startup port-eviction (0.14.4's TOCTOU fix) could refuse
  to start over a port that had actually just become free.**
  `_terminate_stale_holder` returned `False` — "nothing to re-probe for" —
  whenever no pid was signalled, including the case where the stale pid
  simply exited on its own between the `ps` snapshot and the re-verify
  check (exactly the race the fix narrows). Since a process that has
  genuinely exited releases anything it held, including the port, that case
  is now distinguished from "still alive as something else" and still
  triggers the caller's re-probe.

### Fixed

- `error_taxonomy.py`'s `timeout` hint attributed the code exclusively to
  `navigate`, but `reload` throws the identical code and message via the
  same shared page-load watchdog (`tabs.ts:waitForLoad`) — a timed-out
  `reload` call got a hint pointing at the wrong tool. The hint now
  mentions both.
- SECURITY.md's audit-log-persistence section hadn't been updated for
  0.14.4's `MAX_AUDIT_ITEMS` fan-out bound, so it still read as if that gap
  were open. Rewritten to describe the current, more thoroughly bounded
  state (including this release's key-truncation and redaction fixes).

## [0.14.4] — 2026-07-07

Security-hardening + coverage patch. No wire change (`PROTOCOL_VERSION` stays
`1`), drop-in over 0.14.3.

### Security

- **The keystroke password gate (`key_type`/`send_keys`) now fails closed when
  its focus probe throws or returns no value.** A page defining a throwing
  getter for `type`/`shadowRoot` previously made the probe throw, the result
  read as `undefined`, and the gate silently passed — documented in
  SECURITY.md as the "hostile in-page getters" blind spot. `classifyPasswordProbe`
  (`extension/src/tools/focus.ts`) now checks the CDP response's
  `exceptionDetails` and blocks with a new `focus_probe_failed` code
  (deliberately distinct from `password_field`, since we don't actually know
  it IS a password field — the hint doesn't suggest `allowPassword=true`).
  `fill` was never affected (reads the DOM attribute via `DOM.getAttributes`,
  which a page can't shadow).
- **The audit log's per-string truncation now also bounds array/object
  fan-out**, closing the "pathological agent spams huge structured args"
  gap SECURITY.md's audit-log-persistence limitation flagged. `truncateAuditValue`
  shares one running item budget (`MAX_AUDIT_ITEMS`=16) across the WHOLE
  logged value — including a tool call's own top-level args keys, not just
  what's nested under each one — so a wide-or-deep args object collapses
  to a `…N more`/`…N more keys` marker instead of growing unbounded.
- **`doctor --kill-stale` and the automatic startup port-eviction now
  re-verify a process right before signalling it**, closing a TOCTOU window:
  both built their kill list from one `ps` snapshot, then looped
  `os.kill(pid, SIGTERM)` with no re-check — if the real orphaned daemon
  exited on its own and the OS recycled its exact pid for an unrelated
  process in that window, the old code would have signalled the wrong
  process. `_reverify_stale_orphan` re-checks (still a sallyport-daemon,
  still orphaned, still not a broker) immediately before each `os.kill`;
  a pid that no longer matches is skipped and reported, never signalled.
  The automatic startup path (`ensure_port_available`, not just the
  diagnostic command) is the higher-stakes one — it runs on every daemon
  launch.

### Fixed

- `error_taxonomy.py` now has recovery hints for two previously-unmapped but
  real thrown codes: `timeout` (navigate's page-load watchdog — the anti-rot
  test used to forbid this key, conflating it with `wait_for`/`settle`'s
  unrelated non-error `reason:'timeout'` field) and `error` (the extension's
  generic catch-all for a non-`BridgeError` throw). `tab_not_visible`'s hint
  no longer tells a broker-mode agent to retry with `bringToFront` — that's
  `bringtofront_forbidden` in broker mode — and now points at snapshot/read_text
  directly.
- **`navigate`'s result in broker mode no longer leaks the internal
  ownership `epoch` field.** `record_result` (invariant #13 bookkeeping)
  read `epoch` off the tool result but never removed it before the result
  reached the agent, so every broker-mode create-own `navigate` call
  returned an opaque, undocumented UUID string alongside `tabId`/`url`.
  `Bridge.call_tool` now strips it after recording — a field with no
  actionable meaning to the caller shouldn't need explaining in the MCP
  schema.
- `README.md`'s Tools table was missing `find`/`reveal`/`settle` (shipped
  since 0.8.0), its test counts were stale (439/594 → 458/647), and its
  permissions list omitted `contextMenus` (added for the popup-pin
  context-menu entry).

### Changed

- Added `timeout-minutes` to every CI/CodeQL/publish job — a hung runner (a
  stuck test or CDP wait) now fails fast instead of burning GitHub's default
  360-minute ceiling.

## [0.14.3] — 2026-07-02

Maintenance + robustness patch. No wire change (`PROTOCOL_VERSION` stays `1`),
drop-in over 0.14.2; the daemon is unchanged apart from the new recovery hint.

### Added

- **`window_create_failed` error code + recovery hint.** In broker mode an agent
  tab opens in a dedicated non-focused window; if the browser fails to create it
  (`chrome.windows.create` resolving no window), `navigate` now fails fast with
  `window_create_failed` (retryable=maybe) instead of crashing on an undefined
  window. The taxonomy hint tells a looping agent to retry `navigate(newTab:true)`
  and to check the extension is attached.

### Changed

- Adopted **@types/chrome 0.2.2** (from the long-pinned 0.0.270) and adapted the
  three Chrome type-shape changes it tightened — `chrome.windows.create`
  nullability, the `chrome.tabs.TabChangeInfo` → `OnUpdatedInfo` rename, and the
  `AlarmCreateInfo` discriminated union — with no runtime-behaviour change beyond
  the guard above. Refreshed dev-tooling (prettier, typescript-eslint,
  `@vitest/coverage-v8`) and the SHA-pinned CI actions (setup-python,
  codeql-action). Dev/CI only — the shipped daemon and extension are otherwise
  unchanged.

## [0.14.2] — 2026-07-02

### Fixed

- `network_tail`'s MCP description now documents the always-present `origin` and
  the `urlTruncated?` field (added in 0.14.1), and warns not to re-fetch a clipped
  url — the description is the schema Claude reads, so the drift mattered.
- Recovery hints added for `bad_key` (`send_keys`, unrecognised key/modifier) and
  `filesystem_error` (`save_to_file`, mkdir/write failure), so an agent gets
  retryable guidance instead of a bare `Error [code]`.
- `hover` failures are no longer mislabeled `mouse_click:` — the shared
  `aimAtElement` now names the calling tool in its "could not measure" errors.
- `navigate`/`reload` fail fast with `tab_gone` when the target tab vanishes
  mid-load, instead of hanging for the full 30 s load timeout and reporting a
  misleading `timeout`.

### Security

- Bumped esbuild 0.28.0 → 0.28.1 (GHSA-g7r4-m6w7-qqqr, low: arbitrary file read
  via esbuild's dev server on Windows). Build-time devDependency only — not in the
  shipped extension or daemon, and this project never runs esbuild's dev server —
  so exposure was near-zero; the bump clears the Dependabot alert.

## [0.14.1] — 2026-07-02

### Security

- **`network_tail` bounds a result by whole-entry wire bytes and caps the stored
  URL, closing a metadata-path frame-cap wedge (invariant #6).** The 0.14.0
  wire-byte budget counted only response *body* bytes, and the `url` was stored
  uncapped — so an allowlisted page issuing a handful of same-origin XHRs each with
  a ~900 KB query string (empty bodies) could produce a `network_tail` result of
  ~18 MB of URL strings alone, past the 16 MiB frame cap → a 1009 close that, since
  the per-tab ring survives the auto-reconnect, re-wedges on every retry (and in
  broker mode tears down the WS shared by all sessions). The budget now accounts
  for the *entire* serialised entry (metadata + body), and every page/server-
  controllable string field is clipped in code — the URL and `origin` to
  `NETWORK_MAX_URL` (4 KiB, `urlTruncated` flagged) and `method`/`contentType` to
  `NETWORK_MAX_META_FIELD` (256 B). `origin` is still derived from the *full* URL
  before its bound (a real origin is DNS-bounded far below the cap, so the
  fail-closed allowlist filter (#3) is never affected). Found by the internal
  security audit (round 3; the sibling `method`/`contentType` and `origin` paths
  were caught by the round-4 re-verification of this fix). +9 tests.
- **`fill`'s password gate now covers a `delegatesFocus` shadow-host target
  (invariant #5).** The 0.14.0 focus-landed probe reported
  `getRootNode().activeElement === this`, but for an open shadow host with
  `delegatesFocus:true`, `focus()` delegates to an inner control while
  `document.activeElement` *retargets* back to the host — so the probe saw
  `=== this`, passed, and `Input.insertText` then typed into the inner
  `<input type=password>` the resolved-node gate never inspected (and logged the
  value unredacted). `fill` now re-applies the password gate to the deepest
  focused leaf (descending open shadow roots) via CDP ground truth before the
  insertText on both insertText paths, so the write can't be routed into an
  unvetted password field. `method:value` (writes the resolved node directly) was
  never affected. Found by the internal security audit (round 3).
- **`send_keys` re-probes the password gate before every character-typing
  segment, not just after an enumerated focus-moving key (invariant #5).** The
  0.14.0 focus-boundary re-probe keyed off a `FOCUS_MOVING_KEYS` set that omitted
  Space — but Space *activates* a focused control exactly like the Enter the set
  included, so `send_keys keys="space p a s s"` could activate a "Next" button, let
  the site reveal+focus a password field, and type the secret straight into it
  (and, returning `ok`, log it to the audit trail unredacted). No finite key set
  can enumerate the ways focus moves (a site keydown handler can `.focus()` on any
  key), so the gate no longer tries: it re-probes the live focused field before
  depositing *any* character (after the first, which the up-front probe covers),
  decided by a pure, unit-tested `segmentTypesText`. Found by the internal
  security audit (round 3, re-audit of the 0.14.0 fixes). Net -0 tests.

## [0.14.0] — 2026-07-02

### Security

- **Turning off "Keep automated tabs awake" now actively revokes focus
  emulation.** `keepAwake` issues `Emulation.setFocusEmulationEnabled({enabled:
  true})`, which is *sticky* — it persists on the tab until detach. The documented
  opt-out only stopped re-asserting it, so a tab already driven with keep-awake on
  kept reporting itself focused (presence / read-receipt leak on sites like
  Telegram) for the rest of the debugger session even after the user turned the
  setting off. `attach` now unconditionally issues
  `setFocusEmulationEnabled({enabled:false})` on the off-path (decided by a pure,
  unit-tested `keepAwakeAction`) to undo it. The revoke is deliberately *not*
  gated on an in-memory "did we emulate this tab" marker: MV3 evicts the service
  worker while the tab-level CDP override survives, so a gated revoke would
  silently no-op after a routine SW restart and leave the leak in place — the
  exact corner the round-2 audit caught. `enabled:false` is an idempotent no-op on
  a never-emulated tab, and since keep-awake defaults on the off-path only runs
  after a deliberate opt-out, so this adds no CDP footprint to the default path.
  Found by the internal security audit (round 2). +2 tests.
- **`status.pendingCalls` is now owner-scoped in broker mode (invariants
  #13/#14).** The field reported `len(self._pending)` globally, but the call lock
  serialises every client, so at most one call is ever pending — meaning a broker
  client that merely polled `status` in a loop saw `pendingCalls:1` exactly when
  another session was mid-call, a 0/1 cross-client activity oracle (start time,
  duration, cadence) that the ring/`lastError` owner-scoping was meant to prevent.
  Pending calls are now tagged with their originating client, and `_status`
  counts only the caller's own in broker mode; standalone keeps the full count.
  Found by the internal security audit (round 2). +1 test.
- **`fill`'s password gate now covers the actual insertText target (invariant
  #5).** The gate checked the resolved node for `type=password`, but the
  `method:insertText` path (and the value→insertText fallback) types via CDP
  `Input.insertText`, which writes to `document.activeElement` — not the resolved
  node. Filling a non-focusable target (a wrapper `<div>`, a disabled/detached
  node) left focus on whatever was already focused, so an agent-chosen value
  could be typed into a focused `<input type=password>` the gate never inspected,
  and (no `password_field` throw) logged to the audit trail unredacted. `fill`
  now refuses (`not_focusable`) unless focus actually landed on the gate-checked
  node before the insertText, so the write can't be routed elsewhere; the
  `method:value` path (writes the node directly, not activeElement) is unchanged.
  The sibling of the `send_keys` fix above. Found by the internal security audit
  (round 2). +2 tests.
- **The WebSocket accept path now caps concurrent pre-auth handshakes
  (invariant #8).** Only one extension client is ever legitimately connected, but
  the WS leg — unlike the broker socket, which has `MAX_PENDING_HANDSHAKES` — put
  no bound on how many peers could sit in the ≤`hello_timeout` pre-auth wait at
  once. A local loopback peer could open many never-hello sockets and exhaust
  fds/tasks, starving the real extension's accept path — contradicting
  SECURITY.md's claim that an unauthenticated peer can't deny service to the
  extension. `_handle_client` now refuses a connection (close 1013) once
  `MAX_PENDING_HANDSHAKES` (32) peers are mid-handshake, incrementing a counter
  only for the pre-auth phase and decrementing it in a `finally` so the cap
  self-drains on close/timeout and can't wedge. The auth phase was extracted into
  `_authenticate_client` (mirrors the broker's authenticate/serve split) with no
  behavioural change to origin/hello/second-client handling. Found by the
  internal security audit. +1 e2e test.
- **The popup↔service-worker control channel is now sender-gated
  (defence-in-depth).** The `chrome.runtime.onMessage` handler for
  PAIR/UNPAIR/PAUSE/RESUME/RECONNECT ignored `sender`. It is same-extension-only
  today (no `externally_connectable`, no content scripts), so nothing untrusted
  can reach it — but the trust assumption lived only in the manifest. A new
  fail-closed `isTrustedPopupSender` gate now rejects any message not from the
  extension's own pages (own id, no `tab`), so a future content script or
  `externally_connectable` entry can't silently turn PAIR (secret injection) or
  UNPAIR (secret wipe) into a web-reachable surface. Raised by the audit's
  completeness critic. +4 tests.
- **`send_keys` re-checks the password gate at every focus boundary (invariant
  #5).** The gate probed `document.activeElement` once up front, but `send_keys`
  dispatches a whole sequence — so `keys="tab <secret>"` on a login page (username
  field focused, password next in tab order) tabbed focus into the
  `<input type=password>` and typed the secret straight in, bypassing the gate,
  and (returning ok) logged the keystrokes to the audit log unredacted. The gate
  is now re-asserted before any segment that follows a focus-moving key
  (Tab/Shift+Tab, arrows, Enter, Home/End/PageUp/Down); focus landing on a
  password field now fails with `password_field` before the credential segment,
  which also fires the audit-redaction path. `allowPassword=true` still opts in.
  Found by the internal security audit. +4 tests.
- **`network_tail` body budget now counts wire bytes, so it can't blow the 16 MiB
  frame cap (invariant #6).** The aggregate response-body budget summed
  `body.length` (UTF-16 code units), but the tool result goes on the wire as
  JSON-escaped UTF-8 — a control char becomes `\uXXXX` (6 bytes), a CJK unit 3
  bytes. A page returning control-char/CJK bodies (capture opt-in on, origin
  allowlisted) could serialise a result several times its code-unit size, exceed
  the daemon's 16 MiB frame cap, and get 1009-closed — and since the ring
  survives the auto-reconnect, every retry re-wedged the connection (in broker
  mode, the shared WS for all sessions). The budget is now measured in real wire
  bytes (`bodyWireBytes` = UTF-8 length of the JSON-serialised body) with a 10 MiB
  ceiling that leaves ≥6 MiB headroom under the frame cap. Found by the internal
  security audit. +3 tests.
- **Broker tab-ownership gate no longer confuses a boolean tabId with an int
  (invariant #13).** `OwnershipRegistry.owns()` guarded with `isinstance(tab_id,
  int)`, but in Python `isinstance(True, int)` is True and `True == 1`, so a
  broker client that owned the tab with Chrome id 1 could send `{"tabId": true}`
  and pass the gate — and because the extension resolves a non-numeric tabId to
  the human's *active* tab, act on a tab it didn't own. Every tabId type-guard in
  `ownership.py` now routes through `_is_tab_id` (`type(x) is int`, which excludes
  bool), so a bool tabId is refused with `tab_not_owned` and never forwarded, and
  a bool key can't clobber an owned int entry. Found by the internal security
  audit; narrow in practice (needs to own tab id 1/0) but a real hole in the
  authoritative gate. +2 tests.

### Changed

- **A shim that can't attach to the broker now explains why.** When a plain
  `sallyport-daemon` session tried to auto-attach to a running broker and the
  handshake was refused, it printed a bare transport symptom (`broker closed
  before hello_ack`) and exited 1. It now prints the two real causes — the
  broker was started with a different secret than this session reads, or the
  broker is at its client cap (`MAX_BROKER_CLIENTS`) — with the socket/secret
  paths and the note that it can't fall back to standalone (the broker owns the
  port). Message only; no behaviour change.
- **A tool targeting a vanished tab now fails fast with `tab_gone`** instead of a
  raw, uncoded `"No tab with id: N"`. Any tool given an explicit `tabId` for a
  tab that has closed (or whose id was recycled) — in standalone mode, where the
  broker's epoch-confirm doesn't run — used to surface an opaque `code:'error'`
  an agent couldn't branch on; `resolveTab`/`close_tab` now classify it as
  `tab_gone` (retryable=no, hint: open a fresh tab). The `tab_gone` recovery hint
  was reworded to read correctly in both modes. No wire/gate/invariant change.
- **The popup warns when a pasted secret isn't 32 bytes.** The daemon's secret
  is always 32 bytes; a truncated or mangled paste used to show a confident
  "✓ secret detected (24 bytes)" and only fail later at pair time with an opaque
  mac mismatch. Pairing now flags "⚠ secret is N bytes — the daemon's is 32; did
  you copy the whole line?" up front — it still lets you try (the length check is
  a heuristic, not a hard gate). UI only.
- **The MCP tool descriptions now disambiguate four confusable pairs** so the
  model picks the right tool first try: `click`→escalate to `mouse_click` when a
  click doesn't register, `settle`→prefer `wait_for` when you have a concrete
  signal, `snapshot`→`find` is cheaper for a few elements, and
  `fetch_in_page`→`network_tail` reads a response the page already fetched.
  Description text only.
- **`doctor` now emits an absolute-path `claude mcp add` line.** A GUI-launched
  Claude Code frequently doesn't inherit the shell PATH, so the old bare
  `claude mcp add sallyport sallyport-daemon` produced an entry that silently
  failed to spawn. `doctor` now resolves the console script's absolute path
  (`shutil.which`), falling back to `python -m sallyport_daemon` on the current
  interpreter when the script isn't on PATH — never a bare command name. The
  README's registration steps (standalone + broker) mirror the same guidance.
- **`doctor` no longer reports a healthy broker as a failure.** When the port is
  held by a positively-identified broker (the intended multi-session setup),
  `doctor`'s port check now reports **OK** and exits `0` instead of flagging a
  conflict — the broker-detection is shared with the port-holder description so
  the message and the exit code can't drift. An unknown or foreign holder still
  fails. Diagnostic-only; no wire/gate/invariant change.
- **README onboarding accuracy.** Documented that the extension is not on PyPI
  (`pip install sallyport` ships only the daemon — clone the repo to build
  `extension/`), refreshed the stale test counts, and corrected the Kimi
  comparison so the `network` row points at the gated `network_tail` subset
  Sallyport now ships rather than implying no network capture exists.

## [0.13.0] — 2026-07-01

### Added

- **`network_tail` — read the DATA behind canvas dashboards.** A chart drawn on
  `<canvas>` (Yandex Metrika, Chart.js, ECharts, WebGL) has no readable DOM, so
  `snapshot`/`read_text` find nothing and the only fallback was a screenshot +
  vision — slow and imprecise. But the numbers arrived as JSON on the wire:
  `network_tail` surfaces a tab's recent XHR/fetch responses
  (`{enabled, entries:[{ts, method, url, status, type, contentType, size, body?,
  bodyTruncated?}], truncated?}`) so an agent pulls exact figures instead of
  eyeballing pixels — then, for a clipped body, re-fetches that URL with
  `fetch_in_page`. Same conservative security shape as `console_tail`: **opt-in**
  (popup "capture API responses", default off → `{enabled:false, entries:[]}`),
  a lazy `Network.enable` issued only when on (never on the unconditional
  `attach()` path), scoped to XHR/Fetch, bodies only for textual data
  content-types and capped (~256 KiB each, with a total-size budget so a big
  result never overflows the WS frame — oldest bodies drop to metadata as
  `bodyOmitted`), **no** request/response headers captured (no
  `Authorization`/`Cookie` leak), a bounded per-tab ring cleared on
  tab-close/detach, and entries **origin-filtered to the allowlist** (fail-closed
  — a dashboard whose data API is on another host needs that host allowlisted
  too). Owner-gated in broker mode like every tab-touching tool (#13). No wire
  change.

### Changed

- **More failures now carry a machine-readable recovery hint**, so an autonomous
  agent can branch on whether a retry is worth it instead of looping blind. The
  connection failure `not_connected` (a tool called before the extension is
  attached) is now **tagged and hinted like a tool error** — `Error
  [not_connected]: … / hint: retryable=yes; poll status until it auto-reconnects`
  — instead of a bare, unclassifiable `Error:` line that burned the 60 s tool
  timeout. Recovery hints were also added for `bad_args`, `paused`,
  `no_active_tab`, `snapshot_failed`, `fetch_failed`, `eval_threw`, `no_url`, and
  `unknown_tool`, each with a `retryable=yes|no|maybe` flag and a concrete next
  step. Advisory text only — no gate, wire, or invariant change.
- **The agent can now see its run mode and why a connection failed.** `status`
  gained `mode` (`broker`/`standalone`) so a broker-mode agent knows up front
  that an explicit owned `tabId` is required — instead of discovering it via a
  `tab_required` error on its first call — plus `lastHandshakeError` /
  `lastHandshakeErrorAt`: when `connected` is false these say WHY the extension
  leg failed to attach (wrong secret, clock skew, no hello), telling "extension
  rejected / never attached" apart from "attached but slow". Every tool's
  `tabId` schema now spells out the broker rule (required, must be a tab this
  session created) instead of being a bare, undescribed integer. Read-only
  status fields + schema text — no wire/gate/invariant change, and no `clientId`
  is exposed (`mode` and the handshake reason are broker-global / describe the
  shared extension leg, not any client's activity).

## [0.12.0] — 2026-07-01

### Added

- **Broker mode — one browser, many Claude Code sessions, the human too.** A new
  `sallyport-daemon broker` runs one long-lived process that owns the single
  extension/WS leg and serves **N** Claude Code sessions at once over a `0600`
  **AF_UNIX socket** (`broker-<port>.sock`, beside the secret). Plain
  `sallyport-daemon` sessions **auto-detect** a running broker and attach to it
  as a thin **stdio shim** (framed, HMAC-signed relay) — registration is
  unchanged (`claude mcp add …`), and with no broker present they run standalone
  exactly as before. The socket is the loopback-bind analogue (invariant #2): the
  kernel uid gate that protects the secret protects the socket. AF_UNIX, not a
  loopback TCP port, so no other-process-reachable surface is opened.
- **Per-client tab ownership (new invariant #13).** In broker mode each session
  may act **only on tabs it created**; the human's tabs and other sessions' tabs
  are invisible and untouchable. The daemon is the authoritative gate (it alone
  knows the per-connection, server-minted `clientId`); tabs are keyed
  `(clientId, tabId, epoch)` where the extension mints a create-time `epoch` so a
  recycled Chrome tabId can't silently retarget a call. The extension is an
  identity-blind defence-in-depth layer (epoch confirm → `tab_gone`; `epochByTab`
  persisted to `chrome.storage.session`, reconciled on service-worker wake).
- **MCP-client auth, earned-not-grabbed (new invariant #14).** A shim must prove
  a valid signed `hello` (reusing the same HMAC `Signer` the extension uses,
  per-connection nonce cache) before anything is disclosed or done — the
  multi-slot analogue of the extension's hello-before-slot gate. A connecting
  peer learns nothing on failure (no reason echoed).
- **Owner-scoped `list_tabs`.** In broker mode `list_tabs` returns only the
  caller's own tabs — filtered at the extension (to agent-created tabs) **and**
  re-scoped per-client at the daemon, **fail-closed** (unknown/empty owner → empty
  list, never the whole profile). Invariant #3's "`list_tabs` is the only ungated
  tool" tightens to "owner-scoped at both layers" in broker mode.
- **Owner-scoped `status`.** In broker mode the diagnostic ring (recent tool
  outcomes + last error) is scoped per caller: a session sees only its own calls,
  never another client's tools, codes, or server-minted `clientId` — the shared
  ring can't become a cross-client activity oracle. Standalone keeps the full view.
- **Focus-theft mitigation.** Agent-created tabs open in a dedicated, **non-focused**
  window (`focused:false`) with `active:false`, kept out of the human's windows so
  automation never steals focus or clutters their workspace; `screenshot`'s
  `bringToFront` is refused in broker mode (`bringtofront_forbidden`). A tabId-less
  `navigate` in broker mode is a **create-own** (a fresh owned tab) rather than a
  clobber of the human's focused tab.
- **New error codes** (with recovery hints): `tab_required` (a tab-touching tool
  called with no tabId in broker mode — the active-tab fallback is disabled),
  `tab_not_owned` (collapses not-yours / never-existed / recycled so it is not an
  existence oracle), `tab_gone` (a tab you owned closed or was recycled),
  `bringtofront_forbidden`.
- **Connection cap, earned-not-grabbed** (`MAX_BROKER_CLIENTS = 16`): the cap
  counts **authenticated** clients. A connection arriving with no free slot is
  refused before auth (no disclosure); half-open handshakes are bounded by a
  separate budget, so a never-hello peer can occupy only a short-lived pending
  slot — never an earned client slot — and can't lock real sessions out (bounding
  resource use against a runaway client, DoS within the same-uid trusted set).
- **Long-lived broker is recognised, not reaped.** A detached broker re-parents to
  PID 1 and would otherwise look like a stale orphan; its pidfile is stamped
  `mode: broker` and its command is detected, so `doctor --kill-stale` and the
  port-reclaim guard report it and leave it running (stop it with `kill <pid>`).

The wire format is **unchanged** — broker mode adds a new internal channel
(broker↔shim envelopes of type `mcp`) and one additive `hello_ack` body field
(`{broker: bool}`); `PROTOCOL_VERSION` stays `1` and the canonical-JSON vectors
are untouched. Standalone mode is byte-for-byte the previous behaviour.

## [0.11.2] — 2026-06-29

### Changed

- **Popup Status tab rebuilt for simplicity.** The most-used screen now leads
  with what matters: a one-line summary (sites allowed · calls in the last
  hour), a prominent **This tab** card with a single **+ Allow this site**
  button, and a new **Recent activity** strip — the last few tool calls
  (✓/✕ + tool + relative time) plus the latest error — so you can tell "it
  threw and the page is wedged" from "merely slow" without opening the Audit
  tab. Settings (keep-awake, capture-console) and Advanced (Daemon URL, tools
  list) are now two clearly-labelled disclosures instead of one catch-all
  "Advanced", so the 0.11.1-fixed console-capture toggle is easy to find. The
  duplicate "add any other domain" box (the Allowlist tab already does this)
  and the bulky stat cards are gone, and Unpair is de-emphasised next to
  Pause/Reconnect. Extension-only — the daemon is unchanged.

## [0.11.1] — 2026-06-25

### Fixed

- **The status popup's "Advanced" section is reachable again** — keep-awake,
  the Daemon URL, the tools list, and 0.11.0's new "capture page console
  errors" toggle. `#status-advanced` carried a `hidden` class (`display:none`)
  since the first public release (v0.2.0) that nothing ever removed, so the
  whole `<details>` was dead. It went unnoticed because every control inside it
  had a working default — until 0.11.0 added the off-by-default
  `captureConsole` toggle, which then couldn't be switched on from the UI (so
  `console_tail` couldn't be enabled). Removed the stray `hidden`; the
  disclosure now shows (collapsed) whenever the extension is paired, and the
  Daemon URL is reachable even while disconnected. Extension-only — the daemon
  is unchanged from 0.11.0.

## [0.11.0] — 2026-06-25

### Added

- **`console_tail` tool — see the page's console errors instead of looping a
  silently-broken page.** A click could succeed, a snapshot could succeed, yet
  the page's JS quietly threw and wedged — with zero signal. `console_tail`
  surfaces recent `console.error`/`warning` + uncaught exceptions per tab as
  `{enabled, entries:[{ts, level, text, origin}], truncated?}`. This is the
  first `chrome.debugger.onEvent` surface in the project, so it is deliberately
  conservative: **opt-in** (a new popup setting, default off — when off the tool
  returns `{enabled:false, entries:[]}`, not an error); the `Runtime.enable`
  that turns events on is issued **lazily and only when the setting is on**,
  never on the unconditional `attach()` hot path; the buffer is a bounded
  per-tab ring (≤50 entries × ≤1024-char text) cleared on tab close / debugger
  detach; and reads are **origin-filtered to the allowlist** (each entry tagged
  with its producing-script origin from the event stack trace, fail-closed on an
  unknown origin) so a tab that navigated cross-origin while buffering can't
  leak a non-allowlisted origin's console. Capture starts at the first attach
  with the setting on — no history replay. Pure CDP event subscription: no
  `Runtime.evaluate`, no interpolation.
- **Tool errors can carry structured `detail` — `select_option`'s not_found is
  the first.** A failure's rich data (for `select_option`, the available
  options + the missing keys) was collapsed into English prose, forcing the
  agent to regex the option list back out of the message. `BridgeError` now
  takes an optional `detail` that rides the tool_result error body (additive
  key — the MAC covers the body wholesale, so `PROTOCOL_VERSION` stays 1) and
  the MCP layer appends it as a compact, parseable `detail: {…}` JSON line under
  the error (the human line + recovery hint are unchanged). `select_option`'s
  not_found populates `detail={missing, available:[{value,label}]}` (already
  capped at 50 options) so the agent can re-issue programmatically. By
  construction `detail` carries only structural metadata — `<option>`
  value/label, keys, counts, indices — **never a value read from a node**, so it
  opens no password-readback channel (tests pin that the password-gated paths
  populate no detail, and that only not_found among select failures does). An
  oversized detail is dropped rather than truncated into unparseable JSON.
- **`status` now carries a recent-call ring + last error for stall
  attribution.** "It just timed out" gave a loop nothing to act on. The daemon
  now keeps a small bounded ring (`LAST_CALLS_MAXLEN`=10) of recent tool
  **outcomes** and surfaces them via the existing `status` builtin:
  `lastCalls:[{tool, ok, ms, code?}]` (oldest→newest) plus
  `lastError:{tool, code, error}` (or null). It records outcomes only — tool
  name, ok, integer wall-clock ms, and the `BridgeError` code — and **never the
  args** (which for `fill`/`key_type`/`send_keys` carry credentials; a test
  enforces no leak), with the error string capped. `status` stays a pre-lock
  builtin (it still answers `connected:false` with no extension and never
  queues behind a running call), and is itself never recorded.
- **`hover` tool — pointer hover without a click.** CSS `:hover`-only dropdown
  menus, tooltips and "show actions on row hover" UIs were reachable only by
  clicking something first (which often dismisses or mis-activates). `hover`
  issues just the `Input.dispatchMouseEvent{mouseMoved}` step `mouse_click`
  already sends as its hover preamble — no press/release, so nothing is
  activated (strictly weaker than a click). Target is a selector/@eN (auto-aimed
  with the same overlay diagnostics as `mouse_click` — `covered`/`hitTargetRef`)
  or explicit viewport `x`/`y`; pair with embedded `waitFor` to
  hover→wait-for-menu in one call. The `:hover` state is transient (a synthetic
  mouseMoved holds it only until the next move). `mouse_click` and `hover` now
  share the pure `parsePointerTarget` disambiguation and the
  `validateViewportPoint` guard.
- **`scroll` tool — deterministic, predicate-less scrolling.** `reveal` only
  scrolls while hunting a target predicate and stops the moment it matches, so
  there was no way to "just page down to trigger a lazy-load / infinite-scroll
  feed" or "bring this element into view" without `evaluate`. `scroll` fills the
  gap: `selector` → `scrollIntoView({block:'center'})`, or scroll the page (or a
  `selector` container) by a `dx`/`dy` delta (negatives scroll up/left) or
  `to:'top'|'bottom'`. The result `{x, y, scrollHeight, atBottom}` tells a
  lazy-load loop when it has bottomed out. Structured CDP only — fixed
  `SCROLL_BY_PROBE`/`SCROLL_INTO_VIEW_PROBE` literals with the deltas and the
  `to` keyword carried as structured `callFunctionOn` arguments (never
  interpolated, the blessed `SCROLL_STEP_PROBE` shape), so no per-domain
  `evaluate` flag; allowlist-gated; the `@eN` ref space is untouched.

- **`get_state` tool — a cheap single-element liveness/visibility/box/text
  probe.** The dominant cost in an automation loop is verification: after
  every action the only way to ask "is `@e5` still there / visible / did its
  text change / where is it now" was to re-`snapshot` the whole page (tens of
  KB, a full `@eN` ref-space reset) and re-find the element. `get_state`
  answers that in one tiny round-trip and — critically — never throws for a
  vanished node: a missing element returns `{exists:false, reason}`
  (`not_found` for a CSS miss, `unknown_ref` for an `@eN` this tab never
  minted or lost on navigation, `detached` for a ref whose node died), so it
  is safe to poll instead of ending a loop on `bad_ref`. A hit returns
  `{exists:true, visible, tag, text, box?, inViewport?, ref?, role?, name?}`
  with `box`/`inViewport` in viewport-relative CSS px (the same coordinates
  `mouse_click`'s `x`/`y` take). Structured CDP only — a FIXED probe literal
  with the text cap as its sole structured argument (the same trust shape as
  `read_text`), so no per-domain `evaluate` flag — allowlist-gated, mints no
  refs, and reads **no** input `.value` (it cannot expose a password field's
  contents).
- **CDP debugger-attach failures now carry a stable, classified error code.**
  Every tool attaches the debugger first; when that failed the raw Chrome
  string ("Cannot access a chrome:// URL", "Another debugger is already
  attached…", "No tab with given id…") propagated code-less, so an autonomous
  loop had nothing to branch on and would retry blindly. `attach()` now maps
  the rejection (`cdp.ts:classifyAttachError`) to `attach_forbidden_url`
  (restricted page — give up), `attach_debugger_conflict` (DevTools/another
  client/tab mid-drag — retryable), `attach_target_closed` (tab gone — drop
  this tabId), or `attach_failed` (anything else, original text preserved).
  Best-effort overlay: Chrome's wording isn't a stable API, so an unmatched
  message still surfaces as `attach_failed` rather than being swallowed, and
  the echoed text is capped at 200 chars (it can embed a page URL). The
  existing "already attached → assume it's our own prior attachment, proceed"
  behaviour is unchanged.
- **Embedded `waitFor` outcomes now carry a `reason` on the not-found path.**
  The embedded wait folds its errors into the result (the action it followed
  already succeeded, so a wait blow-up must stay non-fatal), which meant a
  typo'd CSS selector (permanent), a stale `@eN` after a re-render
  (re-snapshot), and a not-yet-present element (retry) all collapsed into the
  same `{found:false}` — so an agent would burn a full 30 s poll on a condition
  it had itself malformed. `WaitOutcome` gains `reason?:
  'timeout'|'bad_ref'|'invalid_selector'|'error'` (`poll.ts:classifyWaitError`):
  `timeout` from `pollFor` (so standalone `wait_for` gets it for free), the
  others derived in the embedded path's catch. No wire change — `reason` rides
  the existing tool-result data, not the envelope, so no canonical-vector
  regeneration.
- **Tool errors now carry a machine-readable recovery hint.** A frozen
  daemon-side table (`error_taxonomy.py`) keyed by the stable error codes
  appends one compact `hint: retryable=yes|no; …` line after the existing
  `Error [code]: message` text (the human line is unchanged), so a tight
  autonomous loop can branch "when I see code X do Y" — retry a stale `bad_ref`
  after a fresh snapshot, give up on a `domain_not_allowed` (the user must
  allowlist it), open a custom combobox with `click` on `wrong_element`, and so
  on — across every tool with zero per-tool wiring. The hints describe only
  user-driven popup steps or structured-tool alternatives and never advertise
  `allowPassword`/`allowEvaluate` as automatic actions (a test enforces this);
  another test pins the table's keys to the real thrown-code universe so a
  renamed code can't leave a dead hint behind. Codes that are success-not-error
  (`wait_for`/`settle` returning `found:false`) deliberately have no entry.

## [0.10.0] — 2026-06-19

Connection-reliability pass: the bridge would intermittently go "now it
works, now it doesn't" because the MV3 service worker slept between tool
calls (dropping the socket) and then sat out a 30 s reconnect backoff —
while diagnosing it meant reading `lsof` and the worker console.

### Fixed

- **The service worker no longer sleeps mid-session and silently drops the
  WS.** While connected the extension now sends an application-level `ping`
  every 20 s; the daemon answers `pong`. WebSocket traffic resets MV3's ~30 s
  idle timer (Chrome 116+), so the worker — and the socket — stay alive
  between tool calls instead of being torn down and rebuilt on the next
  action. A recurring `chrome.alarms` keep-alive (0.5 min) is the backstop:
  if Chrome suspended the worker anyway, the alarm wakes it and reconnects,
  so the connection self-heals without waiting for the user to act. The
  daemon's existing `ping`/`pong` handlers (previously dead code, "reserved")
  are now the live keep-alive path.
- **Reconnect backoff is short for the loopback daemon.** The cap dropped
  from 30 s to 5 s (`RECONNECT_MAX_MS`): the daemon is on `127.0.0.1` and its
  common outage is a sub-second Claude-Code restart window, so a 30 s cap left
  the popup looking dead long after the daemon was back. Opening the popup now
  also fires an immediate reconnect attempt (once per disconnected episode)
  instead of sitting through the remaining backoff.
- **The popup can no longer show a stale "connected".** It polls the live
  status every 2 s while open, so a worker that was suspended (and therefore
  pushed no status update) can't leave a misleading green state on screen.

### Added

- **`doctor` reports live extension connectivity and the last rejected
  handshake.** A long-lived daemon now keeps a volatile
  `daemon-<port>.status.json` next to its pidfile, rewritten on every
  connect / disconnect / rejected-handshake. `doctor` reads it (cross-checking
  the writer PID against the process actually listening on the port, mirroring
  its pidfile check, so a stale or PID-reused snapshot is ignored) and prints
  `extension: connected (for Ns)` or `extension: NOT connected` plus
  `last rejected handshake: …`. This turns the previously console-and-`lsof`-
  only diagnosis — e.g. an extension paired with the wrong secret — into an
  up-front line. The file never holds secret material; the handshake reason is
  daemon-authored or a `ProtocolError` string, capped defensively.

## [0.9.0] — 2026-06-19

### Added

- **`select_option` tool — drive native `<select>` dropdowns reliably.** A
  native `<select>`'s popup is drawn by the OS menu layer, not the page
  renderer, so CDP `Input.*` events never reach it (keys ignored, `Escape`
  dismisses) — there was no working way to choose an option. `select_option`
  does what every mature framework does: it sets the selection in the DOM and
  fires bubbling `input` + `change`, never opening the popup. Choose by `value`,
  `label` (visible text), or `index`; pass an array for `<select multiple>`.
  Single-select uses the native `HTMLSelectElement` value setter (the React-safe
  path `fill` uses); multi-select sets `option.selected`. Allowlist-gated and
  needs **no** `allowEvaluate` — the function body is a fixed literal and the
  choice travels as a structured `callFunctionOn` argument (same trust shape as
  the aim probes). Errors: `wrong_element` for non-`<select>` targets (custom JS
  comboboxes like react-select/MUI live in the DOM — keep using
  `click`/`find`/`reveal` for those, and the message says so), `not_found`
  (lists the available options), `bad_args` for a disabled option/select or an
  array against a single-select. The matcher (`planSelection`) and arg parser
  (`buildSpec`) are pure and unit-tested.

## [0.8.1] — 2026-06-17

Robustness + correctness pass, driven by real-session feedback on 0.8.0:
daemon process/connection handling, the `fill` footgun, and hardening of the
new SPA tools.

### Added

- **`snapshot` (compact) and `find` surface an input's `type`.** A field whose
  accessibility role reads `textbox` but is actually `<input type=password>` is
  now visible (`type: "password"`) before you act on it, so a mislabelled ref
  is no longer a surprise at fill time. DOM-sourced snapshots only (the a11y
  path can't read it cheaply); the field value itself is still never exposed.

### Fixed

- **The daemon no longer proliferates when the port is held.** A startup
  single-instance guard probes the bind before serving: it reclaims the port
  from an *orphaned* sallyport daemon (parent died — a dead session's leftover,
  SIGTERM + re-probe) or refuses to start with a clear message naming the
  holder, instead of spawning a second daemon that fails to bind deep in an
  async task and lingers as a zombie fighting for the port. A live-session
  daemon or a non-sallyport process is never auto-killed.
- **`status` reflects real WebSocket liveness.** `connected` now reads the
  socket's protocol state (`OPEN`) instead of a merely-non-null reference, so a
  half-open / closing connection reports `connected: false` rather than lying
  `true` just before a tool call fails with `extension is not connected`.
- **`fill` (method=value) no longer silently no-ops on React-controlled
  inputs.** After setting `.value` it reads the value back; if a framework
  reverted it, it auto-falls-back to the keyboard-level `insertText` path (the
  result then carries `mode: "insertText"`, `fallbackFrom: "value"`) instead of
  returning `ok: true` on an empty field. The password gate still runs first,
  so the fallback can't slip text into a password field.
- **`settle` no longer reports `settled: true` when the quiescence probe never
  yields a reading.** A value-less probe response (page-side eval threw, so
  `Runtime.evaluate` returned no value) was substituted with a fixed
  `{n:-1,len:-1}` sentinel, so two consecutive failures compared equal and
  falsely satisfied the stability window. A reading-less tick now conservatively
  restarts the window, so `settle` can only succeed on two genuine equal
  readings and otherwise falls through to `settled: false` at the cap. The
  per-tick decision is extracted as the pure `advanceSettle` and unit-tested
  (this also indirectly hardens `reveal`, whose inter-step adaptive settle reuses
  it).

### Changed

- **MCP schema descriptions tightened to match handler output:** `reveal`'s
  `source` is marked optional (returned only on the found path), `settle`
  documents the `stableMs` cap (≤10 000), and `find` documents the optional
  `truncated` flag (set when the underlying snapshot was capped).
- **`reveal`/`find` arg parsing and `reveal`'s stall heuristic extracted into
  pure, unit-tested helpers** (`parseMaxSteps`/`scrollStalled` in `poll.ts`,
  `parseLimit` in `match.ts`) — no behaviour change, closing the test gap on the
  documented `limit ≤50` / `maxSteps ≤40` caps and the scroll-end detection.

## [0.8.0] — 2026-06-17

SPA-robustness release: three generic, site-agnostic tools that make heavy
single-page apps (Telegram Web, Threads) reliably driveable — semantic
location, virtualized-list reveal, and DOM-quiescence waiting. All reuse the
fixed serialized-probe pattern (agent input only as structured arguments,
never interpolated), stay behind the allowlist, and need no `allowEvaluate`,
so the trust model is untouched.

### Added

- **`find` — semantic locator** — snapshot the page and return `@eN` refs of
  interactive elements matching a predicate (`role` exact or one-of, `name`
  substring / `nameExact`, `value`), ranked exact-name-first and capped by
  `limit`. Replaces guessing brittle CSS against framework-hashed classnames
  on SPAs. The match runs extension-side over the snapshot's flat element list
  (`match.ts`) — `find` adds no page probe of its own, so it needs no
  `allowEvaluate`. Empty matches is a normal not-found, not an error.
- **`reveal` — scroll a virtualized container until a target appears** — so
  off-screen list items (older chat messages, feed posts) that have no `@eN`
  become reachable. Re-resolves the `container` and re-snapshots each step;
  terminates on found, stall (reached the end), `maxSteps` (≤40), or
  `timeoutMs` (≤30 000). Uses a fixed scroll probe with the direction as a
  structured argument (no `allowEvaluate`); scrolls the page as a side effect
  (within `mouse_click`'s precedent).
- **`settle` — DOM-quiescence wait** — wait until the DOM stops changing for
  `stableMs` (element count and body size both steady), the adaptive
  replacement for a blind sleep after an action on a busy SPA. Fixed
  quiescence probe (reads only `.length`, never field content), polls every
  250 ms up to `timeoutMs` (≤30 000). A page that never quiesces (live feed,
  animation) returns `settled: false` at the cap — not an error.

### Changed

- **`snapshot`'s a11y-vs-DOM tree-building extracted into `buildSnapshotTree`**
  (no behaviour change) so `find` and `reveal` reuse the exact same decision
  and per-tab ref choreography instead of duplicating it.

## [0.7.0] — 2026-06-12

Loop-efficiency release: an agent iterating on a schedule pays per
round-trip (a whole model turn each) and per result byte — this release
attacks both.

### Added

- **Embedded `waitFor` on `navigate`, `click`, `mouse_click`, `fill`** —
  action + wait-for-its-effect in ONE call: after the action succeeds, the
  extension polls (same engine as `wait_for`, shared `poll.ts`) until a
  selector/text is present — or gone, with `absent: true` — and the result
  gains `wait: {found, elapsedMs}`. A wait timeout or a wait error (stale
  ref, bad CSS) never fails the action itself; it is folded into the `wait`
  field. This halves the calls of the dominant act→wait→act loop pattern.
- **`wait_for` gains `absent: true`** — wait until the selector/text is
  GONE (spinner finished, modal closed, message left the outbox).
- **`snapshot` gains `selector`** — scope the snapshot to one subtree (CSS
  or `@eN`; always a DOM walk, `source: 'dom'`). On chat-style SPAs,
  snapshot just the panel being worked (dialog list, composer) instead of
  the whole page; combines with `compact` for the smallest possible result.
- **`status` tool** — instant daemon/extension health check answered by the
  daemon itself: no browser round-trip, and it deliberately does NOT queue
  behind the per-call lock, so it answers even while a slow tool call is in
  flight. Returns `{connected, version, port, pendingCalls, uptimeS}`. Loop
  preflight: `connected: false` → skip the browser work instead of burning
  a 60 s timeout. Works with `sallyport-daemon exec status` (no extension
  wait).

### Changed

- **`read_text` caps output at 20 000 chars by default** (override with
  `maxChars`); a cut result carries `truncated: true` + `totalChars`.
  Whole-page reads on chat SPAs ran to 60 KB+, blowing the MCP tool-result
  budget into a file detour.

## [0.6.0] — 2026-06-12

### Added

- **Keep-awake: driven tabs no longer freeze in the background.** Chrome
  freezes background tabs and (on macOS) fully-occluded windows — JS stalls,
  pages stop loading, dispatched clicks sit in a dead queue the moment the
  user looks at another window. On every tool call the extension now
  re-asserts `Page.setWebLifecycleState('active')` +
  `Emulation.setFocusEmulationEnabled(true)` on the attached tab:
  the tab stays unfrozen and believes it is focused, so SPA
  "I'm in background" logic stays off. Best-effort (older Chrome degrades
  to the previous behaviour); the effect ends at debugger detach. Paint is
  deliberately not covered — `visibilityState` stays `hidden`, so
  `screenshot` still wants a visible tab (`tab_not_visible` /
  `bringToFront`). Side effect worth knowing: a page that believes it is
  active behaves like one (Telegram sends read receipts / presence during
  automation) — new popup toggle **Advanced → keep automated tabs awake**
  (default on) turns it off.
- **`mouse_click` auto-aims around partial overlays.** Instead of always
  clicking the geometric center, the probe (pure `aim.ts`, unit-tested,
  still a fixed literal) hit-tests the center plus four points pulled
  toward the corners and clicks the first one where the target is actually
  the topmost element — badges/ripples/avatars covering the center no
  longer eat the click silently.
- **`mouse_click` mints a ref for the covering node.** When every probe
  point is covered, the result now carries `hitTargetRef` — a real per-tab
  `@eN` for the overlay (alongside the textual `hitTarget`), so "click the
  thing that ate it" is a single follow-up call instead of a dead end.
- **`mouse_click` accepts explicit coordinates** — `x`/`y` (viewport CSS
  px, mutually exclusive with `selector`) as the manual escape hatch: aim
  from a `screenshot` region or the hit diagnostics. Points outside the
  viewport are rejected with `bad_args` (CDP would silently drop them);
  the result reports what sat under the point.
- **README: Troubleshooting rows for frozen/occluded tabs** — the keep-awake
  toggle, Chrome's "Always keep these sites active" exception, occlusion
  flags, and why a sliver of visible window is enough for screenshots.

## [0.5.1] — 2026-06-12

### Fixed

- **`snapshot`'s DOM fallback now triggers on suspiciously sparse a11y trees,
  not only empty ones.** After a hash-navigation in Telegram Web K the page
  was fully rendered but Chrome kept a stale a11y tree whose single
  "interactive element" belonged to a third-party extension — one ref is
  "formally interactive", so the 0.4.0 fallback (zero refs) never fired.
  In auto mode, fewer than 4 interactive elements now runs the DOM walk as a
  cross-check and whichever side finds more actionable elements wins (ties
  keep a11y — richer semantics; a cross-check failure never loses a working
  a11y tree).

### Added

- **`mouse_click` reports where the events actually landed.** The measure
  probe (still a fixed literal) now hit-tests the click point with
  `elementFromPoint` from the element's own root (open shadow trees resolve
  to the inner node). When the topmost node there is not the target or one
  of its descendants, the result carries `covered: true` and a `hitTarget`
  descriptor (tag#id[aria-label]). Diagnostic only — the click is dispatched
  either way, since the covering node may be the app's legitimate
  event-handling layer, but a click that "did nothing" now says who ate it.

## [0.5.0] — 2026-06-12

### Added

- **`screenshot` fails fast on hidden tabs instead of hanging 60 s.** Chrome
  freezes the renderer of background tabs and occluded windows, so
  `Page.captureScreenshot` waits for a frame that never comes and the call
  dies at the daemon's 60 s timeout. The extension now probes
  `document.visibilityState` first (a fixed literal, no agent input — same
  trust shape as the other fixed probes) and returns a structured
  `tab_not_visible` error immediately. New opt-in `bringToFront: true`
  activates the tab via `Page.bringToFront` before capturing — explicit
  because it visibly steals the user's tab/window focus.
- **`snapshot` gains `compact: true`** — returns a flat `elements` list of
  just the actionable elements (`{ref, role, name, value?}`) instead of the
  full tree. On text-heavy SPAs this shrinks the result by an order of
  magnitude when the agent only needs something to click.
- **`doctor` names the process holding the port** — PID, uptime, command
  (via `lsof`/`ps`, best-effort), and the daemon version + start time from
  the new diagnostic pidfile (`daemon-<port>.pid` next to the secret,
  written by long-lived daemons, removed on clean shutdown). Orphaned
  holders are flagged as such.
- **`doctor --kill-stale`** — SIGTERMs orphaned `sallyport-daemon` processes
  (parent is PID 1, i.e. the session that spawned them is dead). Daemons
  whose parent is alive are listed but deliberately left running; survivors
  of SIGTERM are reported, never SIGKILLed automatically.

### Changed

- **`snapshot`'s a11y tree is drastically smaller.** `InlineTextBox` nodes
  (per-line layout fragments duplicating their parent's text), empty leaves,
  and text children that merely repeat the parent's accessible name are now
  always pruned — they carry nothing the agent can act on, and on real SPAs
  they were most of the payload (Telegram Web K: 63 KB → a few KB). The
  builder moved to `extension/src/tools/axtree.ts` (pure, unit-tested).
- **`mouse_click` dispatches the full pointer sequence** — `mouseMoved`
  (hover) → press → release with human-ish delays (30/60/80 ms) and
  `pointerType: 'mouse'`, instead of a bare instantaneous press+release.
  SPAs that gate navigation on a complete pointer sequence (React routers)
  rejected the old shape.
- **The daemon shuts itself down when its parent process dies.** Stdin EOF
  remains the primary lifecycle signal, but if the MCP client crashes while
  another process still holds the write end of the stdin pipe, EOF never
  arrives — the daemon used to linger as a zombie holding the port and
  running stale code. A watchdog now detects re-parenting to PID 1 (poll
  every 5 s) and triggers the normal clean shutdown. Daemons deliberately
  started under init/launchd are exempt.

## [0.4.0] — 2026-06-12

### Added

- **`wait_for` tool** — wait until a CSS selector / `@eN` ref is present and
  visible, and/or until the page's visible text contains a substring, polling
  every 250 ms up to `timeoutMs` (default 10 s, capped at 30 s — safely under
  the daemon's 60 s request timeout). Replaces blind `sleep`s between
  actions. A timeout returns `{found: false}` rather than an error, so the
  agent can decide what to do next. Selector presence is checked with
  structured CDP only (`DOM.querySelector` + `DOM.getBoxModel`); the text
  probe reuses `read_text`'s fixed function. Allowlist-gated.
- **`snapshot` DOM fallback for a11y-blind SPAs.** When the accessibility
  tree exposes no interactive elements (Telegram Web K renders an essentially
  empty tree), `snapshot` now falls back to walking the DOM — visible text
  plus interactive elements (tag/ARIA-role/contenteditable/tabindex
  heuristics) with the same per-tab `@eN` refs, so `click`/`fill`/`read_text`
  work unchanged. The walker (`extension/src/tools/domtree.ts`) is a FIXED
  serialised literal with no agent input interpolated — the same trust shape
  as `fetch_in_page`'s fixed body, so it does not require the per-domain
  `evaluate` flag. It descends open shadow roots, prunes hidden /
  `aria-hidden` subtrees, reads only the `value` *attribute* of text inputs
  (never live values, never passwords), and caps output (400 refs / 2000
  nodes / 200 chars per fragment) with a `truncated` flag. The result gains a
  `source` field (`'a11y'` | `'dom'`); `mode: 'auto' | 'a11y' | 'dom'`
  forces a path.
- **`fill` gains `method: 'insertText'`** — clears the field (select-all +
  `execCommand('delete')`, with a native-setter fallback) and types the value
  through CDP `Input.insertText`, producing real input events. Use it for SPA
  editors that ignore programmatic `.value` or concatenate texts (Telegram,
  Slack, draft.js). The password gate applies exactly as before; the value
  itself never enters the fixed clear function — it travels only through
  `Input.insertText`. Default `method: 'value'` is unchanged.
- **`screenshot` gains `maxWidth` and `region`.** `maxWidth` downscales the
  capture to at most that many CSS px wide; `region` crops to a
  viewport-relative rectangle (`getBoundingClientRect` coordinates),
  intersected with the viewport. Both map to `Page.captureScreenshot`'s
  `clip` (math in `extension/src/tools/clip.ts`, unit-tested).

### Changed

- **`screenshot` results are now a native MCP image content block** instead
  of base64 inside a JSON text blob — MCP clients (Claude Code) render the
  image directly, eliminating the save-to-file → decode → read-image detour.
  A short text line with format and approximate byte size accompanies the
  image. `sallyport-daemon exec screenshot` still prints the JSON shape with
  the blob truncated, as before.

## [0.3.3] — 2026-06-11

### Security

- **`navigate` now refuses to replace a non-allowlisted tab.** Reusing an
  existing tab destroys whatever it holds, but `navigate` only checked the
  *target* URL — so an agent that found a banking/email tab or an in-progress
  form via `list_tabs` could discard it behind the allowlist's back by
  navigating it to an allowlisted URL, the exact loss `close_tab` is gated
  against (invariant #12). It now refuses with `domain_not_allowed` when the
  tab being replaced is real content that isn't itself allowlisted. Blank
  tabs (`about:blank` / new-tab) and `chrome://` / `edge://` pages are
  unaffected (the latter still open the target in a fresh tab), and
  `newTab=true` remains the escape hatch. Regression tests added.
- **`fill`'s password gate now reads the `type` attribute from the browser
  DOM, not page JS.** The gate probed `this.type` via an in-page function; a
  hostile *allowlisted* page could shadow `type` with a throwing getter so the
  probe returned `undefined` and the gate passed — text was typed into the
  password field and (because `allowPassword` stayed false) written to the
  audit log in cleartext. `fill` now resolves the node and reads its `type`
  attribute via CDP `DOM.getAttributes`, which page JS cannot shadow with a
  throwing or lying accessor, and fails closed if the node can't be read.
  `SECURITY.md`'s incorrect claim that `fill` was already immune is corrected;
  `key_type` / `send_keys` retain the documented in-page-getter blind spot.
  Regression tests added.

### Fixed

- **The extension now rejects a fractional `ts` on the wire.** `crypto.ts`
  accepted any numeric `ts` while the daemon requires an integer
  (`isinstance(ts, int)` in `protocol.py`), so the two halves disagreed on
  which frames are well-formed. Both signers only ever emit integer seconds
  (`Math.floor` / `int(time.time())`), so this rejects no legitimate frame; it
  closes a latent cross-language conformance gap. Regression test added.
- **Remaining stale-guard races in the extension's connection state machine.**
  Same class as the `open`-handler race fixed in 0.3.2 (state checked before
  an `await`, mutated during it), now closed for every such window in
  `bridge-connection.ts` via a connection-lifecycle epoch counter plus a
  synchronous session-local `paused` flag:
  - `pause()` landing during `start()`'s storage reads no longer loses to the
    stale settings snapshot — the bridge can no longer end up `connected`
    while `settings.paused` is true;
  - `unpair()` landing during `start()` no longer lets the stale secret local
    be re-imported into the signer and reconnect as if still paired;
  - a scheduled backoff retry that resumes after a successful reconnect no
    longer stomps state to `disconnected` and opens a rival socket (which the
    daemon would reject with 1008 while the live one sat orphaned, stranding
    subsequent tool results);
  - an orphaned socket's late `error` event no longer overwrites the
    `lastError` of the attempt that replaced it.

  All internal-only (not reachable by a remote peer); four regression tests
  added.

## [0.3.2] — 2026-06-09

### Fixed

- **Reconnect race in the extension's WS `open` handler.** The orphan guard
  (`if (this.ws !== ws) return`) ran before the `await signer.sign('hello')`,
  but a user-triggered `reconnectNow()` during that await could swap in a
  fresh socket — and the stale handler would then flip state to `connected`
  on the dead socket and clear the *new* socket's reconnect timer. The handler
  now re-checks ownership after signing. Internal-only (not reachable by a
  remote peer); regression test added.

### Security

- **Nonce cache survives reconnects to the same daemon.** `Signer.setSecret`
  is now a no-op when the secret is unchanged, so a reconnect (daemon restart,
  network blip, popup Reconnect) no longer wipes the replay cache. Previously
  every `connect()` cleared it, briefly reopening the ±30 s replay window on
  the extension side. The window is now bounded by service-worker lifetime
  only. Exploitability was already "very low" (loopback capture needs local
  root; the daemon's process-lifetime cache catches the real replays) — see
  `SECURITY.md`. Regression test added.

## [0.3.1] — 2026-06-08

### Fixed

- **`list-tools` no longer creates the secret as a side effect.** The command
  is documented as an offline catalogue print, but `amain()` loaded/created
  `~/.config/sallyport/secret` before dispatching it — so a first-time
  `sallyport-daemon list-tools` silently generated an HMAC secret (chmod 600,
  never printed, no network — but an undocumented credential write). It now
  returns before touching the secret file. Regression test added.

### Packaging

- **sdist no longer ships the test suite.** `tests/` resolves the shared
  cross-language fixture at repo root (`fixtures/canonical-vectors.json`),
  which is outside the package, so the tests could never run from an sdist
  (`pip download` + `pytest` errored with `FileNotFoundError`). The sdist now
  ships `src` + metadata + docs only.

## [0.3.0] — 2026-06-08

### Packaging

- **Daemon published to PyPI as `sallyport`** (`pip install sallyport`; the
  package installs the `sallyport-daemon` command). `pyproject.toml` carries
  full metadata (SPDX `license = "MIT"` + `LICENSE`, readme, authors,
  keywords, classifiers, `[project.urls]`); a daemon-focused `daemon/README.md`
  is the PyPI long-description. Build (hatchling) + `twine check` pass for both
  sdist and wheel.
- **Publish via PyPI Trusted Publishing (OIDC)** — `.github/workflows/publish.yml`
  builds and uploads on a published GitHub Release (or manual dispatch) with
  no API token stored in the repo; the publish job is scoped to `id-token:
  write` and runs in a `pypi` environment. Actions are SHA-pinned.

### Security / CI

- **Repository supply-chain hardening.** GitHub Actions in `ci.yml` are now
  pinned to full commit SHAs (with `# vX.Y.Z` comments Dependabot keeps
  current) instead of mutable tags, `actions/checkout` runs with
  `persist-credentials: false`, the workflow has least-privilege
  `permissions: contents: read`, and a `concurrency` group cancels superseded
  runs.
- **Dependabot** (`.github/dependabot.yml`): weekly update PRs for the daemon
  (pip), extension (npm), and the workflow actions, plus GitHub's automatic
  security-update PRs (vulnerability alerts enabled).
- **CodeQL** (`.github/workflows/codeql.yml`): `security-extended` static
  analysis for Python and JavaScript/TypeScript on push, PR, and weekly.
- **Repo settings**: secret scanning + push protection on, private
  vulnerability reporting enabled, `main` protected against force-push and
  deletion, unused wiki/projects disabled.
- **Dev-dependency advisories cleared** (build/test tooling only — none ship
  in the daemon or extension artifact, and none is reachable in how the
  project uses the tools): `vitest` 2 → 4.1 (UI-server arbitrary-file-read,
  critical), `esbuild` → 0.27 (dev-server request advisory), `vite` → 8 via
  vitest (path traversal). Two new unit tests (nonce-cache eviction in
  `crypto.ts`, malformed-pattern path in `allowlist.ts`) restore the per-file
  coverage gates under vitest 4's stricter v8 remapping — thresholds were
  raised back, not lowered.

## [0.2.0] — 2026-06-08

### Added

- **`sallyport-daemon doctor` subcommand.** Runs the four checks that actually
  block a working bridge — Python ≥ 3.10, secret file present, secret-file
  permissions (0600), and port availability on the loopback host — prints a
  clear OK/FAIL line for each, then prints the pairing block and the next
  steps. Exits 0 when everything passes, 1 otherwise. It speaks no MCP and is
  non-interactive, so it's safe to run in any shell (even alongside a live
  Claude Code session). This is the recommended first stop when onboarding or
  when a connection won't come up — it turns "address already in use" and
  missed-the-stderr-banner into legible, actionable output. Covered by
  `test_main.py::test_doctor_*`.

### Fixed

- **Security hardening (from a thorough security review):** the review
  confirmed the trust boundary is sound — no cross-domain bypass, no
  secret-less escalation — and surfaced a handful of scope-narrowing and
  hygiene gaps, now closed:
  - **Shadow-DOM password gate.** `key_type` / `send_keys` probed
    `document.activeElement`, which retargets to the shadow *host*, so a
    focused `<input type=password>` inside an **open** shadow root slipped the
    gate (`fill` was already safe — it probes the node directly). The probe now
    descends `.shadowRoot.activeElement` through open roots. Closed shadow
    roots and cross-origin iframes remain documented blind spots
    (`SECURITY.md`). (`extension/src/tools/keyboard.ts`)
  - **Allowlist port-blindness.** The matcher compared only host, so an
    allowlisted hostname authorized *any* port, and `validatePattern` accepted
    a port qualifier it then silently ignored — a false sense of scoping. A URL
    pattern with an explicit port (`https://host:8443/*`) now matches only that
    port; a no-port URL pattern matches only the scheme's default port;
    host-only patterns still match any port by design (so `localhost` reaches
    `localhost:3000`), now documented. (`extension/src/allowlist.ts`)
  - **Typed passwords in the audit log.** `fill` / `key_type` / `send_keys`
    with `allowPassword=true` wrote the credential verbatim to
    `chrome.storage.local` (exportable from the popup). The typed value is now
    redacted to a length placeholder before the audit write — including a
    non-string credential (a numeric PIN; the tools `String()`-coerce before
    typing, so the audit must too) and a value from a *rejected* attempt into
    a password field. Values typed into non-password fields are still recorded
    (the point of a visible trail). (`extension/src/storage.ts`, `tools.ts`)
  - **Secret-directory hygiene.** `~/.config/sallyport` is now created `0700`
    under a tight umask, a symlink at the secret path is refused on load and
    create, and `check_perms` warns on a group/world-*writable* secret dir
    (a traversable `0755` dir holding a `0600` file is safe and does not nag).
    Matters only on a multi-user host (outside the stated model) but cheap.
    (`daemon/src/sallyport_daemon/secret.py`)
  - **Robustness against an authenticated-but-buggy extension.** A truthy
    non-dict `tool_result` body now surfaces as a clean
    `ToolError(bad_args)` instead of an `AttributeError` reaching the MCP
    caller (`bridge.py`); an `upload` path with a null byte *or a lone
    surrogate* is rejected as `unsafe_path` instead of escaping the
    validator's catch (`ValueError` / `UnicodeEncodeError`) and crashing the
    dispatch loop (`local_tools.py`).
  - **Dependency bounds.** The daemon's `mcp` / `websockets` deps are now
    upper-bounded at the next major (`mcp>=1.0.0,<2.0.0`,
    `websockets>=13.0,<17.0`) so a fresh install can't pull a future
    API-breaking release; a hash-pinned lockfile remains a follow-up.
    (`daemon/pyproject.toml`)
- **Security:** the single-client WS slot is now claimed only **after** the
  peer authenticates: the first frame must be a valid signed `hello`, must
  arrive within 10 s (`hello_timeout`), and browser-page `Origin` headers
  are refused at connect time. Previously `_handle_client` set
  `self._client = ws` on raw TCP/WS connect, before any HMAC check — any
  local process (or a malicious web page opening a cross-origin WebSocket
  to `127.0.0.1`) could silently occupy the slot without knowing the
  secret, denying service to the real extension and probing whether one
  was attached. This contradicted threat-model item 1 in `SECURITY.md`;
  both the doc and the code now state the stronger property. New e2e
  tests: silent-squatter doesn't block the real extension, hello-timeout
  close, browser-origin rejection, `chrome-extension://` origin accepted,
  wrong-secret hello rejected, signed-but-not-hello first frame rejected,
  garbage first frame doesn't claim the slot.
- **Security/wire format:** fixed canonical-JSON divergence between the two
  implementations that made certain MACs unverifiable cross-language —
  a frame whose payload contained an affected value was signed by one side
  and rejected (or never reproduced) by the other, surfacing as a baffling
  60 s timeout. The root cause is that each receiver recomputes the MAC
  from the *parsed wire text*, so the canonical form of every value must
  be byte-identical to what the peer's parser-then-canonicaliser
  reproduces. Divergence classes, all eliminated:
  1. *Float formatting.* Python `repr` and JS `Number.toString` disagree
     on exponent thresholds and padding (`1e-07` vs `1e-7`, `1e-06` vs
     `0.000001`). For non-integral (and ≥1e21) doubles CPython `repr` is
     now the cross-language reference; `protocol.ts` reimplements it
     (`pythonFloatRepr`).
  2. *Integral doubles and the wire.* JS transmits via `JSON.stringify`,
     which renders every integral double below 1e21 as a bare integer
     (`1e16` → `10000000000000000`, `2^60` → `1152921504606847000` —
     shortest digits, not exact digits). The canonical form for integral
     doubles with |x| < 1e21 is therefore exactly those wire bytes on
     both sides: the daemon got a hand-rolled canonical encoder
     (`protocol.py:_format_number`/`_encode_canonical`) that derives the
     same shortest-digit rendering from `repr`, folds `2.0` → `2` and
     `-0.0` → `0`, and accepts ints iff double-exact or already in
     shortest-rendering form — precision-losing ints (e.g. `2^53+1`,
     `10^16+1`) are rejected at signing time rather than silently
     corrupted in the peer's `JSON.parse`. (The first iteration of this
     fix canonicalised `1e16` as `'1e+16'` while the wire carried
     `10000000000000000` — caught in review before release;
     the e2e regression `test_large_integral_numbers_roundtrip` now pins
     the wire path.)
  3. *Key ordering.* `Object.keys().sort()` compares UTF-16 code units,
     putting astral-plane keys before U+E000..U+FFFF; Python `sort_keys`
     compares code points. The extension now sorts by code point
     (`compareCodePoints`).
  4. *Unrepresentable values.* NaN/±Infinity and lone surrogates raise
     `ProtocolError` (Python) / `Error` (TS) symmetrically; the TS side
     additionally matches `JSON.stringify` semantics for `undefined`
     values and `toJSON` (e.g. `Date`), because that is what actually
     goes on the wire. Fail-fast beats fail-weird: the daemon maps
     unserialisable tool *arguments* to `ToolError(code="bad_args")`, and
     the extension answers a tool *result* it cannot sign with
     `ok:false, code:"unserialisable_result"` instead of stranding the
     daemon until its request timeout.
  Verified by a 245k-case bidirectional fuzz (random IEEE-754 bit
  patterns, threshold-stratified magnitudes incl. dense [2^53, 1e21)
  coverage, random astral/BMP key sets) exercising both wire directions:
  zero mismatches. The fixture grows 25 → 49 vectors, pinning every
  divergence-prone case; all 25 pre-existing vectors are byte-identical,
  so the protocol version stays 1 — every frame that verified before
  still verifies.
- **Reliability:** malformed frames can no longer tear down the WS
  connection with a logged traceback; the read loop now skips them as
  documented and in-flight calls survive. Closed paths, each with an e2e
  regression test that asserts the next tool call still round-trips:
  non-JSON text (`json.JSONDecodeError` is a `ValueError`, was only
  half-caught), valid JSON that is not an object, deeply-nested JSON
  (`json.loads` raises `RecursionError` — NOT a `ValueError` — on a ~4 KB
  frame of nested arrays, found in review), a frame with
  valid envelope fields but no `body` key (raised `KeyError` inside
  `Signer.verify`), and a valid-MAC `tool_result` whose `id` is a
  dict/list (unhashable — `_pending.pop(env.id, None)` raises `TypeError`
  on a non-empty pending dict, killing the in-flight call; also found in
  review). `Signer.verify` now requires `body` to be present
  and `id`, when present, to be a string — on both sides (`crypto.ts`
  mirrors the guard). The same guards cover the hello gate and the
  signing path (`bad_args` instead of a hang for absurdly-nested
  arguments).
- **Reliability:** `save_to_file` now wraps `mkdir`/`write_bytes` in a guard
  that turns filesystem failures (read-only volume, permission denied, disk
  full) into a `ToolError` with the new `filesystem_error` code, instead of
  letting an uncaught `OSError` crash the MCP dispatch loop and hang the
  caller. The base64 decode was already guarded this way; this closes the
  matching gap on the write path. New tests mock `Path.mkdir`/`write_bytes`
  raising `OSError`.
- **Reliability:** `exec` mode now cancels its WS server task explicitly
  before awaiting it during shutdown, and suppresses only the expected
  `CancelledError`/`TimeoutError` rather than every exception. Honours the
  documented "never leave the WS task dangling" contract and stops a genuine
  WS-task error from vanishing silently.
- **Reliability:** the extension's WS message handler now `await`s
  `handleEnvelope` inside a try/catch, so a failure in tool dispatch or reply
  signing surfaces as `lastError` instead of an unhandled promise rejection
  (which pollutes the console and, in strict runtimes, can tear down the
  service worker). Mirrors the existing `open`-handler pattern. New
  regression test in `bridge-connection.test.ts`.
- **Correctness:** `fetch_in_page` now validates that every header value is a
  string up front and fails with `bad_args`, instead of JSON-baking a
  non-string into the fetch expression and surfacing a misleading
  `fetch_failed` from the browser's stricter `Headers` validation. Matches
  the tool's declared MCP schema (`headers` values are strings).
- **Build:** restored `ruff` to green — the `save_to_file` sandbox-escape
  branch raised a `ToolError` inside an `except` without `from`, tripping
  `B904` and failing the daemon CI lint step. Now chains with `from exc`,
  matching `validate_upload_paths`.
- **Security:** `save_to_file` sandbox check now uses `Path.relative_to()`
  instead of `str.startswith()`, matching the pattern `validate_upload_paths`
  already uses. The string-prefix approach was vulnerable to edge cases on
  case-insensitive filesystems and prefix-overlap paths (e.g.
  `/sandbox-evil/` matching `/sandbox/`).
- **Security:** `refuse_non_loopback` now uses `ipaddress.ip_address().is_loopback`
  instead of a fixed string set. Correctly handles the full `127.0.0.0/8`
  range, IPv4-mapped IPv6 (`::ffff:127.0.0.1`), and rejects non-IP hostnames
  other than `localhost`.
- **Security:** `_sanitise_filename` now explicitly rejects null bytes (`\x00`)
  instead of relying on Python's `ValueError` at the OS layer.

### Changed

- **CI:** the daemon job now regenerates `fixtures/canonical-vectors.json`
  and fails on any diff (`git diff --exit-code`). A protocol change that
  forgets to re-pin the vectors — or drifts from `protocol.ts` — is now
  caught in CI instead of on the wire. Guards security invariant #1.
- **CI:** added a non-blocking `audit` job that runs `npm audit` (extension
  build/test deps) and `pip-audit` (daemon deps) for visibility. Deliberately
  `continue-on-error` — every current advisory is in dev-only tooling or in
  transitive deps of `mcp` we don't pin directly, so gating merges on them
  would only train people to ignore red. Review the run log when it flags
  something new.
- **Docs:** README setup now states the Python ≥ 3.10 requirement up front,
  adds a `which sallyport-daemon` PATH check, documents `sallyport-daemon doctor`,
  explains that the first-run secret banner is invisible when Claude Code
  spawns the daemon (use `doctor`/`--show-secret`), and adds a troubleshooting
  row for a popup stuck on "Connecting…". The `vitest.config.ts` coverage
  comment now describes what the e2e harness actually exercises rather than
  overclaiming.
- A negative test pins that allowlist patterns reject embedded/mid-label
  wildcards (only a leading `*.` is permitted).
- Popup is now live: it subscribes to `chrome.storage.onChanged` and
  re-renders the panel you're looking at when the underlying audit log,
  allowlist, or settings change. Tool calls flow into the Audit tab as
  they happen; the context-menu "add this site" updates the Allowlist
  and the current-tab widget without a popup re-open. Manual **Refresh**
  becomes a fallback rather than a habit.
- Audit log gains a substring filter (`tool name / url / error text`) plus
  a header summary (`12 events, 2 errors`). The list re-renders live as
  you type. Pure `matchesAuditFilter` in `src/format.ts` with 5 unit
  tests.
- Toolbar icon now surfaces the connection state at-a-glance: red `!` when
  disconnected or unpaired, yellow `…` while connecting, grey `II` when
  paused, and no badge when healthy (silent by design so the user is
  trained to look only when something needs attention). Pure
  `badgeFromStatus` helper in `extension/src/badge.ts`, 5 unit tests.
- Popup Status tab now shows a "current tab" widget — picks up the active
  tab's host, indicates whether it matches the allowlist, and offers a
  one-click "Add `example.com` to allowlist" button when it doesn't. The
  most common pairing-aftermath step ("now let me actually allow the site
  I'm on") drops from 3 clicks + typing to 1 click.
- Settings tab removed entirely; its three pieces (daemon URL, available
  tools list, unpair) folded into the Status tab as a collapsible
  Advanced disclosure plus the already-present Actions row. Three tabs
  instead of four — less for a first-time user to scan.
- Audit log uses relative timestamps ("just now / 30s / 5m / 2h / 3d ago",
  with the exact wall-clock time as a tooltip on hover) so glancing at
  recency doesn't require parsing HH:MM:SS.mmm. Pure
  `formatRelativeTime` in `src/format.ts`, 10 unit tests across that and
  `extractHostname`.
- Inline "✓ added example.com" / "✓ saved — reconnecting" toasts under
  Status and Allowlist actions; auto-fade. Replaces silent state changes.
- Enter key now submits the allowlist quick-add inputs;
  Cmd/Ctrl+Enter submits the pairing textarea (plain Enter stays as
  newline because pasted banners are multi-line).
- Popup UX overhaul aimed at "paste once, it works":
  - Pairing no longer requires manually cutting the base64 line out of
    the daemon's onboarding banner — paste the whole `===`-framed block
    and the popup auto-detects the secret, shows "✓ secret detected
    (32 bytes)" inline, and enables Pair only when a valid candidate is
    found (`extension/src/pairing.ts` + 10 unit tests).
  - Pre-pairing view is now a single onboarding card with 3 numbered
    steps and a `<details>` "Advanced" disclosure for the daemon URL;
    tabs only appear after pairing so first-time users aren't faced
    with four sections of empty state.
  - Connected view replaces the small badge-only status with a
    prominent card (pulsing dot + state title + daemon URL), two
    at-a-glance stats (allowed sites, calls in the last hour) and a
    quick-add field for the allowlist right on the Status tab.
  - "paused" and connection errors no longer linger after a successful
    reconnect — the status card recomputes from the live state on every
    push from the service worker.

### Added

- Right-click → **Add this site to Sallyport allowlist** context menu on any
  http(s) page or link. Adds the host directly from the page without
  opening the popup. Requires `contextMenus` permission (new in
  `manifest.json`). No-op for hosts already in the list — won't duplicate.
- `fetch_in_page` tool — runs `fetch()` from the page's JS context (with
  cookies/auth), returns `{status, contentType, headers, mode, data}`
  where mode auto-selects text vs base64. Allowlist-gated by the page's
  host; does NOT require the per-domain evaluate flag (function body is
  fixed, only URL/method/headers/body are JSON-interpolated). The typical
  use case is "grab an image/binary URL the agent saw on the page".
- `save_to_file` daemon-local tool — writes a base64 blob to
  `~/Downloads/sallyport/<filename>` (override via `SALLYPORT_DOWNLOAD_DIR`),
  with a sandbox: rejects path separators, leading dots, `..` segments,
  >255-char names. Routed locally in `Sallyport.call_tool` — no extension
  round-trip. Pairs naturally with `fetch_in_page`.
- Cross-language canonical-JSON / HMAC fixture (`fixtures/canonical-vectors.json`,
  25 vectors) generated by `fixtures/generate.py`. Both `daemon/tests/test_vectors.py`
  and `extension/test/vectors.test.ts` read this single file and assert
  byte-identical output, locking in wire-format compatibility forever.
  Covers: primitives, empty containers, key ordering with reverse / numeric /
  unicode / emoji keys, three-deep nesting, unicode + emoji / quote /
  backslash / newline strings, edge numbers, full envelopes (`tool_call`,
  `tool_result` ok+error). Any drift on either side becomes a red test.
- `BridgeConnection` extracted into `src/bridge-connection.ts` with full
  dependency injection (storage, alarms, status callback, tool runner,
  WebSocket factory, backoff overrides). `background.ts` is now a thin
  wiring shim.
- 19 unit tests for the connection state machine (basics, lifecycle,
  backoff growth & reset, pair/unpair/pause/resume, regression coverage
  for both Reconnect bugs).
- 18 unit tests for the per-tab ref map (`refs.ts`) — isolation between
  tabs, counter independence, clear/reset semantics.
- 13 unit tests for `storage.ts` — secret/allowlist/settings round-trip,
  audit log rotation at `AUDIT_LIMIT` boundary (load-bearing for popup
  performance), defensive parsing of corrupted storage.
- 11 unit tests for `gates.ts` — allow / domain-reject / evaluate-reject
  / no-url paths with a real `BridgeError` instance check.
- Coverage gates wired into CI:
  - Daemon: `pytest-cov` with `--cov-fail-under=80` (branch coverage on).
    Current floor 80 %, baseline 81 %.
  - Extension: `@vitest/coverage-v8` with per-file thresholds on the units
    that have unit tests (`protocol.ts` 95 %, `crypto.ts` 90 %,
    `allowlist.ts` 95 %). The chrome-API-bound modules are covered via the
    daemon's e2e pytest harness on the wire and are deliberately not
    included in the gate.
- `sallyport-daemon serve` subcommand — long-running WS-only mode that doesn't
  require an MCP client on stdin. Drops the `bash -c 'cmd < <(sleep …)'`
  trick previously needed for local testing.
- `sallyport-daemon exec <tool> [k=v…]` — fire a single tool from the shell
  and print the JSON result, with structured exit codes:
  `0` ok, `2` bad args, `3` extension didn't connect, `5` tool error.
- `sallyport-daemon list-tools` — print the tool catalogue (no daemon start).
- `reload` tool — `chrome.tabs.reload(tabId, {bypassCache})`. Required to
  let the agent refresh its view of a page that updated server-side.
  Allowlist-gated; invalidates the tab's accessibility refs.

### Added

- `SECURITY.md` — explicit threat model, per-concern gates table, known
  limitations with exploitability notes (SW nonce-cache on restart,
  cross-origin password iframes, `host_permissions: <all_urls>`, secret
  plaintext-on-disk, tool-name shadowing), and a "Adding a new tool
  safely" checklist. The README links to it.
- `mouse_click` tool — dispatches real `Input.dispatchMouseEvent` press +
  release at the element's geometric center, instead of the synthetic
  `.click()` that the existing `click` tool uses. Required by sites whose
  pointer-event listeners ignore synthetic clicks (canvas-heavy UIs,
  react-dnd / drag-and-drop libraries, some game UIs). Args:
  `{selector, button?, clickCount?, tabId?}` where `button` is
  `left|middle|right` (default `left`) and `clickCount` is 1..3 for
  double/triple click. Allowlist-gated. Refuses zero-size targets with
  `not_visible` so silent CDP no-ops on offscreen elements become a clear
  error.
- `upload` tool — attach local files to `<input type=file>` via
  `DOM.setFileInputFiles`. Args: `{selector, paths[]}` plus optional `tabId`.
  Allowlist-gated like the rest of the DOM tools. Defensive checks: paths
  must be absolute (POSIX `/...` or Windows `X:\...`), no `..` segments,
  target must really be `<input type=file>` (otherwise `wrong_element`
  instead of CDP's silent no-op). The pure validator lives in
  `extension/src/tools/upload-path.ts` so it can be unit-tested without a
  chrome-tab harness — 7 vitest cases cover absolute / Windows-drive /
  relative / empty / non-string / `..`-traversal / segment-vs-substring
  cases. Pairs naturally with `save_to_file` (stage the bytes into
  `~/Downloads/sallyport/`, then upload from there).
- `mcp_server._dispatch_call` extracted from the inline `@server.call_tool()`
  handler so the success / `ExtensionNotConnected` / `ToolError` (with and
  without code) branches are directly unit-testable. Coverage on
  `mcp_server.py` rises 58 % → 89 %, project total 83 % → 85 %.

### Fixed

- **Security:** `upload` paths now enforced under a daemon-side sandbox
  (`~/Downloads/sallyport/` by default, the same dir `save_to_file` writes
  to; widen via `SALLYPORT_DOWNLOAD_DIR`). Previously the extension-side
  `validatePath` only checked syntax (absolute, no `..`) — an agent on
  an allowlisted domain could `upload({paths: ['/etc/passwd']})` or
  point at `~/.ssh/id_rsa`, `~/.aws/credentials`, even
  `~/.config/sallyport/secret` itself, and Chrome would attach them to a
  POST. The authoritative check is now `validate_upload_paths` in
  `local_tools.py`, wired into `Sallyport.call_tool` via a new
  `PRE_CALL_VALIDATORS` registry so it runs both for MCP calls and
  `sallyport-daemon exec upload`. `Path.resolve()` follows symlinks so
  links inside the sandbox pointing outside are still rejected. 10
  new pytest cases cover sandbox-ok / outside-sandbox / symlink-escape
  / relative / `..` / empty-list / non-list / non-string-entry / the
  Sallyport.call_tool integration path.
- **Robustness:** audit-log entries now truncate every string in `args` and
  the `error` field to `MAX_AUDIT_STRING = 1024` chars before persisting,
  with a `…<truncated, N chars total>` marker. Previously a single
  `save_to_file({data: <5 MiB base64>})` audit entry could blow the
  `chrome.storage.local` 10 MiB quota in a handful of calls — writes then
  fail silently and the audit log freezes from the user's view. Pure
  helpers `truncateAuditString` / `truncateAuditValue` are exported and
  covered by 6 new vitest cases (passthrough, exact-cap edge, nested
  object/array trim, primitive bypass, `appendAudit` end-to-end).
- **Security:** `key_type` and `send_keys` now share `fill`'s password-field
  gate. Previously `fill` blocked typing into `<input type=password>` but
  the keystroke-level tools dispatched to whatever was focused — an agent
  could `click('#password-input')` (no password check) then `key_type` /
  `send_keys` straight into the field. Now a fixed-expression
  `Runtime.evaluate` probes `document.activeElement.type` first and
  refuses with `password_field` unless `allowPassword=true`. Top-frame
  only — cross-origin password iframes are still a known blind spot.
  MCP schemas + README updated to reflect the new `allowPassword` arg.
- **Security:** `close_tab` now allowlist-gated. Previously the only
  unguarded DOM tool — an agent could enumerate every tab via `list_tabs`
  (which is intentionally allowlist-free) and `close_tab(tabId)` any
  non-allowlisted tab, losing user work (banking, in-progress forms,
  unsent emails). Now `close_tab` fetches the tab's URL first and calls
  `ensureAllowed` before `chrome.tabs.remove`, matching the gate on
  `click`/`fill`/`navigate`/etc. MCP description updated.
- MCP tool descriptions now match extension behaviour. `navigate` and
  `close_tab` previously claimed a "last-used tab" fallback that has never
  existed — `resolveTab` in `extension/src/tools/tabs.ts` is stateless
  (explicit `tabId`, otherwise the active tab in the current window).
  `close_tab` additionally throws `bad_args` without a `tabId`, but its
  schema marked the field as optional; now `required: ["tabId"]`. New
  pinning tests in `test_mcp_server.py` flag any future drift.
- `daemon/tests/test_cli_smoke.py` now passes `ruff check`. The new file
  tripped two real categories (E501 line length, S603/S104 security lints
  on subprocess + 0.0.0.0). Fix: wrap the long signatures, allow `S603`
  project-wide in `tests/**` (subprocess in tests with a controlled arg
  list is a safe, recurring pattern), and `# noqa: S104` on the single
  line that intentionally tests the non-loopback refusal.
- `reconnectNow()` was implicitly called by the backoff `setTimeout` and
  always reset `reconnectAttempt = 0`, so backoff never grew between
  failures. Split into public `reconnectNow()` (user-initiated; resets
  counter + tears down in-flight WS) and private `_scheduledRetry()`
  (preserves counter; bails when already connecting). Pinned by the
  ``resets reconnectAttempt to 0 on a successful connect`` regression.



## [0.1.0] — 2026-05-18

Initial release. A working secure bridge between Claude Code (or any MCP
client) and Chrome, end-to-end tested on a real page.

### Added

#### Extension (`extension/`, MV3 + TypeScript + esbuild)

- WebSocket client to a local daemon with HMAC-SHA256 on every frame, nonce
  cache (4096 entries) and ±30 s clock-skew check.
- Domain allowlist (`example.com` / `*.example.com` / `https://host/path/*`),
  enforced at the extension before any tool runs; bare `*` rejected.
- Per-domain `evaluate` opt-in flag (otherwise arbitrary JS is refused).
- Per-tab accessibility refs (`@e1`, `@e2`, …) so `snapshot` of tab A cannot
  invalidate refs for tab B.
- 12 tools: `list_tabs`, `navigate`, `reload`, `close_tab`, `snapshot`,
  `read_text`, `click`, `fill` (password fields refused unless
  `allowPassword=true`), `key_type`, `send_keys`, `screenshot`, `evaluate`.
- Audit log of every tool call (last 500), JSON-exportable from the popup.
- Pause / Resume / Reconnect / Unpair from the popup; exponential backoff
  (1 s → 30 s + jitter), reset on successful connection.
- 11 tool modules under `src/tools/` (one concern per file) + thin registry.

#### Daemon (`daemon/`, Python + `mcp` SDK + `websockets`)

- MCP server over stdio for Claude Code integration.
- WS server on `127.0.0.1:10086` (refuses any non-loopback host).
- 16 MiB frame cap; ping/pong keepalive every 20 s.
- Shared-secret file at `~/.config/sallyport/secret`, generated on first run
  (chmod 600); warns if perms relax. Cross-language MAC vector pinned in both
  test suites.
- Daemon-side `_call_lock` serialises MCP-side concurrent tool calls so the
  extension never sees two in flight.
- Graceful shutdown: SIGINT/SIGTERM and MCP stdin EOF all close the WS with
  1001 and drain pending requests within 2 s.
- Subcommands:
  - `exec <tool> [k=v ...]` — fire a single tool from the shell, prints JSON.
  - `serve` — WS-only mode, no MCP. Useful for pairing / smoke tests.
  - `list-tools` — print the catalogue.
  - `--show-secret` — re-print the pairing secret.

#### Tooling

- Daemon: `ruff`, `mypy` (strict), `pytest`, `pytest-asyncio` — wired in
  `pyproject.toml`.
- Extension: `eslint` (flat config) + `typescript-eslint`, `prettier`,
  `vitest`, `tsc --noEmit` — wired in `package.json`.
- `pre-commit` config for trailing whitespace / JSON / YAML / large-files +
  ruff/ruff-format/mypy on `daemon/` + prettier/eslint/typecheck on
  `extension/` via local hooks.
- GitHub Actions `ci.yml`: Python 3.10/3.11/3.12 × daemon + Node 20/22 ×
  extension; uploads `extension/dist` artefact on `main`.

### Tests

- **129 total, all green**:
  - Daemon: 72 (`test_protocol.py`, `test_secret.py`, `test_e2e.py`,
    `test_main.py`).
  - Extension: 57 (`protocol.test.ts`, `crypto.test.ts`,
    `allowlist.test.ts`).
- Cross-language HMAC vector pinned byte-for-byte in both test suites.
- End-to-end pytest harness: real WS handshake, full
  `tool_call → tool_result` round trip, unauthenticated-frame drop,
  single-client invariant, mid-request disconnect, request timeout, oversize
  frame rejection, graceful shutdown 1001, serialised concurrent calls.

### Fixed (during early shakedown)

- Nonce-cache eviction in `protocol.py` was popping the wrong end of the
  deque, so really-old nonces could be replayed. Caught by an eviction-
  scoped pytest.
- `BridgeConnection.reconnectNow()` bailed when state was `connecting`,
  making the popup's Reconnect button a no-op after a failed attempt.
  Now it tears down the in-flight WS, zeroes the backoff counter, and
  retries immediately.
- `'open'` handler used to fire on orphaned sockets after `reconnectNow`,
  producing `WebSocket already in CLOSING or CLOSED state`. Now ignores
  if `this.ws !== ws` and guards `ws.send` with `readyState === OPEN`.
- Popup showed stale `lastError = "connection error"` after a successful
  reconnect; now error line is only displayed when state is not connected.
- Popup's actions panel (`Pause/Reconnect/Unpair`) was hidden whenever the
  state wasn't exactly `connected`; now visible in any "paired & not paused"
  state, with dynamic helper text.

[Unreleased]: https://github.com/ginkida/sallyport/compare/v0.29.1...HEAD
[0.29.1]: https://github.com/ginkida/sallyport/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/ginkida/sallyport/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/ginkida/sallyport/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/ginkida/sallyport/compare/v0.26.1...v0.27.0
[0.26.1]: https://github.com/ginkida/sallyport/compare/v0.26.0...v0.26.1
[0.26.0]: https://github.com/ginkida/sallyport/compare/v0.25.1...v0.26.0
[0.25.1]: https://github.com/ginkida/sallyport/compare/v0.25.0...v0.25.1
[0.25.0]: https://github.com/ginkida/sallyport/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/ginkida/sallyport/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/ginkida/sallyport/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/ginkida/sallyport/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/ginkida/sallyport/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/ginkida/sallyport/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/ginkida/sallyport/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/ginkida/sallyport/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/ginkida/sallyport/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/ginkida/sallyport/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/ginkida/sallyport/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/ginkida/sallyport/compare/v0.15.1...v0.16.0
[0.15.1]: https://github.com/ginkida/sallyport/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/ginkida/sallyport/compare/v0.14.5...v0.15.0
[0.14.5]: https://github.com/ginkida/sallyport/compare/v0.14.4...v0.14.5
[0.14.4]: https://github.com/ginkida/sallyport/compare/v0.14.3...v0.14.4
[0.14.3]: https://github.com/ginkida/sallyport/compare/v0.14.2...v0.14.3
[0.14.2]: https://github.com/ginkida/sallyport/compare/v0.14.1...v0.14.2
[0.14.1]: https://github.com/ginkida/sallyport/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/ginkida/sallyport/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/ginkida/sallyport/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/ginkida/sallyport/compare/v0.11.2...v0.12.0
[0.11.2]: https://github.com/ginkida/sallyport/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/ginkida/sallyport/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/ginkida/sallyport/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/ginkida/sallyport/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/ginkida/sallyport/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/ginkida/sallyport/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/ginkida/sallyport/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/ginkida/sallyport/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ginkida/sallyport/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/ginkida/sallyport/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/ginkida/sallyport/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/ginkida/sallyport/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/ginkida/sallyport/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/ginkida/sallyport/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/ginkida/sallyport/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/ginkida/sallyport/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ginkida/sallyport/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ginkida/sallyport/releases/tag/v0.1.0
