/**
 * `navigate`'s clobber gate. Reusing an existing tab destroys whatever it
 * holds, so navigate must refuse to replace a non-allowlisted *content* tab
 * the same way `close_tab` refuses to close one (invariant #12) — otherwise an
 * agent that found a banking/email tab via `list_tabs` could discard it behind
 * the allowlist's back by navigating it to an allowlisted URL.
 *
 * navigate is chrome-bound, so we drive it against a `chrome.tabs` mock that
 * records which mutation (update vs create) it performed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeTab,
  isBlankTarget,
  landedElsewhere,
  listTabs,
  navigate,
  reload,
  resolveTab,
  waitForLoad,
} from '../src/tools/tabs.js';
import { getAudit, setAllowlist, setSettings } from '../src/storage.js';
import { runTool } from '../src/tools.js';
import { loadEpochs } from '../src/tools/ownership-store.js';
import {
  adoptOpenedTab,
  agentTabIds,
  agentTabInfo,
  clearAllEpochs,
  getEpoch,
  markHumanTab,
  mintEpoch,
  setBrokerMode,
} from '../src/tools/ownership.js';
import {
  agentWindowIds,
  forgetAgentWindow,
  graceRemainingMs,
  resetAgentWindow,
  shouldRestoreFocus,
} from '../src/tools/agent-window.js';
import { resetAttachedTabs } from '../src/tools/cdp.js';
import { DISARM_FN, PREPARE_LEAVE_FN, REARM_FN } from '../src/tools/quiet-leave.js';

type MockTab = { id: number; url: string; status?: string; windowId?: number; active?: boolean };

type Calls = {
  update: Array<{ tabId: number; url: string }>;
  create: Array<{ url: string }>;
  // Broker-mode focus mitigation: dedicated agent window + windowed tab creates.
  windowsCreate: Array<{ url: string; focused?: boolean; incognito?: boolean }>;
  tabCreate: Array<{ url: string; windowId?: number; active?: boolean }>;
  muted: Array<{ tabId: number; muted: boolean }>;
  windowsFocus: Array<{ windowId: number; focused?: boolean }>;
  // Which tabs got a chrome.debugger.attach — navigate/reload now attach
  // unconditionally (not just when a waitFor is given) so opted-in capture
  // (dialog handling above all) is live for the page's own load.
  debuggerAttach: number[];
  removed: number[];
  /** Closed through `Target.closeTarget` — no beforeunload, no prompt. */
  closedQuietly: number[];
  /** Every CDP command sent, in order (method + tabId). */
  cdp: Array<{ tabId: number; method: string; params?: Record<string, unknown> }>;
};

function installChromeMock(opts: {
  active?: MockTab;
  tabs?: MockTab[];
  /** Where the browser ACTUALLY ends up, whatever URL it was sent to — the
   * SSO bounce / consent wall / shortener case navigate must now report. */
  redirectTo?: string;
  /** Is Chrome the focused app — does the last-focused window have focus? */
  chromeFocused?: boolean;
  /** The window manager ignores `focused:false` and raises the new window. */
  createStealsFocus?: boolean;
}): Calls {
  const land = (url: string): string => opts.redirectTo ?? url;
  const store = new Map<string, unknown>();
  const calls: Calls = {
    update: [],
    create: [],
    windowsCreate: [],
    tabCreate: [],
    muted: [],
    windowsFocus: [],
    debuggerAttach: [],
    removed: [],
    closedQuietly: [],
    cdp: [],
  };
  const removedListeners = new Set<(id: number) => void>();
  const byId = new Map<number, MockTab>();
  // Window 1 is the human's own (getLastFocused's default answer).
  const windows = new Set<number>([1]);
  let nextTabId = 999;
  let nextWindowId = 5000;
  let focusedWindowId = 1;
  for (const t of opts.tabs ?? []) byId.set(t.id, t);
  if (opts.active) byId.set(opts.active.id, opts.active);

  function getTab(tabId: number): MockTab {
    return byId.get(tabId) ?? { id: tabId, url: 'https://done.example/', status: 'complete' };
  }

  const sessionStore = new Map<string, unknown>();
  const localApi = {
    async get(keys: string | string[]) {
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    },
    async set(obj: Record<string, unknown>) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
    },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: localApi,
      session: {
        async get(key: string) {
          return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {};
        },
        async set(obj: Record<string, unknown>) {
          for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
        },
      },
    },
    tabs: {
      async query() {
        return opts.active ? [opts.active] : [];
      },
      get(tabId: number, cb?: (t: MockTab) => void) {
        const tab = getTab(tabId);
        if (cb) {
          cb(tab);
          return;
        }
        return Promise.resolve(tab);
      },
      update(tabId: number, info: { url?: string; muted?: boolean; active?: boolean }) {
        // MERGE, don't replace: agent tabs get a mute-only update after
        // creation, and a replacing mock would blank the url and hang
        // waitForLoad forever.
        if (info.url !== undefined) calls.update.push({ tabId, url: info.url });
        if (info.url !== undefined) calls.cdp.push({ tabId, method: '(tabs.update)' });
        if (info.muted !== undefined) calls.muted.push({ tabId, muted: info.muted });
        const cur = getTab(tabId);
        // A url update completes the load (as before); other fields merge.
        const next = { ...cur, ...(info.url !== undefined ? { url: land(info.url) } : {}) };
        next.status = 'complete';
        byId.set(tabId, next);
        return Promise.resolve(next);
      },
      remove(tabId: number) {
        calls.removed.push(tabId);
        byId.delete(tabId);
        return Promise.resolve();
      },
      reload(tabId: number, _info?: { bypassCache?: boolean }) {
        // Real Chrome flips status to 'loading' then back to 'complete'; the
        // mock only needs the end state so waitForLoad's fast path resolves.
        // `land` models a reload that does NOT come back to the same page —
        // the expired-session bounce to /login.
        calls.cdp.push({ tabId, method: '(tabs.reload)' });
        const cur = getTab(tabId);
        byId.set(tabId, { ...cur, url: land(cur.url), status: 'complete' });
        return Promise.resolve();
      },
      create(info: { url: string; windowId?: number; active?: boolean }) {
        calls.create.push({ url: info.url });
        calls.tabCreate.push({ url: info.url, windowId: info.windowId, active: info.active });
        const id = nextTabId++;
        const next: MockTab = {
          id,
          url: land(info.url),
          status: 'complete',
          windowId: info.windowId,
        };
        byId.set(id, next);
        return Promise.resolve(next);
      },
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: {
        addListener(fn: (id: number) => void) {
          removedListeners.add(fn);
        },
        removeListener(fn: (id: number) => void) {
          removedListeners.delete(fn);
        },
      },
    },
    debugger: {
      attach(target: { tabId: number }) {
        calls.debuggerAttach.push(target.tabId);
        return Promise.resolve();
      },
      detach() {
        return Promise.resolve();
      },
      getTargets() {
        return Promise.resolve(
          [...byId.keys()].map((tabId) => ({
            id: `T${tabId}`,
            tabId,
            type: 'page',
            attached: false,
          })),
        );
      },
      sendCommand(target: { tabId: number }, method: string, params?: Record<string, unknown>) {
        calls.cdp.push({ tabId: target.tabId, method, ...(params ? { params } : {}) });
        if (method === 'Target.closeTarget') {
          // Chrome closes the page without beforeunload; the session dies with
          // it, which is how the command usually "fails".
          calls.closedQuietly.push(target.tabId);
          byId.delete(target.tabId);
          for (const fn of [...removedListeners]) fn(target.tabId);
          return Promise.reject(new Error('Detached while handling command.'));
        }
        if (method === 'Runtime.evaluate' && params?.expression === 'window') {
          return Promise.resolve({ result: { objectId: 'window-1' } });
        }
        if (
          method === 'Runtime.callFunctionOn' &&
          params?.functionDeclaration === PREPARE_LEAVE_FN
        ) {
          return Promise.resolve({ result: { type: 'object', objectId: 'state-1' } });
        }
        if (method === 'Runtime.callFunctionOn' && params?.functionDeclaration === REARM_FN) {
          return Promise.resolve({ result: { type: 'boolean', value: true } });
        }
        if (method === 'DOMDebugger.getEventListeners') {
          return Promise.resolve({
            listeners: [{ type: 'beforeunload', useCapture: false, handler: { objectId: 'h-1' } }],
          });
        }
        return Promise.resolve({});
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    windows: {
      create(info: { url: string; focused?: boolean; incognito?: boolean }) {
        calls.windowsCreate.push({
          url: info.url,
          focused: info.focused,
          ...(info.incognito !== undefined ? { incognito: info.incognito } : {}),
        });
        const winId = nextWindowId++;
        windows.add(winId);
        if (opts.createStealsFocus) focusedWindowId = winId;
        const id = nextTabId++;
        const tab: MockTab = { id, url: info.url, status: 'complete', windowId: winId };
        byId.set(id, tab);
        return Promise.resolve({ id: winId, tabs: [tab] });
      },
      get(windowId: number) {
        if (windows.has(windowId)) {
          return Promise.resolve({
            id: windowId,
            focused: (opts.chromeFocused ?? true) && focusedWindowId === windowId,
          });
        }
        return Promise.reject(new Error('no such window'));
      },
      getLastFocused() {
        return Promise.resolve({ id: focusedWindowId, focused: opts.chromeFocused ?? true });
      },
      update(windowId: number, info: { focused?: boolean }) {
        calls.windowsFocus.push({ windowId, focused: info.focused });
        if (info.focused) focusedWindowId = windowId;
        return Promise.resolve({ id: windowId });
      },
    },
  };
  return calls;
}

