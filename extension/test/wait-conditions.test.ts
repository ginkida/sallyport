/** Any-of `text`, `quietMs`, the poll schedule and the bounds on a page that
 * never answers — wait_for and every embedded waitFor (poll.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setAllowlist } from '../src/storage.js';
import { resetAttachedTabs } from '../src/tools/cdp.js';
import { ATTACH_DEADLINE_MS, PROBE_GRACE_MS } from '../src/tools/budget.js';
import {
  MAX_WAIT_TEXTS,
  minSettleTimeoutMs,
  nextPollDelay,
  parseWaitFor,
  pollFor,
  settleFor,
  VISIBLE_TEXT_FN,
  type WaitSpec,
} from '../src/tools/poll.js';
import { CREATE_QUIESCENCE_PROBE } from '../src/tools/quiescence.js';
import { waitFor } from '../src/tools/wait.js';

const TAB = 42;
const SAMPLE = 'function() { return this.sample(); }';
const STOP = 'function() { this.stop(); }';

let page: {
  text: () => unknown;
  /** The mutation counter; an Error rejects the sample. */
  revision: () => unknown;
  status: () => string | undefined;
  hangs: (method: string, params?: Record<string, unknown>) => boolean;
  reads: number[];
  sent: Array<{ method: string; params?: Record<string, unknown> }>;
};
let t0: number;
const now = () => Date.now() - t0;

beforeEach(async () => {
  vi.useFakeTimers();
  t0 = Date.now();
  page = {
    text: () => '',
    revision: () => 0,
    status: () => 'complete',
    hangs: () => false,
    reads: [],
    sent: [],
  };
  const store = new Map<string, unknown>();
  const area = {
    get: async (k: string) => (store.has(k) ? { [k]: store.get(k) } : {}),
    set: async (o: Record<string, unknown>) =>
      Object.entries(o).forEach(([k, v]) => store.set(k, v)),
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: { local: area, session: area },
    tabs: {
      get: async () => ({ id: TAB, url: 'https://shop.example/', status: page.status() }),
      onRemoved: { addListener() {} },
    },
    debugger: {
      attach: async () => {},
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
      async sendCommand(_t: unknown, method: string, params?: Record<string, unknown>) {
        page.sent.push({ method, params });
        if (page.hangs(method, params)) return new Promise(() => {});
        if (method === 'Runtime.evaluate') return { result: { objectId: 'handle' } };
        if (params?.functionDeclaration === VISIBLE_TEXT_FN) {
          page.reads.push(now());
          const value = page.text();
          if (value instanceof Error) throw value;
          return { result: { value } };
        }
        if (params?.functionDeclaration === SAMPLE) {
          const value = page.revision();
          if (value instanceof Error) throw value;
          return { result: { value } };
        }
        return {};
      },
    },
  };
  resetAttachedTabs();
  await setAllowlist([{ pattern: 'shop.example', allowEvaluate: false, addedAt: 0 }]);
});

afterEach(() => {
  vi.useRealTimers();
});

const spec = (o: Record<string, unknown>): WaitSpec => parseWaitFor(o, 't')!;
async function poll(o: Record<string, unknown>) {
  const pending = pollFor(TAB, spec(o));
  await vi.runAllTimersAsync();
  return pending;
}
const count = (fn: string) => page.sent.filter((c) => c.params?.functionDeclaration === fn).length;
const released = (objectGroup: string) =>
  page.sent.some(
    (c) => c.method === 'Runtime.releaseObjectGroup' && c.params?.objectGroup === objectGroup,
  );

