/** navigate/reload go on as soon as a PRESENT waitFor condition holds in the new
 * document, without the tab reaching 'complete' — over a small simulated tab:
 * a navigation is ISSUED (old document live, `pendingUrl` set), COMMITS (new url
 * and loader id), is PARSED, and later COMPLETES, each at a time the test picks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAllowlist, setSettings } from '../src/storage.js';
import { resetAttachedTabs } from '../src/tools/cdp.js';
import {
  canMatchWhileLoading,
  DOCUMENT_READY_PROBE,
  SELECTOR_VISIBILITY_FN,
  VISIBLE_TEXT_FN,
} from '../src/tools/poll.js';
import { DISARM_FN, PREPARE_LEAVE_FN, REARM_FN } from '../src/tools/quiet-leave.js';
import { getRef } from '../src/tools/refs.js';
import { navigate, reload } from '../src/tools/tabs.js';
import { clearAllEpochs, getEpoch, mintEpoch, setBrokerMode } from '../src/tools/ownership.js';
import { resetAgentWindow } from '../src/tools/agent-window.js';
import {
  armDialog,
  clearDialogs,
  ensureDialogCapture,
  getArmedDialog,
} from '../src/tools/dialog-capture.js';

const TAB = 7;
const OLD = 'https://shop.example/old';
const NEXT = 'https://shop.example/next';

type Doc = { url: string; loaderId: string; text: string; readyState: string };
type Sim = {
  doc: Doc;
  status: string;
  pendingUrl?: string;
  gone: boolean;
  /** The renderer has stopped answering. */
  hung: boolean;
  /** Page.getFrameTree has no usable answer. */
  loaderUnknown: boolean;
  reads: string[]; // url of the document each condition probe read
  cdp: Array<{ method: string; params?: Record<string, unknown>; at: number }>;
  onIssue: () => void;
  onRead?: () => void;
  onLoaderRead?: () => void;
  updated: Set<(id: number, info: { status?: string }, tab: unknown) => void>;
  removed: Set<(id: number) => void>;
  created: number;
};
let sim: Sim;

const tabView = () => ({
  id: TAB,
  url: sim.doc.url,
  status: sim.status,
  windowId: 1,
  active: false,
  ...(sim.pendingUrl ? { pendingUrl: sim.pendingUrl } : {}),
});
const at = (ms: number, fn: () => void) => setTimeout(fn, ms);
function commit(doc: Partial<Doc> = {}): void {
  sim.pendingUrl = undefined;
  sim.doc = { url: NEXT, loaderId: 'L2', text: '', readyState: 'loading', ...doc };
}
const parsed = (text: string) => Object.assign(sim.doc, { text, readyState: 'interactive' });
function complete(): void {
  sim.status = 'complete';
  sim.doc.readyState = 'complete';
  for (const l of [...sim.updated]) l(TAB, { status: 'complete' }, tabView());
}

function install(): void {
  const store = new Map<string, unknown>();
  const area = {
    async get(keys: string | string[]) {
      const out: Record<string, unknown> = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj: Record<string, unknown>) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove() {},
  };
  const issue = (url: string) => {
    sim.pendingUrl = url;
    sim.status = 'loading';
    sim.onIssue();
  };
  const create = (url: string) => {
    sim.created++;
    sim.doc = { url: '', loaderId: 'L0', text: '', readyState: 'complete' };
    issue(url);
    return tabView();
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {},
    storage: { local: area, session: area },
    tabs: {
      get(_id: number, cb?: (t?: unknown) => void) {
        if (cb) return cb(sim.gone ? undefined : tabView());
        return sim.gone ? Promise.reject(new Error('No tab with id')) : Promise.resolve(tabView());
      },
      query: async () => [tabView()],
      update: async (_id: number, info: { url?: string }) => {
        if (info.url) issue(info.url);
        return tabView();
      },
      reload: async () => issue(sim.doc.url),
      create: async (info: { url: string }) => create(info.url),
      onUpdated: {
        addListener: (l: never) => void sim.updated.add(l),
        removeListener: (l: never) => void sim.updated.delete(l),
      },
      onRemoved: {
        addListener: (l: never) => void sim.removed.add(l),
        removeListener: (l: never) => void sim.removed.delete(l),
      },
    },
    windows: {
      create: async (info: { url: string }) => ({ id: 2, tabs: [create(info.url)] }),
      get: async (id: number) => ({ id, focused: false }),
      getLastFocused: async () => ({ id: 1, focused: false }),
      update: async () => ({}),
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      getTargets: async () => [],
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
      sendCommand(_t: unknown, method: string, params?: Record<string, unknown>) {
        sim.cdp.push({ method, params, at: Date.now() });
        if (sim.hung && /^(Runtime|Page|DOM)/.test(method)) return new Promise(() => {});
        return Promise.resolve(answer(method, params));
      },
    },
  };
}

