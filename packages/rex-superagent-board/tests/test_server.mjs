#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOARD_VERSION, createBackend, resolveAntigravityHostLocale, resolveRexBin, sanitizeTerminalHtml, startStandaloneServer } from '../dist/backend.mjs';
import { getDefaultRexSocketCandidates, resolveRexSocketPath } from '../dist/rex_rpc.mjs';

const require = createRequire(import.meta.url);
const TEST_PATH = fileURLToPath(import.meta.url);
const MAIN_PATH = fileURLToPath(new URL('../dist/backend.mjs', import.meta.url));

function resolveGhosttyDist() {
  try {
    return path.join(path.dirname(require.resolve('ghostty-web/package.json')), 'dist');
  } catch {
    return path.dirname(require.resolve('ghostty-web'));
  }
}
const SID = 'session:11111111-1111-7111-8111-111111111111';
const BID = 'block:22222222-2222-7222-8222-222222222222';
const WID = 'window:33333333-3333-7333-8333-333333333333';
const TERMINAL_OPEN = '<div style="font-family: monospace; white-space: pre;">';
const INLINE_ROW = '<div style="display: inline;color: rgb(238, 238, 238);">one</div><div style="display: inline;background-color: #080;"> two</div>';
const TERMINAL_TEXT = 'one two\n \none two';

async function assertTerminalAssets(base) {
  for (const [route, contentType] of [
    ['/styles.css', 'text/css; charset=utf-8'],
    ['/app.js', 'application/javascript; charset=utf-8'],
    ['/vendor/ghostty-web.umd.cjs', 'application/javascript; charset=utf-8'],
    ['/vendor/ghostty-vt.wasm', 'application/wasm'],
  ]) {
    const response = await fetch(`${base}${route}`);
    assert.equal(response.status, 200, route);
    assert.equal(response.headers.get('content-type'), contentType, route);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 0, route);
    if (contentType === 'application/wasm') {
      const installed = await readFile(path.join(resolveGhosttyDist(), 'ghostty-vt.wasm'));
      assert.deepEqual(bytes, installed);
      assert.ok(WebAssembly.validate(bytes));
    }
  }
}

function fakeRex() {
  const args = process.argv.slice(2);
  if (args[0] === 'ls') return { sessions: [{ session_id: SID, label: 'CLI Mock' }] };
  if (args[0] === 'session') return { session_id: SID, windows: [{ window_id: WID, label: 'Cdx - CLI', layers: [{ blocks: [{ block_id: BID, label: 'shell' }] }] }] };
  if (args[0] === 'block' && args[1] === 'ls') return { blocks: [{ block_id: BID, label: 'shell', placement: 'placed', window_id: WID }] };
  if (args[0] === 'block' && args.at(-1) === 'process') return { foreground: { name: 'codex', cwd: '/tmp' } };
  if (args[0] === 'block' && args.at(-1) === 'title') return { title: 'Mock terminal' };
  if (args[0] === 'capture') return args.includes('--format=html') ? `${TERMINAL_OPEN}${INLINE_ROW}\n<img src=x onerror=bad()>\n${INLINE_ROW}</div>\n` : `${TERMINAL_TEXT}\n`;
  throw new Error(`Unexpected fake rex command: ${JSON.stringify(args)}`);
}

function makeMock({ empty = false, fallback = false, count = 8 } = {}) {
  const blocks = Array.from({ length: count }, (_, index) => ({ block_id: `block:mock-${index}`, label: index === 1 ? 'custom name' : index === 2 ? 'shell' : `Cdx - Topic ${index}` }));
  const metrics = { active: 0, maximum: 0, calls: [], inspectCalls: 0 };
  const registry = { blocks: {
    'block:mock-0': { block_id: 'block:mock-0', session_id: SID, agent_type: 'codex', conversation_id: 'conv-a', task_summary: 'Test task', done_file: MAIN_PATH, created_at: 100, updated_at: 200 },
    'block:gone': { block_id: 'block:gone', session_id: SID, agent_type: 'pi', conversation_id: 'conv-a', closed: true, done_file: '/dev/null', updated_at: 300 },
  } };
  async function execute(file, args, options) {
    metrics.active++;
    metrics.maximum = Math.max(metrics.maximum, metrics.active);
    metrics.calls.push({ file, args, options });
    try {
      await new Promise(resolve => setTimeout(resolve, 8));
      let result;
      if (file === 'python3') {
        if (args[1] === 'inspect') {
          metrics.inspectCalls++;
          if (fallback) throw Object.assign(new Error('controller unavailable'), { code: 'ENOENT' });
          const index = Number(args[2].split('-').at(-1));
          result = { block_id: args[2], agent_type: index === 2 ? null : 'codex', status: ['busy', 'idle', 'waiting_approval', 'exited', 'error'][index % 5], cwd: '/workspace', title: `Title ${index}`, tail_preview: ['hello', 'world'], managed: index !== 1 && index !== 2 };
        } else {
          result = { action: args[1], succeeded: [args[2]], task: args.find(value => value.startsWith('--task='))?.slice(7) };
        }
      } else if (args[0] === 'ls') {
        result = { sessions: empty ? [] : [{ session_id: SID, label: 'Mock Session' }] };
      } else if (args[0] === 'session') {
        result = { windows: [{ window_id: WID, label: 'Work', layers: [{ blocks }] }] };
      } else if (args[0] === 'block' && args[1] === 'ls') {
        result = { blocks: [...blocks.map(b => ({ ...b, placement: 'placed', window_id: WID, owner: 'client:desktop' })), { block_id: 'block:mock-99', label: 'OC - Detached', placement: 'detached' }] };
      } else if (args[0] === 'block' && args.at(-1) === 'process') {
        result = { foreground: { name: 'codex', cwd: '/fallback' } };
      } else if (args[0] === 'block' && args.at(-1) === 'title') {
        result = { title: 'Fallback title' };
      } else if (args[0] === 'block' && args.at(-1) === 'size') {
        const owned = args.includes('block:owned');
        result = { columns: 132, rows: 42, ...(owned ? { owner: 'client:desktop' } : { owner: null }) };
      } else if (args[0] === 'block' && (args.includes('resize') || args.includes('set_theme'))) {
        result = {};
      } else if (args[0] === 'block' && args.includes('write')) {
        const payload = JSON.parse(args.at(-1));
        result = { bytes_written: Buffer.byteLength(payload.data) };
      } else if (args[0] === 'capture') {
        if (args.includes('block:missing')) throw new Error('no such block');
        if (args.includes('block:failed')) throw new Error('capture failed');
        if (args.includes('--format=vt')) return { stdout: '\x1b[32mvt-line-1\x1b[0m\nvt-line-2\n' };
        if (args.includes('block:inline') || args.includes('block:html-only') || args.includes('block:moved')) {
          if (args.includes('--format=html')) return { stdout: `${TERMINAL_OPEN}${INLINE_ROW}\r\n \r\n${INLINE_ROW}</div>\r\n` };
          if (args.includes('block:html-only')) throw new Error('text format not supported');
          return { stdout: args.includes('block:moved') ? 'additional line\n' : `${TERMINAL_TEXT}\n` };
        }
        const long = args.includes('block:long');
        const bytes = args.includes('block:bytes');
        const rows = Array.from({ length: long ? 900 : 3 }, (_, index) => `${index}: ${bytes ? '🙂'.repeat(40000) : 'terminal output'}`);
        if (!args.includes('--format=html')) return { stdout: rows.join('\n') };
        const rendered = rows.map(row => `<div style="display:inline"><span style="color:#0f0" onclick="attack()">${row}</span><script>alert(1)</script></div>`);
        return { stdout: `${TERMINAL_OPEN}${rendered.join('\n')}</div>\n` };
      } else {
        throw new Error(`Unexpected command: ${JSON.stringify(args)}`);
      }
      return { stdout: JSON.stringify(result) };
    } finally {
      metrics.active--;
    }
  }
  return { execute, metrics, registry };
}

