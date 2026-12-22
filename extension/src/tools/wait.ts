import { ensureAllowed } from './gates.js';
import { attachBounded, parseWaitSpec, pollFor } from './poll.js';
import { resolveTab } from './tabs.js';
import { budgetLeft } from './budget.js';
import type { Tool } from './types.js';

/** Wait until a selector is visible and/or the page text contains a
 * substring (or any one of several) — the built-in replacement for blind sleeps
 * between actions. `absent: true` inverts both conditions (wait until the
 * spinner/modal is GONE); `quietMs` gives up once the page stops changing, or,
 * alone, waits for exactly that. A timeout is NOT an error: returns
 * {found:false, elapsedMs} so the agent can decide what to do next without an
 * isError round.
 *
 * The polling machinery lives in poll.ts, shared with the embedded
 * `waitFor` parameter of the action tools. */
export const waitFor: Tool = async (args, ctx) => {
  const spec = parseWaitSpec(
    args,
    'wait_for',
    'wait_for: selector and/or text required (or quietMs)',
  );
  const asked = spec.timeoutMs;

  const tab = await resolveTab(args);
  await ensureAllowed(tab.url);
  await attachBounded(tab.id!, ctx?.startedAt);
  // What the CALL has left (budget.ts), not a fresh allowance — measured after
  // attach, whose time is the call's too.
  const timeoutMs = Math.min(asked, budgetLeft(ctx?.startedAt, Date.now()));

  // The url the LAST tick read: a wait that outlived a same-site navigation
  // ended somewhere else, and the result and audit row should say where.
  const seen: { url?: string } = {};
  const outcome = await pollFor(tab.id!, { ...spec, timeoutMs }, seen);
  const data = timeoutMs < asked ? { ...outcome, budgetLimited: true as const } : outcome;
  return { tabId: tab.id, url: seen.url ?? tab.url, data };
};
