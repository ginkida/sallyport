/**
 * `Input.*` names no target: keys go to the focused frame, a mouse event to the
 * frame under the point. Only the TAB's url used to be checked, so on an
 * allowlisted page an agent could click and type inside any embedded site,
 * signed in with the user's cookies, with the outer page's address in the audit
 * log. The frame that is about to receive the event is now held to the
 * allowlist by its own address.
 *
 * Chrome-mocked end to end through `runTool`. The CDP shapes are the ones
 * measured in Chromium: the hit test takes DOCUMENT coordinates and enters a
 * same-process frame, but answers with the owner element of one in another
 * process, whose frame id is also its target id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pointInside } from '../src/tools/frame-gate.js';

const TAB = 7;
const PAGE = 'https://app.example.com/checkout';
const PAY = 'https://pay.example.net/card';

type Frame = { id: string; url: string; securityOrigin?: string };
type Params = Record<string, unknown>;
type Source = { tabId?: number; targetId?: string };

/** The page's own process: the top frame and the frames that share it. */
let children: Frame[];
/** The frame holding focus; '' = none of this process. */
let focused: string;
/** The element focused there. */
let focusedNode: Params;
/** What the hit test finds, per target ('' = the tab). */
let hits: Record<string, { frameId: string; node: Params; box?: Params }>;
/** Out-of-process frames, by target id. */
let targets: Record<string, string>;
let points: Array<{ target: string; x: number; y: number }>;
let input: string[];
/** The document the tab shows. */
let loader: string;
let attachedTargets: string[];
let listed: boolean;
let onInput: () => void;
/** Overrides `hits` where it answers. */
let hitAt: (target: string, x: number) => { frameId: string; backendNodeId: number } | undefined;
/** `Page.getLayoutMetrics`, per target, where it is not the plain one. */
let metrics: Record<string, Params>;
/** Where the tab is on its way to. */
let pendingUrl: string | undefined;
/** The top document's `activeElement`, as an isolated world sees it; null = the
 * browser makes no such world. */
let active: Params | null;
let walks: number;
/** A target whose renderer never answers. */
let silent: string;

const OWNER = { nodeName: 'IFRAME', frameId: 'far' };
/** A 420x320 iframe element at (100, 100) with a 10 px border. */
const BOX = {
  content: [110, 110, 510, 110, 510, 410, 110, 410],
  border: [100, 100, 520, 100, 520, 420, 100, 420],
  width: 420,
  height: 320,
};

function answer(source: Source, method: string, params: Params): unknown {
  const target = source.targetId ?? '';
  switch (method) {
    case 'Page.getFrameTree':
      if (target) {
        return {
          frameTree: {
            frame: { id: target, url: targets[target] },
            childFrames: children.map((frame) => ({ frame })),
          },
        };
      }
      return {
        frameTree: {
          frame: { id: 'top', url: PAGE, loaderId: loader },
          childFrames: children.map((frame) => ({ frame })),
        },
      };
    case 'Page.getLayoutMetrics':
      if (metrics[target]) return metrics[target];
      return target
        ? { cssLayoutViewport: { pageX: 0, pageY: 30 } }
        : { cssVisualViewport: { pageX: 0, pageY: 900, scale: 1 } };
    case 'DOM.getNodeForLocation':
      points.push({ target, x: Number(params.x), y: Number(params.y) });
      return hitAt(target, Number(params.x)) ?? { backendNodeId: 9, frameId: hits[target].frameId };
    case 'DOM.getBoxModel':
      return { model: hits[target].box ?? BOX };
    case 'Page.createIsolatedWorld':
      return active ? { executionContextId: 77 } : {};
    case 'DOM.describeNode':
      if (params.objectId === 'active') return { node: active };
      return params.backendNodeId === 9 ? { node: hits[target].node } : { node: focusedNode };
    case 'Accessibility.getFullAXTree':
      walks++;
      return {
        nodes:
          params.frameId === focused
            ? [
                {
                  backendDOMNodeId: 5,
                  properties: [{ name: 'focused', value: { value: true } }],
                },
              ]
            : [],
      };
    case 'Runtime.evaluate':
      return { result: { objectId: params.contextId === 77 ? 'active' : 'doc' } };
    case 'Runtime.callFunctionOn':
      return { result: { value: { vw: 1280, vh: 800, tag: 'DIV' } } };
    default:
      if (method.startsWith('Input.')) {
        input.push(String(params.type ?? params.text) + (params.key ? `:${params.key}` : ''));
        onInput();
      }
      return {};
  }
}

