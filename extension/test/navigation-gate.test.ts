/**
 * A tool call is approved for the page the tab shows, and Chrome keeps naming
 * that page while a navigation away from it is pending: `chrome.tabs.get`
 * answers the old `url` (plus `pendingUrl`), yet DevTools HOLDS every
 * renderer-bound command until the commit and then runs it in the new document.
 * So a call gated on A used to read, click or run code on B — a page the
 * allowlist never covered, reported and audited under A's address.
 *
 * The fake below models exactly that (measured in Chromium): renderer-bound
 * commands wait for the commit, `Input.*` and captures do not, and a remote
 * object dies with its document. Expressions really run, in a `node:vm` context
 * carrying that document's `location`.
 */
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TAB = 7;
const A = 'https://app.example.com/start';
const B = 'https://other.example.net/account';
const C = 'https://app.example.com/next';

/** Answered by the browser process, for the page on screen: never held. */
const NOT_HELD = /^(Input\.|Page\.(captureScreenshot|printToPDF)$)/;

let url: string;
let pendingUrl: string | undefined;
let loader: number;
let commitTimer: ReturnType<typeof setTimeout> | undefined;
let onCommit: Array<() => void>;
/** Everything that reached a page, with the page it reached. */
let reached: Array<{ page: string; what: string }>;
/** Runs just before a command is answered — the race window of a test. */
let before: (method: string, params: Record<string, unknown>) => void;
/** A command to answer late: what the page does with it waits as well. */
let slow: (method: string, params: Record<string, unknown>) => Promise<void> | undefined | void;

function navigate(to: string, afterMs: number): void {
  pendingUrl = to;
  commitTimer = setTimeout(() => commit(to), afterMs);
}

function commit(to: string): void {
  url = to;
  pendingUrl = undefined;
  loader++;
  for (const go of onCommit.splice(0)) go();
}

function answer(method: string, params: Record<string, unknown>): unknown {
  const object = (): { objectId: string } => ({ objectId: `doc${loader}` });
  switch (method) {
    case 'Page.getFrameTree':
      return { frameTree: { frame: { id: 'top', url, loaderId: `L${loader}` } } };
    case 'Page.getLayoutMetrics':
      return { cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 } };
    case 'DOM.getNodeForLocation':
      return { backendNodeId: 5, frameId: 'top' };
    case 'DOM.getDocument':
      return { root: { nodeId: 1 } };
    case 'DOM.querySelector':
      return { nodeId: 2 };
    case 'DOM.resolveNode':
      return { object: object() };
    case 'DOM.describeNode':
      return { node: { nodeName: 'INPUT', backendNodeId: 5, attributes: ['type', 'text'] } };
    case 'Accessibility.getFullAXTree':
      reached.push({ page: url, what: 'read' });
      return {
        nodes: [
          { nodeId: '0', role: { value: 'RootWebArea' }, childIds: ['1'] },
          {
            nodeId: '1',
            parentId: '0',
            backendDOMNodeId: 5,
            role: { value: 'button' },
            name: { value: `on ${url}` },
            properties: [{ name: 'focused', value: { value: true } }],
          },
        ],
      };
    case 'Page.captureScreenshot':
    case 'Page.printToPDF':
      reached.push({ page: url, what: 'read' });
      return { data: 'aW1n' };
    case 'Input.insertText':
    case 'Input.dispatchKeyEvent':
    case 'Input.dispatchMouseEvent':
      reached.push({ page: url, what: 'input' });
      return {};
    case 'Runtime.evaluate': {
      const { origin, pathname } = new URL(url);
      const run = (): void => void reached.push({ page: url, what: 'code' });
      if (params.returnByValue !== true) return { result: object() };
      try {
        const value: unknown = runInNewContext(String(params.expression), {
          location: { origin, pathname },
          Date,
          run,
          fetch: run,
          performance: { getEntriesByType: () => [] },
          document: { readyState: 'complete' },
        });
        return { result: { type: typeof value, value: value === undefined ? null : 'ran' } };
      } catch (e) {
        return {
          result: { type: 'string' },
          exceptionDetails: { text: 'Uncaught', exception: { value: e } },
        };
      }
    }
    case 'Runtime.callFunctionOn':
      if (params.objectId !== `doc${loader}`) {
        throw new Error('Cannot find context with specified id');
      }
      reached.push({ page: url, what: 'call' });
      if ((params.arguments as { value?: unknown }[] | undefined)?.[0]?.value === '#only-on-a') {
        return { result: { value: { visible: url === A } } };
      }
      if (params.objectGroup === 'sallyport_snapshot') {
        return params.returnByValue
          ? { result: { value: { tree: [], truncated: false } } }
          : { result: object() };
      }
      return { result: { value: `text of ${url}` } };
    case 'Runtime.getProperties':
      return { result: [] };
    default:
      return {};
  }
}

