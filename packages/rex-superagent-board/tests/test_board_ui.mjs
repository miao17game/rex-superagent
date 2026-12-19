import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const [script, html, styles] = await Promise.all(['app.js', 'index.html', 'styles.css'].map(file =>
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
  const actions = [];
  const settingsReqs = [];
  const themeReqs = [];
  const timers = [];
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
    fetch: (url, options = {}) => new Promise((resolve, reject) => {
      if (url === '/api/action') {
        actions.push({ url, options, body: JSON.parse(options.body || '{}'), resolve, reject });
        return;
      }
      if (url === '/api/settings' || url.startsWith('/api/settings?')) {
        settingsReqs.push({
          url: new URL(url, 'http://localhost'),
          method: options.method || 'GET',
          body: options.body ? JSON.parse(options.body) : null,
          resolve,
          reject,
        });
        return;
      }
      if (url === '/api/theme') {
        const body = options.body ? JSON.parse(options.body) : null;
        themeReqs.push({ url, method: options.method || 'POST', body, resolve, reject });
        resolve({ ok: true, status: 200, json: async () => ({ ok: true, saved: true, applied: false }) });
        return;
      }
      if (url.startsWith('/api/capture?')) {
        resolve({
          ok: true,
          status: 200,
          json: async () => ({ vt: 'snapshot output', cols: 100, rows: 30, lineCount: 1, capturedAt: Date.now() }),
        });
        return;
      }
      assert.ok(url.startsWith('/api/board?'), url);
      requests.push({ url: new URL(url, 'http://localhost'), resolve, reject });
    }),
    MutationObserver: Observer, ResizeObserver: Observer,
    matchMedia: () => new EventTarget(),
    getComputedStyle: element => element.style,
    requestAnimationFrame() {},
    setTimeout: fn => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval() {},
  }, { filename: 'web/app.js' });

  return {
    node, requests, actions, settingsReqs, themeReqs, timers, prefs, document,
    flushTimers() {
      for (const fn of timers.splice(0)) fn();
    },
    async replySettings(index, { ok = true, status = 200, host = 'antigravity', settings = undefined, error = '' } = {}) {
      assert.ok(settingsReqs[index], `缺少第 ${index + 1} 次 /api/settings 请求`);
      settingsReqs[index].resolve({
        ok,
        status,
        json: async () => (ok ? { ok: true, host, ...(settings !== undefined ? { settings } : {}) } : { ok: false, error }),
      });
      await setImmediate();
    },
    i18nText: key => i18nNodes.find(item => item.getAttribute('data-i18n') === key)?.textContent ?? '',
    cards: () => node('cards').children.map(card => card.dataset.blockId),
    cardNode: blockId => node('cards').children.find(card => card.dataset.blockId === blockId) || null,
    hidden: id => node(id).classList.contains('hidden'),
    setShowExited(checked) {
      const toggle = node('show-exited');
      toggle.checked = checked;
      toggle.dispatchEvent(new Event('change'));
    },
    setScope(scope) { scopes.find(button => button.dataset.scope === scope).dispatchEvent(new Event('click')); },
    resumePolling() { document.dispatchEvent(new Event('visibilitychange')); },
    pushContext(payload) { window.__rexApplyHostContext(payload); },
    async replyAction(index, { ok = true, status = 200, error = '' } = {}) {
      assert.ok(actions[index], `缺少第 ${index + 1} 次 /api/action 请求`);
      actions[index].resolve({
        ok,
        status,
        json: async () => (ok ? { ok: true } : { ok: false, error }),
      });
      await setImmediate();
    },
    async reply(index, { agents = [], unchanged = false, hostName = undefined, hostLocale = undefined, hostTheme = undefined, homeDir = undefined } = {}) {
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
          ...(hostName !== undefined ? { hostName } : {}),
          ...(hostLocale !== undefined ? { hostLocale } : {}),
          ...(hostTheme !== undefined ? { hostTheme } : {}),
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

test('已完成的受控任务展示 hover 关闭按钮，点击后调用 close 并在已退出筛选可见', async () => {
  const findByClass = (root, cls) => {
    const queue = [root];
    while (queue.length) {
      const cur = queue.shift();
      if (!cur) continue;
      if (cur.classList?.contains(cls)) return cur;
      if (Array.isArray(cur.children)) queue.push(...cur.children);
    }
    return null;
  };

  const doneActive = {
    blockId: 'block:done-1',
    sessionId: 'session:s1',
    label: 'OC - DoneTask',
    agentType: 'opencode',
    status: 'idle',
    alive: true,
    managed: true,
    doneDetected: true,
  };
  const doneExited = {
    blockId: 'block:done-exited',
    sessionId: 'session:s1',
    label: 'OC - OldDone',
    agentType: 'opencode',
    status: 'exited',
    alive: false,
    managed: true,
    doneDetected: true,
  };
  const board = makeBoard({ metaHostLocale: 'zh-CN' });
  await board.reply(0, { agents: [doneActive, active, doneExited] });

  const doneCard = board.cardNode(doneActive.blockId);
  assert.ok(doneCard);
  const slot = findByClass(doneCard, 'done-slot');
  const closeBtn = findByClass(doneCard, 'done-close-btn');
  assert.ok(slot, '已完成的活跃受控任务应包含 done-slot');
  assert.ok(closeBtn, '已完成的活跃受控任务应包含关闭按钮');
  assert.equal(closeBtn.title, '关闭子代理');

  const activeCard = board.cardNode(active.blockId);
  assert.equal(findByClass(activeCard, 'done-close-btn'), null, '运行中且未完成任务不应展示关闭按钮');

  const restoredIdle = {
    blockId: 'block:restored-idle',
    sessionId: 'session:s1',
    label: 'OC - RestoredNoDone',
    agentType: 'opencode',
    status: 'idle',
    alive: true,
    managed: true,
    doneDetected: false,
    restoredFrom: 'block:old-source',
  };
  const board2 = makeBoard({ metaHostLocale: 'zh-CN' });
  await board2.reply(0, { agents: [restoredIdle, active] });
  const restoredCard = board2.cardNode(restoredIdle.blockId);
  const restoredSlot = findByClass(restoredCard, 'done-slot');
  assert.ok(restoredSlot?.classList?.contains('close-only-slot'), '无 done 文件的空闲/恢复受控任务也应展示 hover 关闭按钮');
  assert.equal(findByClass(restoredCard, 'done-mark'), null, '无 done 文件时不应显示完成绿勾');
  assert.ok(findByClass(restoredCard, 'done-close-btn'), '无 done 文件的空闲/恢复受控任务应支持关闭');

  let stopped = false;
  const clickEvent = new Event('click');
  clickEvent.stopPropagation = () => { stopped = true; };
  closeBtn.dispatchEvent(clickEvent);
  assert.equal(stopped, true, '点击关闭按钮不应触发外层卡片点击');
  assert.equal(board.actions.length, 1);
  assert.deepEqual(board.actions[0].body, {
    action: 'close',
    blockId: 'block:done-1',
    sessionId: 'session:s1',
  });
  const closingCard = board.cardNode(doneActive.blockId);
  assert.equal(findByClass(closingCard, 'card-status')?.textContent, '退出中', '点击关闭后应立即显示退出中状态');

  await board.replyAction(0, { ok: true });
  assert.equal(board.requests.length, 2, '关闭成功后应立即刷新看板');
  assert.equal(findByClass(board.cardNode(doneActive.blockId), 'card-status')?.textContent, '退出中', '刷新未返回前保持退出中状态');
  const closedRecord = { ...doneActive, status: 'exited', alive: false };
  await board.reply(1, { agents: [closedRecord, active, doneExited] });

  assert.deepEqual(board.cards(), [active.blockId], '默认隐藏已退出任务，关闭后不再出现在活跃列表');
  board.setShowExited(true);
  assert.deepEqual(board.cards(), [doneActive.blockId, active.blockId, doneExited.blockId], '开启已退出筛选后应能看到刚关闭的任务');

  const closedCard = board.cardNode(doneActive.blockId);
  assert.ok(findByClass(closedCard, 'done-mark'), '已退出但有 done 标记的任务仍保留完成对勾');
  assert.equal(findByClass(closedCard, 'done-close-btn'), null, '无快照的已退出任务不展示关闭或恢复按钮');
});

test('存在快照的已退出受控任务展示恢复入口，点击恢复并自动聚焦新任务', async () => {
  const findByClass = (root, cls) => {
    const queue = [root];
    while (queue.length) {
      const cur = queue.shift();
      if (!cur) continue;
      if (cur.classList?.contains(cls)) return cur;
      if (Array.isArray(cur.children)) queue.push(...cur.children);
    }
    return null;
  };

  const snapExited = {
    blockId: 'block:snap-1',
    sessionId: 'session:s1',
    label: 'OC - SnapTask',
    agentType: 'opencode',
    status: 'exited',
    alive: false,
    managed: true,
    doneDetected: true,
    snapshotAvailable: true,
  };
  const legacyExited = {
    blockId: 'block:legacy-1',
    sessionId: 'session:s1',
    label: 'OC - LegacyTask',
    agentType: 'opencode',
    status: 'exited',
    alive: false,
    managed: true,
    doneDetected: false,
    snapshotAvailable: false,
  };

  const board = makeBoard({ metaHostLocale: 'zh-CN' });
  await board.reply(0, { agents: [snapExited, legacyExited] });
  board.setShowExited(true);

  const snapCard = board.cardNode(snapExited.blockId);
  const legacyCard = board.cardNode(legacyExited.blockId);
  assert.ok(snapCard && legacyCard);
  const cardRestoreBtn = findByClass(snapCard, 'restore-card-btn');
  assert.ok(cardRestoreBtn, '有快照的已退出任务卡片应包含 hover 恢复按钮');
  assert.equal(findByClass(legacyCard, 'restore-card-btn'), null, '存量无快照任务不展示恢复按钮');
  assert.equal(board.hidden('restore-btn'), false, '选中带快照的已退出任务时终端空态区应展示恢复按钮');
  assert.ok(html.indexOf('id="restore-btn"') > html.indexOf('id="terminal-empty"'), '恢复按钮应位于终端空态区而非详情头部');
  assert.equal(board.node('terminal-empty').classList.contains('hidden'), false, '不渲染关闭后的只读终端快照');
  assert.equal(board.node('terminal-host').classList.contains('is-inactive'), true, '已退出任务应隐藏终端画布避免残留光标与误聚焦');
  assert.equal(board.node('autoscroll').disabled, true, '已退出任务的自动跟随开关应处于禁用状态');

  board.node('restore-btn').dispatchEvent(new Event('click'));
  assert.equal(board.node('detail-badge').textContent, '恢复中', '点击恢复后应立即进入恢复中状态');
  assert.equal(findByClass(board.cardNode(snapExited.blockId), 'card-status')?.textContent, '恢复中', '卡片状态应同步变为恢复中');
  assert.equal(board.hidden('terminal-empty-spinner'), false, '恢复中时终端区域应展示加载动画');
  assert.equal(board.hidden('restore-btn'), true, '恢复中时应隐藏恢复按钮避免重复点击');
  assert.equal(board.actions.length, 1);
  assert.deepEqual(board.actions[0].body, {
    action: 'restore',
    blockId: 'block:snap-1',
    sessionId: 'session:s1',
  });

  board.actions[0].resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { block_id: 'block:reborn-1', restored: true } }),
  });
  await setImmediate();
  assert.equal(board.requests.length, 2, '恢复后应立即刷新看板');

  const reborn = {
    blockId: 'block:reborn-1',
    sessionId: 'session:s1',
    label: 'OC - SnapTask',
    agentType: 'opencode',
    status: 'idle',
    alive: true,
    managed: true,
    doneDetected: false,
    snapshotAvailable: false,
  };
  await board.reply(1, { agents: [reborn, snapExited, legacyExited] });
  assert.equal(board.node('detail-label').textContent, 'OC - SnapTask');
  assert.equal(board.hidden('restore-btn'), true, '聚焦到恢复后的活跃任务后应隐藏恢复按钮');
  assert.equal(board.node('terminal-host').classList.contains('is-inactive'), false, '恢复为活跃任务后终端画布应恢复可见');
  assert.equal(board.node('autoscroll').disabled, false, '恢复为活跃任务后自动跟随开关应恢复可用');
  assert.match(styles, /\.terminal-surface\s*\{[^}]*caret-color:\s*transparent/, '终端容器需隐藏 contenteditable 原生 DOM 光标');
});

