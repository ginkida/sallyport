/** What a read of this page CANNOT see: the frames inside it.
 *
 * Neither the a11y walk, the DOM walk nor `read_text`'s body probe crosses a
 * frame boundary — the document behind one is separate, and for a cross-origin
 * frame it lives in another process. Erasing that fact is what made a checkout,
 * an SSO step or an embedded dashboard read as an empty shell, so the reading
 * tools say so instead.
 *
 * A leaf module (it imports `cdp.ts` and nothing else) so both `snapshot.ts`
 * and `dom.ts` can use it without the graph growing an edge between them. */

import { cdp } from './cdp.js';

/** Child-frame origins of the page, for the `frames` field on `snapshot` and `read_text`.
 *
 * Pure over a `Page.getFrameTree` response so the walk and the filtering are
 * unit-tested. ORIGINS ONLY, never full urls: the frame's current location can
 * carry a token or an account identifier (an OAuth step lands on one routinely),
 * and the parent document — which the caller is allowed to read in full — can
 * only see the `src` it set, not where the frame navigated itself. The origin
 * names the gap without shipping anything the page itself doesn't already
 * expose. The `src` DOES ride along in the DOM walk's iframe leaf, where it is
 * exactly the parent's own attribute.
 *
 * `about:blank`, `about:srcdoc` and `data:` frames are dropped: they are the
 * page's own scaffolding, not another document the agent needs to know about. */
export function frameOrigins(tree: unknown, max = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || out.length >= max) return;
    const n = node as { frame?: { url?: unknown }; childFrames?: unknown };
    // depth 0 is the main frame — it is the page the caller already knows.
    if (depth > 0 && typeof n.frame?.url === 'string') {
      let origin: string | null = null;
      try {
        const u = new URL(n.frame.url);
        origin = u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
      } catch {
        origin = null;
      }
      if (origin && !seen.has(origin)) {
        seen.add(origin);
        out.push(origin);
      }
    }
    if (Array.isArray(n.childFrames)) {
      for (const child of n.childFrames) visit(child, depth + 1);
    }
  };
  visit((tree as { frameTree?: unknown })?.frameTree, 0);
  return out;
}

/** Ask the browser which frames the page has. Best-effort in every direction:
 * a failure (or a build of Chrome that wants `Page.enable` first) simply means
 * the `frames` field is absent, and the tree's own iframe nodes still say a
 * frame is there. One browser-side call per explicit `snapshot` — deliberately
 * NOT inside `buildSnapshotTree`, which `find` and `reveal` run in a loop. */
export async function pageFrameOrigins(tabId: number): Promise<string[]> {
  try {
    return frameOrigins(await cdp<unknown>(tabId, 'Page.getFrameTree'));
  } catch {
    return [];
  }
}

/** Elements that hold another document. */
export const FRAME_OWNER_TAGS = new Set([
  'IFRAME',
  'FRAME',
  'OBJECT',
  'EMBED',
  'FENCEDFRAME',
  'PORTAL',
]);

export type FrameTreeNode = {
  frame?: { id?: unknown; url?: unknown; securityOrigin?: unknown };
  childFrames?: FrameTreeNode[];
};

/** The url to allowlist-check a frame by: its own http(s) url; else (about:blank,
 * srcdoc — the usual editor frame) the url of its parent when the parent has the
 * origin the frame inherited — so a path-pinned entry (`https://x.com/app/*`)
 * still admits an editor on `/app/edit` — else that origin. Opaque → null. Pure. */
export function frameGateUrl(tree: FrameTreeNode, frameId: string): string | null {
  const stack: Array<[FrameTreeNode, FrameTreeNode | null]> = [[tree, null]];
  for (let n = 0; n < 1000 && stack.length; n++) {
    const [node, parent] = stack.pop()!;
    if (node.frame?.id === frameId) {
      const url = typeof node.frame.url === 'string' ? node.frame.url : '';
      if (/^https?:\/\//i.test(url)) return url;
      const origin = node.frame.securityOrigin;
      if (typeof origin !== 'string' || !/^https?:\/\//i.test(origin)) return null;
      const parentUrl = parent?.frame?.url;
      if (typeof parentUrl === 'string' && /^https?:\/\//i.test(parentUrl)) {
        try {
          if (new URL(parentUrl).origin === origin) return parentUrl;
        } catch {
          // fall through to the bare origin
        }
      }
      return origin + '/';
    }
    for (const child of node.childFrames ?? []) stack.push([child, node]);
  }
  return null;
}
