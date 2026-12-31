import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CONSOLE_MAX_ENTRIES,
  CONSOLE_MAX_TEXT,
  filterByAllowedOrigins,
  originFromStackUrl,
  parseConsoleLimit,
  pushCapped,
  shapeConsoleEntry,
  type ConsoleEntry,
} from '../src/tools/console-capture.js';

const origins = new Map([
  [1, 'https://app.example.com'],
  [2, 'https://a.example'],
]);

it('renders CDP values that JSON cannot represent without losing diagnostic text', () => {
  const entry = shapeConsoleEntry(
    'Runtime.consoleAPICalled',
    {
      type: 'error',
      executionContextId: 1,
      args: [
        { unserializableValue: 'NaN' },
        { unserializableValue: '42n' },
        { description: 'Error: request failed' },
        { type: 'undefined' },
        {},
      ],
    },
    1000,
    origins,
  );
  expect(entry?.text).toBe('NaN 42n Error: request failed undefined');
  expect(entry?.origin).toBe('https://app.example.com');
});

describe('originFromStackUrl', () => {
  it('extracts the origin from an http(s) script URL', () => {
    expect(originFromStackUrl('https://example.com/app/bundle.js?v=2')).toBe('https://example.com');
    expect(originFromStackUrl('http://localhost:3000/x.js')).toBe('http://localhost:3000');
  });

  it('returns null for empty / non-string / malformed input', () => {
    expect(originFromStackUrl('')).toBeNull();
    expect(originFromStackUrl(undefined)).toBeNull();
    expect(originFromStackUrl(42)).toBeNull();
    expect(originFromStackUrl('not a url')).toBeNull();
  });

  it('returns null for opaque (null-origin) schemes', () => {
    expect(originFromStackUrl('about:blank')).toBeNull();
    expect(originFromStackUrl('data:text/html,<p>x')).toBeNull();
  });
});

describe('shapeConsoleEntry', () => {
  it('maps a console.error with its producing origin', () => {
    const entry = shapeConsoleEntry(
      'Runtime.consoleAPICalled',
      {
        type: 'error',
        args: [{ value: 'submit failed:' }, { value: 42 }],
        executionContextId: 1,
      },
      1000,
      origins,
    );
    expect(entry).toEqual({
      ts: 1000,
      level: 'error',
      text: 'submit failed: 42',
      origin: 'https://app.example.com',
    });
  });

  it('keeps warnings as level=warning and assert as error', () => {
    expect(
      shapeConsoleEntry(
        'Runtime.consoleAPICalled',
        { type: 'warning', executionContextId: 1 },
        1,
        origins,
      )?.level,
    ).toBe('warning');
    expect(
      shapeConsoleEntry(
        'Runtime.consoleAPICalled',
        { type: 'assert', executionContextId: 1 },
        1,
        origins,
      )?.level,
    ).toBe('error');
  });

  it('drops console.log / info / debug (noise for failure diagnosis)', () => {
    for (const type of ['log', 'info', 'debug']) {
      expect(
        shapeConsoleEntry('Runtime.consoleAPICalled', { type, executionContextId: 1 }, 1, origins),
      ).toBeNull();
    }
  });

  it('maps an uncaught exception to an error entry with the exception description', () => {
    const entry = shapeConsoleEntry(
      'Runtime.exceptionThrown',
      {
        exceptionDetails: {
          text: 'Uncaught',
          exception: {
            description: 'TypeError: x is not a function\n  at f (https://a.example/b.js:1:1)',
          },
          executionContextId: 2,
        },
      },
      2000,
      origins,
    );
    expect(entry?.level).toBe('error');
    expect(entry?.origin).toBe('https://a.example');
    expect(entry?.text).toContain('TypeError');
  });

  it('caps the text at CONSOLE_MAX_TEXT', () => {
    const entry = shapeConsoleEntry(
      'Runtime.consoleAPICalled',
      { type: 'error', executionContextId: 1, args: [{ value: 'x'.repeat(5000) }] },
      1,
      origins,
    );
    expect(entry?.text.length).toBe(CONSOLE_MAX_TEXT);
  });

  it('drops entries without a known execution context', () => {
    expect(shapeConsoleEntry('Runtime.consoleAPICalled', { type: 'error' }, 1, origins)).toBeNull();
    expect(
      shapeConsoleEntry(
        'Runtime.exceptionThrown',
        { executionContextId: 1, exceptionDetails: {} },
        1,
        origins,
      ),
    ).toBeNull();
  });

  it('ignores unrelated debugger events', () => {
    expect(
      shapeConsoleEntry('Network.requestWillBeSent', { executionContextId: 1 }, 1, origins),
    ).toBeNull();
  });
});

