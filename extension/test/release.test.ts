import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runTool } from '../src/tools.js';
import {
  mayClose,
  parseReleaseEntries,
  RELEASE_WAIT_MS,
  releaseAction,
  releaseLateTabs,
  releaseStrandedTabs,
  releaseTabs,
} from '../src/tools/release.js';
import {
  adoptOpenedTab,
  agentTabInfo,
  clearAllEpochs,
  dropEpoch,
  endAction,
  getEpoch,
  markHumanTab,
  mintEpoch,
  setBrokerMode,
  takeAdoptedTabs,
  tabIsOrphaned,
} from '../src/tools/ownership.js';
import { loadEpochs, persistEpochs } from '../src/tools/ownership-store.js';
import { resetAttachedTabs } from '../src/tools/cdp.js';
import { onTab } from '../src/tools/tab-chain.js';
import { getAudit, setSettings } from '../src/storage.js';

type Calls = {
  removed: number[];
  /** Closed through `Target.closeTarget` (no beforeunload prompt). */
  closedQuietly: number[];
  updated: Array<{ tabId: number; muted?: boolean }>;
  detached: number[];
};

/** Minimal chrome for the release path: storage (settings live in local),
 * tabs.remove/update, and a debugger whose detach we can observe. */
function installChromeMock(opts: { removeFails?: Set<number>; quietClose?: boolean } = {}): Calls {
  const calls: Calls = { removed: [], closedQuietly: [], updated: [], detached: [] };
  const removedListeners = new Set<(id: number) => void>();
  const local = new Map<string, unknown>();
  const session = new Map<string, unknown>();
  const store = (m: Map<string, unknown>) => ({
    async get(keys: string | string[]) {
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (m.has(k)) out[k] = m.get(k);
      return out;
    },
    async set(obj: Record<string, unknown>) {
      for (const [k, v] of Object.entries(obj)) m.set(k, v);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) m.delete(k);
    },
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: { local: store(local), session: store(session) },
    tabs: {
      async remove(tabId: number) {
        if (opts.removeFails?.has(tabId)) throw new Error('tab refused to close');
        calls.removed.push(tabId);
      },
      async update(tabId: number, info: { muted?: boolean }) {
        calls.updated.push({ tabId, muted: info.muted });
        return { id: tabId };
      },
      onRemoved: {
        addListener(fn: (id: number) => void) {
          removedListeners.add(fn);
        },
        removeListener(fn: (id: number) => void) {
          removedListeners.delete(fn);
        },
      },
      async get(tabId: number) {
        if (calls.closedQuietly.includes(tabId)) throw new Error(`No tab with id: ${tabId}.`);
        return { id: tabId };
      },
    },
    debugger: {
      async detach(target: { tabId: number }) {
        calls.detached.push(target.tabId);
      },
      // Without `quietClose` the debugger has no getTargets — the quiet route
      // is unavailable and the plain removal runs, as on any older mock.
      ...(opts.quietClose
        ? {
            async getTargets() {
              return [11, 12, 13, 21].map((tabId) => ({ id: `T${tabId}`, tabId, type: 'page' }));
            },
            async attach() {},
            async sendCommand(target: { tabId: number }, method: string) {
              if (method !== 'Target.closeTarget') return {};
              calls.closedQuietly.push(target.tabId);
              for (const fn of [...removedListeners]) fn(target.tabId);
              throw new Error('Detached while handling command.');
            },
          }
        : {}),
      onDetach: { addListener() {} },
      onEvent: { addListener() {} },
    },
  };
  return calls;
}

describe('releaseAction — what happens to a disconnected session tabs', () => {
  it('closes by default — nobody can reach a finished session tabs again', () => {
    expect(releaseAction(false)).toBe('close');
  });

  it('hands every tab back when the human asked to keep them', () => {
    expect(releaseAction(true)).toBe('hand-back');
    expect(releaseAction(true, true)).toBe('hand-back');
  });

  it('never closes a tab the human engaged with', () => {
    expect(releaseAction(false, true)).toBe('hand-back');
  });
});

