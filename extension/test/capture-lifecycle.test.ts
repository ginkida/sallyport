import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (source: chrome.debugger.DebuggerSession, method: string, params?: unknown) => void;
type SettingsListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every queued microtask — a drained body read's whole await chain — run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('capture lifecycle', () => {
  let listeners: Listener[];
  let settingsListeners: SettingsListener[];
  const sendCommand = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    listeners = [];
    settingsListeners = [];
    sendCommand.mockReset().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      debugger: {
        sendCommand,
        detach: vi.fn().mockResolvedValue(undefined),
        onEvent: { addListener: (listener: Listener) => listeners.push(listener) },
      },
      storage: {
        onChanged: {
          addListener: (listener: SettingsListener) => settingsListeners.push(listener),
        },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  function emit(tabId: number, method: string, params: unknown) {
    if (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown') {
      params = { timestamp: Date.now(), ...(params as object) };
    }
    for (const listener of listeners) listener({ tabId }, method, params);
  }

  function changeSettings(value: unknown, area = 'local', key = 'sallyport_settings') {
    for (const listener of settingsListeners) listener({ [key]: { newValue: value } }, area);
  }

  async function toolsWithSettings(settings: Record<string, boolean>) {
    const store: Record<string, unknown> = {
      sallyport_settings: settings,
      sallyport_allowlist: [{ pattern: 'example.com', allowEvaluate: false, addedAt: 0 }],
    };
    Object.assign(chrome.storage, {
      local: {
        get: async () => ({ ...store }),
        set: async (patch: Record<string, unknown>) => {
          Object.assign(store, patch);
          if ('sallyport_settings' in patch) changeSettings(patch.sallyport_settings);
        },
      },
    });
    Object.assign(chrome, {
      tabs: { get: async (id: number) => ({ id, url: 'https://example.com/' }) },
    });
    chrome.debugger.attach = vi.fn().mockResolvedValue(undefined);
    (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
    const { setSettings } = await import('../src/storage.js');
    const { runTool } = await import('../src/tools.js');
    return { runTool, setSettings };
  }

  const context = (tabId: number, id: number, origin = 'https://example.com') =>
    emit(tabId, 'Runtime.executionContextCreated', { context: { id, origin } });

  it('console_tail uses the producing context across frames and navigations, never a script URL', async () => {
    const { runTool } = await toolsWithSettings({ captureConsole: true });
    const tail = () => runTool('console_tail', { tabId: 1 });
    await tail();
    await runTool('console_tail', { tabId: 2 });
    const log = (executionContextId: number, text: string, url?: string) =>
      emit(1, 'Runtime.consoleAPICalled', {
        type: 'error',
        executionContextId,
        args: [{ value: text }],
        stackTrace: { callFrames: [{ url }] },
      });
    const script = 'https://example.com/library.js';
    context(1, 7, 'https://frame.example.com');
    context(2, 7); // same numeric id in a different tab
    log(7, 'foreign frame', script);
    log(8, 'unknown context', script);
    context(1, 8, 'null');
    log(8, 'opaque', script);
    emit(1, 'Runtime.exceptionThrown', {
      exceptionDetails: { executionContextId: 7, text: 'foreign exception', url: script },
    });
    context(1, 9);
    for (const listener of listeners) {
      listener({ tabId: 1, sessionId: 'child' }, 'Runtime.consoleAPICalled', {
        type: 'error',
        timestamp: Date.now(),
        executionContextId: 9,
        args: [{ value: 'different session' }],
      });
    }
    log(9, 'inline');
    log(9, 'cdn', 'https://cdn.example.org/script.js');
    emit(1, 'Runtime.exceptionThrown', {
      exceptionDetails: { executionContextId: 9, text: 'local exception' },
    });
    emit(1, 'Runtime.executionContextDestroyed', { executionContextId: 9 });
    log(9, 'destroyed', script);
    context(1, 10);
    emit(1, 'Runtime.executionContextsCleared', {});
    log(10, 'previous document', script);
    expect(await tail()).toMatchObject({
      entries: ['inline', 'cdn', 'local exception'].map((text) => ({
        text,
        origin: 'https://example.com',
      })),
    });
  });

  function confirm(tabId: number) {
    emit(tabId, 'Page.javascriptDialogOpening', { type: 'confirm', url: 'https://example.com' });
  }

  it('uses browser timestamps and rejects console history on opt-in and restart', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const log = (timestamp: number, value: string) =>
      emit(1, 'Runtime.consoleAPICalled', {
        type: 'error',
        executionContextId: 7,
        timestamp,
        args: [{ value }],
      });
    const exception = (timestamp: number, text: string) =>
      emit(1, 'Runtime.exceptionThrown', {
        timestamp,
        exceptionDetails: { executionContextId: 7, text },
      });
    try {
      const first = await toolsWithSettings({ captureConsole: false });
      await first.setSettings({ captureConsole: true });
      await first.runTool('console_tail', { tabId: 1 });
      context(1, 7);
      clock.mockReturnValue(1500);
      log(999, 'before opt-in');
      exception(990, 'old exception');
      log(1001.5, 'new');
      exception(1020, 'new exception');
      expect(await first.runTool('console_tail', { tabId: 1 })).toMatchObject({
        entries: [
          { text: 'new', ts: 1001.5 },
          { text: 'new exception', ts: 1020 },
        ],
      });

      vi.resetModules();
      listeners = [];
      settingsListeners = [];
      const fresh = await toolsWithSettings({ captureConsole: true });
      vi.mocked(chrome.debugger.attach).mockRejectedValue(new Error('already attached'));
      await fresh.runTool('console_tail', { tabId: 1 });
      context(1, 7);
      clock.mockReturnValue(2000);
      log(1001.5, 'new'); // replayed by Runtime.enable
      exception(1020, 'new exception');
      log(1540, 'after restart');
      expect(await fresh.runTool('console_tail', { tabId: 1 })).toMatchObject({
        entries: [{ text: 'after restart', ts: 1540 }],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('recovers console contexts on the first attach to a surviving session', async () => {
    const { runTool } = await toolsWithSettings({ captureConsole: true });
    vi.mocked(chrome.debugger.attach).mockRejectedValue(new Error('already attached'));
    let enabled = true;
    sendCommand.mockImplementation((_target, method) => {
      if (method === 'Runtime.disable') enabled = false;
      if (method === 'Runtime.enable' && !enabled) {
        enabled = true;
        context(1, 7);
      }
      return Promise.resolve({});
    });
    await runTool('console_tail', { tabId: 1 });
    emit(1, 'Runtime.consoleAPICalled', {
      type: 'warning',
      executionContextId: 7,
      args: [{ value: 'after restart' }],
    });
    expect(await runTool('console_tail', { tabId: 1 })).toMatchObject({
      entries: [{ text: 'after restart' }],
    });
    expect(sent(1).filter((m) => m === 'Runtime.disable')).toHaveLength(1);
  });

  it.each([{ handleDialogs: false }, { paused: true }])(
    'revokes idle dialogs and pending answers synchronously on %j',
    async (off) => {
      const { runTool, setSettings } = await toolsWithSettings({ handleDialogs: true });
      const dialogs = await import('../src/tools/dialog-capture.js');
      const arm = () => runTool('handle_dialog', { tabId: 1, action: 'accept' });
      expect(await arm()).toMatchObject({ armed: { action: 'accept' } });
      await runTool('handle_dialog', { tabId: 2 });
      sendCommand.mockClear();
      await setSettings(off);
      expect(dialogs.getArmedDialog(1)).toBeUndefined();
      confirm(1);
      confirm(2);
      expect(sent(1)).toEqual(['Page.disable']);
      expect(sent(2)).toEqual(['Page.disable']);
      await dialogs.ensureDialogCapture(1); // stale attach
      expect(sent(1)).not.toContain('Page.enable');
      await setSettings({ handleDialogs: true, paused: false });
      expect(await runTool('handle_dialog', { tabId: 1 })).toMatchObject({ armed: null });
      confirm(1);
      await arm();
      confirm(1);
      confirm(1);
      expect(
        sendCommand.mock.calls
          .filter(([, method]) => method === 'Page.handleJavaScriptDialog')
          .map(([, , params]) => params.accept),
      ).toEqual([false, true, false]);
    },
  );

  it('keeps errors logged while the first attach is still being set up', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const { runTool } = await toolsWithSettings({ captureConsole: true });
      vi.mocked(chrome.debugger.attach).mockImplementation(async () => {
        clock.mockReturnValue(1010);
      });
      await runTool('console_tail', { tabId: 1 });
      context(1, 7);
      const log = (timestamp: number, value: string) =>
        emit(1, 'Runtime.consoleAPICalled', {
          type: 'error',
          executionContextId: 7,
          timestamp,
          args: [{ value }],
        });
      log(999, 'before the attach');
      log(1005, 'page start-up');
      clock.mockReturnValue(500); // the system clock was corrected
      log(500, 'after the correction');
      expect(await runTool('console_tail', { tabId: 1 })).toMatchObject({
        entries: [{ text: 'page start-up' }, { text: 'after the correction' }],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([{ handleDialogs: false }, { paused: true }])(
    'a handle_dialog call queued before %j cannot enable or arm after resume',
    async (off) => {
      const { runTool, setSettings } = await toolsWithSettings({ handleDialogs: true });
      const { onTab } = await import('../src/tools/tab-chain.js');
      const gate = deferred<void>();
      const held = onTab(1, () => gate.promise);
      const arm = () => runTool('handle_dialog', { tabId: 1, action: 'accept' });
      const pending = arm();
      await flush();
      await setSettings(off);
      await setSettings({ handleDialogs: true, paused: false });
      gate.resolve();
      await held;
      expect(await pending).toMatchObject({ armed: null });
      expect(sent(1)).not.toContain('Page.enable');
      expect(await arm()).toMatchObject({ armed: { action: 'accept' } });
    },
  );

  it.each([
    { handleDialogs: true, paused: false, answers: [false, true] },
    { handleDialogs: false, paused: false, answers: [] },
    { handleDialogs: true, paused: true, answers: [] },
  ])(
    'checks startup settings before answering a surviving idle session %j',
    async ({ handleDialogs, paused, answers }) => {
      const read = deferred<object>();
      Object.assign(chrome.storage, { local: { get: () => read.promise } });
      (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
      confirm(7);
      expect(sendCommand).not.toHaveBeenCalled();
      read.resolve({ sallyport_settings: { handleDialogs, paused } });
      await flush();
      emit(7, 'Page.javascriptDialogOpening', { type: 'alert' });
      await flush();
      expect(
        sendCommand.mock.calls
          .filter(([, method]) => method === 'Page.handleJavaScriptDialog')
          .map(([, , params]) => params.accept),
      ).toEqual(answers);
      expect(sent(7)).not.toContain('Page.enable');
    },
  );

  it('never gives the answer for one dialog to the next after a worker restart', async () => {
    const read = deferred<object>();
    Object.assign(chrome.storage, { local: { get: () => read.promise } });
    (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
    emit(7, 'Page.javascriptDialogOpening', { type: 'alert' });
    emit(7, 'Page.javascriptDialogClosed', { result: true }); // the person was faster
    confirm(7);
    read.resolve({ sallyport_settings: { handleDialogs: true } });
    await flush();
    expect(sendCommand.mock.calls).toEqual([
      [{ tabId: 7 }, 'Page.handleJavaScriptDialog', { accept: false }],
    ]);
  });

  it('does not revive a session that ended while the startup settings were read', async () => {
    const read = deferred<object>();
    Object.assign(chrome.storage, { local: { get: () => read.promise } });
    (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
    const dialogs = await import('../src/tools/dialog-capture.js');
    confirm(7);
    dialogs.clearDialogs(7);
    read.resolve({ sallyport_settings: { handleDialogs: true } });
    await flush();
    expect(sendCommand).not.toHaveBeenCalled();
    await dialogs.ensureDialogCapture(7);
    expect(sent(7)).toEqual(['Page.enable']);
  });

  it('revokes surviving debugger sessions after a worker restart without attaching to any tab', async () => {
    const { setSettings } = await toolsWithSettings({ handleDialogs: true });
    chrome.debugger.getTargets = vi
      .fn()
      .mockResolvedValue([
        { tabId: 7, attached: true },
        { tabId: 8, attached: false },
        { attached: true },
      ]);
    await setSettings({ handleDialogs: false });
    confirm(7);
    await flush();
    expect(sent(7)).toEqual(['Page.disable']);
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('revokes on worker startup when the popup switched handling off before wake-up', async () => {
    chrome.debugger.getTargets = vi.fn().mockResolvedValue([{ tabId: 7, attached: true }]);
    await toolsWithSettings({ handleDialogs: false });
    await flush();
    confirm(7);
    expect(sent(7)).toEqual(['Page.disable']);
  });

  it('a late target list cannot revoke a new opt-in, and a late enable cannot re-arm', async () => {
    const targets = deferred<object[]>();
    chrome.debugger.getTargets = vi.fn().mockReturnValue(targets.promise);
    const { runTool, setSettings } = await toolsWithSettings({ handleDialogs: true });
    const enable = deferred<object>();
    const started = deferred<void>();
    sendCommand.mockImplementation((_target, method) => {
      if (method === 'Page.enable') {
        started.resolve();
        return enable.promise;
      }
      return Promise.resolve({});
    });
    const pending = runTool('handle_dialog', { tabId: 1, action: 'accept' });
    await started.promise;
    await setSettings({ handleDialogs: false });
    await setSettings({ handleDialogs: true });
    // Another call has already started a new capture on this tab.
    sendCommand.mockResolvedValue({});
    await (await import('../src/tools/cdp.js')).attach(1);
    enable.resolve({});
    expect(await pending).toMatchObject({ armed: null });
    await runTool('handle_dialog', { tabId: 2, action: 'accept' });
    targets.resolve([{ tabId: 2, attached: true }]);
    await flush();
    confirm(2);
    expect(sent(2)).not.toContain('Page.disable');
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 2 }, 'Page.handleJavaScriptDialog', {
      accept: true,
    });
  });

  function response(tabId: number, requestId = 'request-1') {
    emit(tabId, 'Network.requestWillBeSent', {
      requestId,
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.com/data' },
    });
    emit(tabId, 'Network.responseReceived', {
      requestId,
      response: { status: 200, mimeType: 'application/json' },
    });
    emit(tabId, 'Network.loadingFinished', { requestId, encodedDataLength: 10 });
  }

  for (const kind of ['console', 'network'] as const) {
    async function harness() {
      if (kind === 'console') {
        const capture = await import('../src/tools/console-capture.js');
        return {
          enable: capture.ensureConsoleCapture,
          clear: capture.clearConsole,
          read: capture.readConsole,
          emit: (tabId: number) => {
            context(tabId, 1);
            emit(tabId, 'Runtime.consoleAPICalled', {
              type: 'error',
              executionContextId: 1,
              args: [{ value: 'message' }],
              stackTrace: { callFrames: [{ url: 'https://example.com/app.js' }] },
            });
          },
        };
      }
      const capture = await import('../src/tools/network-capture.js');
      return {
        enable: capture.ensureNetworkCapture,
        clear: capture.clearNetwork,
        read: capture.readNetwork,
        emit: response,
      };
    }

    it(`${kind}: ignores events before opt-in and after cleanup`, async () => {
      const capture = await harness();
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toEqual([]);
      expect(sendCommand).not.toHaveBeenCalled();

      await capture.enable(1);
      capture.emit(1);
      capture.emit(2);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
      expect(capture.read(2)).toEqual([]);

      capture.clear(1);
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toEqual([]);
    });

    it(`${kind}: a failed old enable cannot disable a new capture`, async () => {
      const capture = await harness();
      const old = deferred<object>();
      sendCommand.mockReturnValueOnce(old.promise);
      const first = capture.enable(1);
      capture.clear(1);
      await capture.enable(1);
      old.reject(new Error('old attachment gone'));
      await first;
      await capture.enable(1);
      expect(sendCommand).toHaveBeenCalledTimes(2);
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
    });

    it(`${kind}: failed enable discards replayed events and allows retry`, async () => {
      const capture = await harness();
      const enabling = deferred<object>();
      sendCommand.mockReturnValueOnce(enabling.promise);
      const first = capture.enable(1);
      capture.emit(1);
      await Promise.resolve();
      enabling.reject(new Error('enable failed'));
      await first;
      expect(capture.read(1)).toEqual([]);
      await capture.enable(1);
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
    });

    it(`${kind}: opt-out clears idle tabs and rejects an attach with stale settings`, async () => {
      const capture = await harness();
      (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
      await capture.enable(1);
      await capture.enable(2);
      capture.emit(1);
      capture.emit(2);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
      expect(capture.read(2)).toHaveLength(1);
      changeSettings({
        captureConsole: true,
        captureNetwork: true,
        [`capture${kind === 'console' ? 'Console' : 'Network'}`]: false,
      });
      expect(capture.read(1)).toEqual([]);
      expect(capture.read(2)).toEqual([]);
      sendCommand.mockClear();
      await capture.enable(1);
      capture.emit(1);
      await Promise.resolve();
      expect(sendCommand).not.toHaveBeenCalled();
      expect(capture.read(1)).toEqual([]);

      changeSettings({ captureConsole: true, captureNetwork: true });
      expect(sendCommand).not.toHaveBeenCalled();
      await capture.enable(1);
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
    });

    it(`${kind}: unrelated storage events preserve capture, removing settings revokes it`, async () => {
      const capture = await harness();
      (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
      await capture.enable(1);
      changeSettings({}, 'session');
      changeSettings({}, 'local', 'sallyport_audit');
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toHaveLength(1);
      changeSettings(undefined);
      expect(capture.read(1)).toEqual([]);
      await capture.enable(1);
      capture.emit(1);
      await Promise.resolve();
      expect(capture.read(1)).toEqual([]);
    });
  }

  it.each([false, true])(
    'discards an old response body after cleanup (re-enabled: %s)',
    async (reenable) => {
      const capture = await import('../src/tools/network-capture.js');
      await capture.ensureNetworkCapture(1);
      const body = deferred<object>();
      sendCommand.mockReturnValueOnce(body.promise);
      response(1);
      capture.clearNetwork(1);
      if (reenable) await capture.ensureNetworkCapture(1);
      body.resolve({ body: 'old private data', base64Encoded: false });
      await Promise.resolve();
      expect(capture.readNetwork(1)).toEqual([]);
      if (reenable) {
        sendCommand.mockResolvedValue({ body: 'new data', base64Encoded: false });
        response(1);
        await Promise.resolve();
        expect(capture.readNetwork(1).map((entry) => entry.body)).toEqual(['new data']);
      }
    },
  );

  it('network: a giant url is stored clipped, with the origin of the FULL url', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    const big = (host: string) =>
      'https://' + 'u'.repeat(capture.NETWORK_MAX_URL + 100) + '@' + host + '/data';
    emit(1, 'Network.requestWillBeSent', {
      requestId: 'r',
      type: 'Fetch',
      request: { method: 'GET', url: big('first.example.com') },
    });
    // The redirect target is what the entry must be judged by.
    emit(1, 'Network.responseReceived', {
      requestId: 'r',
      response: { url: big('api.example.com'), status: 200, mimeType: 'image/png' },
    });
    emit(1, 'Network.loadingFinished', { requestId: 'r', encodedDataLength: 10 });
    const [entry] = capture.readNetwork(1);
    expect(entry.origin).toBe('https://api.example.com');
    expect(entry.url.length).toBe(capture.NETWORK_MAX_URL);
    expect(entry.urlTruncated).toBe(true);
  });

  it('opt-out invalidates a pending body even if capture is turned back on', async () => {
    const capture = await import('../src/tools/network-capture.js');
    (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
    await capture.ensureNetworkCapture(1);
    const body = deferred<object>();
    sendCommand.mockReturnValueOnce(body.promise);
    response(1);
    changeSettings({ captureNetwork: false });
    changeSettings({ captureNetwork: true });
    await capture.ensureNetworkCapture(1);
    body.resolve({ body: 'old private data' });
    await Promise.resolve();
    expect(capture.readNetwork(1)).toEqual([]);
  });

  it('queues body reads past the per-tab limit instead of dropping them, without blocking another tab', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    await capture.ensureNetworkCapture(2);
    sendCommand.mockClear();
    const bodies = Array.from({ length: capture.NETWORK_MAX_BODY_READS_PER_TAB }, () =>
      deferred<object>(),
    );
    for (const [i, body] of bodies.entries()) {
      sendCommand.mockReturnValueOnce(body.promise);
      response(1, `request-${i}`);
    }
    response(1, 'queued');
    // The fifth read WAITS — it is neither started nor written off.
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS_PER_TAB);
    expect(capture.readNetwork(1).at(-1)).toMatchObject({ bodyPending: true, status: 200 });
    expect(capture.readNetwork(1).at(-1)?.bodyOmitted).toBeUndefined();
    // Another tab is not held up by tab 1's queue.
    response(2);
    await Promise.resolve();
    expect(capture.readNetwork(2)).toHaveLength(1);
    expect(capture.readNetwork(2)[0].bodyOmitted).toBeUndefined();

    // A slot frees (even by failure) → the queued read runs and lands its body.
    sendCommand.mockResolvedValue({ body: 'queued body' });
    bodies[0].reject(new Error('body evicted'));
    await flush();
    // 4 for tab 1's first wave, 1 for tab 2, and now the drained fifth.
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS_PER_TAB + 2);
    expect(capture.readNetwork(1).at(-1)).toMatchObject({ body: 'queued body' });
    expect(capture.readNetwork(1).at(-1)?.bodyPending).toBeUndefined();
    for (const body of bodies.slice(1)) body.resolve({ body: 'earlier' });
    await flush();
    expect(capture.readNetwork(1).filter((entry) => entry.body === 'earlier')).toHaveLength(
      capture.NETWORK_MAX_BODY_READS_PER_TAB - 1,
    );
  });

  it('reads a whole burst of simultaneous responses, in order, with only the concurrency capped', async () => {
    // The dashboard case: many widget XHRs finish before the first body read
    // returns. Every body must still arrive.
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    sendCommand.mockClear();
    sendCommand.mockImplementation(async (_target: unknown, _method: string, params: unknown) => ({
      body: `body of ${(params as { requestId: string }).requestId}`,
    }));
    const burst = 3 * capture.NETWORK_MAX_BODY_READS_PER_TAB;
    for (let i = 0; i < burst; i++) response(1, `widget-${i}`);
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS_PER_TAB);
    await flush();
    expect(sendCommand).toHaveBeenCalledTimes(burst);
    const rows = capture.readNetwork(1);
    expect(rows.map((row) => row.body)).toEqual(
      Array.from({ length: burst }, (_, i) => `body of widget-${i}`),
    );
    expect(rows.some((row) => row.bodyOmitted || row.bodyPending)).toBe(false);
  });

  it("answers capture_busy only when a tab's queue itself overflows, and skips reads for evicted entries", async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    sendCommand.mockClear();
    const inFlight = Array.from({ length: capture.NETWORK_MAX_BODY_READS_PER_TAB }, () =>
      deferred<object>(),
    );
    for (const [i, body] of inFlight.entries()) {
      sendCommand.mockReturnValueOnce(body.promise);
      response(1, `inflight-${i}`);
    }
    for (let i = 0; i < capture.NETWORK_MAX_QUEUED_BODY_READS; i++) response(1, `queued-${i}`);
    response(1, 'overflow');
    const rows = capture.readNetwork(1);
    expect(rows).toHaveLength(capture.NETWORK_MAX_ENTRIES);
    expect(rows.at(-1)).toMatchObject({ bodyOmitted: true, bodyOmissionReason: 'capture_busy' });
    expect(rows.at(-2)).toMatchObject({ bodyPending: true });
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS_PER_TAB);

    // Draining: entries the ring evicted while they waited are never read;
    // everything still in the ring gets its body.
    sendCommand.mockResolvedValue({ body: 'late' });
    for (const body of inFlight) body.resolve({ body: 'first' });
    await flush();
    const after = capture.readNetwork(1);
    const stillQueuedInRing = after.filter((row) => row.url && !row.bodyOmitted).length;
    expect(sendCommand).toHaveBeenCalledTimes(
      capture.NETWORK_MAX_BODY_READS_PER_TAB + stillQueuedInRing,
    );
    expect(after.slice(0, -1).every((row) => row.body === 'late')).toBe(true);
    expect(after.some((row) => row.bodyPending)).toBe(false);
  });

  it('retains the global read limit across cleanup and drains the queue when old calls finish', async () => {
    const capture = await import('../src/tools/network-capture.js');
    const bodies = Array.from({ length: capture.NETWORK_MAX_BODY_READS }, () => deferred<object>());
    const tabCount = Math.ceil(
      capture.NETWORK_MAX_BODY_READS / capture.NETWORK_MAX_BODY_READS_PER_TAB,
    );
    for (let tab = 0; tab <= tabCount; tab++) await capture.ensureNetworkCapture(tab);
    sendCommand.mockClear();
    for (const [i, body] of bodies.entries()) {
      sendCommand.mockReturnValueOnce(body.promise);
      response(Math.floor(i / capture.NETWORK_MAX_BODY_READS_PER_TAB), `request-${i}`);
    }
    for (let tab = 0; tab < tabCount; tab++) capture.clearNetwork(tab);
    response(tabCount, 'waiting');
    // Cleanup does not free slots Chrome has not answered yet: the new read waits.
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS);
    expect(capture.readNetwork(tabCount)[0]).toMatchObject({ bodyPending: true });
    sendCommand.mockResolvedValue({ body: 'available again' });
    for (const body of bodies) body.resolve({ body: 'discarded' });
    await flush();
    for (let tab = 0; tab < tabCount; tab++) expect(capture.readNetwork(tab)).toEqual([]);
    expect(capture.readNetwork(tabCount)[0]?.body).toBe('available again');
  });

  it('keeps completion order and returns snapshots unaffected by later body reads', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    const first = deferred<object>();
    const second = deferred<object>();
    sendCommand.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    response(1, 'first');
    response(1, 'second');
    const snapshot = capture.readNetwork(1);
    expect(snapshot.map((entry) => entry.bodyPending)).toEqual([true, true]);
    second.resolve({ body: 'second' });
    await Promise.resolve();
    first.resolve({ body: 'first' });
    await Promise.resolve();
    expect(capture.readNetwork(1).map((entry) => entry.body)).toEqual(['first', 'second']);
    expect(capture.readNetwork(1).some((entry) => entry.bodyPending)).toBe(false);
    expect(snapshot.map((entry) => entry.body)).toEqual([undefined, undefined]);
  });

  it('does not resurrect a ring entry evicted while its body was pending', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    const old = deferred<object>();
    sendCommand.mockReturnValueOnce(old.promise);
    response(1, 'old');
    for (let i = 0; i < capture.NETWORK_MAX_ENTRIES; i++) {
      response(1, `new-${i}`);
      await Promise.resolve();
    }
    old.resolve({ body: 'evicted' });
    await Promise.resolve();
    expect(capture.readNetwork(1)).toHaveLength(capture.NETWORK_MAX_ENTRIES);
    expect(capture.readNetwork(1).some((entry) => entry.body === 'evicted')).toBe(false);
  });

  it('bounds retained bodies across tabs in WIRE bytes and releases capacity on cleanup', async () => {
    const capture = await import('../src/tools/network-capture.js');
    // NETWORK_MAX_BODY wire bytes each (the two JSON quotes included), so the
    // per-tab and total caps divide evenly and the arithmetic below is exact.
    const payload = 'x'.repeat(capture.NETWORK_MAX_BODY - 2);
    const perBody = capture.bodyWireBytes(payload);
    expect(perBody).toBe(capture.NETWORK_MAX_BODY);
    const perTab = capture.NETWORK_BODY_CACHE_PER_TAB / perBody;
    const tabCount = capture.NETWORK_BODY_CACHE_TOTAL / capture.NETWORK_BODY_CACHE_PER_TAB;
    expect(Number.isInteger(perTab) && Number.isInteger(tabCount)).toBe(true);
    for (let tab = 0; tab <= tabCount; tab++) await capture.ensureNetworkCapture(tab);
    sendCommand.mockResolvedValue({ body: payload });
    for (let tab = 0; tab < tabCount; tab++) {
      for (let i = 0; i < perTab + 1; i++) {
        response(tab, `request-${i}`);
        await Promise.resolve();
      }
      const rows = capture.readNetwork(tab);
      expect(rows[0].bodyOmissionReason).toBe('cache_limit');
      expect(rows.reduce((sum, row) => sum + (row.body ? perBody : 0), 0)).toBe(
        capture.NETWORK_BODY_CACHE_PER_TAB,
      );
    }
    response(tabCount);
    await Promise.resolve();
    expect(capture.readNetwork(tabCount)[0].bodyOmissionReason).toBe('cache_limit');
    const beforeCleanup = capture.readNetwork(0);
    capture.clearNetwork(0);
    response(tabCount, 'after-cleanup');
    await Promise.resolve();
    expect(capture.readNetwork(tabCount).at(-1)?.body).toBe(payload);
    expect(beforeCleanup.at(-1)?.body).toBe(payload); // old results are immutable snapshots
  });

  /** Every CDP command sent so far, as `method` or `method(objectGroup)`, for one tab. */
  function sent(tabId: number): string[] {
    return sendCommand.mock.calls
      .filter(([target]) => (target as { tabId?: number }).tabId === tabId)
      .map(([, method, params]) => {
        const group = (params as { objectGroup?: string } | undefined)?.objectGroup;
        return group ? `${method as string}(${group})` : (method as string);
      });
  }

  it('enables Network with bounded capture buffers and never touches durable messages', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Network.enable', {
      maxTotalBufferSize: capture.NETWORK_MAX_TOTAL_BUFFER,
      maxResourceBufferSize: capture.NETWORK_MAX_RESOURCE_BUFFER,
    });
    // An explicit enableDurableMessages:false would switch durable collection
    // off for the whole profile.
    const params = sendCommand.mock.calls[0][2] as Record<string, unknown>;
    expect('enableDurableMessages' in params).toBe(false);
  });

  it('caps body reads in flight at sixteen across all tabs', async () => {
    const capture = await import('../src/tools/network-capture.js');
    expect(capture.NETWORK_MAX_BODY_READS).toBe(16);
    expect(capture.NETWORK_MAX_BODY_READS_PER_TAB).toBe(4);
    for (let tab = 0; tab < 5; tab++) await capture.ensureNetworkCapture(tab);
    sendCommand.mockClear();
    sendCommand.mockReturnValue(new Promise(() => undefined));
    for (let tab = 0; tab < 5; tab++) {
      for (let i = 0; i < capture.NETWORK_MAX_BODY_READS_PER_TAB; i++) response(tab, `r-${i}`);
    }
    // Four tabs fill the global cap; the fifth tab's reads wait.
    expect(sendCommand).toHaveBeenCalledTimes(capture.NETWORK_MAX_BODY_READS);
    expect(capture.readNetwork(4).every((row) => row.bodyPending)).toBe(true);
  });

  it.each([
    ['No resource with given identifier found', 'unavailable'],
    ['No data found for resource with given identifier', 'unavailable'],
    ['Request content was evicted from inspector cache', 'unavailable'],
    ['Debugger is not attached to the tab with id: 1.', undefined],
  ])('a body read rejected with "%s" reports reason %s', async (message, reason) => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    sendCommand.mockRejectedValueOnce(new Error(message));
    response(1);
    await flush();
    const [row] = capture.readNetwork(1);
    expect(row.body).toBeUndefined();
    expect(row.bodyPending).toBeUndefined();
    expect(row.bodyOmissionReason).toBe(reason);
    expect(row.bodyOmitted).toBe(reason ? true : undefined);
  });

  it('an unavailable-body answer for a capture that already ended changes nothing', async () => {
    const capture = await import('../src/tools/network-capture.js');
    await capture.ensureNetworkCapture(1);
    const body = deferred<object>();
    sendCommand.mockReturnValueOnce(body.promise);
    response(1);
    const before = capture.readNetwork(1);
    capture.clearNetwork(1);
    await capture.ensureNetworkCapture(1);
    body.reject(new Error('No resource with given identifier found'));
    await flush();
    expect(capture.readNetwork(1)).toEqual([]);
    expect(before[0].bodyOmissionReason).toBeUndefined();
  });

  it('opt-out narrows the CDP footprint at once, on exactly the tabs that captured', async () => {
    const network = await import('../src/tools/network-capture.js');
    const consoleCapture = await import('../src/tools/console-capture.js');
    (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
    await network.ensureNetworkCapture(1);
    await network.ensureNetworkCapture(2);
    await consoleCapture.ensureConsoleCapture(1);
    sendCommand.mockClear();

    changeSettings({ captureConsole: false, captureNetwork: false });
    // Dispatched synchronously, before the handler returns.
    expect(sent(1)).toEqual([
      'Runtime.releaseObjectGroup(console)',
      'Runtime.disable',
      'Network.disable',
    ]);
    expect(sent(2)).toEqual(['Network.disable']);
    // Never the shared-store wipe that would empty the human's DevTools console.
    expect(sendCommand.mock.calls.some(([, m]) => m === 'Runtime.discardConsoleEntries')).toBe(
      false,
    );

    // A second "off" has nothing left to revoke.
    sendCommand.mockClear();
    changeSettings({ captureConsole: false, captureNetwork: false });
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('opt-out swallows a failing revoke (tab gone, not ours)', async () => {
    const network = await import('../src/tools/network-capture.js');
    const consoleCapture = await import('../src/tools/console-capture.js');
    await network.ensureNetworkCapture(1);
    await consoleCapture.ensureConsoleCapture(1);
    sendCommand.mockRejectedValue(new Error('No tab with given id 1'));
    await expect(network.releaseNetworkCapture(1)).resolves.toBeUndefined();
    await expect(consoleCapture.releaseConsoleCapture(1)).resolves.toBeUndefined();
  });

  for (const kind of ['console', 'network'] as const) {
    it(`${kind}: a late enable cannot outlive an opt-out`, async () => {
      const capture =
        kind === 'console'
          ? await import('../src/tools/console-capture.js')
          : await import('../src/tools/network-capture.js');
      const enable =
        'ensureConsoleCapture' in capture
          ? capture.ensureConsoleCapture
          : capture.ensureNetworkCapture;
      (await import('../src/tools/capture-settings.js')).installCaptureSettingsListener();
      const enabling = deferred<object>();
      sendCommand.mockReturnValueOnce(enabling.promise);
      const first = enable(1);
      changeSettings({ captureConsole: false, captureNetwork: false });
      enabling.resolve({});
      await first;
      // The disable went on the pipe AFTER the enable, so the session ends disabled.
      const methods = sent(1);
      const domain = kind === 'console' ? 'Runtime' : 'Network';
      expect(methods.indexOf(`${domain}.enable`)).toBeLessThan(
        methods.indexOf(`${domain}.disable`),
      );
      // ...and the generation token keeps the resolved enable from recording.
      if (kind === 'console') {
        context(1, 1);
        emit(1, 'Runtime.consoleAPICalled', {
          type: 'error',
          executionContextId: 1,
          args: [{ value: 'late' }],
          stackTrace: { callFrames: [{ url: 'https://example.com/app.js' }] },
        });
      } else {
        response(1);
      }
      await flush();
      const read = 'readConsole' in capture ? capture.readConsole : capture.readNetwork;
      expect(read(1)).toEqual([]);
    });
  }

  describe("attach()'s off path", () => {
    let attachDone: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      attachDone = vi.fn();
      const g = globalThis as unknown as { chrome: Record<string, Record<string, unknown>> };
      g.chrome.debugger.attach = vi.fn().mockResolvedValue(undefined);
      g.chrome.storage.local = {
        get: vi.fn().mockResolvedValue({ sallyport_settings: { keepAwake: false } }),
      };
    });

    it('revokes once per attachment, again after a detach, and never waits for the renderer', async () => {
      const cdp = await import('../src/tools/cdp.js');
      // A renderer that never answers the revoke must not hold up the tool call.
      sendCommand.mockImplementation((_t: unknown, method: string) =>
        method === 'Runtime.disable' || method === 'Network.disable'
          ? new Promise(() => undefined)
          : Promise.resolve({}),
      );
      await cdp.attach(1).then(attachDone);
      expect(attachDone).toHaveBeenCalled();
      const revoke = ['Runtime.releaseObjectGroup(console)', 'Runtime.disable', 'Network.disable'];
      expect(sent(1).filter((m) => revoke.includes(m))).toEqual(revoke);

      sendCommand.mockClear();
      await cdp.attach(1);
      await cdp.attach(1);
      expect(sent(1).filter((m) => revoke.includes(m))).toEqual([]);

      await cdp.detach(1);
      sendCommand.mockClear();
      await cdp.attach(1);
      expect(sent(1).filter((m) => revoke.includes(m))).toEqual(revoke);
    });

    it('never issues an enable while the settings are off', async () => {
      const cdp = await import('../src/tools/cdp.js');
      await cdp.attach(1);
      expect(sent(1).some((m) => m === 'Runtime.enable' || m === 'Network.enable')).toBe(false);
    });
  });

  it.each([false, true])(
    'explicit detach cleans state without an onDetach event (already gone: %s)',
    async (alreadyGone) => {
      const capture = await import('../src/tools/network-capture.js');
      const consoleCapture = await import('../src/tools/console-capture.js');
      const cdp = await import('../src/tools/cdp.js');
      await capture.ensureNetworkCapture(1);
      await consoleCapture.ensureConsoleCapture(1);
      response(1);
      context(1, 1);
      emit(1, 'Runtime.consoleAPICalled', {
        type: 'error',
        executionContextId: 1,
        args: [{ value: 'old log' }],
      });
      await Promise.resolve();
      cdp.recordEmulatedDsf(1, 2);
      expect(capture.readNetwork(1)).toHaveLength(1);
      expect(consoleCapture.readConsole(1)).toHaveLength(1);
      if (alreadyGone)
        vi.mocked(chrome.debugger.detach).mockRejectedValueOnce(new Error('not attached'));
      await cdp.detach(1);
      expect(capture.readNetwork(1)).toEqual([]);
      expect(consoleCapture.readConsole(1)).toEqual([]);
      expect(cdp.getEmulatedDsf(1)).toBeUndefined();
      // No browser event was emitted; the next attachment must enable again.
      sendCommand.mockClear();
      await consoleCapture.ensureConsoleCapture(1);
      emit(1, 'Runtime.consoleAPICalled', { type: 'error', executionContextId: 1 });
      expect(consoleCapture.readConsole(1)).toEqual([]);
      await capture.ensureNetworkCapture(1);
      expect(sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Network.enable', expect.anything());
    },
  );
});
