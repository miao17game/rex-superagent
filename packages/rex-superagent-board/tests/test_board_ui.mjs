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
    setAttribute() {},
    appendChild(child) { this.children.push(child); },
    replaceChildren(fragment) { this.children = fragment?.children || []; },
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
  const node = id => nodes.get(id);
  const requests = [];
  const prefs = new Map();
  const metaNode = metaHostLocale ? { getAttribute: attr => attr === 'content' ? metaHostLocale : null } : null;
  const document = Object.assign(new EventTarget(), {
    documentElement: makeNode(),
    getElementById: node,
    querySelector: selector => selector === 'meta[name="rex-host-locale"]' ? metaNode : makeNode(),
    querySelectorAll: selector => selector === '.scope-btn' ? scopes : [],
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
    async reply(index, { agents = [], unchanged = false, hostLocale = undefined } = {}) {
      assert.ok(requests[index], `缺少第 ${index + 1} 次看板请求`);
      requests[index].resolve({ ok: true, json: async () => ({ agents, unchanged, etag: `etag-${index}`, ...(hostLocale !== undefined ? { hostLocale } : {}) }) });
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
