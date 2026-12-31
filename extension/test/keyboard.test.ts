import { describe, expect, it } from 'vitest';

import {
  ensureFocusUsable,
  ensureNotPasswordField,
  segmentTypesText,
} from '../src/tools/keyboard.js';

// The password gate on send_keys re-probes before every character-typing segment
// (after the first), so a `<focus-mover> secret` sequence can't land the
// credential in a password field the one-shot up-front probe never saw
// (invariant #5). segmentTypesText decides which segments deposit a character —
// deliberately NOT an enumeration of focus-movers, because Space/Enter activate
// the focused control and site JS can .focus() on any key.
describe('segmentTypesText', () => {
  it('is true for keys that deposit a character', () => {
    // letters, digits, space, enter/return all resolve to `text`.
    for (const k of ['s', 'A', '5', 'space', 'Space', 'enter', 'return', 'shift+a', 'shift+5']) {
      expect(segmentTypesText(k)).toBe(true);
    }
  });

  it('is false for navigation/edit keys that move focus or edit but type no char', () => {
    for (const k of [
      'tab',
      'Tab',
      'shift+tab',
      'escape',
      'esc',
      'backspace',
      'delete',
      'arrowup',
      'ArrowDown',
      'home',
      'end',
      'pageup',
      'pagedown',
      'f5',
    ]) {
      expect(segmentTypesText(k)).toBe(false);
    }
  });

  it('is false for command chords (a non-shift modifier is a command, not text)', () => {
    for (const k of ['mod+a', 'ctrl+c', 'cmd+v', 'alt+a', 'ctrl+shift+tab', 'ctrl+shift+a']) {
      expect(segmentTypesText(k)).toBe(false);
    }
  });

  it('resolves on the TERMINAL key of a chord', () => {
    expect(segmentTypesText('shift+a')).toBe(true); // shift is allowed; 'a' types
    expect(segmentTypesText('tab+a')).toBe(false); // 'tab' in a modifier slot => command
  });

  it('is empty/whitespace/unknown-key safe (fails closed to false)', () => {
    expect(segmentTypesText('')).toBe(false);
    expect(segmentTypesText('+')).toBe(false);
    expect(segmentTypesText('  s  ')).toBe(true);
    expect(segmentTypesText('  tab  ')).toBe(false);
    expect(segmentTypesText('notarealkey')).toBe(false); // resolveKey throws -> false
  });
});

type CDPResponder = (
  method: string,
  params?: Record<string, unknown>,
  source?: { tabId: number; sessionId?: string },
) => unknown;

const PAGE = 'https://app.example.com/';

function installCdpResponder(respond: CDPResponder): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: {
        async get() {
          return {
            sallyport_allowlist: [{ pattern: 'app.example.com', allowEvaluate: false, addedAt: 0 }],
          };
        },
      },
    },
    debugger: {
      async sendCommand(
        _source: { tabId: number },
        method: string,
        params?: Record<string, unknown>,
      ) {
        return respond(method, params, _source);
      },
    },
  };
}

const focusedAxNode = (backendDOMNodeId: number): Record<string, unknown> => ({
  backendDOMNodeId,
  properties: [{ name: 'focused', value: { type: 'boolean', value: true } }],
});

describe('ensureNotPasswordField — CDP focus walk', () => {
  it('blocks a password input focused inside a cross-origin child frame', async () => {
    installCdpResponder((method, params) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'top', url: PAGE },
            childFrames: [{ frame: { id: 'cross-origin-child', url: PAGE } }],
          },
        };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return params?.frameId === 'top'
          ? { nodes: [focusedAxNode(10)] }
          : { nodes: [focusedAxNode(20)] };
      }
      if (method === 'DOM.describeNode') {
        return params?.backendNodeId === 20
          ? { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } }
          : { node: { nodeName: 'IFRAME', attributes: [] } };
      }
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'key_type')).rejects.toMatchObject({
      code: 'password_field',
    });
  });

  it('routes a site-isolated OOPIF through its flat child session', async () => {
    const calls: Array<{ method: string; sessionId?: string }> = [];
    installCdpResponder((method, params, source) => {
      calls.push({ method, sessionId: source?.sessionId });
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'top', url: PAGE },
            childFrames: [{ frame: { id: 'oopif-target', url: PAGE } }],
          },
        };
      }
      if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'top') {
        return { nodes: [focusedAxNode(10)] };
      }
      if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'oopif-target') {
        throw new Error('Frame with the given frameId is not found');
      }
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'oopif-target', type: 'iframe' }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'child-session' };
      if (method === 'Accessibility.getFullAXTree' && source?.sessionId === 'child-session') {
        return { nodes: [focusedAxNode(20)] };
      }
      if (method === 'DOM.describeNode' && source?.sessionId === 'child-session') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } };
      }
      if (method === 'DOM.describeNode') return { node: { nodeName: 'IFRAME', attributes: [] } };
      if (method.startsWith('Accessibility.') && source?.sessionId === 'child-session') return {};
      if (method === 'Target.detachFromTarget') return {};
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'key_type')).rejects.toMatchObject({
      code: 'password_field',
    });
    expect(calls).toContainEqual({
      method: 'Accessibility.getFullAXTree',
      sessionId: 'child-session',
    });
    // The child's AXContext is freed by the enable+disable PAIR (a bare
    // disable is a no-op), sent back to back, before the session goes away.
    expect(calls.slice(-3)).toEqual([
      { method: 'Accessibility.enable', sessionId: 'child-session' },
      { method: 'Accessibility.disable', sessionId: 'child-session' },
      { method: 'Target.detachFromTarget', sessionId: undefined },
    ]);
  });

  it('pairs the child session AX state even when its query failed, and keeps the verdict', async () => {
    const calls: Array<{ method: string; sessionId?: string }> = [];
    installCdpResponder((method, params, source) => {
      calls.push({ method, sessionId: source?.sessionId });
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'top', url: PAGE },
            childFrames: [{ frame: { id: 'oopif', url: PAGE } }],
          },
        };
      }
      if (method === 'Accessibility.getFullAXTree' && source?.sessionId === 'child-session') {
        throw new Error('child renderer gone');
      }
      if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'top') {
        return { nodes: [focusedAxNode(10)] };
      }
      if (method === 'Accessibility.getFullAXTree') throw new Error('not in this target');
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'oopif', type: 'iframe' }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'child-session' };
      // The pair itself failing must change nothing either.
      if (method.startsWith('Accessibility.')) throw new Error('child renderer gone');
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'text'] } };
      }
      if (method === 'Target.detachFromTarget') return {};
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'key_type')).rejects.toMatchObject({
      code: 'focus_probe_failed',
    });
    expect(calls.slice(-3)).toEqual([
      { method: 'Accessibility.enable', sessionId: 'child-session' },
      { method: 'Accessibility.disable', sessionId: 'child-session' },
      { method: 'Target.detachFromTarget', sessionId: undefined },
    ]);
  });

  it('blocks a password input exposed by AX inside a closed shadow root', async () => {
    installCdpResponder((method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', url: PAGE } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: [focusedAxNode(30)] };
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'PASSWORD'] } };
      }
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'send_keys')).rejects.toMatchObject({
      code: 'password_field',
    });
  });

  it('allows a fully described focused text input', async () => {
    installCdpResponder((method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', url: PAGE } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: [focusedAxNode(40)] };
      if (method === 'DOM.describeNode') {
        return { node: { nodeName: 'INPUT', attributes: ['type', 'text'] } };
      }
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'key_type')).resolves.toBe(PAGE);
  });

  it('fails closed when any frame response is malformed', async () => {
    installCdpResponder((method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', url: PAGE } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: undefined };
      throw new Error(`unexpected command: ${method}`);
    });

    await expect(ensureNotPasswordField(1, false, 'key_type')).rejects.toMatchObject({
      code: 'focus_probe_failed',
    });
  });

  it('lets a password field through only with the explicit allowPassword override', async () => {
    installCdpResponder((method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', url: PAGE } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: [focusedAxNode(40)] };
      return { node: { nodeName: 'INPUT', attributes: ['type', 'password'] } };
    });
    await expect(ensureNotPasswordField(1, true, 'key_type')).resolves.toBe(PAGE);
  });
});

