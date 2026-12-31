/** Shared waiting machinery.
 *
 * `wait_for` (the standalone tool in wait.ts) and the embedded `waitFor`
 * parameter on action tools (navigate/click/mouse_click/fill) poll the same
 * conditions: a selector/@eN being present-and-visible, and/or the page's
 * visible text containing a substring — optionally inverted (`absent`).
 * Living here keeps the two from drifting apart and breaks the would-be
 * import cycle dom.ts ↔ wait.ts (this module imports neither).
 */

import {
  attach,
  cdp,
  looksLikeLostContextError,
  looksLikeMissingNodeError,
  looksLikeSelectorSyntaxError,
} from './cdp.js';
import {
  BridgeError,
  invalidSelectorError,
  navigatedRefError,
  staleRefError,
  unverifiedRefError,
} from './errors.js';
import { ensureAllowed, ensureStillAllowed, stillAllowed } from './gates.js';
import { getRef, isRef } from './refs.js';
import { mainFrameLoaderId, mintLoaderId, refDocumentState } from './resolve.js';
import { getTabOrGone } from './tab-resolve.js';
import {
  attachDeadlineMs,
  budgetLeft,
  OBSERVE_RESERVE_MS,
  PROBE_GRACE_MS,
  raceDeadline,
} from './budget.js';
import { CREATE_QUIESCENCE_PROBE, OBSERVE_ELEMENT_FN } from './quiescence.js';

const POLL_MS = 250;
const DEFAULT_TIMEOUT_MS = 10_000;
// Capped well under the daemon's 60 s request timeout so a wait can never
// turn into an opaque wire timeout. An embedded wait after a slow action is
// clamped further, to what the call has left (budget.ts, budgetWaitSpec).
const MAX_TIMEOUT_MS = 30_000;

// A present condition usually comes true right after the action it follows, so
// its wait takes ONE extra tick inside the first POLL_MS (0, 100, 250, 500, …)
// and is back on the ordinary grid from there. An absent-wait stays on the grid
// throughout: right after a click the spinner may not be up yet, and looking
// harder in that instant only makes a premature "gone" likelier.
const DENSE_STEPS_MS = [100, POLL_MS - 100];

/** The pause before the next tick. `probeMs` is what the last whole-page read
 * took: a page slow to answer is not asked again sooner than that, so the extra
 * ticks cannot pile onto a page that is busy rendering. Pure. */
export function nextPollDelay(tick: number, absent: boolean, probeMs: number): number {
  const step = absent ? POLL_MS : (DENSE_STEPS_MS[tick] ?? POLL_MS);
  return Math.max(step, Math.min(POLL_MS, probeMs));
}

export const MAX_WAIT_TEXTS = 10;
export const MIN_QUIET_MS = 250;
export const MAX_QUIET_MS = 10_000;

export type WaitSpec = {
  selector: string | null;
  /** An array is ANY-OF: present when at least one is on the page, and (under
   * `absent`) gone only when none is. */
  text: string | string[] | null;
  timeoutMs: number;
  absent: boolean;
  /** Give up once the DOM has been still this long with the condition false;
   * with no selector/text, stillness IS the condition. */
  quietMs?: number;
};

// Why a wait ended unsatisfied — present only on the not-found path, so the
// agent can branch instead of collapsing very different situations into
// one identical {found:false}: 'timeout' (the condition was simply not true
// yet — retrying longer may help), 'bad_ref' (a stale @eN after a re-render —
// re-snapshot), 'invalid_selector' (a malformed CSS selector the agent itself
// typed — a PERMANENT error, retrying never helps), 'domain_not_allowed' (the
// page navigated off the allowlist WHILE waiting — the wait stopped rather than
// keep reading it, and the answer is about where the tab went, not about the
// condition), 'quiet' (`quietMs` was given and the page stopped changing with the
// condition still false — waiting longer is unlikely to help), 'error'
// (anything else).
export type WaitReason =
  | 'invalid_selector'
  | 'bad_ref'
  | 'timeout'
  | 'quiet'
  | 'domain_not_allowed'
  | 'not_loaded'
  | 'error';

export type WaitOutcome = {
  found: boolean;
  elapsedMs: number;
  timeoutMs?: number;
  error?: string;
  reason?: WaitReason;
  /** Which of an ANY-OF `text` array was found (the array form only). */
  matchedText?: string;
  /** The wait got less than the timeoutMs asked for: the action before it
   * (a slow page load) had spent that much of the call's budget. */
  budgetLimited?: true;
};

/** Clamp an embedded wait to what the call has left (budget.ts), minus the
 * observe reserve when an observation follows it. Pure. */
export function budgetWaitSpec(
  spec: WaitSpec,
  startedAt: number | undefined,
  now: number,
  observing = false,
): { spec: WaitSpec; limited: boolean } {
  const left = budgetLeft(startedAt, now, observing ? OBSERVE_RESERVE_MS : 0);
  if (spec.timeoutMs <= left) return { spec, limited: false };
  return { spec: { ...spec, timeoutMs: left }, limited: true };
}

/** Classify a thrown wait error into a stable WaitReason. The embedded waitFor
 * FOLDS errors into the outcome (the action it followed already succeeded, so a
 * wait blow-up must stay non-fatal) — without this, a typo'd CSS selector
 * (permanent) and a not-yet-present element (retryable) both surfaced as the
 * same {found:false}. Pure, so the mapping is unit-testable without chrome.
 *
 * selectorVisibility throws BridgeError('bad_ref') on a stale @eN and
 * invalidSelectorError on malformed CSS; other CDP rejections that mention the
 * selector / query (text waits, older paths) still read as invalid_selector.
 * Conservative: only a clear selector-query rejection becomes 'invalid_selector',
 * everything unrecognised stays the generic 'error'. */
export function classifyWaitError(e: unknown): Exclude<WaitReason, 'timeout' | 'quiet'> {
  if (e instanceof BridgeError && e.code === 'bad_ref') return 'bad_ref';
  // The page left the allowlist mid-wait. Folded like any other wait failure
  // (the action it followed still happened), but named — "the tab is somewhere
  // it should not be" is a different instruction to the agent than "not yet".
  if (e instanceof BridgeError && e.code === 'domain_not_allowed') return 'domain_not_allowed';
  if (looksLikeSelectorSyntaxError(e)) return 'invalid_selector';
  return 'error';
}

export function parseTimeoutMs(raw: unknown, tool: string): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const t = Number(raw);
  if (!Number.isFinite(t) || t < 0) {
    throw new BridgeError('bad_args', `${tool}: timeoutMs must be a non-negative number`);
  }
  return Math.min(t, MAX_TIMEOUT_MS);
}

