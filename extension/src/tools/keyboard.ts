import { boundedProbe, budgetLeft } from './budget.js';
import { attach, cdp, cdpSession, releaseChildAx } from './cdp.js';
import { BridgeError } from './errors.js';
import {
  collectFrameIds,
  domNodeAcceptsText,
  textFieldLocked,
  domNodeIsPassword,
  focusedBackendNodeIds,
} from './focus.js';
import { ensureFrameAllowed, focusIsOnPageItself } from './frame-gate.js';
import { FRAME_OWNER_TAGS, type FrameTreeNode } from './frames.js';
import {
  awaitSettledTab,
  ensureAllowed,
  ensureDocumentAllowed,
  ensureStillAllowed,
  ensureTimeLeft,
} from './gates.js';
import { parseObserve, runObserve } from './observe.js';
import { parseWaitFor, runEmbeddedWait } from './poll.js';
import { resolveTab } from './tabs.js';
import type { Tool } from './types.js';

const SPECIAL: Record<string, { key: string; code: string; vkc: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', vkc: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vkc: 13, text: '\r' },
  escape: { key: 'Escape', code: 'Escape', vkc: 27 },
  esc: { key: 'Escape', code: 'Escape', vkc: 27 },
  tab: { key: 'Tab', code: 'Tab', vkc: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', vkc: 8 },
  delete: { key: 'Delete', code: 'Delete', vkc: 46 },
  space: { key: ' ', code: 'Space', vkc: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vkc: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vkc: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vkc: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vkc: 39 },
  home: { key: 'Home', code: 'Home', vkc: 36 },
  end: { key: 'End', code: 'End', vkc: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vkc: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vkc: 34 },
};

const MODIFIERS: Record<string, { bit: number; key: string; code: string; vkc: number }> = {
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', vkc: 18 },
  ctrl: { bit: 2, key: 'Control', code: 'ControlLeft', vkc: 17 },
  control: { bit: 2, key: 'Control', code: 'ControlLeft', vkc: 17 },
  cmd: { bit: 4, key: 'Meta', code: 'MetaLeft', vkc: 91 },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', vkc: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', vkc: 16 },
};

let cachedOs: string | null = null;
async function getOs(): Promise<string> {
  if (cachedOs === null) cachedOs = (await chrome.runtime.getPlatformInfo()).os;
  return cachedOs;
}

function resolveKey(k: string): { key: string; code: string; vkc: number; text?: string } {
  const lower = k.toLowerCase();
  if (SPECIAL[lower]) return SPECIAL[lower];
  const fm = lower.match(/^f(\d{1,2})$/);
  if (fm) {
    const n = parseInt(fm[1], 10);
    if (n >= 1 && n <= 12) return { key: `F${n}`, code: `F${n}`, vkc: 111 + n };
  }
  if (k.length === 1) {
    if (/^[a-zA-Z]$/.test(k)) {
      const l = k.toLowerCase();
      const u = k.toUpperCase();
      return { key: l, code: `Key${u}`, vkc: u.charCodeAt(0), text: l };
    }
    if (/^[0-9]$/.test(k)) {
      return { key: k, code: `Digit${k}`, vkc: k.charCodeAt(0), text: k };
    }
  }
  throw new BridgeError('bad_key', `send_keys: unknown key "${k}"`);
}

/** True when a keystroke segment actually TYPES a character into the focused
 * field: a bare key that resolves to `text` (letter/digit/space/enter) with no
 * non-shift modifier — a chord like `mod+a`/`ctrl+c` is a command, not text.
 * Pure / tested.
 *
 * This drives the focus-boundary password re-probe (see dispatchKeys). Rather
 * than enumerate the keys that CAN move focus — an open-ended set: Tab has a
 * default action, Space/Enter ACTIVATE the focused control, and a site keydown
 * handler can call `.focus()` on ANY key — we re-probe before every segment that
 * would deposit a character. Whatever moved focus, the credential can't land in a
 * password field the up-front probe never saw. */
export function segmentTypesText(seg: string): boolean {
  const parts = seg
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  // A non-shift modifier makes this a command chord (mod+a, ctrl+c), not text.
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].toLowerCase() !== 'shift') return false;
  }
  try {
    return resolveKey(parts[parts.length - 1]).text !== undefined;
  } catch {
    return false;
  }
}

