import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const [script, html] = await Promise.all(['app.js', 'index.html'].map(file =>
  readFile(new URL(`../web/${file}`, import.meta.url), 'utf8'),
));
const SHOW_EXITED_KEY = 'rex_board_show_exited';
const exited = { blockId: 'block:exited', label: 'Exited task', status: 'exited', alive: false };
const active = { blockId: 'block:active', label: 'Active task', status: 'busy', alive: true };

function makeNode(className = '') {
  const node = Object.assign(new EventTarget(), {
    className,
    children: [],
    dataset: {},
    style: { getPropertyValue: () => '' },
    getContext: () => null,
    setAttribute(name, value) { this[name] = value; },
    closest() { return node; },
    appendChild(child) { this.children.push(child); },
    replaceChildren(fragment) { this.children = fragment?.children || []; },
    remove() {},
  });
  const apply = (update) => {
    const classes = new Set(node.className.split(/\s+/).filter(Boolean));
    update(classes);
    node.className = [...classes].join(' ');
  };
  node.classList = {
    add: name => apply(classes => classes.add(name)),
    remove: name => apply(classes => classes.delete(name)),
    contains: name => node.className.split(/\s+/).includes(name),
    toggle: (name, enabled = !node.classList.contains(name)) => enabled ? node.classList.add(name) : node.classList.remove(name),
  };
  return node;
}