/** `text`: a string, or an ANY-OF array of 1..MAX_WAIT_TEXTS non-empty strings.
 * An empty or absent string means "no text condition"; a malformed ARRAY is
 * refused — dropping a bad entry would quietly wait for something else. */
function parseWaitText(raw: unknown, tool: string): string | string[] | null {
  if (typeof raw === 'string') return raw === '' ? null : raw;
  if (!Array.isArray(raw)) return null;
  if (
    raw.length < 1 ||
    raw.length > MAX_WAIT_TEXTS ||
    !raw.every((t) => typeof t === 'string' && t !== '')
  ) {
    throw new BridgeError(
      'bad_args',
      `${tool}: text as an array must hold 1..${MAX_WAIT_TEXTS} non-empty strings (any of them)`,
    );
  }
  return [...(raw as string[])];
}

function parseQuietMs(raw: unknown, tool: string): number | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < MIN_QUIET_MS ||
    raw > MAX_QUIET_MS
  ) {
    throw new BridgeError(
      'bad_args',
      `${tool}: quietMs must be an integer ${MIN_QUIET_MS}..${MAX_QUIET_MS}`,
    );
  }
  return raw;
}

/** What to wait for, parsed once for the embedded `waitFor` and the standalone
 * `wait_for` so the two cannot drift. `missing` is the message for a wait that
 * names nothing to wait for. Pure. */
export function parseWaitSpec(o: Record<string, unknown>, tool: string, missing: string): WaitSpec {
  const selector = typeof o.selector === 'string' && o.selector !== '' ? o.selector : null;
  const text = parseWaitText(o.text, tool);
  const quietMs = parseQuietMs(o.quietMs, tool);
  const absent = o.absent === true;
  let timeoutMs = parseTimeoutMs(o.timeoutMs, tool);
  if (selector === null && text === null) {
    // A condition that was given but is empty is not "no condition": with
    // quietMs it would report success for something that was never checked.
    const given = [o.selector, o.text].some((v) => v !== undefined && v !== null);
    if (quietMs === undefined || given) throw new BridgeError('bad_args', missing);
    if (absent) {
      throw new BridgeError(
        'bad_args',
        `${tool}: absent needs a selector and/or text — quietMs alone waits for the page to go quiet`,
      );
    }
    // Same rule as settle: a window that cannot fit its timeout would call a
    // static page busy. Given explicitly it is the caller's contradiction;
    // defaulted, it is ours to fix.
    const need = minSettleTimeoutMs(quietMs);
    if (timeoutMs < need) {
      if (o.timeoutMs !== undefined) {
        throw new BridgeError(
          'bad_args',
          `${tool}: timeoutMs ${timeoutMs} cannot fit a ${quietMs} ms quiet window — ` +
            `use timeoutMs >= ${need} or a smaller quietMs`,
        );
      }
      timeoutMs = need;
    }
  }
  return { selector, text, timeoutMs, absent, ...(quietMs === undefined ? {} : { quietMs }) };
}

/** Parse the embedded `waitFor` argument of action tools. Returns null when
 * absent; throws `bad_args` on a malformed shape so typos fail loudly
 * instead of silently skipping the wait. */
export function parseWaitFor(raw: unknown, tool: string): WaitSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeError(
      'bad_args',
      `${tool}: waitFor must be an object {selector?, text?, timeoutMs?, absent?, quietMs?}`,
    );
  }
  return parseWaitSpec(
    raw as Record<string, unknown>,
    tool,
    `${tool}: waitFor needs selector and/or text (or quietMs)`,
  );
}

/** `unknown` = no trustworthy reading this tick (the probe threw in the page,
 * returned nonsense, a navigation took its document away, or an `@eN`'s
 * document could not be confirmed — `resolve.ts:refDocumentState`). A present-wait
 * keeps waiting on it, and so must an absent-wait: absence was not shown.
 * `navigated` = an `@eN` from a document the tab no longer shows: its node is
 * gone for an absent-wait, and a `bad_ref` for a present one — whatever its old
 * id resolves to now is a node of the NEW page (refs.ts `loaderId`). */
export type SelectorVisibility = 'visible' | 'hidden' | 'unknown' | 'destroyed' | 'navigated';

/** Page-side half of a CSS-selector wait, over EVERY match: is any of them laid
 * out? Only `{visible, total}` leaves the page — no node, text or attribute.
 * Scanning in the page is what makes "every match" affordable: the CDP route
 * (`DOM.querySelectorAll`) pushes every match's path to the frontend, i.e. most
 * of a large document at 4 Hz for a selector like `a`. Self-contained: it is
 * serialised as SELECTOR_VISIBILITY_FN and called on the document with the
 * selector as a STRUCTURED argument, never interpolated — the trust shape of
 * get_state's ELEMENT_STATE_FN, so no allowEvaluate. A rect with area is the
 * same test `DOM.getBoxModel` answered for one node: display:none, detached and
 * zero-size all read as not visible. */
export function anyMatchVisible(
  root: { querySelectorAll: (s: string) => ArrayLike<{ getBoundingClientRect: () => DOMRect }> },
  selector: string,
): { visible: boolean; total: number } | { invalid: true } {
  let list;
  try {
    list = root.querySelectorAll(selector);
  } catch (e) {
    // Only a SYNTAX error is the caller's selector; anything else (a page that
    // wrapped or broke querySelectorAll) rethrows and reads as no reading. The
    // browser throws a DOMException NAMED SyntaxError, not a SyntaxError.
    if (e && (e as { name?: unknown }).name === 'SyntaxError') return { invalid: true };
    throw e;
  }
  for (let i = 0; i < list.length; i++) {
    const r = list[i].getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { visible: true, total: list.length };
  }
  return { visible: false, total: list.length };
}

export const SELECTOR_VISIBILITY_FN =
  'function(selector) { return (' + anyMatchVisible.toString() + ')(this, selector); }';

const WAIT_GROUP = 'sallyport-wait';
/** The load-time watcher's handles live apart from WAIT_GROUP: one it abandoned
 * is released only when a busy renderer finally answers, possibly while the
 * embedded wait after it is using its own. */
const LOAD_WAIT_GROUP = 'sallyport-load-wait';

/** A wait's line to the page. Probes are RENDERER-answered, so a page frozen on
 * an alert() or a busy loop leaves one pending for good; the wait stops waiting
 * for it (`raceDeadline`), which does not cancel it. `closed` is set at that
 * moment, and from then on a late answer can send nothing more. */
type Channel = { tabId: number; group: string; closed: boolean; used?: true };

/** The page did not answer a probe inside the wait's own time. */
class ProbeTimeout extends Error {}