describe('parsing', () => {
  it('takes an any-of array of 1..10 non-empty strings, and refuses any other', () => {
    expect(spec({ text: ['a', 'b'] }).text).toEqual(['a', 'b']);
    expect(spec({ text: Array(MAX_WAIT_TEXTS).fill('x') }).text).toHaveLength(10);
    for (const text of [[], ['a', ''], ['a', 1], [null], Array(11).fill('x')]) {
      expect(() => spec({ text })).toThrowError(/1\.\.10 non-empty strings/);
      // Not even a valid selector beside it excuses a dropped entry.
      expect(() => spec({ selector: '#a', text })).toThrowError(/non-empty strings/);
    }
  });

  it('takes quietMs as an integer 250..10000 and never coerces', () => {
    expect(spec({ text: 'a', quietMs: 250 }).quietMs).toBe(250);
    expect(spec({ text: 'a', quietMs: 10_000 }).quietMs).toBe(10_000);
    expect(spec({ text: 'a' })).not.toHaveProperty('quietMs');
    for (const quietMs of [249, 10_001, 500.5, '500', null, NaN, true, -1]) {
      expect(() => spec({ text: 'a', quietMs })).toThrowError(/quietMs must be an integer/);
    }
  });

  it('refuses quietMs beside a condition that was given but is empty', () => {
    for (const bad of [{ text: '' }, { text: 42 }, { selector: '' }, { selector: '', text: '' }]) {
      expect(() => spec({ ...bad, quietMs: 500 })).toThrow();
    }
    expect(spec({ text: null, quietMs: 500 })).toMatchObject({ text: null, quietMs: 500 });
  });

  it('quietMs alone is a wait of its own; absent has nothing to invert there', () => {
    expect(spec({ quietMs: 500 })).toMatchObject({ selector: null, text: null, quietMs: 500 });
    expect(() => spec({ quietMs: 500, absent: true })).toThrowError(/absent needs/);
    expect(() => spec({ absent: true })).toThrowError(/needs selector and\/or text/);
  });

  it('a quiet window that cannot fit is stretched when defaulted, refused when explicit', () => {
    expect(spec({ quietMs: 10_000 }).timeoutMs).toBe(minSettleTimeoutMs(10_000));
    expect(() => spec({ quietMs: 2000, timeoutMs: 1500 })).toThrowError(/timeoutMs >= 2250/);
    // With a condition the timeout is a verdict about the condition: allowed.
    expect(spec({ text: 'a', quietMs: 2000, timeoutMs: 1500 }).timeoutMs).toBe(1500);
  });
});

describe('any-of text', () => {
  it('is present when one is, and says which — from one page read per tick', async () => {
    page.text = () => (now() < 200 ? 'Loading' : 'Wrong password');
    const out = await poll({ text: ['Dashboard', 'Wrong password'], timeoutMs: 5000 });
    expect(out).toEqual({ found: true, elapsedMs: 250, matchedText: 'Wrong password' });
    expect(page.reads).toEqual([0, 100, 250]);
  });

  it('adds no matchedText for a plain string', async () => {
    page.text = () => 'Done';
    expect(await poll({ text: 'Done' })).toEqual({ found: true, elapsedMs: 0 });
  });

  it('under absent is gone only when none is left', async () => {
    page.text = () => (now() < 500 ? 'Loading Saving' : now() < 1000 ? 'Saving' : 'ok');
    const out = await poll({ text: ['Loading', 'Saving'], absent: true, timeoutMs: 5000 });
    expect(out).toEqual({ found: true, elapsedMs: 1000 });
  });
});

describe('the poll schedule', () => {
  it('looks once more inside the first 250 ms, then stays on the grid', async () => {
    await poll({ text: 'never', timeoutMs: 1000 });
    expect(page.reads).toEqual([0, 100, 250, 500, 750, 1000]);
  });

  it('leaves an absent wait on the grid', async () => {
    page.text = () => 'Loading';
    await poll({ text: 'Loading', absent: true, timeoutMs: 750 });
    expect(page.reads).toEqual([0, 250, 500, 750]);
  });

  it('gives a page slow to answer at least as long as it took', () => {
    expect(nextPollDelay(0, false, 3)).toBe(100);
    expect(nextPollDelay(0, false, 180)).toBe(180);
    expect(nextPollDelay(0, false, 4000)).toBe(250);
    expect(nextPollDelay(5, false, 0)).toBe(250);
    expect(nextPollDelay(0, true, 0)).toBe(250);
  });
});