beforeEach(async () => {
  vi.resetModules();
  children = [];
  focused = 'top';
  focusedNode = { nodeName: 'INPUT', attributes: ['type', 'text'] };
  hits = { '': { frameId: 'top', node: { nodeName: 'DIV' } } };
  targets = {};
  points = [];
  input = [];
  loader = 'L1';
  attachedTargets = [];
  listed = false;
  onInput = () => undefined;
  metrics = {};
  hitAt = () => undefined;
  pendingUrl = undefined;
  active = null;
  walks = 0;
  silent = '';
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
    tabs: {
      get: async () => ({ id: TAB, url: PAGE, pendingUrl, title: 't', status: 'complete' }),
      onRemoved: { addListener() {} },
    },
    debugger: {
      async attach(source: Source) {
        if (source.targetId === undefined) return;
        // Chrome knows a frame's target only after it was asked to list them.
        if (!listed || !(source.targetId in targets)) {
          throw new Error(`No target with given id ${source.targetId}.`);
        }
        attachedTargets.push(source.targetId);
      },
      async detach(source: Source) {
        attachedTargets = attachedTargets.filter((t) => t !== source.targetId);
      },
      async getTargets() {
        listed = true;
        return [];
      },
      sendCommand: async (source: Source, method: string, params: Params = {}) =>
        silent && source.targetId === silent
          ? new Promise(() => undefined)
          : answer(source, method, params),
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  });
  await allow('app.example.com');
});

afterEach(() => vi.unstubAllGlobals());

async function allow(...patterns: string[]): Promise<void> {
  const { setAllowlist } = await import('../src/storage.js');
  await setAllowlist(patterns.map((pattern) => ({ pattern, allowEvaluate: false, addedAt: 0 })));
}

async function call(name: string, args: Params): Promise<unknown> {
  const { runTool } = await import('../src/tools.js');
  return runTool(name, { tabId: TAB, ...args });
}

async function lastAudit(): Promise<{ url?: string; args?: unknown }> {
  const { getAudit } = await import('../src/storage.js');
  return (await getAudit()).at(-1)!;
}

const REFUSED = {
  code: 'domain_not_allowed',
  message: expect.stringContaining('pay.example.net') as string,
};