async function dispatchKeys(
  tabId: number,
  keysStr: string,
  allowPassword: boolean,
  startedAt: number | undefined,
  frameUrl: string,
): Promise<string> {
  const os = await getOs();
  const modKey = os === 'mac' ? MODIFIERS.cmd : MODIFIERS.ctrl;
  const segments = keysStr.trim().split(/\s+/);
  let reached = frameUrl;
  let sent = 0;
  for (let s = 0; s < segments.length; s++) {
    try {
      const to = await dispatchSegment(tabId, segments[s], s > 0, modKey, allowPassword, startedAt);
      if (to === null) continue;
      sent++;
      reached = to || reached;
    } catch (e) {
      if (sent === 0 || !(e instanceof BridgeError)) throw e;
      throw new BridgeError(
        e.code,
        `${e.message} — stopped at key ${s + 1} of ${segments.length}: the ${sent} before it ` +
          'WERE sent, so do not repeat the whole sequence',
      );
    }
  }
  return reached;
}

/** Presses one key or chord. Returns the address of the document it went to, ''
 * when the caller has just established that, null when there was no key in it. */
async function dispatchSegment(
  tabId: number,
  seg: string,
  reprobe: boolean,
  modKey: { bit: number; key: string; code: string; vkc: number },
  allowPassword: boolean,
  startedAt: number | undefined,
): Promise<string | null> {
  // Re-assert the password gate before every character-typing segment (after
  // the first — the up-front probe covers that). Focus can move mid-sequence in
  // ways no key list captures: Tab's default action, Space/Enter ACTIVATING the
  // focused control, or a site keydown handler calling `.focus()` on any key.
  // So instead of enumerating focus-movers, we re-probe before depositing each
  // character — `<mover> secret` can never land the credential in a password
  // field the up-front probe never saw, and the throw fires force-redaction.
  // A segment that types nothing (Tab, Backspace, mod+v) is only held to the
  // allowlist of the frame it goes to: tabbing PAST a password field is fine.
  // For those the cheap question comes first — the full walk reads the whole
  // page, and forty ArrowDowns on a long one would outlast the call.
  let framed: string | null = null;
  if (reprobe) {
    const passwordOk = allowPassword || !segmentTypesText(seg);
    const onPage =
      passwordOk &&
      (await focusIsOnPageItself(tabId, startedAt, () => focusProbeTimedOut('send_keys')));
    if (!onPage) framed = await ensureNotPasswordField(tabId, passwordOk, 'send_keys', startedAt);
  }
  // Every segment is its own input event, and the one before may have
  // navigated the tab. AFTER the probe: a navigation holds that one back, so
  // it may have been answered by the page the tab arrived at.
  const page = await ensureStillAllowed(tabId);
  ensureTimeLeft(startedAt);
  const reached = reprobe ? (framed ?? page ?? '') : '';
  const parts = seg
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  let modBits = 0;
  const mods: { bit: number; key: string; code: string; vkc: number }[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i].toLowerCase();
    const m = p === 'mod' ? modKey : MODIFIERS[p];
    if (!m) throw new BridgeError('bad_key', `send_keys: not a modifier: "${parts[i]}"`);
    modBits |= m.bit;
    mods.push(m);
  }
  const spec = resolveKey(parts[parts.length - 1]);
  const shifted =
    (modBits & MODIFIERS.shift.bit) !== 0 && spec.key.length === 1 && /^[a-z]$/.test(spec.key)
      ? { ...spec, key: spec.key.toUpperCase(), text: spec.key.toUpperCase() }
      : spec;

  let cur = 0;
  for (const m of mods) {
    cur |= m.bit;
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: cur,
      key: m.key,
      code: m.code,
      windowsVirtualKeyCode: m.vkc,
    });
  }
  // A page that took its time over the modifiers may have used the call up: then
  // they are let go of again, and the key itself is not pressed.
  const inTime = budgetLeft(startedAt, Date.now()) > 0;
  const onlyShift = (modBits & ~MODIFIERS.shift.bit) === 0 && shifted.text !== undefined;
  if (inTime) {
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: modBits,
      key: shifted.key,
      code: shifted.code,
      windowsVirtualKeyCode: shifted.vkc,
      ...(onlyShift ? { text: shifted.text } : {}),
    });
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modBits,
      key: shifted.key,
      code: shifted.code,
      windowsVirtualKeyCode: shifted.vkc,
    });
  }
  for (let i = mods.length - 1; i >= 0; i--) {
    cur &= ~mods[i].bit;
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: cur,
      key: mods[i].key,
      code: mods[i].code,
      windowsVirtualKeyCode: mods[i].vkc,
    });
  }
  if (!inTime)
    ensureTimeLeft(
      startedAt,
      'a modifier was pressed and let go of, the key itself was not pressed',
    );
  return reached;
}