beforeEach(async () => {
  vi.resetModules();
  url = A;
  pendingUrl = undefined;
  loader = 1;
  onCommit = [];
  slow = () => undefined;
  reached = [];
  before = () => undefined;
  const local = new Map<string, unknown>();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        async get(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => local.has(k)).map((k) => [k, local.get(k)]));
        },
        async set(obj: Record<string, unknown>) {
          for (const [k, v] of Object.entries(obj)) local.set(k, v);
        },
        async remove() {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {} },
    },
    runtime: { getPlatformInfo: async () => ({ os: 'linux' }) },
    windows: { get: async () => ({}) },
    tabs: {
      get: async () => ({
        id: TAB,
        url,
        pendingUrl,
        title: `title of ${url}`,
        status: 'complete',
        active: true,
      }),
      onRemoved: { addListener() {} },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      getTargets: async () => [],
      async sendCommand(_t: unknown, method: string, params: Record<string, unknown> = {}) {
        if (pendingUrl !== undefined && !NOT_HELD.test(method)) {
          await new Promise<void>((go) => onCommit.push(go));
        }
        await slow(method, params);
        before(method, params);
        return answer(method, params);
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  });
  await allow({ evaluate: true });
});

afterEach(() => {
  clearTimeout(commitTimer);
  vi.unstubAllGlobals();
});

async function allow(opts: { evaluate: boolean; also?: string }): Promise<void> {
  const { setAllowlist } = await import('../src/storage.js');
  await setAllowlist([
    { pattern: 'app.example.com', allowEvaluate: opts.evaluate, addedAt: 0 },
    ...(opts.also ? [{ pattern: opts.also, allowEvaluate: false, addedAt: 0 }] : []),
  ]);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const { runTool } = await import('../src/tools.js');
  return runTool(name, { tabId: TAB, ...args });
}

const on = (page: string) => reached.filter((r) => r.page === page);

/** Every tool that reads a page or acts on one. */
const TOOLS: Array<[string, Record<string, unknown>]> = [
  ['evaluate', { code: 'run()' }],
  ['fetch_in_page', { url: '/api/pay', method: 'POST' }],
  ['read_text', {}],
  ['snapshot', {}],
  ['snapshot', { selector: '#x' }],
  ['find', { role: 'button', name: 'on' }],
  ['reveal', { container: '#x', role: 'button', name: 'on' }],
  ['get_state', { selector: '#x' }],
  ['wait_for', { text: 'text of', timeoutMs: 500 }],
  ['click', { selector: '#x' }],
  ['mouse_click', { selector: '#x' }],
  ['mouse_click', { x: 5, y: 5 }],
  ['hover', { x: 5, y: 5 }],
  ['fill', { selector: '#x', value: 'v' }],
  ['select_option', { selector: '#x', value: 'v' }],
  ['upload', { selector: '#x', paths: ['/tmp/f'] }],
  ['scroll', { dy: 100 }],
  ['scroll', { selector: '#x' }],
  ['key_type', { text: 'v' }],
  ['send_keys', { keys: 'Enter' }],
  ['screenshot', {}],
  ['print_to_pdf', {}],
];

