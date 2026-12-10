import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBackend, startStandaloneServer } from '../sidecars/rex_board/main.mjs';

const chrome = process.env.REX_E2E_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const rex = process.env.REX_BIN || '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex';
const session = process.env.REX_E2E_SESSION || '';
const protectedId = process.env.REX_E2E_BLOCK_ID || '';
const otherProtected = process.env.REX_E2E_OTHER_BLOCK_ID || '';
const playwrightCorePath = process.env.PLAYWRIGHT_CORE_PATH || '';
const sdkPreloadPath = process.env.REX_E2E_SDK_PRELOAD || path.join(os.homedir(), '.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js');
const missing = [
  ['REX_E2E_SESSION', session],
  ['REX_E2E_BLOCK_ID', protectedId],
  ['REX_E2E_OTHER_BLOCK_ID', otherProtected],
  ['PLAYWRIGHT_CORE_PATH', playwrightCorePath],
].filter(([, value]) => !value).map(([name]) => name);

if (missing.length) {
  console.error([
    '[test_ghostty_e2e] Missing required environment variables:',
    ...missing.map(name => `  - ${name}`),
    '',
    'This browser E2E test requires a live Rex session and Playwright. Run as:',
    '  REX_E2E_SESSION=session:<uuid> \\',
    '  REX_E2E_BLOCK_ID=block:<uuid> \\',
    '  REX_E2E_OTHER_BLOCK_ID=block:<uuid> \\',
    '  PLAYWRIGHT_CORE_PATH=/path/to/playwright-core/index.mjs \\',
    '  node packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs',
    '',
    'Optional: REX_BIN, REX_E2E_CHROME, REX_E2E_SDK_PRELOAD.',
    'Note: REX_E2E_BLOCK_ID is treated as read-only and will never be written to.',
  ].join('\n'));
  process.exit(1);
}

process.env.TMPDIR = fileURLToPath(new URL('./', import.meta.url));
const { chromium } = await import(pathToFileURL(playwrightCorePath).href);

let temporaryId;
let service;
let server;
let browser;
const writes = [];
const blocked = [];
const served = [];
let fallback = false;
const ok = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const runRex = (...args) => execFileSync(rex, args, { encoding: 'utf8', timeout: 15000 });