describe('pushCapped', () => {
  it('appends and evicts the oldest beyond max', () => {
    const buf: number[] = [];
    for (let i = 0; i < CONSOLE_MAX_ENTRIES + 5; i++) pushCapped(buf, i, CONSOLE_MAX_ENTRIES);
    expect(buf).toHaveLength(CONSOLE_MAX_ENTRIES);
    expect(buf[0]).toBe(5); // first five evicted
    expect(buf[buf.length - 1]).toBe(CONSOLE_MAX_ENTRIES + 4);
  });
});

describe('filterByAllowedOrigins', () => {
  const entry = (origin: string | null): ConsoleEntry => ({
    ts: 1,
    level: 'error',
    text: 'e',
    origin,
  });
  const allowed = new Set(['https://ok.example']);
  const isAllowed = (o: string): boolean => allowed.has(o);

  it('keeps only allowed origins', () => {
    const out = filterByAllowedOrigins(
      [entry('https://ok.example'), entry('https://evil.example')],
      isAllowed,
    );
    expect(out).toHaveLength(1);
    expect(out[0].origin).toBe('https://ok.example');
  });

  it('drops null-origin entries fail-closed (never returned)', () => {
    expect(filterByAllowedOrigins([entry(null)], isAllowed)).toHaveLength(0);
    expect(filterByAllowedOrigins([entry(null)], () => true)).toHaveLength(0);
  });
});

describe('parseConsoleLimit', () => {
  it('defaults to the ring size and caps there', () => {
    expect(parseConsoleLimit(undefined)).toBe(50);
    expect(parseConsoleLimit(999)).toBe(CONSOLE_MAX_ENTRIES);
    expect(parseConsoleLimit(10)).toBe(10);
  });

  it('rejects zero, negatives and non-integers', () => {
    expect(() => parseConsoleLimit(0)).toThrowError(/limit must be a positive integer/);
    expect(() => parseConsoleLimit(-1)).toThrowError(/limit/);
    expect(() => parseConsoleLimit(2.5)).toThrowError(/limit/);
  });
});

describe('shapeConsoleEntry — a line that would poison the ring', () => {
  it('stores a well-formed text, whatever the page logged', () => {
    const entry = shapeConsoleEntry(
      'Runtime.consoleAPICalled',
      {
        type: 'error',
        args: [{ value: 'cut mid-emoji \uD83D' }],
        executionContextId: 1,
      },
      1,
      origins,
    );
    expect(entry?.text).toBe('cut mid-emoji \uFFFD');
  });
});

describe('releaseConsoleCapture', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function load() {
    vi.resetModules();
    const sendCommand = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener: vi.fn() } } });
    const mod = await import('../src/tools/console-capture.js');
    const methods = () =>
      sendCommand.mock.calls.map(([, method, params]) => {
        const group = (params as { objectGroup?: string } | undefined)?.objectGroup;
        return group ? `${method as string}(${group})` : (method as string);
      });
    return { mod, sendCommand, methods };
  }

  it("releases the 'console' group BEFORE disabling — disable alone frees nothing", async () => {
    const { mod, sendCommand, methods } = await load();
    await mod.ensureConsoleCapture(1);
    sendCommand.mockClear();
    const done = mod.releaseConsoleCapture(1);
    // Both on the pipe before either answer is awaited.
    expect(methods()).toEqual(['Runtime.releaseObjectGroup(console)', 'Runtime.disable']);
    await done;
    expect(mod.isConsoleCaptureActive(1)).toBe(false);
    expect(methods()).not.toContain('Runtime.discardConsoleEntries');
  });

  it('revokes once per attachment, and again once the attachment is cleared', async () => {
    const { mod, sendCommand } = await load();
    await mod.releaseConsoleCapture(1); // never enabled in this worker: still revoked once
    await mod.releaseConsoleCapture(1);
    expect(sendCommand).toHaveBeenCalledTimes(2);
    mod.clearConsole(1); // detach / tab close
    await mod.releaseConsoleCapture(1);
    expect(sendCommand).toHaveBeenCalledTimes(4);
    await mod.ensureConsoleCapture(1); // a re-enable makes the next off revoke again
    await mod.releaseConsoleCapture(1);
    expect(sendCommand).toHaveBeenCalledTimes(7);
  });

  it('never throws — not even with no chrome.debugger at all', async () => {
    const { mod, sendCommand } = await load();
    sendCommand.mockImplementation(() => {
      throw new Error('sync failure');
    });
    await expect(mod.releaseConsoleCapture(1)).resolves.toBeUndefined();
    vi.stubGlobal('chrome', {});
    mod.clearConsole(1);
    await expect(mod.releaseConsoleCapture(1)).resolves.toBeUndefined();
  });
});
