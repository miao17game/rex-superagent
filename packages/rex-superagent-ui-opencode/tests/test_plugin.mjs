#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, '..');
const DIST_DIR = path.join(PKG_ROOT, 'dist');
const require = createRequire(import.meta.url);

function createInertProxy(name) {
  const proxy = new Proxy(function () {}, {
    get: (_target, prop) => {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive || prop === 'toString') return () => `[inert ${name}]`;
      if (prop === Symbol.hasInstance) return () => false;
      return proxy;
    },
    set: () => true,
    defineProperty: () => true,
    deleteProperty: () => true,
    apply: () => proxy,
    construct: () => proxy,
  });
  return proxy;
}

async function testBuildArtifactsExist() {
  for (const rel of ['server.js', 'rpc.js', 'gui-experimental.cjs']) {
    const target = path.join(DIST_DIR, rel);
    assert.equal(existsSync(target), true, `missing dist/${rel}`);
    const info = await stat(target);
    assert.ok(info.size > 0, `empty dist/${rel}`);
  }
}

async function testServerAndRpcBundleExportsAndHooks() {
  const serverMod = await import(path.join(PKG_ROOT, 'src', 'server.ts'));
  const {
    injectContextGuide,
    injectConversationEnv,
    createDesktopSessionRegistry,
    isDesktopSession,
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

  // 3) desktop session registry: dedup, multi-window isolation, empty unregister, TTL expiry
  const reg = createDesktopSessionRegistry(45_000);
  assert.equal(reg.has('ses_a', 1_000), false);
  assert.equal(reg.sync('win-1', ['ses_a', 'ses_a', ' ', 'ses_b'], 10_000, 1_000), 2);
  assert.equal(reg.has('ses_a', 1_000), true);
  assert.equal(reg.has('ses_b', 1_000), true);
  assert.equal(reg.has('ses_tui', 1_000), false);

  // second window coexists with first window and shares ses_b
  assert.equal(reg.sync('win-2', ['ses_b', 'ses_c'], 20_000, 2_000), 3);
  assert.equal(reg.sync('win-1', [], 10_000, 3_000), 2);
  assert.equal(reg.has('ses_a', 3_000), false);
  assert.equal(reg.has('ses_b', 3_000), true);
  assert.equal(reg.has('ses_c', 3_000), true);

  // TTL expires win-2 at t = 22_000
  assert.equal(reg.has('ses_b', 21_999), true);
  assert.equal(reg.has('ses_b', 22_000), false);
  assert.equal(reg.has('ses_c', 22_000), false);

  // 4) isDesktopSession: direct hit, parentID chain inheritance, cycle protection, TUI miss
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
  const getSession = async id => sessionsMap.get(id);
  assert.equal(await isDesktopSession('ses_root', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_child', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_grandchild', reg, getSession, 10_000), true);
  assert.equal(await isDesktopSession('ses_tui', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('ses_tui_child', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('ses_cycle_a', reg, getSession, 10_000), false);
  assert.equal(await isDesktopSession('', reg, getSession, 10_000), false);

  // 5) end-to-end server plugin setup: TUI skips injection, Desktop + child inject, unregister stops injection
  const serverPlugin = serverMod.default;
  let contextHook = null;
  let rpcHandlers = null;
  const cleanup = await serverPlugin.setup({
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
  try {
    assert.equal(typeof contextHook, 'function');
    assert.equal(typeof rpcHandlers?.syncDesktopSessions, 'function');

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
  } finally {
    await cleanup?.();
  }

  // 6) verify compiled dist/server.js & dist/rpc.js contain new contract and hooks
  const serverCode = await readFile(path.join(DIST_DIR, 'server.js'), 'utf8');
  assert.ok(serverCode.includes('rex-superagent-ui'), 'dist/server.js should contain plugin id');
  assert.ok(serverCode.includes('syncDesktopSessions'), 'dist/server.js should handle syncDesktopSessions');
  assert.ok(serverCode.includes('session.hook') || serverCode.includes('.hook("context"') || serverCode.includes('rex-superagent-ui-integration'));

  const rpcCode = await readFile(path.join(DIST_DIR, 'rpc.js'), 'utf8');
  assert.ok(rpcCode.includes('boardSummary'), 'dist/rpc.js should export boardSummary contract');
  assert.ok(rpcCode.includes('syncDesktopSessions'), 'dist/rpc.js should export syncDesktopSessions contract');
}

async function testGuiBundleSandboxLoadInMainAndWindow() {
  const code = await readFile(path.join(DIST_DIR, 'gui-experimental.cjs'), 'utf8');
  const effectMod = await import(path.join(PKG_ROOT, 'node_modules/effect/dist/index.js'));

  const makeHostSdk = () => ({
    Plugin: { define: def => def },
    Ipc: { define: spec => spec },
    Command: { id: 'command' },
    MenuItem: { id: 'menu-item' },
    Panel: { id: 'panel' },
    ComposerPill: { id: 'composer-pill' },
    LinkHandler: { id: 'link-handler' },
    createKeyed: () => {},
    usePanel: () => ({ visible: () => true, placement: () => 'side' }),
  });

  // Simulate OpenCode Main process Function('require','module','exports', code) without __dirname/__filename
  {
    const mod = { exports: {} };
    const req = id => {
      if (id === '@opencode/plugin/gui' || id === '@opencode/plugin/gui/main') return makeHostSdk();
      if (id === '@opencode/plugin/rpc') return { Rpc: { define: spec => spec } };
      if (id === 'effect') return effectMod;
      if (id === 'solid-js' || id === 'solid-js/web') return createInertProxy(id);
      if (id === 'electron') {
        return {
          WebContentsView: class MockWebContentsView {
            constructor() {
              this.webContents = {
                isDestroyed: () => false,
                close: () => {},
                loadURL: async () => {},
                executeJavaScript: async () => {},
                setWindowOpenHandler: () => {},
                on: () => {},
              };
            }
          },
        };
      }
      if (id.startsWith('node:') || id === 'url') return require(id);
      throw new Error(`Unexpected main require: ${id}`);
    };
    Function('require', 'module', 'exports', code)(req, mod, mod.exports);
    const plugin = mod.exports.default ?? mod.exports;
    assert.equal(typeof plugin.main, 'function');
    assert.equal(typeof plugin.setup, 'function');
  }

  // Simulate OpenCode Window process (node builtins & electron are inert proxies, and `process` is undefined!)
  {
    const prevProcess = globalThis.process;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {};
    globalThis.document = {};
    const mod = { exports: {} };
    const req = id => {
      if (id === '@opencode/plugin/gui' || id === '@opencode/plugin/gui/main') return makeHostSdk();
      if (id === '@opencode/plugin/rpc') return { Rpc: { define: spec => spec } };
      if (id === 'effect') return effectMod;
      if (id === 'solid-js' || id === 'solid-js/web') return createInertProxy(id);
      if (id === 'electron' || id.startsWith('node:') || id === 'url') return createInertProxy(id);
      throw new Error(`Unexpected window require: ${id}`);
    };
    try {
      // Shadow `process` with undefined to match Chromium renderer without nodeIntegration
      Function('require', 'module', 'exports', 'process', code)(req, mod, mod.exports, undefined);
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
      void prevProcess;
    }
    const plugin = mod.exports.default ?? mod.exports;
    assert.equal(typeof plugin.setup, 'function');
  }
}

async function testMainLifecycleAndInMemoryBoardServer() {
  const code = await readFile(path.join(PKG_ROOT, 'dist', 'gui-experimental.cjs'), 'utf8');
  const effectMod = await import(path.join(PKG_ROOT, 'node_modules/effect/dist/index.js'));

  const executedScripts = [];
  const appliedContexts = [];
  let loadedUrl = '';
  let loadCount = 0;
  let embedShown = false;
  let embedDisposed = false;
  let ipcProviderImpl = null;
  let closeHandler = null;
  let pollDesktop;
  let hostDocumentLang = '';

  class FakeWebContentsView {
    constructor() {
      this._listeners = new Map();
      this.webContents = {
        isDestroyed: () => false,
        close: () => {},
        loadURL: async url => {
          loadedUrl = url;
          loadCount += 1;
          for (const fn of this._listeners.get('did-finish-load') || []) fn();
        },
        executeJavaScript: async script => {
          executedScripts.push(script);
          Function('window', script)({ __rexApplyHostContext: payload => appliedContexts.push(payload) });
        },
        setWindowOpenHandler: () => {},
        on: (event, fn) => {
          if (!this._listeners.has(event)) this._listeners.set(event, []);
          this._listeners.get(event).push(fn);
        },
      };
    }
  }

  const fakeWin = {
    id: 42,
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      executeJavaScript: async script => Function('document', `return (${script})`)({
        documentElement: { lang: hostDocumentLang },
      }),
    },
  };
  const fakeCtx = {
    signal: new AbortController().signal,
    log: { write: () => {} },
    windows: {
      get: id => (id === 42 ? fakeWin : undefined),
      list: () => [fakeWin],
      on: (event, fn) => {
        if (event === 'close') closeHandler = fn;
        return () => {};
      },
    },
    embeds: {
      create: (_view, _win) => ({
        id: 'embed-42',
        show: visible => { embedShown = visible; },
        on: () => () => {},
        capture: async () => undefined,
        dispose: () => { embedDisposed = true; },
      }),
    },
    provide: (_token, impl) => {
      ipcProviderImpl = impl;
      return { changed: () => {}, emit: () => {}, dispose: () => {} };
    },
  };

  const mod = { exports: {} };
  const req = id => {
    if (id === '@opencode/plugin/gui' || id === '@opencode/plugin/gui/main') {
      return {
        Plugin: { define: def => def },
        Ipc: { define: spec => spec },
        Command: {},
        MenuItem: {},
        Panel: {},
        ComposerPill: {},
        LinkHandler: {},
        createKeyed: () => {},
        usePanel: () => ({}),
      };
    }
    if (id === '@opencode/plugin/rpc') return { Rpc: { define: spec => spec } };
    if (id === 'effect') return effectMod;
    if (id === 'solid-js' || id === 'solid-js/web') return createInertProxy(id);
    if (id === 'electron') return { WebContentsView: FakeWebContentsView };
    if (id.startsWith('node:') || id === 'url') return require(id);
    throw new Error(`Unexpected require: ${id}`);
  };

  // Run in isolated cwd with no board files on disk to verify 100% in-memory serving
  const prevCwd = process.cwd();
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'rex-opencode-empty-'));
  let cleanup;
  try {
    process.chdir(emptyDir);
    Function('require', 'module', 'exports', 'setInterval', code)(req, mod, mod.exports, callback => {
      pollDesktop = callback;
    });
    const plugin = mod.exports.default;
    cleanup = await plugin.main(fakeCtx);
    assert.ok(ipcProviderImpl, 'main should provide RexBoardIpc');

    const caller = { window: 42, signal: new AbortController().signal };
    const embedRes = await ipcProviderImpl.ensureEmbed({ route: '', locale: 'en' }, caller);
    assert.equal(embedRes.embedId, 'embed-42');
    assert.ok(embedRes.port > 0);
    assert.equal(loadedUrl, `http://127.0.0.1:${embedRes.port}/?hostLocale=en`);

    // Verify all web & vendor routes are served directly from memory
    for (const [route, expectedType] of [
      ['/', 'text/html; charset=utf-8'],
      ['/full', 'text/html; charset=utf-8'],
      ['/styles.css', 'text/css; charset=utf-8'],
      ['/app.js', 'application/javascript; charset=utf-8'],
      ['/vendor/ghostty-web.umd.cjs', 'application/javascript; charset=utf-8'],
      ['/vendor/ghostty-vt.wasm', 'application/wasm'],
    ]) {
      const res = await fetch(`http://127.0.0.1:${embedRes.port}${route}`);
      assert.equal(res.status, 200, route);
      assert.equal(res.headers.get('content-type'), expectedType, route);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 0, `empty body for ${route}`);
      if (expectedType === 'application/wasm') {
        assert.ok(WebAssembly.validate(buf), 'wasm must be valid');
      }
    }

    // Verify health & visible & context injection
    const health = await fetch(`http://127.0.0.1:${embedRes.port}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);

    ipcProviderImpl.setVisible({ visible: true }, caller);
    assert.equal(embedShown, true);

    await ipcProviderImpl.syncContext({
      conversationId: 'ses_test_999',
      scheme: 'dark',
      cssVariables: { '--background': '#1a1b26', '--foreground': '#c0caf5' },
      locale: 'zh-Hans',
      blockId: 'block:focus-123',
      scope: 'conv',
    }, caller);

    assert.ok(executedScripts.some(s => s.includes('theme-change') && s.includes('#1a1b26')));
    assert.ok(executedScripts.some(s => s.includes('rex-host-context') && s.includes('ses_test_999') && s.includes('block:focus-123') && s.includes('zh-Hans')));
    assert.ok(executedScripts.some(s => s.includes('__rexApplyHostContext')));

    // Re-calling ensureEmbed on existing slot with updated locale pushes updated context
    const updatedEmbedRes = await ipcProviderImpl.ensureEmbed({ route: '/', locale: 'en-US' }, caller);
    assert.equal(updatedEmbedRes.url, `http://127.0.0.1:${embedRes.port}/?hostLocale=en-US`);
    assert.ok(executedScripts.at(-1).includes('en-US'));

    // Verify window close cleans up embed and syncContext reports { ok: false } for missing slot
    assert.equal(typeof closeHandler, 'function');
    closeHandler(fakeWin);
    assert.equal(embedDisposed, true);
    const missingSlotSync = await ipcProviderImpl.syncContext({
      conversationId: 'ses_test_999',
      scheme: 'dark',
      cssVariables: {},
      locale: 'en',
    }, caller);
    assert.equal(missingSlotSync.ok, false);

    // 旧窗口插件没有给 ensureEmbed 传 locale，也不会在宿主切语言时发 IPC。
    hostDocumentLang = 'zh-Hans';
    const legacyEmbed = await ipcProviderImpl.ensureEmbed({ route: '/full' }, caller);
    await new Promise(setImmediate);
    assert.equal(new URL(legacyEmbed.url).searchParams.get('hostLocale'), 'zh-Hans');
    assert.equal(appliedContexts.at(-1).locale, 'zh-Hans');
    const loadsBeforeSwitch = loadCount;
    hostDocumentLang = 'en';
    pollDesktop();
    await new Promise(setImmediate);
    assert.equal(appliedContexts.at(-1).locale, 'en');
    assert.equal(loadCount, loadsBeforeSwitch);

    await ipcProviderImpl.syncContext({ conversationId: '', scheme: 'light', cssVariables: {}, locale: 'zh-Hans' }, caller);
    assert.equal(appliedContexts.at(-1).locale, 'en');
  } finally {
    process.chdir(prevCwd);
    await cleanup?.();
    await rm(emptyDir, { recursive: true, force: true });
  }
}

async function testWindowDesktopSessionSyncLifecycle() {
  const code = await readFile(path.join(DIST_DIR, 'gui-experimental.cjs'), 'utf8');
  const effectMod = await import(path.join(PKG_ROOT, 'node_modules/effect/dist/index.js'));

  const effects = [];
  const cleanups = [];
  const fakeSolid = {
    Show: () => null,
    createSignal: init => {
      let val = init;
      return [() => val, next => { val = typeof next === 'function' ? next(val) : next; return val; }];
    },
    createMemo: fn => fn,
    createEffect: fn => {
      effects.push(fn);
      fn();
    },
    onCleanup: fn => {
      cleanups.push(fn);
    },
    onMount: () => {},
  };

  const rpcCalls = [];
  const makeServer = (id, connected = true) => ({
    id,
    connected,
    client: {
      rpc: () => ({
        syncDesktopSessions: async (payload, opts) => {
          rpcCalls.push({ serverId: id, payload, opts });
          return { ok: true, activeCount: payload.sessionIds.length };
        },
      }),
    },
  });

  const serverA = makeServer('sidecar', true);
  const serverOffline = makeServer('offline', false);

  let sessions = [
    { id: 'ses_a1', key: 'sidecar\nses_a1', server: serverA, location: { directory: '/proj/a' } },
    { id: 'ses_a2', key: 'sidecar\nses_a2', server: serverA, location: { directory: '/proj/a' } },
    { id: 'ses_b1', key: 'sidecar\nses_b1', server: serverA, location: { directory: '/proj/b' } },
    { id: 'ses_off', key: 'offline\nses_off', server: serverOffline, location: { directory: '/proj/off' } },
  ];

  const runWindowSetup = async ({ isDesktop }) => {
    effects.length = 0;
    cleanups.length = 0;
    rpcCalls.length = 0;

    const mod = { exports: {} };
    const req = id => {
      if (id === '@opencode/plugin/gui' || id === '@opencode/plugin/gui/main') {
        return {
          Plugin: { define: def => def },
          Ipc: { define: spec => spec },
          Command: { id: 'command' },
          MenuItem: { id: 'menu-item' },
          Panel: { id: 'panel' },
          ComposerPill: { id: 'composer-pill' },
          LinkHandler: { id: 'link-handler' },
          createKeyed: () => {},
          usePanel: () => ({ visible: () => true, placement: () => 'side' }),
        };
      }
      if (id === '@opencode/plugin/rpc') return { Rpc: { define: spec => spec } };
      if (id === 'effect') return effectMod;
      if (id === 'solid-js') return fakeSolid;
      if (id === 'solid-js/web') return createInertProxy(id);
      if (id === 'electron' || id.startsWith('node:') || id === 'url') return createInertProxy(id);
      throw new Error(`Unexpected window require: ${id}`);
    };
    Function('require', 'module', 'exports', 'process', code)(req, mod, mod.exports, undefined);
    const plugin = mod.exports.default;

    const abortController = new AbortController();
    const fakeCtx = {
      id: 'rex-superagent-ui',
      signal: abortController.signal,
      desktop: isDesktop ? {} : undefined,
      main: () => ({
        on: () => () => {},
        ensureEmbed: async () => ({ embedId: 'e1', url: 'http://127.0.0.1:1/full', port: 1, pageReady: true }),
        getBoard: async () => ({ counts: { conv: 0, managed: 0, all: 0 }, agents: [] }),
        syncContext: async () => {},
        setVisible: async () => {},
      }),
      sessions: {
        list: () => sessions,
        current: () => sessions[0],
      },
      appearance: {
        mode: () => 'dark',
        font: () => 'monospace',
      },
      layout: {
        narrow: () => false,
        state: () => 'closed',
        open: () => {},
        hide: () => {},
      },
      add: () => {},
    };

    plugin.setup(fakeCtx);
    await new Promise(r => setTimeout(r, 10));
    return { abortController };
  };

  // 1) Web window (ctx.desktop undefined) must NOT sync desktop sessions
  await runWindowSetup({ isDesktop: false });
  assert.equal(rpcCalls.length, 0, 'web window must not call syncDesktopSessions');
  for (const fn of cleanups) fn();

  // 2) Desktop window syncs grouped targets by (server.id, directory), skipping disconnected servers
  const { abortController } = await runWindowSetup({ isDesktop: true });
  assert.equal(rpcCalls.length, 2, 'should sync two connected directory targets');
  const byDir = new Map(rpcCalls.map(c => [c.opts.location.directory, c.payload]));
  assert.deepEqual(byDir.get('/proj/a')?.sessionIds, ['ses_a1', 'ses_a2']);
  assert.deepEqual(byDir.get('/proj/b')?.sessionIds, ['ses_b1']);
  const clientId = byDir.get('/proj/a')?.clientId;
  assert.ok(clientId && clientId === byDir.get('/proj/b')?.clientId);

  // 3) Closing all tabs in /proj/b sends explicit empty sessionIds to /proj/b
  rpcCalls.length = 0;
  sessions = [sessions[0]];
  for (const eff of effects) eff();
  await new Promise(r => setTimeout(r, 10));
  const afterClose = new Map(rpcCalls.map(c => [c.opts.location.directory, c.payload]));
  assert.deepEqual(afterClose.get('/proj/a')?.sessionIds, ['ses_a1']);
  assert.deepEqual(afterClose.get('/proj/b')?.sessionIds, []);

  // 4) Cleanup after ctx.signal aborts still sends empty sessionIds using standalone timeout signal
  rpcCalls.length = 0;
  abortController.abort();
  for (const fn of cleanups) fn();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].opts.location.directory, '/proj/a');
  assert.deepEqual(rpcCalls[0].payload.sessionIds, []);
  assert.equal(rpcCalls[0].opts.signal?.aborted, false);
}

