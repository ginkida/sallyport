import { BridgeError } from './errors.js';
import { getTabOrGone, resolveTab } from './tab-resolve.js';

// Re-exported so the dozen tools that resolve a tab keep one obvious import.
export { getTabOrGone, resolveTab } from './tab-resolve.js';
import { matchAllowlist } from '../allowlist.js';
import { getAllowlist } from '../storage.js';
import { clearArmedDialog } from './dialog-capture.js';
import { ensureAllowed, ensureTimeLeft, hostnameOf } from './gates.js';
import { parseObserve, runObserve } from './observe.js';
import { budgetLeft, loadTimeoutMs, raceDeadline } from './budget.js';
import {
  attachBounded,
  canMatchWhileLoading,
  parseWaitFor,
  runEmbeddedWait,
  watchNewDocument,
  type LoadMatch,
  type WaitOutcome,
  type WaitSpec,
} from './poll.js';
import { mintLoaderId } from './resolve.js';
import { resetRefsForTab } from './refs.js';
import {
  agentTabIds,
  dropEpoch,
  filterTabsToOwned,
  getEpoch,
  isBrokerMode,
  beginAction,
  endAction,
  mintEpoch,
  pendingAdoptions,
  takeAdoptedTabs,
} from './ownership.js';
import { persistEpochs, reapAgentTabs } from './ownership-store.js';
import {
  closeAgentTab,
  disarmBeforeUnload,
  isFragmentNavigation,
  quietLeaveApproved,
  rearmIfSameDocument,
  type Disarmed,
} from './quiet-leave.js';
import { createAgentTab } from './agent-window.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

/** Open a fresh tab loading `url`. In broker mode it goes into the calling
 * session's dedicated, non-focused agent window (no focus theft, kept out of
 * the human's windows, one window per session so it stays legible with several
 * agents running); standalone opens it active in the current window, as today.
 *
 * Broker mode reaps first (`maxAgentTabs`): this is the ONE path that grows the
 * agent-tab population, so it is where the bound belongs. Standalone creates no
 * owned tabs at all, so there is nothing there to reap. */
async function openTab(
  url: string,
  group: string | undefined,
  startedAt: number | undefined,
): Promise<chrome.tabs.Tab> {
  if (!isBrokerMode()) return chrome.tabs.create({ url, active: true });
  await reapAgentTabs(group);
  // Closing tabs and waiting for another session's window can take a while, and
  // a tab opened for a caller who has gone is one its own agent cannot name.
  return createAgentTab(url, group, () => ensureTimeLeft(startedAt, 'no tab was opened'));
}

/** `attach()`, but a failure (most commonly `attach_debugger_conflict` — the
 * human has DevTools open on this exact tab) never propagates. Capture
 * (dialog/console/network) and keep-awake are a CONVENIENCE layered on top of
 * the navigation, not a requirement for it — `chrome.tabs.update`/`.create`/
 * `.reload` work with or without a debugger attached, and navigate/reload
 * must keep working even when CDP can't get a foothold on the tab (a routine
 * situation given this project's own usage model: an agent driving the
 * user's own live Chrome profile, where the user may have DevTools open on
 * the very tab being automated). */
async function bestEffortAttach(tabId: number, startedAt?: number): Promise<void> {
  try {
    await attachBounded(tabId, startedAt);
  } catch {
    // best-effort — see doc comment. A tool that genuinely NEEDS CDP (e.g.
    // an embedded waitFor's polling) will surface its own error from the
    // debugger calls it makes, same as if attach() were never called at all.
  }
}

/** Where the tab is NOW, best-effort.
 *
 * Deliberately non-throwing, unlike `getTabOrGone`: this runs at the very end of
 * a navigate/reload that has already succeeded, purely to report where the tab
 * actually ended up. A tab closed in that last instant is not a reason to turn a
 * completed navigation into an error — the caller falls back to the URL it
 * asked for, which is what it used to report unconditionally. */
async function currentUrl(tabId: number): Promise<string | undefined> {
  try {
    return (await chrome.tabs.get(tabId)).url;
  } catch {
    return undefined;
  }
}

/** Did the tab end up somewhere other than where it was sent?
 *
 * Compares PARSED urls, so the browser's own normalisation — adding the empty
 * path to `https://example.com`, lower-casing the host — does not read as a
 * redirect and cry wolf on every second navigate. Unparseable input (which
 * `navigate` rejects up front anyway) falls back to a string compare rather
 * than claiming no redirect happened. Pure, so the normalisation is testable
 * without chrome. */
