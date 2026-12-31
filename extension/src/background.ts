import {
  ALARM_KEEPALIVE,
  ALARM_RECONNECT,
  BridgeConnection,
  type StatusSnapshot,
  type ToolHandlerResult,
} from './bridge-connection.js';
import { BridgeError, runTool, TOOL_NAMES } from './tools.js';
import { isTrustedPopupSender } from './ipc.js';
import {
  clearSecret,
  getAllowlist,
  getSecret,
  getSettings,
  setAllowlist,
  setSecret,
  setSettings,
} from './storage.js';
import { badgeFromStatus } from './badge.js';
import { extractHostname } from './format.js';
import { adoptOpenedTab, agentTabRecord, dropEpoch, setBrokerMode } from './tools/ownership.js';
import { loadEpochs, persistEpochs, reconcileWithLiveTabs } from './tools/ownership-store.js';
import { forgetAgentWindow } from './tools/agent-window.js';
import { installHumanInterestListeners } from './human-interest.js';
import { closeAgentTabs, listAgentTabs } from './agent-tabs.js';
import { detach, releaseKeepAwakeEverywhere, sweepStrandedHygiene } from './tools/cdp.js';
import { onTab } from './tools/tab-chain.js';
import {
  ALARM_DISCONNECT_RELEASE,
  createDisconnectRelease,
  type DisconnectRelease,
} from './disconnect-release.js';
import { releaseLateTabs, releaseStrandedTabs } from './tools/release.js';
import { installCaptureSettingsListener } from './tools/capture-settings.js';
import { setDialogCaptureAllowed } from './tools/dialog-capture.js';

// Capture opt-out must reach idle tabs, not just the next driven one — so the
// settings listener is wired here, at worker load, alongside the other
// chrome.* registrations. Named import on purpose: imports.test.ts only sees
// `from '…'` edges, so a bare side-effect import would hide this from the
// acyclicity gate.
installCaptureSettingsListener();

// A worker restart forgets which attached tabs still hold an AXContext, an
// enabled DOM agent or per-call object groups — the debugger session outlives
// the worker, and so does all of that. Flush every tab still attached to us as
// soon as it is idle. Best-effort and never throws.
void sweepStrandedHygiene();

async function updateBadge(snapshot: StatusSnapshot): Promise<void> {
  const { paused } = await getSettings();
  const badge = badgeFromStatus(snapshot, paused);
  try {
    await chrome.action.setBadgeBackgroundColor({ color: badge.color });
    await chrome.action.setBadgeText({ text: badge.text });
  } catch {
    // chrome.action may be unavailable in some test harnesses — ignore.
  }
}

/** Adapter from our `getSettings/setSettings` to the shape BridgeConnection
 * expects (it only needs `serverUrl` + `paused`). */
async function getSettingsForConnection(): Promise<{ serverUrl: string; paused: boolean }> {
  return await getSettings();
}

async function setSettingsForConnection(
  patch: Partial<{ serverUrl: string; paused: boolean }>,
): Promise<void> {
  await setSettings(patch);
}

