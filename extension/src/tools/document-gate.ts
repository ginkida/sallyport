/** Tying what a tool reads or runs to the document its gate approved.
 *
 * `gates.ts` answers "may I touch the page this tab shows". That is enough for
 * an action on an objectId, which dies with its document. A whole-page read
 * (`Accessibility.getFullAXTree`, `Page.captureScreenshot`) and a
 * `Runtime.evaluate` name no document at all: they run in whatever the tab
 * shows when the renderer gets to them, and across a navigation that is the
 * NEXT page. The two helpers here close that from both sides. */

import { CALL_GROUP, cdp } from './cdp.js';
import { budgetLeft, MIN_STEP_MS, raceDeadline, stepDeadlineMs } from './budget.js';
import { BridgeError } from './errors.js';
import { ensureAllowed, ensureDocumentAllowed, ensureStillAllowed, settledTab } from './gates.js';
import { mintLoaderId } from './resolve.js';

/** How often a read or a script whose page changed under it starts over. */
const MAX_ATTEMPTS = 3;

function pageChangedError(): BridgeError {
  return new BridgeError(
    'page_changed',
    'the page kept navigating while the call was working on it, so its answer was thrown ' +
      'away — wait for it to settle (wait_for, settle), then retry',
  );
}

/** Run a read-only `read` and hand its answer over only if the tab showed one
 * and the same allowlisted document from before it to after it.
 *
 * Before: url (nothing is asked of a page off the allowlist), then loader id.
 * After: url again, then the loader id again. The same id means one document
 * answered all of it, and the url just read is that document's. A different one
 * means another document answered some of it, wherever the tab is now, and the
 * answer is dropped: a page that moved on to an allowlisted one is simply read
 * again, one off the allowlist fails the gate.
 *
 * An app that changed its own address meanwhile (a route) may have changed its
 * content with it, so that is read again too; if it never stops, the last answer
 * stands, since it did come from one document. A browser that will not name the
 * document on EITHER side leaves the url alone to vouch for the read. */
export async function readDocument<T>(
  tabId: number,
  startedAt: number | undefined,
  read: () => Promise<T>,
): Promise<{ value: T; url: string }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const from = await ensureDocumentAllowed(tabId, startedAt);
    const before = await mintLoaderId(tabId, startedAt);
    let value: T;
    try {
      value = await read();
    } catch (e) {
      // It may have failed ON the next page: that one gets the gate's answer,
      // not an error built out of its content.
      await ensureStillAllowed(tabId);
      if (attempt < MAX_ATTEMPTS - 1 && before !== null) {
        const now = await mintLoaderId(tabId, startedAt);
        if (now !== null && now !== before) continue;
      }
      throw e;
    }
    const { url } = await settledTab(tabId, startedAt);
    await ensureAllowed(url);
    if ((await mintLoaderId(tabId, startedAt)) !== before) continue;
    if (url === from || (before !== null && attempt === MAX_ATTEMPTS - 1)) {
      return { value, url: url! };
    }
  }
  throw pageChangedError();
}

/** The same for a CAPTURE (`Page.captureScreenshot`, `Page.printToPDF`). The
 * browser takes it of the page on screen and never holds it for a navigation
 * under way, so there is nothing to wait for and no loader id to compare: the
 * tab's address on both sides of the capture is the whole question. If it is not
 * the same one, nobody can say which page is in the picture: taken again. */
export async function captureDocument<T>(
  tabId: number,
  startedAt: number | undefined,
  capture: () => Promise<T>,
): Promise<{ value: T; url: string | undefined }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0 && budgetLeft(startedAt, Date.now()) <= 0) break;
    const from = await ensureStillAllowed(tabId);
    const value = await capture();
    const url = await ensureStillAllowed(tabId);
    if (url === from || (url && from && addressOf(url) === addressOf(from))) return { value, url };
  }
  throw pageChangedError();
}

type Evaluated = {
  result: { type: string; value?: unknown };
  exceptionDetails?: {
    text: string;
    exception?: { description?: string; value?: unknown };
  };
};

/** The part of a url the allowlist decides on (and a page's `location` spells
 * the same way: no credentials, no query). */
function addressOf(url: string): string {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

/** A strict-mode directive at the head of a script, comments before it aside; not
 * a string something is done with (`'use strict'.length`).
 * Written so that a block comment can match in one way only: with a lazy
 * `[^]*?` a script headed by thirty of them froze the worker (2^n ways). */
const STRICT_DIRECTIVE =
  /^(?:\s|\/\/[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*(['"])use strict\1(?!\s*(?:[.,([*%&|?=<>^`]|[+-](?![+-])|\/[^/*]|in\b|instanceof\b))/;

/** `code`, refusing to start anywhere but at `url`.
 *
 * `location` and its parts are [LegacyUnforgeable]: no page can shadow them.
 * A block, so nothing in `code` can attach to the `if`; on `code`'s own first
 * line, so its line numbers hold; and behind `code`'s strict-mode directive,
 * which only counts as the first statement. */
export function boundExpression(code: string, url: string, moved: string): string {
  const strict = STRICT_DIRECTIVE.test(code) ? "'use strict';" : '';
  return (
    `${strict}{if (location.origin + location.pathname !== ${JSON.stringify(addressOf(url))}) ` +
    `throw ${JSON.stringify(moved)};} ${code}`
  );
}

/** `Runtime.evaluate` in the page `check` approved, and in no other: a command
 * the navigation held back arrives in the next document, finds itself at the
 * wrong address and throws before any of `code` ran — so starting over is safe
 * even for a POST. The marker is random, so a page cannot fake it to have the
 * code run twice.
 *
 * `spent` = nothing was sent: the page did not answer, or too little of the
 * call's budget is left;
 * `timedOut` = sent, and not settled in time. */
export async function evaluateInDocument(
  tabId: number,
  startedAt: number | undefined,
  code: string | ((deadlineMs: number) => string),
  errors: { spent: () => BridgeError; timedOut: () => BridgeError },
  check: (url: string | undefined) => Promise<void> = ensureAllowed,
): Promise<{ out: Evaluated; url: string }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const url = await ensureDocumentAllowed(tabId, startedAt, check);
    if (stepDeadlineMs(startedAt, Date.now()) < MIN_STEP_MS) throw errors.spent();
    // Is the page answering at all? What is sent to a busy one runs when it gets
    // to it, which may be long after the caller was told of a timeout, and a
    // command once sent cannot be taken back. So the code goes out only behind
    // an answer.
    await raceDeadline(
      cdp(tabId, 'Runtime.evaluate', { expression: '0', objectGroup: CALL_GROUP }),
      stepDeadlineMs(startedAt, Date.now()),
      errors.spent,
    );
    const deadlineMs = stepDeadlineMs(startedAt, Date.now());
    if (deadlineMs < MIN_STEP_MS) throw errors.spent();
    const moved = `sallyport: page moved ${crypto.randomUUID()}`;
    const source = typeof code === 'string' ? code : code(deadlineMs);
    const out = await raceDeadline(
      cdp<Evaluated>(tabId, 'Runtime.evaluate', {
        expression: boundExpression(source, url, moved),
        returnByValue: true,
        awaitPromise: true,
        objectGroup: CALL_GROUP,
      }),
      deadlineMs,
      errors.timedOut,
    );
    if (out.exceptionDetails?.exception?.value !== moved) return { out, url };
  }
  throw pageChangedError();
}
