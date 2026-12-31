/** Which document INSIDE the tab an input event is about to reach, and whether
 * the allowlist covers it.
 *
 * `Input.*` names no target: keys go to the focused frame, a mouse event to the
 * frame under the point. The tab's own url says nothing about either — an
 * allowlisted page can embed any site, signed in with the user's cookies — so a
 * frame is held to the allowlist by its own address, as `fill` does for an
 * editor frame. An address that cannot be established is a refusal. */

import { boundedProbe, budgetLeft, raceDeadline } from './budget.js';
import { CALL_GROUP, cdp } from './cdp.js';
import { BridgeError } from './errors.js';
import { FRAME_OWNER_TAGS, frameGateUrl, type FrameTreeNode } from './frames.js';
import { ensureAllowed, hostnameOf } from './gates.js';

/** Allowlist-check the frame `frameId` of `tree`; returns its url. */
export async function ensureFrameAllowed(
  tree: FrameTreeNode,
  frameId: string,
  tool: string,
): Promise<string> {
  const url = frameGateUrl(tree, frameId);
  if (url === null) throw unknownFrameError(tool);
  try {
    await ensureAllowed(url);
  } catch (e) {
    if (!(e instanceof BridgeError) || e.code !== 'domain_not_allowed') throw e;
    if (tree.frame?.id === frameId) throw e;
    throw new BridgeError(
      'domain_not_allowed',
      `${tool}: this would go to a frame from ${hostnameOf(url)} inside the page, and ` +
        `${hostnameOf(url)} is not in the allowlist — this input was not sent`,
    );
  }
  return url;
}

function unknownFrameError(tool: string): BridgeError {
  return new BridgeError(
    'domain_not_allowed',
    `${tool}: this would go to a frame inside the page whose address could not be ` +
      'established (a sandboxed or not yet loaded frame), so it cannot be checked against ' +
      'the allowlist — this input was not sent',
  );
}

/** `document.activeElement` through the prototype's own getter: a page can shadow
 * the property itself with `<img name=activeElement>`, in every world. */
const ACTIVE_ELEMENT =
  "Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement').get.call(document)";

/** True when the focused element belongs to the page's own document, so a key
 * goes there and to no frame. Costs the same on any page, unlike the full walk
 * in keyboard.ts, which is what a caller falls back to on `false`.
 *
 * While a frame holds focus, in this process or another, the page's active
 * element is the element holding that frame, or the shadow host around it. So
 * neither of those is taken for an answer, and nor is anything unexpected. Says
 * nothing about WHAT is focused (a password field?) or about the page's own
 * address. Asked in an isolated world, where the page cannot redefine it. */
export function focusIsOnPageItself(
  tabId: number,
  startedAt: number | undefined,
  timedOut: () => BridgeError,
): Promise<boolean> {
  return boundedProbe(
    async () => {
      try {
        const { frameTree } = await cdp<{ frameTree?: FrameTreeNode }>(tabId, 'Page.getFrameTree');
        const frameId = frameTree?.frame?.id;
        if (typeof frameId !== 'string') return false;
        const { executionContextId } = await cdp<{ executionContextId?: unknown }>(
          tabId,
          'Page.createIsolatedWorld',
          { frameId, worldName: 'sallyport_focus' },
        );
        // Without a context the script would run in the page's own world.
        if (typeof executionContextId !== 'number') return false;
        const { result } = await cdp<{ result?: { objectId?: unknown } }>(
          tabId,
          'Runtime.evaluate',
          {
            expression: ACTIVE_ELEMENT,
            contextId: executionContextId,
            objectGroup: CALL_GROUP,
          },
        );
        if (typeof result?.objectId !== 'string') return false;
        const { node } = await cdp<{
          node?: { nodeName?: unknown; shadowRoots?: { shadowRootType?: unknown }[] };
        }>(tabId, 'DOM.describeNode', { objectId: result.objectId, depth: 0 });
        if (typeof node?.nodeName !== 'string') return false;
        if (FRAME_OWNER_TAGS.has(node.nodeName.toUpperCase())) return false;
        // The browser's own ('user-agent': an <input>'s insides) hold no frame.
        return (node.shadowRoots ?? []).every((root) => root.shadowRootType === 'user-agent');
      } catch {
        return false;
      }
    },
    startedAt,
    timedOut,
  );
}

