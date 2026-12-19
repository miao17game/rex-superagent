import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBoardUrl,
  createHostRequestHandler,
  createHostState,
  parseSyncPayload,
  sanitizeHostTheme,
  summarizeBoardPayload,
} from '../dist/host-integration.js';
import { injectBoardToken, startBoardServer } from '../dist/board-server.js';
import { apply as applyHost, CONTEXT_GUIDE } from '../dist/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, '..');
const PACKAGE_NAME = '@bigmogician/rex-superagent-ui-dsh';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => {
      server.closeIdleConnections?.();
      server.close(() => resolve());
    });
  }
}

function parseJsonResponse(response) {
  return response.json();
}

await test('manifest, icon, locales and client bundle identity', async () => {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.name, PACKAGE_NAME);
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.exports['.'], './dist/index.js');
  assert.equal(manifest.exports['./client'], './dist/client.js');
  assert.equal(manifest.exports['./icon'], './icon.svg');
  assert.ok(manifest.engines.dsh);
  for (const file of ['dist/index.js', 'dist/client.js', 'dist/board-server.js', 'dist/host-integration.js', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json', 'vendor/backend.mjs', 'vendor/web/index.html', 'vendor/web/app.js', 'vendor/web/vendor/ghostty-web.umd.cjs', 'vendor/web/vendor/ghostty-vt.wasm']) {
    const content = await readFile(path.join(PACKAGE_ROOT, file));
    assert.ok(content.length > 0, `${file} must not be empty`);
  }
  const icon = await readFile(path.join(PACKAGE_ROOT, 'icon.svg'), 'utf8');
  assert.match(icon, /width="36"/);
  assert.match(icon, /height="36"/);
  assert.match(icon, /viewBox="0 0 36 36"/);
  assert.ok(!/<(?:script|style|text|image|foreignObject)\b/i.test(icon));
  const en = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'locale/en.json'), 'utf8'));
  const zh = JSON.parse(await readFile(path.join(PACKAGE_ROOT, 'locale/zh.json'), 'utf8'));
  assert.ok(en.meta.title && en.meta.description);
  assert.ok(zh.meta.title && zh.meta.description);
  const clientSource = await readFile(path.join(PACKAGE_ROOT, 'dist/client.js'), 'utf8');
  assert.ok(clientSource.includes(`id: '${PACKAGE_NAME}'`) || clientSource.includes(`id: "${PACKAGE_NAME}"`));
  assert.ok(CONTEXT_GUIDE.includes('DSH_REX_BOARD_URL'));
});

await test('host sanitizers and board URL', async () => {
  const theme = sanitizeHostTheme({
    scheme: 'dark',
    cssVariables: {
      '--background': ' #111111 ',
      '--x': 'red; background:url(javascript:alert(1))',
      invalid: 'red',
      '--num': 5,
    },
  });
  assert.deepEqual(theme, { scheme: 'dark', cssVariables: { '--background': '#111111' } });
  assert.equal(sanitizeHostTheme('not-an-object'), null);
  assert.equal(sanitizeHostTheme({ cssVariables: { '--x': 'a<b' } }), null);

  const sync = parseSyncPayload({
    conversationId: '  sess-1 ',
    locale: 'zh-CN',
    theme: { scheme: 'light', cssVariables: { '--foreground': 'rgb(1, 2, 3)' } },
  });
  assert.equal(sync.conversationId, 'sess-1');
  assert.equal(sync.locale, 'zh-CN');
  assert.equal(sync.theme.scheme, 'light');
  assert.deepEqual(parseSyncPayload({ conversationId: 'x'.repeat(300), locale: 'bad locale!' }), {});

  const url = new URL(buildBoardUrl({ origin: 'http://127.0.0.1:1234', token: 'abc', conversationId: 'sess-1', locale: 'zh-CN' }));
  assert.equal(url.origin, 'http://127.0.0.1:1234');
  assert.equal(url.searchParams.get('token'), 'abc');
  assert.equal(url.searchParams.get('conversationId'), 'sess-1');
  assert.equal(url.searchParams.get('hostLocale'), 'zh-CN');
  assert.equal(buildBoardUrl({ origin: '', token: 'abc' }), '');

  const summary = summarizeBoardPayload({
    conversationId: 'sess-9',
    counts: { conv: 1, managed: 2, all: 3 },
    agents: [{ blockId: 'block:1', status: 'busy', alive: true, extra: 'dropped' }],
  }, { boardUrl: 'http://127.0.0.1:1/?token=t' });
  assert.equal(summary.ok, true);
  assert.equal(summary.conversationId, 'sess-9');
  assert.deepEqual(summary.counts, { conv: 1, managed: 2, all: 3 });
  assert.equal(summary.agents[0].blockId, 'block:1');
  assert.equal(summary.agents[0].extra, undefined);
  assert.equal(summary.boardUrl, 'http://127.0.0.1:1/?token=t');
});