test('卡片对已知 subagent 类型使用内置图标替代胶囊，详情栏保留图标加文字，自定义类型回退纯文本胶囊', async () => {
  const findByClass = (root, cls) => {
    const queue = [root];
    while (queue.length) {
      const cur = queue.shift();
      if (!cur) continue;
      if (cur.classList?.contains(cls)) return cur;
      if (Array.isArray(cur.children)) queue.push(...cur.children);
    }
    return null;
  };

  const builtinAgents = [
    ['claude-code', 'claude-code'],
    ['codex', 'codex'],
    ['opencode', 'opencode'],
    ['pi', 'pi'],
    ['antigravity', 'antigravity'],
    ['deepseek-harness', 'deepseek-harness'],
    ['claude', 'claude-code'],
  ];

  const items = builtinAgents.map(([agentType], idx) => ({
    blockId: `block:builtin-${idx}`,
    sessionId: 'session:s1',
    label: `Task ${idx}`,
    agentType,
    status: 'idle',
    alive: true,
    managed: true,
  }));
  const custom = {
    blockId: 'block:custom-1',
    sessionId: 'session:s1',
    label: 'Custom Task',
    agentType: 'my-custom-cli',
    status: 'idle',
    alive: true,
    managed: true,
  };
  const plain = {
    blockId: 'block:plain-1',
    sessionId: 'session:s1',
    label: 'Plain Task',
    agentType: '',
    status: 'idle',
    alive: true,
    managed: false,
  };

  const board = makeBoard({ metaHostLocale: 'zh-CN' });
  await board.reply(0, { agents: [...items, custom, plain] });

  builtinAgents.forEach(([agentType, canonicalKey], idx) => {
    const card = board.cardNode(`block:builtin-${idx}`);
    assert.ok(card);
    const icon = findByClass(card, 'agent-icon-card');
    assert.ok(icon, `${agentType} 卡片应渲染内置图标`);
    assert.ok(icon.classList.contains(`agent-type-${canonicalKey}`), `${agentType} 应映射到 agent-type-${canonicalKey}`);
    assert.equal(icon.title, agentType);
    assert.equal(icon['aria-label'], agentType);
    assert.match(icon.innerHTML, /<svg\b[^>]*class="agent-svg"/);
    assert.equal(findByClass(card, 'agent-chip'), null, `${agentType} 卡片不应再显示文字胶囊`);
  });

  const customCard = board.cardNode(custom.blockId);
  assert.equal(findByClass(customCard, 'agent-icon-card'), null, '未知自定义 agent 卡片不应渲染内置图标');
  const fallbackChip = findByClass(customCard, 'agent-chip');
  assert.ok(fallbackChip, '未知自定义 agent 卡片应回退到文字胶囊');
  assert.equal(fallbackChip.textContent, 'my-custom-cli');

  // 默认选中第一个内置任务：详情栏应同时显示图标与文本
  const detailAgent = board.node('detail-agent');
  assert.equal(detailAgent.classList.contains('hidden'), false);
  assert.equal(detailAgent.classList.contains('agent-chip-with-icon'), true);
  assert.ok(findByClass(detailAgent, 'agent-icon-inline'), '详情栏应包含内联图标');
  assert.equal(findByClass(detailAgent, 'agent-chip-label')?.textContent, 'claude-code');

  // 切换到自定义任务：详情栏回退纯文本胶囊
  customCard.dispatchEvent(new Event('click'));
  assert.equal(detailAgent.classList.contains('hidden'), false);
  assert.equal(detailAgent.classList.contains('agent-chip-with-icon'), false);
  assert.equal(detailAgent.textContent, 'my-custom-cli');
  assert.equal(detailAgent.children.length, 0);

  // 切换到无 agentType 任务：详情栏应隐藏
  board.cardNode(plain.blockId).dispatchEvent(new Event('click'));
  assert.equal(detailAgent.classList.contains('hidden'), true);

  // 切回第二个内置任务（codex）：详情栏应重新渲染图标 + 文本
  board.cardNode('block:builtin-1').dispatchEvent(new Event('click'));
  assert.equal(detailAgent.classList.contains('hidden'), false);
  assert.equal(detailAgent.classList.contains('agent-chip-with-icon'), true);
  assert.ok(findByClass(detailAgent, 'agent-icon-inline')?.classList.contains('agent-type-codex'));
  assert.equal(findByClass(detailAgent, 'agent-chip-label')?.textContent, 'codex');
});