const ALLOW = 'https://allowed.example/next';

beforeEach(async () => {
  installChromeMock({});
  clearAllEpochs(); // resets broker mode + epoch map between tests
  resetAgentWindow(); // forget the dedicated agent window between tests
  resetAttachedTabs(); // forget which tabIds were CDP-attached between tests
});

describe('waitForLoad — vanished tab', () => {
  it('fails fast with tab_gone (not a 30s timeout) when the tab is gone', async () => {
    installChromeMock({});
    // Chrome invokes the get callback with no tab (closed/recycled) instead of
    // throwing; without the guard, ready(undefined) throws inside the callback,
    // is swallowed, and the promise hangs to the timeout with code:'timeout'.
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb: (t?: unknown) => void) => void } };
      }
    ).chrome.tabs.get = (_id, cb) => cb(undefined);
    await expect(waitForLoad(999, 'navigate', 5000)).rejects.toMatchObject({ code: 'tab_gone' });
  });
});

describe('waitForLoad — timeout message names the calling tool', () => {
  it('embeds the passed toolName, not a hardcoded "navigate"', async () => {
    installChromeMock({});
    // A tab that never reaches 'complete' and no onUpdated event ever fires
    // (the mock's addListener is a no-op) — the watchdog is the only way out.
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb: (t?: unknown) => void) => void } };
      }
    ).chrome.tabs.get = (_id, cb) => cb({ status: 'loading', url: 'https://x.example/' });
    await expect(waitForLoad(1, 'history_go', 5)).rejects.toMatchObject({
      code: 'timeout',
      message: 'history_go: page load timeout',
    });
  });
});

describe('waitForLoad — a tab closed mid-load', () => {
  it('fails fast as tab_gone instead of waiting out the watchdog as `timeout`', async () => {
    installChromeMock({});
    type Removed = (id: number) => void;
    let onRemoved: Removed | undefined;
    const tabs = (
      globalThis as unknown as {
        chrome: {
          tabs: {
            get: (id: number, cb: (t?: unknown) => void) => void;
            onRemoved: { addListener: (l: Removed) => void; removeListener: (l: Removed) => void };
          };
        };
      }
    ).chrome.tabs;
    tabs.onRemoved = {
      addListener: (l) => void (onRemoved = l),
      removeListener: () => void (onRemoved = undefined),
    };
    tabs.get = (id, cb) => {
      cb({ id, status: 'loading', url: 'https://x.example/' });
      setTimeout(() => onRemoved?.(id), 10); // the human closes it
    };
    const t0 = Date.now();
    await expect(waitForLoad(1, 'navigate', 5000)).rejects.toMatchObject({ code: 'tab_gone' });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(onRemoved).toBeUndefined(); // listener cleaned up
  });
});

describe('waitForLoad — a load that finishes while the tab is being read', () => {
  type Listener = (id: number, info: { status?: string }, tab: unknown) => void;
  function raceMock(): { listeners: Set<Listener>; removed: () => number } {
    installChromeMock({});
    const listeners = new Set<Listener>();
    let removed = 0;
    const tabs = (
      globalThis as unknown as {
        chrome: {
          tabs: {
            get: (id: number, cb: (t?: unknown) => void) => void;
            onUpdated: {
              addListener: (l: Listener) => void;
              removeListener: (l: Listener) => void;
            };
          };
        };
      }
    ).chrome.tabs;
    tabs.onUpdated = {
      addListener: (l) => void listeners.add(l),
      removeListener: (l) => {
        removed++;
        listeners.delete(l);
      },
    };
    // The snapshot says 'loading', but the page completes BEFORE the callback
    // runs — its one 'complete' event is delivered in between.
    tabs.get = (id, cb) => {
      const done = { status: 'complete', url: 'https://x.example/' };
      for (const l of [...listeners]) l(id, { status: 'complete' }, done);
      cb({ status: 'loading', url: 'https://x.example/' });
    };
    return { listeners, removed: () => removed };
  }

  it('still resolves — the listener exists before the tab is read', async () => {
    // Reading first, subscribing second dropped that event and hung the full
    // watchdog, reporting `timeout` for a page that had loaded in milliseconds.
    const { listeners, removed } = raceMock();
    await expect(waitForLoad(1, 'navigate', 50)).resolves.toBeUndefined();
    expect(listeners.size).toBe(0);
    expect(removed()).toBe(1);
  });
});