function send<T>(ch: Channel, method: string, params: Record<string, unknown>): Promise<T> {
  if (ch.closed) return Promise.reject(new ProbeTimeout());
  ch.used = true;
  return cdp<T>(ch.tabId, method, params);
}

/** Renderer-answered clean-up is waited for only this long, and not at all once
 * the page has proved it does not answer. It is sent either way. */
const CLEANUP_DEADLINE_MS = 1_000;

async function boundedCleanup(work: Promise<unknown>, hung: boolean): Promise<void> {
  // A closed tab or detached debugger has already released its objects.
  const quiet = work.catch(() => {});
  if (hung) return;
  await raceDeadline(quiet, CLEANUP_DEADLINE_MS, () => new ProbeTimeout()).catch(() => {});
}

/** `attach()`, bounded. Beyond the attachment itself it re-asserts keep-awake
 * and the capture settings, and those commands are RENDERER-answered: on a page
 * frozen by an alert() they never return, and a wait — or the very navigate
 * meant to get the tab out of there — used to hang on them before its own
 * bounds applied. Past the deadline the caller goes on; a refused attach still
 * throws. */
export async function attachBounded(tabId: number, startedAt?: number): Promise<void> {
  try {
    await raceDeadline(
      attach(tabId),
      attachDeadlineMs(startedAt, Date.now()),
      () => new ProbeTimeout(),
    );
  } catch (e) {
    if (!(e instanceof ProbeTimeout)) throw e;
  }
}

async function nodeVisibility(
  ch: Channel,
  params: Record<string, unknown>,
): Promise<SelectorVisibility> {
  try {
    const box = await send<{ model?: { width: number; height: number } }>(
      ch,
      'DOM.getBoxModel',
      params,
    );
    return box.model && box.model.width > 0 && box.model.height > 0 ? 'visible' : 'hidden';
  } catch (e) {
    // "Could not compute box model" (display:none, detached-but-alive) is
    // hidden — keep waiting. A node the page DESTROYED is not going to come
    // back, and `ensureRefStillExists` only checked once, before the loop.
    return looksLikeMissingNodeError(e) ? 'destroyed' : 'hidden';
  }
}

/** Is the selector / @eN ref present AND laid out?
 *
 * A CSS selector is judged over EVERY match, not the first: with one `.spinner`
 * per widget hidden by a class as each finishes, the first match going
 * `display:none` used to answer "gone" while the rest still spun — a false
 * success — and a hidden mobile copy ahead of the visible desktop one made a
 * present-wait time out. A malformed selector fails at once as `bad_args`
 * (named `invalid_selector` in an embedded wait), never a silent timeout.
 *
 * An `@eN` names one node, and is checked browser-side (`DOM.getBoxModel`). */
async function selectorVisibility(ch: Channel, selector: string): Promise<SelectorVisibility> {
  const { tabId } = ch;
  if (isRef(selector)) {
    const r = getRef(tabId, selector);
    if (!r) {
      throw new BridgeError(
        'bad_ref',
        `wait: unknown ref "${selector}" for tab ${tabId} — run snapshot first`,
      );
    }
    const v = await nodeVisibility(ch, { backendNodeId: r.backendDOMNodeId });
    if (v === 'destroyed') return v;
    // AFTER the box-model read (it may have reached the new document), and on
    // EVERY tick: the page can navigate at any point of a 30 s wait. A ref whose
    // document cannot be confirmed (no stamp, no answer in time) is an UNREAD
    // tick, not a navigated one: "navigated" counts as gone under `absent`, and
    // a still-visible node must never be reported gone because we could not tell.
    const doc = await refDocumentState(tabId, r.loaderId);
    if (doc === 'unknown') return 'unknown';
    return doc === 'current' ? v : 'navigated';
  }
  let v: unknown;
  try {
    const doc = await send<{ result?: { objectId?: string }; exceptionDetails?: unknown }>(
      ch,
      'Runtime.evaluate',
      { expression: 'document', objectGroup: ch.group },
    );
    if (doc.exceptionDetails || !doc.result?.objectId) return 'unknown';
    const out = await send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      ch,
      'Runtime.callFunctionOn',
      {
        objectId: doc.result.objectId,
        functionDeclaration: SELECTOR_VISIBILITY_FN,
        arguments: [{ value: selector }],
        returnByValue: true,
      },
    );
    v = out.exceptionDetails ? undefined : out.result?.value;
  } catch (e) {
    // A navigation between the two calls: the next tick reads the new page.
    if (looksLikeLostContextError(e)) return 'unknown';
    throw e;
  }
  // Classified OUTSIDE the catch: the message carries the agent's selector,
  // which must not be able to pass itself off as a lost context.
  if (v && typeof v === 'object' && (v as { invalid?: unknown }).invalid === true) {
    throw invalidSelectorError('wait', selector);
  }
  if (v && typeof v === 'object' && typeof (v as { visible?: unknown }).visible === 'boolean') {
    return (v as { visible: boolean }).visible ? 'visible' : 'hidden';
  }
  return 'unknown';
}

/** Page-side half of a text wait: the body's RENDERED text. `innerText` only —
 * READ_TEXT_FN's `textContent` fallback is right for read_text (a page with no
 * layout still has words to read) and wrong here: before hydration a SPA's
 * body is an empty root plus inline `<script>` state, and "wait for text
 * 'Dashboard'" matched the JSON in that script before anything rendered.
 * Fixed literal, no argument; only the string comes back. */
// And '' for a body that is not RENDERED: per spec innerText of a
// display:none element (an anti-FOUC `<body hidden>` until hydration) IS its
// textContent, script source included. A display:contents body has no boxes of
// its own but its children render, so it still reads.
export const VISIBLE_TEXT_FN =
  'function() {' +
  " if (typeof this.getClientRects === 'function' && this.getClientRects().length === 0) {" +
  '   var w = this.ownerDocument && this.ownerDocument.defaultView;' +
  "   if (!w || w.getComputedStyle(this).display !== 'contents') return '';" +
  ' }' +
  " return this.innerText || ''; }";

/** Which of `texts` does the page's visible text contain (the first, in the
 * order given; `false` = none)? One page read answers for all of them. `null` =
 * no reading this tick (a navigation took the document between the two calls):
 * neither present nor, under `absent`, gone. Re-resolves <body> on every poll —
 * SPAs replace it. */