await test('host summary and sync routes', async () => {
  const state = createHostState();
  const seen = [];
  const handler = createHostRequestHandler({
    state,
    buildUrl: ({ conversationId, locale }) => buildBoardUrl({ origin: 'http://127.0.0.1:5555', token: 'tok', conversationId, locale }),
    handleBoard: async (conversationId) => {
      seen.push(conversationId);
      return {
        conversationId,
        counts: { conv: 1, managed: 2, all: 3 },
        agents: [{ blockId: 'block:1', sessionId: 'session:1', agentType: 'codex', status: 'waiting_approval', alive: true }],
      };
    },
  });
  await withServer(handler, async (baseUrl) => {
    let response = await fetch(`${baseUrl}/rex-superagent/summary?conversationId=sess-42&locale=zh-CN`);
    assert.equal(response.status, 200);
    const body = await parseJsonResponse(response);
    assert.equal(body.ok, true);
    assert.equal(body.conversationId, 'sess-42');
    assert.equal(seen.at(-1), 'sess-42');
    assert.equal(body.counts.conv, 1);
    assert.equal(body.agents[0].status, 'waiting_approval');
    assert.ok(body.boardUrl.includes('conversationId=sess-42'));
    assert.ok(body.boardUrl.includes('hostLocale=zh-CN'));
    assert.equal(state.conversationId, 'sess-42');
    assert.equal(state.locale, 'zh-CN');

    response = await fetch(`${baseUrl}/rex-superagent/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'sess-43',
        locale: 'en-US',
        theme: { scheme: 'dark', cssVariables: { '--background': '#000000' } },
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await parseJsonResponse(response), { ok: true });
    assert.equal(state.conversationId, 'sess-43');
    assert.equal(state.locale, 'en-US');
    assert.equal(state.theme.scheme, 'dark');

    response = await fetch(`${baseUrl}/rex-superagent/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    assert.equal(response.status, 400);
    response = await fetch(`${baseUrl}/rex-superagent/sync`);
    assert.equal(response.status, 405);
    response = await fetch(`${baseUrl}/rex-superagent/nope`);
    assert.equal(response.status, 404);

    const handlerWithFailure = createHostRequestHandler({
      state,
      buildUrl: () => 'http://127.0.0.1:5555/board',
      handleBoard: async () => { throw new Error('boom'); },
    });
    await withServer(handlerWithFailure, async (failureBase) => {
      response = await fetch(`${failureBase}/rex-superagent/summary`);
      assert.equal(response.status, 200);
      const failed = await parseJsonResponse(response);
      assert.equal(failed.ok, false);
      assert.equal(failed.error, 'boom');
      assert.equal(failed.boardUrl, 'http://127.0.0.1:5555/board');
    });
  });
});

await test('token-protected board server', async () => {
  const calls = [];
  const stubBackend = {
    async handle(method, pathname, data, headers) {
      calls.push({ method, pathname, data, headers });
      if (pathname === '/' || pathname === '/full') {
        return {
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><meta name="rex-host-locale" content="zh-CN"></head><body><div id="root"></div></body></html>',
        };
      }
      if (pathname === '/app.js') return { status: 200, contentType: 'application/javascript', body: 'console.log(1)' };
      if (pathname === '/api/board') return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, method, data }) };
      if (pathname === '/api/action') return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, method, data }) };
      if (pathname === '/api/settings') return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, method, data }) };
      return { status: 404, contentType: 'application/json', body: '{}' };
    },
    close() {},
  };
  assert.ok(injectBoardToken('<html><head></head></html>', 'tok').includes('window.__REX_BOARD_TOKEN__="tok"'));
  const started = await startBoardServer({ backend: stubBackend, token: 'token-123' });
  try {
    let response = await fetch(`${started.origin}/`);
    assert.equal(response.status, 403);
    assert.ok(!(await response.text()).includes('token-123'));

    response = await fetch(`${started.origin}/?token=wrong`);
    assert.equal(response.status, 403);

    response = await fetch(`${started.origin}/?token=token-123&conversationId=sess-1`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('window.__REX_BOARD_TOKEN__="token-123"'));
    assert.match(html, /window\.__REX_BOARD_TOKEN__="token-123";<\/script>\s*<\/head>/);
    assert.equal(calls.at(-1).pathname, '/');
    assert.equal(calls.at(-1).data.token, undefined);
    assert.equal(calls.at(-1).data.conversationId, 'sess-1');

    response = await fetch(`${started.origin}/app.js`);
    assert.equal(response.status, 200);

    response = await fetch(`${started.origin}/api/board?scope=conv`);
    assert.equal(response.status, 401);

    response = await fetch(`${started.origin}/api/board?scope=conv`, {
      headers: { 'x-rex-board-token': 'token-123' },
    });
    assert.equal(response.status, 200);
    const board = await response.json();
    assert.equal(board.method, 'GET');
    assert.equal(board.data.scope, 'conv');

    response = await fetch(`${started.origin}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rex-board-token': 'token-123' },
      body: JSON.stringify({ action: 'approve', blockId: 'block:1' }),
    });
    assert.equal(response.status, 200);
    const action = await response.json();
    assert.equal(action.method, 'POST');
    assert.equal(action.data.action, 'approve');

    response = await fetch(`${started.origin}/api/settings`);
    assert.equal(response.status, 401);

    response = await fetch(`${started.origin}/api/settings?host=dsh`, {
      headers: { 'x-rex-board-token': 'token-123' },
    });
    assert.equal(response.status, 200);
    const gotSettings = await response.json();
    assert.equal(gotSettings.method, 'GET');
    assert.equal(gotSettings.data.host, 'dsh');

    response = await fetch(`${started.origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rex-board-token': 'token-123' },
      body: JSON.stringify({ host: 'dsh', settings: { fontSizeDelta: 2 } }),
    });
    assert.equal(response.status, 200);
    const savedSettings = await response.json();
    assert.equal(savedSettings.method, 'POST');
    assert.deepEqual(savedSettings.data.settings, { fontSizeDelta: 2 });

    response = await fetch(`${started.origin}/nope`);
    assert.equal(response.status, 404);

    const hostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest(`${started.origin}/app.js`, { headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(hostStatus, 403);
  } finally {
    await started.close();
  }
});

