import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRexRpc, ensurePrefix, resolveRexSocketPath, type RexRpcClient, type RexStreamOptions, type RexTerminalSize } from './rex_rpc.js';
import type { Agent, BoardPayload, BoardScope, CapturePayload, HostThemePayload, ThemePayload, UiSettings } from './board_types.js';

export type { Agent, BoardPayload, BoardScope, CapturePayload, HostThemePayload, ThemePayload, UiSettings } from './board_types.js';

type RequestData = Record<string, unknown>;
type StaticAssetBody = string | Buffer;
type StaticAsset = StaticAssetBody | Uint8Array | { body: StaticAssetBody; contentType?: string };
type AssetRoute = [directory: string | (() => string), filename: string, contentType: string];
type ExecuteOptions = { encoding: 'utf8'; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv };
type ExecuteResult = string | { stdout: string };
type Execute = (file: string, args: string[], options: ExecuteOptions) => Promise<ExecuteResult>;
type BackendRpc = Pick<RexRpcClient, 'call' | 'blockCall' | 'formatVt' | 'pollStream'> & Partial<Pick<RexRpcClient, 'getClientId' | 'invalidateStream' | 'close'>>;

export interface BackendHandleResponse {
  status: number;
  contentType: string;
  body: StaticAssetBody;
  headers: Record<string, string>;
}

export interface BoardBackend {
  handle(method: string, pathname: string, data?: RequestData, headers?: IncomingHttpHeaders): Promise<BackendHandleResponse>;
  close?: () => void;
}

export interface BackendOptions {
  conversationId?: string;
  getConversationId?: () => string | null | undefined;
  getHostLocale?: () => unknown;
  getHostTheme?: () => unknown;
  rexBin?: string | null;
  execute?: Execute;
  loadRegistry?: () => Registry | Promise<Registry>;
  themePath?: string | null;
  settingsPath?: string | null;
  hostName?: string;
  cacheTtl?: number;
  staleWhileRevalidate?: boolean;
  rpc?: BackendRpc | null;
  webDir?: string;
  vendorDir?: string;
  fontDir?: string | (() => string | null | undefined);
  staticAssets?: Map<string, StaticAsset> | Record<string, StaticAsset>;
}

export interface StandaloneServerOptions extends BackendOptions {
  port?: number;
  backend?: BoardBackend;
}

