/** Tool registry — the only public surface of `src/tools/*`.
 *
 * Background.ts imports `runTool`, `TOOL_NAMES`, `BridgeError` from here.
 * Implementations live in `src/tools/<module>.ts` so each file owns one
 * concern. Adding a new tool: write it as a `Tool` in a module, add an
 * entry below, write a matching MCP schema in the daemon. */

import { appendAudit, getSettings, redactAuditArgs, type AuditEntry } from './storage.js';
import { BridgeError } from './tools/errors.js';
import { ensureTimeLeft } from './tools/gates.js';
import {
  beginAction,
  CLIENT_GROUP_ARG,
  CLIENT_LABEL_ARG,
  confirmEpoch,
  EXPECTED_EPOCH_ARG,
  endAction,
  stripBrokerArgs,
  takeAdoptedTabs,
  touchTab,
} from './tools/ownership.js';
import { persistEpochs } from './tools/ownership-store.js';
import { releaseLateTabs, releaseTabs } from './tools/release.js';
import { loadRefMarks, persistRefMarks } from './tools/ref-store.js';
import { evaluate } from './tools/evaluate.js';
import { consoleTail } from './tools/console.js';
import { handleDialog } from './tools/dialog.js';
import { dialogRevocations } from './tools/dialog-capture.js';
import { click, fill, readText } from './tools/dom.js';
import { fetchInPage } from './tools/fetch.js';
import { find } from './tools/find.js';
import { historyGo } from './tools/history.js';
import { keyType, sendKeys } from './tools/keyboard.js';
import { hover, mouseClick } from './tools/mouse.js';
import { networkTail } from './tools/network.js';
import { printToPdf } from './tools/pdf.js';
import { reveal } from './tools/reveal.js';
import { screenshot } from './tools/screenshot.js';
import { selectOption } from './tools/select.js';
import { settle } from './tools/settle.js';
import { scroll } from './tools/scroll.js';
import { snapshot } from './tools/snapshot.js';
import { getState } from './tools/state.js';
import { closeTab, listTabs, navigate, reload } from './tools/tabs.js';
import { upload } from './tools/upload.js';
import { setViewport } from './tools/viewport.js';
import { onTab } from './tools/tab-chain.js';
import { waitFor } from './tools/wait.js';
import type { Tool } from './tools/types.js';

export { BridgeError } from './tools/errors.js';

const tools: Record<string, Tool> = {
  list_tabs: listTabs,
  navigate,
  reload,
  history_go: historyGo,
  close_tab: closeTab,
  snapshot,
  read_text: readText,
  get_state: getState,
  console_tail: consoleTail,
  network_tail: networkTail,
  handle_dialog: handleDialog,
  click,
  mouse_click: mouseClick,
  hover,
  fill,
  select_option: selectOption,
  key_type: keyType,
  send_keys: sendKeys,
  screenshot,
  set_viewport: setViewport,
  print_to_pdf: printToPdf,
  wait_for: waitFor,
  settle,
  find,
  reveal,
  scroll,
  evaluate,
  fetch_in_page: fetchInPage,
  upload,
};

export const TOOL_NAMES = Object.keys(tools);

/** Calls that only look, so a tab that opens meanwhile is not their doing
 * (`adoptOpenedTab`). A tool missing here counts as one that acts. */
const READ_ONLY = new Set([
  'list_tabs',
  'snapshot',
  'read_text',
  'get_state',
  'console_tail',
  'network_tail',
  'screenshot',
  'print_to_pdf',
  'wait_for',
  'settle',
  'find',
]);

/** Tools the DAEMON calls on its own initiative, never an agent. Kept out of
 * `tools` (and therefore out of `TOOL_NAMES` and the MCP catalogue) so the
 * advertised surface stays exactly what an agent may ask for. */
const internalTools: Record<string, Tool> = {
  _release_tabs: releaseTabs,
};

