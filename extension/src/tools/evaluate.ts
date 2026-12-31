import { attach } from './cdp.js';
import { evaluateInDocument } from './document-gate.js';
import { BridgeError } from './errors.js';
import { awaitSettledTab, ensureEvaluateAllowed } from './gates.js';
import { resolveTab } from './tabs.js';
import type { Tool } from './types.js';

export const evaluate: Tool = async (args, ctx) => {
  const code = String(args.code || '');
  if (!code) throw new BridgeError('bad_args', 'evaluate: code required');
  const tab = await resolveTab(args);
  await ensureEvaluateAllowed(tab.url);
  await awaitSettledTab(tab, ctx?.startedAt);
  await attach(tab.id!);
  // Page code can await forever (`await new Promise(() => {})`): it is bounded,
  // or the per-tab call chain waits with it and every later call on the tab
  // queues behind a promise that never settles.
  const { out, url } = await evaluateInDocument(
    tab.id!,
    ctx?.startedAt,
    code,
    {
      spent: () =>
        new BridgeError(
          'evaluate_timeout',
          'evaluate: the call spent its time budget before the code was sent — nothing ran; retry',
        ),
      timedOut: () =>
        new BridgeError(
          'evaluate_timeout',
          'evaluate: the code did not settle in time (a promise that never resolves?) — the ' +
            'tab is free again; return sooner, or poll with wait_for',
        ),
    },
    ensureEvaluateAllowed,
  );
  if (out.exceptionDetails) {
    const msg = out.exceptionDetails.exception?.description ?? out.exceptionDetails.text;
    throw new BridgeError('eval_threw', msg);
  }
  return {
    tabId: tab.id,
    url,
    data: { type: out.result.type, value: out.result.value },
  };
};
