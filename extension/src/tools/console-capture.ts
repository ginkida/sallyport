/** Per-tab capture of page console errors/warnings + uncaught exceptions.
 *
 * Closes a real perception gap: a click can succeed, a snapshot can succeed,
 * yet the page silently threw a JS error and is wedged — with zero signal.
 * `console_tail` (console.ts) reads this buffer so an agent can SEE that the
 * SPA's submit handler threw instead of looping a form that will never advance.
 *
 * Security shape — this is the FIRST `chrome.debugger.onEvent` surface in the
 * codebase, so it is deliberately conservative:
 *  - OPT-IN: capture only runs when the popup setting `captureConsole` is on
 *    (default off); `ensureConsoleCapture` is called from `attach()` ONLY then,
 *    so the unconditional attach hot-path never widens the CDP footprint (#4 is
 *    honoured — pure event SUBSCRIPTION, no `Runtime.evaluate`, no interpolation);
 *  - BOUNDED: a per-tab ring of ≤50 entries × ≤1024-char text (#6 fine);
 *  - PER-TAB + CLEARED on `tabs.onRemoved`/`debugger.onDetach` (#7 untouched —
 *    no refs);
 *  - ORIGIN-TAGGED: Chrome names the execution context that logged the entry.
 *    Script URLs (including sourceURL) are page-controlled. Unknown contexts
 *    are dropped and `console_tail` filters reads to the allowlist (#3).
 *
 * The pure helpers (origin extraction, entry shaping, ring trim, origin filter)
 * are `chrome.*`-free so vitest drives them directly; the thin event wiring is
 * covered on the wire by the e2e harness — the same split the rest of the
 * tools use.
 */

import { BridgeError } from './errors.js';
import { wellFormedCut } from './text.js';

export type ConsoleLevel = 'error' | 'warning';

export interface ConsoleEntry {
  ts: number;
  level: ConsoleLevel;
  text: string;
  /** Origin of the execution context that produced the entry. */
  origin: string | null;
}

export const CONSOLE_MAX_ENTRIES = 50;
export const CONSOLE_MAX_TEXT = 1024;
const DEFAULT_CONSOLE_LIMIT = 50;

// Which `Runtime.consoleAPICalled` types we keep. console.log/info/debug are
// noise for failure diagnosis; we want the error-shaped ones (assert maps to
// error). Uncaught exceptions arrive as a separate event and are always kept.
const KEPT_CONSOLE_TYPES = new Set(['error', 'warning', 'assert']);

/** Normalise a browser-supplied origin or frame URL. Returns null on anything that
 * isn't a real http(s)/extension origin (empty, malformed, or an opaque
 * `null`-origin scheme like data:/about:) — callers treat null as "unknown"
 * and drop it. Pure. */
export function originFromStackUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  try {
    const o = new URL(url).origin;
    return o && o !== 'null' ? o : null;
  } catch {
    return null;
  }
}

interface RemoteObjectLike {
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  type?: string;
}

export interface ConsoleEventParams {
  type?: string;
  timestamp?: number;
  args?: RemoteObjectLike[];
  context?: { id: number; origin: string };
  executionContextId?: number;
  exceptionDetails?: {
    text?: string;
    executionContextId?: number;
    exception?: { description?: string };
  };
}

function clip(s: string): string {
  return wellFormedCut(s, CONSOLE_MAX_TEXT).text;
}

/** A console arg (CDP RemoteObject) → a flat display string. No nested
 * traversal: we only want a readable line, never to pull structured page data
 * out of the object graph. Pure. */
function remoteObjectToText(arg: RemoteObjectLike): string {
  if (arg.value !== undefined && arg.value !== null) return String(arg.value);
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  if (typeof arg.description === 'string') return arg.description;
  return arg.type ?? '';
}

/** Map a CDP debugger event to a ConsoleEntry, or null when it is not one we
 * keep (e.g. a console.log). Pure, so the level selection / text capping /
 * origin extraction are unit-testable without chrome. */