describe('navigate — clobber gate (invariant #12 parity with close_tab)', () => {
  it('refuses to replace a non-allowlisted content tab found via list_tabs', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://bank.example/account' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await expect(navigate({ tabId: 7, url: ALLOW })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    expect(calls.update).toHaveLength(0);
    expect(calls.create).toHaveLength(0);
  });

  it('also gates the active tab when no tabId is given', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://bank.example/account' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await expect(navigate({ url: ALLOW })).rejects.toMatchObject({ code: 'domain_not_allowed' });
    expect(calls.update).toHaveLength(0);
  });

  it('allows replacing an allowlisted content tab', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ tabId: 7, url: ALLOW });
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
    expect(calls.create).toHaveLength(0);
  });

  it('gives an embedded wait only what the call has left after a slow load', async () => {
    // The daemon abandons a call at 60 s. A 30 s load plus a fresh 30 s wait
    // used to get there, reporting extension_timeout for a finished navigate.
    installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    const res = await navigate(
      { tabId: 7, url: ALLOW, waitFor: { selector: '#never', timeoutMs: 30_000 } },
      { startedAt: Date.now() - 48_000 },
    );
    const wait = (res.data as { wait: Record<string, unknown> }).wait;
    expect(wait).toMatchObject({ found: false, reason: 'timeout', budgetLimited: true });
    expect(wait.timeoutMs as number).toBeLessThanOrEqual(2_000);
  });

  it('gives the page load only what an overdrawn call has left', async () => {
    // A call that sat behind another on the same tab has already spent most of
    // the daemon's 60 s: a fresh 30 s load watchdog would outlive it.
    installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs.get = (id: number, cb?: (t?: unknown) => void) => {
      const tab = { id, status: 'loading', url: ALLOW };
      if (cb) cb(tab);
      return Promise.resolve(tab);
    };
    const t0 = Date.now();
    await expect(
      navigate({ tabId: 7, url: ALLOW }, { startedAt: t0 - 48_000 }),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('leaves a wait alone when the call has time for all of it', async () => {
    installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    const res = await navigate(
      { tabId: 7, url: ALLOW, waitFor: { selector: '#never', timeoutMs: 300 } },
      { startedAt: Date.now() },
    );
    const wait = (res.data as { wait: Record<string, unknown> }).wait;
    expect(wait).toMatchObject({ found: false, reason: 'timeout', timeoutMs: 300 });
    expect(wait.budgetLimited).toBeUndefined();
  });

  it('navigates over about:blank without an allowlist check on the source', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ tabId: 7, url: ALLOW });
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
  });

  it('navigates over an empty-url tab without a source check', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: '' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ tabId: 7, url: ALLOW });
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
  });

  it('opens a new tab (no clobber) when newTab=true, even over a banking tab', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://bank.example/account' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ url: ALLOW, newTab: true });
    expect(calls.create).toEqual([{ url: ALLOW }]);
    expect(calls.update).toHaveLength(0);
  });

  it('redirects a chrome:// source to a new tab instead of clobbering it', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'chrome://settings' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ tabId: 7, url: ALLOW });
    expect(calls.create).toEqual([{ url: ALLOW }]);
    expect(calls.update).toHaveLength(0);
  });

  it('still rejects a non-allowlisted target before touching any tab', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await expect(navigate({ tabId: 7, url: 'https://evil.example/x' })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    expect(calls.update).toHaveLength(0);
    expect(calls.create).toHaveLength(0);
  });
});

describe('navigate/reload — attach unconditionally (dialogs on the FRESH page must be caught)', () => {
  // An unhandled dialog on load freezes the page; attach() is what lazily
  // turns on capture (console/network/dialog). Before this fix it only ran
  // when a waitFor was passed, so a plain navigate/reload never caught a
  // dialog that opened immediately — this pins that it now always does.
  it('navigate attaches even with no waitFor, for an in-place update', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ tabId: 7, url: ALLOW });
    expect(calls.debuggerAttach).toContain(7);
  });

  it('navigate attaches even with no waitFor, for a newly created tab', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await navigate({ url: ALLOW, newTab: true });
    expect(calls.debuggerAttach.length).toBeGreaterThan(0);
  });

  it('reload attaches even with no explicit trigger for it', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await reload({ tabId: 7 });
    expect(calls.debuggerAttach).toContain(7);
  });
});

