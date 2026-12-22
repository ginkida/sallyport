// Per-call latency benchmark in a real Chromium. Node >=22.
//
//   node scripts/bench-browser.mjs [--json] [--quick] [--extension DIR]
//
// Same isolation as `test-browser.mjs --mcp`: temporary profile, own random
// port and secret, a localhost-only fixture, an isolated broker (so tab
// ownership is real). Nothing touches a normal profile, a pairing secret or a
// daemon that is already running.
//
// --extension DIR builds the worker from ANOTHER checkout's extension/src, so
// one script measures two versions; alternate the runs, the machine drifts.
// --json prints one object with every raw sample (ms), for merging runs.
//
// The browser is $CHROME_BIN, else the newest "Google Chrome for Testing" in
// Playwright's cache; Python is $SALLYPORT_TEST_PYTHON, else the first of
// daemon/.venv and python3* that can import `mcp` and `websockets`.
//
// The main table runs in the AGED state a real install is in: a full audit log
// (500 rows) and a full replay cache (4096 nonces — a day of keep-alive pings
// fills it). The second table is one trivial call with each of them emptied.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { startMcp } from './mcp-client.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const quick = argv.includes('--quick');
const extensionRoot = argv.includes('--extension')
  ? resolve(argv[argv.indexOf('--extension') + 1])
  : root;
const daemonRoot = resolve(root, '../daemon');
const HEAVY_CONTROLS = 3000;
const AUDIT_ROWS = 500;
const NONCES = 4096;
const say = (line) => (asJson ? console.error(line) : console.log(line));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  const builds = (existsSync(cache) ? await readdir(cache) : [])
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
  for (const name of builds) {
    for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']) {
      const bin = join(
        cache,
        name,
        arch,
        'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      );
      if (existsSync(bin)) return bin;
    }
  }
  throw new Error('Set CHROME_BIN to Chromium / Chrome for Testing.');
}

function findPython() {
  if (process.env.SALLYPORT_TEST_PYTHON) return process.env.SALLYPORT_TEST_PYTHON;
  // macOS's own python3 is often first on PATH and has none of the packages.
  const names = ['python3', 'python3.13', 'python3.12', 'python3.11', 'python3.10'];
  const found = [join(daemonRoot, '.venv/bin/python'), ...names].find(
    (bin) => spawnSync(bin, ['-c', 'import mcp, websockets']).status === 0,
  );
  if (!found) throw new Error('Set SALLYPORT_TEST_PYTHON to a Python with mcp and websockets.');
  return found;
}

const page = (title, body) => `<!doctype html><title>${title}</title>${body}`;
const FORM =
  '<label>Name <input id="name"></label>' +
  '<button id="go" onclick="document.querySelector(\'#n\').textContent = `tick-${++count};`">Go</button>' +
  '<p id="n"></p><script>let count = 0;</script>';
const server = createServer((req, res) => {
  const path = req.url?.split('?')[0];
  const html = (body) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(body);
  };
  if (path === '/stall.png') {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(404);
      res.end();
    }, 3000);
  } else if (path === '/hang') {
    html(
      page(
        'Hang',
        '<p>ready-text</p><img src="/stall.png?' + randomBytes(4).toString('hex') + '">',
      ),
    );
  } else if (path === '/fast') {
    html(page('Fast', '<p>ready-text</p>'));
  } else if (path === '/heavy') {
    const rows = Array.from(
      { length: HEAVY_CONTROLS / 2 },
      (_, i) =>
        `<li>Row ${i} <a href="#r${i}">Open item ${i}</a> <button>Archive ${i}</button></li>`,
    );
    html(page('Heavy', `${FORM}<ul>${rows.join('')}</ul><button>Needle</button>`));
  } else {
    html(page('Small', `${FORM}<p>Some text to read.</p><button>Needle</button>`));
  }
});

