import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Backend, BoardResponse } from '../vendor/backend.mjs';

const TOKEN_HEADER = 'x-rex-board-token';
const TOKEN_QUERY = 'token';
const PAGE_PATHS = new Set(['/', '/full']);
const STATIC_PATHS = new Set([
  '/preload.js',
  '/styles.css',
  '/app.js',
  '/vendor/ghostty-web.umd.cjs',
  '/vendor/ghostty-vt.wasm',
]);
const API_PATHS = new Set([
  '/api/health',
  '/api/board',
  '/api/capture',
  '/api/stream',
  '/api/action',
  '/api/input',
  '/api/resize',
  '/api/theme',
  '/api/settings',
]);
const MAX_BODY_BYTES = 256 * 1024;

interface BoardRequestOptions {
  backend: Pick<Backend, 'handle'>;
  token: string;
}

interface BoardServerOptions extends BoardRequestOptions {
  port?: number;
  host?: string;
}

type HttpError = Error & { status?: number };

export function generateBoardToken() {
  return randomBytes(24).toString('hex');
}

export function injectBoardToken<Body>(html: Body, token: unknown): Body | string {
  if (typeof html !== 'string') return html;
  const script = `<script>window.__REX_BOARD_TOKEN__=${JSON.stringify(String(token))};</script>`;
  return /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, `  ${script}\n</head>`)
    : `${script}\n${html}`;
}

function tokenMatches(expected: string, provided: unknown) {
  if (!expected || typeof provided !== 'string' || !provided) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isLoopbackHost(host: unknown) {
  if (typeof host !== 'string' || !host) return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(host.trim());
}

function headerValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function forbiddenPage() {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Rex Subagents</title></head><body>',
    '<main style="font-family:system-ui,sans-serif;padding:24px;line-height:1.5">',
    '<h1>Rex Subagents</h1>',
    '<p>This board opens from DeepSeek Harness. Use the Rex Subagents status pill below the composer or run <code>/rex-board</code>.</p>',
    '</main></body></html>',
  ].join('');
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(request.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const error = new Error('Request body is too large') as HttpError;
    error.status = 413;
    throw error;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large') as HttpError;
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    const error = new Error('Invalid JSON body') as HttpError;
    error.status = 400;
    throw error;
  }
}

export function createBoardRequestHandler({ backend, token }: BoardRequestOptions) {
  const expectedToken = String(token || '');
  return async function handleBoardRequest(request: IncomingMessage, response: ServerResponse) {
    let result: BoardResponse;
    try {
      if (!isLoopbackHost(request.headers?.host)) {
        result = { status: 403, contentType: 'text/plain; charset=utf-8', body: 'Forbidden host.' };
      } else {
        const url = new URL(request.url || '/', 'http://127.0.0.1');
        const method = String(request.method || 'GET').toUpperCase();
        const pathname = url.pathname;
        if (PAGE_PATHS.has(pathname)) {
          if (method !== 'GET') {
            result = { status: 405, contentType: 'text/plain; charset=utf-8', body: 'Method Not Allowed' };
          } else if (!tokenMatches(expectedToken, url.searchParams.get(TOKEN_QUERY) || '')) {
            result = { status: 403, contentType: 'text/html; charset=utf-8', body: forbiddenPage() };
          } else {
            const data: Record<string, string | undefined> = { ...Object.fromEntries(url.searchParams) };
            delete data[TOKEN_QUERY];
            result = await backend.handle('GET', pathname, data, request.headers);
            if (typeof result.body === 'string') {
              result = { ...result, body: injectBoardToken(result.body, expectedToken) };
            }
          }
        } else if (STATIC_PATHS.has(pathname)) {
          if (method !== 'GET') {
            result = { status: 405, contentType: 'text/plain; charset=utf-8', body: 'Method Not Allowed' };
          } else {
            result = await backend.handle('GET', pathname, {}, request.headers);
          }
        } else if (API_PATHS.has(pathname)) {
          if (!tokenMatches(expectedToken, headerValue(request.headers?.[TOKEN_HEADER]) || '')) {
            result = { status: 401, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: false, error: 'Unauthorized' }) };
          } else {
            const data = {
              ...Object.fromEntries(url.searchParams),
              ...(method === 'POST' ? await readJsonBody(request) : {}),
            };
            result = await backend.handle(method, pathname, data, request.headers);
          }
        } else {
          result = { status: 404, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: false, error: 'Not Found' }) };
        }
      }
    } catch (cause) {
      const error = cause as HttpError | null | undefined;
      result = {
        status: error?.status || 500,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ ok: false, error: error?.message || 'Internal server error' }),
      };
    }
    try {
      response.writeHead(result.status, {
        'Content-Type': result.contentType || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(result.headers || {}),
      });
      response.end(result.body ?? '');
    } catch {
      try { response.destroy(); } catch {}
    }
  };
}

export async function startBoardServer({ backend, token, port = 0, host = '127.0.0.1' }: BoardServerOptions) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid board port');
  const server = createServer(createBoardRequestHandler({ backend, token }));
  server.requestTimeout = 30000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const origin = `http://127.0.0.1:${actualPort}`;
  return {
    server,
    origin,
    port: actualPort,
    close() {
      return new Promise<void>((resolve) => {
        server.closeIdleConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
