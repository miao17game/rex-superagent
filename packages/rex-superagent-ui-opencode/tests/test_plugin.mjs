#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, '..');
const DIST_DIR = path.join(PKG_ROOT, 'dist');

function createSignalMock() {
  const listeners = new Set();
  let version = 0;
  return {
    Connect(cb) {
      listeners.add(cb);
      return {
        Connected: true,
        Disconnect() {
          listeners.delete(cb);
        },
      };
    },
    Once(cb) {
      const wrapped = (...args) => {
        listeners.delete(wrapped);
        cb(...args);
      };
      listeners.add(wrapped);
      return {
        Connected: true,
        Disconnect() {
          listeners.delete(wrapped);
        },
      };
    },
    Wait() {
      return new Promise((resolve) => {
        this.Once((...args) => resolve(args.length <= 1 ? args[0] : args));
      });
    },
    Fire(...args) {
      version += 1;
      for (const cb of [...listeners]) cb(...args);
    },
    Version() {
      return version;
    },
  };
}

function createFakeUi() {
  const node = (type, props, children) => ({ __type: type, props, children });
  return {
    col: (props, children) => node('col', props, children),
    row: (props, children) => node('row', props, children),
    box: (props, children) => node('box', props, children),
    text: (content, props) => node('text', { content, ...props }),
    icon: (name, props) => node('icon', { name, ...props }),
    button: (props) => node('button', props),
    loader: (props) => node('loader', props),
    embed: (props) => node('embed', props),
    hex: (c) => c,
  };
}