describe('a navigation off the allowlist is pending when the call arrives', () => {
  it.each(TOOLS)('%s %j never touches the page it ends on', async (name, args) => {
    navigate(B, 30);
    await expect(call(name, args)).rejects.toMatchObject({ code: 'domain_not_allowed' });
    expect(url).toBe(B);
    expect(on(B)).toEqual([]);
  });
});

describe('an @eN from before the navigation', () => {
  it('read_text and a scoped snapshot refuse it on the next page', async () => {
    const seen = JSON.stringify(await call('snapshot', { mode: 'a11y' }));
    const ref = /@e\d+/.exec(seen)![0];
    expect(await call('read_text', { ref })).toMatchObject({ text: `text of ${A}` });
    navigate(C, 30);
    await expect(call('read_text', { ref })).rejects.toMatchObject({ code: 'bad_ref' });
    await expect(call('snapshot', { selector: ref })).rejects.toMatchObject({ code: 'bad_ref' });
    expect(on(C)).toEqual([]);
  });
});

describe('a navigation that ends without another page (a download, a 204)', () => {
  it('leaves the page and its refs usable', async () => {
    const seen = JSON.stringify(await call('snapshot', { mode: 'a11y' }));
    const ref = /@e\d+/.exec(seen)![0];
    navigate(B, 60_000);
    setTimeout(() => {
      pendingUrl = undefined;
      for (const go of onCommit.splice(0)) go();
    }, 30);
    expect(await call('read_text', { ref })).toMatchObject({ text: `text of ${A}` });
    await call('click', { selector: ref });
    expect(on(B)).toEqual([]);
  });
});

describe('an answer made of two pages, or of two states of one', () => {
  it('snapshot reads again when the app changes its route under it', async () => {
    let moved = false;
    before = (method) => {
      if (method !== 'Accessibility.getFullAXTree' || moved) return;
      moved = true;
      queueMicrotask(() => (url = C)); // same document: the loader id stays
    };
    const out = JSON.stringify(await call('snapshot', { mode: 'a11y' }));
    expect(out).toContain(`on ${C}`);
    expect(out).not.toContain(`on ${A}`);
  });

  it('but answers for an app whose address never stops changing', async () => {
    let n = 0;
    before = (method) => {
      if (method === 'DOM.getDocument') url = `${A}#${++n}`;
    };
    expect(await call('read_text')).toMatchObject({ text: `text of ${A}#${n}` });
  });

  it.each([
    ['screenshot', 'Page.captureScreenshot'],
    ['print_to_pdf', 'Page.printToPDF'],
  ])('%s is taken again when the page changed under it', async (name, method) => {
    before = (asked) => {
      if (asked === method && url === A) queueMicrotask(() => commit(C));
    };
    await call(name, {});
    expect(reached.filter((r) => r.what === 'read').map((r) => r.page)).toEqual([A, C]);
  });

  it('a wait for a selector AND a text wants both from one page', async () => {
    before = (method, params) => {
      // Between the two questions: A had the element, C has the text.
      if (method === 'Runtime.evaluate' && params.expression === 'document.body') commit(C);
    };
    const { pollFor, parseWaitFor } = await import('../src/tools/poll.js');
    const wait = { selector: '#only-on-a', text: `text of ${C}`, timeoutMs: 300 };
    expect(await pollFor(TAB, parseWaitFor(wait, 'click')!)).toMatchObject({ found: false });
  });

  it('says so when the second page is off the allowlist, also on its last look', async () => {
    before = (method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === 'document.body') commit(B);
    };
    const wait = { selector: '#only-on-a', text: 'text of', timeoutMs: 0 };
    await expect(call('wait_for', wait)).rejects.toMatchObject({ code: 'domain_not_allowed' });
  });

  it('a capture is not started over when the time of the call is up', async () => {
    const { captureDocument } = await import('../src/tools/document-gate.js');
    let shots = 0;
    const shoot = async (): Promise<void> => {
      shots++;
      commit(url === A ? C : A);
    };
    await expect(captureDocument(TAB, Date.now() - 50_001, shoot)).rejects.toMatchObject({
      code: 'page_changed',
    });
    expect(shots).toBe(1);
  });

  it('a read that breaks off because the page changed is done again', async () => {
    before = (method) => {
      if (method === 'Runtime.callFunctionOn' && url === A) commit(C);
    };
    expect(await call('read_text')).toMatchObject({ text: `text of ${C}` });
  });

  it('a snapshot scoped to an @eN survives starting over', async () => {
    const seen = JSON.stringify(await call('snapshot', { mode: 'a11y' }));
    const ref = /@e\d+/.exec(seen)![0];
    let asked = 0;
    before = (method) => {
      // The browser names the document for all but the first question.
      if (method === 'Page.getFrameTree' && ++asked === 1) throw new Error('busy');
    };
    expect(await call('snapshot', { selector: ref })).toMatchObject({ scope: ref });
    expect(asked).toBeGreaterThan(3); // it did start over
  });
});