describe('navigate/reload — attach is BEST-EFFORT (a debugger conflict must not block the navigation)', () => {
  // Regression: making attach() unconditional must not make navigate/reload
  // hard-depend on chrome.debugger.attach succeeding — a human with DevTools
  // open on the very tab being automated (a routine situation given this
  // project's own usage model: driving the user's own live Chrome profile)
  // would otherwise turn every navigate/reload into a hard failure, where
  // before this feature existed they worked fine without CDP at all.
  function failDebuggerAttach(): void {
    (
      globalThis as unknown as {
        chrome: { debugger: { attach: () => Promise<void> } };
      }
    ).chrome.debugger.attach = () =>
      Promise.reject(new Error('Another debugger is already attached to the tab'));
  }

  it('navigate still succeeds (in-place update) when chrome.debugger.attach fails', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    failDebuggerAttach();
    const result = await navigate({ tabId: 7, url: ALLOW });
    expect(result.data).toMatchObject({ url: ALLOW });
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
  });

  it('navigate still succeeds (new tab) when chrome.debugger.attach fails', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    failDebuggerAttach();
    const result = await navigate({ url: ALLOW, newTab: true });
    expect(result.data).toMatchObject({ url: ALLOW });
    expect(calls.create).toEqual([{ url: ALLOW }]);
  });

  it('reload still succeeds when chrome.debugger.attach fails', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/old' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    failDebuggerAttach();
    const result = await reload({ tabId: 7 });
    expect(result.data).toMatchObject({ tabId: 7 });
    expect(calls.update).toHaveLength(0); // reload doesn't call tabs.update
  });

  it('broker mode: a new tab is still owned (epoch minted) even when attach fails', async () => {
    setBrokerMode(true);
    installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    failDebuggerAttach();
    const result = (await navigate({ url: ALLOW, newTab: true })) as { data: { epoch?: string } };
    // The whole point: attach() throwing must not abort the call before
    // mintEpoch/persistEpochs run — otherwise the created tab is orphaned
    // (open, but unowned on both extension and daemon sides).
    expect(result.data.epoch).toBeTruthy();
  });

  it('broker mode: a popup the new tab opens late in its load is adopted', async () => {
    setBrokerMode(true);
    installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    const { tabs } = (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome;
    const realGet = tabs.get;
    const later = Date.now() + 6_000;
    let adopted = false;
    let opener = 0;
    tabs.get = (id, cb) => {
      if (getEpoch(id) !== undefined && !adopted) {
        opener = id;
        adopted = adoptOpenedTab(99, id, 'https://sso.example/', later);
      }
      return realGet(id, cb);
    };
    await navigate({ url: ALLOW, newTab: true });
    expect(adopted).toBe(true);
    // The call is over: what opens long after it is not its doing.
    expect(adoptOpenedTab(100, opener, 'https://sso.example/', Date.now() + 6_000)).toBe(false);
  });

  it('broker mode: a new tab whose load outlives the watchdog is handed back owned, not orphaned', async () => {
    setBrokerMode(true);
    installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    // The usual shape: the server never answered, so nothing has committed —
    // url is '' and the address sits in pendingUrl.
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs.get = (id: number, cb?: (t?: unknown) => void) => {
      const tab = { id, status: 'loading', url: '', pendingUrl: ALLOW };
      if (cb) cb(tab);
      return Promise.resolve(tab);
    };
    const res = (await navigate(
      {
        url: ALLOW,
        newTab: true,
        waitFor: { selector: '#app', timeoutMs: 5000 },
        observe: { snapshot: 'compact' },
      },
      { startedAt: Date.now() - 48_000 },
    )) as {
      url: string;
      data: {
        tabId: number;
        url: string;
        epoch?: string;
        loaded?: boolean;
        wait?: { reason?: string };
        observed?: { skipped?: string };
      };
    };
    // Failing here used to leave the tab open in the agent window with no
    // epoch minted: owned by nobody, and the agent told to retry (another tab).
    expect(res.data.loaded).toBe(false);
    expect(res.data.epoch).toBeTruthy();
    expect(getEpoch(res.data.tabId)).toBe(res.data.epoch);
    // No page to read yet: said so, rather than no_url dressed as `error` or
    // an observe claiming the tab drifted off the allowlist.
    expect(res.data.wait?.reason).toBe('not_loaded');
    expect(res.data.observed).toEqual({ skipped: 'not_loaded' });
    expect(res.data.url).toBe(ALLOW); // not ''
    expect(res.url).toBe(ALLOW);
  });

  it('broker mode: a new tab closed before it loaded leaves no epoch behind', async () => {
    setBrokerMode(true);
    installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    let createdId: number | undefined;
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs.get = (id: number, cb?: (t?: unknown) => void) => {
      createdId = id;
      if (cb) {
        cb(undefined); // gone
        return undefined;
      }
      return Promise.reject(new Error(`No tab with id: ${id}.`));
    };
    await expect(navigate({ url: ALLOW, newTab: true })).rejects.toMatchObject({
      code: 'tab_gone',
    });
    expect(createdId).toBeDefined();
    expect(getEpoch(createdId!)).toBeUndefined();
  });

  it('a created tab that committed but never reached complete still gets its wait and observe', async () => {
    // One hanging pixel keeps a rendered page 'loading': that is not "nothing
    // to read", so the embedded wait and observation must actually run.
    setBrokerMode(true);
    installChromeMock({ active: { id: 3, url: 'https://allowed.example/old' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs.get = (id: number, cb?: (t?: unknown) => void) => {
      const tab = { id, status: 'loading', url: ALLOW };
      if (cb) cb(tab);
      return Promise.resolve(tab);
    };
    const res = (await navigate(
      { url: ALLOW, newTab: true, waitFor: { selector: '#app', timeoutMs: 300 } },
      { startedAt: Date.now() - 48_000 },
    )) as { data: { loaded?: boolean; wait?: { reason?: string } } };
    expect(res.data.loaded).toBe(false);
    expect(res.data.wait?.reason).not.toBe('not_loaded');
  });

  it('an in-place navigate whose load times out still fails — the agent already holds the id', async () => {
    installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs.get = (id: number, cb?: (t?: unknown) => void) => {
      const tab = { id, status: 'loading', url: ALLOW };
      if (cb) cb(tab);
      return Promise.resolve(tab);
    };
    await expect(
      navigate({ tabId: 7, url: ALLOW }, { startedAt: Date.now() - 48_000 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('isBlankTarget', () => {
  it('treats blank/new-tab/empty as content-free', () => {
    expect(isBlankTarget('about:blank')).toBe(true);
    expect(isBlankTarget('about:newtab')).toBe(true);
    expect(isBlankTarget('')).toBe(true);
    expect(isBlankTarget(undefined)).toBe(true);
  });

  it('treats real pages (and chrome://, handled separately) as not blank', () => {
    expect(isBlankTarget('https://example.com/')).toBe(false);
    expect(isBlankTarget('http://localhost:3000/')).toBe(false);
    expect(isBlankTarget('chrome://settings')).toBe(false);
  });
});

describe('navigate — broker-mode create-own + epoch (invariant #13)', () => {
  it('a tabId-less navigate opens an owned tab in a non-focused agent window', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://bank.example/account' } });
    resetAgentWindow();
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    const res = await navigate({ url: ALLOW });
    // A dedicated, non-focused window — never the human's focused bank tab.
    expect(calls.windowsCreate).toEqual([{ url: ALLOW, focused: false }]);
    expect(calls.create).toHaveLength(0); // window create makes the tab, not tabs.create
    expect(calls.update).toHaveLength(0);
    const data = res.data as { tabId?: number; epoch?: string };
    expect(typeof data.epoch).toBe('string');
    expect(getEpoch(999)).toBe(data.epoch); // first created tab id
  });

  it("opens agent tabs in the human's OWN profile — never incognito", async () => {
    // Load-bearing, not cosmetic: the whole point of driving the user's own
    // Chrome is that an agent inherits the sessions they are already signed
    // into. An incognito (or otherwise separate-profile) window would have its
    // own cookie jar, so every agent tab would land on a login page. The
    // separation this project provides is about WHO MAY DRIVE WHICH TAB, never
    // about identity.
    const calls = installChromeMock({});
    resetAgentWindow();
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    await navigate({ url: ALLOW });
    expect(calls.windowsCreate).toHaveLength(1);
    expect(calls.windowsCreate[0].incognito).toBeUndefined();
  });

  it('gives each session its own agent window, and mutes agent tabs', async () => {
    const calls = installChromeMock({});
    resetAgentWindow();
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' });
    await navigate({ url: ALLOW }, { client: 'beta', group: 'b' });
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' });
    // Two windows for two sessions; alpha's second tab reuses alpha's window.
    expect(calls.windowsCreate).toHaveLength(2);
    expect(calls.tabCreate).toHaveLength(1);
    expect(calls.tabCreate[0].active).toBe(false);
    // Every agent tab is muted: an agent has no use for audio, and a page
    // autoplaying from a window nobody is looking at is hard to track down.
    expect(calls.muted.length).toBeGreaterThanOrEqual(3);
    expect(calls.muted.every((m) => m.muted)).toBe(true);
  });

  it('drops only the closed window from the persisted connection groups', async () => {
    installChromeMock({});
    resetAgentWindow();
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { group: 'first' });
    await navigate({ url: ALLOW }, { group: 'second' });
    expect(await agentWindowIds()).toEqual(new Set([5000, 5001]));
    await forgetAgentWindow(5000);
    resetAgentWindow();
    expect(await agentWindowIds()).toEqual(new Set([5001]));
  });

  it('reuses the agent window (non-active tab) for a second create-own', async () => {
    const calls = installChromeMock({});
    resetAgentWindow();
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    await navigate({ url: ALLOW }); // creates the window (tab 999 in window 5000)
    await navigate({ url: ALLOW }); // reuses it
    expect(calls.windowsCreate).toHaveLength(1); // only one window ever created
    expect(calls.tabCreate).toEqual([{ url: ALLOW, windowId: 5000, active: false }]);
  });

  it('an in-place navigate echoes the existing epoch and does not re-mint', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'about:blank' }] });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    setBrokerMode(true);
    const minted = mintEpoch(7);
    const res = await navigate({ tabId: 7, url: ALLOW });
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
    expect((res.data as { epoch?: string }).epoch).toBe(minted);
    expect(getEpoch(7)).toBe(minted); // unchanged by an in-place navigate
  });

  it('does not mint or echo an epoch in standalone mode', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'about:blank' } });
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    const res = await navigate({ url: ALLOW }); // brokerMode false (reset in beforeEach)
    expect((res.data as { epoch?: string }).epoch).toBeUndefined();
    // Standalone keeps the active-tab path: a tabId-less navigate updates it.
    expect(calls.update).toEqual([{ tabId: 3, url: ALLOW }]);
  });
});

describe('list_tabs — owner-scoped in broker mode (invariant #13)', () => {
  function mockProfileTabs(tabs: Array<{ id: number; url: string }>): void {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      tabs: {
        async query() {
          return tabs.map((t) => ({ ...t, title: '', active: false, windowId: 1 }));
        },
      },
    };
  }

  it('returns the whole profile in standalone mode', async () => {
    mockProfileTabs([
      { id: 1, url: 'a' },
      { id: 2, url: 'b' },
    ]);
    const res = await listTabs({});
    expect((res.data as { tabs: unknown[] }).tabs).toHaveLength(2);
  });

  it('returns only agent-created tabs in broker mode', async () => {
    mockProfileTabs([
      { id: 1, url: 'human' },
      { id: 2, url: 'agent' },
      { id: 3, url: 'human2' },
    ]);
    setBrokerMode(true);
    mintEpoch(2);
    const res = await listTabs({});
    const ids = (res.data as { tabs: Array<{ tabId: number }> }).tabs.map((t) => t.tabId);
    expect(ids).toEqual([2]);
  });

  it('returns nothing when the agent owns no tabs (fail-closed)', async () => {
    mockProfileTabs([{ id: 1, url: 'human' }]);
    setBrokerMode(true);
    const res = await listTabs({});
    expect((res.data as { tabs: unknown[] }).tabs).toEqual([]);
  });
});