type Timestamp = number | string;
type CaseAliases<Fields> = Fields & {
  [Key in keyof Fields as Key extends string ? SnakeCase<Key> : Key]: Fields[Key];
};
type SnakeCase<Key extends string> = Key extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `_${Lowercase<Head>}`}${SnakeCase<Tail>}`
  : Key;

interface RexBlock extends CaseAliases<Partial<Pick<Agent, 'blockId' | 'windowId' | 'agentType'>>> {
  id?: string;
  label?: string;
  placement?: string;
  owner?: string;
}

interface RexWindow extends CaseAliases<Partial<Pick<Agent, 'windowId'>>> {
  id?: string;
  label?: string;
  blocks?: RexBlock[];
  layers?: { blocks?: RexBlock[] }[];
}

interface RexSession extends CaseAliases<Partial<Pick<Agent, 'sessionId'>>> {
  id?: string;
  label?: string;
  windows?: RexWindow[];
}

interface RexProcess {
  foreground?: { name?: string; argv0?: string; invoked_path?: string; path?: string; cwd?: string };
  last_exit?: unknown;
}

interface BlockInspection extends CaseAliases<Partial<Pick<Agent, 'windowLabel'> & { agentType: string | null; tailPreview: string | string[] }>> {
  label?: string;
  block_label?: string;
  cwd?: string;
  title?: string;
  status?: string;
  managed?: boolean;
}

type DiscoveredBlock = RexBlock & Pick<Agent, 'blockId' | 'sessionId' | 'sessionLabel' | 'windowId' | 'windowLabel' | 'placement' | 'owner'>;
type InspectedBlock = DiscoveredBlock & { details: BlockInspection };
type RankedAgent = Agent & { _sortTs: number };

export interface RegistryRecord extends CaseAliases<Partial<Pick<Agent,
  'blockId' | 'sessionId' | 'sessionLabel' | 'windowId' | 'windowLabel' | 'agentType' | 'doneFile' | 'snapshotAt' |
  'resumeMode' | 'restoredFrom' | 'restoredTo' | 'createdAt' | 'updatedAt' | 'taskSummary' | 'conversationId'
> & { snapshotFile: string; restoredAt: Timestamp; lastAction: string }>> {
  label?: string;
  placement?: string;
  cwd?: string;
  title?: string;
  topic?: string;
  status?: string;
  status_hint?: string;
  closed?: boolean;
}

export interface Registry {
  blocks?: Record<string, RegistryRecord | null>;
}

interface BlockSnapshot {
  session_id?: string;
  captured_at?: Timestamp;
  terminal?: { cols?: number; rows?: number; vt?: string; text?: string; truncated?: boolean };
}

interface HostThemeEntry {
  host?: unknown;
  conversationId?: unknown;
  theme: ThemePayload;
}

type ThemeSnapshot = ThemePayload & { updated_at: number };
interface ThemeCache {
  version: number;
  default: ThemeSnapshot | null;
  hosts: Record<string, ThemeSnapshot>;
  conversations: Record<string, ThemeSnapshot>;
}

type UiSettingsPatch = Partial<UiSettings>;
type UiSettingsSnapshot = UiSettingsPatch & { updated_at?: number };
interface UiSettingsCache {
  version: number;
  default: UiSettingsSnapshot | null;
  hosts: Record<string, UiSettingsSnapshot>;
}
type KnownHostKey = 'antigravity' | 'opencode' | 'dsh';

interface CommandError extends Error {
  stderr?: string;
  status?: number;
  code?: string | number;
  killed?: boolean;
}

declare const window: unknown;
declare const document: unknown;

const executeFile = promisify(execFile);
const MODULE_URL = (() => {
  try {
    return typeof import.meta?.url === 'string' && import.meta.url ? import.meta.url : '';
  } catch {
    return '';
  }
})();
const require = MODULE_URL ? createRequire(MODULE_URL) : null;
const isBrowserSandbox = typeof window !== 'undefined' && typeof document !== 'undefined';
const SRC_DIR = (() => {
  if (isBrowserSandbox) return '';
  if (MODULE_URL) {
    try {
      return path.dirname(fileURLToPath(MODULE_URL));
    } catch {}
  }
  return typeof __dirname === 'string' ? __dirname : os.tmpdir();
})();
const BOARD_ROOT = SRC_DIR ? (existsSync(path.join(SRC_DIR, 'web')) ? SRC_DIR : path.resolve(SRC_DIR, '..')) : '';
const WEB_DIR = BOARD_ROOT ? path.join(BOARD_ROOT, 'web') : '';
const VENDOR_DIR = WEB_DIR ? path.join(WEB_DIR, 'vendor') : '';
const GHOSTTY_FILES = ['ghostty-web.umd.cjs', 'ghostty-vt.wasm'];

export function resolveGhosttyDir() {
  const complete = (directory: string) => GHOSTTY_FILES.every(file => existsSync(path.join(directory, file)));
  if (complete(VENDOR_DIR)) return VENDOR_DIR;
  if (require) {
    try {
      const packageJson = require.resolve('ghostty-web/package.json');
      const dist = path.join(path.dirname(packageJson), 'dist');
      if (complete(dist)) return dist;
    } catch {}
    try {
      const main = require.resolve('ghostty-web');
      const dist = path.dirname(main);
      if (complete(dist)) return dist;
    } catch {}
  }
  return path.join(BOARD_ROOT, 'node_modules/ghostty-web/dist');
}

const STATIC_ASSETS = {
  '/styles.css': [WEB_DIR, 'styles.css', 'text/css; charset=utf-8'],
  '/app.js': [WEB_DIR, 'app.js', 'application/javascript; charset=utf-8'],
  '/vendor/ghostty-web.umd.cjs': [resolveGhosttyDir, 'ghostty-web.umd.cjs', 'application/javascript; charset=utf-8'],
  '/vendor/ghostty-vt.wasm': [resolveGhosttyDir, 'ghostty-vt.wasm', 'application/wasm'],
} satisfies Record<string, AssetRoute>;
const createInertAwareJoin = () => (...parts: string[]) => {
  try {
    const joined = path.join(...parts);
    return typeof joined === 'string' ? joined : '';
  } catch {
    return '';
  }
};
const safePathJoin = createInertAwareJoin();
const safeEnv = () => (typeof process !== 'undefined' && process.env ? process.env : {});
export const BOARD_VERSION = typeof __REX_BOARD_VERSION__ === 'string' ? __REX_BOARD_VERSION__ : '0.0.0';
export const SUBAGENT_CTL = safeEnv().REX_SUBAGENT_CTL || safePathJoin(os.homedir() || '', '.agents/skills/rex-superagent/scripts/subagent_ctl.py');
export const REGISTRY_PATH = safeEnv().REX_SUPERAGENT_REGISTRY || safePathJoin(os.homedir() || '', '.local/state/rex-superagent/registry.json');
export const THEME_CACHE_PATH = safeEnv().REX_SUPERAGENT_THEME_PATH || safePathJoin(os.homedir() || '', '.local/state/rex-superagent/host-theme.json');
export const SETTINGS_CACHE_PATH = safeEnv().REX_SUPERAGENT_SETTINGS_PATH || safePathJoin(os.homedir() || '', '.local/state/rex-superagent/ui-settings.json');
const DEFAULT_UI_SETTINGS: Readonly<UiSettings> = Object.freeze({ fontSizeDelta: 0, lineHeightDelta: 0, showExited: false });
const MIN_FONT_SIZE_DELTA = -66;
const MAX_FONT_SIZE_DELTA = 66;
const MIN_LINE_HEIGHT_DELTA = -2.2;
const MAX_LINE_HEIGHT_DELTA = 2.2;
const CACHE_TTL = 3000;
const MAX_BYTES = 256 * 1024;
const MAX_LINES = 600;
const TERMINAL_HTML_OPEN = '<div style="font-family: monospace; white-space: pre;">';
const TERMINAL_HTML_CLOSE = '</div>';
const AGENT_PREFIXES = { CC: 'claude-code', Cdx: 'codex', OC: 'opencode', Pi: 'pi', DSH: 'deepseek-harness', Agy: 'antigravity' };
const STATUSES = new Set(['busy', 'idle', 'waiting_approval', 'exited', 'error', 'restoring', 'closing']);
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };

class HttpError extends Error {
  declare status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function expandHome(value: string) {
  return value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
}

async function executable(candidate: string) {
  try {
    return (await stat(candidate)).isFile() && await access(candidate, constants.X_OK).then(() => true);
  } catch {
    return false;
  }
}

export async function resolveRexBin() {
  if (process.env.REX_BIN) {
    const candidate = expandHome(process.env.REX_BIN);
    return await executable(candidate) ? candidate : null;
  }
  const candidates = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, 'rex'));
  if (process.platform === 'darwin') {
    const versions = path.join(os.homedir(), 'Library/Application Support/com.superlogical.rex/RexServer/Versions');
    const relative = 'Rex Server.app/Contents/MacOS/rex';
    candidates.push(path.join(versions, 'Current', relative));
    try {
      const entries = (await readdir(versions)).filter(entry => entry !== 'Current').sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
      candidates.push(...entries.map(entry => path.join(versions, entry, relative)));
    } catch {}
    candidates.push(path.join(os.homedir(), '.local/bin/rex'), '/opt/homebrew/bin/rex', '/usr/local/bin/rex');
  } else {
    candidates.push(path.join(os.homedir(), '.local/bin/rex'), '/usr/local/bin/rex', '/usr/bin/rex', '/bin/rex');
  }
  for (const candidate of candidates) {
    if (await executable(candidate)) return candidate;
  }
  return null;
}

function escapeHtml(value: unknown) {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character as '&' | '<' | '>' | '"' | "'"]);
}

function decodeEntities(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, name: string) => {
    const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
    const lowered = name.toLowerCase();
    if (lowered in names) return names[lowered];
    const code = lowered.startsWith('#x') ? parseInt(lowered.slice(2), 16) : Number(lowered.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
  });
}

function sanitizeStyle(rawStyle: string) {
  const safe = [];
  for (const declaration of rawStyle.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator < 0) continue;
    const key = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (!value || /[&\\<>\x00-\x1f\x7f]/.test(value)) continue;
    let valid = false;
    if (key === 'color' || key === 'background-color') {
      valid = /^(?:#[\da-f]{3}|#[\da-f]{4}|#[\da-f]{6}|#[\da-f]{8}|[a-z]+|(?:rgb|rgba|hsl|hsla)\([\d\s,.%+/-]+\))$/i.test(value);
    } else if (key === 'font-weight') {
      valid = /^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(value);
    } else if (key === 'font-style') {
      valid = /^(?:normal|italic|oblique)$/i.test(value);
    } else if (key === 'text-decoration') {
      valid = /^(?:none|(?:underline|overline|line-through)(?:\s+(?:underline|overline|line-through))*)$/i.test(value);
    } else if (key === 'font-family') {
      valid = /^[a-z\d ,'"-]+$/i.test(value);
    } else if (key === 'white-space') {
      valid = /^(?:normal|pre|pre-wrap|pre-line|nowrap|break-spaces)$/i.test(value);
    } else if (key === 'display') {
      valid = /^(?:inline|inline-block)$/i.test(value);
    }
    if (valid) safe.push(`${key}: ${value}`);
  }
  return safe.join('; ');
}

export function sanitizeTerminalHtml(rawHtml: unknown) {
  const stack: string[] = [];
  const output = [];
  for (const token of String(rawHtml ?? '').match(/<!--[\s\S]*?(?:-->|$)|<[^>]*>|[^<]+|</g) || []) {
    const tag = token.match(/^<\s*(\/?)\s*(div|span|br)\b([^<>]*?)>$/i);
    if (!tag) {
      output.push(escapeHtml(decodeEntities(token)));
      continue;
    }
    const [, closing, rawName, attributes] = tag;
    const name = rawName.toLowerCase();
    if (closing) {
      if (attributes.trim() || name === 'br') {
        output.push(escapeHtml(token));
      } else if (stack.includes(name)) {
        while (stack.length) {
          const opened = stack.pop();
          output.push(`</${opened}>`);
          if (opened === name) break;
        }
      }
      continue;
    }
    const styleAttribute = attributes.match(/(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    const style = styleAttribute ? sanitizeStyle(styleAttribute[1] ?? styleAttribute[2] ?? styleAttribute[3]) : '';
    output.push(`<${name}${style ? ` style="${escapeHtml(style)}"` : ''}>`);
    if (name !== 'br') stack.push(name);
  }
  while (stack.length) output.push(`</${stack.pop()}>`);
  return output.join('');
}

function byteTail(value: string, limit: number) {
  const buffer = Buffer.from(value);
  if (buffer.length <= limit) return value;
  let start = buffer.length - limit;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

function trimText(raw: unknown) {
  const normalized = String(raw).replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const lines = normalized ? normalized.split('\n') : [];
  const lastLines = lines.slice(-MAX_LINES).join('\n');
  const text = byteTail(lastLines, MAX_BYTES);
  return { text, lineCount: text ? text.split('\n').length : 0, truncated: lines.length > MAX_LINES || Buffer.byteLength(lastLines) > MAX_BYTES };
}

function trimHtml(raw: unknown) {
  const source = String(raw).replace(/\r\n/g, '\n').replace(/\n$/, '');
  const wrapper = /^<div\s+style\s*=\s*(["'])\s*font-family:\s*monospace\s*;\s*white-space:\s*pre\s*;?\s*\1\s*>([\s\S]*)<\/div\s*>$/i;
  const rows = (source.match(wrapper)?.[2] ?? source).split('\n');
  const limit = MAX_BYTES - Buffer.byteLength(TERMINAL_HTML_OPEN + TERMINAL_HTML_CLOSE);
  const render = (value: string) => value.split('\n').map(row => sanitizeTerminalHtml(row).replace(/[\r\n]/g, ' ')).join('\n');
  let tail = rows.slice(-MAX_LINES).join('\n');
  let truncated = rows.length > MAX_LINES || Buffer.byteLength(tail) > limit;
  tail = byteTail(tail, limit);
  let content = render(tail);
  while (Buffer.byteLength(content) > limit) {
    truncated = true;
    tail = byteTail(tail, Math.floor(Buffer.byteLength(tail) * limit / Buffer.byteLength(content) * 0.9));
    content = render(tail);
  }
  return {
    html: TERMINAL_HTML_OPEN + content + TERMINAL_HTML_CLOSE,
    text: decodeEntities(content.replace(/<[^>]*>/g, '')),
    lineCount: tail ? tail.split('\n').length : 0,
    truncated,
  };
}

function validId(value: unknown, kind: string): value is string {
  return typeof value === 'string' && new RegExp(`^(?:${kind}:)?[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`).test(value);
}

function validateTarget(data: RequestData) {
  if (!validId(data.blockId, 'block')) throw new HttpError(400, 'Invalid blockId');
  if (data.sessionId != null && data.sessionId !== '' && !validId(data.sessionId, 'session')) throw new HttpError(400, 'Invalid sessionId');
  return { blockId: data.blockId, sessionId: data.sessionId || '' };
}

function queue<Result>(concurrency: number) {
  let active = 0;
  const waiting: { job: () => Result | Promise<Result>; resolve: (result: Result) => void; reject: (reason: unknown) => void }[] = [];
  function drain() {
    while (active < concurrency && waiting.length) {
      const { job, resolve, reject } = waiting.shift()!;
      active++;
      Promise.resolve().then(job).then(resolve, reject).finally(() => { active--; drain(); });
    }
  }
  return (job: () => Result | Promise<Result>) => new Promise<Result>((resolve, reject) => { waiting.push({ job, resolve, reject }); drain(); });
}

function field<RecordType, Camel extends keyof RecordType, Snake extends keyof RecordType = never>(record: RecordType | null | undefined, camel: Camel, snake?: Snake) {
  return record?.[camel] ?? record?.[snake!];
}

function toEpochMs(value: unknown) {
  if (value == null || value === '') return 0;
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value)) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 1e12 ? num * 1000 : num;
}

function uuidv7Ms(id: unknown) {
  const match = String(id || '').match(/^(?:[a-z]+:)?([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}/i);
  if (!match) return 0;
  const ms = Number.parseInt(match[1] + match[2], 16);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function namedAgent(...labels: unknown[]) {
  for (const label of labels) {
    const match = String(label || '').match(/^(CC|Cdx|OC|Pi|DSH|Agy)\s+-\s+(.+)$/);
    if (match) return { agentType: AGENT_PREFIXES[match[1] as keyof typeof AGENT_PREFIXES], topic: match[2] };
  }
  return {};
}

function processAgent(processInfo: RexProcess) {
  const foreground = processInfo?.foreground || {};
  const tokens = [foreground.name, foreground.argv0, foreground.invoked_path, foreground.path].filter(Boolean).map(token => String(token).toLowerCase());
  const names: Record<string, string> = { claude: 'claude-code', codex: 'codex', opencode: 'opencode', pi: 'pi', dsh: 'deepseek-harness', agy: 'antigravity', antigravity: 'antigravity' };
  for (const token of tokens) {
    const basename = path.basename(token).replace(/\.exe$/, '');
    if (names[basename]) return names[basename];
    if (token.includes('/.local/share/claude/')) return 'claude-code';
    if (token.includes('deepseek harness')) return 'deepseek-harness';
  }
  return null;
}

function fallbackStatus(processInfo: RexProcess, text: string) {
  if (!processInfo.foreground && processInfo.last_exit != null) return 'exited';
  if (/waiting.{0,30}approval|approval required|allow this|approve this|would you like to|需要.{0,10}(批准|确认)/i.test(text)) return 'waiting_approval';
  if (/\b(?:fatal|error):/i.test(text)) return 'error';
  if (/thinking|working|esc to interrupt|ctrl.c to interrupt/i.test(text)) return 'busy';
  return 'idle';
}

async function defaultRegistry(): Promise<Registry> {
  try {
    return JSON.parse(await readFile(expandHome(REGISTRY_PATH), 'utf8'));
  } catch {
    return { blocks: {} };
  }
}

function commandFailure(error: CommandError) {
  if (error instanceof HttpError) return error;
  const detail = String(error.stderr || error.message || 'Command failed').trim().slice(0, 1200);
  const status = error.killed || error.code === 'ETIMEDOUT' ? 504 : error.code === 'ENOENT' ? 503 : /not found|does not exist|no such block|unknown block/i.test(detail) ? 404 : 502;
  return new HttpError(status, detail);
}

function stripJsonComments(raw: string) {
  return String(raw || '').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str) => str || '');
}

/**
 * Resolve the host UI locale for Antigravity sidecar runs without relying on
 * Chromium's OS-inherited `navigator.language`.
 */
export async function resolveAntigravityHostLocale({ env = process.env, homeDir = os.homedir() } = {}): Promise<string> {
  const nlsRaw = typeof env.VSCODE_NLS_CONFIG === 'string' ? env.VSCODE_NLS_CONFIG.trim() : '';
  if (nlsRaw) {
    try {
      const parsed = JSON.parse(nlsRaw);
      if (typeof parsed?.locale === 'string' && parsed.locale.trim()) {
        return parsed.locale.trim();
      }
    } catch {}
  }

  const appDataDir = expandHome(env.ANTIGRAVITY_APP_DATA_DIR || path.join(homeDir, '.gemini', 'antigravity'));
  const argvCandidates = [
    path.join(appDataDir, 'argv.json'),
    path.join(homeDir, '.antigravity', 'argv.json'),
    path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'argv.json'),
  ];
  for (const argvPath of argvCandidates) {
    try {
      const raw = await readFile(argvPath, 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw));
      if (typeof parsed?.locale === 'string' && parsed.locale.trim()) {
        return parsed.locale.trim();
      }
    } catch {}
  }

  const powertoolsSettingsPath = path.join(appDataDir, 'plugin_data', 'agy-powertools', 'settings.json');
  try {
    const raw = await readFile(powertoolsSettingsPath, 'utf8');
    const settings = JSON.parse(raw);
    if (
      settings &&
      settings.enabled !== false &&
      settings.localizeHostUi !== false &&
      typeof settings.language === 'string' &&
      settings.language.trim()
    ) {
      return settings.language.trim();
    }
  } catch {}

  return 'en';
}

function injectHostLocaleMeta(html: string, hostLocale: string) {
  const value = String(hostLocale || '').trim();
  if (!value || typeof html !== 'string' || /<meta\s+name=["']rex-host-locale["']/i.test(html)) {
    return html;
  }
  const escaped = value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const tag = `<meta name="rex-host-locale" content="${escaped}">`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `  ${tag}\n</head>`) : `${tag}\n${html}`;
}

export function normalizeThemePayload(raw: unknown): ThemePayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hexRe = /^#[0-9a-f]{6}$/i;
  const payload: ThemePayload = {};
  const fields = raw as Record<string, unknown>;
  if (fields.scheme === 'light' || fields.scheme === 'dark') payload.scheme = fields.scheme;
  for (const key of ['foreground', 'background', 'cursor'] as const) {
    if (typeof fields[key] === 'string' && hexRe.test(fields[key].trim())) {
      payload[key] = fields[key].trim().toLowerCase();
    }
  }
  if (Array.isArray(fields.palette) && fields.palette.length > 0) {
    const slots = new Map<number, string>();
    for (const entry of fields.palette) {
      if (typeof entry !== 'string') return null;
      const match = entry.trim().match(/^(\d{1,3})=#?([0-9a-f]{6})$/i);
      if (!match) return null;
      const idx = Number(match[1]);
      if (!Number.isInteger(idx) || idx < 0 || idx > 255 || slots.has(idx)) return null;
      slots.set(idx, `#${match[2].toLowerCase()}`);
    }
    if (slots.size) {
      payload.palette = [...slots.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([idx, hex]) => `${idx}=${hex}`);
    }
  }
  return Object.keys(payload).length ? payload : null;
}