export function landedElsewhere(requested: string, landed: string | undefined): boolean {
  if (!landed) return false;
  try {
    return new URL(requested).href !== new URL(landed).href;
  } catch {
    return requested !== landed;
  }
}

/** `toolName` names the message on a watchdog timeout — navigate/reload/
 * history_go all share this watchdog, and the error text must name whichever
 * one the agent actually called so a loop keying on the message (not just the
 * `timeout` code) retries the right tool. */
export function waitForLoad(tabId: number, toolName: string, timeoutMs = 30000): Promise<void> {
  return startLoadWait(tabId, toolName, timeoutMs).done;
}

/** `waitForLoad` that can be called off: `cancel` drops the listeners and the
 * watchdog at once (and resolves `done`), for a caller that no longer needs the
 * page to finish. */
function startLoadWait(
  tabId: number,
  toolName: string,
  timeoutMs: number,
): { done: Promise<void>; cancel: () => void } {
  let cancel = (): void => {};
  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: BridgeError) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      chrome.tabs.onUpdated.removeListener(listener);
      chrome.tabs.onRemoved.removeListener?.(removed);
      if (err) reject(err);
      else resolve();
    };
    cancel = () => finish();
    const t = setTimeout(
      () => finish(new BridgeError('timeout', `${toolName}: page load timeout`)),
      timeoutMs,
    );
    const ready = (tab: chrome.tabs.Tab) =>
      tab.status === 'complete' && !!tab.url && tab.url !== 'about:blank';
    const listener = (id: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (id === tabId && info.status === 'complete' && ready(tab)) finish();
    };
    const gone = () =>
      new BridgeError(
        'tab_gone',
        `tab ${tabId} is gone (closed, or its id was recycled) — ` +
          `open a fresh one with navigate(newTab:true)`,
      );
    // A tab closed MID-load never completes: without this the watchdog ran its
    // whole length and answered `timeout`, which a created tab then turned into
    // a "keep using it" success for a tab that no longer existed.
    const removed = (id: number) => {
      if (id === tabId) finish(gone());
    };
    chrome.tabs.onRemoved.addListener(removed);
    // Subscribe BEFORE reading the tab. Reading first left a window between the
    // snapshot `tabs.get` took ('loading') and the listener existing: a page that
    // finished loading inside it fired its one 'complete' to nobody, and the
    // call hung the full watchdog to report a `timeout` for a page that had
    // loaded in milliseconds. Now whichever of the two sees 'complete' first
    // resolves, and the other is a no-op.
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      // A tab closed/recycled in the gap between create/update and this get makes
      // Chrome call back with `tab === undefined` + runtime.lastError (reading it
      // clears the "Unchecked runtime.lastError" warning). Without this guard
      // `ready(undefined)` throws inside the callback, Chrome swallows it, the
      // promise never settles, and the call hangs to the full timeout with a
      // misleading code:'timeout'. Fail fast with the same tab_gone getTabOrGone uses.
      if (chrome.runtime?.lastError || !tab) {
        finish(gone());
        return;
      }
      if (ready(tab)) finish();
    });
  });
  return { done, cancel };
}

/** How long a navigate/reload may be held up asking which document it is about
 * to leave. Renderer-answered, so a page frozen on an alert() never says. */
const LEAVING_LOADER_PEEK_MS = 1_000;

/** The loader id of the document about to be replaced, or null when the browser
 * will not say in time (no debugger, a frozen page) — the navigation then waits
 * for 'complete' as it always did. Never throws. */
async function leavingLoaderId(tabId: number, startedAt?: number): Promise<string | null> {
  return raceDeadline(
    mintLoaderId(tabId, startedAt),
    LEAVING_LOADER_PEEK_MS,
    () => new Error('loader id read timed out'),
  ).catch(() => null);
}

/** Wait for the page to load — or, given `early`, only until its new document
 * already satisfies that condition, whichever is first. A page is usable long
 * before 'complete', which also waits for every tracker, pixel and font.
 *
 * Returns the match when the condition won, null when the load did; rejects
 * exactly as `waitForLoad` does. Neither side outlives the other. */