function answer(method: string, params?: Record<string, unknown>): unknown {
  if (method === 'Page.getFrameTree') {
    sim.onLoaderRead?.();
    return { frameTree: { frame: sim.loaderUnknown ? {} : { loaderId: sim.doc.loaderId } } };
  }
  if (method === 'DOMDebugger.getEventListeners') return { listeners: [{ type: 'beforeunload' }] };
  if (method === 'Accessibility.getFullAXTree') {
    const button = (i: number) => ({
      nodeId: `n${i}`,
      role: { value: 'button' },
      name: { value: `B${i}` },
      backendDOMNodeId: 100 + i,
      parentId: 'root',
      childIds: [],
    });
    const kids = [1, 2, 3, 4, 5].map(button);
    const root = { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'p' } };
    return { nodes: [{ ...root, childIds: kids.map((k) => k.nodeId) }, ...kids] };
  }
  if (method === 'Runtime.evaluate') {
    if (params?.expression === DOCUMENT_READY_PROBE) {
      return { result: { value: sim.doc.readyState !== 'loading' } };
    }
    return { result: { objectId: String(params?.expression) } };
  }
  if (method === 'Runtime.callFunctionOn') {
    const fn = params?.functionDeclaration;
    if (fn === VISIBLE_TEXT_FN || fn === SELECTOR_VISIBILITY_FN) {
      sim.reads.push(sim.doc.url);
      const { text } = sim.doc;
      sim.onRead?.();
      if (fn === VISIBLE_TEXT_FN) return { result: { value: text } };
      const wanted = (params?.arguments as Array<{ value: string }>)[0].value;
      return { result: { value: { visible: text.includes(wanted), total: 1 } } };
    }
    if (fn === PREPARE_LEAVE_FN) return { result: { objectId: 'state' } };
    if (fn === REARM_FN) return { result: { value: true } };
    if (String(fn).includes('this.sample()')) return { result: { value: 0 } }; // a still DOM
  }
  return {};
}

type Data = {
  url: string;
  epoch?: string;
  loaded?: boolean;
  stillLoading?: boolean;
  wait?: Record<string, unknown>;
  observed?: { skipped?: string; elements?: Array<{ ref: string }> };
};

/** Run a call to its end under fake time; how long it took is part of the answer. */
async function run(p: Promise<{ data: unknown }>): Promise<{ data: Data; ms: number }> {
  const t0 = Date.now();
  let ms = -1;
  const timed = p.finally(() => (ms = Date.now() - t0));
  timed.catch(() => {});
  for (let i = 0; i < 700 && ms < 0; i++) await vi.advanceTimersByTimeAsync(100);
  return { data: (await timed).data as Data, ms };
}
const go = (waitFor: unknown, more: Record<string, unknown> = {}) =>
  run(navigate({ tabId: TAB, url: NEXT, waitFor, ...more }, { startedAt: Date.now() }));