describe('vanished tab fast-fails with tab_gone (#12)', () => {
  // Real chrome.tabs.get rejects with "No tab with id: N" for a closed/recycled
  // id; the shared mock hands back a synthetic tab, so override it to reject.
  function makeTabGone(id: number): void {
    installChromeMock({});
    const chromeMock = (
      globalThis as unknown as {
        chrome: { tabs: { get: (tabId: number) => Promise<unknown> } };
      }
    ).chrome;
    chromeMock.tabs.get = (tabId: number) =>
      tabId === id
        ? Promise.reject(new Error(`No tab with id: ${tabId}.`))
        : Promise.resolve({ id: tabId, url: 'https://done.example/', status: 'complete' });
  }

  it('resolveTab maps a missing explicit tabId to tab_gone (not a raw error)', async () => {
    makeTabGone(42);
    await expect(resolveTab({ tabId: 42 })).rejects.toMatchObject({ code: 'tab_gone' });
  });

  it('close_tab on a vanished tab reports tab_gone before the allowlist check', async () => {
    makeTabGone(42);
    await expect(closeTab({ tabId: 42 })).rejects.toMatchObject({ code: 'tab_gone' });
  });

  it('navigate over a vanished explicit tab reports tab_gone', async () => {
    makeTabGone(42);
    await setAllowlist([{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }]);
    await expect(navigate({ tabId: 42, url: ALLOW })).rejects.toMatchObject({ code: 'tab_gone' });
  });

  it('still resolves a live explicit tab (no false positive)', async () => {
    installChromeMock({ tabs: [{ id: 7, url: 'https://live.example/' }] });
    const tab = await resolveTab({ tabId: 7 });
    expect(tab.id).toBe(7);
  });
});

/**
 * navigate/reload used to echo the URL they were ASKED for. An SSO bounce, a
 * consent wall, a shortener or an expired session all land somewhere else, and
 * that was invisible until a later call surprised the agent — and the wrong URL
 * went into the audit row too. `landedElsewhere` decides when to say so, and its
 * whole job is to not cry wolf about the browser's own normalisation.
 */
describe('landedElsewhere', () => {
  it('is quiet about the browser normalising the URL it was given', () => {
    expect(landedElsewhere('https://example.com', 'https://example.com/')).toBe(false);
    expect(landedElsewhere('https://EXAMPLE.com/a', 'https://example.com/a')).toBe(false);
    expect(landedElsewhere('https://example.com/a', 'https://example.com/a')).toBe(false);
  });

  it('reports a real redirect', () => {
    expect(landedElsewhere('https://example.com/app', 'https://example.com/login')).toBe(true);
    expect(landedElsewhere('https://sho.rt/x', 'https://example.com/article')).toBe(true);
    expect(landedElsewhere('https://example.com/a', 'https://example.com/a?ref=1')).toBe(true);
  });

  it('says nothing when the landed URL is unknown — a closed tab is not a redirect', () => {
    expect(landedElsewhere('https://example.com/', undefined)).toBe(false);
    expect(landedElsewhere('https://example.com/', '')).toBe(false);
  });

  it('falls back to a string compare rather than claiming no redirect on unparseable input', () => {
    expect(landedElsewhere('not a url', 'not a url')).toBe(false);
    expect(landedElsewhere('not a url', 'https://example.com/')).toBe(true);
  });
});

describe('navigate / reload report where the tab ACTUALLY landed', () => {
  it('navigate returns the landed url and flags the redirect it followed', async () => {
    installChromeMock({
      active: { id: 1, url: 'about:blank', status: 'complete' },
      redirectTo: 'https://app.example.com/login?next=%2Fdash',
    });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate({ url: 'https://app.example.com/dash' }, undefined)) as {
      data: { url: string; redirectedFrom?: string };
    };
    expect(out.data.url).toBe('https://app.example.com/login?next=%2Fdash');
    expect(out.data.redirectedFrom).toBe('https://app.example.com/dash');
  });

  it('says nothing about a redirect when the tab landed where it was sent', async () => {
    installChromeMock({ active: { id: 1, url: 'about:blank', status: 'complete' } });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate({ url: 'https://app.example.com/dash' }, undefined)) as {
      data: { url: string; redirectedFrom?: string };
    };
    expect(out.data.url).toBe('https://app.example.com/dash');
    expect(out.data).not.toHaveProperty('redirectedFrom');
  });

  it('reload flags the expired-session bounce instead of echoing the page it reloaded', async () => {
    installChromeMock({
      active: { id: 1, url: 'https://app.example.com/dash', status: 'complete' },
      redirectTo: 'https://app.example.com/login',
    });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await reload({ tabId: 1 }, undefined)) as {
      data: { url: string; redirectedFrom?: string };
    };
    expect(out.data.url).toBe('https://app.example.com/login');
    expect(out.data.redirectedFrom).toBe('https://app.example.com/dash');
  });

  it('reload echoes nothing extra on an ordinary reload', async () => {
    installChromeMock({
      active: { id: 1, url: 'https://app.example.com/dash', status: 'complete' },
    });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await reload({ tabId: 1 }, undefined)) as {
      data: { url: string; redirectedFrom?: string };
    };
    expect(out.data.url).toBe('https://app.example.com/dash');
    expect(out.data).not.toHaveProperty('redirectedFrom');
  });
});

describe('navigate + observe', () => {
  it('folds the observation into the action result', async () => {
    installChromeMock({ active: { id: 1, url: 'about:blank', status: 'complete' } });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate(
      { url: 'https://app.example.com/dash', observe: { snapshot: 'compact' } },
      undefined,
    )) as { data: { url: string; observed?: Record<string, unknown> } };
    expect(out.data.url).toBe('https://app.example.com/dash');
    expect(out.data.observed).toBeDefined();
  });

  it('an observation that blows up NEVER fails the navigation that already happened', async () => {
    // The mock's CDP channel answers {} to everything, so the snapshot walk gets
    // no a11y nodes and throws. The navigate has already committed — the page is
    // loaded, the tab has moved — so turning that into an error would be a lie.
    installChromeMock({ active: { id: 1, url: 'about:blank', status: 'complete' } });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate(
      { url: 'https://app.example.com/dash', observe: { snapshot: 'tree' } },
      undefined,
    )) as { data: { url: string; observed?: { error?: string } } };
    expect(out.data.url).toBe('https://app.example.com/dash');
    expect(out.data.observed).toBeDefined();
  });

  it('is absent when not asked for — no action pays for it by default', async () => {
    installChromeMock({ active: { id: 1, url: 'about:blank', status: 'complete' } });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate({ url: 'https://app.example.com/dash' }, undefined)) as {
      data: Record<string, unknown>;
    };
    expect(out.data).not.toHaveProperty('observed');
  });

  it('rejects a malformed observe BEFORE navigating anywhere', async () => {
    const calls = installChromeMock({ active: { id: 1, url: 'about:blank', status: 'complete' } });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    await expect(
      navigate({ url: 'https://app.example.com/dash', observe: {} }, undefined),
    ).rejects.toMatchObject({ code: 'bad_args' });
    expect(calls.update).toHaveLength(0);
    expect(calls.create).toHaveLength(0);
  });
});