test('启动从 /api/settings 回填偏好，调整与重置均持久化，迟到的旧读取不覆盖新修改', async () => {
  const board = makeBoard({ sidecar: { conversationId: 'conv-a' } });
  await board.reply(0, { agents: [exited] });
  assert.equal(board.settingsReqs[0].method, 'GET');
  assert.equal(board.settingsReqs[0].url.searchParams.get('host'), 'antigravity');

  await board.replySettings(0, {
    host: 'antigravity',
    settings: { fontSizeDelta: 2, lineHeightDelta: 0.2, showExited: true },
  });
  assert.equal(board.prefs.get('rex_board_font_size_delta'), '2');
  assert.equal(board.prefs.get('rex_board_line_height_delta'), '0.2');
  assert.equal(board.prefs.get(SHOW_EXITED_KEY), '1');
  assert.equal(board.node('show-exited').checked, true);
  assert.deepEqual(board.cards(), [exited.blockId]);

  // 触发一次新的 GET，并在它返回前本地调整 fontSizeDelta，确认迟到响应不会覆盖本地修改
  board.resumePolling();
  assert.equal(board.settingsReqs[1].method, 'GET');
  board.node('font-inc').dispatchEvent(new Event('click'));
  await board.replySettings(1, {
    host: 'antigravity',
    settings: { fontSizeDelta: -2, lineHeightDelta: -0.1, showExited: false },
  });
  assert.equal(board.prefs.get('rex_board_font_size_delta'), '3');
  assert.equal(board.prefs.get('rex_board_line_height_delta'), '0.2');
  assert.equal(board.node('show-exited').checked, true);

  board.flushTimers();
  const postReq = board.settingsReqs[2];
  assert.equal(postReq.method, 'POST');
  assert.equal(postReq.body.host, 'antigravity');
  assert.deepEqual(postReq.body.settings, { fontSizeDelta: 3 });
  await board.replySettings(2, { host: 'antigravity', settings: { fontSizeDelta: 3, lineHeightDelta: 0.2, showExited: true } });

  // 重置时明确写回 0，防止下次启动回退到旧值
  board.node('settings-reset-all').dispatchEvent(new Event('click'));
  board.flushTimers();
  const resetReq = board.settingsReqs[3];
  assert.equal(resetReq.method, 'POST');
  assert.deepEqual(resetReq.body.settings, { fontSizeDelta: 0, lineHeightDelta: 0 });
  await board.replySettings(3, { host: 'antigravity', settings: { fontSizeDelta: 0, lineHeightDelta: 0, showExited: true } });
  assert.equal(board.prefs.has('rex_board_font_size_delta'), false);
  assert.equal(board.prefs.has('rex_board_line_height_delta'), false);
});

test('DSH 无 sidecar 时依据 /api/board hostName 识别宿主，避免设置与主题误写入 opencode', async () => {
  const board = makeBoard({ metaHostLocale: 'zh-CN' });
  await board.replySettings(0, { host: 'dsh', settings: { fontSizeDelta: 0, lineHeightDelta: 0, showExited: false } });
  await board.reply(0, {
    agents: [active],
    hostName: 'dsh',
    hostTheme: { scheme: 'light', cssVariables: { '--background': '#fafafa', '--foreground': '#1d1f21' } },
  });

  board.node('font-inc').dispatchEvent(new Event('click'));
  board.flushTimers();
  await setImmediate();

  const postReq = board.settingsReqs.find(req => req.method === 'POST');
  assert.ok(postReq, '应发送 POST /api/settings');
  assert.equal(postReq.body.host, 'dsh');
  assert.deepEqual(postReq.body.settings, { fontSizeDelta: 1 });

  board.resumePolling();
  const refreshReq = board.settingsReqs.filter(req => req.method === 'GET').at(-1);
  assert.equal(refreshReq.url.searchParams.get('host'), 'dsh');

  if (board.themeReqs.length) {
    assert.equal(board.themeReqs[0].body.host, 'dsh');
  }
});