function expectNothingLeft(): void {
  expect(sim.updated.size).toBe(0);
  expect(sim.removed.size).toBe(0);
  const groups = (method: string) => sim.cdp.filter((c) => c.method === method);
  if (sim.reads.length > 0) {
    expect(groups('Runtime.releaseObjectGroup').length).toBeGreaterThan(0);
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  sim = {
    doc: { url: OLD, loaderId: 'L1', text: 'READY back', readyState: 'complete' },
    status: 'complete',
    gone: false,
    hung: false,
    loaderUnknown: false,
    reads: [],
    cdp: [],
    onIssue: () => {},
    updated: new Set(),
    removed: new Set(),
    created: 0,
  };
  install();
  clearAllEpochs();
  resetAgentWindow();
  resetAttachedTabs();
  clearDialogs(TAB);
  await setAllowlist([{ pattern: 'shop.example', allowEvaluate: false, addedAt: 0 }]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('navigate — a present condition ends the load wait', () => {
  it('goes on once the new document shows it, long before complete', async () => {
    sim.onIssue = () => {
      at(500, () => commit());
      at(700, () => parsed('READY'));
      at(9000, complete);
    };
    const { data, ms } = await go({ text: 'READY' });
    expect(ms).toBeLessThan(1500);
    expect(data).toMatchObject({ url: NEXT, stillLoading: true, wait: { found: true } });
    // Time on the condition, from the first look at the new document — not the
    // half second the server took.
    expect(data.wait!.elapsedMs).toBeLessThanOrEqual(ms - 500);
    expectNothingLeft();
  });

  it('never matches the OLD document, which holds the same text until the commit', async () => {
    sim.onIssue = () => {
      at(2000, () => commit());
      at(2100, () => parsed('READY'));
      at(9000, complete);
    };
    const { ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(sim.reads).not.toContain(OLD);
  });

  it('holds that line by loader id even when the tab reports no pendingUrl', async () => {
    sim.onIssue = () => {
      sim.pendingUrl = undefined;
      at(2000, () => commit());
      at(2100, () => parsed('READY'));
      at(9000, complete);
    };
    const { ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(sim.reads).not.toContain(OLD);
  });

  it('ignores a document the OLD page had already started loading, while ours is pending', async () => {
    sim.onIssue = () => {
      // The old page's own redirect commits under our still-provisional navigation.
      at(300, () => {
        commit({ url: 'https://shop.example/self', loaderId: 'LX' });
        parsed('READY');
        sim.pendingUrl = NEXT;
      });
      at(1500, () => commit());
      at(1600, () => parsed('READY'));
      at(9000, complete);
    };
    const { data, ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(1500);
    expect(data.url).toBe(NEXT);
    expect(sim.reads).not.toContain('https://shop.example/self');
  });

  it('drops a reading whose document was replaced underneath it', async () => {
    let swapped = false;
    sim.onIssue = () => {
      at(100, () => {
        commit({ url: 'https://shop.example/interstitial' });
        parsed('READY');
      });
      at(9000, complete);
    };
    // The page moves on between the reading and the check that follows it.
    sim.onRead = () => {
      if (swapped) return;
      swapped = true;
      commit({ loaderId: 'L3' });
      at(3000, () => parsed('READY'));
    };
    const { ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(3000);
  });

  it('never reads a page off the allowlist that commits just before the loader id is read', async () => {
    const EVIL = 'https://evil.example/x';
    sim.onIssue = () => {
      at(100, () => {
        commit();
        parsed('READY');
        // The redirect lands exactly while the watcher asks which document this is.
        sim.onLoaderRead = () => {
          sim.onLoaderRead = undefined;
          commit({ url: EVIL, loaderId: 'LE' });
          parsed('READY');
        };
      });
      at(3000, complete);
    };
    const { data } = await go({ text: 'READY' }, { observe: { text: true } });
    expect(sim.reads).not.toContain(EVIL);
    expect(data.stillLoading).toBeUndefined();
    expect(data.wait).toMatchObject({ found: false, reason: 'domain_not_allowed' });
    expect(data.observed).toMatchObject({ skipped: 'domain_not_allowed' });
  });

  it('is not satisfied by a page already on its way elsewhere', async () => {
    let left = false;
    sim.onIssue = () => {
      at(100, () => {
        commit({ url: 'https://shop.example/interstitial' });
        parsed('READY');
      });
      at(2000, () => {
        commit({ loaderId: 'L3' });
        parsed('READY');
      });
      at(9000, complete);
    };
    sim.onRead = () => {
      if (left) return;
      left = true;
      sim.pendingUrl = NEXT;
    };
    const { data, ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(data.url).toBe(NEXT);
  });

  it('is ready at DOMContentLoaded, not at interactive, when deferred scripts still have to run', () => {
    const ready = (readyState: string, end?: number): unknown =>
      new Function('document', 'performance', `return ${DOCUMENT_READY_PROBE}`)(
        { readyState },
        { getEntriesByType: () => (end === undefined ? [] : [{ domContentLoadedEventEnd: end }]) },
      );
    expect(ready('interactive', 0)).toBe(false);
    expect(ready('interactive', 120.5)).toBe(true);
    expect(ready('interactive')).toBe(false);
    expect(ready('complete')).toBe(true);
  });

  it('waits for the HTML to be parsed: text above a blocking script is not enough', async () => {
    sim.onIssue = () => {
      at(100, () => commit({ text: 'READY' })); // readyState 'loading'
      at(1500, () => parsed('READY'));
      at(9000, complete);
    };
    const { ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(1500);
  });

  it('needs selector AND text, and names the match of an any-of array', async () => {
    sim.onIssue = () => {
      at(100, () => commit());
      at(200, () => parsed('#app'));
      at(1200, () => parsed('#app Dashboard'));
      at(9000, complete);
    };
    const { data, ms } = await go({ selector: '#app', text: ['Sign in', 'Dashboard'] });
    expect(ms).toBeGreaterThanOrEqual(1200);
    expect(ms).toBeLessThan(2000);
    expect(data.wait).toMatchObject({ found: true, matchedText: 'Dashboard' });
  });

  it('says nothing about loading when complete came first', async () => {
    sim.onIssue = () =>
      at(20, () => {
        commit();
        parsed('READY');
        complete();
      });
    const { data } = await go({ text: 'READY' });
    expect(data.stillLoading).toBeUndefined();
    expect(data.wait).toMatchObject({ found: true });
    // …and a page that loaded at once was never probed by the watcher.
    expect(sim.cdp.some((c) => c.params?.expression === DOCUMENT_READY_PROBE)).toBe(false);
  });

  it('keeps the document check bounded on a page heavy to read', async () => {
    sim.onIssue = () => {
      at(100, () => {
        commit();
        parsed('nope');
      });
      at(5100, complete);
    };
    await go({ text: 'READY', timeoutMs: 0 });
    // 5 s at 4 Hz, plus the denser start and the one read after complete.
    expect(sim.reads.length).toBeLessThanOrEqual(24);
  });
});

describe('navigate — paths that still wait for complete', () => {
  it.each([
    ['absent', { text: 'Loading', absent: true }],
    ['quietMs alone', { quietMs: 500 }],
  ])('%s', async (_name, waitFor) => {
    sim.onIssue = () => {
      at(100, () => commit());
      at(200, () => parsed('READY'));
      at(4000, complete);
    };
    const { data, ms } = await go(waitFor);
    expect(ms).toBeGreaterThanOrEqual(4000);
    expect(data.stillLoading).toBeUndefined();
  });

  it('an unreadable loader id before the navigation', async () => {
    sim.loaderUnknown = true;
    sim.onIssue = () => {
      at(100, () => {
        commit();
        parsed('READY');
        sim.loaderUnknown = false;
      });
      at(4000, complete);
    };
    const { data, ms } = await go({ text: 'READY' });
    expect(ms).toBeGreaterThanOrEqual(4000);
    expect(data.stillLoading).toBeUndefined();
  });

  it('a same-document navigation (#hash): the loader id never changes', async () => {
    sim.onIssue = () =>
      at(300, () => {
        sim.pendingUrl = undefined;
        sim.doc.url = OLD + '#x';
        complete();
      });
    const { data } = await run(
      navigate(
        { tabId: TAB, url: OLD + '#x', waitFor: { text: 'READY' } },
        { startedAt: Date.now() },
      ),
    );
    expect(data).toMatchObject({ url: OLD + '#x', wait: { found: true } });
    expect(data.stillLoading).toBeUndefined();
  });

  it('canMatchWhileLoading: only something PRESENT, and never an @eN', () => {
    const spec = { selector: null, text: null, timeoutMs: 1000, absent: false };
    expect(canMatchWhileLoading(null)).toBe(false);
    expect(canMatchWhileLoading({ ...spec, text: 'x' })).toBe(true);
    expect(canMatchWhileLoading({ ...spec, selector: '#a', quietMs: 500 })).toBe(true);
    expect(canMatchWhileLoading({ ...spec, text: 'x', absent: true })).toBe(false);
    expect(canMatchWhileLoading({ ...spec, quietMs: 500 })).toBe(false);
    expect(canMatchWhileLoading({ ...spec, selector: '@e3', text: 'x' })).toBe(false);
  });
});

describe('navigate — a condition that never holds changes nothing', () => {
  it('an in-place navigate still fails as timeout, and leaves nothing behind', async () => {
    sim.onIssue = () => at(100, () => void (commit(), parsed('nope')));
    await expect(go({ text: 'READY' })).rejects.toMatchObject({ code: 'timeout' });
    const sent = sim.cdp.length;
    expectNothingLeft();
    await vi.advanceTimersByTimeAsync(5_000);
    // The watcher is dead: no further reads (the idle hygiene flush is cdp.ts's).
    expect(sim.cdp.slice(sent).some((c) => c.method === 'Runtime.callFunctionOn')).toBe(false);
  });

  it('a tab closed mid-load is tab_gone at once', async () => {
    sim.onIssue = () =>
      at(500, () => {
        sim.gone = true;
        for (const l of [...sim.removed]) l(TAB);
      });
    await expect(go({ text: 'READY' })).rejects.toMatchObject({ code: 'tab_gone' });
    expectNothingLeft();
  });

  it('a malformed selector is still folded into the wait, after the load', async () => {
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = ((t: never, m: string, p: Record<string, unknown>) =>
      p?.functionDeclaration === SELECTOR_VISIBILITY_FN
        ? Promise.resolve({ result: { value: { invalid: true } } })
        : real(t, m as never, p)) as never;
    sim.onIssue = () => {
      at(100, () => void (commit(), parsed('x')));
      at(1000, complete);
    };
    const { data } = await go({ selector: 'div[' });
    expect(data.wait).toMatchObject({ found: false, reason: 'invalid_selector' });
  });

  it('a renderer that never answers costs the watchdog, not the call', async () => {
    sim.onIssue = () =>
      at(100, () => {
        commit();
        sim.hung = true;
      });
    const t0 = Date.now();
    await expect(go({ text: 'READY' })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(35_000);
    expect(sim.updated.size + sim.removed.size).toBe(0);
  });

  it('a page already frozen when the call starts does not hold the navigation back', async () => {
    sim.hung = true;
    let issuedAt = 0;
    const t0 = Date.now();
    sim.onIssue = () => {
      issuedAt = Date.now() - t0;
      at(100, () => {
        sim.hung = false;
        commit();
        parsed('READY');
        complete();
      });
    };
    const { data } = await go({ text: 'READY' });
    expect(issuedAt).toBeLessThan(5_000);
    expect(data.wait).toMatchObject({ found: true });
  });
});

describe('navigate — the allowlist on every tick (#3)', () => {
  const SSO = 'https://sso.elsewhere.example/hop';

  it('does not read a hop off the allowlist, and goes on when the chain comes back', async () => {
    sim.onIssue = () => {
      at(100, () => {
        commit({ url: SSO, loaderId: 'LS' });
        parsed('READY');
      });
      at(1500, () => {
        commit({ loaderId: 'L3' });
        parsed('READY');
      });
      at(9000, complete);
    };
    const { data, ms } = await go({ text: 'READY' });
    expect(sim.reads).not.toContain(SSO);
    expect(ms).toBeGreaterThanOrEqual(1500);
    expect(ms).toBeLessThan(3000);
    expect(data).toMatchObject({ url: NEXT, wait: { found: true } });
  });

  it('a chain that ENDS off the allowlist is folded into the wait, not a failed navigate', async () => {
    sim.onIssue = () => {
      at(100, () => {
        commit({ url: SSO });
        parsed('READY');
      });
      at(1000, complete);
    };
    const { data } = await go({ text: 'READY' }, { observe: { snapshot: 'compact' } });
    expect(sim.reads).toEqual([]);
    expect(data).toMatchObject({
      url: SSO,
      redirectedFrom: NEXT,
      wait: { found: false, reason: 'domain_not_allowed' },
      observed: { skipped: 'domain_not_allowed' },
    });
  });
});

describe('navigate — refs, dialog arm and leave guard on the early path', () => {
  it('refs handed out by observe survive the call and the rest of the load', async () => {
    sim.onIssue = () => {
      at(100, () => void (commit(), parsed('READY')));
      at(9000, complete);
    };
    await setSettings({ handleDialogs: true });
    await ensureDialogCapture(TAB);
    armDialog(TAB, { accept: true }, 'https://shop.example');
    expect(getArmedDialog(TAB)).toEqual({ accept: true });
    const { data } = await go({ text: 'READY' }, { observe: { snapshot: 'compact' } });
    const refs = data.observed!.elements!.map((e) => e.ref);
    expect(refs).toHaveLength(5);
    for (const ref of refs) expect(getRef(TAB, ref)).toMatchObject({ loaderId: 'L2' });
    expect(getArmedDialog(TAB)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(9_000); // …complete arrives
    for (const ref of refs) expect(getRef(TAB, ref)).not.toBeNull();
  });

  const guard = (fn: string) => sim.cdp.filter((c) => c.params?.functionDeclaration === fn).length;

  it('disarms before the move, and puts nothing back on the new document', async () => {
    setBrokerMode(true);
    mintEpoch(TAB, 'alpha');
    sim.onIssue = () => {
      expect(guard(DISARM_FN)).toBe(1);
      at(100, () => void (commit(), parsed('READY')));
      at(9000, complete);
    };
    const { data } = await go({ text: 'READY' });
    expect(data.stillLoading).toBe(true);
    expect(guard(REARM_FN)).toBe(0);
  });

  it('gives the guard back when the navigation never commits', async () => {
    setBrokerMode(true);
    mintEpoch(TAB, 'alpha');
    await expect(go({ text: 'READY' })).rejects.toMatchObject({ code: 'timeout' });
    expect(guard(REARM_FN)).toBe(1);
  });
});

describe('a created tab', () => {
  const create = (waitFor: unknown) =>
    run(navigate({ url: NEXT, newTab: true, waitFor }, { startedAt: Date.now() }));

  it('goes on early too, owned, without loaded:false', async () => {
    setBrokerMode(true);
    sim.onIssue = () => {
      at(300, () => void (commit(), parsed('READY')));
      at(9000, complete);
    };
    const { data, ms } = await create({ text: 'READY' });
    expect(ms).toBeLessThan(1500);
    expect(data).toMatchObject({ stillLoading: true, wait: { found: true } });
    expect(data.loaded).toBeUndefined();
    expect(getEpoch(TAB)).toBe(data.epoch);
    expect(sim.reads).toEqual([NEXT]);
  });

  it('one that never commits is still loaded:false / not_loaded', async () => {
    setBrokerMode(true);
    const { data } = await create({ text: 'READY' });
    expect(data).toMatchObject({ loaded: false, wait: { reason: 'not_loaded' } });
    expect(data.stillLoading).toBeUndefined();
    expect(sim.reads).toEqual([]);
  });

  it('one that commits but never completes gives the wait its turn, and is never called quiet', async () => {
    setBrokerMode(true);
    sim.onIssue = () => at(300, () => void (commit(), parsed('nope')));
    const { data } = await create({ text: 'READY', quietMs: 250, timeoutMs: 2000 });
    expect(data).toMatchObject({ loaded: false, wait: { found: false, reason: 'timeout' } });
  });
});

describe('reload', () => {
  it('waits for the RELOADED document, then goes on early', async () => {
    sim.onIssue = () => {
      at(1000, () => {
        commit({ url: OLD });
        parsed('READY');
      });
      at(9000, complete);
    };
    const { data, ms } = await run(
      reload({ tabId: TAB, waitFor: { text: 'READY' } }, { startedAt: Date.now() }),
    );
    expect(ms).toBeGreaterThanOrEqual(1000);
    expect(ms).toBeLessThan(2000);
    expect(data).toMatchObject({ url: OLD, stillLoading: true, wait: { found: true } });
    expect(sim.reads).toHaveLength(1);
    expectNothingLeft();
  });
});