async function waitForLoadOrMatch(
  tabId: number,
  toolName: string,
  startedAt: number | undefined,
  early: { spec: WaitSpec; leaving: string | null } | null,
): Promise<LoadMatch | null> {
  const load = startLoadWait(tabId, toolName, loadTimeoutMs(startedAt, Date.now()));
  const loaded = load.done.then(() => null);
  if (!early) return loaded;
  const watch = watchNewDocument(tabId, early.spec, early.leaving, startedAt);
  try {
    return await Promise.race([loaded, watch.matched.then((m) => m ?? loaded)]);
  } finally {
    watch.stop();
    load.cancel();
  }
}

export const listTabs: Tool = async () => {
  const all = await chrome.tabs.query({});
  const tabs = all.map((t) => ({
    tabId: t.id,
    url: t.url ?? '',
    title: t.title ?? '',
    active: t.active,
    windowId: t.windowId,
  }));
  // Owner-scope in broker mode: only the agent-created tabs leave the browser,
  // so the human's tab metadata never crosses the wire. The daemon scopes again
  // per-client (fail-closed). Standalone returns the whole profile as before.
  return {
    data: { tabs: isBrokerMode() ? filterTabsToOwned(tabs, agentTabIds()) : tabs },
  };
};

/** A tab that holds no user content, so navigating over it discards nothing
 * and needs no allowlist check on the page being replaced. Browser-internal
 * pages (chrome://, edge://) are handled separately — opened in a fresh tab —
 * so they are intentionally not listed here. */
export function isBlankTarget(url: string | undefined): boolean {
  if (!url) return true;
  return url === 'about:blank' || url === 'about:newtab';
}

export const navigate: Tool = async (args, ctx) => {
  // A tab this call creates is not in its arguments, so `runTool` cannot
  // bracket the action on it: a popup of the loading page is this call's.
  let created: number | undefined;
  try {
    return await navigateTab(args, ctx, (tabId) => {
      created = tabId;
      beginAction(tabId);
    });
  } finally {
    if (created !== undefined) endAction(created);
  }
};