async function persistHostThemeSnapshot(themePath: string, { host = '', conversationId = '', theme }: HostThemeEntry) {
  if (!themePath || !theme) return false;
  const resolved = expandHome(themePath);
  return runQueuedFileWrite(resolved, async () => {
    let current: ThemeCache = { version: 1, default: null, hosts: {}, conversations: {} };
    try {
      const raw = JSON.parse(await readFile(resolved, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        current = {
          version: 1,
          default: raw.default || null,
          hosts: raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts) ? raw.hosts : {},
          conversations: raw.conversations && typeof raw.conversations === 'object' && !Array.isArray(raw.conversations) ? raw.conversations : {},
        };
      }
    } catch {}

    const now = Date.now();
    const entry = { ...theme, updated_at: now };
    current.default = entry;
    const normalizedHost = normalizeHostKey(host);
    if (normalizedHost) {
      current.hosts[normalizedHost] = entry;
    }
    const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (convId) {
      current.conversations[convId] = entry;
      const convEntries = Object.entries(current.conversations);
      if (convEntries.length > 64) {
        convEntries.sort((a, b) => (Number(b[1]?.updated_at) || 0) - (Number(a[1]?.updated_at) || 0));
        current.conversations = Object.fromEntries(convEntries.slice(0, 64));
      }
    }

    const dir = path.dirname(resolved);
    await mkdir(dir, { recursive: true });
    stateTmpSeq += 1;
    const tmpPath = path.join(dir, `.host-theme.${process.pid}.${now}.${stateTmpSeq}.tmp`);
    await writeFile(tmpPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    await rename(tmpPath, resolved);
    return true;
  });
}

function normalizeHostKey(raw: unknown): KnownHostKey | '' {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().toLowerCase();
  if (key === 'antigravity' || key === 'agy') return 'antigravity';
  if (key === 'opencode') return 'opencode';
  if (key === 'dsh' || key === 'deepseek-harness' || key === 'deepseek_harness') return 'dsh';
  return '';
}

function resolveHostKey(rawHost: unknown, defaultHostKey: KnownHostKey | ''): KnownHostKey | '' {
  if (typeof rawHost === 'string') {
    const trimmed = rawHost.trim().toLowerCase();
    if (trimmed === 'default' || trimmed === 'standalone') return '';
    const explicit = normalizeHostKey(trimmed);
    if (explicit) return explicit;
  }
  return defaultHostKey;
}

function clampFontSizeDelta(value: number) {
  const rounded = Math.round(value);
  return Math.max(MIN_FONT_SIZE_DELTA, Math.min(MAX_FONT_SIZE_DELTA, rounded === 0 ? 0 : rounded));
}

function clampLineHeightDelta(value: number) {
  const rounded = Math.round(value * 100) / 100;
  const clamped = Math.max(MIN_LINE_HEIGHT_DELTA, Math.min(MAX_LINE_HEIGHT_DELTA, rounded));
  return Math.abs(clamped) < 0.001 ? 0 : clamped;
}

export function normalizeSettingsPatch(raw: unknown): UiSettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fields = raw as Record<string, unknown>;
  const patch: UiSettingsPatch = {};
  if (Object.hasOwn(fields, 'fontSizeDelta')) {
    const val = fields.fontSizeDelta;
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    patch.fontSizeDelta = clampFontSizeDelta(val);
  }
  if (Object.hasOwn(fields, 'lineHeightDelta')) {
    const val = fields.lineHeightDelta;
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    patch.lineHeightDelta = clampLineHeightDelta(val);
  }
  if (Object.hasOwn(fields, 'showExited')) {
    if (typeof fields.showExited !== 'boolean') return null;
    patch.showExited = fields.showExited;
  }
  return Object.keys(patch).length ? patch : null;
}