// A daemon that stays gone drives nothing: after a minute without a connection
// every tab we hold is detached (disconnect-release.ts). Declared before the
// bridge because the bridge's status callback feeds it; it only reads the
// bridge's state when called, by which time `bridge` exists.
// "Connected" here means the daemon ANSWERED the hello on this socket, not
// that the socket opened: a daemon that accepts and then refuses (wrong secret,
// slot taken) would otherwise restart the outage clock every few seconds and
// never let it run out.
let acked = false;
/** How long a housekeeping detach waits behind a tab's running call. */
const DETACH_CHAIN_WAIT_MS = 3_000;
const isConnected = (): boolean => acked && bridge.status().state === 'connected';
const disconnectRelease: DisconnectRelease = createDisconnectRelease({
  now: () => Date.now(),
  storage: {
    get: (key) => chrome.storage.session.get(key) as Promise<Record<string, unknown>>,
    set: (items) => chrome.storage.session.set(items),
    remove: (key) => chrome.storage.session.remove(key),
  },
  alarms: {
    create: (name, info) => void chrome.alarms.create(name, info),
    clear: (name) => void chrome.alarms.clear(name),
  },
  isConnected,
  attachedTabs: async () => {
    const tabs: number[] = [];
    for (const t of await chrome.debugger.getTargets()) {
      if (t.attached && typeof t.tabId === 'number') tabs.push(t.tabId);
    }
    return tabs;
  },
  // Through the tab chain, so it never lands inside a call still running on
  // the tab — but only for so long: with the daemon gone a minute, a call
  // still holding the chain is one nobody waits for (the daemon abandons a call
  // at 60 s), and a wedged renderer must not keep its tab attached for good.
  // `detach` asks `isConnected` again right before it acts, and only ever ends
  // OUR session: a tab DevTools alone holds answers with a harmless refusal.
  detachTab: async (tabId) => {
    const run = (): Promise<void> => detach(tabId, { unless: isConnected });
    let started = false;
    const queued = onTab(tabId, () => {
      started = true;
      return run();
    }).catch(() => undefined);
    await Promise.race([queued, new Promise((r) => setTimeout(r, DETACH_CHAIN_WAIT_MS))]);
    if (!started) await run().catch(() => undefined);
    else await queued;
  },
});

const bridge = new BridgeConnection({
  storage: {
    getSecret,
    setSecret,
    clearSecret,
    getSettings: getSettingsForConnection,
    setSettings: setSettingsForConnection,
  },
  replayCache: {
    async load(): Promise<unknown> {
      const key = 'sallyport_seen_nonces';
      return (await chrome.storage.session.get(key))[key];
    },
    async save(snapshot): Promise<void> {
      await chrome.storage.session.set({ sallyport_seen_nonces: snapshot });
    },
    async clear(): Promise<void> {
      await chrome.storage.session.remove('sallyport_seen_nonces');
    },
  },
  alarms: {
    // The state machine's two call sites each pass exactly one of
    // delayInMinutes/periodInMinutes, so `options` is always a valid
    // AlarmCreateInfo; the cast bridges that to @types/chrome's discriminated
    // union, which the deliberately-loose port type can't prove structurally.
    // Wiring-shim adaptation only — no behaviour change to the reconnect logic.
    create: (name, options) => chrome.alarms.create(name, options as chrome.alarms.AlarmCreateInfo),
    clear: (name) => {
      chrome.alarms.clear(name);
    },
  },
  onStatus: (snapshot: StatusSnapshot) => {
    void updateBadge(snapshot);
    if (snapshot.state !== 'connected') acked = false;
    void disconnectRelease.onStatus();
    chrome.runtime.sendMessage({ type: 'STATUS', status: snapshot }).catch(() => {
      // popup not open — fine.
    });
  },
  // The daemon reports broker vs standalone in the hello_ack; the tool layer
  // reads ownership.isBrokerMode() to gate owner-scoped list_tabs + focus
  // mitigation. Re-signalled on every (re)connect, so it survives SW eviction.
  onBrokerMode: (broker: boolean, boot?: string) => {
    setBrokerMode(broker);
    acked = true;
    void disconnectRelease.onStatus();
    // A different daemon process than last time: every agent tab minted under
    // the previous one is unreachable now (release.ts). Applied in arrival
    // order with the ack, so the tabs it considers are exactly those that
    // existed before this daemon could create any.
    void releaseStrandedTabs(boot);
  },
  runTool: async (name, args): Promise<ToolHandlerResult> => {
    try {
      const data = await runTool(name, args);
      return { ok: true, data };
    } catch (e) {
      const code = e instanceof BridgeError ? e.code : 'error';
      // Forward a tool's structured failure detail (currently select_option's
      // not_found) on the error body. Additive optional key — the daemon reads
      // it only when present.
      const detail = e instanceof BridgeError ? e.detail : undefined;
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        code,
        ...(detail !== undefined ? { detail } : {}),
      };
    }
  },
  extensionVersion: chrome.runtime.getManifest().version,
  WebSocket,
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_DISCONNECT_RELEASE) void disconnectRelease.onAlarm();
  // Behind the boot barrier: an alarm WAKES the worker, and a reconnect that
  // got its hello_ack before the epoch map was hydrated would compare the
  // daemon against an empty registry (release.ts:releaseStrandedTabs).
  else if (alarm.name === ALARM_RECONNECT) void bootBridge().then(() => bridge.onAlarm());
  else if (alarm.name === ALARM_KEEPALIVE) void bootBridge().then(() => bridge.onKeepaliveAlarm());
});