async function navigateTab(
  args: Record<string, unknown>,
  ctx: ToolContext | undefined,
  onCreated: (tabId: number) => void,
): Promise<ToolResult> {
  const url = String(args.url || '');
  if (!url) throw new BridgeError('bad_args', 'navigate: url required');
  try {
    new URL(url);
  } catch {
    throw new BridgeError('bad_args', 'navigate: url is not a valid URL');
  }
  const waitSpec = parseWaitFor(args.waitFor, 'navigate');
  const observeSpec = parseObserve(args.observe, 'navigate');
  const list = await getAllowlist();
  if (!matchAllowlist(url, list).matched) {
    throw new BridgeError('domain_not_allowed', `${hostnameOf(url)} is not in the allowlist`);
  }
  const newTab = !!args.newTab;
  // Broker mode has no active-tab fallback (invariant #13): a navigate with no
  // explicit tabId is a CREATE-OWN (a fresh owned tab), never a clobber of
  // whatever tab the human happens to have focused. Standalone keeps today's
  // resolveTab behaviour (explicit tabId, else active tab).
  const createOwn = newTab || (isBrokerMode() && typeof args.tabId !== 'number');
  let tab: chrome.tabs.Tab;
  let created = false;
  let disarmed: Disarmed | null = null;
  // A present condition can end the load wait early (waitForLoadOrMatch), but
  // only if the new document can be told from the one being left.
  const earlySpec = canMatchWhileLoading(waitSpec) ? waitSpec : null;
  let leaving: string | null = null;
  if (createOwn) {
    tab = await openTab(url, ctx?.group, ctx?.startedAt);
    created = true;
    // Attach right away so any capture opted into (console/network/dialog)
    // is live for the page's OWN load, not just from the next tool call —
    // matters most for dialog handling: a dialog on first load would
    // otherwise freeze the page with no one listening. Inherent race for a
    // brand-new tab (it starts loading `url` at creation, before this
    // resolves) — best effort, strictly better than not attaching until
    // whatever tool call happens to come next. Best-effort so an attach
    // failure can't abort the call before the epoch mint below runs (which
    // would otherwise orphan the just-created tab: created but unowned).
    await bestEffortAttach(tab.id!, ctx?.startedAt);
  } else {
    tab = await resolveTab(args);
    const current = tab.url ?? '';
    if (current.startsWith('chrome://') || current.startsWith('edge://')) {
      // Browser-internal page: can't navigate it in place, and there is no
      // user content to lose — open the target in a fresh tab instead.
      tab = await openTab(url, ctx?.group, ctx?.startedAt);
      created = true;
      await bestEffortAttach(tab.id!, ctx?.startedAt);
    } else {
      // Reusing an existing tab DESTROYS whatever it currently holds. If that
      // page is real content that isn't itself allowlisted, refuse — otherwise
      // an agent could enumerate tabs via `list_tabs` and clobber a banking /
      // email tab or an in-progress form by navigating it to an allowlisted
      // URL, the exact loss `close_tab` is gated against (invariant #12).
      // Blank tabs (about:blank / new-tab) hold nothing, so they pass.
      if (!isBlankTarget(current) && !matchAllowlist(current, list).matched) {
        throw new BridgeError(
          'domain_not_allowed',
          `navigate: refusing to replace non-allowlisted tab ${hostnameOf(current)} — ` +
            `pass newTab=true to open ${hostnameOf(url)} in a new tab instead`,
        );
      }
      // Attach BEFORE issuing the navigation (not after) — an EXISTING tab
      // lets us close the race entirely: Page.enable lands before the new
      // document can start executing scripts, so a dialog on load is never
      // missed. Best-effort: a failed attach (e.g. DevTools already open on
      // this tab) must not block the navigate the agent actually asked for.
      await bestEffortAttach(tab.id!, ctx?.startedAt);
      // The agent's own tab: leave without Chrome's "Leave site?" prompt, which
      // would raise the agent window over whatever the human is doing and hold
      // the navigation until they answer it (quiet-leave.ts). A human tab
      // keeps the prompt; a `#hash` navigate raises none and is left alone.
      if (!isFragmentNavigation(current, url) && (await quietLeaveApproved(tab.id!))) {
        disarmed = await disarmBeforeUnload(tab.id!, ctx?.startedAt);
      }
      // Last thing before the navigation is issued (and after the disarm, which
      // cancels one still pending from an earlier call).
      if (earlySpec) leaving = await leavingLoaderId(tab.id!, ctx?.startedAt);
      try {
        ensureTimeLeft(ctx?.startedAt, 'the tab was not navigated');
        await chrome.tabs.update(tab.id!, { url });
      } catch (e) {
        await rearmIfSameDocument(tab.id!, disarmed);
        throw e;
      }
    }
  }
  // Ownership epoch (broker mode only): a created tab mints a fresh epoch (the
  // daemon records ownership from it); an in-place navigate echoes the existing
  // one. The daemon ignores `epoch` in standalone, so we don't mint there.
  // Minted BEFORE the load wait: a created tab whose load outlived the watchdog
  // used to throw here with no epoch minted — open in the agent window, owned
  // by nobody, invisible to list_tabs, the sweep and the reaper, unnameable by
  // its own agent, whom the `timeout` hint then told to retry (another tab).
  let epoch: string | undefined;
  if (isBrokerMode()) {
    epoch = created ? mintEpoch(tab.id!, ctx?.client, ctx?.group) : getEpoch(tab.id!);
    if (created) {
      onCreated(tab.id!);
      await persistEpochs();
    }
  }
  let loaded = true;
  let match: LoadMatch | null = null;
  try {
    match = await waitForLoadOrMatch(
      tab.id!,
      'navigate',
      ctx?.startedAt,
      earlySpec && (created || leaving !== null) ? { spec: earlySpec, leaving } : null,
    );
  } catch (e) {
    // A tab this call CREATED is the agent's to keep using: hand it back with
    // its id (and epoch) marked unloaded rather than fail the call and lose
    // it. An in-place navigate keeps failing — the agent already holds that id.
    if (!created || !(e instanceof BridgeError) || e.code !== 'timeout') {
      // The tab closed before it loaded (the human, or another session): the
      // epoch minted above names a dead id, and would hold a reaper slot until
      // the next worker boot reconciled it away.
      if (created && epoch !== undefined && e instanceof BridgeError && e.code === 'tab_gone') {
        dropEpoch(tab.id!);
        await persistEpochs();
      }
      throw e;
    }
    loaded = false;
  } finally {
    // On EVERY path out, a throw included: a navigation that never committed
    // (or was cancelled) left the page where it was, and it gets back the
    // leave guard removed above — no-op on a new document.
    await rearmIfSameDocument(tab.id!, disarmed);
  }
  // "Did not reach complete" is usually NOT "nothing to read": one hanging
  // pixel or long-poll keeps a rendered page 'loading' forever. Only a page
  // that has not COMMITTED (url '' / about:blank, the address still in
  // pendingUrl) has nothing for a wait or an observation to look at.
  let committed = loaded;
  if (!loaded) {
    const now = await getTabOrGone(tab.id!).catch(async (e) => {
      if (epoch !== undefined) {
        dropEpoch(tab.id!);
        await persistEpochs();
      }
      throw e;
    });
    committed = !!now.url && now.url !== 'about:blank';
  }
  // Navigation invalidates any refs we held for this tab, and any pending
  // dialog arm — a one-shot is scoped to the page it was set on, not a
  // standing grant that should still apply once the tab has moved on.
  // (dialog-capture.ts's own Page.frameNavigated listener already clears it
  // the moment the new document commits; this is belt-and-suspenders.)
  resetRefsForTab(tab.id!);
  clearArmedDialog(tab.id!);
  // (After an early match the document goes on loading, but it stays the same
  // document: refs minted from here on keep resolving, and nothing below
  // resets them again.)
  let wait: WaitOutcome | null = null;
  if (match) {
    wait = match.wait;
  } else if (waitSpec && !committed) {
    // Nothing has committed yet (the usual reason a created tab outlives the
    // watchdog: the server never answered), so there is no page to wait on —
    // every probe would refuse with no_url and read as a generic `error`.
    wait = { found: false, elapsedMs: 0, reason: 'not_loaded' as const };
  } else if (waitSpec) {
    // "Loaded" (tab status complete) rarely means "rendered" on SPAs — the
    // embedded wait covers the gap to the element/text actually appearing,
    // saving the follow-up wait_for round-trip. attach() already ran above
    // (best-effort) — no need to call it again: if it succeeded this is a
    // no-op either way, and if it failed, runEmbeddedWait's own CDP calls
    // will surface that on their own (same as if attach() had never run).
    wait = await runEmbeddedWait(tab.id!, waitSpec, ctx?.startedAt, !!observeSpec);
  }
  // Report where the tab ACTUALLY is, not the URL we were handed. An SSO bounce,
  // a consent wall, a shortener or an expired session all land somewhere else,
  // and echoing the request made that invisible until some later call surprised
  // the agent — and wrote the wrong URL into the audit row. Read after the
  // embedded wait so the answer describes the tab as the call returns it.
  const observed = !observeSpec
    ? null
    : committed
      ? await runObserve(tab.id!, observeSpec, ctx?.startedAt)
      : { skipped: 'not_loaded' as const };
  const landed = await currentUrl(tab.id!);
  // `||`, not `??`: a tab whose navigation has not committed reports url ''
  // (the address sits in pendingUrl), and '' is not where it is going.
  const finalUrl = landed || url;
  return {
    tabId: tab.id,
    url: finalUrl,
    data: {
      tabId: tab.id,
      url: finalUrl,
      ...(landedElsewhere(url, landed) ? { redirectedFrom: url } : {}),
      ...(epoch ? { epoch } : {}),
      ...(loaded ? {} : { loaded: false }),
      ...(match?.stillLoading ? { stillLoading: true } : {}),
      ...(wait ? { wait } : {}),
      ...(observed ? { observed } : {}),
    },
  };
}

