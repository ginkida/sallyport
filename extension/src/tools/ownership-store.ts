/** Chrome-bound persistence for the tab-ownership epoch map (invariant #13).
 *
 * The pure registry lives in `ownership.ts`; this thin layer ties it to the
 * browser so it survives an MV3 service-worker eviction:
 *  - `persistEpochs` snapshots the map into `chrome.storage.session` (cleared
 *    when the browser closes, but kept across SW restarts — exactly the
 *    lifetime a tab id has);
 *  - `loadEpochs` rehydrates it on SW boot;
 *  - `reconcileWithLiveTabs` prunes ids whose tab is gone, against the live
 *    `chrome.tabs.query` set, before any owned-tab call is honoured.
 *
 * Every call is best-effort: a storage/query failure must never crash a tool
 * call (the daemon remains the authoritative gate), so failures are swallowed.
 * Chrome-bound, so it sits outside the vitest coverage gate (the pure primitives
 * it drives are unit-tested in ownership.test.ts; this is exercised via manual
 * `sallyport-daemon exec`). */

import { getSettings } from '../storage.js';
import { BridgeError } from './errors.js';
import {
  agentTabInfo,
  dropEpoch,
  getEpoch,
  hydrateEpochs,
  planEviction,
  reconcileEpochs,
  serializeEpochs,
} from './ownership.js';
import { closeAgentTab, pageTargets } from './quiet-leave.js';

const STORE_KEY = 'sallyport_epochs';

/** The stored map could not be read. */
let unread = false;

/** Snapshot the in-memory epoch map into chrome.storage.session. Returns whether
 * that worked. */
export async function persistEpochs(): Promise<boolean> {
  try {
    await chrome.storage.session.set({ [STORE_KEY]: serializeEpochs() });
    return true;
  } catch {
    // best-effort: a failed persist only costs us reconciliation on next wake.
    return false;
  }
}

/** For a release, which the daemon forgets once it is confirmed: would the next
 * worker know what this one does? Throws if not, and the daemon asks again.
 * Always writes: another release may have a write under way that is yet to fail. */
export async function requireEpochsSaved(): Promise<void> {
  if (!(await persistEpochs()) || unread) {
    throw new BridgeError('error', 'the record of agent tabs could not be read or saved');
  }
}

let loaded = false;
let markLoaded: () => void = () => undefined;
const loadedOnce = new Promise<void>((resolve) => {
  markLoaded = resolve;
});

/** Has the epoch map been rehydrated in this worker? Until it has, "not an
 * agent tab" is not an answer — the map is merely empty. A browser event that
 * WAKES the worker (the human clicking into an agent tab while no daemon is
 * connected) is delivered before `loadEpochs` has run, and a listener that
 * consulted the map then would drop the one event that says "a person is
 * looking at this tab". Such listeners wait on `whenEpochsLoaded`. */
export function epochsLoaded(): boolean {
  return loaded;
}

export function whenEpochsLoaded(): Promise<void> {
  return loadedOnce;
}

/** Rehydrate the epoch map from chrome.storage.session (SW boot). */
export async function loadEpochs(): Promise<void> {
  try {
    const got = await chrome.storage.session.get(STORE_KEY);
    hydrateEpochs((got as Record<string, unknown>)[STORE_KEY]);
  } catch {
    // storage unavailable — start from an empty map.
    unread = true;
  } finally {
    loaded = true;
    markLoaded();
  }
}

/** Prune epochs for tabs that no longer exist, against the live tab set, and
 * persist if anything changed. Run on SW wake before honouring owned-tab calls
 * so a recycled id never resolves to the wrong page. */
export async function reconcileWithLiveTabs(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({});
    const live = new Set<number>();
    for (const t of tabs) if (typeof t.id === 'number') live.add(t.id);
    const removed = reconcileEpochs(live);
    if (removed.length) await persistEpochs();
  } catch {
    // query unavailable — leave the map as-is; the daemon gate still holds.
  }
}

/** How long we wait for one evicted tab to actually close.
 *
 * `chrome.tabs.remove` resolves only once the tab is GONE, and a page with a
 * `beforeunload` handler can hold that open indefinitely (the dialog is browser
 * UI; with dialog handling off, nobody answers it). The reaper therefore closes
 * QUIETLY ONLY (`closeAgentTab` with `quietOnly`) and never uses that removal;
 * the deadline bounds the quiet attempt (a debugger attach, the close, the
 * wait for `tabs.onRemoved`). This runs on the create
 * path, so an unbounded wait would hang the agent's `navigate` behind a page
 * nobody is looking at. */
const EVICT_DEADLINE_MS = 2000;

/** Close enough of our own tabs to make room for one more (the tab reaper).
 *
 * Called on the create-own path, before a new agent tab is opened. The POLICY
 * is `planEviction` (pure, unit-tested, and deliberately unable to touch a tab
 * the human engaged with or a live other session's); this is only its chrome
 * wiring. Returns the ids actually closed.
 *
 * Every step is best-effort and bounded: the point is to keep the browser from
 * filling up, and failing an agent's navigate because a doomed tab would not
 * die is a strictly worse outcome than one extra tab. A tab that does NOT close
 * keeps its epoch, so it stays visible to the popup's "Agent tabs" sweep —
 * dropping it there would strand it open, attached, and unreachable by every
 * path that could have tidied it. */
export async function reapAgentTabs(group?: string): Promise<number[]> {
  let doomed: number[] = [];
  try {
    const { maxAgentTabs } = await getSettings();
    doomed = planEviction(agentTabInfo(), maxAgentTabs, group);
  } catch {
    return []; // settings unreadable — never block a create over housekeeping
  }
  if (doomed.length === 0) return [];

  const closed: number[] = [];
  const candidates = doomed.map((tabId) => ({ tabId, epoch: getEpoch(tabId) }));
  const targets = await pageTargets();
  await Promise.all(
    candidates.map(async ({ tabId, epoch }) => {
      // A tab id can change hands across the lookup. Only close the target
      // from this snapshot while it still belongs to the selected tab.
      const changed = () => getEpoch(tabId) !== epoch;
      if (!epoch || changed() || !targets.has(tabId)) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), EVICT_DEADLINE_MS);
      });
      try {
        const outcome = await Promise.race([
          // QUIET ONLY: an evicted tab with a beforeunload handler would
          // otherwise raise its agent window over the human's work to ask
          // (quiet-leave.ts). Housekeeping never pays for itself with focus
          // theft — a tab that cannot go quietly is kept, not removed with a
          // prompt (and nothing is left running that could raise one later).
          closeAgentTab(tabId, { quietOnly: true, targets, unless: changed }).then((outcome) =>
            outcome === 'quiet' ? ('closed' as const) : ('kept' as const),
          ),
          deadline,
        ]);
        if (outcome === 'closed') {
          closed.push(tabId);
          if (!changed()) dropEpoch(tabId);
        }
      } catch {
        // already gone, or refused — leave the epoch so the popup can sweep it
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }),
  );
  // `chrome.tabs.onRemoved` normally does this bookkeeping, but it is a
  // separate event we may not have observed yet — and the count this reaper
  // reads next time depends on it being right.
  if (closed.length) await persistEpochs();
  return closed;
}