async function testBuildArtifactsAndManifest() {
  for (const rel of ['server.js', 'rpc.js', 'plugin.toml', 'init.js']) {
    const target = path.join(DIST_DIR, rel);
    assert.equal(existsSync(target), true, `missing dist/${rel}`);
    const info = await stat(target);
    assert.ok(info.size > 0, `empty dist/${rel}`);
  }

  const pkgJson = JSON.parse(await readFile(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkgJson.exports['./gui-experimental'], './dist/plugin.toml');

  const manifest = await readFile(path.join(DIST_DIR, 'plugin.toml'), 'utf8');
  assert.match(manifest, /^id = "rex-superagent-ui"$/m);
  assert.match(manifest, /^name = "Rex Subagents"$/m);
  assert.match(manifest, new RegExp(`^version = "${pkgJson.version.replace(/\./g, '\\.')}"$`, 'm'));
  assert.match(manifest, /^contract = "1\.\d+"$/m);
  assert.match(manifest, /^entry = "init\.js"$/m);
  assert.match(manifest, /"embeds"/);
  assert.match(manifest, /"server-write"/);

  const guiCode = await readFile(path.join(DIST_DIR, 'init.js'), 'utf8');
  assert.match(guiCode, /require\(["']@opencode\/plugin["']\)/);
  assert.match(guiCode, /require\(["']@opencode\/ui["']\)/);
  assert.doesNotMatch(guiCode, /require\(["']electron["']\)/);
  assert.doesNotMatch(guiCode, /require\(["']node:/);
}

async function testServerAndRpcBundleExportsAndHooks() {
  const serverMod = await import(path.join(PKG_ROOT, 'src', 'server.ts'));
  const {
    injectContextGuide,
    injectConversationEnv,
    createDesktopSessionRegistry,
    isDesktopSession,
    buildBoardUrl,
    resolveHostFontDir,
  } = serverMod;

  // 1) context guide injection & idempotency
  const system = [];
  assert.equal(injectContextGuide(system), true);
  assert.equal(system.length, 1);
  assert.ok(system[0].text.includes('--detached'));
  assert.ok(system[0].text.includes('https://rex-superagent.local/board'));
  assert.equal(injectContextGuide(system), false);
  assert.equal(system.length, 1);

  // 2) shell hook conversation env injection
  const nonCtl = { command: 'ls -la', env: { OPENCODE_SESSION_ID: 'ses_123' } };
  assert.equal(injectConversationEnv(nonCtl), false);
  assert.equal(nonCtl.env.REX_SUPERAGENT_CONVERSATION_ID, undefined);

  const ctl = { command: 'python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py list', env: { OPENCODE_SESSION_ID: 'ses_abc' } };
  assert.equal(injectConversationEnv(ctl), true);
  assert.equal(ctl.env.REX_SUPERAGENT_CONVERSATION_ID, 'ses_abc');

  const explicit = { command: 'python3 subagent_ctl.py spawn', env: { OPENCODE_SESSION_ID: 'ses_abc', REX_SUPERAGENT_CONVERSATION_ID: 'explicit_id' } };
  assert.equal(injectConversationEnv(explicit), false);
  assert.equal(explicit.env.REX_SUPERAGENT_CONVERSATION_ID, 'explicit_id');

  // 3) buildBoardUrl helper + host font directory resolution beside the desktop CLI binary
  assert.equal(buildBoardUrl('http://127.0.0.1:4321', '', 'zh-CN'), 'http://127.0.0.1:4321/?hostLocale=zh-CN');
  assert.equal(buildBoardUrl('http://127.0.0.1:4321', '/full', 'en'), 'http://127.0.0.1:4321/full?hostLocale=en');
  assert.equal(buildBoardUrl('http://127.0.0.1:4321', '/'), 'http://127.0.0.1:4321/');
  const fakeRoot = await mkdtemp(path.join(os.tmpdir(), 'rex-font-root-'));
  try {
    const resourcesDir = path.join(fakeRoot, 'Contents', 'Resources');
    const fontsDir = path.join(resourcesDir, 'fonts');
    const fs = await import('node:fs/promises');
    await fs.mkdir(fontsDir, { recursive: true });
    await fs.writeFile(path.join(fontsDir, 'OpenMono-Regular.ttf'), 'mono');
    await fs.writeFile(path.join(fontsDir, 'InterVariable.ttf'), 'ui');
    assert.equal(resolveHostFontDir(path.join(fakeRoot, 'Contents', 'MacOS', 'OpenCode')), fontsDir);
    assert.equal(resolveHostFontDir(path.join(resourcesDir, 'opencode-cli')), fontsDir);
    await fs.rm(path.join(fontsDir, 'InterVariable.ttf'));
    assert.equal(resolveHostFontDir(path.join(resourcesDir, 'opencode-cli')), null);
  } finally {
    await rm(fakeRoot, { recursive: true, force: true });
  }

  // 4) desktop session registry: dedup, multi-window isolation, empty unregister, TTL expiry
  const reg = createDesktopSessionRegistry(45_000);
  assert.equal(reg.has('ses_a', 1_000), false);
  assert.equal(reg.sync('win-1', ['ses_a', 'ses_a', ' ', 'ses_b'], 10_000, 1_000), 2);
  assert.equal(reg.has('ses_a', 1_000), true);
  assert.equal(reg.has('ses_b', 1_000), true);
  assert.equal(reg.has('ses_tui', 1_000), false);

  assert.equal(reg.sync('win-2', ['ses_b', 'ses_c'], 20_000, 2_000), 3);
  assert.equal(reg.sync('win-1', [], 10_000, 3_000), 2);
  assert.equal(reg.has('ses_a', 3_000), false);
  assert.equal(reg.has('ses_b', 3_000), true);
  assert.equal(reg.has('ses_c', 3_000), true);

  assert.equal(reg.has('ses_b', 21_999), true);
  assert.equal(reg.has('ses_b', 22_000), false);
  assert.equal(reg.has('ses_c', 22_000), false);

  // 5) isDesktopSession: direct hit, parentID chain inheritance, cycle protection, TUI miss
  reg.sync('win-1', ['ses_root'], 30_000, 10_000);
  const sessionsMap = new Map([
    ['ses_root', {}],
    ['ses_child', { parentID: 'ses_root' }],
    ['ses_grandchild', { parentID: 'ses_child' }],
    ['ses_tui', {}],
    ['ses_tui_child', { parentID: 'ses_tui' }],
    ['ses_cycle_a', { parentID: 'ses_cycle_b' }],
    ['ses_cycle_b', { parentID: 'ses_cycle_a' }],
  ]);
  const getSession = async (id) => sessionsMap.get(id);
  assert.equal(await isDesktopSession('ses_root', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_child', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_grandchild', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_tui', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('ses_tui_child', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('ses_cycle_a', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('', reg, getSession, 10_000), false);

  // 6) end-to-end server plugin setup: TUI skips injection, Desktop + child inject, unregister stops injection,
  //    plus boardEndpoint serves all in-memory static assets on loopback
  const serverPlugin = serverMod.default;
  let contextHook = null;
  let rpcHandlers = null;
  const prevCwd = process.cwd();
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'rex-opencode-server-'));
  let cleanup;
  try {
    process.chdir(emptyDir);
    cleanup = await serverPlugin.setup({
      session: {
        hook: async (name, fn) => {
          if (name === 'context') contextHook = fn;
          return { dispose: async () => {} };
        },
        get: async ({ sessionID }) => sessionsMap.get(sessionID),
      },
      shell: {
        hook: async () => ({ dispose: async () => {} }),
      },
      rpc: {
        register: async (_def, handlers) => {
          rpcHandlers = handlers;
          return { dispose: async () => {} };
        },
      },
    });

    assert.equal(typeof contextHook, 'function');
    assert.equal(typeof rpcHandlers?.syncDesktopSessions, 'function');
    assert.equal(typeof rpcHandlers?.boardEndpoint, 'function');
    assert.equal(typeof rpcHandlers?.boardSummary, 'function');

    // Before Desktop registration, no session gets --detached
    const tuiSys = [];
    await contextHook({ sessionID: 'ses_tui', system: tuiSys });
    assert.equal(tuiSys.length, 0);

    const unregisteredSys = [];
    await contextHook({ sessionID: 'ses_root', system: unregisteredSys });
    assert.equal(unregisteredSys.length, 0);

    // Register ses_root via syncDesktopSessions RPC
    const syncRes = await rpcHandlers.syncDesktopSessions({
      clientId: 'win-e2e',
      sessionIds: ['ses_root'],
      ttlMs: 30_000,
    });
    assert.deepEqual(syncRes, { ok: true, activeCount: 1 });

    // Registered Desktop session & its child receive CONTEXT_GUIDE
    const desktopSys = [];
    await contextHook({ sessionID: 'ses_root', system: desktopSys });
    assert.equal(desktopSys.length, 1);
    assert.ok(desktopSys[0].text.includes('--detached'));

    const childSys = [];
    await contextHook({ sessionID: 'ses_grandchild', system: childSys });
    assert.equal(childSys.length, 1);
    assert.ok(childSys[0].text.includes('--detached'));

    // TUI session in the exact same server instance still does NOT receive CONTEXT_GUIDE
    const tuiSys2 = [];
    await contextHook({ sessionID: 'ses_tui', system: tuiSys2 });
    assert.equal(tuiSys2.length, 0);

    // Unregistering Desktop window stops injection
    const clearRes = await rpcHandlers.syncDesktopSessions({
      clientId: 'win-e2e',
      sessionIds: [],
    });
    assert.deepEqual(clearRes, { ok: true, activeCount: 0 });

    const afterClearSys = [];
    await contextHook({ sessionID: 'ses_root', system: afterClearSys });
    assert.equal(afterClearSys.length, 0);

    // boardEndpoint starts loopback server and serves all embedded web assets from memory
    const ep = await rpcHandlers.boardEndpoint({ route: '/', locale: 'zh-CN' });
    assert.equal(ep.ok, true);
    assert.ok(ep.port > 0);
    assert.equal(ep.baseUrl, `http://127.0.0.1:${ep.port}`);
    assert.equal(ep.url, `http://127.0.0.1:${ep.port}/?hostLocale=zh-CN`);

    for (const [route, expectedType] of [
      ['/', 'text/html; charset=utf-8'],
      ['/full', 'text/html; charset=utf-8'],
      ['/styles.css', 'text/css; charset=utf-8'],
      ['/app.js', 'application/javascript; charset=utf-8'],
      ['/vendor/ghostty-web.umd.cjs', 'application/javascript; charset=utf-8'],
      ['/vendor/ghostty-vt.wasm', 'application/wasm'],
    ]) {
      const res = await fetch(`${ep.baseUrl}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers.get('content-type'), expectedType, route);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 0, `empty body for ${route}`);
      if (expectedType === 'application/wasm') {
        assert.ok(WebAssembly.validate(buf), 'wasm must be valid');
      }
    }

    const health = await fetch(`${ep.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    // Second setup shares the same loopback server, and disposing the first keeps it alive
    const cleanup2 = await serverPlugin.setup({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        get: async () => undefined,
      },
      shell: {
        hook: async () => ({ dispose: async () => {} }),
      },
      rpc: {
        register: async (_def, handlers) => {
          const ep2 = await handlers.boardEndpoint({ route: '/full' });
          assert.equal(ep2.port, ep.port);
          return { dispose: async () => {} };
        },
      },
    });
    await cleanup();
    cleanup = cleanup2;
    const stillAlive = await fetch(`${ep.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(stillAlive.ok, true);

    // Grace period reuses the exact same loopback port across quick dispose + re-setup (hot reload)
    await cleanup();
    cleanup = undefined;
    let reloadedPort = 0;
    cleanup = await serverPlugin.setup({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        get: async () => undefined,
      },
      shell: {
        hook: async () => ({ dispose: async () => {} }),
      },
      rpc: {
        register: async (_def, handlers) => {
          const ep3 = await handlers.boardEndpoint({ route: '/' });
          reloadedPort = ep3.port;
          return { dispose: async () => {} };
        },
      },
    });
    assert.equal(reloadedPort, ep.port, 'hot reload within grace period must reuse the same port');

    // If the underlying loopback server stops listening unexpectedly, boardEndpoint restarts it cleanly
    const sharedState = globalThis[Symbol.for('rex-superagent-ui.board-host.v2')];
    const oldHost = await sharedState.promise;
    oldHost.server.closeIdleConnections?.();
    await new Promise((resolve) => oldHost.server.close(resolve));
    const recoveredHandlers = await new Promise((resolve) => {
      serverPlugin
        .setup({
          session: {
            hook: async () => ({ dispose: async () => {} }),
            get: async () => undefined,
          },
          shell: {
            hook: async () => ({ dispose: async () => {} }),
          },
          rpc: {
            register: async (_def, handlers) => {
              resolve(handlers);
              return { dispose: async () => {} };
            },
          },
        })
        .then(async (nextCleanup) => {
          await cleanup?.();
          cleanup = nextCleanup;
        });
    });
    const epRecovered = await recoveredHandlers.boardEndpoint({ route: '/' });
    assert.equal(epRecovered.ok, true);
    assert.ok(epRecovered.port > 0);
    const recoveredHealth = await fetch(`${epRecovered.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(recoveredHealth.ok, true);

    // Failed setup rolls back activeSetups counter instead of leaking it
    const activeBeforeFail = sharedState.activeSetups;
    await assert.rejects(() =>
      serverPlugin.setup({
        session: {
          hook: async () => ({ dispose: async () => {} }),
          get: async () => undefined,
        },
        shell: {
          hook: async () => {
            throw new Error('simulated shell hook failure');
          },
        },
        rpc: {
          register: async () => ({ dispose: async () => {} }),
        },
      }),
    );
    assert.equal(sharedState.activeSetups, activeBeforeFail, 'failed setup must roll back activeSetups');
  } finally {
    process.chdir(prevCwd);
    await cleanup?.();
    await rm(emptyDir, { recursive: true, force: true });
  }

  // 7) verify compiled dist/server.js & dist/rpc.js contain contracts and hooks
  const serverCode = await readFile(path.join(DIST_DIR, 'server.js'), 'utf8');
  assert.ok(serverCode.includes('rex-superagent-ui'), 'dist/server.js should contain plugin id');
  assert.ok(serverCode.includes('syncDesktopSessions'), 'dist/server.js should handle syncDesktopSessions');
  assert.ok(serverCode.includes('boardEndpoint'), 'dist/server.js should handle boardEndpoint');

  const rpcCode = await readFile(path.join(DIST_DIR, 'rpc.js'), 'utf8');
  assert.ok(rpcCode.includes('boardSummary'), 'dist/rpc.js should export boardSummary contract');
  assert.ok(rpcCode.includes('boardEndpoint'), 'dist/rpc.js should export boardEndpoint contract');
  assert.ok(rpcCode.includes('syncDesktopSessions'), 'dist/rpc.js should export syncDesktopSessions contract');
}

function createPsychoscriptHarness({
  platform = 'macos',
  locale = 'en-US',
  dark = true,
  embedsAvailable = true,
  sessions = [],
  routedSession = null,
  rpcImpl,
} = {}) {
  let currentLocale = locale;
  let isDark = dark;
  let openSessions = [...sessions];
  let routed = routedSession ?? sessions[0] ?? null;

  const signals = {
    disposing: createSignalMock(),
    embedChanged: createSignalMock(),
    embedMessage: createSignalMock(),
    themeChanged: createSignalMock(),
    localeChanged: createSignalMock(),
    routedChanged: createSignalMock(),
    sessionsChanged: createSignalMock(),
    serverConnected: createSignalMock(),
  };

  const contributions = {
    panels: [],
    menuItems: [],
    commands: [],
    pills: [],
    linkHandlers: [],
  };

  const layoutCalls = [];
  let popoverCloses = 0;
  const embedStates = new Map();
  const embedMessages = [];
  const embedEvals = [];
  const embedNavigations = [];
  let embedSeq = 0;
  const panelStateBySession = new Map();

  const services = {
    Sessions: {
      Get: (id) => openSessions.find((s) => s.id === id) || null,
      List: () => openSessions,
      Routed: () => routed,
      Open: () => openSessions,
      Changed: signals.sessionsChanged,
      RoutedChanged: signals.routedChanged,
    },
    Server: {
      EncodeUri: (text) => encodeURIComponent(text),
      RequestAsync: async (httpMethod, reqPath, body, opts) => {
        if (!rpcImpl) return { ok: false, status: 500, text: '', error: 'unhandled' };
        assert.equal(httpMethod, 'POST', 'RPC must use POST');
        const url = new URL(reqPath, 'http://localhost');
        const match = url.pathname.match(/^\/api\/rpc\/([^/]+)\/([^/]+)$/);
        assert.ok(match, `unexpected RPC path: ${reqPath}`);
        const [, rpcId, method] = match;
        const directory = url.searchParams.get('location[directory]') || '';
        assert.ok(
          body && typeof body === 'object' && 'input' in body && body.input && typeof body.input === 'object',
          `RPC request body must wrap payload in { input }: ${JSON.stringify(body)}`,
        );
        const res = await rpcImpl(rpcId, method, body.input, { ...opts, directory });
        if (res?.ok && res.json && typeof res.json === 'object' && !('output' in res.json)) {
          return { ...res, json: { output: res.json } };
        }
        return res;
      },
      Connected: signals.serverConnected,
    },
    Popover: {
      Open() {},
      Toggle() {},
      Close() {
        popoverCloses += 1;
      },
      IsOpen: () => false,
    },
    Layout: {
      Narrow: () => false,
      PanelState: (panelId, sessionId) => panelStateBySession.get(`${panelId}:${sessionId || routed?.id || ''}`) || 'closed',
      OpenPanel: (panelId, opts) => {
        layoutCalls.push({ op: 'open', panelId, opts });
        panelStateBySession.set(`${panelId}:${opts?.sessionId || routed?.id || ''}`, 'visible');
      },
      HidePanel: (panelId, opts) => {
        layoutCalls.push({ op: 'hide', panelId, opts });
        panelStateBySession.set(`${panelId}:${opts?.sessionId || routed?.id || ''}`, 'selected');
      },
    },
    Theme: {
      Current: () => ({ id: isDark ? 'dark' : 'light', name: isDark ? 'Dark' : 'Light', scheme: isDark ? 'dark' : 'light' }),
      IsDark: () => isDark,
      Resolve: (token) => {
        const map = isDark
          ? { 'bg-base': '#1a1b26ff', 'text-base': '#c0caf5ff', 'surface-1': '#24283bff', 'border-base': '#3b4261ff', accent: '#7aa2f7ff' }
          : { 'bg-base': '#fafafaff', 'text-base': '#1f2328ff', 'surface-1': '#ffffffff', 'border-base': '#d0d7deff', accent: '#0969daff' };
        return map[token] || '#888888ff';
      },
      Font: (family) => (family === 'mono' ? 'JetBrains Mono' : 'Inter'),
      Changed: signals.themeChanged,
    },
    App: {
      Version: '2.6.3',
      Channel: 'prod',
      Platform: platform,
      Locale: () => currentLocale,
      LocaleChanged: signals.localeChanged,
    },
    System: {
      RandomId: () => 'win-uuid-fixed',
    },
    Embeds: {
      Available: () => embedsAvailable,
      CreateAsync: async (opts) => {
        embedSeq += 1;
        const id = `embed-${embedSeq}`;
        embedStates.set(id, {
          status: 'loading',
          url: opts?.url || '',
          title: opts?.title || '',
          loading: true,
          canGoBack: false,
          canGoForward: false,
        });
        return id;
      },
      State: (id) =>
        embedStates.get(id) || {
          status: 'closed',
          url: '',
          title: '',
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
      Close: (id) => {
        const prev = embedStates.get(id);
        if (prev) embedStates.set(id, { ...prev, status: 'closed', loading: false });
      },
      Navigate: (id, url) => {
        embedNavigations.push({ id, url });
        const prev = embedStates.get(id);
        if (prev) embedStates.set(id, { ...prev, url, status: 'loading', loading: true });
      },
      PostMessage: (id, payload) => {
        embedMessages.push({ id, payload });
        return true;
      },
      EvalAsync: async (id, js) => {
        embedEvals.push({ id, js });
      },
      Changed: signals.embedChanged,
      Message: signals.embedMessage,
    },
  };

  const makeContribution = () => ({
    Withdraw() {},
    Refresh() {},
  });

  const ctx = {
    id: 'rex-superagent-ui',
    half: 'window',
    contract: '1.21',
    options: {},
    services,
    GetService: (name) => services[name],
    CreateSignal: createSignalMock,
    Disposing: signals.disposing,
    AddPanel: (spec) => {
      contributions.panels.push(spec);
      return makeContribution();
    },
    AddMenuItem: (spec) => {
      contributions.menuItems.push(spec);
      return makeContribution();
    },
    AddCommand: (spec) => {
      contributions.commands.push(spec);
      return makeContribution();
    },
    AddComposerPill: (spec) => {
      contributions.pills.push(spec);
      return makeContribution();
    },
    AddLinkHandler: (spec) => {
      contributions.linkHandlers.push(spec);
      return makeContribution();
    },
  };

  const pendingTasks = [];
  const taskGlobal = {
    signal: new AbortController().signal,
    spawn: (fn, ...args) => {
      const p = Promise.resolve().then(() => fn(...args));
      pendingTasks.push(p);
      return { cancel() {} };
    },
    defer: (fn, ...args) => {
      const p = Promise.resolve().then(() => fn(...args));
      pendingTasks.push(p);
      return { cancel() {} };
    },
    delay: (_s, fn, ...args) => {
      const p = Promise.resolve().then(() => fn(...args));
      pendingTasks.push(p);
      return { cancel() {} };
    },
    wait: async () => 0,
    cancel: () => {},
  };

  const drain = async () => {
    for (let i = 0; i < 6; i++) {
      const batch = pendingTasks.splice(0, pendingTasks.length);
      if (batch.length) await Promise.allSettled(batch);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  return {
    ctx,
    taskGlobal,
    signals,
    contributions,
    layoutCalls,
    popoverCloseCount: () => popoverCloses,
    embedStates,
    embedMessages,
    embedEvals,
    embedNavigations,
    drain,
    setLocale(next) {
      currentLocale = next;
      signals.localeChanged.Fire(next);
    },
    setDark(next) {
      isDark = next;
      signals.themeChanged.Fire(services.Theme.Current());
    },
    setSessions(next, nextRouted) {
      openSessions = [...next];
      if (nextRouted !== undefined) routed = nextRouted;
      signals.sessionsChanged.Fire(routed);
    },
    setEmbedReady(id) {
      const prev = embedStates.get(id);
      if (prev) {
        embedStates.set(id, { ...prev, status: 'ready', loading: false });
        signals.embedChanged.Fire(id);
      }
    },
  };
}

async function loadGuiWindowHalf(code, harness) {
  let setupFn = null;
  const fakePluginLib = {
    contract: '1.21',
    defineWindow: (setup) => {
      setupFn = setup;
      return { __half: 'window', setup };
    },
    defineApp: (setup) => ({ __half: 'app', setup }),
  };
  const fakeUi = createFakeUi();
  const mod = { exports: {} };
  const req = (id) => {
    if (id === '@opencode/plugin') return fakePluginLib;
    if (id === '@opencode/ui') return fakeUi;
    throw new Error(`Unexpected Psychoscript require: ${id}`);
  };

  // Psychoscript runs without Node globals (`process` is undefined)
  const timers = new Set();
  const wrappedSetInterval = (fn, ms) => {
    const id = setInterval(fn, ms);
    timers.add(id);
    return id;
  };
  const wrappedClearInterval = (id) => {
    timers.delete(id);
    clearInterval(id);
  };

  Function(
    'require',
    'module',
    'exports',
    'task',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'process',
    code,
  )(
    req,
    mod,
    mod.exports,
    harness.taskGlobal,
    setTimeout,
    clearTimeout,
    wrappedSetInterval,
    wrappedClearInterval,
    undefined,
  );

  assert.equal(typeof setupFn, 'function', 'init.js must export plugin.defineWindow(...)');
  setupFn(harness.ctx);
  return {
    cleanupTimers() {
      for (const id of timers) clearInterval(id);
      timers.clear();
    },
  };
}

async function testGuiDesktopSessionSyncLifecycle() {
  const code = await readFile(path.join(DIST_DIR, 'init.js'), 'utf8');
  const rpcCalls = [];

  const sessions = [
    { id: 'ses_a1', serverId: 'local', directory: '/proj/a' },
    { id: 'ses_a2', serverId: 'local', directory: '/proj/a' },
    { id: 'ses_b1', serverId: 'local', directory: '/proj/b' },
  ];

  // 1) Web platform must NOT call syncDesktopSessions
  {
    const webHarness = createPsychoscriptHarness({
      platform: 'web',
      sessions,
      rpcImpl: async (rpcId, method, input, opts) => {
        rpcCalls.push({ rpcId, method, input, opts });
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: 0 } };
      },
    });
    const { cleanupTimers } = await loadGuiWindowHalf(code, webHarness);
    await webHarness.drain();
    assert.equal(
      rpcCalls.filter((c) => c.method === 'syncDesktopSessions').length,
      0,
      'web platform must not call syncDesktopSessions',
    );
    webHarness.signals.disposing.Fire('window-close');
    cleanupTimers();
  }

  // 2) Desktop platform syncs grouped (server, directory) targets, clears closed directory, and cleans up on dispose
  rpcCalls.length = 0;
  const harness = createPsychoscriptHarness({
    platform: 'macos',
    sessions,
    rpcImpl: async (rpcId, method, input, opts) => {
      rpcCalls.push({ rpcId, method, input, opts });
      if (method === 'syncDesktopSessions') {
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: input.sessionIds.length } };
      }
      if (method === 'boardSummary') {
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: { ok: true, etag: 'e1', conversationId: input.conversationId, counts: { conv: 0, managed: 0, all: 0 }, agents: [] },
        };
      }
      return { ok: false, status: 404, text: '' };
    },
  });
  const { cleanupTimers } = await loadGuiWindowHalf(code, harness);
  try {
    await harness.drain();
    const syncCalls = rpcCalls.filter((c) => c.method === 'syncDesktopSessions');
    assert.equal(syncCalls.length, 2, 'should sync two directory targets');
    const byDir = new Map(syncCalls.map((c) => [c.opts.directory, c.input]));
    assert.deepEqual(byDir.get('/proj/a')?.sessionIds, ['ses_a1', 'ses_a2']);
    assert.deepEqual(byDir.get('/proj/b')?.sessionIds, ['ses_b1']);
    assert.equal(byDir.get('/proj/a')?.clientId, 'win-uuid-fixed');

    // Closing /proj/b sends explicit empty sessionIds to /proj/b
    rpcCalls.length = 0;
    harness.setSessions([sessions[0]], sessions[0]);
    await harness.drain();
    const afterClose = new Map(
      rpcCalls.filter((c) => c.method === 'syncDesktopSessions').map((c) => [c.opts.directory, c.input]),
    );
    assert.deepEqual(afterClose.get('/proj/a')?.sessionIds, ['ses_a1']);
    assert.deepEqual(afterClose.get('/proj/b')?.sessionIds, []);

    // Disposing clears remaining targets
    rpcCalls.length = 0;
    harness.signals.disposing.Fire('window-close');
    await harness.drain();
    const disposeCalls = rpcCalls.filter((c) => c.method === 'syncDesktopSessions');
    assert.equal(disposeCalls.length, 1);
    assert.equal(disposeCalls[0].opts.directory, '/proj/a');
    assert.deepEqual(disposeCalls[0].input.sessionIds, []);
  } finally {
    cleanupTimers();
  }
}

async function testGuiPanelEmbedLocaleThemeAndContributions() {
  const code = await readFile(path.join(DIST_DIR, 'init.js'), 'utf8');
  const sessions = [{ id: 'ses_1', serverId: 'local', directory: '/proj/demo' }];

  const harness = createPsychoscriptHarness({
    platform: 'macos',
    locale: 'en-US',
    dark: true,
    sessions,
    rpcImpl: async (_rpcId, method, input) => {
      if (method === 'syncDesktopSessions') {
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: 1 } };
      }
      if (method === 'boardEndpoint') {
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            port: 55123,
            baseUrl: 'http://127.0.0.1:55123',
            url: `http://127.0.0.1:55123/?hostLocale=${input.locale || ''}`,
            rexAvailable: true,
          },
        };
      }
      if (method === 'boardSummary') {
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            rexAvailable: true,
            etag: 'etag-1',
            conversationId: 'ses_1',
            counts: { conv: 1, managed: 1, all: 1 },
            agents: [
              {
                blockId: 'block:b1',
                sessionId: 'session:s1',
                agentType: 'opencode',
                status: 'busy',
                label: 'OC - Demo',
                topic: 'Demo',
                taskSummary: '',
                cwd: '/proj/demo',
                title: '',
                alive: true,
                managed: true,
                conversationId: 'ses_1',
                doneDetected: false,
                snapshotAvailable: false,
              },
            ],
          },
        };
      }
      return { ok: false, status: 404, text: '' };
    },
  });

  const { cleanupTimers } = await loadGuiWindowHalf(code, harness);
  try {
    await harness.drain();

    assert.equal(harness.contributions.panels.length, 1);
    assert.equal(harness.contributions.menuItems.length, 1);
    assert.equal(harness.contributions.commands.length, 2);
    assert.equal(harness.contributions.pills.length, 1);
    assert.equal(harness.contributions.linkHandlers.length, 1);

    const panel = harness.contributions.panels[0];
    const menuItem = harness.contributions.menuItems[0];
    const pill = harness.contributions.pills[0];
    const linkHandler = harness.contributions.linkHandlers[0];

    // Panel must disable the auto-generated launcher because `session.panel` menuItem
    // already provides the single launcher row (with keybind, count detail & hover prewarm).
    assert.equal(panel.launcher, false);
    assert.equal(menuItem.menu, 'session.panel');
    assert.equal(menuItem.keybind, 'rex-superagent-ui.toggle');
    assert.ok(typeof menuItem.description === 'string' && menuItem.description.length > 0);

    // Composer pill reflects live board summary and follows host locale
    assert.equal(pill.show({ sessionId: 'ses_1', directory: '/proj/demo' }).label, '1 subagent running');
    harness.setLocale('zh-CN');
    assert.equal(pill.show({ sessionId: 'ses_1', directory: '/proj/demo' }).label, '1 个子代理运行中');

    // Link handler matches rex-superagent.local and opens panel with focus target
    assert.equal(linkHandler.match({ href: 'https://rex-superagent.local/board?blockId=block:b1&scope=managed' }), true);
    assert.equal(linkHandler.match({ href: 'https://example.com' }), false);
    linkHandler.open({ href: 'https://rex-superagent.local/board?blockId=block:b1&scope=managed', sessionId: 'ses_1' });
    await harness.drain();

    assert.equal(harness.layoutCalls.length, 1);
    assert.equal(harness.layoutCalls[0].op, 'open');
    assert.equal(harness.layoutCalls[0].panelId, 'board');

    // Render while embed is still loading -> mounts ui.embed immediately inside a full-size col
    // so the host browser engine tracks the live surface and lays out its viewport. The panel
    // render must not wrap `ui.embed` in `view.Memo` (a memo hit skips the host embed builder and
    // causes the host to drop the surface from its mounted-embed registry).
    const fakeView = {
      dark: true,
      reducedMotion: false,
      Handler: (cb) => cb,
    };
    const loadingTree = panel.render(fakeView, {
      sessionId: 'ses_1',
      directory: '/proj/demo',
      active: true,
      placement: 'side',
      width: 680,
      height: 800,
    });
    assert.equal(loadingTree.__type, 'col');
    assert.equal(loadingTree.props.key, 'rex-embed-root');
    assert.equal(loadingTree.children?.[0]?.__type, 'embed');
    assert.equal(loadingTree.children?.[0]?.props.embed, 'embed-1');

    // Transition embed to ready -> pushes rex-sync message (host context + theme + focus) and keeps ui.embed mounted
    harness.setEmbedReady('embed-1');
    await harness.drain();

    const readyTree = panel.render(fakeView, {
      sessionId: 'ses_1',
      directory: '/proj/demo',
      active: true,
      placement: 'side',
      width: 680,
      height: 800,
    });
    assert.equal(readyTree.__type, 'col');
    assert.equal(readyTree.children?.[0]?.__type, 'embed');
    assert.equal(readyTree.children?.[0]?.props.embed, 'embed-1');
    assert.equal(readyTree.children?.[0]?.props.radius, 10);

    const syncMsg = harness.embedMessages.at(-1);
    assert.ok(syncMsg, 'should push rex-sync message to embed when ready');
    assert.equal(syncMsg.payload.type, 'rex-sync');
    assert.equal(syncMsg.payload.host.host, 'opencode');
    assert.equal(syncMsg.payload.host.conversationId, 'ses_1');
    assert.equal(syncMsg.payload.host.locale, 'zh-CN');
    assert.equal(syncMsg.payload.host.blockId, 'block:b1');
    assert.equal(syncMsg.payload.host.scope, 'managed');
    assert.equal(syncMsg.payload.theme.scheme, 'dark');
    assert.equal(syncMsg.payload.theme.cssVariables['--background'], '#1a1b26');
    assert.ok(syncMsg.payload.theme.cssVariables['--font-family'].startsWith('Inter, '));
    assert.ok(syncMsg.payload.theme.cssVariables['--terminal-font-family'].startsWith('"JetBrains Mono", '));
    assert.ok(syncMsg.payload.theme.cssVariables['--terminal-font-family'].includes('monospace'));

    // Theme change pushes updated light palette to embed immediately (no timer debounce)
    harness.setDark(false);
    await harness.drain();
    const lightMsg = harness.embedMessages.at(-1);
    assert.equal(lightMsg.payload.theme.scheme, 'light');
    assert.equal(lightMsg.payload.theme.cssVariables['--background'], '#fafafa');

    // Subsequent renders keep returning the live embed node (mounted registry stays populated)
    const afterThemeTree = panel.render(fakeView, {
      sessionId: 'ses_1',
      directory: '/proj/demo',
      active: true,
      placement: 'side',
      width: 680,
      height: 800,
    });
    assert.equal(afterThemeTree.children?.[0]?.__type, 'embed');
    assert.equal(afterThemeTree.children?.[0]?.props.embed, 'embed-1');

    // Dispose closes embed
    harness.signals.disposing.Fire('window-close');
    assert.equal(harness.embedStates.get('embed-1')?.status, 'closed');
  } finally {
    cleanupTimers();
  }
}

async function testComposerPillMenu() {
  const code = await readFile(path.join(DIST_DIR, 'init.js'), 'utf8');
  const sessions = [{ id: 'ses_1', serverId: 'local', directory: '/proj/demo' }];

  const harness = createPsychoscriptHarness({
    platform: 'macos',
    locale: 'zh-CN',
    sessions,
    rpcImpl: async (_rpcId, method) => {
      if (method === 'syncDesktopSessions') {
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: 1 } };
      }
      if (method === 'boardSummary') {
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            rexAvailable: true,
            etag: 'etag-pill',
            conversationId: 'ses_1',
            counts: { conv: 1, managed: 1, all: 1 },
            agents: [
              {
                blockId: 'block:b1',
                sessionId: 'session:s1',
                agentType: 'opencode',
                status: 'busy',
                label: 'OC - Demo',
                topic: 'Demo',
                taskSummary: '',
                cwd: '/proj/demo',
                title: '',
                alive: true,
                managed: true,
                conversationId: 'ses_1',
                doneDetected: false,
                snapshotAvailable: false,
              },
            ],
          },
        };
      }
      return { ok: false, status: 404, text: '' };
    },
  });

  const { cleanupTimers } = await loadGuiWindowHalf(code, harness);
  try {
    await harness.drain();
    const pill = harness.contributions.pills[0];
    assert.equal(typeof pill.renderMenu, 'function', 'host 2.6.3 requires renderMenu to open a composer pill menu');

    const view = { Handler: (cb) => cb };
    const props = { sessionId: 'ses_1', directory: '/proj/demo' };
    const menu = pill.renderMenu(view, props);
    assert.equal(menu?.__type, 'col');
    assert.equal(menu.props.w, 'full');
    assert.equal(menu.props.gap, 0);
    assert.equal(menu.children?.length, 3);

    const divider = menu.children[1];
    assert.equal(divider.__type, 'col');
    assert.equal(divider.props.key, 'rex-pill-divider');

    const agentRow = menu.children[0];
    assert.equal(agentRow.__type, 'row');
    assert.equal(agentRow.props.key, 'rex-pill-agent-block:b1');
    assert.equal(agentRow.props.w, 'full');
    assert.equal(agentRow.props.align, 'center');
    assert.equal(agentRow.props.hover, 'surface-hover');
    assert.equal(agentRow.children?.[0]?.__type, 'icon');
    assert.equal(agentRow.children?.[0]?.props.name, 'console');
    assert.equal(agentRow.children?.[1]?.props.content, 'OC - Demo');
    assert.match(agentRow.children?.[2]?.props.content || '', /opencode · 运行中/);

    const openRow = menu.children[2];
    assert.equal(openRow.__type, 'row');
    assert.equal(openRow.props.key, 'rex-pill-open-board');
    assert.equal(openRow.props.h, 28);
    assert.equal(openRow.props.radius, 4);
    assert.equal(openRow.children?.length, 2);
    assert.equal(typeof openRow.props.onPress, 'function');

    // Pressing an agent row closes the host popover and opens the board focused on that block
    agentRow.props.onPress();
    await harness.drain();
    assert.equal(harness.popoverCloseCount(), 1);
    assert.ok(
      harness.layoutCalls.some((c) => c.op === 'open' && c.panelId === 'board' && c.opts?.sessionId === 'ses_1'),
      'agent row should open the Rex Subagents panel',
    );

    // A session with no matching agents hides the menu
    assert.equal(pill.renderMenu(view, { sessionId: 'ses_other', directory: '/proj/other' }), null);
  } finally {
    cleanupTimers();
  }
}

async function testGuiReconnectAndPortChangeRecovery() {
  const code = await readFile(path.join(DIST_DIR, 'init.js'), 'utf8');
  const sessions = [{ id: 'ses_1', serverId: 'local', directory: '/proj/demo' }];

  // 1) Transient 400 on boardEndpoint during reload retries automatically and succeeds
  let epCalls = 0;
  let currentPort = 4100;
  let summaryFail = false;

  const harness = createPsychoscriptHarness({
    platform: 'macos',
    locale: 'zh-CN',
    sessions,
    rpcImpl: async (_rpcId, method) => {
      if (method === 'syncDesktopSessions') {
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: 1 } };
      }
      if (method === 'boardEndpoint') {
        epCalls += 1;
        if (epCalls === 1) {
          return { ok: false, status: 400, text: 'RPC unavailable', error: 'RPC unavailable' };
        }
        const baseUrl = `http://127.0.0.1:${currentPort}`;
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            port: currentPort,
            baseUrl,
            url: `${baseUrl}/?hostLocale=zh-CN`,
            rexAvailable: true,
          },
        };
      }
      if (method === 'boardSummary') {
        if (summaryFail) {
          return { ok: false, status: 400, text: 'reloading', error: 'reloading' };
        }
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            rexAvailable: true,
            etag: `etag-${currentPort}`,
            conversationId: 'ses_1',
            counts: { conv: 0, managed: 0, all: 0 },
            agents: [],
          },
        };
      }
      return { ok: false, status: 404, text: '' };
    },
  });

  const { cleanupTimers } = await loadGuiWindowHalf(code, harness);
  try {
    await harness.drain();
    const menuItem = harness.contributions.menuItems[0];
    menuItem.run('ses_1');
    await harness.drain();

    assert.equal(epCalls, 2, 'boardEndpoint should retry after transient 400');
    assert.equal(harness.embedStates.get('embed-1')?.url, 'http://127.0.0.1:4100/?hostLocale=zh-CN');

    // 2) Server reload changes loopback port -> summary fails then recovers -> embed navigates to new port automatically
    harness.setEmbedReady('embed-1');
    await harness.drain();
    summaryFail = true;
    harness.signals.routedChanged.Fire(sessions[0]);
    await harness.drain();

    currentPort = 4200;
    summaryFail = false;
    harness.signals.routedChanged.Fire(sessions[0]);
    await harness.drain();

    assert.equal(harness.embedNavigations.length, 1, 'should navigate existing embed to updated loopback port');
    assert.deepEqual(harness.embedNavigations[0], {
      id: 'embed-1',
      url: 'http://127.0.0.1:4200/?hostLocale=zh-CN',
    });
  } finally {
    cleanupTimers();
  }

  // 3) Exhausted initial failure recovers automatically on Server.Connected(true)
  let failEndpoint = true;
  const harness2 = createPsychoscriptHarness({
    platform: 'macos',
    locale: 'zh-CN',
    sessions,
    rpcImpl: async (_rpcId, method) => {
      if (method === 'syncDesktopSessions') {
        return { ok: true, status: 200, text: '{}', json: { ok: true, activeCount: 1 } };
      }
      if (method === 'boardEndpoint') {
        if (failEndpoint) {
          return { ok: false, status: 503, text: 'down', error: 'down' };
        }
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            port: 4300,
            baseUrl: 'http://127.0.0.1:4300',
            url: 'http://127.0.0.1:4300/?hostLocale=zh-CN',
            rexAvailable: true,
          },
        };
      }
      if (method === 'boardSummary') {
        return {
          ok: true,
          status: 200,
          text: '{}',
          json: {
            ok: true,
            rexAvailable: true,
            etag: 'etag-ok',
            conversationId: 'ses_1',
            counts: { conv: 0, managed: 0, all: 0 },
            agents: [],
          },
        };
      }
      return { ok: false, status: 404, text: '' };
    },
  });

  const { cleanupTimers: cleanupTimers2 } = await loadGuiWindowHalf(code, harness2);
  try {
    await harness2.drain();
    harness2.contributions.menuItems[0].run('ses_1');
    await harness2.drain();
    assert.equal(harness2.embedStates.size, 0, 'should not create embed while server is down');

    failEndpoint = false;
    harness2.signals.serverConnected.Fire(true);
    await harness2.drain();

    assert.equal(harness2.embedStates.get('embed-1')?.url, 'http://127.0.0.1:4300/?hostLocale=zh-CN');
  } finally {
    cleanupTimers2();
  }
}

async function run() {
  const tests = [
    ['build artifacts & plugin.toml manifest', testBuildArtifactsAndManifest],
    ['server & rpc hooks, boardEndpoint, and in-memory assets', testServerAndRpcBundleExportsAndHooks],
    ['gui desktop session sync lifecycle', testGuiDesktopSessionSyncLifecycle],
    ['gui panel embed, locale, theme, pill & link handler', testGuiPanelEmbedLocaleThemeAndContributions],
    ['gui reconnect retry, port change navigation & error recovery', testGuiReconnectAndPortChangeRecovery],
    ['composer pill renderMenu opens agents and closes popover', testComposerPillMenu],
  ];
  for (const [name, fn] of tests) {
    await fn();
    console.log(`ok - ${name}`);
  }
  console.log(`ALL ${tests.length} OPENCODE PLUGIN TESTS PASSED`);
}

run().catch((err) => {
  console.error(err?.stack || err);
  process.exitCode = 1;
});