export const closeTab: Tool = async (args, ctx) => {
  const tabId = typeof args.tabId === 'number' ? args.tabId : null;
  if (tabId === null) {
    throw new BridgeError('bad_args', 'close_tab: tabId required');
  }
  // Allowlist-gated like every other DOM-touching tool. Without this an
  // agent could enumerate tabs via list_tabs and selectively close any
  // non-allowlisted ones (banking, email, in-progress forms), losing user
  // work behind the allowlist's back.
  //
  // ONE exception, and it is strictly stronger rather than weaker: a tab this
  // agent CREATED, in broker mode. The daemon already proved the caller owns
  // the tabId before the call reached us (invariant #13), and ownership is a
  // stronger answer to "may I destroy this tab" than the allowlist is. Without
  // the exception an agent tab that followed a redirect off the allowlist (an
  // SSO bounce, a shortener, an error page) could never be closed by its own
  // owner, so agent tabs would accumulate until the human swept them up.
  // Fail-closed: no recorded epoch (standalone, or a tab we did not create)
  // keeps the allowlist check verbatim.
  const tab = await getTabOrGone(tabId);
  const ownAgentTab = isBrokerMode() && getEpoch(tabId) !== undefined;
  if (!ownAgentTab) await ensureAllowed(tab.url);
  // An agent tab closes WITHOUT its beforeunload prompt: Chrome raises the
  // agent window to show one (focus theft) and the close waits on a human.
  // Not a tab the human engaged with, nor any non-agent tab — there the
  // prompt may be guarding something a person typed (quiet-leave.ts).
  const pending = ownAgentTab ? pendingAdoptions(tabId) : undefined;
  const late = (): boolean => budgetLeft(ctx?.startedAt, Date.now()) <= 0;
  if ((await closeAgentTab(tabId, { late })) === 'kept') {
    ensureTimeLeft(ctx?.startedAt, 'the tab was not closed');
  }
  const openedTabs = takeAdoptedTabs(tabId, pending);
  return {
    tabId,
    url: tab.url,
    data: { closed: tabId, ...(openedTabs.length ? { openedTabs } : {}) },
  };
};