async function textPresent(ch: Channel, texts: string[]): Promise<string | false | null> {
  try {
    const body = await send<{ result?: { objectId?: string }; exceptionDetails?: unknown }>(
      ch,
      'Runtime.evaluate',
      { expression: 'document.body', objectGroup: ch.group },
    );
    if (body.exceptionDetails) return null;
    if (!body.result?.objectId) return false; // no body yet: no text on the page
    const out = await send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      ch,
      'Runtime.callFunctionOn',
      { objectId: body.result.objectId, functionDeclaration: VISIBLE_TEXT_FN, returnByValue: true },
    );
    const value = out.exceptionDetails ? undefined : out.result?.value;
    if (typeof value !== 'string') return null;
    return texts.find((t) => value.includes(t)) ?? false;
  } catch (e) {
    if (looksLikeLostContextError(e)) return null;
    throw e;
  }
}

/** Is the node behind a `@eN` still in the document?
 *
 * `selectorVisibility` cannot tell "destroyed" from "laid out with no box": both
 * end in the `catch { return false }` that means keep waiting. For a node the
 * page has DESTROYED that is a lie the agent pays for twice — the wait burns its
 * whole budget (up to the 30 s cap) and then reports `reason:'timeout'`, whose
 * documented meaning is "retrying longer may help". One `DOM.describeNode`
 * before the loop settles it: a detached-but-alive node still describes fine, so
 * a genuine wait-for-it-to-render is untouched.
 *
 * Fail-OPEN on anything else: an unrecognised rejection falls through to the
 * poll loop exactly as before, rather than being relabelled a stale ref. */
async function ensureRefStillExists(ch: Channel, ref: string): Promise<void> {
  const { tabId } = ch;
  const r = getRef(tabId, ref);
  if (!r) {
    throw new BridgeError(
      'bad_ref',
      `wait: unknown ref "${ref}" for tab ${tabId} — run snapshot first`,
    );
  }
  // A ref minted with NO document stamp can never be confirmed on any tick, so a
  // present-wait on it would run out the whole budget and answer `timeout` —
  // the one reason that means "retrying longer may help". That is a permanent
  // property of the ref, not of the page: refuse it now, like an action would.
  // (An `absent` wait never comes here; it still ends when the node is gone.)
  if (r.loaderId === null) throw unverifiedRefError('wait', ref);
  try {
    await send(ch, 'DOM.describeNode', { backendNodeId: r.backendDOMNodeId });
  } catch (e) {
    if (looksLikeMissingNodeError(e)) throw staleRefError('wait', ref);
    return; // fail-open, as above: the loop's own per-tick check still runs
  }
  // Only a PROVEN other document fails here; `unknown` falls through to the
  // loop like any other unclassified answer (fail-open, as above) — the loop's
  // own per-tick check reads it as an unread tick.
  if ((await refDocumentState(tabId, r.loaderId)) === 'navigated') {
    throw navigatedRefError('wait', ref);
  }
}

/** One tick's verdict on the condition. `null` = no trustworthy reading: not
 * present, not gone, and no ground for giving up either. */
type Reading = { holds: boolean | null; matchedText?: string };

async function readCondition(ch: Channel, spec: WaitSpec): Promise<Reading> {
  const texts = spec.text === null ? null : typeof spec.text === 'string' ? [spec.text] : spec.text;
  const sel = spec.selector === null ? null : await selectorVisibility(ch, spec.selector);
  if (spec.absent) {
    // Gone-condition: selector invisible/detached AND no text on page. An
    // unreadable tick (`unknown`, text `null`) is never proof of absence.
    if (sel === 'visible') return { holds: false };
    if (sel === 'unknown') return { holds: null };
    if (texts === null) return { holds: true };
    const text = await textPresent(ch, texts);
    return { holds: text === null ? null : text === false };
  }
  if (sel === 'destroyed') throw staleRefError('wait', spec.selector!);
  if (sel === 'navigated') throw navigatedRefError('wait', spec.selector!);
  // Short-circuit: skip the text probe while the selector is failing.
  if (sel === 'hidden') return { holds: false };
  if (sel === 'unknown') return { holds: null };
  if (texts === null) return { holds: true };
  const text = await textPresent(ch, texts);
  if (text === null || text === false) return { holds: text };
  return { holds: true, ...(Array.isArray(spec.text) ? { matchedText: text } : {}) };
}

/** Poll until the spec holds (AND across given conditions; `absent` inverts
 * both). A timeout is NOT an error: returns {found:false, elapsedMs} so the
 * caller decides what to do next.
 *
 * `seen.url` is set to the url of the page each tick actually read (the
 * re-gate's answer), so a caller can report where the wait ENDED, not where
 * it began.
 *
 * A page that never answers a probe costs the wait its own timeout (plus
 * PROBE_GRACE_MS), not the whole call. */
export async function pollFor(
  tabId: number,
  spec: WaitSpec,
  seen?: { url?: string },
): Promise<WaitOutcome> {
  const usesHandles = spec.text !== null || (spec.selector !== null && !isRef(spec.selector));
  const ch: Channel = { tabId, group: WAIT_GROUP, closed: false };
  const watch = spec.quietMs === undefined ? null : quiescenceWatch(tabId);
  const start = Date.now();
  try {
    return await pollLoop(ch, spec, start, watch, seen);
  } catch (e) {
    if (!(e instanceof ProbeTimeout)) throw e;
    ch.closed = true;
    const elapsedMs = Date.now() - start;
    return { found: false, elapsedMs, timeoutMs: spec.timeoutMs, reason: 'timeout' };
  } finally {
    const hung = ch.closed;
    ch.closed = true;
    if (watch) await watch.dispose(hung);
    // One `document`/`body` handle per tick, all in this group.
    if (usesHandles) {
      await boundedCleanup(
        cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: WAIT_GROUP }),
        hung,
      );
    }
  }
}