describe('the page leaves the allowlist under the call', () => {
  it.each([
    ['evaluate', { code: 'run()' }],
    ['fetch_in_page', { url: '/api/pay', method: 'POST' }],
  ])('%s: the code finds itself elsewhere and does not start', async (name, args) => {
    // The commit lands between the last check and the command.
    before = (method, params) => {
      if (method === 'Runtime.evaluate' && params.returnByValue && url === A) commit(B);
    };
    await expect(call(name, args)).rejects.toMatchObject({ code: 'domain_not_allowed' });
    expect(reached).toEqual([]);
  });

  it.each([
    ['read_text', {}, 'DOM.getDocument'],
    ['snapshot', { mode: 'a11y' }, 'Accessibility.getFullAXTree'],
    ['find', { role: 'button', mode: 'a11y' }, 'Accessibility.getFullAXTree'],
    ['get_state', { selector: '#x' }, 'DOM.getDocument'],
    ['wait_for', { text: 'text of', timeoutMs: 500 }, 'Runtime.evaluate'],
    ['screenshot', {}, 'Page.captureScreenshot'],
    ['print_to_pdf', {}, 'Page.printToPDF'],
  ])('%s %j: what it read there is thrown away', async (name, args, at) => {
    before = (method) => {
      if (method === at && url === A) commit(B);
    };
    await expect(call(name, args)).rejects.toMatchObject({ code: 'domain_not_allowed' });
  });

  it('send_keys: a focus check answered by the next page does not license the next key', async () => {
    let probes = 0;
    before = (method) => {
      if (method === 'Accessibility.getFullAXTree' && ++probes === 2) commit(B);
    };
    await expect(call('send_keys', { keys: 'a b' })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    expect(reached.filter((r) => r.what === 'input')).toEqual([
      { page: A, what: 'input' },
      { page: A, what: 'input' },
    ]);
  });

  it('snapshot: no part of the answer, the title included, comes from the next page', async () => {
    let answered = 0;
    for (let at = 1; at <= 6; at++) {
      commit(A);
      let asked = 0;
      before = (method) => {
        // Right behind the answer, before the call gets to look at it.
        if (method === 'Page.getFrameTree' && ++asked === at) queueMicrotask(() => commit(B));
      };
      const out = await call('snapshot', { mode: 'a11y' }).catch((e: { code?: string }) => {
        expect(e.code).toBe('domain_not_allowed');
        return null;
      });
      if (out !== null) answered++;
      expect(JSON.stringify(out)).not.toContain(B);
    }
    expect(answered).toBeGreaterThan(0);
  });

  it('read_text starts over on an allowlisted page, and names that page', async () => {
    before = (method) => {
      if (method === 'DOM.getDocument' && url === A) commit(C);
    };
    expect(await call('read_text')).toMatchObject({ text: `text of ${C}` });
    const { getAudit } = await import('../src/storage.js');
    expect((await getAudit()).at(-1)).toMatchObject({ tool: 'read_text', url: C, ok: true });
  });

  it('gives up on a page that never holds still', async () => {
    before = (method) => {
      if (method === 'DOM.getDocument') commit(C);
    };
    await expect(call('read_text')).rejects.toMatchObject({ code: 'page_changed' });
  });
});

describe('evaluate', () => {
  it('asks the page it ENDS on for its own evaluate flag', async () => {
    await allow({ evaluate: true, also: 'other.example.net' });
    navigate(B, 30);
    await expect(call('evaluate', { code: 'run()' })).rejects.toMatchObject({
      code: 'evaluate_not_allowed',
    });
    expect(reached).toEqual([]);
  });

  it('runs once, on the next allowlisted page, and audits that page', async () => {
    navigate(C, 30);
    await call('evaluate', { code: 'run()' });
    expect(reached).toEqual([{ page: C, what: 'code' }]);
    const { getAudit } = await import('../src/storage.js');
    expect((await getAudit()).at(-1)).toMatchObject({ tool: 'evaluate', url: C, ok: true });
  });

  it('leaves the value, the strict mode and the first line of the code alone', async () => {
    const { boundExpression } = await import('../src/tools/document-gate.js');
    const location = { origin: 'https://app.example.com', pathname: '/start' };
    const run = (code: string): unknown =>
      runInNewContext(boundExpression(code, `${A}?q=1#frag`, 'moved'), { location });
    expect(run('1 + 1')).toBe(2);
    expect(run('else_ = 3; else_')).toBe(3);
    expect(run('')).toBeUndefined();
    expect(run('(function () { return this === undefined; })()')).toBe(false);
    expect(run("'use strict'; (function () { return this === undefined; })()")).toBe(true);
    expect(run('/* x */ // y\n"use strict"; (function () { return this === undefined; })()')).toBe(
      true,
    );
    expect(boundExpression('a\nb', A, 'moved').split('\n')).toHaveLength(2);
    location.pathname = '/elsewhere';
    expect(() => run('1 + 1')).toThrow('moved');
  });

  it('is not slowed down by a script headed by many comments', async () => {
    const { boundExpression } = await import('../src/tools/document-gate.js');
    const head = '/* a * b **/\n// c\n'.repeat(26);
    const started = performance.now();
    expect(boundExpression(`${head}1`, A, 'moved')).not.toMatch(/^'use strict'/);
    expect(performance.now() - started).toBeLessThan(500);
    expect(boundExpression(`${head}"use strict"; 1`, A, 'moved')).toMatch(/^'use strict'/);
    expect(boundExpression('/* "use strict" */ 1', A, 'moved')).not.toMatch(/^'use strict'/);
    expect(boundExpression("'use strict'.length", A, 'moved')).not.toMatch(/^'use strict'/);
    expect(boundExpression("'use strict' // on\nrun()", A, 'moved')).toMatch(/^'use strict'/);
    expect(boundExpression("'use strict'\n--n; m = 1", A, 'moved')).toMatch(/^'use strict'/);
    expect(boundExpression("'use strict' + n", A, 'moved')).not.toMatch(/^'use strict'/);
  });

  it("does not run twice because the page's own error looks like the marker", async () => {
    let runs = 0;
    before = (method, params) => {
      if (method === 'Runtime.evaluate' && params.returnByValue) runs++;
    };
    await expect(
      call('evaluate', { code: "run(); throw 'sallyport: page moved'" }),
    ).rejects.toMatchObject({ code: 'eval_threw' });
    expect(runs).toBe(1);
  });
});

/** They read what the extension has buffered, but attach to the tab first. */
const BUFFERED: Array<[string, Record<string, unknown>]> = [
  ['console_tail', {}],
  ['network_tail', {}],
  ['handle_dialog', {}],
];

describe('a tool that reads what was captured', () => {
  it.each(BUFFERED)('%s %j names the page the tab arrived at', async (name, args) => {
    navigate(C, 30);
    await call(name, args);
    const { getAudit } = await import('../src/storage.js');
    expect((await getAudit()).at(-1)).toMatchObject({ tool: name, url: C, ok: true });
  });

  it.each(BUFFERED)(
    '%s %j is refused there if that page is off the allowlist',
    async (name, args) => {
      navigate(B, 30);
      await expect(call(name, args)).rejects.toMatchObject({ code: 'domain_not_allowed' });
    },
  );
});

describe('a navigation that never answers', () => {
  // Not wait_for: it has a time limit of its own, and reports that.
  const HELD = [...TOOLS, ...BUFFERED].filter(([name]) => name !== 'wait_for');
  it.each(HELD)('%s %j gives the tab back in time', async (name, args) => {
    // One command sent into it is held for as long as it lasts, and holds every
    // later call on the tab with it.
    vi.useFakeTimers();
    try {
      pendingUrl = B;
      const refused = expect(call(name, args)).rejects.toMatchObject({ code: 'page_navigating' });
      await vi.advanceTimersByTimeAsync(11_000);
      await refused;
      expect(onCommit).toEqual([]);
      expect(reached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(
    BUFFERED.concat([
      ['screenshot', {}],
      ['print_to_pdf', {}],
    ]),
  )('%s %j gives the tab back when it starts during the attach', async (name, args) => {
    vi.useFakeTimers();
    try {
      Object.assign(chrome.debugger, { attach: async () => void (pendingUrl = B) });
      const refused = expect(call(name, args)).rejects.toMatchObject({ code: 'page_navigating' });
      await vi.advanceTimersByTimeAsync(20_000);
      await refused;
      expect(reached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is told apart from a page that is merely slow: that one is set up in full', async () => {
    const { setSettings } = await import('../src/storage.js');
    await setSettings({ handleDialogs: true });
    vi.useFakeTimers();
    try {
      let first = true;
      slow = (method) => {
        if (!first || method !== 'Page.setWebLifecycleState') return undefined;
        first = false;
        return new Promise<void>((go) => setTimeout(go, 12_000));
      };
      const out = call('handle_dialog', { action: 'accept' });
      await vi.advanceTimersByTimeAsync(13_000);
      expect(await out).toMatchObject({ enabled: true, armed: { action: 'accept' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves no setup behind that would undo a newer setting', async () => {
    const { attach } = await import('../src/tools/cdp.js');
    const sent: string[] = [];
    before = (method) => void sent.push(method);
    vi.useFakeTimers();
    try {
      pendingUrl = B;
      const refused = expect(attach(TAB)).rejects.toMatchObject({ code: 'page_navigating' });
      await vi.advanceTimersByTimeAsync(12_000);
      await refused;
      commit(C);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toEqual(['Page.setWebLifecycleState']); // sent before it gave up
    } finally {
      vi.useRealTimers();
    }
  });

  it('is reported as such within the call, with nothing done', async () => {
    pendingUrl = B;
    const { ensureDocumentAllowed } = await import('../src/tools/gates.js');
    const startedAt = Date.now() - 49_800; // 200 ms of budget left
    await expect(ensureDocumentAllowed(TAB, startedAt)).rejects.toMatchObject({
      code: 'page_navigating',
    });
    expect(reached).toEqual([]);
  });
});

describe('a call whose time is up', () => {
  it.each([
    ['close_tab', {}],
    ['navigate', { url: C }],
    ['reload', {}],
    ['evaluate', { code: 'run()' }],
  ])('%s %j does nothing once its turn on the tab comes too late', async (name, args) => {
    vi.useFakeTimers();
    try {
      const { onTab } = await import('../src/tools/tab-chain.js');
      let free = (): void => undefined;
      const stuck = onTab(TAB, () => new Promise<void>((go) => (free = go)));
      const acted = vi.fn(async () => undefined);
      Object.assign(chrome.tabs, { remove: acted, update: acted, reload: acted });
      const late = expect(call(name, args)).rejects.toMatchObject({ code: 'page_navigating' });
      await vi.advanceTimersByTimeAsync(51_000);
      free();
      await stuck;
      await late;
      expect(acted).not.toHaveBeenCalled();
      expect(reached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['evaluate', { code: 'run()' }, 'evaluate_timeout'],
    ['fetch_in_page', { url: '/api/pay', method: 'POST' }, 'fetch_timeout'],
  ])('%s sends no code to a page that is not answering', async (name, args, code) => {
    // It would run whenever the page got to it, long after the caller was told.
    vi.useFakeTimers();
    try {
      let answers = (): void => undefined;
      slow = (method) =>
        method === 'Runtime.evaluate' ? new Promise<void>((go) => (answers = go)) : undefined;
      const refused = expect(call(name, args)).rejects.toMatchObject({ code });
      await vi.advanceTimersByTimeAsync(51_000);
      await refused;
      slow = () => undefined;
      answers();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the code a name of its own for Date', async () => {
    await call('evaluate', { code: 'const { Date } = { Date: "Tuesday" }; run(Date)' });
    expect(reached).toEqual([{ page: A, what: 'code' }]);
  });

  /** Runs a call whose `method` is answered only after `ms`. */
  async function slowly(
    name: string,
    args: Record<string, unknown>,
    held: (method: string, params: Record<string, unknown>) => boolean,
    ms = 61_000,
  ): Promise<{ error?: { code?: string; message: string } }> {
    vi.useFakeTimers();
    try {
      let once = true;
      slow = (method, params) => {
        if (!once || !held(method, params)) return undefined;
        once = false;
        return new Promise<void>((go) => setTimeout(go, ms));
      };
      const out = call(name, args).then(
        () => ({}),
        (error) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(ms + 15_000);
      return await out;
    } finally {
      vi.useRealTimers();
    }
  }

  it('presses no key behind a modifier that took too long, and lets go of the modifier', async () => {
    const keys: string[] = [];
    before = (method, params) => {
      if (method === 'Input.dispatchKeyEvent') keys.push(`${params.type} ${params.key}`);
    };
    const { error } = await slowly(
      'send_keys',
      { keys: 'Shift+a' },
      (method) => method === 'Input.dispatchKeyEvent',
    );
    expect(error).toMatchObject({ code: 'page_navigating' });
    expect(keys.filter((k) => / a$/i.test(k))).toEqual([]);
    expect(keys.at(-1)).toMatch(/^keyUp Shift$/);
    // It may have been part of a password: the audit row must not name it.
    const { getAudit } = await import('../src/storage.js');
    const row = (await getAudit()).at(-1)!;
    expect(row).toMatchObject({ tool: 'send_keys', ok: false });
    expect(JSON.stringify(row)).not.toMatch(/Shift\+a/);
  });

  it('says how many clicks of a series were sent before it ran out', async () => {
    const { error } = await slowly(
      'mouse_click',
      { x: 5, y: 5, clickCount: 3 },
      (method, params) => method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased',
    );
    expect(error?.message).toMatch(/stopped at click 2 of 3: the 1 before it WERE sent/);
    expect(reached.filter((r) => r.what === 'input')).toHaveLength(3);
  });

  it('prepares no dialog answer for a caller who has gone', async () => {
    const { setSettings } = await import('../src/storage.js');
    await setSettings({ handleDialogs: true } as never);
    const real = chrome.storage.local.get.bind(chrome.storage.local) as (
      keys: string | string[],
    ) => Promise<Record<string, unknown>>;
    vi.useFakeTimers();
    try {
      let settingsReads = 0;
      Object.assign(chrome.storage.local, {
        get: async (keys: string | string[]) => {
          if (JSON.stringify(keys).includes('settings') && ++settingsReads > 1) {
            await new Promise((go) => setTimeout(go, 61_000));
          }
          return real(keys);
        },
      });
      const refused = expect(call('handle_dialog', { action: 'accept' })).rejects.toMatchObject({
        code: 'page_navigating',
      });
      await vi.advanceTimersByTimeAsync(200_000);
      await refused;
      expect(settingsReads).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes nothing after a slow look at the targets', async () => {
    const removed = vi.fn(async () => undefined);
    Object.assign(chrome.tabs, { remove: removed });
    const { closeTab } = await import('../src/tools/tabs.js');
    vi.useFakeTimers();
    try {
      const startedAt = Date.now() - 49_900;
      const { getAllowlist } = await import('../src/storage.js');
      await getAllowlist();
      const real = chrome.tabs.get.bind(chrome.tabs) as (id: number) => Promise<chrome.tabs.Tab>;
      Object.assign(chrome.tabs, {
        get: async (id: number) => {
          await new Promise((go) => setTimeout(go, 200));
          return real(id);
        },
      });
      const refused = expect(closeTab({ tabId: TAB }, { startedAt })).rejects.toMatchObject({
        code: 'page_navigating',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      expect(removed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not bring Chrome to the front for a caller who has gone', async () => {
    const methods: string[] = [];
    before = (method) => void methods.push(method);
    const { screenshot } = await import('../src/tools/screenshot.js');
    vi.useFakeTimers();
    try {
      const startedAt = Date.now() - 49_000;
      slow = (method) =>
        method === 'Emulation.setFocusEmulationEnabled'
          ? new Promise<void>((go) => setTimeout(go, 2_000))
          : undefined;
      const refused = expect(
        screenshot({ tabId: TAB, bringToFront: true }, { startedAt }),
      ).rejects.toMatchObject({ code: 'page_navigating' });
      await vi.advanceTimersByTimeAsync(10_000);
      await refused;
      expect(methods).not.toContain('Page.bringToFront');
      expect(reached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a tab alone that was dragged into the window of the human meanwhile', async () => {
    const { mintEpoch } = await import('../src/tools/ownership.js');
    mintEpoch(TAB);
    const activated = vi.fn(async () => undefined);
    let windowId = 100;
    const real = chrome.tabs.get.bind(chrome.tabs) as (id: number) => Promise<chrome.tabs.Tab>;
    Object.assign(chrome.tabs, {
      get: async (id: number) => ({ ...(await real(id)), active: false, windowId }),
      update: activated,
    });
    Object.assign(chrome.storage.session, {
      get: async () => ({ sallyport_agent_windows: { s: 100 }, sallyport_agent_window: 100 }),
    });
    const { isAgentWindow } = await import('../src/tools/agent-window.js');
    expect(await isAgentWindow(100)).toBe(true);
    await call('screenshot');
    expect(activated).toHaveBeenCalledTimes(1);
    navigate(C, 30);
    setTimeout(() => (windowId = 200), 10);
    await call('screenshot');
    expect(activated).toHaveBeenCalledTimes(1);
  });

  it('does not stop the load under way when it may not get to start its own', async () => {
    pendingUrl = C;
    const { cancelPendingNavigation } = await import('../src/tools/quiet-leave.js');
    const stopped = vi.fn();
    slow = (method) => void (method === 'Page.stopLoading' && stopped());
    await expect(cancelPendingNavigation(TAB, Date.now() - 48_000)).rejects.toMatchObject({
      code: 'page_navigating',
    });
    expect(stopped).not.toHaveBeenCalled();
  });

  it('does not act any more, however willing the page is by then', async () => {
    const { ensureDocumentAllowed } = await import('../src/tools/gates.js');
    await expect(ensureDocumentAllowed(TAB, Date.now() - 50_001)).rejects.toMatchObject({
      code: 'page_navigating',
    });
  });

  it('is not spent on attaching to a tab that is on its way elsewhere', async () => {
    pendingUrl = B;
    const { click } = await import('../src/tools/dom.js');
    const startedAt = Date.now() - 49_800;
    await expect(click({ tabId: TAB, selector: '#x' }, { startedAt })).rejects.toMatchObject({
      code: 'page_navigating',
    });
    expect(onCommit).toEqual([]); // no command is left waiting for the page
  });
});

describe('observe after an action that navigates', () => {
  it('does not read a page off the allowlist the click is still on its way to', async () => {
    before = (method) => {
      if (method === 'Runtime.callFunctionOn' && url === A) navigate(B, 30);
    };
    const out = await call('click', { selector: '#x', observe: { snapshot: true, text: true } });
    expect(out).toMatchObject({ observed: { skipped: 'domain_not_allowed' } });
    expect(on(B)).toEqual([]);
  });

  it('reads the allowlisted page the click leads to', async () => {
    before = (method) => {
      if (method === 'Runtime.callFunctionOn' && url === A) navigate(C, 30);
    };
    const out = await call('click', { selector: '#x', observe: { text: true } });
    expect(out).toMatchObject({ observed: { text: `text of ${C}` } });
  });
});