async function withServer(backend, callback) {
  const server = await startStandaloneServer({ backend, port: 0 });
  try {
    assert.equal(server.address().address, '127.0.0.1');
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeIdleConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function jsonRequest(base, route, options) {
  const response = await fetch(`${base}${route}`, options);
  return { response, data: response.status === 304 ? null : await response.json() };
}

async function startChild(env, args = ['--standalone-port=0'], nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, MAIN_PATH, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let output = '';
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  const started = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/(?:127\.0\.0\.1:)(\d+)/);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited ${code}: ${errors}`)));
  });
  const timer = setTimeout(() => child.kill('SIGTERM'), 20000);
  try {
    const base = await started;
    return { child, base, exited, timer };
  } catch (error) {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
    throw error;
  }
}

async function stopChild(running) {
  clearTimeout(running.timer);
  running.child.kill('SIGTERM');
  const [code, signal] = await running.exited;
  assert.equal(code, 0, `Server must shut down cleanly (signal: ${signal})`);
}

async function runTests() {
  let passed = 0;
  async function test(name, callback) {
    await callback();
    passed++;
    console.log(`PASS ${name}`);
  }

  await test('HTML whitelist, styles, entities, malformed tags, and XSS payloads', async () => {
    const safe = sanitizeTerminalHtml('<div class="x"><span style="color:#fff; background-color: rgb(1,2,3);font-weight:bold;position:fixed;font-style:italic;text-decoration:underline;font-family:monospace;white-space:pre" onclick="alert(1)">a &amp; b</span><br></div>');
    assert.match(safe, /color: #fff/);
    assert.match(safe, /background-color: rgb\(1,2,3\)/);
    assert.match(safe, /white-space: pre/);
    assert.doesNotMatch(safe, /onclick|position:|class=/);
    assert.match(safe, /a &amp; b/);
    assert.equal(sanitizeTerminalHtml('<div style="display: inline-block">safe</div>'), '<div style="display: inline-block">safe</div>');
    assert.equal(sanitizeTerminalHtml('<div style="display: grid; display: url(https://bad)">safe</div>'), '<div>safe</div>');
    const payloads = [
      '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg><a xlink:href="javascript:alert(1)">x</a></svg>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>', '<span style="color:expression(alert(1));background-color:url(javascript:alert(1))">x</span>',
      '<span style="color:r&#101;d;background-color:var(--evil);font-family:evil\\00003b">x</span>',
      '<div style="color:red" onmouseover="bad()">x</div>', '<span style="font-family: &quot; onmouseover=&quot;evil">x</span>',
      '<!--<script>bad()</script>-->', '<div><span>x</div></span>', '<span /onload=bad()>x',
      '<span style="color:red; font-family:monospace\n; background-color: url(https://bad)">x</span>',
      '&lt;script&gt;alert(1)&lt;/script&gt;', '<div>\u2028 &unknown; &#x1f642;</div>',
    ];
    for (const payload of payloads) {
      const sanitized = sanitizeTerminalHtml(payload);
      for (const tag of sanitized.match(/<[^>]+>/g) || []) {
        assert.match(tag, /^<\/?(?:div|span|br)(?: style="[^"<>]*")?>$/);
        assert.doesNotMatch(tag, /on\w+\s*=|javascript|expression|url\(|var\(|\\/i);
      }
      assert.equal(sanitizeTerminalHtml(sanitized), sanitized, `Sanitizer must be stable: ${payload}`);
    }
    assert.equal(sanitizeTerminalHtml(null), '');
  });

  await test('Rex socket path resolution supports macOS, Linux XDG/uid/system fallbacks, and explicit overrides', async () => {
    assert.deepEqual(
      getDefaultRexSocketCandidates({ platform: 'darwin', env: {}, homedir: '/Users/demo', uid: 501 }),
      ['/Users/demo/Library/Application Support/rex/server.sock'],
    );
    assert.deepEqual(
      getDefaultRexSocketCandidates({
        platform: 'linux',
        env: { REX_RUNTIME_DIR: '/custom/rex-rt', XDG_RUNTIME_DIR: '/run/user/1001' },
        homedir: '/home/demo',
        uid: 1001,
      }),
      ['/custom/rex-rt/server.sock', '/run/user/1001/rex/server.sock', '/run/rex/server.sock'],
    );
    assert.deepEqual(
      getDefaultRexSocketCandidates({ platform: 'linux', env: {}, homedir: '/home/demo', uid: 1001 }),
      ['/run/user/1001/rex/server.sock', '/run/rex/server.sock'],
    );
    assert.equal(await resolveRexSocketPath({ platform: 'linux', env: { REX_UNIX_SOCKET: '' }, uid: 1001, statFn: async () => ({ isSocket: () => true }) }), null);
    assert.equal(
      await resolveRexSocketPath({
        platform: 'linux',
        env: {},
        uid: 1001,
        statFn: async p => ({ isSocket: () => p === '/run/user/1001/rex/server.sock' }),
      }),
      '/run/user/1001/rex/server.sock',
    );
    assert.equal(
      await resolveRexSocketPath({
        platform: 'linux',
        env: { REX_UNIX_SOCKET: '/tmp/custom.sock' },
        uid: 1001,
        statFn: async p => ({ isSocket: () => p === '/tmp/custom.sock' }),
      }),
      '/tmp/custom.sock',
    );
  });

  await test('Host font directory injects @font-face and serves allowlisted font files', async () => {
    const plain = await createBackend({ rexBin: null, conversationId: 'empty-conv', loadRegistry: async () => ({ blocks: {} }) });
    await withServer(plain, async base => {
      const css = await fetch(`${base}/styles.css`).then(r => r.text());
      assert.doesNotMatch(css, /@font-face/);
    });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rex-host-fonts-'));
    try {
      await writeFile(path.join(dir, 'OpenMono-Regular.ttf'), Buffer.from('openmono-bytes'));
      await writeFile(path.join(dir, 'InterVariable.ttf'), Buffer.from('inter-bytes'));
      const backend = await createBackend({
        rexBin: null,
        conversationId: 'empty-conv',
        loadRegistry: async () => ({ blocks: {} }),
        fontDir: dir,
      });
      await withServer(backend, async base => {
        const css = await fetch(`${base}/styles.css`).then(r => r.text());
        assert.match(css, /@font-face \{ font-family: "Inter"; src: url\("\/fonts\/InterVariable\.ttf"\)/);
        assert.match(css, /@font-face \{ font-family: "OpenMono"; src: url\("\/fonts\/OpenMono-Regular\.ttf"\)/);
        assert.doesNotMatch(css, /OpenMono-Bold/);
        const regular = await fetch(`${base}/fonts/OpenMono-Regular.ttf`);
        assert.equal(regular.status, 200);
        assert.equal(regular.headers.get('content-type'), 'font/ttf');
        assert.equal(Buffer.from(await regular.arrayBuffer()).toString(), 'openmono-bytes');
        const missing = await fetch(`${base}/fonts/OpenMono-Bold.ttf`);
        assert.equal(missing.status, 404);
        const traversal = await fetch(`${base}/fonts/..%2Fsecret.txt`);
        assert.equal(traversal.status, 404);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('Rex override validation and empty HTTP board/etag', async () => {
    const previous = process.env.REX_BIN;
    try {
      process.env.REX_BIN = '/missing/rex-board-test';
      assert.equal(await resolveRexBin(), null);
      process.env.REX_BIN = process.execPath;
      assert.equal(await resolveRexBin(), process.execPath);
    } finally {
      if (previous === undefined) delete process.env.REX_BIN;
      else process.env.REX_BIN = previous;
    }
    const backend = await createBackend({ rexBin: null, conversationId: 'empty-conv', loadRegistry: async () => ({ blocks: {} }) });
    await withServer(backend, async base => {
      const health = await jsonRequest(base, '/api/health');
      assert.deepEqual(health.data, { ok: true, version: BOARD_VERSION, rexAvailable: false, conversationId: 'empty-conv' });
      const board = await jsonRequest(base, '/api/board?scope=all');
      assert.equal(board.response.status, 200);
      assert.deepEqual(board.data.agents, []);
      assert.deepEqual(board.data.counts, { conv: 0, managed: 0, all: 0, activeConv: 0, activeManaged: 0 });
      assert.match(board.data.etag, /^[a-f\d]{24}$/);
      const unchanged = await jsonRequest(base, `/api/board?scope=all&etag=${board.data.etag}`);
      assert.deepEqual(unchanged.data, { unchanged: true, etag: board.data.etag });
      const conditional = await jsonRequest(base, '/api/board?scope=all', { headers: { 'If-None-Match': board.response.headers.get('etag') } });
      assert.equal(conditional.response.status, 304);
      const absent = await jsonRequest(base, `/api/capture?blockId=${BID}`);
      assert.equal(absent.response.status, 503);
      assert.equal(absent.data.ok, false);
      const invalidScope = await jsonRequest(base, '/api/board?scope=invalid');
      assert.equal(invalidScope.response.status, 400);
      const page = await fetch(`${base}/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type'), /text\/html/);
      assert.match(await page.text(), /Rex|rex/i);
      const full = await fetch(`${base}/full`);
      assert.equal(full.status, 200);
      await full.text();
      await assertTerminalAssets(base);
    });
  });

  await test('Mock registry/discovery, scopes, completion, cache, concurrency, and etag refresh', async () => {
    const mock = makeMock();
    const backend = await createBackend({ rexBin: '/mock/rex', conversationId: 'conv-a', execute: mock.execute, loadRegistry: async () => mock.registry, cacheTtl: 800, staleWhileRevalidate: false });
    await withServer(backend, async base => {
      const requests = await Promise.all(Array.from({ length: 5 }, () => jsonRequest(base, '/api/board?scope=all')));
      const board = requests[0].data;
      assert.equal(board.agents.length, 8);
      assert.deepEqual(board.counts, { conv: 2, managed: 8, all: 8, activeConv: 1, activeManaged: 6 });
      assert.equal(mock.metrics.inspectCalls, 9);
      assert.ok(mock.metrics.maximum <= 4, `Concurrency was ${mock.metrics.maximum}`);
      assert.ok(mock.metrics.maximum > 1);
      assert.equal(new Set(requests.map(result => result.data.etag)).size, 1);
      const registered = board.agents.find(agent => agent.blockId === 'block:mock-0');
      assert.equal(registered.doneDetected, true);
      assert.equal(registered.taskSummary, 'Test task');
      assert.deepEqual(registered.tailPreview, ['hello', 'world']);
      for (const key of ['blockId', 'sessionId', 'sessionLabel', 'windowId', 'windowLabel', 'label', 'placement', 'owner', 'topic', 'agentType', 'status', 'managed', 'cwd', 'title', 'taskSummary', 'doneFile', 'doneDetected', 'conversationId', 'createdAt', 'updatedAt', 'alive', 'tailPreview']) assert.ok(Object.hasOwn(registered, key), key);
      const detachedItem = board.agents.find(a => a.blockId === 'block:mock-99');
      assert.ok(detachedItem, 'detached block should be discovered');
      assert.equal(detachedItem.placement, 'detached');
      const conv = await jsonRequest(base, '/api/board?scope=conv');
      assert.equal(conv.data.agents.length, 2);
      const gone = conv.data.agents.find(agent => agent.blockId === 'block:gone');
      assert.equal(gone.alive, false);
      assert.equal(gone.status, 'exited');
      assert.equal(gone.doneDetected, false);
      const managed = await jsonRequest(base, '/api/board?scope=managed');
      assert.equal(managed.data.agents.length, 8);
      assert.ok(managed.data.agents.every(agent => agent.managed));
      const other = await jsonRequest(base, '/api/board?scope=conv&conversationId=other');
      assert.equal(other.data.agents.length, 0);
      const unchanged = await jsonRequest(base, `/api/board?scope=all&etag=${board.etag}`);
      assert.equal(unchanged.data.unchanged, true);
      assert.equal(mock.metrics.inspectCalls, 9);
      mock.registry.blocks['block:mock-0'].task_summary = 'Updated task';
      const changed = await jsonRequest(base, `/api/board?scope=all&etag=${board.etag}`);
      assert.equal(changed.data.unchanged, false);
      assert.notEqual(changed.data.etag, board.etag);
      await new Promise(resolve => setTimeout(resolve, 850));
      const refreshed = await jsonRequest(base, `/api/board?scope=all&etag=${changed.data.etag}`);
      assert.equal(refreshed.data.unchanged, true);
      assert.equal(mock.metrics.inspectCalls, 18);
    });
    assert.equal(mock.metrics.active, 0);
  });

  await test('Health and board read the current conversation on each request', async () => {
    let current;
    const mock = makeMock();
    const backend = await createBackend({ rexBin: null, getConversationId: () => current, loadRegistry: async () => mock.registry });
    await withServer(backend, async base => {
      assert.equal((await jsonRequest(base, '/api/health')).data.conversationId, '');
      const initial = (await jsonRequest(base, '/api/board?scope=conv')).data;
      assert.equal(initial.conversationId, '');
      assert.deepEqual(initial.agents, []);
      current = 'conv-a';
      assert.equal((await jsonRequest(base, '/api/health')).data.conversationId, current);
      const injected = (await jsonRequest(base, `/api/board?scope=conv&etag=${initial.etag}`)).data;
      assert.equal(injected.unchanged, false);
      assert.equal(injected.conversationId, current);
      assert.equal(injected.counts.conv, 2);
      current = 'conv-b';
      assert.equal((await jsonRequest(base, '/api/health')).data.conversationId, current);
      assert.equal((await jsonRequest(base, '/api/board')).data.conversationId, current);
      const overridden = (await jsonRequest(base, '/api/board?conversationId=conv-a')).data;
      assert.equal(overridden.conversationId, 'conv-a');
      assert.equal(overridden.etag, injected.etag);
    });
  });

  await test('Controller fallback detects process agent and preserves metadata', async () => {
    const mock = makeMock({ fallback: true, count: 2 });
    const backend = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, loadRegistry: async () => ({ blocks: {} }) });
    await withServer(backend, async base => {
      const board = await jsonRequest(base, '/api/board?scope=all');
      assert.equal(board.data.agents.length, 3);
      assert.equal(board.data.agents[1].cwd, '/fallback');
      assert.equal(board.data.agents[1].title, 'Fallback title');
    });
    assert.equal(mock.metrics.active, 0);
  });

  await test('Capture target validation, command errors, sanitizer, line/byte limits, and text fallback', async () => {
    const mock = makeMock({ empty: true });
    const backend = await createBackend({ rexBin: '/mock/rex', execute: mock.execute });
    await withServer(backend, async base => {
      for (const bad of ['', '-x', 'block:bad id', 'block:bad\n', 'block:bad\x00', 'block:bad;id', 'block:bad/id', '--all']) {
        const result = await jsonRequest(base, `/api/capture?blockId=${encodeURIComponent(bad)}`);
        assert.equal(result.response.status, 400, bad);
      }
      for (const bad of ['-s', 'session:bad id', 'session:bad\t', 'session:bad\x7f', 'session:bad;id']) {
        const result = await jsonRequest(base, `/api/capture?blockId=${BID}&sessionId=${encodeURIComponent(bad)}`);
        assert.equal(result.response.status, 400, bad);
      }
      assert.equal(mock.metrics.calls.length, 0);
      const missing = await jsonRequest(base, '/api/capture?blockId=block:missing');
      assert.equal(missing.response.status, 404);
      const failed = await jsonRequest(base, '/api/capture?blockId=block:failed');
      assert.equal(failed.response.status, 502);
      const normal = await jsonRequest(base, `/api/capture?blockId=${BID}&sessionId=${SID}`);
      assert.equal(normal.response.status, 200);
      assert.equal(normal.data.lineCount, 3);
      assert.equal(normal.data.truncated, false);
      assert.doesNotMatch(normal.data.html, /<script|onclick=/);
      assert.match(normal.data.html, /&lt;script&gt;/);
      const captureCall = mock.metrics.calls.find(call => call.args.includes('--format=html') && call.args.includes(BID));
      assert.deepEqual(captureCall.args, ['capture', '-s', SID, '-b', BID, '--format=html', '--trim']);
      const long = await jsonRequest(base, '/api/capture?blockId=block:long');
      assert.equal(long.data.lineCount, 600);
      assert.equal(long.data.truncated, true);
      assert.match(long.data.text, /^300:/);
      assert.match(long.data.html, /899: terminal output/);
      assert.ok(long.data.html.startsWith(TERMINAL_OPEN));
      assert.equal(long.data.html.split('\n').length, long.data.lineCount);
      assert.equal(long.data.html.match(/<div\b/g).length, 601);
      assert.equal(long.data.html.match(/<\/div>/g).length, 601);
      const bytes = await jsonRequest(base, '/api/capture?blockId=block:bytes');
      assert.equal(bytes.data.truncated, true);
      assert.ok(Buffer.byteLength(bytes.data.text) <= 256 * 1024);
      assert.ok(Buffer.byteLength(bytes.data.html) <= 256 * 1024);
      assert.doesNotMatch(bytes.data.text, /\ufffd/);
      assert.equal(bytes.data.html.split('\n').length, bytes.data.text.split('\n').length);
      const renderedRow = '<div style="display: inline; color: rgb(238, 238, 238)">one</div><div style="display: inline; background-color: #080"> two</div>';
      for (const target of ['inline', 'html-only', 'moved']) {
        const result = await jsonRequest(base, `/api/capture?blockId=block:${target}`);
        assert.equal(result.response.status, 200);
        assert.equal(result.data.html, `${TERMINAL_OPEN}${renderedRow}\n \n${renderedRow}</div>`);
        assert.equal(result.data.text, TERMINAL_TEXT);
        assert.equal(result.data.lineCount, 3);
        assert.equal(result.data.truncated, false);
      }
    });
    assert.equal(mock.metrics.active, 0);
  });

  await test('Actions are argument-safe; HTTP validates bodies, methods, and upstream failures', async () => {
    const mock = makeMock({ empty: true });
    const backend = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, loadRegistry: async () => ({ blocks: {} }) });
    await withServer(backend, async base => {
      const post = body => jsonRequest(base, '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      for (const action of ['approve', 'send', 'interrupt', 'close', 'restore']) {
        const task = '--dangerous "quoted"; $(touch /never)\n第二行';
        const result = await post({ action, blockId: BID, sessionId: SID, task });
        assert.equal(result.response.status, 200);
        assert.equal(result.data.ok, true);
        const call = mock.metrics.calls.at(-1);
        assert.equal(call.file, 'python3');
        assert.equal(call.args[1], ['interrupt', 'close'].includes(action) ? 'stop' : action);
        assert.ok(call.args.includes('--session'));
        assert.equal(call.options.env.REX_SESSION, SID);
        assert.equal(call.options.shell, undefined);
        if (action === 'send') assert.equal(result.data.result.task, task);
        assert.equal(call.args.includes('--close'), action === 'close');
        if (action === 'restore') assert.equal(call.args.includes('--conv-id'), false);
      }
      for (const body of [{ action: 'invalid', blockId: BID }, { action: '__proto__', blockId: BID }, { action: 'send', blockId: BID, task: ' ' }, { action: 'approve', blockId: '-bad' }, { action: 'approve', blockId: BID, sessionId: '-bad' }]) {
        assert.equal((await post(body)).response.status, 400);
      }
      assert.equal((await post({ action: 'send', blockId: BID, task: 'x'.repeat(140000) })).response.status, 413);
      const queryAction = await jsonRequest(base, `/api/action?action=approve&blockId=${BID}`, { method: 'POST', body: '{}' });
      assert.equal(queryAction.data.ok, true);
      const malformed = await jsonRequest(base, '/api/action', { method: 'POST', body: '{' });
      assert.equal(malformed.response.status, 400);
      const array = await jsonRequest(base, '/api/action', { method: 'POST', body: '[]' });
      assert.equal(array.response.status, 400);
      const oversized = await jsonRequest(base, '/api/action', { method: 'POST', body: JSON.stringify({ task: 'x'.repeat(300000) }) });
      assert.equal(oversized.response.status, 413);
      assert.equal((await jsonRequest(base, '/api/action')).response.status, 405);
      assert.equal((await jsonRequest(base, '/api/health', { method: 'POST', body: '{}' })).response.status, 405);
      assert.equal((await jsonRequest(base, '/missing')).response.status, 404);

      const vt = await jsonRequest(base, `/api/capture?mode=vt&blockId=${BID}&sessionId=${SID}`);
      assert.equal(vt.response.status, 200);
      assert.equal(vt.data.cols, 132);
      assert.equal(vt.data.rows, 42);
      assert.match(vt.data.vt, /vt-line-1/);

      const sentInput = await jsonRequest(base, '/api/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, sessionId: SID, data: 'y\r' }) });
      assert.equal(sentInput.response.status, 200);
      assert.equal(sentInput.data.ok, true);
      assert.equal(sentInput.data.result.bytes_written, 2);
      assert.equal((await jsonRequest(base, '/api/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, data: '' }) })).response.status, 400);
      assert.equal((await jsonRequest(base, '/api/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: '-bad', data: 'x' }) })).response.status, 400);
      assert.equal((await jsonRequest(base, '/api/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, data: 'x'.repeat(70000) }) })).response.status, 413);

      mock.metrics.calls.length = 0;
      const resizedDetached = await jsonRequest(base, '/api/resize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, sessionId: SID, columns: 96, rows: 30, theme: { scheme: 'light', foreground: '#3b3528', background: '#fffdf7', cursor: '#c25400' } }) });
      assert.equal(resizedDetached.response.status, 200);
      assert.equal(resizedDetached.data.applied, true);
      assert.ok(mock.metrics.calls.some(c => c.args.includes('resize')));
      assert.ok(mock.metrics.calls.some(c => c.args.includes('set_theme')));

      mock.metrics.calls.length = 0;
      const resizedOwned = await jsonRequest(base, '/api/resize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: 'block:owned', sessionId: SID, columns: 96, rows: 30, theme: { scheme: 'light' } }) });
      assert.equal(resizedOwned.response.status, 200);
      assert.equal(resizedOwned.data.applied, false);
      assert.equal(mock.metrics.calls.some(c => c.args.includes('set_theme')), false);

      assert.equal((await jsonRequest(base, '/api/resize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, columns: 5, rows: 30 }) })).response.status, 400);
      assert.equal((await jsonRequest(base, '/api/resize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockId: BID, columns: 80, rows: 999 }) })).response.status, 400);

      const noStream = await jsonRequest(base, `/api/stream?blockId=${BID}&sessionId=${SID}&seq=0`);
      assert.equal(noStream.response.status, 200);
      assert.equal(noStream.data.supported, false);
    });
    const fakeRpcCalls = [];
    const rpcBackend = await createBackend({
      rexBin: '/mock/rex',
      execute: mock.execute,
      rpc: {
        async blockCall(sid, bid, method, args) {
          fakeRpcCalls.push({ sid, bid, method, args });
          if (method === 'size') return { columns: 100, rows: 30, owner: null };
          if (method === 'write') return { bytes_written: Buffer.byteLength(args.data || '') };
          return {};
        },
        async formatVt() { return '\x1b[?1049h\x1b[27;6Hprompt'; },
        async pollStream(sid, bid, { seq }) {
          return Number(seq) === 0
            ? { ok: true, blockId: bid, sessionId: sid, seq: 1, reset: true, chunk: '\x1b[?1049h\x1b[27;6Hprompt', cols: 100, rows: 30, owner: '', exitCode: null, closed: false }
            : { ok: true, blockId: bid, sessionId: sid, seq: 2, reset: false, chunk: 'ok\r\n', cols: 100, rows: 30, owner: '', exitCode: null, closed: false };
        },
        close() {},
      },
    });
    const s0 = JSON.parse((await rpcBackend.handle('GET', '/api/stream', { blockId: BID, sessionId: SID, seq: '0' })).body);
    assert.equal(s0.supported, true);
    assert.equal(s0.reset, true);
    assert.match(s0.chunk, /\x1b\[\?1049h/);
    const s1 = JSON.parse((await rpcBackend.handle('GET', '/api/stream', { blockId: BID, sessionId: SID, seq: '1' })).body);
    assert.equal(s1.reset, false);
    assert.equal(s1.chunk, 'ok\r\n');
    const rpcWrite = JSON.parse((await rpcBackend.handle('POST', '/api/input', { blockId: BID, sessionId: SID, data: 'hi\r' })).body);
    assert.equal(rpcWrite.result.bytes_written, 3);
    assert.ok(fakeRpcCalls.some(c => c.method === 'write' && c.args.data === 'hi\r'));
    const rpcVt = JSON.parse((await rpcBackend.handle('GET', '/api/capture', { mode: 'vt', blockId: BID, sessionId: SID })).body);
    assert.match(rpcVt.vt, /\x1b\[27;6Hprompt/);
    const rpcResize = JSON.parse((await rpcBackend.handle('POST', '/api/resize', { blockId: BID, sessionId: SID, columns: 108, rows: 28, cellWidthPx: 8, cellHeightPx: 20 })).body);
    assert.equal(rpcResize.applied, true);
    assert.ok(fakeRpcCalls.some(c => c.method === 'resize' && c.args.columns === 108 && c.args.rows === 28 && c.args.cell_width_px === 8 && c.args.cell_height_px === 20));
    const ownedRpcCalls = [];
    let currentOwner = 'client:desktop';
    let invalidated = 0;
    const ownedRpcBackend = await createBackend({
      rexBin: '/mock/rex',
      execute: mock.execute,
      rpc: {
        getClientId() { return 'client:board'; },
        async call(method, payload) {
          ownedRpcCalls.push({ method, payload });
          if (method === 'session.own_block') {
            currentOwner = 'client:board';
            return { blocks: [{ block_id: payload.block_ids[0], owner: currentOwner }] };
          }
          return {};
        },
        async blockCall(sid, bid, method, args) {
          ownedRpcCalls.push({ sid, bid, method, args });
          if (method === 'size') return { columns: 194, rows: 47, cell_width_px: 14, cell_height_px: 37, owner: currentOwner };
          return {};
        },
        invalidateStream() { invalidated += 1; },
        close() {},
      },
    });
    const reclaimed = JSON.parse((await ownedRpcBackend.handle('POST', '/api/resize', { blockId: BID, sessionId: SID, columns: 122, rows: 45, cellWidthPx: 8, cellHeightPx: 18 })).body);
    assert.equal(reclaimed.applied, true);
    assert.equal(reclaimed.claimed, true);
    assert.equal(reclaimed.sizeChanged, true);
    assert.equal(reclaimed.previousOwner, 'client:desktop');
    assert.equal(reclaimed.owner, 'client:board');
    assert.equal(invalidated, 1);
    assert.ok(ownedRpcCalls.some(c => c.method === 'session.own_block' && c.payload.mode === 'take' && c.payload.block_ids[0] === BID));
    assert.ok(ownedRpcCalls.some(c => c.method === 'resize' && c.args.columns === 122 && c.args.rows === 45));
    const testThemeDir = await mkdtemp(path.join(os.tmpdir(), 'rex-theme-cache-'));
    const testThemePath = path.join(testThemeDir, 'host-theme.json');
    try {
      let rpcCurrentOwner = 'client:desktop';
      const themeRpcCalls = [];
      const themeBackend = await createBackend({
        rexBin: '/mock/rex',
        execute: mock.execute,
        themePath: testThemePath,
        rpc: {
          getClientId() { return 'client:board'; },
          async blockCall(sid, bid, method, args) {
            themeRpcCalls.push({ sid, bid, method, args });
            if (method === 'size') return { columns: 100, rows: 30, owner: rpcCurrentOwner };
            return {};
          },
          close() {},
        },
      });
      const palette16 = [
        '0=#1f2328', '1=#cf222e', '2=#1a7f37', '3=#9a6700',
        '4=#0969da', '5=#8250df', '6=#0e7490', '7=#5d676f',
        '8=#5d676f', '9=#a40e26', '10=#116329', '11=#7d4e00',
        '12=#0550ae', '13=#6639ba', '14=#155e75', '15=#4f3829',
      ];
      const themeSample = { scheme: 'light', foreground: '#4f3829', background: '#f9f5d7', cursor: '#c35e0a', palette: palette16 };
      const blockedTheme = JSON.parse((await themeBackend.handle('POST', '/api/theme', {
        blockId: BID,
        sessionId: SID,
        conversationId: 'conv-agy',
        host: 'antigravity',
        theme: themeSample,
      })).body);
      assert.equal(blockedTheme.saved, true);
      assert.equal(blockedTheme.applied, false);
      assert.equal(blockedTheme.reason, 'owned_by_other');
      assert.equal(themeRpcCalls.some(c => c.method === 'set_theme'), false);

      rpcCurrentOwner = 'client:board';
      const appliedTheme = JSON.parse((await themeBackend.handle('POST', '/api/theme', {
        blockId: BID,
        sessionId: SID,
        conversationId: 'conv-agy',
        host: 'antigravity',
        theme: themeSample,
      })).body);
      assert.equal(appliedTheme.saved, true);
      assert.equal(appliedTheme.applied, true);
      const setCall = themeRpcCalls.find(c => c.method === 'set_theme');
      assert.ok(setCall);
      assert.equal(setCall.args.background, '#f9f5d7');
      assert.equal(setCall.args.palette.length, 16);
      const cachedTheme = JSON.parse(await readFile(testThemePath, 'utf8'));
      assert.equal(cachedTheme.hosts.antigravity.background, '#f9f5d7');
      assert.equal(cachedTheme.conversations['conv-agy'].palette[2], '2=#1a7f37');

      const invalidTheme = await themeBackend.handle('POST', '/api/theme', { theme: { palette: ['bad'] } });
      assert.equal(invalidTheme.status, 400);

      // 三个宿主（含 dsh / deepseek-harness 别名与 defaultHostKey 兜底）并发写入 host-theme.json
      const dshThemeBackend = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, themePath: testThemePath, hostName: 'dsh' });
      const ocThemeBackend = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, themePath: testThemePath, hostName: 'opencode' });
      const dshBoard = JSON.parse((await dshThemeBackend.handle('GET', '/api/board', { scope: 'managed' })).body);
      assert.equal(dshBoard.hostName, 'dsh');
      await Promise.all([
        dshThemeBackend.handle('POST', '/api/theme', { conversationId: 'conv-dsh', theme: { ...themeSample, background: '#f5f6f7' } }),
        ocThemeBackend.handle('POST', '/api/theme', { conversationId: 'conv-oc', theme: { ...themeSample, background: '#fbf1c7' } }),
      ]);
      await dshThemeBackend.handle('POST', '/api/theme', { host: 'standalone', conversationId: 'conv-raw', theme: { ...themeSample, background: '#111111' } });
      const multiHostTheme = JSON.parse(await readFile(testThemePath, 'utf8'));
      assert.equal(multiHostTheme.hosts.antigravity.background, '#f9f5d7');
      assert.equal(multiHostTheme.hosts.dsh.background, '#f5f6f7');
      assert.equal(multiHostTheme.hosts.opencode.background, '#fbf1c7');
      assert.equal(multiHostTheme.default.background, '#111111');
      assert.equal(multiHostTheme.conversations['conv-dsh'].background, '#f5f6f7');

      await dshThemeBackend.handle('POST', '/api/theme', { host: 'deepseek-harness', theme: { ...themeSample, background: '#eef1f5' } });
      const aliasHostTheme = JSON.parse(await readFile(testThemePath, 'utf8'));
      assert.equal(aliasHostTheme.hosts.dsh.background, '#eef1f5');
      assert.equal(aliasHostTheme.hosts['deepseek-harness'], undefined);

      const snapFilePath = path.join(testThemeDir, 'snap-gone.json');
      await writeFile(snapFilePath, JSON.stringify({
        version: 1,
        block_id: 'block:snap-gone',
        session_id: SID,
        captured_at: 1797000123456,
        terminal: { cols: 110, rows: 34, vt: '\x1b[32mrestorable output\x1b[0m\n', text: 'restorable output\n', line_count: 1, truncated: false },
      }));
      const snapBackend = await createBackend({
        rexBin: '/mock/rex',
        execute: mock.execute,
        loadRegistry: async () => ({
          blocks: {
            'block:snap-gone': {
              block_id: 'block:snap-gone',
              session_id: SID,
              label: 'OC - SnapGone',
              agent_type: 'opencode',
              conversation_id: 'conv-a',
              closed: true,
              snapshot_file: snapFilePath,
              snapshot_at: 1797000123456,
              resume_mode: 'native',
            },
          },
        }),
      });
      const snapBoard = JSON.parse((await snapBackend.handle('GET', '/api/board', { scope: 'managed' })).body);
      const snapAgent = snapBoard.agents.find(a => a.blockId === 'block:snap-gone');
      assert.equal(snapAgent?.snapshotAvailable, true);
      assert.equal(snapAgent?.resumeMode, 'native');
      const snapCap = JSON.parse((await snapBackend.handle('GET', '/api/capture', { blockId: 'block:snap-gone', mode: 'vt', source: 'snapshot' })).body);
      assert.equal(snapCap.snapshot, true);
      assert.equal(snapCap.cols, 110);
      assert.match(snapCap.vt, /restorable output/);
      const missingCap = await snapBackend.handle('GET', '/api/capture', { blockId: 'block:missing-snap', mode: 'vt', source: 'snapshot' });
      assert.equal(missingCap.status, 404);
    } finally {
      await rm(testThemeDir, { recursive: true, force: true });
    }
    const failing = await createBackend({ rexBin: '/mock/rex', execute: async () => { throw new Error('upstream failed'); } });
    const failure = await failing.handle('POST', '/api/action', { action: 'approve', blockId: BID });
    assert.equal(failure.status, 502);
    assert.equal(JSON.parse(failure.body).ok, false);
    const rejected = await createBackend({ rexBin: '/mock/rex', execute: async () => ({ stdout: '{"ok":false,"error":"rejected"}' }) });
    assert.equal((await rejected.handle('POST', '/api/action', { action: 'approve', blockId: BID })).status, 502);
    assert.equal(mock.metrics.active, 0);
  });

  await test('Board sorts subagents newest-first across UUIDv7 and mixed timestamp formats', async () => {
    const oldUuid = 'block:01900000-0000-7000-8000-000000000001';
    const newUuid = 'block:01a25520-afc5-72ea-b533-67c347c123d9';
    const midNonUuid = 'block:manual-mid';
    const customReg = {
      blocks: {
        [oldUuid]: { block_id: oldUuid, session_id: SID, agent_type: 'codex', created_at: 9999999999 },
        [midNonUuid]: { block_id: midNonUuid, session_id: SID, agent_type: 'pi', created_at: Math.floor(0x019800000000 / 1000) },
      },
    };
    const sortBackend = await createBackend({
      rexBin: '/mock/rex',
      loadRegistry: async () => customReg,
      execute: async (_file, args) => {
        if (args[0] === 'ls') return { stdout: JSON.stringify({ sessions: [{ session_id: SID, label: 'Sort' }] }) };
        if (args[0] === 'session') return { stdout: JSON.stringify({ windows: [] }) };
        if (args[0] === 'block' && args[1] === 'ls') {
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: oldUuid, label: 'Cdx - Old', placement: 'detached' },
                { block_id: midNonUuid, label: 'Pi - Mid', placement: 'detached' },
                { block_id: newUuid, label: 'CC - New', placement: 'detached' },
              ],
            }),
          };
        }
        if (args[0] === 'block' && args.at(-1) === 'process') return { stdout: JSON.stringify({ foreground: { name: 'claude' } }) };
        if (args[0] === 'block' && args.at(-1) === 'title') return { stdout: JSON.stringify({ title: 'Title' }) };
        if (args[0] === 'capture') return { stdout: 'ready\n' };
        return { stdout: '{}' };
      },
    });
    const res = JSON.parse((await sortBackend.handle('GET', '/api/board', { scope: 'all' })).body);
    assert.deepEqual(res.agents.map(a => a.blockId), [newUuid, midNonUuid, oldUuid]);

    // 恢复后的任务沿用原始 created_at 排序而不跳到最前面，且在 CLI 启动前显示 restoring 而非 error；
    // 已被恢复取代的已退出源任务不再在看板上重复展示（避免老任务再次点击恢复产生副本）
    const restoredUuid = 'block:01a26600-0000-7000-8000-000000000099';
    const supersededSource = 'block:01a26500-0000-7000-8000-000000000010';
    const restoreSortBackend = await createBackend({
      rexBin: '/mock/rex',
      loadRegistry: async () => ({
        blocks: {
          [oldUuid]: { block_id: oldUuid, session_id: SID, agent_type: 'codex', created_at: 1700000000000 },
          [supersededSource]: {
            block_id: supersededSource,
            session_id: SID,
            agent_type: 'claude-code',
            label: 'CC - RestoredMid',
            closed: true,
            last_action: 'restore',
            restored_to: restoredUuid,
            created_at: 1730000000000,
            updated_at: 1730000000000,
          },
          [restoredUuid]: {
            block_id: restoredUuid,
            session_id: SID,
            agent_type: 'claude-code',
            label: 'CC - RestoredMid',
            restored_from: supersededSource,
            last_action: 'restore',
            status_hint: 'restoring',
            created_at: 1730000000000,
            updated_at: 1730000000000,
          },
          [newUuid]: { block_id: newUuid, session_id: SID, agent_type: 'claude-code', created_at: 1760000000000 },
        },
      }),
      execute: async (file, args) => {
        if (file === 'python3' && args[1] === 'inspect') {
          if (args[2] === restoredUuid) return { stdout: JSON.stringify({ agent_type: null, status: 'non-agent', managed: true }) };
          return { stdout: JSON.stringify({ agent_type: 'claude-code', status: 'idle', managed: true }) };
        }
        if (args[0] === 'ls') return { stdout: JSON.stringify({ sessions: [{ session_id: SID, label: 'Sort' }] }) };
        if (args[0] === 'session') return { stdout: JSON.stringify({ windows: [] }) };
        if (args[0] === 'block' && args[1] === 'ls') {
          return {
            stdout: JSON.stringify({
              blocks: [
                { block_id: oldUuid, label: 'Cdx - Old', placement: 'detached' },
                { block_id: restoredUuid, label: 'CC - RestoredMid', placement: 'detached' },
                { block_id: newUuid, label: 'CC - New', placement: 'detached' },
              ],
            }),
          };
        }
        return { stdout: '{}' };
      },
    });
    const restoredRes = JSON.parse((await restoreSortBackend.handle('GET', '/api/board', { scope: 'managed' })).body);
    assert.deepEqual(restoredRes.agents.map(a => a.blockId), [newUuid, restoredUuid, oldUuid]);
    assert.equal(restoredRes.agents.find(a => a.blockId === restoredUuid)?.status, 'restoring');
  });

  await test('Standalone CLI starts, discovers executable mock Rex, captures, and exits cleanly', async () => {
    await chmod(TEST_PATH, 0o755);
    const running = await startChild({ REX_BIN: TEST_PATH, REX_BOARD_TEST_CLI: '1', REX_SUBAGENT_CTL: '/missing/rex-board-test-controller.py', REX_SUPERAGENT_REGISTRY: '/missing/rex-board-test-registry.json', ANTIGRAVITY_SIDECAR_WEB_PORT: '', ANTIGRAVITY_CONVERSATION_ID: 'cli-conv' });
    try {
      assert.equal((await jsonRequest(running.base, '/api/health')).data.rexAvailable, true);
      const board = await jsonRequest(running.base, '/api/board?scope=all');
      assert.equal(board.data.agents.length, 1);
      assert.equal(board.data.agents[0].agentType, 'codex');
      const capture = await jsonRequest(running.base, `/api/capture?blockId=${BID}&sessionId=${SID}`);
      assert.equal(capture.response.status, 200);
      assert.doesNotMatch(capture.data.html, /<img|onclick=/);
      assert.match(capture.data.html, /display: inline/);
      assert.equal(capture.data.html.split('\n').length, capture.data.text.split('\n').length);
    } finally {
      await stopChild(running);
    }
  });

  await test('Board frontend defaults to English and keeps en/zh i18n keys in parity', async () => {
    const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
    const html = await readFile(path.join(webDir, 'index.html'), 'utf8');
    const js = await readFile(path.join(webDir, 'app.js'), 'utf8');
    assert.match(html, /<html lang="en">/);
    assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    const match = js.match(/const I18N = (\{[\s\S]*?\n\});/);
    assert.ok(match, 'expected I18N catalog in web/app.js');
    const i18n = Function(`return (${match[1]});`)();
    const enKeys = Object.keys(i18n.en).sort();
    const zhKeys = Object.keys(i18n.zh).sort();
    assert.deepEqual(enKeys, zhKeys);
    assert.deepEqual(Object.keys(i18n.en.status).sort(), Object.keys(i18n.zh.status).sort());
    for (const key of enKeys) {
      if (key === 'status') continue;
      assert.equal(typeof i18n.en[key], typeof i18n.zh[key], `type mismatch for I18N key ${key}`);
    }
    assert.match(js, /normalizeLocale[\s\S]*\^zh/);
    assert.match(js, /payload\.locale/);
    assert.match(js, /params\.get\('hostLocale'\)/);
    assert.match(js, /rex-host-locale/);
    assert.match(js, /__rexApplyHostContext/);
  });

  await test('resolveAntigravityHostLocale and backend hostLocale injection', async () => {
    const tmpHome = await mkdtemp(path.join(os.tmpdir(), 'rex-agy-locale-'));
    try {
      const appDataDir = path.join(tmpHome, '.gemini', 'antigravity');
      assert.equal(await resolveAntigravityHostLocale({ env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir }, homeDir: tmpHome }), 'en');

      const ptDir = path.join(appDataDir, 'plugin_data', 'agy-powertools');
      await mkdir(ptDir, { recursive: true });
      await writeFile(path.join(ptDir, 'settings.json'), JSON.stringify({ enabled: true, localizeHostUi: true, language: 'zh-CN' }));
      assert.equal(await resolveAntigravityHostLocale({ env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir }, homeDir: tmpHome }), 'zh-CN');

      await writeFile(path.join(ptDir, 'settings.json'), JSON.stringify({ enabled: true, localizeHostUi: false, language: 'zh-CN' }));
      assert.equal(await resolveAntigravityHostLocale({ env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir }, homeDir: tmpHome }), 'en');

      await writeFile(path.join(appDataDir, 'argv.json'), '// comment\n{\n  "locale": "zh-cn"\n}\n');
      assert.equal(await resolveAntigravityHostLocale({ env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir }, homeDir: tmpHome }), 'zh-cn');
      assert.equal(await resolveAntigravityHostLocale({ env: { ANTIGRAVITY_APP_DATA_DIR: appDataDir, VSCODE_NLS_CONFIG: '{"locale":"en-US"}' }, homeDir: tmpHome }), 'en-US');

      let currentHostLocale = 'en';
      const mock = makeMock();
      const backend = await createBackend({
        rexBin: '/mock/rex',
        execute: mock.execute,
        loadRegistry: async () => ({ blocks: {} }),
        getHostLocale: () => currentHostLocale,
      });
      const page = await backend.handle('GET', '/full');
      assert.equal(page.status, 200);
      assert.match(page.body, /<meta name="rex-host-locale" content="en">/);
      const boardEn = JSON.parse((await backend.handle('GET', '/api/board', { scope: 'all' })).body);
      assert.equal(boardEn.hostLocale, 'en');
      currentHostLocale = 'zh-CN';
      const boardZh = JSON.parse((await backend.handle('GET', '/api/board', { scope: 'all', etag: boardEn.etag })).body);
      assert.equal(boardZh.unchanged, false);
      assert.equal(boardZh.hostLocale, 'zh-CN');
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });

  await test('ui settings persistence isolates hosts with default fallback and validates input', async () => {
    const settingsDir = await mkdtemp(path.join(os.tmpdir(), 'rex-ui-settings-'));
    const settingsFile = path.join(settingsDir, 'ui-settings.json');
    try {
      const mock = makeMock();
      const agy = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, settingsPath: settingsFile, hostName: 'antigravity' });
      const oc = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, settingsPath: settingsFile, hostName: 'opencode' });
      const dsh = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, settingsPath: settingsFile, hostName: 'dsh' });

      const initial = JSON.parse((await agy.handle('GET', '/api/settings')).body);
      assert.equal(initial.ok, true);
      assert.equal(initial.host, 'antigravity');
      assert.deepEqual(initial.settings, { fontSizeDelta: 0, lineHeightDelta: 0, showExited: false });

      assert.equal((await agy.handle('DELETE', '/api/settings')).status, 405);
      assert.equal((await agy.handle('POST', '/api/settings', { settings: { fontSizeDelta: 'bad' } })).status, 400);
      assert.equal((await agy.handle('POST', '/api/settings', { settings: {} })).status, 400);

      // 写入 default 兜底
      const defRes = JSON.parse((await agy.handle('POST', '/api/settings', {
        host: 'standalone',
        settings: { fontSizeDelta: 1, lineHeightDelta: 0.2, showExited: true },
      })).body);
      assert.equal(defRes.host, 'default');
      assert.deepEqual(defRes.settings, { fontSizeDelta: 1, lineHeightDelta: 0.2, showExited: true });

      // 三个宿主并行写入，验证串行化与按宿主隔离
      await Promise.all([
        agy.handle('POST', '/api/settings', { settings: { fontSizeDelta: 2 } }),
        agy.handle('POST', '/api/settings', { settings: { lineHeightDelta: -0.3 } }),
        oc.handle('POST', '/api/settings', { settings: { fontSizeDelta: -1, showExited: false } }),
        dsh.handle('POST', '/api/settings', { settings: { fontSizeDelta: 999, lineHeightDelta: 0.1 } }),
      ]);

      // 模拟重启（新建实例从文件读回）
      const agyReloaded = await createBackend({ rexBin: '/mock/rex', execute: mock.execute, settingsPath: settingsFile, hostName: 'antigravity' });
      const agyGot = JSON.parse((await agyReloaded.handle('GET', '/api/settings')).body);
      assert.equal(agyGot.host, 'antigravity');
      assert.deepEqual(agyGot.settings, { fontSizeDelta: 2, lineHeightDelta: -0.3, showExited: true });

      const ocGot = JSON.parse((await oc.handle('GET', '/api/settings')).body);
      assert.equal(ocGot.host, 'opencode');
      assert.deepEqual(ocGot.settings, { fontSizeDelta: -1, lineHeightDelta: 0.2, showExited: false });

      const dshGot = JSON.parse((await dsh.handle('GET', '/api/settings')).body);
      assert.equal(dshGot.host, 'dsh');
      assert.deepEqual(dshGot.settings, { fontSizeDelta: 66, lineHeightDelta: 0.1, showExited: true });

      // 重置为 0 时覆盖写入而不是丢失
      const resetRes = JSON.parse((await agyReloaded.handle('POST', '/api/settings', {
        settings: { fontSizeDelta: 0, lineHeightDelta: 0 },
      })).body);
      assert.deepEqual(resetRes.settings, { fontSizeDelta: 0, lineHeightDelta: 0, showExited: true });
      const agyAfterReset = JSON.parse((await agyReloaded.handle('GET', '/api/settings')).body);
      assert.deepEqual(agyAfterReset.settings, { fontSizeDelta: 0, lineHeightDelta: 0, showExited: true });
    } finally {
      await rm(settingsDir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} test groups passed; all servers and child processes stopped.`);
}

if (process.env.REX_BOARD_TEST_CLI === '1') {
  const result = fakeRex();
  process.stdout.write(typeof result === 'string' ? result : JSON.stringify(result));
} else {
  await runTests().catch(error => { console.error(error); process.exitCode = 1; });
}