describe('mayClose — the epoch is what makes destroying a tab safe', () => {
  it('allows a close only on an exact epoch match', () => {
    expect(mayClose({ tabId: 1, epoch: 'e1' }, 'e1')).toBe(true);
  });

  it('refuses when the daemon epoch and ours disagree — a RECYCLED id', () => {
    // The case that matters: the daemon's registry can outlive a browser
    // restart while our epoch map (chrome.storage.session) cannot, so id 7 can
    // be a different, live tab belonging to another session by now.
    expect(mayClose({ tabId: 7, epoch: 'stale' }, 'fresh')).toBe(false);
  });

  it('refuses when either side has no epoch (fail-closed)', () => {
    expect(mayClose({ tabId: 1 }, 'e1')).toBe(false);
    expect(mayClose({ tabId: 1, epoch: 'e1' }, undefined)).toBe(false);
  });
});

describe('parseReleaseEntries', () => {
  it('keeps well-formed entries and drops anything else', () => {
    expect(
      parseReleaseEntries([
        { tabId: 1, epoch: 'e1' },
        { tabId: 2 },
        { tabId: 'x', epoch: 'e' },
        { epoch: 'e' },
        null,
        7,
      ]),
    ).toEqual([{ tabId: 1, epoch: 'e1' }, { tabId: 2 }]);
    expect(parseReleaseEntries(undefined)).toEqual([]);
    expect(parseReleaseEntries('nope')).toEqual([]);
  });
});