describe('quietMs — giving up on a page with nothing more to render', () => {
  it('stops once the DOM was still that long with the condition false', async () => {
    const out = await poll({ text: 'zzz-pause', quietMs: 500, timeoutMs: 30_000 });
    expect(out).toEqual({ found: false, reason: 'quiet', elapsedMs: 500 });
    expect(count(STOP)).toBe(1);
    expect(released('sallyport-settle')).toBe(true);
    expect(released('sallyport-wait')).toBe(true);
  });

  it('counts from the last mutation, and a condition that comes true still wins', async () => {
    page.revision = () => Math.min(Math.floor(now() / 200), 5); // busy until 1000 ms
    const out = await poll({ text: 'never', quietMs: 500, timeoutMs: 30_000 });
    expect(out.reason).toBe('quiet');
    expect(out.elapsedMs).toBeGreaterThanOrEqual(1500);
    page.text = () => (now() - out.elapsedMs > 300 ? 'Done' : '');
    expect(await poll({ text: 'Done', quietMs: 500 })).toMatchObject({ found: true });
  });

  it('runs to the timeout on a page that never stops', async () => {
    page.revision = () => now();
    const out = await poll({ text: 'never', quietMs: 250, timeoutMs: 1000 });
    expect(out).toMatchObject({ found: false, reason: 'timeout' });
  });

  it.each([[undefined], ['0'], [null], [new Error('Execution context was destroyed.')]])(
    'never reads a missing sample (%s) as stillness',
    async (reading) => {
      page.revision = () => reading;
      const out = await poll({ text: 'never', quietMs: 250, timeoutMs: 1000 });
      expect(out.reason).toBe('timeout');
    },
  );

  it('never gives up on a tick whose condition was not read', async () => {
    page.text = () => new Error('Cannot find context with specified id');
    const out = await poll({ text: 'never', quietMs: 250, timeoutMs: 1000 });
    expect(out.reason).toBe('timeout');
  });

  it('starts a new window, on a new observer, when a navigation takes the document', async () => {
    let lost = false;
    page.revision = () => {
      if (now() >= 300 && !lost) {
        lost = true;
        return new Error('Cannot find context with specified id');
      }
      return 7;
    };
    const out = await poll({ text: 'never', quietMs: 500, timeoutMs: 30_000 });
    expect(out.reason).toBe('quiet');
    expect(out.elapsedMs).toBeGreaterThanOrEqual(1000);
    expect(page.sent.filter((c) => c.params?.expression === CREATE_QUIESCENCE_PROBE)).toHaveLength(
      2,
    );
  });

  it('does not count while the tab is loading: the old page is still, the new one is coming', async () => {
    page.status = () => (now() < 2000 ? 'loading' : 'complete');
    const out = await poll({ text: 'never', quietMs: 500, timeoutMs: 30_000 });
    expect(out.reason).toBe('quiet');
    expect(out.elapsedMs).toBeGreaterThanOrEqual(2500);
    expect(out.elapsedMs).toBeLessThan(3000);
  });

  it('works for a condition waited to go away', async () => {
    page.text = () => 'Loading';
    const out = await poll({ text: 'Loading', absent: true, quietMs: 500, timeoutMs: 30_000 });
    expect(out).toEqual({ found: false, reason: 'quiet', elapsedMs: 500 });
  });
});

describe('quietMs alone — wait for the page to go quiet', () => {
  it('is found once quiet, and reads no text', async () => {
    page.revision = () => (now() < 600 ? now() : 9);
    const out = await poll({ quietMs: 500 });
    expect(out.found).toBe(true);
    expect(out.elapsedMs).toBeGreaterThanOrEqual(1000);
    expect(page.reads).toEqual([]);
  });

  it('takes the closing sample of a window that ends between ticks', async () => {
    expect(await poll({ quietMs: 333, timeoutMs: 600 })).toEqual({ found: true, elapsedMs: 333 });
  });

  it('is a timeout, not an error, on a busy page', async () => {
    page.revision = () => now();
    const out = await poll({ quietMs: 500, timeoutMs: 1000 });
    expect(out).toMatchObject({ found: false, reason: 'timeout', timeoutMs: 1000 });
  });

  it('is what the standalone wait_for does too', async () => {
    const pending = waitFor({ tabId: TAB, quietMs: 500 });
    await vi.runAllTimersAsync();
    expect((await pending).data).toEqual({ found: true, elapsedMs: 500 });
    await expect(waitFor({ tabId: TAB })).rejects.toMatchObject({ code: 'bad_args' });
    await expect(waitFor({ tabId: TAB, quietMs: 1 })).rejects.toMatchObject({ code: 'bad_args' });
  });
});

describe('a page that never answers', () => {
  const longest = 1000 + PROBE_GRACE_MS;

  it('costs a wait its timeout plus the grace, and hears nothing more', async () => {
    let answerLate: (v: unknown) => void = () => {};
    page.hangs = () => true;
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = ((t: never, m: string, p: never) =>
      m === 'Runtime.evaluate'
        ? (page.sent.push({ method: m }), new Promise((r) => (answerLate = r)))
        : real(t, m as never, p)) as never;
    const pending = pollFor(TAB, spec({ text: 'x', timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(longest);
    expect(await pending).toMatchObject({ found: false, reason: 'timeout', elapsedMs: longest });
    const sent = page.sent.length;
    answerLate({ result: { objectId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);
    // The abandoned probe does not go on to read the page.
    expect(page.sent).toHaveLength(sent);
  });

  it('a quiet observer created too late is still stopped', async () => {
    let create: (v: unknown) => void = () => {};
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = ((t: never, m: string, p: never) =>
      m === 'Runtime.evaluate'
        ? new Promise((r) => (create = r))
        : real(t, m as never, p)) as never;
    const pending = settleFor(TAB, { stableMs: 250, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(longest);
    expect(await pending).toEqual({ settled: false, elapsedMs: longest });
    expect(count(STOP)).toBe(0);
    create({ result: { objectId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(count(STOP)).toBe(1);
    expect(released('sallyport-settle')).toBe(true);
  });

  it('nor does the attach before it hang the call', async () => {
    page.hangs = () => true;
    const pending = waitFor({ tabId: TAB, text: 'x', timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(ATTACH_DEADLINE_MS + longest);
    expect((await pending).data).toMatchObject({ found: false, reason: 'timeout' });
  });
});