try {
  const created = runRex('api', 'call', '-s', session, 'session.new_block', JSON.stringify({
    flavor: 'com.superlogical.terminal.shell', label: 'Cdx - Ghostty E2E Temp',
    options: { shell: 'none', command: ['/bin/sh', '-i'], cwd: process.cwd() },
  }));
  temporaryId = JSON.parse(created).block_id;
  assert.ok(temporaryId && ![protectedId, otherProtected].includes(temporaryId));
  const tempAgent = { blockId: temporaryId, sessionId: session, label: 'Ghostty E2E Temp', agentType: 'codex', status: 'idle', alive: true };
  const protectedAgent = { ...tempAgent, blockId: protectedId, label: 'OC - LiveResizeTest', agentType: 'opencode' };
  service = await createBackend({ rexBin: rex });
  const sdkPreload = await readFile(sdkPreloadPath);
  server = await startStandaloneServer({ backend: {
    async handle(method, route, data, headers) {
      if (route === '/api/board') return ok({ agents: [tempAgent, protectedAgent], counts: { all: 2, conv: 2, managed: 2 } });
      if (route === '/preload.js' && headers.referer?.includes('/mount/')) return { status: 200, contentType: 'application/javascript', body: sdkPreload };
      if (method === 'POST') {
        if (data.blockId !== temporaryId || !['/api/input', '/api/resize'].includes(route)) {
          blocked.push({ route, blockId: data.blockId });
          return ok({ ok: true, applied: false });
        }
        writes.push({ route, ...data });
      }
      if (fallback && route === '/api/stream' && data.blockId === temporaryId) return ok({ supported: false });
      const result = await service.handle(method, route, data, headers);
      if (route === '/api/stream' || route === '/api/capture') {
        const body = JSON.parse(result.body);
        served.push({ route, blockId: data.blockId, reset: body.reset, hasData: !!(body.chunk || body.vt), status: result.status });
      }
      return result;
    },
  } });
  server.prependListener('request', request => {
    if (request.url.startsWith('/mount/')) request.url = request.url.slice('/mount'.length);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: chrome, headless: true });
  const context = await browser.newContext({ viewport: { width: 1190, height: 800 }, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route('**/vendor/ghostty-web.js', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${await response.text()}
      const originalOpen = IA.prototype.open;
      IA.prototype.open = function (surface) { globalThis.e2eTerm = this; return originalOpen.call(this, surface); };
      const originalLoad = q.load;
      q.load = function (path) { globalThis.e2eLoads = (globalThis.e2eLoads || 0) + 1; return originalLoad.call(this, path); };
    ` });
  });
  const errors = [];
  const trackPage = page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    return page;
  };
  const page = trackPage(await context.newPage());
  const cdp = await context.newCDPSession(page);
  const wasmResponse = page.waitForResponse(response => response.url() === `${base}/vendor/ghostty-vt.wasm`);
  await page.goto(base);
  assert.equal((await wasmResponse).headers()['content-type'], 'application/wasm');
  const select = async (targetPage, id) => targetPage.locator(`[data-block-id="${id}"]`).click();
  const status = page.locator('#capture-status');
  const waitForText = (text, targetPage = page) => targetPage.waitForFunction(marker => {
    const buf = globalThis.e2eTerm?.buffer.active;
    if (!buf) return false;
    return Array.from({ length: Math.min(buf.length, 80) }, (_, index) => buf.getLine(buf.length - index - 1)?.translateToString(true)).some(line => line?.includes(marker));
  }, text, { timeout: 12000 });
  const theme = (targetPage, cssVariables) => targetPage.evaluate(variables => postMessage({ type: 'theme-change', payload: { cssVariables: variables } }, '*'), cssVariables);
  const command = async line => {
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  };
  const focusCanvas = async () => {
    const bounds = await page.locator('.terminal-surface canvas').boundingBox();
    await page.mouse.click(bounds.x + 35, bounds.y + 40);
    return bounds;
  };
  const pendingInput = offset => writes.slice(offset).filter(write => write.route === '/api/input').map(write => write.data).join('');
  const expectInput = async (offset, pattern) => {
    for (let attempt = 0; attempt < 75; attempt++) {
      if (pattern.test(pendingInput(offset))) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.match(pendingInput(offset), pattern);
  };

  await page.evaluate(() => { document.body.style.fontSize = '19px'; });
  await select(page, temporaryId);
  await page.waitForFunction(() => /实时|Live/.test(document.querySelector('#capture-status').textContent));
  assert.ok(served.some(item => item.blockId === temporaryId && item.reset && item.hasData && item.status === 200));
  const initial = await page.evaluate(() => ({ size: e2eTerm.options.fontSize, computed: parseFloat(getComputedStyle(document.getElementById('terminal-host')).fontSize), cols: e2eTerm.cols }));
  assert.equal(initial.size, 19);
  assert.equal(initial.size, initial.computed);
  assert.equal(await page.evaluate(() => localStorage.getItem('rex_board_font_size')), null);
  await theme(page, { '--editor-font-size': '13px', '--editor-font-family': 'Menlo, monospace' });
  await page.waitForFunction(cols => e2eTerm.options.fontSize === 13 && e2eTerm.options.fontFamily.includes('Menlo') && e2eTerm.cols !== cols && document.querySelector('#capture-status').textContent.startsWith(`${e2eTerm.cols}c`), initial.cols);
  await page.locator('#font-inc').click();
  assert.equal(await page.evaluate(() => localStorage.getItem('rex_board_font_size')), '14');
  await page.evaluate(() => document.documentElement.style.setProperty('--terminal-font-size', '17'));
  await page.waitForFunction(() => document.querySelector('#font-reset').title.includes('17px'));
  assert.equal(await page.evaluate(() => e2eTerm.options.fontSize), 14);
  await page.locator('#font-reset').click();
  assert.deepEqual(await page.evaluate(() => [e2eTerm.options.fontSize, localStorage.getItem('rex_board_font_size')]), [17, null]);
  const beforeTheme = await page.evaluate(() => e2eTerm.options.theme.background);
  await theme(page, { '--card': '#21252a', '--foreground': '#e4e5e6', '--background': '#16191d' });
  await page.waitForFunction(old => e2eTerm.options.theme.background !== old && e2eTerm.renderer.getCanvas().getContext('2d').getImageData(0, 20, 1, 1).data[0] === 33, beforeTheme);
  assert.equal(await page.evaluate(() => e2eLoads), 1);
  await page.waitForFunction(() => /实时|Live/.test(document.querySelector('#capture-status').textContent));

  await focusCanvas();
  await command("printf 'REAL_%s\\n' ECHO_MARK");
  await waitForText('REAL_ECHO_MARK');
  const layout = await page.evaluate(() => ({ cols: e2eTerm.cols, rows: e2eTerm.rows, cell: e2eTerm.renderer.getMetrics(), width: e2eTerm.element.clientWidth,
    dpr: devicePixelRatio, canvasWidth: e2eTerm.renderer.getCanvas().width, border: getComputedStyle(document.querySelector('.terminal-panel')).borderWidth }));
  assert.equal(layout.cols, Math.floor(layout.width / layout.cell.width));
  assert.equal(layout.canvasWidth, layout.cols * layout.cell.width * layout.dpr);
  assert.equal(layout.border, '0px');
  const resized = writes.filter(write => write.route === '/api/resize').at(-1);
  assert.deepEqual([resized.columns, resized.rows, resized.cellWidthPx, resized.cellHeightPx], [layout.cols, layout.rows, layout.cell.width, layout.cell.height]);
  await page.setViewportSize({ width: 1020, height: 800 });
  await page.waitForFunction(cols => e2eTerm.cols < cols && document.querySelector('#capture-status').textContent.startsWith(`${e2eTerm.cols}c`), layout.cols);
  console.log('PASS real stream hydration, host typography/theme, fit/resize and no-card layout');

  await command("printf 'COPY_%s\\n' MARK; sleep 30");
  await waitForText('COPY_MARK');
  await page.evaluate(async () => {
    const buf = e2eTerm.buffer.active;
    const row = Array.from({ length: buf.length }, (_, index) => index).find(index => buf.getLine(index)?.translateToString(true).startsWith('COPY_MARK'));
    e2eTerm.select(0, row, 'COPY_MARK'.length - 1);
    await navigator.clipboard.writeText('before-copy');
  });
  await page.keyboard.press('Meta+c');
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /COPY_MARK/);
  let offset = writes.length;
  await page.keyboard.press('Control+c');
  await expectInput(offset, /\x03/);
  await command("printf 'INPUT_%s\\n' READY; cat");
  await waitForText('INPUT_READY');
  offset = writes.length;
  await cdp.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  await cdp.send('Input.insertText', { text: '中文输入' });
  await page.keyboard.press('Enter');
  await expectInput(offset, /中文输入\r/);
  await waitForText('中文输入');
  offset = writes.length;
  await page.keyboard.press('ArrowUp');
  await expectInput(offset, /\x1b\[A/);
  await page.keyboard.press('Control+c');
  await command("printf '\\033[?2004hPASTE_%s\\n' READY; cat");
  await waitForText('PASTE_READY');
  await page.evaluate(() => navigator.clipboard.writeText('bracketed-text'));
  offset = writes.length;
  await page.keyboard.press('Meta+v');
  await expectInput(offset, /\x1b\[200~bracketed-text\x1b\[201~/);
  await page.keyboard.press('Control+c');
  console.log('PASS Cmd+C, Cmd+V / bracketed paste, CDP IME composition, arrows and Ctrl+C');

  await command("printf '\\033[?2004l'; seq 1 550; printf 'LONG_%s\\n' END; sleep 2; printf 'MORE_%s\\n' OUTPUT");
  await waitForText('LONG_END');
  const bounds = await page.locator('.terminal-surface canvas').boundingBox();
  await page.mouse.move(bounds.x + 30, bounds.y + 35);
  offset = writes.length;
  await page.mouse.wheel(0, -330);
  await page.waitForFunction(() => e2eTerm.getViewportY() > 5 && !document.querySelector('#autoscroll').checked && !document.querySelector('#to-bottom').classList.contains('hidden'));
  await waitForText('MORE_OUTPUT');
  assert.ok(await page.evaluate(() => e2eTerm.getViewportY() > 5));
  assert.equal(pendingInput(offset), '');
  await page.locator('#to-bottom').click();
  assert.equal(await page.evaluate(() => e2eTerm.getViewportY()), 0);
  await page.locator('#autoscroll').uncheck();
  await focusCanvas();
  await command("printf 'NO_FOLLOW_%s\\n' MARK");
  await waitForText('NO_FOLLOW_MARK');
  assert.ok(await page.evaluate(() => e2eTerm.getViewportY() > 0 && !document.querySelector('#autoscroll').checked));
  await page.locator('#autoscroll').check();
  assert.equal(await page.evaluate(() => e2eTerm.getViewportY()), 0);
  console.log('PASS long live output, local wheel scrollback, Auto-scroll and return-to-bottom');

  await focusCanvas();
  const mouseProgram = 'process.stdin.setRawMode(true);process.stdout.write("\\x1b[?1049h\\x1b[?1003h\\x1b[?1006hMOUSE_MODE");process.stdin.on("data",input=>{if(input.toString()==="t")process.stdout.write("\\x1b[?1003l\\x1b[?1006l\\x1b[?1hNO_TRACK");if(input.toString()==="q"){process.stdout.write("\\x1b[?1l\\x1b[?1049l");process.exit()}})';
  await command(`'${process.execPath}' -e '${mouseProgram}'`);
  await page.waitForFunction(() => e2eTerm.wasmTerm.isAlternateScreen() && e2eTerm.hasMouseTracking() && e2eTerm.getMode(1006));
  offset = writes.length;
  for (let index = 0; index < 12; index++) await page.mouse.move(bounds.x + 30 + index * 10, bounds.y + 30);
  await expectInput(offset, /\x1b\[<35;\d+;\d+M/);
  const hoverCount = pendingInput(offset).match(/\x1b\[<35;/g).length;
  assert.ok(hoverCount < 12);
  await page.mouse.click(bounds.x + 40, bounds.y + 30);
  await expectInput(offset, /\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m/);
  await page.mouse.wheel(0, -120);
  await expectInput(offset, /\x1b\[<64;\d+;\d+M/);
  await page.keyboard.press('t');
  await page.waitForFunction(() => !e2eTerm.hasMouseTracking() && e2eTerm.wasmTerm.isAlternateScreen());
  offset = writes.length;
  await page.mouse.wheel(0, 120);
  await expectInput(offset, /\x1bOB/);
  await page.keyboard.press('q');
  await page.waitForFunction(() => !e2eTerm.wasmTerm.isAlternateScreen());
  console.log('PASS alternate screen SGR click, release, wheel, throttled hover and application cursor fallback');

  const full = trackPage(await context.newPage());
  const proxiedWasm = full.waitForResponse(response => response.url() === `${base}/mount/vendor/ghostty-vt.wasm`);
  await full.goto(`${base}/mount/full`);
  assert.equal((await proxiedWasm).headers()['content-type'], 'application/wasm');
  assert.equal(await full.locator('#root').evaluate(root => root.classList.contains('mode-sidebar')), true);
  await select(full, protectedId);
  await full.waitForFunction(() => /实时|Live/.test(document.querySelector('#capture-status').textContent) && document.querySelector('#terminal-empty').classList.contains('hidden'));
  assert.ok(served.some(item => item.blockId === protectedId && item.reset && item.hasData && item.status === 200));
  assert.ok(await full.evaluate(() => Array.from({ length: e2eTerm.rows }, (_, row) => e2eTerm.wasmTerm.getLine(row)).flat().some(cell => cell.codepoint > 32)));
  const protectedWrites = blocked.filter(write => write.blockId === protectedId);
  assert.deepEqual(protectedWrites.filter(write => write.route !== '/api/resize'), []);
  await full.close();

  fallback = true;
  await page.reload();
  await select(page, temporaryId);
  await page.waitForFunction(() => /\d+\s*(?:行|lines)/.test(document.querySelector('#capture-status').textContent));
  assert.ok(served.some(item => item.route === '/api/capture' && item.blockId === temporaryId && item.hasData && item.status === 200));
  assert.deepEqual(errors, []);
  console.log('PASS mounted /full, SDK preload, protected read-only stream, capture fallback, zero browser errors');
} finally {
  try {
    await browser?.close();
  } finally {
    service?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (temporaryId && ![protectedId, otherProtected].includes(temporaryId)) {
      runRex('block', 'close', '-s', session, temporaryId);
      console.log('Closed temporary detached Rex shell and stopped servers/browser');
    }
  }
}