export async function runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const startedAt = Date.now();
  const dialogVersion = name === 'handle_dialog' ? dialogRevocations() : undefined;
  const settings = await getSettings();
  if (settings.paused) {
    throw new BridgeError('paused', 'Sallyport is paused — resume from the popup');
  }
  const tool = tools[name] ?? internalTools[name];
  if (!tool) throw new BridgeError('unknown_tool', `unknown tool: ${name}`);

  // Broker-mode ownership confirmation (invariant #13, defence-in-depth). The
  // daemon is the authoritative gate but injects the create-time epoch it
  // recorded for the owned tab; we confirm it matches what we minted before
  // acting, so a recycled Chrome tabId can't silently retarget us (tab_gone).
  // Strip the broker-internal fields so neither the tool nor the audit sees
  // them as ordinary arguments.
  const expectedEpoch = args[EXPECTED_EPOCH_ARG];
  const rawLabel = args[CLIENT_LABEL_ARG];
  const client = typeof rawLabel === 'string' && rawLabel ? rawLabel : undefined;
  const rawGroup = args[CLIENT_GROUP_ARG];
  const group = typeof rawGroup === 'string' && rawGroup ? rawGroup : undefined;
  const callArgs = stripBrokerArgs(args);

  const audit: AuditEntry = {
    ts: Date.now(),
    tool: name,
    // The private release key travels as `group`, not `clientGroup`.
    args:
      name === '_release_tabs'
        ? { tabs: callArgs.tabs, keep: callArgs.keep }
        : redactAuditArgs(name, callArgs),
    ok: false,
  };
  // Which session did this. With several agents driving one browser the audit
  // log is otherwise an unattributable interleaved stream — and losing the
  // serialisation that used to make it roughly chronological per session
  // removes even that weak proxy.
  if (client !== undefined) audit.client = client;
  const actsOn =
    typeof callArgs.tabId === 'number' && !READ_ONLY.has(name) ? callArgs.tabId : undefined;
  if (typeof callArgs.tabId === 'number') audit.tabId = callArgs.tabId;
  let used: number | undefined;
  let orderChanged = false;
  if (actsOn !== undefined) beginAction(actsOn);

  try {
    if (expectedEpoch !== undefined && typeof callArgs.tabId === 'number') {
      confirmEpoch(callArgs.tabId, expectedEpoch);
    }
    if (typeof callArgs.tabId === 'number') {
      // Keep the reaper's LRU honest: a call that names a tab counts as using it
      // even if the call goes on to fail, and a tool that only READS (snapshot,
      // read_text) is as much "in use" as one that acts. No-op off broker mode,
      // where nothing is owned. Only after the epoch check: a refused call used
      // nothing. Again in the `finally`.
      used = callArgs.tabId;
      orderChanged = touchTab(used);
    }
    // `@eN` counters resume from the marks a previous worker persisted, so a
    // worker restart cannot re-issue an id an agent still holds (#7). Memoised
    // once it succeeds: after that no call waits on storage here.
    await loadRefMarks();
    const result = await onTab(
      typeof callArgs.tabId === 'number' ? callArgs.tabId : undefined,
      () => {
        // A call that waited out its budget behind a stuck one has been given up
        // on: closing or navigating a tab now would surprise whoever moved on.
        // The daemon's own housekeeping has no caller to surprise.
        if (tools[name]) ensureTimeLeft(startedAt);
        // Again: the tab may have changed hands while the call waited.
        if (expectedEpoch !== undefined && typeof callArgs.tabId === 'number') {
          confirmEpoch(callArgs.tabId, expectedEpoch);
        }
        return tool(callArgs, { client, group, startedAt, dialogVersion });
      },
    );
    audit.ok = true;
    if (result.tabId !== undefined) {
      audit.tabId = result.tabId;
      // A create-own navigate has no tabId in its args — this is the only place
      // the new tab's id is known, and a just-created tab must not read as the
      // least-recently-used one. The `finally` touches it.
      used = result.tabId;
    }
    // Did the page open a tab while this call ran? Reported CENTRALLY rather
    // than per tool: a click is the usual cause, but a keypress, a select or a
    // script the page runs on any interaction can do it too, and a list of
    // "tools that might trigger a popup" would be wrong the day it was written.
    // Read AFTER the tool returns, so an embedded waitFor has already given the
    // page its time to open one. closeTab collects its own queue across
    // onRemoved, before this id could name a different opener.
    const openedTabs =
      name !== 'close_tab' && typeof result.tabId === 'number' ? takeAdoptedTabs(result.tabId) : [];
    if (openedTabs.length && result.data && typeof result.data === 'object') {
      (result.data as Record<string, unknown>).openedTabs = openedTabs;
    }
    const auditUrl = result.frameUrl ?? result.url;
    if (auditUrl !== undefined) audit.url = auditUrl;
    // Every id in this result must be covered by a persisted mark before it
    // leaves the extension (see `ref-store.ts`). One small write when a call
    // minted ids past the last mark; a no-op otherwise.
    await persistRefMarks();
    await appendAudit(audit);
    return result.data;
  } catch (e) {
    audit.error = e instanceof Error ? e.message : String(e);
    // A typing call rejected by the password gate still carries the
    // attempted secret in args (the success path already redacts when
    // allowPassword=true). Redact it before it reaches the audit log.
    // `focus_probe_failed` (the CDP focus walk's fail-closed branch,
    // keyboard.ts/focus.ts) is included too: it fires precisely when we couldn't rule
    // OUT a password field, so the same "might be a credential" reasoning
    // applies — not redacting here would leak the attempted secret into the
    // persisted, popup-exportable audit log even though the keystroke itself
    // was correctly blocked from reaching the page. fill's target-binding
    // refusals join them — `not_focusable` (focus is not on the target),
    // `no_editable_focus` (the focused node holds no text), `focus_moved` (the
    // insert was aimed elsewhere and stopped), `wrong_element` (fill on a frame
    // that is not an editor): each fires precisely where the text could have
    // been heading for a field nobody vetted. So do `domain_not_allowed` (focus
    // is in a frame off the allowlist, or the page left it mid-call) and
    // `page_navigating` (the page never said what has focus). Only typing tools have a value to
    // redact, so the extra codes change nothing for the others.
    if (
      e instanceof BridgeError &&
      (e.code === 'password_field' ||
        e.code === 'focus_probe_failed' ||
        e.code === 'not_focusable' ||
        e.code === 'no_editable_focus' ||
        e.code === 'focus_moved' ||
        e.code === 'wrong_element' ||
        e.code === 'domain_not_allowed' ||
        e.code === 'page_navigating')
    ) {
      audit.args = redactAuditArgs(name, callArgs, { force: true });
    }
    // An error carries no `@eN`, but the call may have minted ids before it
    // failed; writing the mark now keeps "persisted before handed out" true
    // without depending on which result shapes can carry one.
    await persistRefMarks();
    await appendAudit(audit);
    throw e;
  } finally {
    if (actsOn !== undefined) endAction(actsOn);
    if (used !== undefined && touchTab(used)) orderChanged = true;
    if (orderChanged) await persistEpochs();
    // The session may have ended while this call was opening a tab for it.
    if (group !== undefined) releaseLateTabs();
  }
}