export function shapeConsoleEntry(
  method: string,
  params: ConsoleEventParams,
  ts: number,
  origins: ReadonlyMap<number, string>,
): ConsoleEntry | null {
  const id =
    method === 'Runtime.exceptionThrown'
      ? params.exceptionDetails?.executionContextId
      : params.executionContextId;
  const origin = id === undefined ? undefined : origins.get(id);
  if (!origin) return null;
  if (method === 'Runtime.exceptionThrown') {
    const det = params.exceptionDetails ?? {};
    const text = clip(String(det.exception?.description ?? det.text ?? 'uncaught exception'));
    return { ts, level: 'error', text, origin };
  }
  if (method === 'Runtime.consoleAPICalled') {
    const type = params.type;
    if (typeof type !== 'string' || !KEPT_CONSOLE_TYPES.has(type)) return null;
    const level: ConsoleLevel = type === 'warning' ? 'warning' : 'error';
    const args = Array.isArray(params.args) ? params.args : [];
    const text = clip(args.map(remoteObjectToText).join(' ').trim());
    return { ts, level, text, origin };
  }
  return null;
}

/** Append to a ring buffer, evicting the oldest beyond `max`. Pure. */
export function pushCapped<T>(buf: T[], entry: T, max: number): T[] {
  buf.push(entry);
  while (buf.length > max) buf.shift();
  return buf;
}

/** Keep only entries from an allowed origin. Fail-closed: an entry whose origin
 * is null (couldn't be determined) is DROPPED, never returned. Generic over any
 * entry shape that carries an `origin` — shared by every capture module
 * (console/network/dialog) rather than forked per module. Pure (the allowlist
 * check is injected). */
export function filterByAllowedOrigins<T extends { origin: string | null }>(
  entries: T[],
  isAllowed: (origin: string) => boolean,
): T[] {
  return entries.filter((e) => e.origin !== null && isAllowed(e.origin));
}

/** Parse `console_tail`'s `limit` (default 50, capped at the ring size). Pure. */
export function parseConsoleLimit(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_CONSOLE_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new BridgeError('bad_args', 'console_tail: limit must be a positive integer');
  }
  return Math.min(n, CONSOLE_MAX_ENTRIES);
}

// --- chrome-bound state + wiring -------------------------------------------

const buffers = new Map<number, ConsoleEntry[]>();
// Context ids are local to the debugger session. A fresh map per attachment
// also keeps a late enable failure from clearing a newer capture.
const enabledTabs = new Map<number, { since: number; origins: Map<number, string> }>();
// Tabs whose CURRENT attachment has already been revoked by
// releaseConsoleCapture — once per attachment, not once per call. Forgotten in
// clearConsole (detach, tab close), so a new attachment, or this one after a
// worker restart, is revoked again.
const revokedTabs = new Set<number>();
// attach() checks persisted settings before enabling. This additional latch
// rejects an attach already in progress when the setting is switched off.
let captureAllowed = true;

export function setConsoleCaptureAllowed(allowed: boolean): void {
  captureAllowed = allowed;
  if (!allowed) {
    for (const tabId of [...enabledTabs.keys()]) void releaseConsoleCapture(tabId);
  }
}

// Only a tab with an ACTIVE capture records events. That is what makes
// clear-then-ignore (opt-out, detach, tab close) mean what it says. The cost
// is a known narrow window: an MV3 worker restart drops `enabledTabs` while
// the debugger session — and Runtime.enable — survive it, so events arriving
// before the next tool call re-runs ensureConsoleCapture are discarded. Not
// re-seeded from chrome.debugger.getTargets on wake on purpose: `attached`
// there is true for DevTools too, and a tab we then believed enabled would
// never get its Runtime.enable. "Capture starts at first attach" therefore
// means first attach per worker lifetime.
function onDebuggerEvent(
  source: chrome.debugger.DebuggerSession,
  method: string,
  params?: unknown,
): void {
  // Only the root session is Runtime-enabled here. A temporary child session
  // can reuse the same numeric ids.
  if (source.tabId === undefined || source.sessionId !== undefined) return;
  const capture = enabledTabs.get(source.tabId);
  if (!capture) return;
  const { origins, since } = capture;
  const p = (params ?? {}) as ConsoleEventParams;
  if (method === 'Runtime.executionContextCreated') {
    const ctx = p.context;
    if (ctx && Number.isInteger(ctx.id)) {
      const origin = originFromStackUrl(ctx.origin);
      if (origin) origins.set(ctx.id, origin);
      else origins.delete(ctx.id);
    }
    return;
  }
  if (method === 'Runtime.executionContextDestroyed' && p.executionContextId !== undefined) {
    origins.delete(p.executionContextId);
    return;
  }
  if (method === 'Runtime.executionContextsCleared') {
    origins.clear();
    return;
  }
  if (method !== 'Runtime.consoleAPICalled' && method !== 'Runtime.exceptionThrown') return;
  // Runtime.enable replays Chrome's history, including on a worker restart.
  // CDP timestamps are milliseconds since the epoch, including fractions.
  const ts = p.timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
  // A clock corrected backwards must not silence the capture.
  if (ts < since && Date.now() >= since) return;
  const entry = shapeConsoleEntry(method, p, ts, origins);
  if (!entry) return;
  const buf = buffers.get(source.tabId) ?? [];
  pushCapped(buf, entry, CONSOLE_MAX_ENTRIES);
  buffers.set(source.tabId, buf);
}