describe('releaseTabs — the destructive path', () => {
  beforeEach(() => {
    clearAllEpochs();
    resetAttachedTabs();
  });

  it('with keep on, stops driving the tabs but never closes them', async () => {
    const calls = installChromeMock();
    const e1 = mintEpoch(11);
    const e2 = mintEpoch(12);
    await setSettings({ keepAgentTabsOnDisconnect: true });

    const res = await releaseTabs({
      tabs: [
        { tabId: 11, epoch: e1 },
        { tabId: 12, epoch: e2 },
      ],
    });

    expect(res.data).toEqual({ released: 2, closed: 0 });
    expect(calls.removed).toEqual([]);
    expect(calls.updated).toEqual([
      { tabId: 11, muted: false },
      { tabId: 12, muted: false },
    ]);
    // The epoch SURVIVES a hand-back: it is what keeps the tab in the popup's
    // "Agent tabs" list, which is the documented way to sweep up orphans.
    expect(getEpoch(11)).toBe(e1);
    expect(getEpoch(12)).toBe(e2);
    // ...and both are now ORPHANS: their session is gone, so no client can name
    // them again, which is what makes them the reaper's first candidates.
    expect(agentTabInfo().map((t) => [t.tabId, t.orphaned])).toEqual([
      [11, true],
      [12, true],
    ]);
  });

  it('releases a big session in bounded parallel batches, not one at a time', async () => {
    // Serially, every tab costs its own detach round-trip (bounded by the
    // renderer, up to 2 s each in cdp.ts) — so the session that opened the most
    // tabs was exactly the one whose release outran the daemon's 60 s request
    // timeout and got dropped, leaving every one of its tabs attached.
    const calls = installChromeMock();
    const entries = [];
    for (let tabId = 1; tabId <= 20; tabId++) {
      entries.push({ tabId, epoch: mintEpoch(tabId) });
    }
    await setSettings({ keepAgentTabsOnDisconnect: true });

    const res = await releaseTabs({ tabs: entries });

    expect(res.data).toEqual({ released: 20, closed: 0 });
    expect(calls.detached.length).toBe(20);
    expect(new Set(calls.detached)).toEqual(new Set(entries.map((e) => e.tabId)));
  });

  it('never falls back to the plain removal: a tab it cannot close quietly is handed back', async () => {
    // No quiet route (no debugger foothold — DevTools holds the tab). The plain
    // `tabs.remove` is the one close with no last-moment "is a person on this
    // tab?" check, and it can raise a beforeunload prompt — housekeeping never
    // uses it. The tab stays, detached and orphaned, for the reaper or the popup.
    const calls = installChromeMock();
    const e1 = mintEpoch(11);

    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch: e1 }] });

    expect(res.data).toEqual({ released: 1, closed: 0 });
    expect(calls.removed).toEqual([]);
    expect(calls.detached).toEqual([11]);
    expect(getEpoch(11)).toBe(e1);
    expect(agentTabInfo()[0].orphaned).toBe(true);
  });

  it('closes WITHOUT the beforeunload prompt — no window raised, no release stuck on it', async () => {
    const calls = installChromeMock({ quietClose: true });
    const e1 = mintEpoch(11);
    await setSettings({ keepAgentTabsOnDisconnect: false });

    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch: e1 }] });

    expect(res.data).toEqual({ released: 1, closed: 1 });
    expect(calls.closedQuietly).toEqual([11]);
    expect(calls.removed).toEqual([]);
    expect(getEpoch(11)).toBeUndefined();
  });

  it('never closes a tab the human engaged with — it is handed back', async () => {
    const calls = installChromeMock({ quietClose: true });
    const e1 = mintEpoch(12);
    const e2 = mintEpoch(13);
    markHumanTab(12);
    // No setting stored at all: this is the DEFAULT path.

    const res = await releaseTabs({
      tabs: [
        { tabId: 12, epoch: e1 },
        { tabId: 13, epoch: e2 },
      ],
    });

    expect(res.data).toEqual({ released: 2, closed: 1 });
    expect(calls.closedQuietly).toEqual([13]);
    expect(calls.removed).toEqual([]);
    // Open, no longer driven, unmuted, still listed in the popup's sweep.
    expect(calls.detached).toEqual([12]);
    expect(calls.updated).toEqual([{ tabId: 12, muted: false }]);
    expect(getEpoch(12)).toBe(e1);
    expect(getEpoch(13)).toBeUndefined();
  });

  it('never touches a tab we did not create, in either mode', async () => {
    for (const closeOnDisconnect of [false, true]) {
      clearAllEpochs();
      const calls = installChromeMock();
      await setSettings({ keepAgentTabsOnDisconnect: !closeOnDisconnect });

      const res = await releaseTabs({ tabs: [{ tabId: 999, epoch: 'whatever' }] });

      expect(res.data).toEqual({ released: 0, closed: 0 });
      expect(calls.removed).toEqual([]);
      expect(calls.updated).toEqual([]);
      expect(calls.detached).toEqual([]);
    }
  });

  it('leaves the new owner completely alone on an epoch mismatch', async () => {
    // A recycled id: we minted a fresh epoch for tab 7, the disconnecting
    // client names the stale one it recorded before the browser restarted.
    const calls = installChromeMock();
    const current = mintEpoch(7);
    await setSettings({ keepAgentTabsOnDisconnect: false });

    const res = await releaseTabs({ tabs: [{ tabId: 7, epoch: 'stale-epoch' }] });

    expect(res.data).toEqual({ released: 0, closed: 0 });
    expect(calls.removed).toEqual([]); // the live tab of another session survives
    expect(calls.detached).toEqual([]);
    expect(calls.updated).toEqual([]);
    expect(agentTabInfo()).toMatchObject([{ epoch: current, orphaned: false }]);
  });

  it.each([1, 2])(
    'rechecks the epoch when the id changes during visibility check %i',
    async (step) => {
      const calls = installChromeMock({ quietClose: true });
      const epoch = mintEpoch(11);
      const get = chrome.tabs.get;
      let checks = 0;
      chrome.tabs.get = (tabId: number) => {
        if (++checks === step) mintEpoch(tabId);
        return get(tabId);
      };
      const res = await releaseTabs({ tabs: [{ tabId: 11, epoch }] });
      expect(calls.closedQuietly).toEqual([]);
      expect(res.data).toEqual({ released: 0, closed: 0 });
      expect(calls.detached).toEqual([]);
      expect(calls.updated).toEqual([]);
      expect(agentTabInfo()[0].orphaned).toBe(false);
    },
  );

  it('does not detach a new owner that appeared while the viewport was restored', async () => {
    const calls = installChromeMock();
    const epoch = mintEpoch(11);
    await setSettings({ keepAgentTabsOnDisconnect: true });
    const send = chrome.debugger.sendCommand;
    let restored = false;
    chrome.debugger.sendCommand = (async (target, method, params) => {
      if (method.startsWith('Emulation.') && !restored) {
        restored = true;
        mintEpoch(11);
      }
      return send(target, method, params);
    }) as typeof send;
    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch }] });
    expect(restored).toBe(true);
    expect(res.data).toEqual({ released: 0, closed: 0 });
    expect(calls.detached).toEqual([]);
    expect(calls.updated).toEqual([]);
  });

  it('falls back to handing the tab back when the close fails', async () => {
    const calls = installChromeMock({ removeFails: new Set([11]) });
    const e1 = mintEpoch(11);
    await setSettings({ keepAgentTabsOnDisconnect: false });

    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch: e1 }] });

    expect(res.data).toEqual({ released: 1, closed: 0 });
    expect(calls.detached).toEqual([11]);
    // The epoch is kept, so a survivor stays trackable in the popup's sweep.
    expect(getEpoch(11)).toBe(e1);
  });
});