async function pollLoop(
  ch: Channel,
  spec: WaitSpec,
  start: number,
  watch: QuiescenceWatch | null,
  seen?: { url?: string },
): Promise<WaitOutcome> {
  const { tabId } = ch;
  const answered = <T>(p: Promise<T>): Promise<T> =>
    raceDeadline(
      p,
      Math.max(0, spec.timeoutMs - (Date.now() - start)) + PROBE_GRACE_MS,
      () => new ProbeTimeout(),
    );
  const quietAlone = spec.selector === null && spec.text === null;
  let quiet = INITIAL_SETTLE_STATE;
  // Only for the PRESENT condition. Under `absent:true` a destroyed node is
  // precisely what is being waited for, and the loop below already reports it
  // as found — turning it into an error there would break the tool.
  if (!spec.absent && spec.selector !== null && isRef(spec.selector)) {
    await answered(ensureRefStillExists(ch, spec.selector));
  }
  for (let tick = 0; ; tick++) {
    // Re-gate BEFORE every probe. A wait runs for up to 30 s and the page is
    // free to navigate under it — most ordinarily because the click that
    // preceded this wait followed a link off-site. One entry check must not
    // license half a minute of reading whatever the tab drifted onto
    // (invariant #3); `find` already worked this way.
    const { url, moving } = await stillAllowed(tabId);
    if (seen) seen.url = url;
    const readAt = Date.now();
    // A selector AND a text are two questions: both must be put to one page.
    const combined = spec.selector !== null && spec.text !== null && !moving;
    const asked = combined ? await answered(mintLoaderId(tabId)) : null;
    // Moving: an unread tick, and `quiet` cannot settle on it either (the tab
    // is loading, see below).
    const reading: Reading = moving
      ? { holds: null }
      : quietAlone
        ? { holds: false }
        : await answered(readCondition(ch, spec));
    const onePage =
      reading.holds !== true || !combined || (await answered(mintLoaderId(tabId))) === asked;
    // The page it moved on to may be off the allowlist: this may be the last tick.
    if (!onePage) await ensureStillAllowed(tabId);
    const { holds, matchedText }: Reading = onePage ? reading : { holds: null };
    const probeMs = Date.now() - readAt;
    if (holds === true) {
      // The page may have changed under the reading: the answer is only given
      // for a page the allowlist covers.
      const readUrl = await ensureStillAllowed(tabId);
      if (seen) seen.url = readUrl;
      return {
        found: true,
        elapsedMs: Date.now() - start,
        ...(matchedText === undefined ? {} : { matchedText }),
      };
    }
    let closesIn: number | null = null;
    if (watch) {
      // Sampled AFTER the condition: an unchanged counter then says nothing has
      // moved since before this tick's reading, so "still false" is current.
      let sig = moving ? null : await answered(watch.sample());
      const at = performance.now();
      // A tab that is loading is not a page with nothing more to render: its
      // scripts may not have run (navigate, reload), or the click before this
      // wait has started a navigation the old, perfectly still document knows
      // nothing about. The window opens only once the tab is done.
      if ((await getTabOrGone(tabId)).status === 'loading') sig = null;
      const step = advanceSettle(quiet, sig, at, spec.quietMs!);
      quiet = step.state;
      // An unread condition (`null`) is not a false one: keep going.
      if (step.settled && holds === false) {
        const elapsedMs = Date.now() - start;
        return quietAlone
          ? { found: true, elapsedMs }
          : { found: false, elapsedMs, reason: 'quiet' };
      }
      if (quiet.stableSince !== null) {
        closesIn = Math.ceil(quiet.stableSince + spec.quietMs! - performance.now());
      }
    }
    const elapsedMs = Date.now() - start;
    let delay = nextPollDelay(tick, spec.absent, probeMs);
    // A window that closes before the next tick gets its closing sample then,
    // so a static page is never called busy for a few ms of tick latency.
    if (closesIn !== null && closesIn > 0) delay = Math.min(delay, closesIn);
    if (elapsedMs + delay > spec.timeoutMs) {
      return { found: false, elapsedMs, timeoutMs: spec.timeoutMs, reason: 'timeout' };
    }
    await new Promise((r) => setTimeout(r, delay));
  }
}

// --- a condition that comes true before the page has finished loading --------

/** May a navigate/reload go on as soon as this condition holds, without the tab
 * reaching 'complete'? Only something that must be PRESENT: "gone" is trivially
 * true of a page that has not rendered yet, and quiet says nothing before the
 * scripts ran. Not an `@eN` either: it names a node of the page being left. */
export function canMatchWhileLoading(spec: WaitSpec | null): spec is WaitSpec {
  if (!spec || spec.absent) return false;
  if (spec.selector !== null && isRef(spec.selector)) return false;
  return spec.selector !== null || spec.text !== null;
}

export type LoadMatch = {
  wait: WaitOutcome;
  /** The tab had not reached 'complete' when the condition held. */
  stillLoading: boolean;
};

export type LoadWatch = {
  /** The match, or null when the watcher stopped or cannot tell. Never rejects. */
  matched: Promise<LoadMatch | null>;
  stop: () => void;
};

/** While nothing has committed a tick is one `chrome.tabs.get`. */
const UNCOMMITTED_POLL_MS = 100;

/** Watch a navigation that was just ISSUED for the moment its new document
 * satisfies `spec`. Runs beside the page-load wait and only ever shortens it.
 *
 * `leaving` is the loader id of the document being replaced, read before the
 * navigation was issued; null for a tab this call created, which has none. The
 * old document stays live while the navigation is provisional and often holds
 * the very text waited for (a nav link, "back"), so a reading counts only when:
 *  - the tab has no `pendingUrl` — the navigation is no longer provisional
 *    (this is also what tells our navigation from one the old page had started
 *    itself and committed in between);
 *  - the loader id is known and is not `leaving` — and is the SAME after the
 *    reading as before it, so the document that was checked is the one read;
 *  - the document has fired DOMContentLoaded (`documentReady`).
 *
 * Every tick re-gates the url first (#3). A page off the allowlist is not read
 * and does not end the watch: the address a redirect chain passes through says
 * nothing about where it ends, so the verdict stays where it always was, with
 * the embedded wait after 'complete'. The same goes for anything unexpected (no
 * debugger, a malformed selector, a closed tab): the watcher just retires, and
 * the ordinary path reports it.
 *
 * `elapsedMs` counts from the first tick that saw the new document, not from
 * the navigation: it is the time spent on the condition, not on the server. */