// Runs in the worker BEFORE background.ts: seeds a paired, aged install, then
// (only while `trace.on`) records when each storage / HMAC / socket step ran.
const hookSource = (config) => `
  const config = ${JSON.stringify(config)};
  void chrome.storage.local.set({
    sallyport_secret_b64: config.secret,
    sallyport_settings: { serverUrl: config.serverUrl },
    sallyport_allowlist: [{ pattern: '127.0.0.1', allowEvaluate: true, addedAt: 1 }],
  });
  const trace = { on: false, spans: [] };
  const mark = (name, from, to) => trace.spans.push([name, from, to]);
  const timed = (name, run) => {
    if (!trace.on) return run();
    const from = performance.now();
    return run().finally(() => mark(name, from, performance.now()));
  };
  const keysOf = (k) => (typeof k === 'string' ? k : Array.isArray(k) ? k.join() : Object.keys(k ?? {}).join())
    .replace(/sallyport_/g, '').replace(/\\d+/g, '*');
  for (const area of ['local', 'session']) {
    const store = chrome.storage[area];
    for (const op of ['get', 'set', 'remove']) {
      const native = store[op].bind(store);
      store[op] = (...args) => timed(area + '.' + op + ' ' + keysOf(args[0]), () => native(...args));
    }
  }
  const tabsGet = chrome.tabs.get.bind(chrome.tabs);
  // waitForLoad uses the callback form, which returns no promise: pass it through.
  chrome.tabs.get = (id, done) => done ? tabsGet(id, done) : timed('tabs.get', () => tabsGet(id));
  const sendCommand = chrome.debugger.sendCommand.bind(chrome.debugger);
  chrome.debugger.sendCommand = (target, method, params) =>
    timed('cdp ' + method, () => sendCommand(target, method, params));
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  crypto.subtle.sign = (...args) => timed('hmac', () => sign(...args));
  globalThis.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', () => trace.on && mark('recv', performance.now(), performance.now()));
    }
    send(data) {
      super.send(data);
      if (trace.on) mark('send', performance.now(), performance.now());
    }
  };
  // Seeded nonces stand for frames that arrived long ago, so the signer must not
  // date them now: the clock reads an hour back while it restores them.
  const now = Date.now;
  const sessionGet = chrome.storage.session.get;
  chrome.storage.session.get = async (...args) => {
    const out = await sessionGet(...args);
    if (args[0] === 'sallyport_seen_nonces') {
      Date.now = () => now() - 3600_000;
      setTimeout(() => { Date.now = now; }, 0);
    }
    return out;
  };
  const listeners = [];
  const addListener = chrome.runtime.onMessage.addListener.bind(chrome.runtime.onMessage);
  chrome.runtime.onMessage.addListener = (fn) => { listeners.push(fn); addListener(fn); };
  // What the popup would send, without a popup open (it re-renders per call).
  const popup = (msg) => new Promise((done) => listeners[0](msg, { id: chrome.runtime.id }, done));
  globalThis.bench = {
    trace,
    status: async () => JSON.stringify(await popup({ type: 'GET_STATUS' })),
    async nonces(list) {
      await popup({ type: 'UNPAIR' });
      if (list.length) await chrome.storage.session.set({
        sallyport_seen_nonces: { secretId: config.secretId, nonces: list },
      });
      return await popup({ type: 'PAIR', secret: config.secret });
    },
  };
`;

/** Realistic rows: mostly short args, every seventh close to the 1 KiB cap.
 * Written as ONE array under the key every version reads (appending 500 rows
 * one by one takes seconds on a version that rewrites the log each time); the append after it is what turns it into the current layout. */
const FILL_AUDIT = `async (rows) => {
  await bench.clearAudit();
  if (!rows) return;
  const log = Array.from({ length: rows }, (_, i) => {
    const long = i % 7 === 0;
    return {
      ts: Date.now() - (rows - i) * 1000,
      tool: long ? 'evaluate' : ['navigate', 'find', 'click', 'fill', 'screenshot'][i % 5],
      tabId: 100000 + (i % 9),
      url: 'https://app.example.com/projects/' + i + '/settings?tab=members&page=2',
      args: long
        ? { tabId: 1, code: 'document.querySelectorAll(".row").forEach((r) => r.id);'.repeat(20).slice(0, 1000) }
        : { tabId: 1, selector: '@e' + i, waitFor: { text: 'Saved', timeoutMs: 8000 }, observe: { snapshot: 'compact' } },
      ok: i % 11 !== 0,
      client: 'bench',
      ...(i % 11 === 0 ? { error: 'app.example.com is not in the allowlist' } : {}),
    };
  });
  await chrome.storage.local.set({ sallyport_audit: log });
  await bench.appendAudit({ ts: Date.now(), tool: 'status', args: {}, ok: true });
  if ((await bench.getAudit()).length < rows) throw new Error('audit seed did not take');
}`;