describe('release by connection group', () => {
  beforeEach(() => {
    clearAllEpochs();
    resetAttachedTabs();
    setBrokerMode(true);
  });

  it.each([false, true])(
    'releases a popup opened after the last reply (restart: %s)',
    async (restart) => {
      const calls = installChromeMock({ quietClose: true });
      const epoch = mintEpoch(11, 'same label', 'finished');
      mintEpoch(13, 'same label', 'live');
      endAction(11, 0);
      expect(adoptOpenedTab(12, 11, 'https://example.test', 4000)).toBe(true);
      if (restart) {
        await persistEpochs();
        clearAllEpochs();
        await loadEpochs();
        setBrokerMode(true);
        expect(takeAdoptedTabs(11)).toEqual([]);
      }

      const result = await runTool('_release_tabs', {
        tabs: [
          { tabId: 11, epoch },
          { tabId: 13, epoch: 'recycled' },
        ],
        group: 'finished',
      });
      expect(result).toEqual({ released: 2, closed: 2 });
      expect(calls.closedQuietly).toEqual([11, 12]);
      expect(calls.detached).toEqual([]);
      expect(agentTabInfo()).toMatchObject([{ tabId: 13, group: 'live', orphaned: false }]);
    },
  );

  it('reports adoptions even when onRemoved drops the opener before close_tab returns', async () => {
    const calls = installChromeMock({ quietClose: true });
    const epoch = mintEpoch(11, 'writer', 'a');
    endAction(11);
    expect(adoptOpenedTab(12, 11)).toBe(true);
    chrome.tabs.onRemoved.addListener(dropEpoch);
    const getTargets = chrome.debugger.getTargets;
    chrome.debugger.getTargets = async () => {
      // Another popup arrives while Chrome is closing the opener.
      expect(adoptOpenedTab(13, 11)).toBe(true);
      return getTargets();
    };

    const result = await runTool('close_tab', { tabId: 11, expectedEpoch: epoch });
    expect(calls.closedQuietly).toEqual([11]);
    expect(getEpoch(11)).toBeUndefined();
    expect(result).toEqual({
      closed: 11,
      openedTabs: [
        { tabId: 12, epoch: getEpoch(12) },
        { tabId: 13, epoch: getEpoch(13) },
      ],
    });
    expect(takeAdoptedTabs(11)).toEqual([]);
  });

  it('leaves the report pending when a close fails', async () => {
    const refused = new Set([11]);
    installChromeMock({ removeFails: refused });
    const args = { tabId: 11, expectedEpoch: mintEpoch(11, 'writer', 'a') };
    endAction(11);
    expect(adoptOpenedTab(12, 11)).toBe(true);
    await expect(runTool('close_tab', args)).rejects.toThrow('tab refused to close');
    refused.clear();
    expect(await runTool('close_tab', args)).toEqual({
      closed: 11,
      openedTabs: [{ tabId: 12, epoch: getEpoch(12) }],
    });
    expect(takeAdoptedTabs(11)).toEqual([]);
  });

  it('respects the popup keep setting and stops adopting from a handed-back opener', async () => {
    const calls = installChromeMock({ quietClose: true });
    await setSettings({ keepAgentTabsOnDisconnect: true });
    mintEpoch(11, 'writer', 'a');
    endAction(11);
    expect((await releaseTabs({ tabs: [], group: 'a' })).data).toEqual({ released: 1, closed: 0 });
    expect(calls.detached).toEqual([11]);
    expect(adoptOpenedTab(12, 11)).toBe(false);
  });

  it('takes a synchronous snapshot, hands human tabs back and skips them on replay', async () => {
    const calls = installChromeMock({ quietClose: true });
    const human = mintEpoch(11, 'writer', 'a');
    markHumanTab(11);
    mintEpoch(12, 'writer', 'a');
    mintEpoch(13, 'writer', 'a');
    const mock = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
    mock.tabs.get = async (id: number) => ({ id, active: id === 12, windowId: 5 });
    mock.windows = { get: async () => ({ focused: true }) };

    const pending = releaseTabs({ tabs: [], group: 'a' });
    const recycled = mintEpoch(13, 'writer', 'a');
    expect((await pending).data).toEqual({ released: 2, closed: 0 });
    expect(getEpoch(13)).toBe(recycled);
    expect(tabIsOrphaned(13)).toBe(false);
    dropEpoch(13);
    mock.windows.get = async () => ({ focused: false });
    const replay = await releaseTabs({ tabs: [{ tabId: 11, epoch: human }], group: 'a' });
    expect(replay.data).toEqual({ released: 0, closed: 0 });
    expect(calls.closedQuietly).toEqual([]);
    expect(calls.detached.sort()).toEqual([11, 12]);
    expect(tabIsOrphaned(11)).toBe(true);
    expect(tabIsOrphaned(12)).toBe(true);
  });

  it('combines explicit legacy entries with the group and preserves keep after a lost reply', async () => {
    const calls = installChromeMock({ quietClose: true });
    const epoch = mintEpoch(11);
    mintEpoch(12, 'writer', 'a');
    mintEpoch(13);
    const args = { tabs: [{ tabId: 11, epoch }], group: 'a' };
    expect((await releaseTabs({ ...args, keep: true })).data).toEqual({ released: 2, closed: 0 });
    expect((await releaseTabs(args)).data).toEqual({ released: 0, closed: 0 });
    expect(calls.detached).toEqual([11, 12]);
    expect(calls.closedQuietly).toEqual([]);
  });

  it('never closes a tab an overlapping repeat has handed back', async () => {
    const calls = installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    const lookup = chrome.debugger.getTargets;
    let answer = (): void => undefined;
    chrome.debugger.getTargets = async () => {
      await new Promise<void>((go) => (answer = go));
      return lookup();
    };
    const first = releaseTabs({ tabs: [], group: 'a' });
    await new Promise((r) => setTimeout(r, 5));
    await setSettings({ keepAgentTabsOnDisconnect: true });
    expect((await releaseTabs({ tabs: [], group: 'a' })).data).toEqual({ released: 1, closed: 0 });
    answer();
    expect((await first).data).toEqual({ released: 0, closed: 0 });
    expect(calls.closedQuietly).toEqual([]);
    expect(tabIsOrphaned(11)).toBe(true);
  });

  it('keeps a tab that comes to the front while the debugger attaches to close it', async () => {
    const calls = installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    let front = false;
    const mock = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
    mock.tabs.get = async (id: number) => ({ id, active: true, windowId: 5 });
    mock.windows = { get: async () => ({ focused: front }) };
    mock.debugger.attach = async () => void (front = true);
    expect((await releaseTabs({ tabs: [], group: 'a' })).data).toEqual({ released: 1, closed: 0 });
    expect(calls.closedQuietly).toEqual([]);
  });

  it('waits for a call still running on the tab, and lets none start on it later', async () => {
    const calls = installChromeMock({ quietClose: true });
    const epoch = mintEpoch(11, 'writer', 'a');
    markHumanTab(11);
    let finish = (): void => undefined;
    const running = onTab(11, () => new Promise<void>((go) => (finish = go)));
    const release = releaseTabs({ tabs: [], group: 'a' });
    const queued = runTool('reload', { tabId: 11, expectedEpoch: epoch });
    const refused = expect(queued).rejects.toMatchObject({ code: 'tab_gone' });
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.detached).toEqual([]);
    finish();
    await running;
    expect((await release).data).toEqual({ released: 1, closed: 0 });
    await refused;
    expect(calls.detached).toEqual([11]);
  });

  it('does not wait forever for one that is stuck, nor hold up the other tabs', async () => {
    const calls = installChromeMock({ quietClose: true });
    mintEpoch(21, 'writer', 'a'); // its queue stays stuck: used by no other test
    mintEpoch(12, 'writer', 'a');
    vi.useFakeTimers();
    try {
      void onTab(21, () => new Promise(() => undefined));
      const release = releaseTabs({ tabs: [], group: 'a' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls.closedQuietly).toEqual([12]);
      await vi.advanceTimersByTimeAsync(RELEASE_WAIT_MS);
      expect((await release).data).toEqual({ released: 2, closed: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases what an ended session still opens, and only that', async () => {
    const calls = installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    releaseLateTabs(); // still connected
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.closedQuietly).toEqual([]);
    dropEpoch(11);
    await releaseTabs({ tabs: [], group: 'a' });
    // A `navigate` that was still opening its tab gets it only now.
    mintEpoch(12, 'writer', 'a');
    mintEpoch(13, 'writer', 'b');
    releaseLateTabs();
    await vi.waitFor(() => expect(calls.closedQuietly).toEqual([12]));
    expect(getEpoch(13)).toBeDefined();
  });

  it('keeps those as well when the session asked for that, even if a repeat does not say so', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseTabs({ tabs: [], group: 'a', keep: true });
    await releaseTabs({ tabs: [], group: 'a' });
    mintEpoch(12, 'writer', 'a');
    releaseLateTabs();
    await vi.waitFor(() => expect(tabIsOrphaned(12)).toBe(true));
    expect(calls.closedQuietly).toEqual([]);
  });

  it('is not confirmed until the next worker would know of it', async () => {
    installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    const set = chrome.storage.session.set;
    chrome.storage.session.set = async () => {
      throw new Error('quota');
    };
    await expect(releaseTabs({ tabs: [], group: 'a', keep: true })).rejects.toThrow(/saved/);
    chrome.storage.session.set = set;
    await releaseTabs({ tabs: [], group: 'a', keep: true });
    clearAllEpochs();
    await loadEpochs();
    expect(tabIsOrphaned(11)).toBe(true);
  });

  it('is not confirmed by a repeat while the first is yet to be saved', async () => {
    installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    const args = { tabs: [], group: 'a', keep: true };
    chrome.storage.session.set = () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('quota')), 20));
    const both = await Promise.allSettled([releaseTabs(args), releaseTabs(args)]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });

  it('keeps a late tab when that was the setting as the session ended', async () => {
    const calls = installChromeMock({ quietClose: true });
    await setSettings({ keepAgentTabsOnDisconnect: true });
    await releaseTabs({ tabs: [], group: 'a' });
    await setSettings({ keepAgentTabsOnDisconnect: false });
    mintEpoch(12, 'writer', 'a');
    releaseLateTabs();
    await vi.waitFor(() => expect(tabIsOrphaned(12)).toBe(true));
    expect(calls.closedQuietly).toEqual([]);
  });

  it('touches nothing while paused, and looks again on the next ack', async () => {
    const calls = installChromeMock({ quietClose: true });
    mintEpoch(11, 'writer', 'a');
    let finish = (): void => undefined;
    const running = onTab(11, () => new Promise<void>((go) => (finish = go)));
    const release = releaseTabs({ tabs: [], group: 'a' });
    const refused = expect(release).rejects.toMatchObject({ code: 'paused' });
    await new Promise((r) => setTimeout(r, 5));
    await setSettings({ paused: true });
    mintEpoch(12, 'writer', 'a');
    releaseLateTabs();
    finish();
    await running;
    await refused;
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.closedQuietly).toEqual([]);
    expect(calls.detached).toEqual([]);
    await setSettings({ paused: false });
    releaseLateTabs();
    await vi.waitFor(() => expect(calls.closedQuietly).toEqual([11, 12]));
  });

  it('never stores the release group in the audit log', async () => {
    installChromeMock();
    await runTool('_release_tabs', { tabs: [], group: 'private-key' });
    const rows = await getAudit();
    expect(rows).toMatchObject([{ tool: '_release_tabs', ok: true }]);
    expect(JSON.stringify(rows)).not.toContain('private-key');
  });
});