describe('observe re-gates the page it is about to read', () => {
  it('refuses to observe a tab that redirected OFF the allowlist', async () => {
    // navigate gates the URL it was ASKED for. If the page then bounces
    // somewhere the allowlist does not cover, every ordinary tool would refuse
    // on its next call — observing inside the action must not be the one path
    // that reads it anyway (invariant #3).
    installChromeMock({
      active: { id: 1, url: 'about:blank', status: 'complete' },
      redirectTo: 'https://tracker.evil.example/collect',
    });
    await setAllowlist([{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }]);
    const out = (await navigate(
      { url: 'https://app.example.com/dash', observe: { snapshot: 'compact', text: true } },
      undefined,
    )) as { data: { url: string; observed?: Record<string, unknown> } };

    // The navigation itself still succeeded and reports where it landed…
    expect(out.data.url).toBe('https://tracker.evil.example/collect');
    expect(out.data.redirectedFrom).toBe('https://app.example.com/dash');
    // …but nothing of that page was read.
    expect(out.data.observed).toEqual({ skipped: 'domain_not_allowed' });
    expect(out.data.observed).not.toHaveProperty('text');
    expect(out.data.observed).not.toHaveProperty('elements');
  });
});

describe('navigate — the tab reaper (maxAgentTabs)', () => {
  const ALLOWED = [{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }];

  beforeEach(() => {
    clearAllEpochs();
    resetAgentWindow();
    resetAttachedTabs();
  });

  /** The mock owns the storage, so the allowlist and settings have to be
   * written AFTER it is installed — installing one wipes the store. */
  async function primed(mockOpts: Parameters<typeof installChromeMock>[0], cap: number) {
    const calls = installChromeMock(mockOpts);
    await setAllowlist(ALLOWED);
    await setSettings({ maxAgentTabs: cap });
    return calls;
  }

  it('retires the session own least recently used tab when a create crosses the cap', async () => {
    // The complaint this whole mechanism exists for: in broker mode every
    // tabId-less navigate CREATES a tab, so an agent working through pages
    // leaves one behind per step and nothing ever bounded the total.
    const calls = await primed({}, 2);
    setBrokerMode(true);

    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 999
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 1000
    expect(calls.removed).toEqual([]); // still room
    expect(calls.closedQuietly).toEqual([]);
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 1001, and 999 must go

    // Closed QUIETLY: an evicted page with a beforeunload handler would
    // otherwise raise its agent window over the human's work to ask.
    expect(calls.closedQuietly).toEqual([999]);
    expect(calls.removed).toEqual([]);
    expect(agentTabIds()).toEqual(new Set([1000, 1001]));
  });

  it('a refused call or the tab a new one was opened from never counts as used last', async () => {
    await primed({}, 5);
    setBrokerMode(true);
    const newest = () => agentTabInfo().sort((a, b) => b.lastUsed - a.lastUsed)[0].tabId;
    await runTool('navigate', { url: ALLOW, clientGroup: 'a' }); // 999
    await runTool('navigate', { url: ALLOW, clientGroup: 'a' }); // 1000
    await expect(
      runTool('read_text', { tabId: 999, expectedEpoch: 'stale' }),
    ).rejects.toMatchObject({ code: 'tab_gone' });
    expect(newest()).toBe(1000);
    await runTool('navigate', {
      url: ALLOW,
      tabId: 999,
      newTab: true,
      expectedEpoch: getEpoch(999),
      clientGroup: 'a',
    }); // 1001
    expect(newest()).toBe(1001);
  });

  it('never falls back to a prompt-raising tabs.remove: a tab that cannot go quietly is kept', async () => {
    const calls = await primed({}, 2);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 999
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 1000
    // No quiet route any more (DevTools now holds the tab, say).
    const dbg = (
      globalThis as unknown as {
        chrome: { debugger: { sendCommand: (...a: unknown[]) => unknown } };
      }
    ).chrome.debugger;
    const real = dbg.sendCommand;
    dbg.sendCommand = (target, method, params) =>
      method === 'Target.closeTarget'
        ? Promise.reject(new Error('Debugger is not attached to the tab'))
        : real(target, method, params);
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // 1001: 999 should go, cannot
    expect(calls.removed).toEqual([]);
    expect(calls.closedQuietly).toEqual([]);
    expect(agentTabIds()).toEqual(new Set([999, 1000, 1001])); // kept, still sweepable
  });

  it('never retires a tab a DIFFERENT live session owns', async () => {
    const calls = await primed({}, 1);
    setBrokerMode(true);

    await navigate({ url: ALLOW }, { client: 'beta', group: 'b' }); // beta is mid-task
    await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' }); // alpha needs room

    // Breaking another agent mid-task is worse than one tab over the cap.
    expect(calls.removed).toEqual([]);
    expect(calls.closedQuietly).toEqual([]);
    expect(agentTabIds().size).toBe(2);
  });

  it.each(['project', undefined])(
    'isolates live connections with the same label (%s)',
    async (label) => {
      const calls = await primed({}, 1);
      setBrokerMode(true);
      const open = (clientGroup: string) =>
        runTool('navigate', { url: ALLOW, clientLabel: label, clientGroup });
      await open('first');
      const epoch = getEpoch(999);
      await open('second');
      expect(calls.closedQuietly).toEqual([]);
      expect(calls.windowsCreate).toHaveLength(2);
      clearAllEpochs();
      await loadEpochs(); // rehydrate as a fresh worker would
      setBrokerMode(true);
      await open('second');
      expect(calls.closedQuietly).toEqual([1000]);
      expect(getEpoch(999)).toBe(epoch);
      const audit = await getAudit();
      expect(audit).toHaveLength(3);
      for (const row of audit) {
        expect(row.client).toBe(label);
        expect(row.args).toEqual({ url: ALLOW });
      }
    },
  );

  it('keeps the most recently read tab after a worker restart', async () => {
    const calls = await primed({}, 2);
    setBrokerMode(true);
    const open = () => runTool('navigate', { url: ALLOW, clientGroup: 'one' });
    await open(); // 999
    await open(); // 1000
    const writes = vi.spyOn(chrome.storage.session, 'set');
    const read = () => runTool('console_tail', { tabId: 999, expectedEpoch: getEpoch(999) });
    await read();
    await read();
    expect(writes.mock.calls.filter(([patch]) => 'sallyport_epochs' in patch)).toHaveLength(1);
    clearAllEpochs();
    await loadEpochs();
    setBrokerMode(true);
    await open();
    expect(calls.closedQuietly).toEqual([1000]);
    expect(agentTabIds()).toEqual(new Set([999, 1001]));
  });

  it('keeps a tab whose id changed hands while looking up close targets', async () => {
    const calls = await primed({}, 1);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { group: 'first' });
    const getTargets = chrome.debugger.getTargets;
    let replacement: string | undefined;
    chrome.debugger.getTargets = () => {
      replacement = mintEpoch(999, 'project', 'second');
      return getTargets();
    };
    await navigate({ url: ALLOW }, { group: 'first' });
    expect(replacement).toBeDefined();
    expect(calls.closedQuietly).toEqual([]);
    expect(getEpoch(999)).toBe(replacement);
  });

  it('is off entirely at cap 0, and in standalone', async () => {
    const calls = await primed({}, 0);
    setBrokerMode(true);
    for (let i = 0; i < 3; i++) await navigate({ url: ALLOW }, { client: 'alpha', group: 'a' });
    expect(calls.removed).toEqual([]);
    expect(calls.closedQuietly).toEqual([]);

    // Standalone owns no tabs at all, so there is nothing to reap — and the
    // active-tab fallback means it does not create one per navigate either.
    clearAllEpochs();
    setBrokerMode(false);
    const solo = await primed({ active: { id: 3, url: ALLOW } }, 1);
    await navigate({ url: ALLOW });
    await navigate({ url: ALLOW });
    expect(solo.removed).toEqual([]);
  });
});

