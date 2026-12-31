/**
 * Window creations queue behind each other, so one that was in time when it was
 * asked for may come up after its caller has been told of a timeout. A tab
 * opened then belongs to nobody: the daemon never hears its id.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAgentTab, resetAgentWindow } from '../src/tools/agent-window.js';
import { ensureTimeLeft } from '../src/tools/gates.js';

let created: string[];

beforeEach(() => {
  vi.useFakeTimers();
  resetAgentWindow();
  created = [];
  vi.stubGlobal('chrome', {
    storage: { session: { get: async () => ({}), set: async () => {} } },
    windows: {
      WINDOW_ID_NONE: -1,
      getLastFocused: async () => ({ id: 1 }),
      get: async (id: number) => ({ id, focused: false }),
      update: async () => {},
      async create(opts: { url: string }) {
        created.push(opts.url);
        const id = 50 + created.length;
        await new Promise((go) => setTimeout(go, 61_000));
        return { id, tabs: [{ id: id + 100, windowId: id }] };
      },
    },
    tabs: { update: async () => {}, query: async () => [] },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('lets a fresh call of that session open one with the time of its own', async () => {
  const old = Date.now();
  const first = createAgentTab('https://a.example/', 'one');
  const stale = createAgentTab('https://b.example/', 'two', () => ensureTimeLeft(old));
  const refused = expect(stale).rejects.toMatchObject({ code: 'page_navigating' });
  await vi.advanceTimersByTimeAsync(55_000);
  const fresh = Date.now();
  const again = createAgentTab('https://c.example/', 'two', () => ensureTimeLeft(fresh));
  await vi.advanceTimersByTimeAsync(130_000);
  await Promise.all([first, refused, again]);
  expect(created).toEqual(['https://a.example/', 'https://c.example/']);
});

it('opens no window for a session whose call ran out behind that of another', async () => {
  const startedAt = Date.now();
  const first = createAgentTab('https://a.example/', 'one');
  const second = createAgentTab('https://b.example/', 'two', () => ensureTimeLeft(startedAt));
  const refused = expect(second).rejects.toMatchObject({ code: 'page_navigating' });
  await vi.advanceTimersByTimeAsync(130_000);
  await first;
  await refused;
  expect(created).toEqual(['https://a.example/']);
});