function focusProbeTimedOut(tool: string): BridgeError {
  return new BridgeError(
    'focus_probe_failed',
    `${tool}: the page did not answer the focus check in time (busy or hung), so the ` +
      'focused field could not be verified and this input was not sent — retry once the page ' +
      'responds, or use fill',
  );
}

/** Mirror `fill`'s password-field gate for keystroke-level tools.
 *
 * `Input.insertText` and `Input.dispatchKeyEvent` go to whatever element is
 * focused. Without this probe, an agent could click a password input via
 * `click` (which has no password gate of its own — it doesn't type), focus
 * lands in the password field, and then `key_type` / `send_keys` would
 * happily type into it, bypassing `fill`'s `password_field` check.
 *
 * It also establishes which FRAME holds focus and holds that frame to the
 * allowlist by its own address (frame-gate.ts) — also when the caller opted into
 * password fields, and for keys that type nothing. Returns that address.
 *
 * This stays below the page-JS boundary: Page.getFrameTree enumerates every
 * document; Accessibility.getFullAXTree identifies each frame's focused node
 * (including closed shadow descendants); DOM.describeNode reads the real tag
 * and attributes. Any missing/malformed frame, focus, backend id, or DOM node
 * fails closed as focus_probe_failed rather than pretending typing is safe —
 * and so does an AX query the page leaves unanswered: each one runs under
 * `boundedProbe` (at most FOCUS_PROBE_DEADLINE_MS, never more than the call has
 * left, counted from `startedAt`), so a hung renderer costs a prompt refusal
 * instead of the whole call, and an answer that arrives after it changes
 * nothing — the gate has already thrown, so nothing is typed. */
