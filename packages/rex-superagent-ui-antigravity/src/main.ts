import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDECAR_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(SIDECAR_DIR, 'web');
const VENDOR_DIR = path.join(WEB_DIR, 'vendor');

interface ShutdownableServer {
  closeIdleConnections?: () => void;
}

const backendModule = await (async () => {
  const localBackend = path.join(SIDECAR_DIR, 'backend.mjs');
  if (existsSync(localBackend)) {
    return import('./backend.mjs');
  }
  return import('@bigmogician/rex-superagent-board/backend');
})();

export const {
  BOARD_VERSION,
  createBackend,
  resolveAntigravityHostLocale,
  resolveRexBin,
  sanitizeTerminalHtml,
  startStandaloneServer,
  resolveGhosttyDir,
  SUBAGENT_CTL,
  REGISTRY_PATH,
  STATIC_ASSETS,
} = backendModule;

async function main() {
  const standalone = process.argv.slice(2).find(argument => argument.startsWith('--standalone-port='));
  const backendOpts = {
    webDir: existsSync(path.join(WEB_DIR, 'index.html')) ? WEB_DIR : undefined,
    vendorDir: existsSync(path.join(VENDOR_DIR, 'ghostty-vt.wasm')) ? VENDOR_DIR : undefined,
  };
  let server: ShutdownableServer | undefined;
  let close: () => Promise<unknown>;
  if (standalone) {
    const value = standalone.slice('--standalone-port='.length);
    if (!/^\d+$/.test(value)) throw new Error('Invalid standalone port');
    const standaloneServer = await startStandaloneServer({ port: Number(value), ...backendOpts });
    server = standaloneServer;
    close = () => new Promise<void>(resolve => { standaloneServer.close(() => resolve()); });
    console.log(`[rex-board] listening on http://127.0.0.1:${(standaloneServer.address() as AddressInfo).port}`);
  } else if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    const app = new SidecarApp();
    const backend = await createBackend({
      ...backendOpts,
      getConversationId: () => app.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      getHostLocale: resolveAntigravityHostLocale,
      hostName: 'antigravity',
    });
    const adapter = async (method: string, pathname: string, data: Record<string, unknown>) => {
      const result = await backend.handle(method, pathname, data);
      return new Response(result.body, { contentType: result.contentType, status: result.status, headers: result.headers });
    };
    for (const pathname of ['/', '/full']) app.page(pathname, () => adapter('GET', pathname, {}));
    for (const pathname of ['/styles.css', '/app.js', '/vendor/ghostty-web.umd.cjs', '/vendor/ghostty-vt.wasm']) {
      app.api(pathname, () => adapter('GET', pathname, {}), 'GET');
    }
    for (const pathname of ['/api/health', '/api/board', '/api/capture', '/api/stream', '/api/settings']) app.api(pathname, data => adapter('GET', pathname, data), 'GET');
    for (const pathname of ['/api/action', '/api/input', '/api/resize', '/api/theme', '/api/settings']) app.api(pathname, data => adapter('POST', pathname, data), 'POST');
    server = await app.run();
    close = async () => { backend.close?.(); await app.close(); };
  } else {
    throw new Error('Run inside Antigravity or pass --standalone-port=<port> (0 selects a free port).');
  }
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    server?.closeIdleConnections?.();
    await close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(`[rex-board] ${(error as Error).message}`); process.exitCode = 1; });
}