// Ctrl-C still stops what this script started (the `finally` never runs then).
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    browser?.kill('SIGKILL');
    broker?.kill('SIGTERM');
    process.exit(1); // the MCP client exits by itself once its stdin closes
  });
}

let browser;
let socket;
let broker;
let mcp;
let diagnostics = '';
const temp = await mkdtemp(join(tmpdir(), 'sallyport-bench-'));

async function until(probe, description, timeout = 15000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out: ${description}\n${diagnostics}`);
}

/** Start one of OUR processes, keeping its stderr for error messages. */
function start(bin, args, env) {
  const child = spawn(bin, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  child.on('error', (error) => (diagnostics += String(error)));
  child.stderr.on('data', (chunk) => (diagnostics = (diagnostics + chunk).slice(-6000)));
  return child;
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(force);
}

async function freePort() {
  const reservation = createTcpServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((done) => reservation.close(done));
  return port;
}

/** `Runtime.evaluate` in the extension's service worker. */
async function connectWorker(profileDir) {
  const port = await until(
    () =>
      readFile(join(profileDir, 'DevToolsActivePort'), 'utf8').then(
        (text) => text.split('\n')[0],
        () => null,
      ),
    'Chromium debugging port',
  );
  const json = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  const version = await json('/json/version');
  socket = new WebSocket(version.webSocketDebuggerUrl);
  await once(socket, 'open');
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  // A browser that dies must fail the run, not leave it waiting for an answer.
  socket.addEventListener('close', () => {
    for (const reply of pending.values()) reply({ error: 'browser connection closed' });
    pending.clear();
  });
  const call = async (method, params, sessionId) => {
    const id = ++sequence;
    const reply = await new Promise((done) => {
      pending.set(id, done);
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
    if (reply.error) throw new Error(JSON.stringify(reply.error));
    return reply.result;
  };
  const evaluateIn = async (session, expression) => {
    const out = await call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      session,
    );
    if (out.exceptionDetails) throw new Error(JSON.stringify(out.exceptionDetails));
    return out.result.value;
  };
  // Chromium has extension workers of its own; ours is the one with the hook.
  const session = await until(async () => {
    for (const target of await json('/json/list')) {
      if (target.type !== 'service_worker') continue;
      const { sessionId } = await call('Target.attachToTarget', {
        targetId: target.id,
        flatten: true,
      });
      if (await evaluateIn(sessionId, 'typeof bench === "object"')) return sessionId;
      await call('Target.detachFromTarget', { sessionId });
    }
    return null;
  }, 'Sallyport service worker');
  return { version: version.Browser, worker: (expression) => evaluateIn(session, expression) };
}

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const ms = (value) => (value >= 100 ? value.toFixed(0) : value.toFixed(1)).padStart(8);
function printTable(title, samples) {
  say(`\n${title}`);
  say(`${''.padEnd(44)}  median      p90    n`);
  for (const [name, values] of Object.entries(samples)) {
    say(
      `${name.padEnd(44)}${ms(quantile(values, 0.5))} ${ms(quantile(values, 0.9))} ${String(values.length).padStart(4)}`,
    );
  }
}

try {
  const chromeBin = await findChrome();
  const secret = randomBytes(32);
  const secretFile = join(temp, 'secret');
  await writeFile(secretFile, secret.toString('base64'), { mode: 0o600 });
  const wsPort = await freePort();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fixture = `http://127.0.0.1:${server.address().port}`;

  const extensionDir = join(temp, 'extension');
  const profileDir = join(temp, 'profile');
  await mkdir(extensionDir);
  await mkdir(profileDir);
  for (const name of ['manifest.json', 'popup.html', 'popup.css', 'icons']) {
    await cp(join(extensionRoot, name), join(extensionDir, name), { recursive: true });
  }
  const hookFile = join(temp, 'hook.js');
  await writeFile(
    hookFile,
    hookSource({
      secret: secret.toString('base64'),
      secretId: createHash('sha256').update(secret).digest('base64'),
      serverUrl: `ws://127.0.0.1:${wsPort}/ws`,
    }),
  );
  await build({
    stdin: {
      resolveDir: extensionRoot,
      contents: `
        import ${JSON.stringify(hookFile)};
        import './src/background.ts';
        import { appendAudit, clearAudit, getAudit } from './src/storage.ts';
        Object.assign(globalThis.bench, { appendAudit, clearAudit, getAudit });
      `,
    },
    outfile: join(extensionDir, 'background.js'),
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    logLevel: 'silent',
  });

  const python = findPython();
  const sourceDir = join(daemonRoot, 'src');
  const daemonArgs = ['--port', String(wsPort), '--secret-file', secretFile];
  broker = start(python, ['-m', 'sallyport_daemon', ...daemonArgs, 'broker'], {
    ...process.env,
    PYTHONPATH: sourceDir,
  });
  await until(() => {
    if (broker.exitCode !== null) throw new Error(`Broker exited: ${diagnostics}`);
    return diagnostics.includes('broker mode — WS on');
  }, 'isolated broker');
  browser = start(chromeBin, [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--remote-debugging-port=0',
    // Without it macOS asks the human for their keychain password on every launch.
    '--use-mock-keychain',
    `--user-data-dir=${profileDir}`,
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
    'about:blank',
  ]);
  const { version, worker } = await connectWorker(profileDir);

  mcp = startMcp(python, ['--no-broker', ...daemonArgs, '--session-label', 'bench'], sourceDir);
  await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'sallyport-bench', version: '1' },
  });
  mcp.notify('notifications/initialized');
  const tool = async (name, args = {}) => {
    const result = await mcp.request('tools/call', { name, arguments: args });
    const text = result.content.find((item) => item.type === 'text')?.text;
    if (result.isError) throw new Error(`${name}: ${text}`);
    return text === undefined ? undefined : JSON.parse(text);
  };
  const connected = async () => {
    const attached = async () => (await tool('status')).connected;
    await until(attached, 'extension connection', 40000).catch(async (error) => {
      throw new Error(`${error.message}\nWorker: ${await worker('bench.status()')}`);
    });
  };
  const setNonces = async (count) => {
    const list = Array.from({ length: count }, () => randomBytes(16).toString('base64'));
    await worker(`bench.nonces(${JSON.stringify(list)})`);
    await connected();
  };
  const setAudit = (rows) => worker(`(${FILL_AUDIT})(${rows})`);
  await connected();

  const time = async (into, name, run) => {
    const from = performance.now();
    const result = await run();
    (into[name] ??= []).push(performance.now() - from);
    return result;
  };
  const expect = (ok, what, got) => {
    if (!ok) throw new Error(`${what}: ${JSON.stringify(got)}`);
  };

  // ---- Main table: every case once per round, so machine noise hits all.
  const setupFrom = performance.now();
  await setNonces(NONCES);
  await setAudit(AUDIT_ROWS);
  const open = async (path) => (await tool('navigate', { url: fixture + path })).tabId;
  const small = await open('/small');
  const heavy = await open('/heavy');
  const nav = await open('/fast');
  say(`${version} · ${extensionRoot} · setup ${Math.round(performance.now() - setupFrom)} ms`);
  const main = {};
  let ticks = 0;
  const rounds = quick ? 5 : 30;
  const slowEvery = quick ? 5 : 6; // the multi-second cases: 5 samples a run
  for (let round = 0; round < rounds; round++) {
    await time(main, 'status (no extension round trip)', () => tool('status'));
    await time(main, 'list_tabs (trivial)', () => tool('list_tabs'));
    for (const [label, tabId] of [
      ['small', small],
      ['heavy', heavy],
    ]) {
      // A whole-tree walk of the heavy page is most of a run: every other round.
      if (label === 'small' || round % 2 === 0) {
        const found = await time(main, `find, ${label}`, () =>
          tool('find', { tabId, role: 'button', name: 'Needle' }),
        );
        expect(found.matches.length === 1, 'find', found);
        await time(main, `snapshot compact, ${label}`, () =>
          tool('snapshot', { tabId, compact: true }),
        );
      }
      await time(main, `read_text, ${label}`, () => tool('read_text', { tabId }));
      await time(main, `get_state, ${label}`, () => tool('get_state', { tabId, selector: '#go' }));
    }
    await time(main, 'click', () => tool('click', { tabId: small, selector: '#go' }));
    ticks += 2;
    const clicked = await time(main, 'click + waitFor text', () =>
      tool('click', { tabId: small, selector: '#go', waitFor: { text: `tick-${ticks};` } }),
    );
    expect(clicked.wait?.found, 'click waitFor', clicked);
    await time(main, 'fill', () =>
      tool('fill', { tabId: small, selector: '#name', value: `value ${round}` }),
    );
    await time(main, 'screenshot maxWidth 800', async () =>
      mcp.request('tools/call', { name: 'screenshot', arguments: { tabId: small, maxWidth: 800 } }),
    );
    const goto = async (name, path) => {
      const went = await time(main, name, () =>
        tool('navigate', {
          tabId: nav,
          url: `${fixture}${path}?${round}`,
          waitFor: { text: 'ready-text' },
        }),
      );
      expect(went.wait?.found, name, went);
    };
    await goto('navigate + waitFor, fast page', '/fast');
    if (round % slowEvery === 0) {
      await goto('navigate + waitFor, 3 s subresource', '/hang');
      await time(main, 'two 1 s calls on two tabs at once', () =>
        Promise.all(
          [small, heavy].map((tabId) =>
            tool('wait_for', { tabId, text: 'zzz-never', timeoutMs: 1000 }),
          ),
        ),
      );
    }
  }

  // ---- What the stored state costs, and where one call's time goes.
  const state = {};
  const spans = {};
  const perState = quick ? 5 : 12;
  for (let block = 0; block < (quick ? 1 : 3); block++) {
    // Full after empty for the log, so each block fills it once.
    for (const [nonces, rows] of [
      [0, 0],
      [NONCES, 0],
      [NONCES, AUDIT_ROWS],
      [0, AUDIT_ROWS],
    ]) {
      const name = `audit ${rows ? 'full ' : 'empty'}, nonces ${nonces ? 'full' : 'fresh'}`;
      await setNonces(nonces);
      if ((await worker('bench.getAudit().then((log) => log.length)')) < rows || !rows) {
        await setAudit(rows);
      }
      await tool('list_tabs');
      for (let i = 0; i < perState; i++) {
        await time(state, `list_tabs, ${name}`, () => tool('list_tabs'));
      }
      if (rows) {
        (state['the popup reading the full log'] ??= []).push(
          await worker(
            '(async () => { const from = performance.now(); await bench.getAudit(); return performance.now() - from; })()',
          ),
        );
      }
      // Traced separately: the trace adds a little of its own.
      for (let i = 0; i < perState; i++) {
        await worker('void (bench.trace.spans.length = 0, bench.trace.on = true)');
        const from = performance.now();
        await tool('get_state', { tabId: small, selector: '#go' });
        const total = performance.now() - from;
        const seen = await worker('(bench.trace.on = false, bench.trace.spans)');
        const recv = seen.find(([step]) => step === 'recv')[1];
        const sent = seen.findLast(([step]) => step === 'send')[1];
        const into = (spans[name] ??= {});
        const sums = { 'whole call': total, 'inside the worker': sent - recv };
        for (const [step, a, b] of seen) {
          if (step !== 'recv' && step !== 'send') sums[step] = (sums[step] ?? 0) + (b - a);
        }
        for (const [step, value] of Object.entries(sums)) (into[step] ??= []).push(value);
      }
    }
  }

  if (asJson) {
    console.log(JSON.stringify({ version, extensionRoot, main, state, spans }));
  } else {
    printTable('Tool calls, aged install (ms)', main);
    printTable('One trivial call by stored state (ms)', state);
    for (const [name, steps] of Object.entries(spans)) {
      if (name === 'audit empty, nonces fresh' || name === 'audit full , nonces full') {
        printTable(`Where one get_state goes — ${name} (ms, summed per call)`, steps);
      }
    }
  }
} finally {
  await mcp?.close();
  await stop(broker);
  socket?.close();
  await stop(browser);
  server.closeAllConnections();
  if (server.listening) await new Promise((done) => server.close(done));
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