export async function ensureFocusUsable(
  tabId: number,
  opts: { allowPassword: boolean; requireTypable: boolean; startedAt?: number },
  tool: string,
): Promise<string> {
  const { allowPassword, requireTypable, startedAt } = opts;
  let reached = '';
  let sawTypable = false;
  // A holder rather than a `let`: the only assignment happens inside a nested
  // function, which control-flow analysis cannot see, so a plain binding would
  // narrow to `null` at the throw below.
  const focused: { tag: string | null; locked: boolean } = { tag: null, locked: false };
  const fail = (): never => {
    throw new BridgeError(
      'focus_probe_failed',
      `${tool}: could not verify the focused field is safe to type into — use fill instead, ` +
        'or inspect the field with snapshot/get_state',
    );
  };
  // A BridgeError, so the frame loop below rethrows it instead of reading it as
  // "this frame lives in another target" and walking on.
  const timedOut = (): BridgeError => focusProbeTimedOut(tool);
  const axTree = (send: () => Promise<{ nodes?: unknown }>): Promise<{ nodes?: unknown }> =>
    boundedProbe(send, startedAt, timedOut);
  /** `innerFrames`: the frames behind the focused elements that hold one. */
  type Inspected = { sawFocus: boolean; innerFrames: unknown[] };
  type TargetInfo = { targetId?: unknown; type?: unknown };
  let targetInfos: TargetInfo[] | null = null;

  const inspectAxNodes = async (nodes: unknown, sessionId?: string): Promise<Inspected> => {
    const backendIds = focusedBackendNodeIds(nodes);
    if (backendIds === null) return fail();
    const innerFrames: unknown[] = [];
    for (const backendNodeId of backendIds) {
      const params = { backendNodeId, depth: 0 };
      const described = sessionId
        ? await cdpSession<{ node?: unknown }>(tabId, sessionId, 'DOM.describeNode', params)
        : await cdp<{ node?: unknown }>(tabId, 'DOM.describeNode', params);
      const owner = described.node as { nodeName?: unknown; frameId?: unknown } | undefined;
      if (FRAME_OWNER_TAGS.has(String(owner?.nodeName ?? '').toUpperCase())) {
        // An <object>/<embed> showing an image holds no frame.
        if (owner?.frameId !== undefined) innerFrames.push(owner.frameId);
      }
      if (!allowPassword) {
        const password = domNodeIsPassword(described.node);
        if (password === null) return fail();
        if (password) {
          throw new BridgeError(
            'password_field',
            `${tool}: focus is on <input type=password>; pass allowPassword=true to override`,
          );
        }
      }
      if (requireTypable) {
        const node = described.node as { nodeName?: unknown } | undefined;
        if (typeof node?.nodeName === 'string') focused.tag = node.nodeName;
        if (textFieldLocked(described.node)) focused.locked = true;
        const typable = domNodeAcceptsText(described.node);
        if (typable === null) return fail();
        if (typable) sawTypable = true;
      }
    }
    return { sawFocus: backendIds.length > 0, innerFrames };
  };

  const inspectOopif = async (frameId: string): Promise<Inspected> => {
    if (targetInfos === null) {
      const targets = await cdp<{ targetInfos?: unknown }>(tabId, 'Target.getTargets');
      if (!Array.isArray(targets.targetInfos)) return fail();
      targetInfos = targets.targetInfos as TargetInfo[];
    }
    const target = targetInfos.find(
      (candidate) => candidate?.type === 'iframe' && candidate.targetId === frameId,
    );
    if (!target || typeof target.targetId !== 'string') return fail();

    const attached = await cdp<{ sessionId?: unknown }>(tabId, 'Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    });
    if (typeof attached.sessionId !== 'string' || !attached.sessionId) return fail();
    const sessionId = attached.sessionId;
    try {
      const ax = await axTree(() =>
        cdpSession<{ nodes?: unknown }>(tabId, sessionId, 'Accessibility.getFullAXTree'),
      );
      return await inspectAxNodes(ax.nodes, sessionId);
    } finally {
      // The query above left a full-document AXContext in the child renderer
      // (even when it then failed), which the detach below does not free — it
      // lingers until that renderer's GC — and a bare disable would not
      // either. Cleanup, not part of the verdict: bounded, never throws.
      await releaseChildAx(tabId, sessionId);
      try {
        await cdp(tabId, 'Target.detachFromTarget', { sessionId });
      } catch {
        // The child may have navigated/disappeared. Inspection above remains
        // authoritative; detach is cleanup, not part of the password result.
      }
    }
  };

  try {
    const frameTree = await cdp<{ frameTree?: unknown }>(tabId, 'Page.getFrameTree');
    const frameIds = collectFrameIds(frameTree.frameTree);
    if (frameIds === null) return fail();
    const tree = frameTree.frameTree as FrameTreeNode;

    let sawFocusedNode = false;
    for (const frameId of frameIds) {
      let result: Inspected;
      try {
        const ax = await axTree(() =>
          cdp<{ nodes?: unknown }>(tabId, 'Accessibility.getFullAXTree', { frameId }),
        );
        result = await inspectAxNodes(ax.nodes);
      } catch (error) {
        if (error instanceof BridgeError) throw error;
        // Site-isolated cross-origin frames may live in their own target.
        // Route the same AX + DOM inspection through a temporary flat child
        // session instead of treating every OOPIF as an unusable page.
        result = await inspectOopif(frameId);
      }
      if (!result.sawFocus) continue;
      sawFocusedNode = true;
      // The keys go to THIS document, whatever the tab's own url is (#3).
      reached = await ensureFrameAllowed(tree, frameId, tool);
      // …unless focus is on the element holding a frame (the page called
      // `iframe.focus()`): then they go to the document INSIDE it. One of this
      // process is in the tree and had its own turn in this loop; one of another
      // process is not, and neither its address nor its field can be seen.
      for (const inner of result.innerFrames) {
        if (typeof inner !== 'string' || !frameIds.includes(inner)) return fail();
        reached = await ensureFrameAllowed(tree, inner, tool);
      }
    }
    if (!sawFocusedNode) fail();
    if (requireTypable && !sawTypable) {
      // Not a probe failure — the walk worked and answered. `Input.insertText`
      // goes to whatever holds focus, and nothing holding it can take text, so
      // the insert would land nowhere and the tool would report success for a
      // no-op. Say what is focused: after a navigate that is `BODY`, and the
      // fix is a click, not a retry.
      if (focused.locked) {
        // Clicking it again would only refocus the same locked field — a loop.
        throw new BridgeError(
          'no_editable_focus',
          `${tool}: the focused <${(focused.tag ?? 'input').toLowerCase()}> is read-only or ` +
            'disabled, so typing goes nowhere — drive the widget its own way (click its ' +
            'picker/options, select_option, find), or fill(selector, value) if the page ' +
            'accepts a value set directly',
        );
      }
      throw new BridgeError(
        'no_editable_focus',
        `${tool}: nothing that accepts text is focused` +
          (focused.tag ? ` (focus is on <${focused.tag.toLowerCase()}>)` : '') +
          ' — click the field first, or use fill(selector, value), which focuses it for you',
      );
    }
    return reached;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    return fail();
  }
}

/** The password half on its own — what `send_keys` needs, since a keystroke is
 * meaningful with nothing editable focused (Escape, arrow navigation, a site's
 * own single-key shortcuts). */
export async function ensureNotPasswordField(
  tabId: number,
  allowPassword: boolean,
  tool: string,
  startedAt?: number,
): Promise<string> {
  return ensureFocusUsable(tabId, { allowPassword, requireTypable: false, startedAt }, tool);
}

export const keyType: Tool = async (args, ctx) => {
  const text = String(args.text ?? '');
  if (!text) throw new BridgeError('bad_args', 'key_type: text required');
  const waitSpec = parseWaitFor(args.waitFor, 'key_type');
  const observeSpec = parseObserve(args.observe, 'key_type');
  const tab = await resolveTab(args);
  await ensureAllowed(tab.url);
  await awaitSettledTab(tab, ctx?.startedAt);
  await attach(tab.id!);
  await ensureDocumentAllowed(tab.id!, ctx?.startedAt);
  const frameUrl = await ensureFocusUsable(
    tab.id!,
    { allowPassword: args.allowPassword === true, requireTypable: true, startedAt: ctx?.startedAt },
    'key_type',
  );
  const url = await ensureStillAllowed(tab.id!);
  ensureTimeLeft(ctx?.startedAt);
  await cdp(tab.id!, 'Input.insertText', { text });
  const wait = waitSpec
    ? await runEmbeddedWait(tab.id!, waitSpec, ctx?.startedAt, !!observeSpec)
    : null;
  const observed = observeSpec ? await runObserve(tab.id!, observeSpec, ctx?.startedAt) : null;
  return {
    tabId: tab.id,
    url,
    ...(frameUrl ? { frameUrl } : {}),
    data: {
      ok: true,
      length: text.length,
      ...(wait ? { wait } : {}),
      ...(observed ? { observed } : {}),
    },
  };
};

export const sendKeys: Tool = async (args, ctx) => {
  const keys = String(args.keys || '');
  if (!keys.trim()) throw new BridgeError('bad_args', 'send_keys: keys required');
  const waitSpec = parseWaitFor(args.waitFor, 'send_keys');
  const observeSpec = parseObserve(args.observe, 'send_keys');
  const tab = await resolveTab(args);
  await ensureAllowed(tab.url);
  await awaitSettledTab(tab, ctx?.startedAt);
  await attach(tab.id!);
  const allowPassword = args.allowPassword === true;
  const url = await ensureDocumentAllowed(tab.id!, ctx?.startedAt);
  const focusedUrl = await ensureNotPasswordField(
    tab.id!,
    allowPassword,
    'send_keys',
    ctx?.startedAt,
  );
  const frameUrl = await dispatchKeys(tab.id!, keys, allowPassword, ctx?.startedAt, focusedUrl);
  // `send_keys 'Enter'` IS the submit of most search/login flows, so it was the
  // one action tool guaranteed to be followed by a wait_for. Same shared engine
  // as click/fill; a failure inside the wait stays non-fatal, so the keystrokes
  // the page already received are never retracted by a bad selector.
  const wait = waitSpec
    ? await runEmbeddedWait(tab.id!, waitSpec, ctx?.startedAt, !!observeSpec)
    : null;
  const observed = observeSpec ? await runObserve(tab.id!, observeSpec, ctx?.startedAt) : null;
  return {
    tabId: tab.id,
    url,
    ...(frameUrl ? { frameUrl } : {}),
    data: { ok: true, ...(wait ? { wait } : {}), ...(observed ? { observed } : {}) },
  };
};