/** How deep out-of-process frames are followed. */
const MAX_FRAME_DEPTH = 5;

type Viewport = { pageX: number; pageY: number; clientWidth?: number };
type LayoutMetrics = {
  cssVisualViewport?: Viewport;
  cssLayoutViewport?: Viewport;
  layoutViewport?: Viewport;
};
type Quad = [number, number, number, number, number, number, number, number];
type Box = { content: Quad; border: Quad; width: number; height: number };

/** Gate the document under a viewport point — call it right before the event is
 * dispatched there. Returns the url of that document.
 *
 * `DOM.getNodeForLocation` is Chrome's own hit test, so nothing a page
 * overrides can shape it. It stops at a frame that lives in another process
 * (every cross-site one): the answer is then the frame's OWNER element, and the
 * same question is put to that frame's own target, in its own coordinates. */
export async function ensurePointAllowed(
  tabId: number,
  x: number,
  y: number,
  tool: string,
  startedAt?: number,
): Promise<string> {
  const frames: AttachedFrames = { ids: [], closed: false };
  let url: string;
  try {
    url = await boundedProbe(
      () => gatePoint(tabId, x, y, tool, frames),
      startedAt,
      () =>
        new BridgeError(
          'page_navigating',
          `${tool}: the page did not answer what is at the point in time (busy, or on its way ` +
            'to another page) — this input was not sent; retry once it responds',
        ),
    );
  } finally {
    // Here and not in `gatePoint`, which a frame that never answers leaves
    // hanging past the deadline.
    frames.closed = true;
    await raceDeadline(
      Promise.all(frames.ids.map(letGo)),
      RELEASE_DEADLINE_MS,
      () => new Error('release timed out'),
    ).catch(() => undefined);
  }
  // The event goes out next: not for a caller who has been told it failed.
  if (budgetLeft(startedAt, Date.now()) <= 0) {
    throw new BridgeError(
      'page_navigating',
      `${tool}: the call ran out of time before this input — it was not sent; check the page, ` +
        'then retry',
    );
  }
  return url;
}

/** How long the release of a frame may hold up the input. */
const RELEASE_DEADLINE_MS = 1_000;

type AttachedFrames = { ids: string[]; closed: boolean };

async function letGo(targetId: string): Promise<void> {
  await chrome.debugger.detach({ targetId }).catch(() => undefined);
}