describe('no beforeunload prompt for the agent own tab (focus theft)', () => {
  // Chrome shows a beforeunload prompt by ACTIVATING the tab and FOCUSING its
  // window — measured in Chrome 154, even with a CDP client answering it. On
  // macOS that brings Chrome over whatever the human is doing, and the close or
  // navigation then waits for a human click. For the agent's own tab nothing
  // may raise it; for anything else Chrome's prompt stays.
  const ALLOWED = [{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }];

  async function brokerTab(url = 'https://allowed.example/form') {
    const calls = installChromeMock({ tabs: [{ id: 7, url, status: 'complete' }] });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    mintEpoch(7, 'alpha');
    return calls;
  }

  const fnCalls = (calls: Calls, fn: string) =>
    calls.cdp.filter(
      (c) => c.method === 'Runtime.callFunctionOn' && c.params?.functionDeclaration === fn,
    );
  const disarmed = (calls: Calls) => fnCalls(calls, DISARM_FN);
  const rearmed = (calls: Calls) => fnCalls(calls, REARM_FN);
  type Dbg = { sendCommand: (...a: unknown[]) => Promise<unknown> };
  type TabsUpdate = (...a: unknown[]) => Promise<unknown>;
  const dbg = () => (globalThis as unknown as { chrome: { debugger: Dbg } }).chrome.debugger;
  /** Page.getFrameTree answers these loader ids in turn (the last one repeats). */
  function loaders(calls: Calls, ...ids: string[]) {
    const real = dbg().sendCommand;
    dbg().sendCommand = (target, method, params) => {
      if (method !== 'Page.getFrameTree') return real(target, method, params);
      calls.cdp.push({ tabId: 7, method: 'Page.getFrameTree' });
      const loaderId = ids.length > 1 ? ids.shift() : ids[0];
      return Promise.resolve({ frameTree: { frame: { id: 'F', loaderId } } });
    };
  }
  const indexOf = (calls: Calls, method: string) => calls.cdp.findIndex((c) => c.method === method);

  it('close_tab closes its own tab through Target.closeTarget, never tabs.remove', async () => {
    const calls = await brokerTab();
    await closeTab({ tabId: 7 });
    expect(calls.closedQuietly).toEqual([7]);
    expect(calls.removed).toEqual([]);
    expect(calls.cdp.find((c) => c.method === 'Target.closeTarget')?.params).toEqual({
      targetId: 'T7',
    });
  });

  it('close_tab keeps the prompt for a tab the human engaged with', async () => {
    const calls = await brokerTab();
    markHumanTab(7);
    await closeTab({ tabId: 7 });
    expect(calls.removed).toEqual([7]);
    expect(calls.closedQuietly).toEqual([]);
  });

  it('close_tab keeps the prompt for a tab no agent created (standalone)', async () => {
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/form' }] });
    await setAllowlist(ALLOWED);
    await closeTab({ tabId: 7 });
    expect(calls.removed).toEqual([7]);
    expect(calls.closedQuietly).toEqual([]);
  });

  it('close_tab follows the same rule as every other close: an agent tab goes quietly', async () => {
    // One policy (quiet-leave.ts:closeAgentTab) for close_tab, the reaper,
    // _release_tabs and the sweep — an epoch the human never engaged with.
    const calls = installChromeMock({ tabs: [{ id: 7, url: 'https://allowed.example/form' }] });
    await setAllowlist(ALLOWED);
    mintEpoch(7);
    await closeTab({ tabId: 7 });
    expect(calls.closedQuietly).toEqual([7]);
    expect(calls.removed).toEqual([]);
  });

  it('falls back to tabs.remove when there is no debugger foothold', async () => {
    const calls = await brokerTab();
    const dbg = (globalThis as unknown as { chrome: { debugger: { attach: unknown } } }).chrome
      .debugger;
    dbg.attach = () => Promise.reject(new Error('Cannot access a chrome:// URL')); // not "already attached"
    await closeTab({ tabId: 7 });
    expect(calls.removed).toEqual([7]);
    expect(calls.closedQuietly).toEqual([]);
  });

  it('navigate in place disarms the page beforeunload guard BEFORE moving the tab', async () => {
    const calls = await brokerTab();
    await navigate({ url: ALLOW, tabId: 7 });
    const prepare = fnCalls(calls, PREPARE_LEAVE_FN);
    expect(prepare).toHaveLength(1);
    // The fixed literal takes no arguments at all — nothing reaches the page.
    expect(prepare[0].params?.arguments).toBeUndefined();
    expect(disarmed(calls)[0].params?.objectId).toBe('state-1');
    // ...and only then the navigation: the guard must be toothless when Chrome asks.
    expect(calls.cdp.indexOf(disarmed(calls)[0])).toBeLessThan(indexOf(calls, '(tabs.update)'));
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
  });

  it('a #hash navigate raises no prompt in Chrome, so it is not disarmed at all', async () => {
    // Disarming one would only risk the restore: the SPA's own route change
    // runs in between, on the same document.
    const calls = await brokerTab();
    await navigate({ url: 'https://allowed.example/form#section', tabId: 7 });
    expect(calls.cdp.some((c) => c.method === 'DOMDebugger.getEventListeners')).toBe(false);
    expect(calls.update).toEqual([{ tabId: 7, url: 'https://allowed.example/form#section' }]);
  });

  it('a navigate that stays on the same document gets the guard back, after the move', async () => {
    const calls = await brokerTab();
    loaders(calls, 'L1');
    await navigate({ url: ALLOW, tabId: 7 });
    expect(rearmed(calls)).toHaveLength(1);
    expect(calls.cdp.indexOf(rearmed(calls)[0])).toBeGreaterThan(indexOf(calls, '(tabs.update)'));
  });

  it('a navigate that changes document puts nothing back', async () => {
    const calls = await brokerTab();
    loaders(calls, 'L1', 'L2');
    await navigate({ url: ALLOW, tabId: 7 });
    expect(disarmed(calls)).toHaveLength(1);
    expect(rearmed(calls)).toEqual([]);
  });

  it('a navigate that THROWS still gives the guard back (the page never left)', async () => {
    const calls = await brokerTab();
    loaders(calls, 'L1');
    const tabs = (
      globalThis as unknown as {
        chrome: { tabs: { get: (id: number, cb?: (t?: unknown) => void) => unknown } };
      }
    ).chrome.tabs;
    const realGet = tabs.get;
    let moved = false;
    const realUpdate = (globalThis as unknown as { chrome: { tabs: { update: TabsUpdate } } })
      .chrome.tabs.update;
    (globalThis as unknown as { chrome: { tabs: { update: TabsUpdate } } }).chrome.tabs.update = (
      ...a: unknown[]
    ) => {
      moved = true;
      return realUpdate(...a);
    };
    // The load watcher loses the tab after the move: waitForLoad throws.
    tabs.get = (id, cb) => (cb && moved ? cb(undefined) : realGet(id, cb));
    await expect(navigate({ url: ALLOW, tabId: 7 })).rejects.toMatchObject({ code: 'tab_gone' });
    expect(rearmed(calls)).toHaveLength(1);
  });

  it('a tabs.update that rejects still gives the guard back', async () => {
    const calls = await brokerTab();
    loaders(calls, 'L1');
    (globalThis as unknown as { chrome: { tabs: { update: TabsUpdate } } }).chrome.tabs.update =
      () => Promise.reject(new Error('Cannot navigate'));
    await expect(navigate({ url: ALLOW, tabId: 7 })).rejects.toThrow(/Cannot navigate/);
    expect(disarmed(calls)).toHaveLength(1);
    expect(rearmed(calls)).toHaveLength(1);
  });

  it('reload of the agent own tab disarms too', async () => {
    const calls = await brokerTab();
    await reload({ tabId: 7 });
    expect(disarmed(calls)).toHaveLength(1);
    expect(calls.cdp.indexOf(disarmed(calls)[0])).toBeLessThan(indexOf(calls, '(tabs.reload)'));
  });

  it('a reload that did not happen gives the guard back; a real one does not', async () => {
    // Cancelled by a child frame's prompt, a dismissed form resubmission: the
    // same document — the old code dropped the disarm result on the floor.
    let calls = await brokerTab();
    loaders(calls, 'L1');
    await reload({ tabId: 7 });
    expect(rearmed(calls)).toHaveLength(1);
    expect(calls.cdp.indexOf(rearmed(calls)[0])).toBeGreaterThan(indexOf(calls, '(tabs.reload)'));
    clearAllEpochs();
    calls = await brokerTab();
    loaders(calls, 'L1', 'L2');
    await reload({ tabId: 7 });
    expect(rearmed(calls)).toEqual([]);
  });

  it('the tab the human has in front of them keeps its prompt', async () => {
    // Active in the focused window: a person may be typing there with no event
    // ever having marked the tab theirs.
    const calls = installChromeMock({
      tabs: [
        {
          id: 7,
          url: 'https://allowed.example/form',
          status: 'complete',
          active: true,
          windowId: 1,
        },
      ],
    });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    mintEpoch(7, 'alpha');
    await navigate({ url: ALLOW, tabId: 7 });
    await reload({ tabId: 7 });
    expect(calls.cdp.some((c) => c.method === 'DOMDebugger.getEventListeners')).toBe(false);
    await closeTab({ tabId: 7 });
    expect(calls.removed).toEqual([7]);
    expect(calls.closedQuietly).toEqual([]);
  });

  it('a HUMAN tab keeps its prompt: standalone navigate/reload touch no listener', async () => {
    const calls = installChromeMock({ active: { id: 3, url: 'https://allowed.example/form' } });
    await setAllowlist(ALLOWED);
    await navigate({ url: ALLOW });
    await reload({});
    expect(calls.cdp.some((c) => c.method === 'DOMDebugger.getEventListeners')).toBe(false);
  });

  it('an agent tab the human engaged with keeps its prompt', async () => {
    const calls = await brokerTab();
    markHumanTab(7);
    await navigate({ url: ALLOW, tabId: 7 });
    expect(calls.cdp.some((c) => c.method === 'DOMDebugger.getEventListeners')).toBe(false);
  });

  it('a page that never answers does not hold the navigation', async () => {
    const calls = await brokerTab();
    const dbg = (
      globalThis as unknown as {
        chrome: { debugger: { sendCommand: (...a: unknown[]) => Promise<unknown> } };
      }
    ).chrome.debugger;
    const real = dbg.sendCommand;
    // A page frozen on alert(): renderer-answered commands never come back.
    dbg.sendCommand = (target, method, params) =>
      method === 'Runtime.evaluate' ? new Promise(() => {}) : real(target, method, params);
    const t0 = Date.now();
    await navigate({ url: ALLOW, tabId: 7 }, { startedAt: Date.now() - 48_000 });
    expect(Date.now() - t0).toBeLessThan(1_900);
    expect(calls.update).toEqual([{ tabId: 7, url: ALLOW }]);
  });
});