export function watchNewDocument(
  tabId: number,
  spec: WaitSpec,
  leaving: string | null,
  startedAt?: number,
): LoadWatch {
  const ch: Channel = { tabId, group: LOAD_WAIT_GROUP, closed: false };
  let wake: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, ms);
    });

  const run = async (): Promise<LoadMatch | null> => {
    let current: string | null = null; // the new document being polled …
    let since = 0; // … when it was first seen …
    let tick = 0; // … and how often it has been read
    let delay = UNCOMMITTED_POLL_MS / 2;
    for (;;) {
      await pause(delay);
      if (ch.closed) return null;
      delay = UNCOMMITTED_POLL_MS;
      const tab = await getTabOrGone(tabId);
      if (!settledOnPage(tab)) continue;
      const readAt = Date.now();
      const before = await mainFrameLoaderId(tabId, startedAt);
      if (before === null || before === leaving) continue;
      // Gated on a url read AFTER the loader id: it then belongs to that
      // document or a later one, and the loader check behind the reading rules
      // the later one out. The other way round, a redirect committing between
      // the two was read under the previous page's approval.
      if (!(await stillReadable(tabId)) || ch.closed) continue;
      if (before !== current) {
        current = before;
        since = readAt;
        tick = 0;
      }
      const reading = (await documentReady(ch)) ? await readCondition(ch, spec) : null;
      // On a page still loading, never take more of the main thread than is
      // left to it: these reads force layout.
      const spent = Date.now() - readAt;
      delay = Math.max(nextPollDelay(tick++, false, spent), spent);
      if (reading?.holds !== true || ch.closed) continue;
      if ((await mainFrameLoaderId(tabId, startedAt)) !== before) continue;
      // A page already on its way elsewhere is not where the navigation ends.
      const now = await stillReadable(tabId);
      if (!now) continue;
      const { matchedText } = reading;
      return {
        wait: {
          found: true,
          elapsedMs: Date.now() - since,
          ...(matchedText === undefined ? {} : { matchedText }),
        },
        stillLoading: now.status !== 'complete',
      };
    }
  };

  const matched = run()
    .catch(() => null)
    .finally(() => {
      ch.closed = true;
      if (!ch.used) return; // a page that loaded at once was never probed
      void boundedCleanup(
        cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: LOAD_WAIT_GROUP }),
        true,
      );
    });
  return {
    matched,
    stop: () => {
      ch.closed = true;
      clearTimeout(timer);
      wake?.();
    },
  };
}

/** Has the tab committed to a page, with no other navigation under way? */
function settledOnPage(tab: chrome.tabs.Tab): boolean {
  return !!tab.url && tab.url !== 'about:blank' && !tab.pendingUrl;
}

/** The tab as it is now, or null unless it sits on a page we may read (#3). */
async function stillReadable(tabId: number): Promise<chrome.tabs.Tab | null> {
  const tab = await getTabOrGone(tabId);
  if (!settledOnPage(tab)) return null;
  try {
    await ensureAllowed(tab.url);
  } catch (e) {
    if (e instanceof BridgeError && e.code === 'domain_not_allowed') return null;
    throw e;
  }
  return tab;
}

/** Fixed literal. DOMContentLoaded, not `readyState: 'interactive'`: that one
 * comes BEFORE the deferred and module scripts run, i.e. before a server-
 * rendered page has its handlers, and a click on such a button is a silent
 * no-op reported as success. */
export const DOCUMENT_READY_PROBE =
  "(() => { const n = performance.getEntriesByType('navigation')[0];" +
  " return n ? n.domContentLoadedEventEnd > 0 : document.readyState === 'complete'; })()";

/** Is the document parsed and its deferred scripts run? A page may shadow what
 * the probe reads; it can only hurry or delay a look at itself. */
async function documentReady(ch: Channel): Promise<boolean> {
  try {
    const r = await send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      ch,
      'Runtime.evaluate',
      { expression: DOCUMENT_READY_PROBE, objectGroup: ch.group, returnByValue: true },
    );
    return !r.exceptionDetails && r.result?.value === true;
  } catch (e) {
    if (looksLikeLostContextError(e)) return false;
    throw e;
  }
}

/** Run an embedded wait after a successful action. The action's success must
 * stay visible even when the wait itself blows up (stale ref, invalid CSS),
 * so errors are folded into the outcome instead of thrown. */
export async function runEmbeddedWait(
  tabId: number,
  requested: WaitSpec,
  startedAt?: number,
  observing = false,
): Promise<WaitOutcome> {
  const { spec, limited } = budgetWaitSpec(requested, startedAt, Date.now(), observing);
  const began = Date.now();
  let out: WaitOutcome;
  try {
    out = await pollFor(tabId, spec);
  } catch (e) {
    out = {
      found: false,
      // How long it ran before failing — a drift after 20 s of polling is not
      // a wait that ended at once.
      elapsedMs: Date.now() - began,
      error: e instanceof Error ? e.message : String(e),
      reason: classifyWaitError(e),
    };
  }
  return limited ? { ...out, budgetLimited: true } : out;
}

// --- settle: DOM quiescence -------------------------------------------------

/** The shortest timeoutMs in which a settle over `stableMs` CAN succeed: a
 * window of stableMs opened by the first sample, plus one tick for that sample
 * (and a second sample at stableMs 0). Below it a static page runs out the clock and
 * reads as "never quiesced" — a false verdict about the page. Pure. */
export function minSettleTimeoutMs(stableMs: number): number {
  // The window opens at the first sample, a tick in; settleFor waits out a
  // window that closes inside the budget, so latency needs no extra margin.
  return Math.max(stableMs, POLL_MS) + POLL_MS;
}

export type SettleSpec = {
  stableMs: number;
  timeoutMs: number;
  /** objectId of an element to watch instead of the whole document. `settle`
   * never passes one: "the page went quiet" is its whole contract. `reveal`
   * does — between scroll steps it waits for the LIST to render, and a clock
   * ticking in the page header must not cost every step its full budget. */
  root?: string;
};
export type SettleOutcome = {
  settled: boolean;
  elapsedMs: number;
  /** 'budget': the call had too little time left for the quiet window to fit,
   * so nothing was measured — not a verdict that the page is busy. */
  reason?: 'budget';
};

export type Signal = number;
export type SettleState = {
  prev: Signal | null;
  /** When `prev` was sampled — the point the stability window is BACKDATED to,
   * because an unchanged mutation counter proves no observed changes across
   * the interval between samples. */
  prevAt: number | null;
  stableSince: number | null;
};

export const INITIAL_SETTLE_STATE: SettleState = { prev: null, prevAt: null, stableSince: null };

/** Pure per-tick advance of the settle state machine, split out from settleFor
 * so the decision logic is unit-testable without chrome.
 *
 * `sig === null` means the probe produced NO reading this tick — the page-side
 * observer expired or its sample did not return a valid counter. We treat that as
 * "unknown" and conservatively RESTART the stability window: a reading-less tick
 * must never be mistaken for a steady DOM. (The old code substituted a fixed
 * {n:-1,len:-1} sentinel, so two consecutive failures compared equal and falsely
 * reported settled:true; this is the fix.) settle can therefore only succeed on
 * two genuine, equal readings. */