// Registered once. Guarded so importing this module in vitest (no chrome) just
// loads the pure helpers without demanding the API.
if (typeof chrome !== 'undefined' && chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener(onDebuggerEvent);
}

/** Idempotently turn on console capture for a tab. Issues `Runtime.enable`
 * (which makes the consoleAPICalled / exceptionThrown events fire) at most once
 * per tab. Called from `attach()` ONLY when the captureConsole setting is on.
 * Uses `chrome.debugger.sendCommand` directly to avoid an import cycle with
 * cdp.ts. Best-effort: a failure drops the flag so a later attach retries and
 * never breaks the tool call. `since` is when the attach began: a new page can
 * log while the attach is still being set up. */
export async function ensureConsoleCapture(tabId: number, since = Date.now()): Promise<void> {
  if (!captureAllowed || enabledTabs.has(tabId)) return;
  const generation = { since, origins: new Map<number, string>() };
  enabledTabs.set(tabId, generation);
  revokedTabs.delete(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  } catch {
    if (enabledTabs.get(tabId) === generation) clearConsole(tabId);
  }
}

/** Turn console capture OFF on a tab now: drop its buffer synchronously, then
 * release the session's 'console' object group and send `Runtime.disable`, both
 * best-effort and dispatched back to back before anything is awaited (so they
 * follow any `Runtime.enable` already on the pipe). The order matters:
 * `Runtime.disable` alone frees nothing — V8 keeps every argument logged since
 * the enable in that group, unbounded, until it is released — while the release
 * alone leaves the per-message event stream and the main-world contexts that
 * `Runtime.enable` forces into every frame. NEVER `Runtime.discardConsoleEntries`:
 * it wipes the page's shared console store, i.e. the human's own DevTools
 * console too. No tool uses Runtime events or the 'console' group, so this is
 * safe beside a call in flight. Called for every capturing tab when the popup
 * setting is unchecked, and from `attach()`'s off path once per attachment
 * (after a worker restart nothing records whether the surviving session still
 * has Runtime enabled). Never throws. */
export async function releaseConsoleCapture(tabId: number): Promise<void> {
  if (revokedTabs.has(tabId) && !enabledTabs.has(tabId)) return;
  clearConsole(tabId);
  revokedTabs.add(tabId);
  const send = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    try {
      return Promise.resolve(chrome.debugger.sendCommand({ tabId }, method, params));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  // Both on the pipe before either answer is awaited.
  await Promise.allSettled([
    send('Runtime.releaseObjectGroup', { objectGroup: 'console' }),
    send('Runtime.disable'),
  ]);
}

/** Is console capture active on this tab in this worker's lifetime? The idle
 * hygiene flush (cdp.ts) asks, because `Runtime.enable` makes V8 retain every
 * logged argument in the session's 'console' object group, unbounded, until
 * that group is released. */
export function isConsoleCaptureActive(tabId: number): boolean {
  return enabledTabs.has(tabId);
}

/** Drop a tab's buffer + enabled flag — wired into tabs.onRemoved /
 * debugger.onDetach (cdp.ts) so capture state never outlives the tab. */
export function clearConsole(tabId: number): void {
  buffers.delete(tabId);
  enabledTabs.delete(tabId);
  revokedTabs.delete(tabId);
}

/** Snapshot a tab's captured entries (a copy, oldest→newest). */
export function readConsole(tabId: number): ConsoleEntry[] {
  return [...(buffers.get(tabId) ?? [])];
}