function sanitizeStoredSettings(raw: unknown): UiSettingsSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fields = raw as Record<string, unknown>;
  const entry: UiSettingsSnapshot = {};
  if (typeof fields.fontSizeDelta === 'number' && Number.isFinite(fields.fontSizeDelta)) {
    entry.fontSizeDelta = clampFontSizeDelta(fields.fontSizeDelta);
  }
  if (typeof fields.lineHeightDelta === 'number' && Number.isFinite(fields.lineHeightDelta)) {
    entry.lineHeightDelta = clampLineHeightDelta(fields.lineHeightDelta);
  }
  if (typeof fields.showExited === 'boolean') {
    entry.showExited = fields.showExited;
  }
  if (typeof fields.updated_at === 'number' && Number.isFinite(fields.updated_at)) {
    entry.updated_at = fields.updated_at;
  }
  return Object.keys(entry).length ? entry : null;
}

async function readSettingsCache(settingsPath: string): Promise<UiSettingsCache> {
  const empty: UiSettingsCache = { version: 1, default: null, hosts: {} };
  if (!settingsPath) return empty;
  try {
    const raw = JSON.parse(await readFile(expandHome(settingsPath), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    const hosts: Record<string, UiSettingsSnapshot> = {};
    if (raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts)) {
      for (const [k, v] of Object.entries(raw.hosts)) {
        const key = normalizeHostKey(k);
        const sanitized = sanitizeStoredSettings(v);
        if (key && sanitized) hosts[key] = sanitized;
      }
    }
    return {
      version: 1,
      default: sanitizeStoredSettings(raw.default),
      hosts,
    };
  } catch {
    return empty;
  }
}

function resolveEffectiveSettings(cache: UiSettingsCache, hostKey: KnownHostKey | ''): { settings: UiSettings; updatedAt: number } {
  const hostEntry = hostKey ? cache.hosts[hostKey] : null;
  const fallback = cache.default;
  const settings: UiSettings = {
    fontSizeDelta: hostEntry?.fontSizeDelta ?? fallback?.fontSizeDelta ?? DEFAULT_UI_SETTINGS.fontSizeDelta,
    lineHeightDelta: hostEntry?.lineHeightDelta ?? fallback?.lineHeightDelta ?? DEFAULT_UI_SETTINGS.lineHeightDelta,
    showExited: hostEntry?.showExited ?? fallback?.showExited ?? DEFAULT_UI_SETTINGS.showExited,
  };
  const updatedAt = Number(hostEntry?.updated_at ?? fallback?.updated_at ?? 0) || 0;
  return { settings, updatedAt };
}

let stateTmpSeq = 0;
const statePathQueues = new Map<string, Promise<unknown>>();

async function withFileLock<T>(resolvedPath: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.dirname(resolvedPath);
  await mkdir(dir, { recursive: true });
  const lockPath = `${resolvedPath}.lock`;
  const deadline = Date.now() + 3000;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  while (!handle) {
    try {
      handle = await open(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > 5000) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for file lock: ${path.basename(resolvedPath)}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
  }
}

async function runQueuedFileWrite<T>(resolvedPath: string, fn: () => Promise<T>): Promise<T> {
  const previous = statePathQueues.get(resolvedPath) || Promise.resolve();
  const next = previous.then(() => withFileLock(resolvedPath, fn));
  const chain = next.catch(() => undefined);
  statePathQueues.set(resolvedPath, chain);
  try {
    return await next;
  } finally {
    if (statePathQueues.get(resolvedPath) === chain) statePathQueues.delete(resolvedPath);
  }
}

async function persistUiSettingsPatch(settingsPath: string, hostKey: KnownHostKey | '', patch: UiSettingsPatch) {
  const resolved = expandHome(settingsPath);
  return runQueuedFileWrite(resolved, async () => {
    const current = await readSettingsCache(resolved);
    const now = Date.now();
    if (hostKey) {
      current.hosts[hostKey] = { ...(current.hosts[hostKey] || {}), ...patch, updated_at: now };
    } else {
      current.default = { ...(current.default || {}), ...patch, updated_at: now };
    }
    const dir = path.dirname(resolved);
    await mkdir(dir, { recursive: true });
    stateTmpSeq += 1;
    const tmpPath = path.join(dir, `.ui-settings.${process.pid}.${now}.${stateTmpSeq}.tmp`);
    await writeFile(tmpPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    await rename(tmpPath, resolved);
    return resolveEffectiveSettings(current, hostKey);
  });
}

export async function createBackend({ conversationId, getConversationId = () => conversationId ?? process.env.REX_SUPERAGENT_CONVERSATION_ID ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? process.env.OPENCODE_SESSION_ID ?? '', getHostLocale, getHostTheme, rexBin, execute = executeFile, loadRegistry = defaultRegistry, themePath, settingsPath, hostName, cacheTtl = CACHE_TTL, staleWhileRevalidate = true, rpc: injectedRpc, webDir = WEB_DIR, vendorDir, fontDir, staticAssets }: BackendOptions = {}): Promise<BoardBackend> {
  const resolvedThemePath = themePath !== undefined ? themePath : (execute === executeFile ? THEME_CACHE_PATH : null);
  const resolvedSettingsPath = settingsPath !== undefined ? settingsPath : (execute === executeFile ? SETTINGS_CACHE_PATH : null);
  const defaultHostKey = normalizeHostKey(hostName);
  let themeWriteChain: Promise<void | boolean> = Promise.resolve();
  let settingsWriteChain: Promise<unknown> = Promise.resolve();
  const saveHostTheme = (entry: HostThemeEntry) => {
    if (!resolvedThemePath || !entry?.theme) return Promise.resolve(false);
    const next = themeWriteChain.then(() => persistHostThemeSnapshot(resolvedThemePath, entry).catch(() => false));
    themeWriteChain = next.catch(() => false);
    return next;
  };
  const readSettings = async (rawHost: unknown) => {
    const hostKey = resolveHostKey(rawHost, defaultHostKey);
    const cache = resolvedSettingsPath ? await readSettingsCache(resolvedSettingsPath) : { version: 1, default: null, hosts: {} };
    const { settings, updatedAt } = resolveEffectiveSettings(cache, hostKey);
    return { ok: true, host: hostKey || 'default', settings, updatedAt, persisted: !!resolvedSettingsPath };
  };
  const writeSettings = async (rawHost: unknown, patch: UiSettingsPatch) => {
    const hostKey = resolveHostKey(rawHost, defaultHostKey);
    if (!resolvedSettingsPath) {
      return { ok: true, host: hostKey || 'default', saved: false, settings: { ...DEFAULT_UI_SETTINGS, ...patch }, updatedAt: 0, persisted: false };
    }
    const task = settingsWriteChain.then(() => persistUiSettingsPatch(resolvedSettingsPath, hostKey, patch));
    settingsWriteChain = task.catch(() => undefined);
    const { settings, updatedAt } = await task;
    return { ok: true, host: hostKey || 'default', saved: true, settings, updatedAt, persisted: true };
  };
  const binary = rexBin === undefined ? await resolveRexBin() : rexBin;
  const currentHostLocale = async () => {
    if (typeof getHostLocale !== 'function') return '';
    try {
      return String((await getHostLocale()) || '').trim();
    } catch {
      return '';
    }
  };
  const currentHostTheme = async () => {
    if (typeof getHostTheme !== 'function') return null;
    try {
      const theme = await getHostTheme();
      return theme && typeof theme === 'object' && !Array.isArray(theme) ? theme as HostThemePayload : null;
    } catch {
      return null;
    }
  };
  const enqueue = queue<ExecuteResult>(4);
  const inspections = new Map<string, { at: number; pending: boolean; promise: Promise<BlockInspection> }>();
  const firstSeen = new Map<string, number>();
  const closingBlocks = new Map<string, number>();
  let snapshot: InspectedBlock[] | null | undefined;
  let snapshotAt = 0;
  let discovering: Promise<InspectedBlock[]> | null | undefined;
  let discoverGen = 0;
  let rpcInstance = injectedRpc ?? null;
  let rpcResolved = injectedRpc !== undefined;
  let rpcRetryAfter = 0;

  async function getRpc() {
    if (rpcResolved) return rpcInstance;
    const allowDefaultSocket = !rexBin && (!process.env.REX_BIN || process.env.REX_BIN.includes('Rex Server') || path.basename(process.env.REX_BIN) === 'rex');
    if (execute !== executeFile || (!process.env.REX_UNIX_SOCKET && !allowDefaultSocket)) {
      rpcResolved = true;
      return null;
    }
    if (Date.now() < rpcRetryAfter) return null;
    const sockPath = await resolveRexSocketPath();
    if (sockPath) {
      rpcInstance = createRexRpc({ socketPath: sockPath });
      rpcResolved = true;
      return rpcInstance;
    }
    rpcRetryAfter = Date.now() + 5_000;
    return null;
  }

  async function command(file: string | null, args: string[], sessionId = '') {
    if (!binary) throw new HttpError(503, 'Rex CLI is unavailable; configure REX_BIN.');
    try {
      const result = await enqueue(() => execute(file!, args, {
        encoding: 'utf8', timeout: 15000, maxBuffer: 72 * 1024 * 1024,
        env: { ...process.env, REX_BIN: binary, ...(sessionId ? { REX_SESSION: sessionId } : {}) },
      }));
      return typeof result === 'string' ? result : result.stdout;
    } catch (error) {
      throw commandFailure(error as CommandError);
    }
  }

  async function rexJson<Result>(args: string[]): Promise<Result> {
    return JSON.parse(await command(binary, args));
  }

  async function inspect(block: DiscoveredBlock) {
    const key = `${block.sessionId}/${block.blockId}`;
    const cached = inspections.get(key);
    if (cached && (cached.pending || Date.now() - cached.at < cacheTtl)) return cached.promise;
    const entry = { at: 0, pending: true } as { at: number; pending: boolean; promise: Promise<BlockInspection> };
    entry.promise = (async (): Promise<BlockInspection> => {
      try {
        return JSON.parse(await command('python3', [SUBAGENT_CTL, 'inspect', block.blockId, '--session', block.sessionId, '--json'], block.sessionId));
      } catch {
        try {
          const scope = ['-s', block.sessionId, '-b', block.blockId];
          const processInfo = await rexJson<RexProcess>(['block', 'call', ...scope, 'process']);
          const titleInfo = await rexJson<{ title?: string }>(['block', 'call', ...scope, 'title']).catch((): { title?: string } => ({}));
          const capture = await command(binary, ['capture', ...scope, '--trim']).catch(() => '');
          return { agentType: processAgent(processInfo), cwd: processInfo.foreground?.cwd || '', title: titleInfo.title || '', status: fallbackStatus(processInfo, capture), tailPreview: trimText(capture).text.split('\n').slice(-40) };
        } catch {
          return { status: 'error' };
        }
      }
    })().finally(() => { entry.at = Date.now(); entry.pending = false; });
    inspections.set(key, entry);
    return entry.promise;
  }

  async function discover() {
    if (snapshot && Date.now() - snapshotAt < cacheTtl) return snapshot;
    if (!discovering) {
      const gen = discoverGen;
      discovering = (async () => {
        const listed = await rexJson<RexSession[] | { sessions?: RexSession[] }>(['ls', '--json']).catch(() => ({ sessions: [] }));
        const sessions = Array.isArray(listed) ? listed : listed.sessions || [];
        const found: DiscoveredBlock[] = [];
        await Promise.all(sessions.map(async session => {
          const sessionId = field(session, 'sessionId', 'session_id') || session.id;
          if (!validId(sessionId, 'session')) return;
          const [details, listedBlocks] = await Promise.all([
            rexJson<RexSession>(['session', 'inspect', sessionId, '--json']).catch(() => null),
            rexJson<{ blocks?: RexBlock[] }>(['block', 'ls', '-s', sessionId, '--json']).catch(() => null),
          ]);
          const byId = new Map<string, RexBlock>();
          for (const block of listedBlocks?.blocks || []) {
            const blockId = field(block, 'blockId', 'block_id') || block.id;
            if (validId(blockId, 'block')) byId.set(blockId, block);
          }
          const seenIds = new Set();
          for (const window of details?.windows || []) {
            const candidates = [...(window.blocks || []), ...(window.layers || []).flatMap(layer => layer.blocks || [])];
            for (const block of candidates) {
              const blockId = field(block, 'blockId', 'block_id') || block.id;
              if (!validId(blockId, 'block')) continue;
              seenIds.add(blockId);
              const meta = byId.get(blockId);
              found.push({
                ...block,
                blockId,
                sessionId,
                sessionLabel: session.label || details?.label || '',
                windowId: field(window, 'windowId', 'window_id') || window.id || '',
                windowLabel: window.label || '',
                placement: meta?.placement || block.placement || 'placed',
                owner: meta?.owner || block.owner || '',
              });
            }
          }
          for (const [blockId, block] of byId.entries()) {
            if (seenIds.has(blockId)) continue;
            found.push({
              ...block,
              blockId,
              sessionId,
              sessionLabel: session.label || details?.label || '',
              windowId: field(block, 'windowId', 'window_id') || '',
              windowLabel: '',
              placement: block.placement || 'detached',
              owner: block.owner || '',
            });
          }
        }));
        const unique = [...new Map(found.map(block => [block.blockId, block])).values()];
        const enriched = await Promise.all(unique.map(async block => ({ ...block, details: await inspect(block) })));
        const activeKeys = new Set(enriched.map(block => `${block.sessionId}/${block.blockId}`));
        for (const key of inspections.keys()) if (!activeKeys.has(key)) inspections.delete(key);
        if (gen === discoverGen) {
          snapshot = enriched;
          snapshotAt = Date.now();
        }
        return enriched;
      })().finally(() => { if (gen === discoverGen) discovering = null; });
    }
    if (snapshot && staleWhileRevalidate) return snapshot;
    return discovering;
  }

  async function board(data: RequestData): Promise<BoardPayload> {
    const scope = (data.scope || 'conv') as BoardScope;
    if (!['conv', 'managed', 'all'].includes(scope)) throw new HttpError(400, 'Invalid scope');
    const currentConversation = typeof data.conversationId === 'string' && data.conversationId ? data.conversationId : getConversationId() || '';
    const [registry, activeBlocks] = await Promise.all([Promise.resolve().then(loadRegistry).catch((): Registry => ({ blocks: {} })), discover()]);
    const records = new Map<string, RegistryRecord>();
    for (const [key, record] of Object.entries(registry?.blocks || {})) {
      if (!record || typeof record !== 'object') continue;
      const blockId = field(record, 'blockId', 'block_id') || key;
      if (validId(blockId, 'block')) records.set(blockId, record);
    }
    const live = new Map(activeBlocks.map(block => [block.blockId, block]));
    const ids = new Set([...records.keys(), ...live.keys()]);
    const supersededBlocks = new Set();
    for (const [blockId, record] of records.entries()) {
      const targetId = field(record, 'restoredTo', 'restored_to') || '';
      if (targetId && targetId !== blockId && (records.has(targetId) || live.has(targetId))) {
        supersededBlocks.add(blockId);
      }
      const sourceId = field(record, 'restoredFrom', 'restored_from') || '';
      if (sourceId && sourceId !== blockId && records.has(sourceId)) {
        supersededBlocks.add(sourceId);
      }
    }
    const discoveredAt = Date.now();
    const agents = (await Promise.all([...ids].map(async (blockId): Promise<RankedAgent | null> => {
      const block = live.get(blockId);
      if (supersededBlocks.has(blockId) && !block) return null;
      const registered = records.has(blockId);
      const record = records.get(blockId) || {};
      const details = block?.details || {};
      const label = field(details, 'label', 'block_label') || block?.label || record.label || '';
      const windowLabel = field(details, 'windowLabel', 'window_label') || block?.windowLabel || field(record, 'windowLabel', 'window_label') || '';
      const named = namedAgent(windowLabel, label, record.label);
      const agentType = field(details, 'agentType', 'agent_type') || field(block, 'agentType', 'agent_type') || field(record, 'agentType', 'agent_type') || named.agentType;
      if (!agentType) return null;
      if (!firstSeen.has(blockId)) firstSeen.set(blockId, discoveredAt);
      const doneFile = field(record, 'doneFile', 'done_file') || '';
      const doneDetected = typeof doneFile === 'string' && !!doneFile && await stat(expandHome(doneFile)).then(info => info.isFile() && info.size > 0).catch(() => false);
      const snapshotFile = field(record, 'snapshotFile', 'snapshot_file') || '';
      const snapshotAvailable = typeof snapshotFile === 'string' && !!snapshotFile && await stat(expandHome(snapshotFile)).then(info => info.isFile() && info.size > 0).catch(() => false);
      const snapshotAt = field(record, 'snapshotAt', 'snapshot_at') || 0;
      const resumeMode = field(record, 'resumeMode', 'resume_mode') || '';
      const restoredFrom = field(record, 'restoredFrom', 'restored_from') || '';
      const restoredTo = field(record, 'restoredTo', 'restored_to') || '';
      const tail = field(details, 'tailPreview', 'tail_preview') || [];
      const rawStatusHint = field(record, 'status', 'status_hint') || '';
      const rawLastAction = field(record, 'lastAction', 'last_action') || '';
      const isClosingNow = closingBlocks.has(blockId) && (discoveredAt - closingBlocks.get(blockId)! < 20_000);
      if (!isClosingNow && closingBlocks.has(blockId)) closingBlocks.delete(blockId);
      const isClosedInRegistry = record.closed === true && rawLastAction === 'close';
      const effectiveAlive = !!block && !isClosedInRegistry;
      const rawStatus = effectiveAlive ? (details.status || rawStatusHint || 'idle') : 'exited';
      const restoredAtMs = toEpochMs(field(record, 'restoredAt', 'restored_at'));
      const recentlyRestored = !!restoredFrom && (!restoredAtMs || (discoveredAt - restoredAtMs) < 30_000);
      const isWarmStarting = effectiveAlive
        && (rawStatus === 'non-agent' || rawStatus === 'unknown' || rawStatus === 'error' || !STATUSES.has(rawStatus))
        && (rawStatusHint === 'restoring' || rawStatusHint === 'restored' || rawStatusHint === 'spawned' || rawLastAction === 'restore' || recentlyRestored);
      let status;
      if (isClosingNow && effectiveAlive) {
        status = 'closing';
      } else if (isWarmStarting) {
        status = (rawStatusHint === 'restoring' || rawStatusHint === 'restored' || rawLastAction === 'restore' || recentlyRestored) ? 'restoring' : 'busy';
      } else {
        status = STATUSES.has(rawStatus) ? rawStatus : 'error';
      }
      const uuidTs = uuidv7Ms(blockId);
      const rawCreatedAt = field(record, 'createdAt', 'created_at');
      const rawUpdatedAt = field(record, 'updatedAt', 'updated_at');
      const restoredFromTs = restoredFrom ? (toEpochMs(rawCreatedAt) || uuidv7Ms(restoredFrom)) : 0;
      const sortTs = restoredFromTs || uuidTs || toEpochMs(rawCreatedAt) || toEpochMs(rawUpdatedAt) || firstSeen.get(blockId)!;
      return {
        _sortTs: sortTs,
        blockId, sessionId: block?.sessionId || field(record, 'sessionId', 'session_id') || '',
        sessionLabel: block?.sessionLabel || field(record, 'sessionLabel', 'session_label') || '',
        windowId: block?.windowId || field(record, 'windowId', 'window_id') || '', windowLabel, label,
        placement: block?.placement || field(record, 'placement') || (block?.windowId ? 'placed' : ''),
        owner: block?.owner || '',
        topic: record.topic || named.topic || '', agentType, status,
        managed: registered || !!named.agentType || details.managed === true,
        cwd: details.cwd || record.cwd || '', title: details.title || record.title || '',
        taskSummary: field(record, 'taskSummary', 'task_summary') || '', doneFile, doneDetected: !!doneDetected,
        snapshotAvailable: !!snapshotAvailable,
        ...(snapshotAt ? { snapshotAt } : {}),
        ...(resumeMode ? { resumeMode } : {}),
        ...(restoredFrom ? { restoredFrom } : {}),
        ...(restoredTo ? { restoredTo } : {}),
        conversationId: field(record, 'conversationId', 'conversation_id') || '',
        createdAt: rawCreatedAt || uuidTs || firstSeen.get(blockId)!,
        updatedAt: rawUpdatedAt || uuidTs || firstSeen.get(blockId)!, alive: effectiveAlive,
        tailPreview: trimText(Array.isArray(tail) ? tail.join('\n') : String(tail)).text.split('\n').filter(Boolean).slice(-40),
      };
    }))).filter(agent => agent !== null)
      .sort((left, right) => (right._sortTs - left._sortTs) || right.blockId.localeCompare(left.blockId))
      .map(({ _sortTs, ...agent }) => agent);
    const belongs = (agent: Agent) => !!currentConversation && agent.conversationId === currentConversation;
    const isExited = (agent: Agent) => !agent.alive || agent.status === 'exited';
    const counts = {
      conv: agents.filter(belongs).length,
      managed: agents.filter(agent => agent.managed).length,
      all: agents.filter(agent => agent.alive).length,
      activeConv: agents.filter(agent => belongs(agent) && !isExited(agent)).length,
      activeManaged: agents.filter(agent => agent.managed && !isExited(agent)).length,
    };
    const selected = agents.filter(agent => scope === 'conv' ? belongs(agent) : scope === 'managed' ? agent.managed : agent.alive);
    const hostLocale = await currentHostLocale();
    const hostTheme = await currentHostTheme();
    const homeDir = os.homedir?.() || '';
    const etag = createHash('sha256').update(JSON.stringify({ conversationId: currentConversation, scope, hostName: defaultHostKey, hostLocale, hostTheme, homeDir, counts, agents: selected })).digest('hex').slice(0, 24);
    if (data.etag === etag) return { unchanged: true, etag };
    return { unchanged: false, etag, conversationId: currentConversation, scope, ...(defaultHostKey ? { hostName: defaultHostKey } : {}), ...(hostLocale ? { hostLocale } : {}), ...(hostTheme ? { hostTheme } : {}), ...(homeDir ? { homeDir } : {}), counts, updatedAt: Date.now(), agents: selected };
  }

  async function readBlockSnapshot(blockId: string): Promise<BlockSnapshot | null> {
    const registry = await Promise.resolve().then(loadRegistry).catch((): Registry => ({ blocks: {} }));
    const record = registry?.blocks?.[blockId];
    if (!record || typeof record !== 'object') return null;
    const snapPath = field(record, 'snapshotFile', 'snapshot_file');
    if (typeof snapPath !== 'string' || !snapPath) return null;
    try {
      const parsed = JSON.parse(await readFile(expandHome(snapPath), 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  async function capture(data: RequestData): Promise<CapturePayload> {
    const { blockId, sessionId } = validateTarget(data);
    if (data.source === 'snapshot') {
      const snapshot = await readBlockSnapshot(blockId);
      if (!snapshot) throw new HttpError(404, 'Snapshot not found');
      const term = snapshot.terminal && typeof snapshot.terminal === 'object' ? snapshot.terminal : {};
      const cols = Number.isInteger(term.cols) && term.cols! > 0 ? term.cols! : 120;
      const rows = Number.isInteger(term.rows) && term.rows! > 0 ? term.rows! : 36;
      const rawVt = typeof term.vt === 'string' ? term.vt : (typeof term.text === 'string' ? term.text : '');
      const normalized = String(rawVt).replace(/\r?\n$/, '');
      const lines = normalized ? normalized.split(/\r?\n/) : [];
      const tail = lines.slice(-1200).join('\n');
      const vt = byteTail(tail, MAX_BYTES);
      return {
        blockId,
        sessionId: sessionId || snapshot.session_id || '',
        vt,
        text: typeof term.text === 'string' ? term.text : '',
        cols,
        rows,
        owner: '',
        snapshot: true,
        lineCount: vt ? vt.split('\n').length : 0,
        truncated: !!term.truncated || lines.length > 1200 || Buffer.byteLength(tail) > MAX_BYTES,
        capturedAt: Number(snapshot.captured_at) || Date.now(),
      };
    }
    const scope = sessionId ? ['-s', sessionId] : [];
    const rpc = await getRpc();
    const sizeInfo = rpc && sessionId
      ? await rpc.blockCall(sessionId, blockId, 'size').catch(() => null)
      : await rexJson<RexTerminalSize>(['block', 'call', ...scope, '-b', blockId, 'size']).catch(() => null);
    const cols = Number.isInteger(sizeInfo?.columns) && sizeInfo!.columns > 0 ? sizeInfo!.columns : 120;
    const rows = Number.isInteger(sizeInfo?.rows) && sizeInfo!.rows > 0 ? sizeInfo!.rows : 36;
    if (data.mode === 'vt') {
      let rawVt = '';
      if (rpc && sessionId) {
        rawVt = await rpc.formatVt(sessionId, blockId).catch(() => '');
      }
      if (!rawVt && execute === executeFile) {
        const formatted = await rexJson<{ content?: string }>([
          'block', 'call', ...scope, '-b', blockId, 'format',
          JSON.stringify({
            format: 'vt',
            trim: false,
            extra_cursor: true,
            extra_modes: true,
            extra_scrolling_region: true,
            extra_style: true,
            extra_palette: true,
          }),
        ]).catch(() => null);
        if (typeof formatted?.content === 'string') rawVt = formatted.content;
      }
      if (!rawVt) {
        rawVt = await command(binary, ['capture', ...scope, '-b', blockId, '--format=vt', '--trim'], sessionId);
      }
      const normalized = String(rawVt).replace(/\r?\n$/, '');
      const lines = normalized ? normalized.split(/\r?\n/) : [];
      const tail = lines.slice(-1200).join('\n');
      const vt = byteTail(tail, MAX_BYTES);
      return {
        blockId,
        sessionId,
        vt,
        cols,
        rows,
        owner: sizeInfo?.owner || '',
        lineCount: vt ? vt.split('\n').length : 0,
        truncated: lines.length > 1200 || Buffer.byteLength(tail) > MAX_BYTES,
        capturedAt: Date.now(),
      };
    }
    const rawHtml = await command(binary, ['capture', ...scope, '-b', blockId, '--format=html', '--trim'], sessionId);
    const rendered = trimHtml(rawHtml);
    const plain = await command(binary, ['capture', ...scope, '-b', blockId, '--trim'], sessionId).then(trimText, () => null);
    const text = plain?.lineCount === rendered.lineCount ? plain.text : rendered.text;
    return { blockId, sessionId, html: rendered.html, text, cols, rows, owner: sizeInfo?.owner || '', lineCount: rendered.lineCount, truncated: rendered.truncated || !!plain?.truncated, capturedAt: Date.now() };
  }

  async function stream(data: RequestData) {
    const { blockId, sessionId } = validateTarget(data);
    const rpc = await getRpc();
    if (!rpc || !sessionId) {
      return { ok: true, supported: false, blockId, sessionId };
    }
    const res = await rpc.pollStream(sessionId, blockId, { seq: data.seq, waitMs: data.waitMs } as RexStreamOptions);
    return { ...res, supported: true };
  }

  async function resize(data: RequestData) {
    const { blockId, sessionId } = validateTarget(data);
    const columns = Number(data.columns);
    const rows = Number(data.rows);
    if (!Number.isInteger(columns) || columns < 10 || columns > 500) {
      throw new HttpError(400, 'columns must be an integer between 10 and 500');
    }
    if (!Number.isInteger(rows) || rows < 4 || rows > 200) {
      throw new HttpError(400, 'rows must be an integer between 4 and 200');
    }
    const scope = sessionId ? ['-s', sessionId] : [];
    const resizeArgs: { columns: number; rows: number; cell_width_px?: number; cell_height_px?: number } = { columns, rows };
    const cellWidthPx = Number(data.cellWidthPx);
    const cellHeightPx = Number(data.cellHeightPx);
    if (Number.isInteger(cellWidthPx) && cellWidthPx >= 2 && cellWidthPx <= 64) {
      resizeArgs.cell_width_px = cellWidthPx;
    }
    if (Number.isInteger(cellHeightPx) && cellHeightPx >= 4 && cellHeightPx <= 128) {
      resizeArgs.cell_height_px = cellHeightPx;
    }
    const rpc = await getRpc();
    const sizeInfo = rpc && sessionId
      ? await rpc.blockCall(sessionId, blockId, 'size').catch(() => null)
      : await rexJson<RexTerminalSize>(['block', 'call', ...scope, '-b', blockId, 'size']).catch(() => null);
    const myClientId = rpc?.getClientId?.() || '';
    const previousOwner = sizeInfo?.owner || null;
    let effectiveOwner = previousOwner;
    let claimed = false;
    let ownSucceeded = false;

    if (rpc && sessionId && data.claim !== false && typeof rpc.call === 'function') {
      const needOwn = !previousOwner || (myClientId ? previousOwner !== myClientId : true);
      if (needOwn) {
        const sid = ensurePrefix(sessionId, 'session');
        const bid = ensurePrefix(blockId, 'block');
        const ownRes = await rpc.call('session.own_block', {
          session_id: sid,
          block_ids: [bid],
          mode: 'take',
        }, sid).catch(() => null);
        const ownedEntry = ownRes?.blocks?.find(b => b.block_id === bid) || ownRes?.blocks?.[0];
        if (ownedEntry?.owner) {
          ownSucceeded = true;
          effectiveOwner = ownedEntry.owner;
          claimed = previousOwner !== effectiveOwner;
        }
      }
    }

    const blockedByOther = !!(
      effectiveOwner
      && !ownSucceeded
      && (!rpc || !myClientId || effectiveOwner !== myClientId)
    );
    const sizeChanged = !sizeInfo
      || sizeInfo.columns !== columns
      || sizeInfo.rows !== rows
      || (Number.isInteger(cellWidthPx) && cellWidthPx >= 2 && sizeInfo.cell_width_px !== cellWidthPx)
      || (Number.isInteger(cellHeightPx) && cellHeightPx >= 4 && sizeInfo.cell_height_px !== cellHeightPx);

    if (sizeChanged || claimed || !rpc || !sessionId) {
      if (rpc && sessionId) {
        await rpc.blockCall(sessionId, blockId, 'resize', resizeArgs);
      } else {
        await command(binary, ['block', 'call', ...scope, '-b', blockId, 'resize', JSON.stringify(resizeArgs)], sessionId);
      }
      if (rpc && sessionId && typeof rpc.invalidateStream === 'function') {
        rpc.invalidateStream(sessionId, blockId);
      }
    }

    const themePayload = normalizeThemePayload(data.theme);
    let themeSaved = false;
    let themeApplied = false;
    if (themePayload) {
      themeSaved = await saveHostTheme({
        host: resolveHostKey(data.host, defaultHostKey),
        conversationId: data.conversationId || getConversationId() || '',
        theme: themePayload,
      });
    }
    if (!blockedByOther && themePayload) {
      try {
        if (rpc && sessionId) {
          await rpc.blockCall(sessionId, blockId, 'set_theme', themePayload);
        } else {
          await command(binary, ['block', 'call', ...scope, '-b', blockId, 'set_theme', JSON.stringify(themePayload)], sessionId);
        }
        themeApplied = true;
      } catch {
        themeApplied = false;
      }
    }
    return {
      ok: true,
      blockId,
      sessionId,
      columns,
      rows,
      owner: effectiveOwner,
      previousOwner,
      claimed,
      sizeChanged: !!sizeChanged,
      applied: !blockedByOther,
      ...(themePayload ? { themeSaved, themeApplied } : {}),
    };
  }

  async function theme(data: RequestData) {
    const themePayload = normalizeThemePayload(data.theme);
    if (!themePayload) throw new HttpError(400, 'theme must contain valid theme fields');
    const saved = await saveHostTheme({
      host: resolveHostKey(data.host, defaultHostKey),
      conversationId: data.conversationId || getConversationId() || '',
      theme: themePayload,
    });
    if (!data.blockId) {
      return { ok: true, saved, applied: false };
    }
    const { blockId, sessionId } = validateTarget(data);
    const scope = sessionId ? ['-s', sessionId] : [];
    const rpc = await getRpc();
    const sizeInfo = rpc && sessionId
      ? await rpc.blockCall(sessionId, blockId, 'size').catch(() => null)
      : await rexJson<RexTerminalSize>(['block', 'call', ...scope, '-b', blockId, 'size']).catch(() => null);
    const myClientId = rpc?.getClientId?.() || '';
    const owner = sizeInfo?.owner || null;
    const canApply = !!sizeInfo && (!owner || (!!rpc && !!myClientId && owner === myClientId));
    if (!canApply) {
      return { ok: true, saved, applied: false, owner, reason: sizeInfo ? 'owned_by_other' : 'unavailable' };
    }
    try {
      if (rpc && sessionId) {
        await rpc.blockCall(sessionId, blockId, 'set_theme', themePayload);
      } else {
        await command(binary, ['block', 'call', ...scope, '-b', blockId, 'set_theme', JSON.stringify(themePayload)], sessionId);
      }
      return { ok: true, saved, applied: true, owner };
    } catch (err) {
      return { ok: true, saved, applied: false, owner, error: (err as Error | null)?.message || 'set_theme failed' };
    }
  }

  async function input(data: RequestData) {
    const { blockId, sessionId } = validateTarget(data);
    if (typeof data.data !== 'string' || !data.data.length) throw new HttpError(400, 'data must be a non-empty string');
    if (Buffer.byteLength(data.data) > 64 * 1024) throw new HttpError(413, 'input data is too large');
    const rpc = await getRpc();
    let result: unknown;
    if (rpc && sessionId) {
      result = await rpc.blockCall(sessionId, blockId, 'write', { data: data.data });
    } else {
      const scope = sessionId ? ['-s', sessionId] : [];
      const output = await command(binary, ['block', 'call', ...scope, '-b', blockId, 'write', JSON.stringify({ data: data.data })], sessionId);
      try { result = JSON.parse(output); } catch { result = { raw: output.trim() }; }
    }
    snapshotAt = 0;
    inspections.delete(`${sessionId}/${blockId}`);
    return { ok: true, result };
  }

  async function action(data: RequestData) {
    const { blockId, sessionId } = validateTarget(data);
    const commands = { approve: 'approve', send: 'send', interrupt: 'stop', close: 'stop', restore: 'restore' };
    if (!Object.hasOwn(commands, data.action as PropertyKey)) throw new HttpError(400, 'Unsupported action');
    if (data.action === 'send' && (typeof data.task !== 'string' || !data.task.trim())) throw new HttpError(400, 'task must be a non-empty string');
    if (data.action === 'send' && Buffer.byteLength(data.task as string) > MAX_BYTES / 2) throw new HttpError(413, 'task is too large');
    const args = [SUBAGENT_CTL, commands[data.action as keyof typeof commands], blockId];
    if (sessionId) args.push('--session', sessionId);
    if (data.action === 'send') args.push(`--task=${data.task}`);
    if (data.action === 'close') args.push('--close');
    args.push('--json');
    if (data.action === 'close') {
      closingBlocks.set(blockId, Date.now());
    }
    let output;
    try {
      output = await command('python3', args, sessionId);
    } catch (err) {
      if (data.action === 'close') closingBlocks.delete(blockId);
      throw err;
    }
    let result: { ok?: boolean; errors?: unknown[]; error?: string } | string | null;
    try { result = JSON.parse(output); } catch { result = output.trim(); }
    const actionResult = result as Exclude<typeof result, string>;
    if (actionResult?.ok === false || (Array.isArray(actionResult?.errors) && actionResult.errors.length)) {
      if (data.action === 'close') closingBlocks.delete(blockId);
      throw new HttpError(502, actionResult.error || JSON.stringify(actionResult.errors));
    }
    discoverGen += 1;
    discovering = null;
    snapshot = null;
    snapshotAt = 0;
    inspections.clear();
    if (data.action === 'close') {
      closingBlocks.delete(blockId);
      if (rpcInstance && sessionId && typeof rpcInstance.invalidateStream === 'function') {
        rpcInstance.invalidateStream(sessionId, blockId);
      }
    }
    return { ok: true, action: data.action, result };
  }

  const resolveAssetDir = () => {
    if (vendorDir) return vendorDir;
    if (webDir !== WEB_DIR) {
      const candidate = path.join(webDir, 'vendor');
      if (GHOSTTY_FILES.every(file => existsSync(path.join(candidate, file)))) return candidate;
    }
    return resolveGhosttyDir();
  };

  const routes: Record<string, AssetRoute> = {
    '/': [webDir, 'index.html', 'text/html; charset=utf-8'],
    '/full': [webDir, 'index.html', 'text/html; charset=utf-8'],
    '/styles.css': [webDir, 'styles.css', 'text/css; charset=utf-8'],
    '/app.js': [webDir, 'app.js', 'application/javascript; charset=utf-8'],
    '/vendor/ghostty-web.umd.cjs': [resolveAssetDir, 'ghostty-web.umd.cjs', 'application/javascript; charset=utf-8'],
    '/vendor/ghostty-vt.wasm': [resolveAssetDir, 'ghostty-vt.wasm', 'application/wasm'],
  };

  const resolveFontDir = () => {
    const dir = typeof fontDir === 'function' ? fontDir() : fontDir;
    return dir && existsSync(dir) ? dir : null;
  };

  const hostFontRoutes: Record<string, string> = {
    '/fonts/InterVariable.ttf': 'font/ttf',
    '/fonts/OpenMono-Regular.ttf': 'font/ttf',
    '/fonts/OpenMono-Bold.ttf': 'font/ttf',
    '/fonts/OpenMono-Italic.ttf': 'font/ttf',
  };

  let cachedFontCss: { dir: string; css: string } | null = null;
  function hostFontCss(): string {
    const dir = resolveFontDir();
    if (!dir) return '';
    if (cachedFontCss?.dir === dir) return cachedFontCss.css;
    const has = (file: string) => existsSync(path.join(dir, file));
    const face = (family: string, file: string, descriptors: string) =>
      has(file)
        ? `@font-face { font-family: "${family}"; src: url("/fonts/${file}") format("truetype"); ${descriptors}; font-display: block; }`
        : '';
    const css = [
      face('Inter', 'InterVariable.ttf', 'font-weight: 100 900; font-style: normal'),
      face('OpenMono', 'OpenMono-Regular.ttf', 'font-weight: 400; font-style: normal'),
      face('OpenMono', 'OpenMono-Bold.ttf', 'font-weight: 700; font-style: normal'),
      face('OpenMono', 'OpenMono-Italic.ttf', 'font-weight: 400; font-style: italic'),
    ]
      .filter(Boolean)
      .join('\n');
    cachedFontCss = { dir, css };
    return css;
  }

  function readInMemoryAsset(pathname: string, filename: string) {
    if (!staticAssets) return undefined;
    const lookup = (key: string) => (staticAssets instanceof Map ? staticAssets.get(key) : Object.hasOwn(staticAssets, key) ? staticAssets[key] : undefined);
    const asset = lookup(pathname) ?? lookup(`/${filename}`) ?? lookup(filename);
    if (asset === undefined || asset === null) return undefined;
    if (typeof asset === 'string' || Buffer.isBuffer(asset) || asset instanceof Uint8Array) {
      return Buffer.isBuffer(asset) ? asset : asset instanceof Uint8Array ? Buffer.from(asset) : asset;
    }
    if (typeof asset === 'object' && asset.body !== undefined) {
      return asset;
    }
    return undefined;
  }

  async function handle(method: string, pathname: string, data: RequestData = {}, headers: IncomingHttpHeaders = {}): Promise<BackendHandleResponse> {
    let response: Omit<BackendHandleResponse, 'headers'> & { headers?: Record<string, string> };
    try {
      if (method === 'GET' && pathname === '/preload.js') {
        response = { status: 200, contentType: 'application/javascript; charset=utf-8', body: '' };
      } else if (method === 'GET' && Object.hasOwn(hostFontRoutes, pathname)) {
        const dir = resolveFontDir();
        if (!dir) throw new HttpError(404, 'Not Found');
        try {
          const filename = pathname.slice('/fonts/'.length);
          response = { status: 200, contentType: hostFontRoutes[pathname], body: await readFile(path.join(dir, filename)) };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Not Found');
          throw error;
        }
      } else if (Object.hasOwn(routes, pathname)) {
        if (method !== 'GET') throw new HttpError(405, 'Method Not Allowed');
        const [baseDir, filename, contentType] = routes[pathname];
        const inMemory = readInMemoryAsset(pathname, filename);
        if (inMemory !== undefined) {
          const body = typeof inMemory === 'object' && !Buffer.isBuffer(inMemory) ? inMemory.body : inMemory;
          const resolvedType = (typeof inMemory === 'object' && !Buffer.isBuffer(inMemory) && inMemory.contentType) || contentType;
          response = { status: 200, contentType: resolvedType, body };
        } else {
          try {
            const encoding = contentType === 'application/wasm' ? null : 'utf8';
            const directory = typeof baseDir === 'function' ? baseDir() : baseDir;
            response = { status: 200, contentType, body: await readFile(path.join(directory, filename), encoding) };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            response = filename === 'index.html'
              ? { status: 200, contentType, body: '<!doctype html><html><head><meta charset="utf-8"><title>Rex Subagents</title></head><body><h1>Rex Subagents</h1><p>The board UI is not installed yet. The backend is ready at /api/health.</p></body></html>' }
              : { status: 404, contentType: 'text/plain; charset=utf-8', body: 'Static resource is not installed yet.' };
          }
        }
        if (filename === 'styles.css' && typeof response.body === 'string') {
          const fontCss = hostFontCss();
          if (fontCss) response = { ...response, body: `${fontCss}\n${response.body}` };
        }
        if (filename === 'index.html' && typeof response.body === 'string') {
          const hostLocale = await currentHostLocale();
          if (hostLocale) {
            response = { ...response, body: injectHostLocaleMeta(response.body, hostLocale) };
          }
        }
      } else {
        const apiPaths = ['/api/health', '/api/board', '/api/capture', '/api/stream', '/api/action', '/api/input', '/api/resize', '/api/theme', '/api/settings'];
        if (!apiPaths.includes(pathname)) throw new HttpError(404, 'Not Found');
        const allowedMethods = pathname === '/api/settings'
          ? ['GET', 'POST']
          : ['/api/action', '/api/input', '/api/resize', '/api/theme'].includes(pathname) ? ['POST'] : ['GET'];
        if (!allowedMethods.includes(method)) throw new HttpError(405, 'Method Not Allowed');
        let result;
        if (pathname === '/api/health') result = { ok: true, version: BOARD_VERSION, rexAvailable: !!binary, conversationId: getConversationId() || '' };
        if (pathname === '/api/board') result = await board(data);
        if (pathname === '/api/capture') result = await capture(data);
        if (pathname === '/api/stream') result = await stream(data);
        if (pathname === '/api/action') result = await action(data);
        if (pathname === '/api/input') result = await input(data);
        if (pathname === '/api/resize') result = await resize(data);
        if (pathname === '/api/theme') result = await theme(data);
        if (pathname === '/api/settings') {
          if (method === 'GET') {
            result = await readSettings(data.host);
          } else {
            const rawPatch = data.settings !== undefined ? data.settings : data;
            const patch = normalizeSettingsPatch(rawPatch);
            if (!patch) throw new HttpError(400, 'settings must contain valid preference fields');
            result = await writeSettings(data.host, patch);
          }
        }
        const etag = (result as { etag?: string }).etag;
        const etagHeader: Record<string, string> = etag ? { ETag: `"${etag}"` } : {};
        const conditional = headers['if-none-match'];
        const matches = conditional && etag && conditional.split(',').some(value => ['*', `"${etag}"`, `W/"${etag}"`].includes(value.trim()));
        response = { status: matches ? 304 : 200, contentType: 'application/json; charset=utf-8', body: matches ? '' : JSON.stringify(result), headers: etagHeader };
      }
    } catch (error) {
      response = { status: (error as CommandError).status || 500, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: false, error: (error as Error).message || 'Internal server error' }) };
    }
    return { ...response, headers: { ...SECURITY_HEADERS, ...response.headers } };
  }

  return {
    handle,
    close() {
      rpcInstance?.close?.();
    },
  };
}

async function readJsonBody(request: IncomingMessage): Promise<RequestData> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new HttpError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'JSON body must be an object');
  return body;
}

export async function startStandaloneServer({ port = 0, backend, ...options }: StandaloneServerOptions = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new HttpError(400, 'Invalid standalone port');
  const service = backend || await createBackend(options);
  const server = createServer(async (request, response) => {
    let result: BackendHandleResponse;
    try {
      const url = new URL(request.url!, 'http://127.0.0.1');
      const data = { ...Object.fromEntries(url.searchParams), ...(request.method === 'POST' ? await readJsonBody(request) : {}) };
      result = await service.handle(request.method!, url.pathname, data, request.headers);
    } catch (error) {
      result = { status: (error as CommandError).status || 500, contentType: 'application/json; charset=utf-8', headers: SECURITY_HEADERS, body: JSON.stringify({ ok: false, error: (error as Error).message }) };
    }
    response.writeHead(result.status, { 'Content-Type': result.contentType, ...result.headers });
    response.end(result.body);
  });
  server.requestTimeout = 30000;
  if (!backend) server.once('close', () => service.close?.());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return server;
}

export { STATIC_ASSETS };

async function main() {
  const standalone = process.argv.slice(2).find(argument => argument.startsWith('--standalone-port='));
  let server: { closeIdleConnections?: () => void };
  let close: () => Promise<unknown>;
  if (standalone) {
    const value = standalone.slice('--standalone-port='.length);
    if (!/^\d+$/.test(value)) throw new HttpError(400, 'Invalid standalone port');
    const standaloneServer = await startStandaloneServer({ port: Number(value) });
    server = standaloneServer;
    close = () => new Promise(resolve => standaloneServer.close(resolve));
    console.log(`[rex-board] listening on http://127.0.0.1:${(standaloneServer.address() as import('node:net').AddressInfo).port}`);
  } else if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    const app = new SidecarApp();
    const backend = await createBackend({
      getConversationId: () => app.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
      getHostLocale: resolveAntigravityHostLocale,
      hostName: 'antigravity',
    });
    const adapter = async (method: string, pathname: string, data: RequestData) => {
      const result = await backend.handle(method, pathname, data);
      return new Response(result.body, { contentType: result.contentType, status: result.status, headers: result.headers });
    };
    for (const pathname of ['/', '/full']) app.page(pathname, () => adapter('GET', pathname, {}));
    for (const pathname of Object.keys(STATIC_ASSETS)) app.api(pathname, () => adapter('GET', pathname, {}), 'GET');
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

if (!isBrowserSandbox && MODULE_URL && typeof process !== 'undefined' && process.argv?.[1] && path.resolve(process.argv[1]) === fileURLToPath(MODULE_URL)) {
  void main().catch(error => { console.error(`[rex-board] ${error.message}`); process.exitCode = 1; });
}