async function testWindowLocaleFollowsHostApp() {
  const code = await readFile(path.join(DIST_DIR, 'gui-experimental.cjs'), 'utf8');
  const effectMod = require(require.resolve('effect'));
  const contributions = [];
  const syncContexts = [];
  const effects = [];
  const cleanups = [];
  let currentLocale = 'en-US';

  const fakeSolid = {
    Show: () => null,
    createMemo: fn => () => fn(),
    createEffect: fn => { effects.push(fn); fn(); },
    createSignal: init => {
      let val = init;
      return [() => val, next => { val = typeof next === 'function' ? next(val) : next; return val; }];
    },
    onCleanup: fn => { cleanups.push(fn); },
    onMount: () => {},
  };

  const mod = { exports: {} };
  const req = id => {
    if (id === '@opencode/plugin/gui' || id === '@opencode/plugin/gui/main') {
      return {
        Plugin: { define: def => def },
        Ipc: { define: spec => spec },
        Command: { id: 'command' },
        MenuItem: { id: 'menu-item' },
        Panel: { id: 'panel' },
        ComposerPill: { id: 'composer-pill' },
        LinkHandler: { id: 'link-handler' },
        createKeyed: () => {},
        usePanel: () => ({ visible: () => true, placement: () => 'side' }),
      };
    }
    if (id === '@opencode/plugin/rpc') return { Rpc: { define: spec => spec } };
    if (id === 'effect') return effectMod;
    if (id === 'solid-js') return fakeSolid;
    if (id === 'solid-js/web') return createInertProxy(id);
    if (id === 'electron' || id.startsWith('node:') || id === 'url') return createInertProxy(id);
    throw new Error(`Unexpected window require: ${id}`);
  };
  Function('require', 'module', 'exports', 'process', code)(req, mod, mod.exports, undefined);
  const plugin = mod.exports.default;

  const embedCalls = [];
  const abortController = new AbortController();
  const fakeCtx = {
    id: 'rex-superagent-ui',
    signal: abortController.signal,
    desktop: {},
    locale: { locale: () => currentLocale },
    main: () => ({
      on: () => () => {},
      ensureEmbed: async input => {
        embedCalls.push(input);
        return { embedId: 'e1', url: `http://127.0.0.1:1${input?.route || '/'}`, port: 1, pageReady: true };
      },
      getBoard: async () => ({
        ok: true,
        rexAvailable: true,
        etag: 'e',
        conversationId: 'ses_1',
        counts: { conv: 1, managed: 1, all: 1 },
        agents: [{
          blockId: 'blk_1', sessionId: 'ses_r', sessionLabel: '', windowId: '', windowLabel: '',
          label: 'OC - Test', topic: 'Test', agentType: 'opencode', status: 'busy',
          managed: true, cwd: '/tmp', title: '', taskSummary: '', conversationId: 'ses_1',
          alive: true, doneDetected: false,
        }],
      }),
      syncContext: async payload => { syncContexts.push(payload); },
      setVisible: async () => {},
    }),
    sessions: { list: () => [], current: () => ({ id: 'ses_1', key: 'k1' }) },
    appearance: { mode: () => 'dark', font: () => 'monospace' },
    layout: { narrow: () => false, state: () => 'closed', open: () => {}, hide: () => {} },
    add: (kind, entry) => { contributions.push({ kind: kind.id, entry }); },
  };

  plugin.setup(fakeCtx);
  await new Promise(r => setTimeout(r, 80));

  assert.equal(embedCalls[0]?.route, '/');

  const toggleCmd = contributions.find(c => c.kind === 'command');
  const pill = contributions.find(c => c.kind === 'composer-pill');
  assert.equal(toggleCmd.entry().title, 'Toggle Rex Subagents Panel');
  assert.equal(pill.entry.show({ session: { id: 'ses_1' } }).label, '1 subagent running');
  assert.equal(syncContexts.at(-1)?.locale, 'en-US');

  currentLocale = 'ja-JP';
  assert.equal(toggleCmd.entry().title, 'Toggle Rex Subagents Panel');
  assert.equal(pill.entry.show({ session: { id: 'ses_1' } }).label, '1 subagent running');

  currentLocale = 'zh-CN';
  for (const eff of effects) eff();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(toggleCmd.entry().title, '切换 Rex Subagents 面板');
  assert.equal(pill.entry.show({ session: { id: 'ses_1' } }).label, '1 个子代理运行中');
  assert.equal(syncContexts.at(-1)?.locale, 'zh-CN');

  // When host SDK locale and documentElement.lang are both unset, ignore navigator.language ('zh-CN')
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { language: 'zh-CN', platform: 'MacIntel' },
  });
  try {
    currentLocale = '';
    assert.equal(toggleCmd.entry().title, 'Toggle Rex Subagents Panel');
    assert.equal(pill.entry.show({ session: { id: 'ses_1' } }).label, '1 subagent running');
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  }

  abortController.abort();
  for (const fn of cleanups) fn();
}

async function run() {
  const tests = [
    ['build artifacts exist', testBuildArtifactsExist],
    ['server & rpc hooks and exports', testServerAndRpcBundleExportsAndHooks],
    ['gui bundle loads in main & window sandboxes', testGuiBundleSandboxLoadInMainAndWindow],
    ['window desktop session sync lifecycle', testWindowDesktopSessionSyncLifecycle],
    ['window locale follows host app', testWindowLocaleFollowsHostApp],
    ['main lifecycle & in-memory board routes', testMainLifecycleAndInMemoryBoardServer],
  ];
  for (const [name, fn] of tests) {
    await fn();
    console.log(`ok - ${name}`);
  }
  console.log(`ALL ${tests.length} OPENCODE PLUGIN TESTS PASSED`);
}

run().catch(err => {
  console.error(err?.stack || err);
  process.exitCode = 1;
});