export function advanceSettle(
  state: SettleState,
  sig: Signal | null,
  now: number,
  stableMs: number,
): { state: SettleState; settled: boolean } {
  if (sig === null) return { state: INITIAL_SETTLE_STATE, settled: false };
  const { prev } = state;
  if (prev !== null && sig === prev) {
    // Backdate the window to the EARLIER of the two equal readings. Anchoring it
    // to `now` instead charged every settle one guaranteed extra POLL_MS tick —
    // an already-static page needed three samples (t=0, 250, 500, 750) to prove
    // a 500 ms window it had in fact demonstrated by t=500. Nothing about the
    // strictness changes: two genuinely equal readings are still required, and
    // the `sig === null` restart above still refuses to settle on a blind tick.
    const stableSince = state.stableSince ?? state.prevAt ?? now;
    return {
      state: { prev: sig, prevAt: now, stableSince },
      settled: now - stableSince >= stableMs,
    };
  }
  // changed (or first reading) — (re)start the stability window
  return { state: { prev: sig, prevAt: now, stableSince: null }, settled: false };
}

/** Install a fresh per-wait observer — on `root` when given, else on the tab's
 * CURRENT document. `undefined` when there is nothing to observe right now —
 * the page threw during creation (a shadowed `MutationObserver`), or a
 * navigation is mid-commit. The caller treats that as a reading-less tick and
 * simply tries again next tick. */
async function createObserver(ch: Channel, root: string | undefined): Promise<string | undefined> {
  const objectGroup = ch.group;
  try {
    type Created = { result: { objectId?: string }; exceptionDetails?: unknown };
    const created =
      root === undefined
        ? await send<Created>(ch, 'Runtime.evaluate', {
            expression: CREATE_QUIESCENCE_PROBE,
            objectGroup,
          })
        : await send<Created>(ch, 'Runtime.callFunctionOn', {
            objectId: root,
            functionDeclaration: OBSERVE_ELEMENT_FN,
            objectGroup,
          });
    // A thrown value also comes back WITH an objectId — the exception object's.
    return created.exceptionDetails ? undefined : created.result.objectId;
  } catch (e) {
    if (looksLikeLostContextError(e)) return undefined;
    throw e;
  }
}

type QuiescenceWatch = {
  /** The mutation counter, or null for no reading this tick. */
  sample: () => Promise<Signal | null>;
  live: () => boolean;
  /** Stop the observer and free its handle. `hung` = the page has stopped
   * answering: send it, don't wait for it. */
  dispose: (hung: boolean) => Promise<void>;
};

/** One wait's quiescence observer, re-created whenever its document dies.
 *
 * The observer lives in ONE document: a navigation mid-wait (click → settle on
 * a submit button, a reveal step that loads a page) destroys it along with its
 * execution context, and sampling the dead handle rejects. That is a new page,
 * not a failure — the tick counts as reading-less (restarting the window) and
 * the next tick installs a fresh observer, AFTER that tick's allowlist gate, so
 * the new document is approved before anything is placed in it.
 *
 * A `root` element dies with its document too, and there is no re-resolving it
 * from here — so a scoped wait whose creation fails or whose context is lost
 * falls back to watching the whole (new) document: stricter, never blinder. */
function quiescenceWatch(tabId: number, scope?: string): QuiescenceWatch {
  // Per-tab tool serialisation prevents overlapping waits in this group.
  const ch: Channel = { tabId, group: 'sallyport-settle', closed: false };
  let root = scope;
  let objectId: string | undefined;
  let creating: Promise<string | undefined> | null = null;
  return {
    live: () => objectId !== undefined,
    async sample() {
      if (objectId === undefined) {
        creating = createObserver(ch, root);
        objectId = await creating;
        creating = null;
        if (objectId === undefined) root = undefined;
      }
      if (objectId === undefined) return null;
      try {
        const out = await send<{ result: { value?: unknown }; exceptionDetails?: unknown }>(
          ch,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: 'function() { return this.sample(); }',
            returnByValue: true,
          },
        );
        const value = out.exceptionDetails ? undefined : out.result.value;
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
        // An expired observer answers null for good: replace it next tick.
        if (value === null) objectId = undefined;
      } catch (e) {
        if (!looksLikeLostContextError(e)) throw e;
        objectId = undefined; // its document is gone; observe the new one next tick
        root = undefined;
      }
      return null;
    },
    async dispose(hung) {
      ch.closed = true;
      const work = async (): Promise<void> => {
        // A creation the wait gave up on may still land: stop that one as well,
        // when the page gets round to answering.
        const id = creating ? await creating.catch(() => undefined) : objectId;
        try {
          if (id) {
            await cdp(tabId, 'Runtime.callFunctionOn', {
              objectId: id,
              functionDeclaration: 'function() { this.stop(); }',
              returnByValue: true,
            });
          }
        } catch {
          // Navigation or detach may already have destroyed the observer.
        }
        await cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: ch.group });
      };
      await boundedCleanup(work(), hung);
    },
  };
}

/** Wait for a quiet interval in the top-level document's DOM. The observer
 * catches changes between polls, including equal-length edits and changes
 * reverted before the next tick. Every read re-checks the domain allowlist.
 * A page that never answers costs the wait its own timeout (plus
 * PROBE_GRACE_MS) and reads as not settled. */