describe('typing into a focused frame', () => {
  const TYPING: Array<[string, Params]> = [
    ['key_type', { text: '4242' }],
    ['key_type', { text: '4242', allowPassword: true }],
    ['send_keys', { keys: '4 2' }],
    ['send_keys', { keys: '4 2', allowPassword: true }],
    ['send_keys', { keys: 'ArrowDown' }],
  ];

  it.each(TYPING)('%s %j refuses a frame off the allowlist', async (name, args) => {
    children = [{ id: 'pay', url: PAY }];
    focused = 'pay';
    await expect(call(name, args)).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
    expect(JSON.stringify((await lastAudit()).args)).not.toMatch(/4242|4 2/);
  });

  it.each(TYPING)('%s %j types into a frame that is on it', async (name, args) => {
    await allow('app.example.com', 'pay.example.net');
    children = [{ id: 'pay', url: PAY }];
    focused = 'pay';
    await call(name, args);
    expect(input.length).toBeGreaterThan(0);
  });

  it('refuses a frame whose address says nothing (sandboxed), allows an editor of the page', async () => {
    children = [{ id: 'ed', url: 'about:srcdoc', securityOrigin: '://' }];
    focused = 'ed';
    await expect(call('key_type', { text: 'x' })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    children = [{ id: 'ed', url: 'about:srcdoc', securityOrigin: 'https://app.example.com' }];
    await call('key_type', { text: 'x' });
    expect(input).toEqual(['x']);
  });

  it('refuses when focus is in no frame it can see (another process)', async () => {
    focused = '';
    await expect(call('send_keys', { keys: 'Enter', allowPassword: true })).rejects.toMatchObject({
      code: 'focus_probe_failed',
    });
    expect(input).toEqual([]);
  });

  // `iframe.focus()` in the page: its own process reports the focused ELEMENT,
  // and the keys go to the document inside it (measured in Chromium).
  it.each(TYPING)('%s %j refuses when focus is on the element of a frame', async (name, args) => {
    focusedNode = { nodeName: 'IFRAME', frameId: 'far' };
    await allow('app.example.com', 'pay.example.net');
    await expect(call(name, args)).rejects.toMatchObject({ code: 'focus_probe_failed' });
    await allow('app.example.com');
    children = [{ id: 'far', url: PAY }];
    await expect(call(name, args)).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
  });

  it('presses keys with focus on the element of an allowed frame, or on one holding none', async () => {
    focusedNode = { nodeName: 'IFRAME', frameId: 'near' };
    children = [{ id: 'near', url: 'https://app.example.com/editor' }];
    await call('send_keys', { keys: 'Escape' });
    focusedNode = { nodeName: 'OBJECT' };
    await call('send_keys', { keys: 'Escape' });
    expect(input).toHaveLength(4);
  });

  it('stops a sequence whose first key moved focus into such a frame', async () => {
    children = [{ id: 'pay', url: PAY }];
    onInput = () => {
      focused = 'pay';
    };
    // Backspace types nothing, but it does edit the field over there.
    await expect(call('send_keys', { keys: 'Tab Backspace' })).rejects.toMatchObject(REFUSED);
    expect(input).toEqual(['keyDown:Tab', 'keyUp:Tab']);
  });
});

describe('keys after the first that type nothing', () => {
  const ARROWS = 'ArrowDown ArrowDown ArrowDown ArrowDown';

  it.each([
    ['an ordinary element', { nodeName: 'LI' }],
    ['a field', { nodeName: 'INPUT', shadowRoots: [{ shadowRootType: 'user-agent' }] }],
  ])('read the whole page once, with focus on %s of the page', async (_what, node) => {
    active = node;
    await call('send_keys', { keys: ARROWS });
    expect(input.filter((e) => e.startsWith('keyDown'))).toHaveLength(4);
    expect(walks).toBe(1);
  });

  it.each([
    ['a frame', { nodeName: 'IFRAME', frameId: 'far' }],
    ['a closed shadow root', { nodeName: 'DIV', shadowRoots: [{ shadowRootType: 'closed' }] }],
    ['an open shadow root', { nodeName: 'X-APP', shadowRoots: [{ shadowRootType: 'open' }] }],
    ['nothing it can name', {}],
    ['no isolated world to ask in', null],
  ])('are held to the full check when focus is on %s', async (_what, node) => {
    active = { nodeName: 'LI' };
    // The first key moves focus into a frame of another process.
    onInput = () => {
      active = node;
      focused = '';
    };
    await expect(call('send_keys', { keys: ARROWS })).rejects.toMatchObject({
      code: 'focus_probe_failed',
    });
    expect(input).toEqual(['keyDown:ArrowDown', 'keyUp:ArrowDown']);
  });

  it('still look for a password field before a key that types', async () => {
    active = { nodeName: 'INPUT' };
    onInput = () => {
      focusedNode = { nodeName: 'INPUT', attributes: ['type', 'password'] };
    };
    await expect(call('send_keys', { keys: 'Tab x' })).rejects.toMatchObject({
      code: 'password_field',
    });
    expect(input).toEqual(['keyDown:Tab', 'keyUp:Tab']);
  });
});

describe('what a keyboard call reports', () => {
  it('names the frame the keys went to in the audit row', async () => {
    children = [{ id: 'ed', url: 'https://app.example.com/editor' }];
    focused = 'ed';
    await call('key_type', { text: 'x' });
    expect((await lastAudit()).url).toBe('https://app.example.com/editor');
    await call('send_keys', { keys: 'Enter' });
    expect((await lastAudit()).url).toBe('https://app.example.com/editor');
  });

  it('and the one the last key went to, when focus moved on the way', async () => {
    children = [{ id: 'ed', url: 'https://app.example.com/editor' }];
    focused = 'ed';
    onInput = () => {
      focused = 'top';
    };
    await call('send_keys', { keys: 'Tab x' });
    expect((await lastAudit()).url).toBe(PAGE);
  });

  it('does not count a segment without a key as sent', async () => {
    const refused = call('send_keys', { keys: '+ BadKey' });
    await expect(refused).rejects.toMatchObject({ code: 'bad_key' });
    await expect(refused).rejects.not.toThrow(/WERE sent/);
    expect(input).toEqual([]);
  });

  it('says how much of a sequence was sent before it stopped', async () => {
    onInput = () => {
      focused = '';
    };
    await expect(call('send_keys', { keys: 'a b c' })).rejects.toMatchObject({
      code: 'focus_probe_failed',
      message: expect.stringContaining(
        'stopped at key 2 of 3: the 1 before it WERE sent',
      ) as string,
    });
  });
});

describe('a mouse event over a frame', () => {
  it.each([
    ['mouse_click', { x: 150, y: 130 }],
    ['hover', { x: 150, y: 130 }],
  ])('%s refuses a same-process frame off the allowlist', async (name, args) => {
    children = [{ id: 'pay', url: PAY }];
    hits[''] = { frameId: 'pay', node: { nodeName: 'BUTTON' } };
    await expect(call(name, args)).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
  });

  it.each(['mouse_click', 'hover'])('%s asks at the scrolled-to point', async (name) => {
    await call(name, { x: 150, y: 130 });
    expect(points[0]).toEqual({ target: '', x: 150, y: 1030 });
    expect((await lastAudit()).url).toBe(PAGE);
  });

  it('refuses an out-of-process frame off the allowlist, and lets go of it', async () => {
    targets = { far: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    hits.far = { frameId: 'far', node: { nodeName: 'BUTTON' } };
    await expect(call('mouse_click', { x: 150, y: 130 })).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
    expect(attachedTargets).toEqual([]);
  });

  it('clicks in one that is on it, and the audit row names the frame', async () => {
    await allow('app.example.com', 'pay.example.net');
    targets = { far: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    hits.far = { frameId: 'far', node: { nodeName: 'BUTTON' } };
    await call('mouse_click', { x: 150, y: 130 });
    // (150, 130) less the content box, plus the frame's own scroll.
    expect(points[1]).toEqual({ target: 'far', x: 40, y: 50 });
    expect(input).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect((await lastAudit()).url).toBe(PAY);
    expect(attachedTargets).toEqual([]);
  });

  it.each([0.28, 2])('asks at the point the event goes to at a page scale of %s', async (scale) => {
    // Measured in Chromium: `Input.*` counts in the page's CSS px at any scale.
    metrics[''] = { cssVisualViewport: { pageX: 10, pageY: 900, scale } };
    await call('mouse_click', { x: 150, y: 130 });
    expect(points[0]).toEqual({ target: '', x: 160, y: 1030 });
  });

  it('counts in the px of the frame when a pixel ratio is emulated', async () => {
    // Measured in Chromium at deviceScaleFactor 2: the frame lays out as if
    // zoomed, so its 400 px wide box holds 200 of its own px, and the box of a
    // frame inside it is given in those.
    await allow('app.example.com', 'widget.example.org');
    metrics[''] = {
      cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 },
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000 },
      layoutViewport: { clientWidth: 1000 },
    };
    metrics.far = {
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 200 },
      layoutViewport: { clientWidth: 400 },
    };
    targets = { far: 'https://widget.example.org/', deep: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    const inner = [100, 80, 150, 80, 150, 120, 100, 120];
    hits.far = {
      frameId: 'far',
      node: { nodeName: 'IFRAME', frameId: 'deep' },
      box: { content: inner, border: inner, width: 50, height: 40 },
    };
    metrics.deep = metrics.far;
    hits.deep = { frameId: 'deep', node: { nodeName: 'BUTTON' } };
    // 220 px into the frame's box is 110 of its own: 10 px into the inner one.
    await expect(call('mouse_click', { x: 330, y: 290 })).rejects.toMatchObject(REFUSED);
    expect(points[1]).toEqual({ target: 'far', x: 110, y: 90 });
    // The inner one has the same ratio: that is applied once, not per frame.
    expect(points.find((p) => p.target === 'deep')).toEqual({ target: 'deep', x: 10, y: 10 });
    expect(input).toEqual([]);
  });

  it('and holds a frame of the same process there to the allowlist at the raw point too', async () => {
    // Measured in Chromium: that frame's process gets the event unconverted, so
    // its own nested frames are found at 220, not at 110.
    await allow('app.example.com', 'widget.example.org');
    const plain = { pageX: 0, pageY: 0, clientWidth: 1000 };
    metrics[''] = { cssLayoutViewport: plain, layoutViewport: plain };
    metrics.far = {
      cssLayoutViewport: { ...plain, clientWidth: 200 },
      layoutViewport: { ...plain, clientWidth: 400 },
    };
    targets = { far: 'https://widget.example.org/' };
    children = [{ id: 'pay', url: PAY }];
    hits[''] = { frameId: 'top', node: OWNER };
    hits.far = { frameId: 'far', node: { nodeName: 'DIV' } };
    await call('mouse_click', { x: 330, y: 290 });
    expect(points.slice(1, 3).map((p) => p.x)).toEqual([110, 220]);
    input = [];
    hitAt = (target, x) =>
      target === 'far' && x === 220 ? { frameId: 'pay', backendNodeId: 5 } : undefined;
    await expect(call('mouse_click', { x: 330, y: 290 })).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
  });

  it('takes the border of a frame there for the page it is in', async () => {
    await allow('app.example.com', 'widget.example.org', 'pay.example.net');
    const plain = { pageX: 0, pageY: 0, clientWidth: 1000 };
    metrics[''] = { cssLayoutViewport: plain, layoutViewport: plain };
    metrics.far = {
      cssLayoutViewport: { ...plain, clientWidth: 200 },
      layoutViewport: { ...plain, clientWidth: 400 },
    };
    targets = { far: 'https://widget.example.org/', deep: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    // Asked at 60 and at 120; the second is on the border of the inner frame.
    const node = { nodeName: 'IFRAME', frameId: 'deep' };
    const content = [125, 125, 190, 125, 190, 190, 125, 190];
    const border = [115, 115, 200, 115, 200, 200, 115, 200];
    hits.far = { frameId: 'far', node, box: { content, border, width: 85, height: 85 } };
    hitAt = (target, x) =>
      target === 'far' && x === 60 ? { frameId: 'far', backendNodeId: 5 } : undefined;
    await call('mouse_click', { x: 230, y: 230 });
    expect(input).toContain('mousePressed');
    // Inside it, the event may go to either page.
    input = [];
    hits.far.box = { content: border, border, width: 85, height: 85 };
    await expect(call('mouse_click', { x: 230, y: 230 })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    expect(input).toEqual([]);
  });

  it('is the same with the browser zoomed: that is in both ratios', async () => {
    await allow('app.example.com', 'pay.example.net');
    metrics[''] = {
      cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 },
      layoutViewport: { clientWidth: 1000 },
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800 },
    };
    metrics.far = {
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 400 },
      layoutViewport: { clientWidth: 500 },
    };
    targets = { far: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    hits.far = { frameId: 'far', node: { nodeName: 'BUTTON' } };
    await call('mouse_click', { x: 150, y: 130 });
    expect(points[1]).toEqual({ target: 'far', x: 40, y: 20 });
  });

  it('follows a frame inside an allowlisted frame', async () => {
    await allow('app.example.com', 'widget.example.org');
    targets = { far: 'https://widget.example.org/', deep: PAY };
    hits[''] = { frameId: 'top', node: OWNER };
    hits.far = { frameId: 'far', node: { nodeName: 'IFRAME', frameId: 'deep' } };
    hits.deep = { frameId: 'deep', node: { nodeName: 'BUTTON' } };
    // Inside the inner frame's box too: (260, 260) is (150, 150) in `far`.
    await expect(call('mouse_click', { x: 260, y: 260 })).rejects.toMatchObject(REFUSED);
    expect(input).toEqual([]);
    expect(attachedTargets).toEqual([]);
  });

  it('refuses a frame it cannot look into, or cannot map the point into', async () => {
    hits[''] = { frameId: 'top', node: OWNER };
    await expect(call('mouse_click', { x: 150, y: 130 })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    targets = { far: PAGE };
    const tilted = [110, 110, 510, 150, 500, 450, 100, 410];
    hits[''] = { frameId: 'top', node: OWNER, box: { ...BOX, content: tilted } };
    await expect(call('mouse_click', { x: 150, y: 130 })).rejects.toMatchObject({
      code: 'domain_not_allowed',
    });
    expect(input).toEqual([]);
  });

  it('lets go of a frame that never answers', async () => {
    vi.useFakeTimers();
    try {
      hits = { '': { frameId: 'top', node: OWNER } };
      targets = { far: PAY };
      silent = 'far';
      const refused = expect(call('mouse_click', { x: 200, y: 200 })).rejects.toMatchObject({
        code: 'page_navigating',
      });
      await vi.advanceTimersByTimeAsync(6_000);
      await refused;
      expect(attachedTargets).toEqual([]);
      expect(input).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not click once the time of the call is up, though the frame let go late', async () => {
    vi.useFakeTimers();
    try {
      hits = { '': { frameId: 'top', node: OWNER }, far: { frameId: 'far', node: {} } };
      targets = { far: 'https://app.example.com/frame' };
      const { ensurePointAllowed } = await import('../src/tools/frame-gate.js');
      chrome.debugger.detach = (() => new Promise(() => undefined)) as never;
      const settled = vi.fn();
      const late = ensurePointAllowed(TAB, 200, 200, 'mouse_click', Date.now() - 49_500);
      late.catch((e: { code?: string }) => settled(e.code));
      await vi.advanceTimersByTimeAsync(1_100);
      expect(settled).toHaveBeenCalledWith('page_navigating');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a double click whose first click started a navigation', async () => {
    // What is under the pointer now cannot be asked, and a press would still
    // reach the page being left: here, a frame the first click put there.
    children = [{ id: 'pay', url: PAY }];
    onInput = () => {
      if (input.at(-1) === 'mouseReleased') {
        hits[''] = { frameId: 'pay', node: { nodeName: 'BUTTON' } };
        pendingUrl = PAGE;
      }
    };
    const out = await call('mouse_click', { x: 5, y: 5, clickCount: 3 });
    expect(out).toMatchObject({ ok: true, clickCount: 3, clicksSent: 1 });
    expect((out as { note: string }).note).toMatch(/2 were not sent/);
    expect(input).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('ends one whose first click has already brought another page', async () => {
    onInput = () => {
      if (input.at(-1) === 'mouseReleased') loader = 'L2';
    };
    const out = await call('mouse_click', { x: 5, y: 5, clickCount: 2 });
    expect(out).toMatchObject({ ok: true, clickCount: 2, clicksSent: 1 });
    expect(input).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('and one whose page would not say, without calling that a navigation', async () => {
    let frames = 0;
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (async (s: Source, method: string, params: Params) => {
      if (method === 'Page.getFrameTree' && input.length > 1 && ++frames === 2) {
        return { frameTree: { frame: { id: 'top', url: PAGE } } };
      }
      return real(s as never, method, params);
    }) as never;
    const out = await call('mouse_click', { x: 5, y: 5, clickCount: 2 });
    expect(out).toMatchObject({ clicksSent: 1 });
    expect((out as { note: string }).note).toMatch(/or did not say in time/);
  });

  it('asks again before a second click', async () => {
    children = [{ id: 'pay', url: PAY }];
    onInput = () => {
      if (input.at(-1) === 'mouseReleased') {
        hits[''] = { frameId: 'pay', node: { nodeName: 'BUTTON' } };
      }
    };
    await expect(call('mouse_click', { x: 5, y: 5, clickCount: 2 })).rejects.toMatchObject(REFUSED);
    expect(input).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});

describe('pointInside', () => {
  const box = BOX as unknown as Parameters<typeof pointInside>[0];
  it('maps into the content box', () => {
    expect(pointInside(box, 110, 110)).toEqual({ x: 0, y: 0 });
    expect(pointInside(box, 509, 409)).toEqual({ x: 399, y: 299 });
  });
  it('tells the border from the document', () => {
    expect(pointInside(box, 105, 200)).toBe('border');
    expect(pointInside(box, 510, 200)).toBe('border');
  });
  it('undoes a scale', () => {
    // transform: scale(0.5) — the quads shrink, width/height do not.
    const half = (q: number[]): number[] => q.map((v) => v / 2);
    const scaled = { ...BOX, content: half(BOX.content), border: half(BOX.border) };
    expect(pointInside(scaled as unknown as typeof box, 75, 65)).toEqual({ x: 40, y: 20 });
  });
});
