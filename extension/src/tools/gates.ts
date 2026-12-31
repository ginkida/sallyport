import { matchAllowlist } from '../allowlist.js';
import { getAllowlist, type AllowEntry } from '../storage.js';
import { budgetLeft } from './budget.js';
import { BridgeError } from './errors.js';
import { getTabOrGone } from './tab-resolve.js';

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** `list`, if given, is used instead of re-fetching — for a caller (like
 * `history_go`) that already needs the allowlist for a SECOND check right
 * after (e.g. a destination gate) and would otherwise pay two
 * `chrome.storage.local` round-trips for one call. Omit it for the common
 * case: fetches internally, identical to before. */
export async function ensureAllowed(url: string | undefined, list?: AllowEntry[]): Promise<void> {
  if (!url) throw new BridgeError('no_url', 'tab has no URL');
  const entries = list ?? (await getAllowlist());
  const res = matchAllowlist(url, entries);
  if (!res.matched) {
    throw new BridgeError('domain_not_allowed', `${hostnameOf(url)} is not in the allowlist`);
  }
}

export async function ensureEvaluateAllowed(url: string | undefined): Promise<void> {
  if (!url) throw new BridgeError('no_url', 'tab has no URL');
  const list = await getAllowlist();
  const res = matchAllowlist(url, list);
  if (!res.matched) {
    throw new BridgeError('domain_not_allowed', `${hostnameOf(url)} is not in the allowlist`);
  }
  if (!res.entry?.allowEvaluate) {
    throw new BridgeError(
      'evaluate_not_allowed',
      `evaluate is not enabled for ${hostnameOf(url)} — enable in the popup`,
    );
  }
}

/** Re-check the allowlist against the page a LONG-RUNNING LOOP is about to read
 * again, and answer with the url it actually found there.
 *
 * The entry check every tool does answers "may I touch this page" once. A loop
 * that keeps reading for up to 30 seconds — `wait_for`/every embedded `waitFor`
 * (poll.ts), `settle`, `reveal`, `find` — is asking that question repeatedly,
 * and the page is free to move under it in between: an SSO bounce, a consent
 * wall, a shortener, a meta-refresh, or simply the click that started the wait
 * following a link off-site. Without this, one entry check licensed every
 * subsequent read of whatever the tab drifted onto, which is exactly the shape
 * invariant #3 exists to prevent. `find` had it; the others were reading on the
 * strength of a check that was minutes stale by then.
 *
 * Deliberately the same fail-closed shape as the entry gate — a drifted page
 * raises `domain_not_allowed` and the loop stops rather than reporting a result
 * from a page nobody approved. A vanished tab raises `tab_gone` (`getTabOrGone`)
 * instead of the raw "No tab with id".
 *
 * Costs one `chrome.tabs.get` + one allowlist read per tick. That is the price
 * `find` has always paid; a loop cheap enough to run four times a second is
 * cheap enough to ask permission four times a second. */
export async function ensureStillAllowed(tabId: number): Promise<string | undefined> {
  return (await stillAllowed(tabId)).url;
}

/** Refuse a step whose caller has already been told the call failed: the daemon
 * gives up on a call soon after its budget is gone, and an action done after
 * that is one nobody knows about — or one the agent then repeats. Whatever held
 * the call up (its place in the tab's queue, a busy page) is behind us here, so
 * ask right before EVERY side effect that follows a wait. */
export function ensureTimeLeft(startedAt: number | undefined, done = 'it was not done'): void {
  if (budgetLeft(startedAt, Date.now()) > 0) return;
  throw new BridgeError(
    'page_navigating',
    'the call ran out of time before this step (a busy page, or calls queued on the tab) — ' +
      `${done}; check the page, then retry`,
  );
}

/** The same, plus whether the tab is already on its way elsewhere (`moving`).
 * A loop must not read such a tab on this tick: the read would be held until
 * the commit and answered by the next page, which nobody has approved yet (see
 * `settledTab`). Input and captures are not held — they reach the page still
 * shown — so for those the url alone decides. */
export async function stillAllowed(
  tabId: number,
): Promise<{ url: string | undefined; moving: boolean }> {
  const tab = await getTabOrGone(tabId);
  await ensureAllowed(tab.url);
  return { url: tab.url, moving: !!tab.pendingUrl };
}

/** How long a gate waits for a navigation already under way to commit or give
 * up before it refuses (`page_navigating`), and how often it looks. */
export const NAVIGATION_WAIT_MS = 10_000;
const NAVIGATION_POLL_MS = 50;

/** The tab once no navigation is pending on it.
 *
 * While one is, `tab.url` still names the page being LEFT, yet DevTools holds
 * every renderer-bound command until the commit — so a command approved by that
 * url runs in the page the tab arrives at (measured, Chrome 161: an `evaluate`
 * gated on A returned B's text). The url is therefore no answer at all until
 * `pendingUrl` is gone. */
export async function settledTab(tabId: number, startedAt?: number): Promise<chrome.tabs.Tab> {
  const until = Date.now() + Math.min(NAVIGATION_WAIT_MS, budgetLeft(startedAt, Date.now()));
  for (;;) {
    const tab = await getTabOrGone(tabId);
    if (!tab.pendingUrl) return tab;
    if (Date.now() + NAVIGATION_POLL_MS > until) {
      throw new BridgeError(
        'page_navigating',
        'the tab is on its way to another page that has not answered yet — nothing was read ' +
          'or done; retry once it has loaded, or navigate somewhere else',
      );
    }
    await new Promise((r) => setTimeout(r, NAVIGATION_POLL_MS));
  }
}

/** Between a tool's entry check and its `attach`: wait out a navigation that is
 * already under way. The renderer-bound commands of attach and of resolving a
 * target would be held by it, without a deadline of their own. */
export async function awaitSettledTab(tab: chrome.tabs.Tab, startedAt?: number): Promise<void> {
  if (tab.pendingUrl) await settledTab(tab.id!, startedAt);
}

/** The gate for something about to ACT: call it after `attach` and after the
 * target was resolved to an objectId, immediately before the action.
 *
 * The entry check answered for the page the call STARTED on; the page is free
 * to leave during attach and resolve. A handle resolved before this check is
 * bound to its own document, so the order "resolve, then ask where the tab is"
 * proves the handle's page: had the resolve reached another document, the url
 * read here is that document's. Returns the url acted on, for the result and
 * the audit row. */
export async function ensureDocumentAllowed(
  tabId: number,
  startedAt?: number,
  check: (url: string | undefined) => Promise<void> = ensureAllowed,
): Promise<string> {
  const { url } = await settledTab(tabId, startedAt);
  await check(url);
  ensureTimeLeft(startedAt);
  return url!;
}
