/**
 * The broker-mode epoch chokepoint in `runTool` (invariant #13, defence-in-depth).
 *
 * The daemon is the authoritative ownership gate, but it can't see that Chrome
 * recycled a tabId — so it keeps injecting the create-time `expectedEpoch` it
 * recorded, and `runTool` confirms it against the locally-minted epoch BEFORE
 * acting (→ `tab_gone` on mismatch). It also strips the broker-internal field so
 * neither the tool body nor the audit log ever sees it. These pin that wiring at
 * its real enforcement point; the helpers themselves are unit-tested separately
 * in ownership.test.ts, but only this proves they're wired correctly.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Hoisted so the vi.mock factory (itself hoisted above imports) can reference it.
const { clickStub } = vi.hoisted(() => ({ clickStub: vi.fn() }));

vi.mock('../src/storage.js', () => ({
  getSettings: vi.fn(async () => ({ paused: false })),
  appendAudit: vi.fn(async () => {}),
  redactAuditArgs: vi.fn((_name: string, args: Record<string, unknown>) => args),
}));

vi.mock('../src/tools/dom.js', () => ({
  click: clickStub,
  fill: vi.fn(),
  readText: vi.fn(),
}));

vi.mock('../src/tools/keyboard.js', () => ({
  keyType: vi.fn(),
  sendKeys: vi.fn(),
}));

import { runTool, BridgeError } from '../src/tools.js';
import { appendAudit, redactAuditArgs } from '../src/storage.js';
import { adoptOpenedTab, clearAllEpochs, mintEpoch } from '../src/tools/ownership.js';
import { keyType } from '../src/tools/keyboard.js';

beforeEach(() => {
  clearAllEpochs();
  clickStub.mockReset();
  clickStub.mockResolvedValue({ data: { ok: true } });
  vi.mocked(appendAudit).mockClear();
  vi.mocked(redactAuditArgs).mockClear();
  vi.mocked(keyType).mockReset();
});

describe('runTool epoch chokepoint', () => {
  it('runs the tool with the broker-internal epoch stripped when it matches', async () => {
    const epoch = mintEpoch(5);
    await runTool('click', { tabId: 5, expectedEpoch: epoch });

    expect(clickStub).toHaveBeenCalledOnce();
    const passed = clickStub.mock.calls[0][0];
    expect(passed).toEqual({ tabId: 5 }); // expectedEpoch removed before the tool sees it
    expect('expectedEpoch' in passed).toBe(false);
  });

  it('refuses with tab_gone and never runs the tool when the epoch mismatches', async () => {
    mintEpoch(5); // a DIFFERENT epoch than the daemon will claim
    await expect(
      runTool('click', { tabId: 5, expectedEpoch: 'stale-epoch' }),
    ).rejects.toMatchObject({ code: 'tab_gone' });
    expect(clickStub).not.toHaveBeenCalled();
  });

  it('refuses with tab_gone when the tab id was recycled (no minted epoch)', async () => {
    await expect(runTool('click', { tabId: 7, expectedEpoch: 'any' })).rejects.toMatchObject({
      code: 'tab_gone',
    });
    expect(clickStub).not.toHaveBeenCalled();
  });

  it('never leaks expectedEpoch into the audit log (success or refusal)', async () => {
    const epoch = mintEpoch(5);
    await runTool('click', { tabId: 5, expectedEpoch: epoch });
    await runTool('click', { tabId: 5, expectedEpoch: epoch });
    mintEpoch(8);
    await expect(runTool('click', { tabId: 8, expectedEpoch: 'wrong' })).rejects.toBeInstanceOf(
      Error,
    );

    for (const call of vi.mocked(appendAudit).mock.calls) {
      expect(JSON.stringify(call[0])).not.toContain('expectedEpoch');
    }
  });

  it('confirms nothing when no expectedEpoch is supplied (standalone path)', async () => {
    // No epoch injected by the daemon → the chokepoint is inert and the tool runs.
    await runTool('click', { tabId: 5 });
    expect(clickStub).toHaveBeenCalledOnce();
    expect(clickStub.mock.calls[0][0]).toEqual({ tabId: 5 });
  });
});

describe('runTool — force-redacts attempted secrets on password-probe failures', () => {
  it('force-redacts key_type.text when the tool throws password_field', async () => {
    vi.mocked(keyType).mockRejectedValueOnce(
      new BridgeError('password_field', 'key_type: focus is on <input type=password>'),
    );
    await expect(runTool('key_type', { tabId: 5, text: 'hunter2' })).rejects.toMatchObject({
      code: 'password_field',
    });
    const forceCall = vi
      .mocked(redactAuditArgs)
      .mock.calls.find(([, , opts]) => opts?.force === true);
    expect(forceCall).toBeDefined();
    expect(forceCall![0]).toBe('key_type');
  });

  it('force-redacts key_type.text when the probe fails closed with focus_probe_failed', async () => {
    // The CDP focus walk's fail-closed branch (keyboard.ts/focus.ts): we couldn't rule
    // OUT a password field, so the attempted text must not reach the audit
    // log any less than the confirmed password_field case does.
    vi.mocked(keyType).mockRejectedValueOnce(
      new BridgeError('focus_probe_failed', 'key_type: could not verify the focused field'),
    );
    await expect(runTool('key_type', { tabId: 5, text: 'hunter2' })).rejects.toMatchObject({
      code: 'focus_probe_failed',
    });
    const forceCall = vi
      .mocked(redactAuditArgs)
      .mock.calls.find(([, , opts]) => opts?.force === true);
    expect(forceCall).toBeDefined();
    expect(forceCall![0]).toBe('key_type');
  });

  it.each(['not_focusable', 'no_editable_focus', 'focus_moved', 'wrong_element'])(
    'force-redacts the attempted text on %s — fill refused before it could be vetted',
    async (code) => {
      vi.mocked(keyType).mockRejectedValueOnce(new BridgeError(code, 'refused'));
      await expect(runTool('key_type', { tabId: 5, text: 'hunter2' })).rejects.toMatchObject({
        code,
      });
      const forceCall = vi
        .mocked(redactAuditArgs)
        .mock.calls.find(([, , opts]) => opts?.force === true);
      expect(forceCall).toBeDefined();
    },
  );

  it('does NOT force-redact on unrelated tool failures', async () => {
    vi.mocked(keyType).mockRejectedValueOnce(new BridgeError('bad_args', 'key_type: missing text'));
    await expect(runTool('key_type', { tabId: 5, text: 'hunter2' })).rejects.toMatchObject({
      code: 'bad_args',
    });
    const forceCall = vi
      .mocked(redactAuditArgs)
      .mock.calls.find(([, , opts]) => opts?.force === true);
    expect(forceCall).toBeUndefined();
  });
});

describe('runTool reports tabs the PAGE opened', () => {
  it('folds an adopted popup into the result so the daemon can record it', async () => {
    // Until the daemon records it, the tab is ours browser-side and nameless to
    // every client: owner-scoped list_tabs hides it and any call naming it is
    // refused. The result is the same route navigate's own create takes.
    const epoch = mintEpoch(5, 'writer');
    clickStub.mockImplementation(async () => {
      // The page opens a tab while the click is running — this is what the
      // chrome.tabs.onCreated listener does in background.ts.
      adoptOpenedTab(6, 5);
      return { tabId: 5, data: { ok: true } };
    });

    const out = (await runTool('click', { tabId: 5, expectedEpoch: epoch })) as {
      openedTabs?: Array<{ tabId: number; epoch: string }>;
    };

    expect(out.openedTabs).toEqual([{ tabId: 6, epoch: expect.any(String) }]);
  });

  it('brackets the call, a failing one included', async () => {
    const epoch = mintEpoch(5, 'writer');
    const later = Date.now() + 60_000;
    clickStub.mockImplementationOnce(async () => {
      expect(adoptOpenedTab(6, 5, 'https://a.example/', later)).toBe(true);
      throw new Error('boom');
    });
    await expect(runTool('click', { tabId: 5, expectedEpoch: epoch })).rejects.toThrow('boom');
    expect(adoptOpenedTab(7, 5, 'https://b.example/', later)).toBe(false);
  });

  it('a call that only reads is no reason to adopt a tab', async () => {
    const epoch = mintEpoch(5, 'writer');
    await runTool('snapshot', { tabId: 5, expectedEpoch: epoch }).catch(() => undefined);
    // Cmd-clicked by the person a moment after the agent looked at the page.
    expect(adoptOpenedTab(6, 5, 'https://a.example/')).toBe(false);
  });

  it('says nothing when the page opened nothing', async () => {
    const epoch = mintEpoch(5, 'writer');
    const out = (await runTool('click', { tabId: 5, expectedEpoch: epoch })) as {
      openedTabs?: unknown;
    };
    expect(out.openedTabs).toBeUndefined();
  });

  it('reports an adoption once, not on every later call', async () => {
    const epoch = mintEpoch(5, 'writer');
    clickStub.mockImplementationOnce(async () => {
      adoptOpenedTab(6, 5);
      return { tabId: 5, data: { ok: true } };
    });
    clickStub.mockImplementation(async () => ({ tabId: 5, data: { ok: true } }));

    const first = (await runTool('click', { tabId: 5, expectedEpoch: epoch })) as {
      openedTabs?: unknown[];
    };
    const second = (await runTool('click', { tabId: 5, expectedEpoch: epoch })) as {
      openedTabs?: unknown[];
    };
    expect(first.openedTabs).toHaveLength(1);
    expect(second.openedTabs).toBeUndefined();
  });
});