describe('releaseStrandedTabs — a daemon that died sends no _release_tabs', () => {
  beforeEach(() => {
    clearAllEpochs();
    resetAttachedTabs();
  });

  it('does nothing on the first ack of a browser session, only remembers the daemon', async () => {
    // The tabs may belong to live sessions of the very daemon answering (the
    // extension was just updated under it) — nothing to compare, nothing done.
    const calls = installChromeMock({ quietClose: true });
    const e1 = mintEpoch(11);

    expect(await releaseStrandedTabs('boot-a')).toBe(0);

    expect(calls.closedQuietly).toEqual([]);
    expect(calls.detached).toEqual([]);
    expect(getEpoch(11)).toBe(e1);
  });

  it('does nothing when the same daemon answers again (reconnect, worker restart)', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);

    expect(await releaseStrandedTabs('boot-a')).toBe(0);

    expect(calls.closedQuietly).toEqual([]);
    expect(getEpoch(11)).toBeDefined();
  });

  it('closes the previous daemon tabs when a DIFFERENT one answers, keeping the human ones', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);
    const kept = mintEpoch(12);
    markHumanTab(12);

    expect(await releaseStrandedTabs('boot-b')).toBe(2);

    expect(calls.closedQuietly).toEqual([11]);
    expect(calls.removed).toEqual([]);
    expect(calls.detached).toEqual([12]);
    expect(getEpoch(11)).toBeUndefined();
    expect(getEpoch(12)).toBe(kept);
    expect(agentTabInfo().find((t) => t.tabId === 12)?.orphaned).toBe(true);
    // ...and the new daemon is the remembered one now.
    mintEpoch(13);
    expect(await releaseStrandedTabs('boot-b')).toBe(0);
    expect(getEpoch(13)).toBeDefined();
  });

  it('never takes a tab the NEW daemon created after its ack', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);

    const pending = releaseStrandedTabs('boot-b'); // candidates snapshotted here
    mintEpoch(13); // the new daemon's first create, racing the release
    await pending;

    expect(calls.closedQuietly).toEqual([11]);
    expect(getEpoch(13)).toBeDefined();
  });

  it('leaves alone a tab whose id was re-minted while the release was starting', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);

    const pending = releaseStrandedTabs('boot-b');
    const fresh = mintEpoch(11); // same id, a new owner
    await pending;

    expect(calls.closedQuietly).toEqual([]);
    expect(getEpoch(11)).toBe(fresh);
  });

  it('hands everything back when the human keeps tabs, and skips tabs already orphaned', async () => {
    const calls = installChromeMock({ quietClose: true });
    await setSettings({ keepAgentTabsOnDisconnect: true });
    await releaseStrandedTabs('boot-a');
    const e1 = mintEpoch(11);
    const e2 = mintEpoch(12);
    await releaseTabs({ tabs: [{ tabId: 12, epoch: e2 }] }); // an ordinary disconnect
    calls.detached.length = 0;

    expect(await releaseStrandedTabs('boot-b')).toBe(1);

    expect(calls.closedQuietly).toEqual([]);
    expect(calls.detached).toEqual([11]);
    expect(getEpoch(11)).toBe(e1);
  });

  it('is inert for a daemon that names no boot id, and never throws without storage', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);

    expect(await releaseStrandedTabs(undefined)).toBe(0);
    (globalThis as unknown as { chrome: { storage: unknown } }).chrome.storage = {};
    expect(await releaseStrandedTabs('boot-b')).toBe(0);

    expect(calls.closedQuietly).toEqual([]);
  });
});