async function bootBridgeOnce(): Promise<void> {
  // Rehydrate tab-ownership epochs from session storage (survives SW eviction)
  // and prune any whose tab is gone, BEFORE the connection can carry a tool
  // call that relies on them. Best-effort; the daemon stays the authority.
  await loadEpochs();
  await reconcileWithLiveTabs();
  await bridge.start();
  // A worker that woke up disconnected (paused, no secret, daemon down) may
  // never see a status CHANGE — put the outage on record regardless.
  void disconnectRelease.onStatus();
  // start() sets the initial state internally but only some paths call
  // pushStatus — make sure the toolbar badge is in sync on every wake-up.
  await updateBadge(bridge.status());
}

// A closed tab loses its ownership: drop its epoch so its id can't later be
// confirmed against a recycled tab, and persist the smaller map. Only persist
// when an owned tab actually went away — in standalone the map is always empty,
// so this stays a no-op for the 100% of users who never run a broker.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (dropEpoch(tabId)) void persistEpochs();
});
chrome.windows.onRemoved.addListener((windowId) => void forgetAgentWindow(windowId));

// A tab the PAGE opened — a target="_blank" link, a window.open, an OAuth
// popup. The browser makes it, so it has no epoch of ours, and without this it
// was a stranger to everything: owner-scoped `list_tabs` filtered it out, the
// daemon answered `tab_not_owned`, the popup's "Agent tabs" sweep never listed
// it and the reaper never counted it. A tab a CALL made the page open is the
// caller's — the call had already passed the ownership gate on the opener — so
// it is adopted here and reported in that call's result. One the person opened
// from there is not (`adoptOpenedTab` tells them apart).
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id === undefined) return;
  const url = tab.pendingUrl || tab.url;
  if (!adoptOpenedTab(tab.id, tab.openerTabId, url)) return;
  void persistEpochs();
  releaseLateTabs(agentTabRecord(tab.id)?.group);
});

// "The human looked at this one" — the reaper's stop sign and what keeps an
// agent tab's beforeunload prompt (human-interest.ts).
installHumanInterestListeners();

// ONE boot per worker. `onStartup`/`onInstalled` fire in addition to the
// script-load call below, and a popup message can arrive before any of them has
// finished — everything that touches the connection waits on this, so the
// epoch map is always hydrated before a daemon's hello_ack is handled.
let booted: Promise<void> | undefined;
function bootBridge(): Promise<void> {
  booted ??= bootBridgeOnce();
  return booted;
}

chrome.runtime.onStartup.addListener(() => void bootBridge());
chrome.runtime.onInstalled.addListener(() => void bootBridge());
// Service worker wakes on demand — kick off immediately on first script load.
void bootBridge();

// -------------------------------------------------------------------------
// Right-click → "Add this site to Sallyport allowlist"
//
// Skips opening the popup for the very common case of "I'm reading this
// page and I want the agent to operate here." The menu only shows on
// http(s) pages — chrome:// and friends can't be allowlisted anyway.
// -------------------------------------------------------------------------

const CTX_ADD_HOST = 'sallyport_add_current_host';