export async function settleFor(
  tabId: number,
  spec: SettleSpec,
  seen?: { url?: string },
): Promise<SettleOutcome> {
  const start = performance.now();
  let state = INITIAL_SETTLE_STATE;
  let hung = false;
  const watch = quiescenceWatch(tabId, spec.root);
  try {
    for (;;) {
      const { url, moving } = await stillAllowed(tabId);
      if (seen) seen.url = url;
      const sig = moving
        ? null
        : await raceDeadline(
            watch.sample(),
            Math.max(0, spec.timeoutMs - (performance.now() - start)) + PROBE_GRACE_MS,
            () => new ProbeTimeout(),
          );
      const now = performance.now();
      const step = advanceSettle(state, sig, now, spec.stableMs);
      state = step.state;
      if (step.settled) return { settled: true, elapsedMs: Math.round(now - start) };
      const elapsedMs = now - start;
      if (elapsedMs + POLL_MS > spec.timeoutMs) {
        // A quiet window already open that closes INSIDE the budget gets its
        // closing sample: the POLL_MS grid plus per-tick latency (tab read,
        // sample round-trip) otherwise let a static page run out the clock a
        // few ms short and read as "never quiesced". Bounded: the window either
        // closes on that sample or a mutation resets it and the next pass exits.
        const closeAt = state.stableSince === null ? null : state.stableSince + spec.stableMs;
        if (closeAt !== null && closeAt <= start + spec.timeoutMs && closeAt > now) {
          await new Promise((r) => setTimeout(r, closeAt - now));
          continue;
        }
        // No live observer on the last tick: the context may have died with a
        // CLOSED tab, not a navigation — the gate says so (tab_gone) instead of
        // an ordinary "never quiesced".
        if (!watch.live()) await ensureStillAllowed(tabId);
        return { settled: false, elapsedMs: Math.round(elapsedMs) };
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } catch (e) {
    if (!(e instanceof ProbeTimeout)) throw e;
    hung = true;
    return { settled: false, elapsedMs: Math.round(performance.now() - start) };
  } finally {
    await watch.dispose(hung);
  }
}

// --- reveal: scroll a virtualised container ---------------------------------

// FIXED literal used by `reveal` to scroll a virtualised container (`this`) by
// ~90% of its viewport. The direction (1 down / -1 up) travels as a STRUCTURED
// callFunctionOn argument, NEVER interpolated into the body — same trust shape
// as the aim probes — so reveal needs no allowEvaluate. Lives here in an
// import-safe module (poll.ts pulls in no chrome at load).
// `scrollTo({behavior:'instant'})`, not a `scrollTop` assignment: the setter
// follows the element's computed `scroll-behavior`, and under `smooth`
// (Bootstrap 5's `:root`, Tailwind's `scroll-smooth`) Chrome ANIMATES — the read
// right after still returns the old offset, so reveal saw after === before and
// answered `stall` on a list it never got to scroll. The assignment stays as the
// fallback — and the VERIFIED one: scrollTo is page-owned, and a legacy
// polyfill or a throwing override must not turn a scroll the native setter
// would have made into a silent non-move.
export const SCROLL_STEP_PROBE =
  'function(dir) { var b = this.scrollTop; var p = this.clientHeight || 0;' +
  ' var t = b + dir * Math.max(1, p * 0.9);' +
  ' var want = Math.min(Math.max(t, 0), Math.max(0, (this.scrollHeight || 0) - p));' +
  " try { if (typeof this.scrollTo === 'function') this.scrollTo({ top: t, behavior: 'instant' }); } catch (e) {}" +
  ' if (!(Math.abs(this.scrollTop - want) <= 1)) this.scrollTop = t;' +
  ' return { before: b, after: this.scrollTop, scrollHeight: this.scrollHeight, clientHeight: p }; }';

/** Did this scroll step leave the container at the edge it is moving toward?
 * That is where an infinite feed fetches its next page — often behind a
 * progress bar OUTSIDE the container, while the container itself sits unchanged
 * until the rows land. `reveal` waits for the whole document on such a step,
 * so a slow fetch is not snapshotted early and misread as `stall`. Unreadable
 * geometry counts as an edge: document-wide is the stricter wait, never the
 * blinder one. Pure. */
export function atScrollEdge(
  sc: { after: number; scrollHeight?: unknown; clientHeight?: unknown },
  dir: number,
): boolean {
  if (dir < 0) return sc.after <= 0;
  const { scrollHeight, clientHeight } = sc;
  if (typeof scrollHeight !== 'number' || typeof clientHeight !== 'number') return true;
  // scrollTop is fractional under zoom; a pixel of slack absorbs the rounding.
  return sc.after + clientHeight >= scrollHeight - 1;
}

const MAX_STEPS = 40;
const DEFAULT_MAX_STEPS = 20;

/** Parse + validate reveal's `maxSteps` (capped at MAX_STEPS). Pure, so the cap
 * and the rejections are unit-testable without chrome — mirrors parseTimeoutMs. */
export function parseMaxSteps(raw: unknown): number {
  if (raw === undefined) return DEFAULT_MAX_STEPS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new BridgeError('bad_args', 'reveal: maxSteps must be a positive integer');
  }
  return Math.min(n, MAX_STEPS);
}

/** Has the container stopped scrolling? Either scrollTop didn't move this step,
 * or it bounced back to a position we already saw — either way we've reached the
 * end and reveal should stop. Pure, so the stall heuristic is unit-testable. */
export function scrollStalled(
  sc: { before: number; after: number },
  prevAfter: number | null,
): boolean {
  return sc.after === sc.before || sc.after === prevAfter;
}

// --- scroll: standalone deterministic scrolling -----------------------------
// The two probes the `scroll` tool serialises. FIXED literals — no agent input
// is interpolated into the bodies; the scroll-by deltas and the `to` keyword
// travel as STRUCTURED callFunctionOn arguments (same trust shape as
// SCROLL_STEP_PROBE's `dir`), so `scroll` needs no per-domain evaluate flag.
// Living here keeps every serialised DOM probe in one chrome-free, vitest-
// testable module.

// Bring `this` element into the centre of the viewport, then report the page's
// resulting scroll offset (best-effort; falls back to 0 with no defaultView).
export const SCROLL_INTO_VIEW_PROBE =
  // `behavior: 'instant'` so the reported position is the settled one: a page
  // with `scroll-behavior: smooth` would otherwise animate past our read.
  "function() { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });" +
  ' var w = this.ownerDocument && this.ownerDocument.defaultView;' +
  ' return { x: w ? w.scrollX : 0, y: w ? w.scrollY : 0 }; }';

// Scroll `this` (a container element or the page's scrollingElement) by a
// structured delta, or jump to top/bottom when `to` is set. `dx`/`dy`/`to` are
// callFunctionOn arguments, NEVER interpolated. Returns the resulting position
// plus scrollHeight/clientHeight so the caller can tell whether it bottomed out
// (lazy-load termination) without a second probe.
// Instant for the same reason as SCROLL_STEP_PROBE: under `scroll-behavior:
// smooth` an assignment animates, and the position read back was the old one.
export const SCROLL_BY_PROBE =
  'function(dx, dy, to) {' +
  ' var top, left;' +
  " if (to === 'top') { top = 0; left = 0; }" +
  " else if (to === 'bottom') { top = this.scrollHeight; left = this.scrollLeft; }" +
  ' else { top = this.scrollTop + dy; left = this.scrollLeft + dx; }' +
  ' var want = Math.min(Math.max(top, 0), Math.max(0, this.scrollHeight - this.clientHeight));' +
  ' var ok = false;' +
  " try { if (typeof this.scrollTo === 'function') { this.scrollTo({ top: top, left: left, behavior: 'instant' }); ok = true; } } catch (e) {}" +
  ' if (!ok || !(Math.abs(this.scrollTop - want) <= 1)) { this.scrollTop = top; this.scrollLeft = left; }' +
  ' return { x: this.scrollLeft, y: this.scrollTop,' +
  ' scrollHeight: this.scrollHeight, clientHeight: this.clientHeight }; }';

// Read-only: where `this` is now, and how tall. `scroll` re-reads after its
// embedded wait — a feed that grew while the wait watched it is not at the
// bottom any more, whatever the position said a moment before.
export const SCROLL_GEOMETRY_PROBE =
  'function() { return { x: this.scrollLeft, y: this.scrollTop,' +
  ' scrollHeight: this.scrollHeight, clientHeight: this.clientHeight }; }';