await test('host apply registers services and cleans up', async () => {
  const previousRexBin = process.env.REX_BIN;
  process.env.REX_BIN = '/nonexistent/rex-binary';
  const cleanups = [];
  const routes = [];
  let shellEnvContributor = null;
  let promptSection = null;
  const scopeEffect = (fn) => {
    const dispose = fn();
    if (typeof dispose === 'function') cleanups.push(dispose);
    return () => {};
  };
  const ctx = {
    logger: { warn: () => {} },
    effect: scopeEffect,
    inject(_services, callback) {
      callback({
        effect: scopeEffect,
        webServer: {
          register(route) {
            routes.push(route);
            return () => {};
          },
        },
        shellEnv: {
          register(contributor) {
            shellEnvContributor = contributor;
            return () => {};
          },
        },
        systemPrompt: {
          section(section) {
            promptSection = section;
            return () => {};
          },
        },
      });
    },
  };
  let boardUrl = '';
  try {
    applyHost(ctx);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].kind, 'prefix');
    assert.equal(routes[0].path, '/rex-superagent');
    assert.equal(routes[0].auth, 'anonymous');
    assert.equal(typeof routes[0].handler, 'function');
    assert.equal(shellEnvContributor.name, 'rex-superagent-ui');
    assert.ok(shellEnvContributor.variables.DSH_REX_BOARD_URL);
    assert.equal(promptSection.name, 'integration:rex-superagent');
    assert.equal(promptSection.interpolate, false);
    assert.equal(promptSection.text, CONTEXT_GUIDE);

    const execution = { agent: { session: { header: { id: 'dsh-session-1' } } } };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const env = shellEnvContributor.resolve(execution);
      if (env.DSH_REX_BOARD_URL) {
        boardUrl = env.DSH_REX_BOARD_URL;
        break;
      }
      await sleep(25);
    }
    assert.ok(boardUrl, 'board URL should become available after startup');
    const parsed = new URL(boardUrl);
    assert.equal(parsed.hostname, '127.0.0.1');
    assert.equal(parsed.searchParams.get('conversationId'), 'dsh-session-1');
    assert.match(parsed.searchParams.get('token') || '', /^[0-9a-f]{48}$/);

    const page = await fetch(boardUrl);
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('window.__REX_BOARD_TOKEN__'));

    await withServer(routes[0].handler, async (baseUrl) => {
      let response = await fetch(`${baseUrl}/rex-superagent/summary?conversationId=dsh-session-1&locale=ja`);
      assert.equal(response.status, 200);
      const summary = await response.json();
      assert.equal(summary.ok, true);
      assert.equal(summary.conversationId, 'dsh-session-1');
      const summaryBoardUrl = new URL(summary.boardUrl);
      const baseBoardUrl = new URL(boardUrl);
      assert.equal(summaryBoardUrl.origin, baseBoardUrl.origin);
      assert.equal(summaryBoardUrl.searchParams.get('token'), baseBoardUrl.searchParams.get('token'));
      assert.equal(summaryBoardUrl.searchParams.get('conversationId'), 'dsh-session-1');
      assert.equal(summaryBoardUrl.searchParams.get('hostLocale'), 'ja');
      response = await fetch(`${baseUrl}/rex-superagent/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'dsh-session-1', locale: 'zh-CN', theme: { scheme: 'dark', cssVariables: { '--background': '#101010' } } }),
      });
      assert.equal(response.status, 200);
    });
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { cleanup(); } catch {}
    }
    if (previousRexBin === undefined) delete process.env.REX_BIN;
    else process.env.REX_BIN = previousRexBin;
  }
  await sleep(60);
  await assert.rejects(fetch(boardUrl));
});

await test('client module registers the sidebar board tab, pill, command and shortcut', async () => {
  const original = {};
  const keys = ['window', 'document', 'MutationObserver', 'matchMedia', 'fetch', 'navigator'];
  for (const key of keys) original[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  let loaded = null;
  let openTabCall = null;
  let syncPosts = 0;
  const listeners = { window: new Map(), document: new Map() };
  const fetchCalls = [];
  const fakeWindow = {
    __ModuleLoader__: { load(entry) { loaded = entry; } },
    addEventListener(type, listener) { listeners.window.set(type, listener); },
    removeEventListener(type) { listeners.window.delete(type); },
    open() {},
  };
  const fakeDocument = {
    visibilityState: 'hidden',
    documentElement: { lang: 'zh-CN', style: {}, dataset: {}, classList: { add() {}, remove() {} } },
    body: { hasAttribute: () => false, style: {} },
    addEventListener(type, listener) { listeners.document.set(type, listener); },
    removeEventListener(type) { listeners.document.delete(type); },
  };
  const fakeFetch = async (url, options) => {
    fetchCalls.push({ url: String(url), options });
    if (String(url).startsWith('/rex-superagent/sync')) {
      syncPosts += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        boardUrl: 'http://127.0.0.1:4567/?token=tok&conversationId=session-1',
        counts: { conv: 0, managed: 0, all: 0 },
        agents: [],
      }),
    };
  };
  const restore = () => {
    for (const key of keys) {
      if (original[key] === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, original[key]);
    }
  };
  let cleanupEffects = () => {};
  try {
    globalThis.window = fakeWindow;
    globalThis.document = fakeDocument;
    globalThis.MutationObserver = class { observe() {} disconnect() {} };
    globalThis.matchMedia = () => ({ addEventListener() {}, removeEventListener() {} });
    globalThis.fetch = fakeFetch;
    const clientSource = await readFile(path.join(PACKAGE_ROOT, 'dist/client.js'), 'utf8');
    // eslint-disable-next-line no-new-func
    new Function(clientSource)();
    assert.ok(loaded, 'client bundle must register a module factory');
    assert.equal(loaded.id, PACKAGE_NAME);
    const React = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (initial) => [initial, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: (value) => ({ current: value }),
    };
    const plugin = loaded.factory((id) => {
      assert.equal(id, 'react');
      return React;
    });
    assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']);

    const dictionaries = [];
    const slots = [];
    const tabTypes = [];
    const commands = [];
    const shortcuts = [];
    const effects = [];
    const registerEffect = (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return () => {};
    };
    cleanupEffects = () => {
      for (const dispose of effects.reverse()) {
        try { dispose(); } catch {}
      }
    };
    const ctx = {
      effect: registerEffect,
      locale: {
        register(ns, dicts) {
          dictionaries.push({ ns, dicts });
          return () => {};
        },
        bind(ns) {
          const entry = dictionaries.find((item) => item.ns === ns);
          return (key, params) => {
            const dict = (globalThis.document?.documentElement?.lang || '').startsWith('zh') ? entry.dicts.zh : entry.dicts.en;
            const value = dict[key];
            if (typeof value !== 'string') return key;
            return value.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? `{${name}}`));
          };
        },
      },
      slots: {
        inject(_name, factory) { return factory(); },
        register(entry, Component) {
          const face = entry.inject ? entry.inject('session-1') : {};
          slots.push({ entry, Component, face });
          return () => {};
        },
      },
      sidebarRight: {
        mounted: { getSnapshot: () => 'session-1' },
        openTab(kind, options) { openTabCall = { kind, options }; },
      },
      sidebarRightTabs: {
        register(definition) {
          tabTypes.push(definition);
          return () => {};
        },
        get(kind) { return tabTypes.find((definition) => definition.kind === kind); },
      },
      inject(_services, callback) {
        callback({
          effect: registerEffect,
          commandUi: {
            register(contribution) {
              commands.push(contribution);
              return () => {};
            },
          },
          shortcuts: {
            register(command) {
              shortcuts.push(command);
              return () => {};
            },
          },
        });
      },
    };
    plugin.apply(ctx);
    assert.equal(dictionaries.length, 1);
    assert.equal(dictionaries[0].ns, 'rex-superagent');
    assert.deepEqual(Object.keys(dictionaries[0].dicts.zh).sort(), Object.keys(dictionaries[0].dicts.en).sort());
    assert.equal(dictionaries[0].dicts.en['pill.waiting'], '{count} subagents waiting for approval');
    assert.equal(dictionaries[0].dicts.en['pill.waitingOne'], '1 subagent waiting for approval');
    assert.equal(dictionaries[0].dicts.en['board.title'], 'Rex Subagents');
    assert.equal(dictionaries[0].dicts.zh['pill.waiting'], '{count} 个子代理等待审批');
    assert.equal(dictionaries[0].dicts.zh['notice.openFailed'], '无法打开 Rex Subagents 看板，请确认 Rex 与看板服务正在运行。');

    assert.equal(tabTypes.length, 1);
    assert.equal(tabTypes[0].id, `${PACKAGE_NAME}/board`);
    assert.equal(tabTypes[0].kind, 'rex-board');
    assert.equal(tabTypes[0].title(), 'Rex Subagents');
    assert.equal(tabTypes[0].guide.length, 1);
    assert.equal(tabTypes[0].guide[0].title(), 'Rex Subagents');
    assert.equal(tabTypes[0].guide[0].description(), '打开当前会话的 Rex Subagents 实时看板');
    assert.equal(typeof tabTypes[0].guide[0].icon, 'function');

    const dockSlot = slots.find((slot) => slot.entry.name === 'conversation.composer.dock');
    const boardSlot = slots.find((slot) => slot.entry.name === 'sidebar.right.pane.tab');
    assert.ok(dockSlot, 'composer dock slot must be registered');
    assert.ok(boardSlot, 'sidebar tab body slot must be registered');
    assert.equal(dockSlot.entry.id, 'rex-subagents');
    assert.equal(dockSlot.entry.locale, 'rex-superagent');
    assert.equal(typeof dockSlot.Component, 'function');
    assert.equal(typeof dockSlot.face.openBoard, 'function');
    assert.equal(boardSlot.entry.key, `${PACKAGE_NAME}/board`);
    assert.equal(boardSlot.entry.locale, 'rex-superagent');
    assert.equal(typeof boardSlot.Component, 'function');
    assert.equal(await boardSlot.face.loadBoardUrl('session-1'), 'http://127.0.0.1:4567/?token=tok&conversationId=session-1');

    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, 'rex-board');
    assert.equal(commands[0].ui.kind, 'action');
    assert.equal(commands[0].label(), 'Rex Subagents');
    assert.equal(commands[0].description(), '打开 Rex Subagents 实时看板');

    assert.equal(shortcuts.length, 1);
    assert.equal(shortcuts[0].id, 'rex-subagents.open');
    assert.equal(shortcuts[0].resolve().status, 'handled');
    assert.deepEqual(shortcuts[0].defaults['desktop:macos'], { code: 'KeyR', modifiers: ['primary', 'alt'] });

    const opened = await dockSlot.face.openBoard('session-1');
    assert.equal(opened, true);
    assert.equal(openTabCall.kind, 'rex-board');
    assert.equal(openTabCall.options, undefined);
    assert.ok(fetchCalls.some((call) => call.url.startsWith('/rex-superagent/summary?conversationId=session-1')));
    assert.equal(syncPosts, 0);

    const liveFetch = globalThis.fetch;
    const liveWarn = console.warn;
    console.warn = () => {};
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: 'board offline' }) });
    assert.equal(await dockSlot.face.openBoard('session-1'), false);
    console.warn = liveWarn;
    globalThis.fetch = liveFetch;

    const originalGet = ctx.sidebarRightTabs.get;
    ctx.sidebarRightTabs.get = () => undefined;
    fakeWindow.open = () => null;
    assert.equal(await dockSlot.face.openBoard('session-1'), false);
    let popup = { opener: {} };
    fakeWindow.open = () => popup;
    assert.equal(await dockSlot.face.openBoard('session-1'), true);
    assert.equal(popup.opener, null);
    ctx.sidebarRightTabs.get = originalGet;
  } finally {
    cleanupEffects();
    restore();
  }
});

console.log(`\n${passed} test groups passed`);