function registerContextMenu(): void {
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: CTX_ADD_HOST,
        title: 'Add this site to Sallyport allowlist',
        contexts: ['page', 'link', 'frame'],
        documentUrlPatterns: ['http://*/*', 'https://*/*'],
      });
    });
  } catch {
    // contextMenus may be unavailable (test harness) — ignore.
  }
}

chrome.runtime.onInstalled.addListener(registerContextMenu);
chrome.runtime.onStartup.addListener(registerContextMenu);
registerContextMenu();

async function addHostFromContext(url: string | undefined): Promise<void> {
  const host = extractHostname(url);
  if (!host) return;
  const list = await getAllowlist();
  if (list.some((e) => e.pattern === host)) return;
  list.push({ pattern: host, allowEvaluate: false, addedAt: Date.now() });
  await setAllowlist(list);
}

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CTX_ADD_HOST) return;
  // `linkUrl` (right-click on a link) wins over `pageUrl` so the menu
  // does the obvious thing for both contexts.
  const url = info.linkUrl || info.pageUrl || tab?.url;
  void addHostFromContext(url);
});

// -------------------------------------------------------------------------
// Popup messaging
// -------------------------------------------------------------------------

type PopupMessage =
  | { type: 'GET_STATUS' }
  | { type: 'PAIR'; secret: string; serverUrl?: string }
  | { type: 'UNPAIR' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'RECONNECT' }
  | { type: 'LIST_TOOLS' }
  | { type: 'AGENT_TABS' }
  | { type: 'CLOSE_AGENT_TABS'; scope?: 'all' | 'finished' }
  | { type: 'KEEP_AWAKE_OFF' };

chrome.runtime.onMessage.addListener((msg: PopupMessage, sender, sendResponse) => {
  // Fail-closed: only the extension's own popup may drive PAIR/UNPAIR/PAUSE/etc.
  // (defence-in-depth against a future content script / externally_connectable —
  // see ipc.ts). Reject synchronously so no message port is kept open.
  if (!isTrustedPopupSender(sender, chrome.runtime.id)) {
    sendResponse({ ok: false, error: 'untrusted sender' });
    return;
  }
  (async () => {
    try {
      switch (msg.type) {
        case 'GET_STATUS':
          sendResponse({ ok: true, status: bridge.status() });
          break;
        case 'PAIR':
          await bootBridge();
          await bridge.pair(msg.secret, msg.serverUrl);
          sendResponse({ ok: true, status: bridge.status() });
          break;
        case 'UNPAIR':
          await bridge.unpair();
          sendResponse({ ok: true });
          break;
        case 'PAUSE':
          setDialogCaptureAllowed(false); // before pause() waits on storage
          await bridge.pause();
          sendResponse({ ok: true });
          break;
        case 'RESUME':
          await bootBridge();
          await bridge.resume();
          sendResponse({ ok: true });
          break;
        case 'RECONNECT':
          await bootBridge();
          await bridge.reconnectNow();
          sendResponse({ ok: true, status: bridge.status() });
          break;
        case 'LIST_TOOLS':
          sendResponse({ ok: true, tools: TOOL_NAMES });
          break;
        case 'AGENT_TABS':
          sendResponse({ ok: true, tabs: await listAgentTabs() });
          break;
        case 'CLOSE_AGENT_TABS':
          if (msg.scope !== undefined && msg.scope !== 'all' && msg.scope !== 'finished') {
            throw new Error('Invalid tab cleanup scope');
          }
          sendResponse({ ok: true, ...(await closeAgentTabs(msg.scope ?? 'all')) });
          break;
        case 'KEEP_AWAKE_OFF':
          // The per-tab attach path only reaches a tab the next time something
          // drives it, so without this sweep unchecking the toggle left every
          // idle tab still reporting itself focused — forever, for a tab nobody
          // drives again.
          await releaseKeepAwakeEverywhere();
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: (e as Error).message });
    }
  })();
  return true; // async
});