describe('release — review fixes', () => {
  beforeEach(() => {
    clearAllEpochs();
    resetAttachedTabs();
  });

  it('hands back the tab the human has IN FRONT of them, mark or no mark', async () => {
    // Active tab of the focused window, never marked `human` (the worker was
    // asleep for the activation, or the person simply never switched tabs).
    const calls = installChromeMock({ quietClose: true });
    const chromeMock = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
    chromeMock.tabs.get = async (tabId: number) => ({
      id: tabId,
      active: tabId === 12,
      windowId: 5,
    });
    chromeMock.windows = { get: async () => ({ focused: true }) };
    const e1 = mintEpoch(11);
    const e2 = mintEpoch(12);

    const res = await releaseTabs({
      tabs: [
        { tabId: 11, epoch: e1 },
        { tabId: 12, epoch: e2 },
      ],
    });

    expect(res.data).toEqual({ released: 2, closed: 1 });
    expect(calls.closedQuietly).toEqual([11]);
    expect(calls.removed).toEqual([]);
    expect(calls.detached).toEqual([12]);
    expect(getEpoch(12)).toBe(e2);
  });

  it('a client that asked to keep its tabs (exec) gets them handed back, whatever the setting', async () => {
    const calls = installChromeMock({ quietClose: true });
    const e1 = mintEpoch(11);

    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch: e1 }], keep: true });

    expect(res.data).toEqual({ released: 1, closed: 0 });
    expect(calls.closedQuietly).toEqual([]);
    expect(calls.detached).toEqual([11]);
    // Only the literal `true` counts — nothing truthy-but-odd keeps a tab.
    const e2 = mintEpoch(12);
    const res2 = await releaseTabs({ tabs: [{ tabId: 12, epoch: e2 }], keep: 'yes' });
    expect(res2.data).toEqual({ released: 1, closed: 1 });
  });

  it('a stranded release cut short is resumed by the next ack of the same daemon', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    const e1 = mintEpoch(11);
    // The worker died right after remembering the new daemon: the candidate
    // list is on record, nothing was released.
    await chrome.storage.session.set({
      sallyport_daemon_boot: 'boot-b',
      sallyport_stranded_tabs: [{ tabId: 11, epoch: e1 }],
    });
    mintEpoch(13); // the new daemon's own tab — must not be swept up

    expect(await releaseStrandedTabs('boot-b')).toBe(1);

    expect(calls.closedQuietly).toEqual([11]);
    expect(getEpoch(13)).toBeDefined();
    // ...and only once.
    mintEpoch(11);
    expect(await releaseStrandedTabs('boot-b')).toBe(0);
    expect(getEpoch(11)).toBeDefined();
  });
});