describe('key_type needs somewhere for the text to LAND', () => {
  /** One frame, one focused node, whatever DOM node the test names. */
  function focusOn(node: Record<string, unknown>): void {
    installCdpResponder((method, params) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top', url: PAGE } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: [focusedAxNode(10)] };
      if (method === 'DOM.describeNode') return { node };
      throw new Error(`unexpected command: ${method} ${JSON.stringify(params)}`);
    });
  }

  it('refuses when focus sits on <body> — the state right after a navigate', () => {
    // Input.insertText goes to whatever holds focus; body is not a password
    // field, so the gate passed it and the insert went nowhere while key_type
    // answered ok:true with the length it thought it had typed.
    focusOn({ nodeName: 'BODY', attributes: [] });
    return expect(
      ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type'),
    ).rejects.toMatchObject({ code: 'no_editable_focus' });
  });

  it('names what IS focused, because the fix is a click and not a retry', async () => {
    focusOn({ nodeName: 'BODY', attributes: [] });
    await expect(
      ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type'),
    ).rejects.toThrow(/<body>.*click the field first/s);
  });

  it('a read-only field gets advice that is not "click it again"', async () => {
    // A date picker's <input readonly> is already focused: re-clicking it
    // would refocus the same locked field and fail identically, forever.
    focusOn({ nodeName: 'INPUT', attributes: ['readonly', ''] });
    const err = ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type');
    await expect(err).rejects.toMatchObject({ code: 'no_editable_focus' });
    await expect(err).rejects.toThrow(/read-only or disabled/);
    await expect(err).rejects.not.toThrow(/click the field first/);
  });

  it('passes for a real text field', async () => {
    focusOn({ nodeName: 'INPUT', attributes: ['type', 'search'] });
    await expect(
      ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type'),
    ).resolves.toBe(PAGE);
  });

  it('still refuses a password field first, before the typable question', async () => {
    focusOn({ nodeName: 'INPUT', attributes: ['type', 'password'] });
    await expect(
      ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type'),
    ).rejects.toMatchObject({ code: 'password_field' });
  });

  it('checks typability even when the caller opted into password fields', async () => {
    // allowPassword used to skip the whole walk; the silent no-op it hides is
    // the same one either way.
    focusOn({ nodeName: 'BODY', attributes: [] });
    await expect(
      ensureFocusUsable(1, { allowPassword: true, requireTypable: true }, 'key_type'),
    ).rejects.toMatchObject({ code: 'no_editable_focus' });
  });

  it('send_keys is NOT held to it — a keystroke means something with nothing focused', async () => {
    // Escape, arrow navigation and a site's own single-key shortcuts all work
    // against the document; requiring an editable target would break them.
    focusOn({ nodeName: 'BODY', attributes: [] });
    await expect(ensureNotPasswordField(1, false, 'send_keys')).resolves.toBe(PAGE);
  });

  it('an unclassifiable node is still a probe failure, not a refusal to type', async () => {
    focusOn({ nodeName: 'INPUT', attributes: 'malformed' as unknown as string[] });
    await expect(
      ensureFocusUsable(1, { allowPassword: false, requireTypable: true }, 'key_type'),
    ).rejects.toMatchObject({ code: 'focus_probe_failed' });
  });
});