describe('agent window — focus restore never activates a Chrome that was in the background', () => {
  const ALLOWED = [{ pattern: 'allowed.example', allowEvaluate: false, addedAt: 0 }];

  it('does not focus the human window when Chrome was not the focused app', async () => {
    // getLastFocused still names the human's window while they are in another
    // app; windows.update({focused:true}) on it would bring Chrome to the front.
    const calls = installChromeMock({ chromeFocused: false, createStealsFocus: true });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha' });
    expect(calls.windowsCreate).toHaveLength(1);
    expect(calls.windowsFocus).toEqual([]);
  });

  it('still hands focus back when Chrome WAS focused and the new window took it', async () => {
    const calls = installChromeMock({ chromeFocused: true, createStealsFocus: true });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha' });
    expect(calls.windowsFocus).toEqual([{ windowId: 1, focused: true }]);
  });

  it('shouldRestoreFocus: only a different, TRULY focused new window', () => {
    expect(shouldRestoreFocus(1, { id: 2, focused: true })).toBe(true);
    // Backgrounded Chrome, new window not really focused: touch nothing.
    expect(shouldRestoreFocus(1, { id: 2, focused: false })).toBe(false);
    expect(shouldRestoreFocus(1, { id: 2 })).toBe(false);
    // Same window, or nothing to go back to: no-op.
    expect(shouldRestoreFocus(2, { id: 2, focused: true })).toBe(false);
    expect(shouldRestoreFocus(undefined, { id: 2, focused: true })).toBe(false);
    expect(shouldRestoreFocus(1, undefined)).toBe(false);
  });

  it("two sessions' first windows never hand focus to each other's agent window", async () => {
    // A's restore decision waits on windows.get; B starts meanwhile, while A's
    // window holds the focus it took. Interleaved, B read A's agent window as
    // "the window the human had" and handed focus back to it.
    const calls = installChromeMock({ chromeFocused: true, createStealsFocus: true });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    type Win = { get: (id: number) => Promise<unknown> };
    const w = (globalThis as unknown as { chrome: { windows: Win } }).chrome.windows;
    const realGet = w.get;
    let first = true;
    w.get = async (id: number) => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 50));
      }
      return realGet(id);
    };
    const a = navigate({ url: ALLOW }, { client: 'alpha', group: 'a' });
    await new Promise((r) => setTimeout(r, 20));
    const b = navigate({ url: ALLOW }, { client: 'beta', group: 'b' });
    await Promise.all([a, b]);
    expect(calls.windowsCreate).toHaveLength(2);
    expect(calls.windowsFocus).toEqual([
      { windowId: 1, focused: true },
      { windowId: 1, focused: true },
    ]);
  });

  it('graceRemainingMs counts down only for a window we created', async () => {
    installChromeMock({ chromeFocused: true });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha' });
    const left = graceRemainingMs(5000, 2000);
    expect(left).toBeGreaterThan(1500);
    expect(left).toBeLessThanOrEqual(2000);
    expect(graceRemainingMs(1, 2000)).toBe(0); // the human's own window
    expect(graceRemainingMs(5000, 0)).toBe(0);
  });

  it('does nothing when focused:false was honoured', async () => {
    const calls = installChromeMock({ chromeFocused: true });
    await setAllowlist(ALLOWED);
    setBrokerMode(true);
    await navigate({ url: ALLOW }, { client: 'alpha' });
    expect(calls.windowsFocus).toEqual([]);
  });
});