function makeBoard({ search = '?conversationId=conv-a', metaHostLocale = '', sidecar = undefined, navigatorLanguage = 'zh-CN' } = {}) {
  const nodes = new Map([...html.matchAll(/<[a-z][^>]*\bid="([\w-]+)"[^>]*>/g)]
    .map(([tag, id]) => [id, makeNode(tag.match(/\bclass="([^"]+)"/)?.[1])]));
  const scopes = [...html.matchAll(/\bdata-scope="(\w+)"/g)].map(([, scope]) =>
    Object.assign(makeNode(), { dataset: { scope } }));
  const i18nNodes = [...html.matchAll(/\bdata-i18n="([\w-]+)"/g)].map(([, key]) =>
    Object.assign(makeNode(), { getAttribute: attr => attr === 'data-i18n' ? key : null }));
  const node = id => nodes.get(id);
  const requests = [];
  const prefs = new Map();
  const metaNode = metaHostLocale ? { getAttribute: attr => attr === 'content' ? metaHostLocale : null } : null;
  const document = Object.assign(new EventTarget(), {
    documentElement: makeNode(),
    getElementById: node,
    querySelector: selector => selector === 'meta[name="rex-host-locale"]' ? metaNode : makeNode(),
    querySelectorAll: selector => selector === '.scope-btn' ? scopes : selector === '[data-i18n]' ? i18nNodes : [],
    createElement: () => makeNode(),
    createDocumentFragment: () => makeNode(),
  });
  const window = Object.assign(new EventTarget(), {
    ...(sidecar ? { sidecar } : {}),
    localStorage: {
      getItem: key => prefs.get(key) ?? null,
      setItem: (key, value) => prefs.set(key, value),
      removeItem: key => prefs.delete(key),
    },
  });
  class Observer { observe() {} }
  runInNewContext(script, {
    window, document, URLSearchParams,
    navigator: { language: navigatorLanguage, languages: [navigatorLanguage] },
    location: { pathname: '/full', search },
    fetch: url => new Promise((resolve, reject) => {
      assert.ok(url.startsWith('/api/board?'), url);
      requests.push({ url: new URL(url, 'http://localhost'), resolve, reject });
    }),
    MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => new EventTarget(),
    getComputedStyle: element => element.style,
    requestAnimationFrame() {}, setTimeout() {}, clearTimeout() {}, setInterval() {},
  }, { filename: 'web/app.js' });

  return {
    node, requests, prefs, document,
    i18nText: key => i18nNodes.find(item => item.getAttribute('data-i18n') === key)?.textContent ?? '',
    cards: () => node('cards').children.map(card => card.dataset.blockId),
    hidden: id => node(id).classList.contains('hidden'),
    setShowExited(checked) {
      const toggle = node('show-exited');
      toggle.checked = checked;
      toggle.dispatchEvent(new Event('change'));
    },
    setScope(scope) { scopes.find(button => button.dataset.scope === scope).dispatchEvent(new Event('click')); },
    resumePolling() { document.dispatchEvent(new Event('visibilitychange')); },
    pushContext(payload) { window.__rexApplyHostContext(payload); },
    async reply(index, { agents = [], unchanged = false, hostLocale = undefined, homeDir = undefined } = {}) {
      assert.ok(requests[index], `缺少第 ${index + 1} 次看板请求`);
      const convAgents = agents.filter(agent => !agent.conversationId || agent.conversationId === 'conv-a');
      const activeConv = convAgents.filter(agent => agent.alive !== false && agent.status !== 'exited').length;
      const activeManaged = agents.filter(agent => agent.managed !== false && agent.alive !== false && agent.status !== 'exited').length;
      requests[index].resolve({
        ok: true,
        json: async () => ({
          agents,
          unchanged,
          etag: `etag-${index}`,
          counts: {
            conv: convAgents.length,
            managed: agents.filter(agent => agent.managed !== false).length,
            all: agents.filter(agent => agent.alive !== false).length,
            activeConv,
            activeManaged,
          },
          ...(hostLocale !== undefined ? { hostLocale } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
        }),
      });
      await setImmediate();
    },
  };
}

test('关闭已退出开关后清除卡片和详情，数据未变化时也不残留', async () => {
  const board = makeBoard();
  await board.reply(0, { agents: [exited] });
  assert.deepEqual(board.cards(), []);
  board.node('empty-show-exited-btn').dispatchEvent(new Event('click'));
  assert.deepEqual(board.cards(), [exited.blockId]);
  assert.equal(board.hidden('list-empty-other'), true);
  assert.equal(board.hidden('detail-body'), false);
  assert.equal(board.prefs.get(SHOW_EXITED_KEY), '1');

  board.resumePolling();
  assert.equal(board.requests[1].url.searchParams.get('etag'), 'etag-0');
  board.setShowExited(false);
  assert.deepEqual(board.cards(), []);
  assert.equal(board.node('show-exited').checked, false);
  assert.equal(board.hidden('list-empty-other'), false);
  assert.equal(board.hidden('detail-body'), true);
  assert.equal(board.prefs.has(SHOW_EXITED_KEY), false);
  await board.reply(1, { unchanged: true });
  assert.deepEqual(board.cards(), []);
  assert.equal(board.hidden('list-empty-other'), false);
});

test('宿主聚焦已缓存或尚未加载的已退出任务时展开列表，不写入偏好', async () => {
  for (const cached of [true, false]) {
    const board = makeBoard();
    if (cached) await board.reply(0, { agents: [exited] });
    board.pushContext({ blockId: exited.blockId });
    if (!cached) await board.reply(0, { agents: [exited] });
    assert.equal(board.node('show-exited').checked, true);
    assert.deepEqual(board.cards(), [exited.blockId]);
    assert.equal(board.hidden('list-empty-other'), true);
    assert.equal(board.node('detail-label').textContent, exited.label);
    assert.equal(board.prefs.has(SHOW_EXITED_KEY), false);
  }
});

test('范围或会话切走再切回时，旧请求的成功和失败都不能更新界面', async () => {
  const board = makeBoard();
  board.setScope('all');
  board.setScope('conv');
  await board.reply(0, { agents: [active] });
  assert.deepEqual(board.cards(), []);
  assert.equal(board.hidden('list-skeleton'), false);
  assert.equal(board.requests[1].url.searchParams.get('scope'), 'conv');

  board.pushContext({ conversationId: 'conv-b' });
  board.pushContext({ conversationId: 'conv-a' });
  board.requests[1].reject(new Error('旧请求失败'));
  await setImmediate();
  assert.equal(board.hidden('list-error'), true);
  assert.equal(board.hidden('list-skeleton'), false);
  assert.equal(board.requests[2].url.searchParams.get('conversationId'), 'conv-a');
  await board.reply(2, { agents: [active] });
  assert.deepEqual(board.cards(), [active.blockId]);
  assert.equal(board.hidden('list-skeleton'), true);

  board.pushContext({ conversationId: 'conv-b', blockId: active.blockId });
  assert.deepEqual(board.cards(), []);
  assert.equal(board.hidden('detail-body'), true);
  assert.equal(board.requests[3].url.searchParams.get('conversationId'), 'conv-b');
});

test('宿主语言优先于浏览器 navigator.language，避免英文宿主在中文系统下误展示中文', async () => {
  const agyEn = makeBoard({ sidecar: { conversationId: 'conv-a' }, metaHostLocale: 'en', navigatorLanguage: 'zh-CN' });
  assert.equal(agyEn.document.documentElement.lang, 'en');
  await agyEn.reply(0, { agents: [], hostLocale: 'zh-CN' });
  assert.equal(agyEn.document.documentElement.lang, 'zh-CN');

  const noMeta = makeBoard({ sidecar: { conversationId: 'conv-a' }, navigatorLanguage: 'zh-CN' });
  assert.equal(noMeta.document.documentElement.lang, 'en');

  const explicitEn = makeBoard({ search: '?conversationId=conv-a&lang=en', metaHostLocale: 'zh-CN', navigatorLanguage: 'zh-CN' });
  assert.equal(explicitEn.document.documentElement.lang, 'en');
  await explicitEn.reply(0, { agents: [], hostLocale: 'zh-CN' });
  assert.equal(explicitEn.document.documentElement.lang, 'en');
});

test('顶栏角标随已退出开关变化，全部视图或无已退出任务时隐藏开关', async () => {
  const board = makeBoard();
  const mixed = [active, exited, { blockId: 'block:exited-2', label: 'Exited 2', status: 'exited', alive: false }];
  await board.reply(0, { agents: mixed });
  assert.equal(board.node('count-conv').textContent, '1');
  assert.equal(board.node('count-managed').textContent, '1');
  assert.equal(board.node('count-all').textContent, '1');
  assert.equal(board.hidden('show-exited'), false);

  board.setShowExited(true);
  assert.equal(board.node('count-conv').textContent, '3');
  assert.equal(board.node('count-managed').textContent, '3');
  assert.equal(board.node('count-all').textContent, '1');

  board.setScope('all');
  await board.reply(1, { agents: [active] });
  assert.equal(board.hidden('show-exited'), true);

  board.setScope('conv');
  await board.reply(2, { agents: [active] });
  assert.equal(board.hidden('show-exited'), true);
});

test('宿主主题未到达前不向后端同步默认白主题，收到宿主主题后携带 16 色 palette 同步', async () => {
  const requests = [];
  const timers = [];
  const nodes = new Map([...html.matchAll(/<[a-z][^>]*\bid="([\w-]+)"[^>]*>/g)]
    .map(([tag, id]) => [id, makeNode(tag.match(/\bclass="([^"]+)"/)?.[1])]));
  const scopes = [...html.matchAll(/\bdata-scope="(\w+)"/g)].map(([, scope]) =>
    Object.assign(makeNode(), { dataset: { scope } }));
  const rootStyleProps = new Map();
  const rootEl = Object.assign(makeNode(), {
    style: {
      setProperty: (k, v) => rootStyleProps.set(k, v),
      getPropertyValue: (k) => rootStyleProps.get(k) || '',
    },
  });
  const document = Object.assign(new EventTarget(), {
    documentElement: rootEl,
    getElementById: id => nodes.get(id),
    querySelector: () => makeNode(),
    querySelectorAll: selector => selector === '.scope-btn' ? scopes : [],
    createElement: () => makeNode(),
    createDocumentFragment: () => makeNode(),
  });
  const window = Object.assign(new EventTarget(), {
    sidecar: { conversationId: 'conv-a' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  class Observer { observe() {} }
  runInNewContext(script, {
    window, document, URLSearchParams,
    navigator: { language: 'en-US', languages: ['en-US'] },
    location: { pathname: '/full', search: '?conversationId=conv-a' },
    fetch: (url, opts) => new Promise((resolve, reject) => {
      requests.push({ url, opts, resolve, reject });
    }),
    MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => new EventTarget(),
    getComputedStyle: element => element.style,
    requestAnimationFrame: fn => fn(),
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval() {},
  }, { filename: 'web/app.js' });

  for (const fn of timers.splice(0)) fn();
  assert.equal(requests.some(r => r.url === '/api/theme'), false);

  rootStyleProps.set('--background', '#f9f5d7');
  rootStyleProps.set('--foreground', '#4f3829');
  rootStyleProps.set('--primary', '#c35e0a');
  window.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'theme-change', payload: { scheme: 'light' } } }));
  for (const fn of timers.splice(0)) fn();
  await setImmediate();

  const themeReq = requests.find(r => r.url === '/api/theme');
  assert.ok(themeReq, '收到宿主主题后应上报 /api/theme');
  themeReq.resolve({ ok: true, json: async () => ({ ok: true, saved: true, applied: false }) });
  await setImmediate();
  const body = JSON.parse(themeReq.opts.body);
  assert.equal(body.host, 'antigravity');
  assert.equal(body.theme.scheme, 'light');
  assert.equal(body.theme.palette.length, 16);
});

test('终端工具栏并入详情头部，常态隐藏冗余提示与 done 文案且不显示列数', async () => {
  assert.equal(html.includes('class="terminal-toolbar"'), false);
  assert.equal(html.includes('id="meta-done"'), false);
  const headPos = html.indexOf('id="detail-head"');
  const metaPos = html.indexOf('class="meta-compact"');
  const panelPos = html.indexOf('class="terminal-panel"');
  assert.ok(headPos > 0 && metaPos > headPos && panelPos > metaPos);
  const autoscrollPos = html.indexOf('id="autoscroll"');
  assert.ok(autoscrollPos > headPos && autoscrollPos < metaPos, 'autoscroll 应位于第一行 detail-title-row');
  for (const id of ['term-hint', 'capture-status']) {
    const pos = html.indexOf(`id="${id}"`);
    assert.ok(pos > metaPos && pos < panelPos, `${id} 应位于第二行 meta-compact`);
  }

  const board = makeBoard();
  await board.reply(0, { agents: [{ ...active, doneFile: '/tmp/done.json', doneDetected: true }] });
  assert.equal(board.node('term-hint').classList.contains('hidden'), true);
  assert.equal(board.node('term-hint').textContent, '');
  assert.equal(board.node('capture-status').textContent.includes('c'), false);

  board.resumePolling();
  await board.reply(1, { agents: [{ ...active, status: 'waiting_approval' }] });
  assert.equal(board.node('detail-head').classList.contains('is-waiting'), true);
  assert.equal(board.node('term-hint').classList.contains('hidden'), false);
  assert.equal(board.node('term-hint').classList.contains('warn'), true);
});

test('工作目录命中宿主 homeDir 时缩写为 ~', async () => {
  const board = makeBoard();
  await board.reply(0, {
    homeDir: '/Users/bytedance',
    agents: [{ ...active, cwd: '/Users/bytedance/Documents/project' }],
  });
  assert.equal(board.node('meta-cwd').textContent, '~/Documents/project');
  assert.equal(board.node('meta-cwd').title, '/Users/bytedance/Documents/project');

  board.resumePolling();
  await board.reply(1, {
    homeDir: '/Users/bytedance',
    agents: [{ ...active, cwd: '/Users/bytedance' }],
  });
  assert.equal(board.node('meta-cwd').textContent, '~');

  board.resumePolling();
  await board.reply(2, {
    homeDir: '/Users/bytedance',
    agents: [{ ...active, cwd: '/Users/bytedance2/other' }],
  });
  assert.equal(board.node('meta-cwd').textContent, '/Users/bytedance2/other');
});

test('顶栏移除冗余 brand 区块，Auto Scroll 随中英文语言切换', async () => {
  assert.equal(html.includes('class="brand"'), false);
  assert.equal(html.includes('brand-icon'), false);

  const enBoard = makeBoard({ metaHostLocale: 'en' });
  assert.equal(enBoard.i18nText('autoscrollLabel'), 'Auto Scroll');
  enBoard.pushContext({ locale: 'zh-CN' });
  assert.equal(enBoard.i18nText('autoscrollLabel'), '自动跟随');
});