export const reload: Tool = async (args, ctx) => {
  const waitSpec = parseWaitFor(args.waitFor, 'reload');
  const observeSpec = parseObserve(args.observe, 'reload');
  const tab = await resolveTab(args);
  // Allowlist gate: reloading the page exposes whatever it loads to our
  // subsequent tools, so apply the same domain check as snapshot/read_text.
  await ensureAllowed(tab.url);
  const bypassCache = args.bypassCache === true;
  const before = tab.url ?? '';
  // Attach BEFORE reloading (not lazily on some later call) so any opted-in
  // capture — dialog handling above all, since an unhandled dialog freezes
  // the reloaded page — is live before the reloaded page's scripts run.
  // Best-effort: a failed attach (e.g. DevTools already open on this tab)
  // must not block the reload the agent actually asked for.
  await bestEffortAttach(tab.id!, ctx?.startedAt);
  // Same as navigate: an agent's own tab reloads without a "Leave site?" prompt.
  const disarmed = (await quietLeaveApproved(tab.id!))
    ? await disarmBeforeUnload(tab.id!, ctx?.startedAt)
    : null;
  // Same early exit as navigate: a reload is a new document with a new loader id.
  const earlySpec = canMatchWhileLoading(waitSpec) ? waitSpec : null;
  const leaving = earlySpec ? await leavingLoaderId(tab.id!, ctx?.startedAt) : null;
  let match: LoadMatch | null = null;
  try {
    ensureTimeLeft(ctx?.startedAt, 'the tab was not reloaded');
    await chrome.tabs.reload(tab.id!, { bypassCache });
    match = await waitForLoadOrMatch(
      tab.id!,
      'reload',
      ctx?.startedAt,
      earlySpec && leaving !== null ? { spec: earlySpec, leaving } : null,
    );
  } finally {
    // A reload that did not happen — cancelled by a child frame's prompt, a
    // dismissed "Confirm Form Resubmission", a load that never came — leaves
    // the same document, which gets its guard back. No-op after a real reload.
    await rearmIfSameDocument(tab.id!, disarmed);
  }
  // A reload invalidates any refs we may have built for this tab, and any
  // pending dialog arm (see the identical note in navigate).
  resetRefsForTab(tab.id!);
  clearArmedDialog(tab.id!);
  // Same reason navigate carries one: "reloaded" rarely means "rendered" on an
  // SPA, and reload's own contract says the previous snapshot's refs are dead —
  // so a reload was ALWAYS followed by a wait and/or a re-snapshot. Folding the
  // wait in removes that second call. Errors inside it stay non-fatal
  // (runEmbeddedWait), so a bad selector can't retroactively fail the reload.
  const wait =
    match?.wait ??
    (waitSpec ? await runEmbeddedWait(tab.id!, waitSpec, ctx?.startedAt, !!observeSpec) : null);
  const observed = observeSpec ? await runObserve(tab.id!, observeSpec, ctx?.startedAt) : null;
  const landed = await currentUrl(tab.id!);
  const finalUrl = landed ?? before;
  return {
    tabId: tab.id,
    url: finalUrl,
    data: {
      tabId: tab.id,
      url: finalUrl,
      bypassCache,
      // A reload that lands elsewhere is the expired-session tell (the page
      // bounces to /login). Previously invisible: the pre-reload URL was
      // reported back as though nothing had moved.
      ...(landedElsewhere(before, landed) ? { redirectedFrom: before } : {}),
      ...(match?.stillLoading ? { stillLoading: true } : {}),
      ...(wait ? { wait } : {}),
      ...(observed ? { observed } : {}),
    },
  };
};