describe('release — races found in review', () => {
  beforeEach(() => {
    clearAllEpochs();
    resetAttachedTabs();
  });

  it('two overlapping acks of the new daemon never take the new daemon own tab', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);

    const first = releaseStrandedTabs('boot-b'); // snapshot: [11]
    mintEpoch(13); // boot-b's first tab
    const second = releaseStrandedTabs('boot-b'); // snapshot: [13] — must be ignored
    await Promise.all([first, second]);

    expect(calls.closedQuietly).toEqual([11]);
    expect(getEpoch(13)).toBeDefined();
  });

  it('a human who engages while the release is deciding keeps the tab', async () => {
    const calls = installChromeMock({ quietClose: true });
    const chromeMock = (globalThis as unknown as { chrome: Record<string, any> }).chrome;
    const e1 = mintEpoch(11);
    let asked = 0;
    chromeMock.tabs.get = async (tabId: number) => {
      // First look (release.ts): in the background. Second look (the close
      // itself): the human has just clicked into it.
      asked++;
      if (asked === 2) markHumanTab(11);
      return { id: tabId, active: false, windowId: 5 };
    };

    const res = await releaseTabs({ tabs: [{ tabId: 11, epoch: e1 }] });

    expect(res.data).toEqual({ released: 1, closed: 0 });
    expect(calls.closedQuietly).toEqual([]);
    expect(calls.removed).toEqual([]);
    expect(getEpoch(11)).toBe(e1);
  });

  it('a paused bridge releases nothing, and the list waits for the next ack', async () => {
    const calls = installChromeMock({ quietClose: true });
    await releaseStrandedTabs('boot-a');
    mintEpoch(11);
    await setSettings({ paused: true });

    expect(await releaseStrandedTabs('boot-b')).toBe(0);
    expect(calls.closedQuietly).toEqual([]);

    await setSettings({ paused: false });
    mintEpoch(13);
    expect(await releaseStrandedTabs('boot-b')).toBe(1);
    expect(calls.closedQuietly).toEqual([11]);
    expect(getEpoch(13)).toBeDefined();
  });
});