async function gatePoint(
  tabId: number,
  x: number,
  y: number,
  tool: string,
  frames: AttachedFrames,
): Promise<string> {
  let send = <T>(method: string, params?: Record<string, unknown>): Promise<T> =>
    cdp<T>(tabId, method, params);
  let pageRatio = 1;
  let outerRatio = 1;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    const metrics = await send<LayoutMetrics>('Page.getLayoutMetrics');
    // A frame has no visual viewport of its own: Chrome reports the page's.
    const view =
      depth === 0
        ? (metrics.cssVisualViewport ?? metrics.cssLayoutViewport)
        : metrics.cssLayoutViewport;
    if (!view) throw unknownFrameError(tool);
    // An emulated device pixel ratio reaches a frame of another process as a
    // zoom: it lays out in CSS px of its own, that many times larger than those
    // of the document around it. Zoom proper is in both ratios and cancels out.
    const ratio = cssPxRatio(metrics);
    if (depth === 0) pageRatio = ratio;
    else {
      x *= ratio / outerRatio;
      y *= ratio / outerRatio;
    }
    outerRatio = ratio;
    // Document coordinates, unlike the viewport ones `Input.*` takes. Not
    // divided by the visual viewport's scale: `x`/`y` are CSS px of the page at
    // any scale, and dividing asked about another point than the one clicked.
    const hitAt = (unit: number): Promise<{ backendNodeId?: number; frameId?: string }> =>
      send('DOM.getNodeForLocation', {
        // 80 comes out of the conversion, and of a scaled box, as 79.99998.
        x: Math.floor(view.pageX + x / unit + 1e-3),
        y: Math.floor(view.pageY + y / unit + 1e-3),
      });
    const hit = await hitAt(1);
    const { frameTree } = await send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree');
    if (!frameTree || typeof hit.frameId !== 'string') throw unknownFrameError(tool);
    let url = await ensureFrameAllowed(frameTree, hit.frameId, tool);

    const node = { backendNodeId: hit.backendNodeId };
    // The frame of another process behind a node. None behind an <object> image
    // or an empty <embed>; one of this process the hit test would have entered,
    // so its border was hit.
    const remoteFrame = async (backendNodeId?: number): Promise<string | null> => {
      const { node: owner } = await send<{ node?: { nodeName?: string; frameId?: string } }>(
        'DOM.describeNode',
        { backendNodeId },
      );
      if (!FRAME_OWNER_TAGS.has(String(owner?.nodeName ?? '').toUpperCase())) return null;
      const id = owner?.frameId;
      return typeof id === 'string' && !inTree(frameTree, id) ? id : null;
    };
    const inner = await remoteFrame(hit.backendNodeId);
    if (ratio !== pageRatio) {
      // Chrome picks the PROCESS by the point above, but hands the event over
      // unconverted, and the frame then looks for the element at the raw number
      // (measured, Chrome 161). Both have to be allowed; two different frames of
      // other processes, and nobody can say which of them it is.
      const raw = await hitAt(ratio / pageRatio).catch(() => null);
      const at = raw?.frameId ?? frameTree.frame?.id;
      if (typeof at !== 'string') throw unknownFrameError(tool);
      url = await ensureFrameAllowed(frameTree, at, tool);
      const other = raw && (await remoteFrame(raw.backendNodeId));
      if (other && other !== inner) {
        const { model } = await send<{ model: Box }>('DOM.getBoxModel', {
          backendNodeId: raw.backendNodeId,
        });
        // On its border the event stays with this process.
        const [rx, ry] = [(x * pageRatio) / ratio, (y * pageRatio) / ratio];
        const [left, top, right, , , bottom] = model.border;
        const onIt = rx >= left && rx < right && ry >= top && ry < bottom;
        if (!onIt || pointInside(model, rx, ry) !== 'border') throw unknownFrameError(tool);
      }
    }
    if (inner === null) return url;

    const { model } = await send<{ model: Box }>('DOM.getBoxModel', node);
    const local = pointInside(model, x, y);
    if (local === null) throw unknownFrameError(tool);
    if (local === 'border') return url;
    try {
      // Not for its answer: a frame's target can only be attached to once
      // Chrome has enumerated it ("No target with given id" before that).
      await chrome.debugger.getTargets();
      await chrome.debugger.attach({ targetId: inner }, '1.3');
    } catch {
      throw unknownFrameError(tool);
    }
    if (frames.closed) {
      await letGo(inner);
      throw unknownFrameError(tool);
    }
    frames.ids.push(inner);
    send = <T>(method: string, params?: Record<string, unknown>): Promise<T> =>
      chrome.debugger.sendCommand({ targetId: inner }, method, params) as Promise<T>;
    ({ x, y } = local);
  }
  throw unknownFrameError(tool);
}

/** CSS px of a target per px of its layout viewport. */
function cssPxRatio({ cssLayoutViewport, layoutViewport }: LayoutMetrics): number {
  const ratio = (cssLayoutViewport?.clientWidth ?? 0) / (layoutViewport?.clientWidth ?? 0);
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

function inTree(tree: FrameTreeNode, id: string): boolean {
  return tree.frame?.id === id || (tree.childFrames ?? []).some((child) => inTree(child, id));
}

/** A viewport point in a frame element's own coordinates; `'border'` = on the
 * element but outside the framed document; null = the element is rotated or
 * skewed, so the point cannot be mapped. Pure. */
export function pointInside(
  box: Box,
  x: number,
  y: number,
): { x: number; y: number } | 'border' | null {
  const [x1, y1, x2, y2, x3, y3, x4, y4] = box.content;
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.5;
  if (!near(y1, y2) || !near(x2, x3) || !near(y3, y4) || !near(x4, x1)) return null;
  if (!(x2 > x1) || !(y3 > y1)) return null;
  if (x < x1 || x >= x2 || y < y1 || y >= y3) return 'border';
  // `width`/`height` are the border box before any CSS transform.
  const scaleX = (box.border[2] - box.border[0]) / box.width;
  const scaleY = (box.border[5] - box.border[1]) / box.height;
  if (!(scaleX > 0) || !(scaleY > 0)) return null;
  return { x: (x - x1) / scaleX, y: (y - y1) / scaleY };
}
