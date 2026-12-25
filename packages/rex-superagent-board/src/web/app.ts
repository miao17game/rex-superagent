import type { Ghostty as GhosttyEngine, ITerminalOptions, Terminal as GhosttyTerminal } from 'ghostty-web';
import type { Agent, BoardCounts, BoardPayload, BoardScope, CapturePayload, HostThemePayload, UiSettings } from '../board_types.js';

type Locale = 'en' | 'zh';

interface HostContext {
  host?: string;
  locale?: string;
  conversationId?: string;
  blockId?: string;
  scope?: string;
}

interface FontMetrics {
  width: number;
  height: number;
  baseline: number;
}

type BoardTerminal = Omit<GhosttyTerminal, 'element' | 'renderer' | 'wasmTerm'> & {
  element: HTMLElement;
  textarea?: HTMLTextAreaElement;
  renderer: Pick<NonNullable<GhosttyTerminal['renderer']>, 'getCanvas' | 'getMetrics' | 'remeasureFont'> & { measureFont: () => FontMetrics };
  wasmTerm: NonNullable<GhosttyTerminal['wasmTerm']>;
  handleFontChange(): void;
  smoothScrollTo(offset: number): void;
};

interface BoardSidecar {
  conversationId?: string;
  locale?: string;
  language?: string;
  fetch?: (path: string, options?: RequestInit) => Promise<Response>;
}

declare global {
  interface Window {
    GhosttyWeb?: {
      Ghostty?: typeof GhosttyEngine;
      Terminal?: new (options: Omit<ITerminalOptions, 'ghostty'> & { ghostty: GhosttyEngine | null }) => BoardTerminal;
    };
    sidecar?: BoardSidecar;
    __REX_BOARD_TOKEN__?: string;
    __rexApplyHostContext?: (hostPayload?: HostContext | null, themePayload?: HostThemePayload | null) => void;
  }
}

type HostMessage = { type: 'theme-change'; payload?: HostThemePayload } | { type: 'rex-host-context'; payload?: HostContext };

type StreamResult = { supported: false } | {
  supported: true;
  seq: number;
  owner: string;
  cols: number;
  reset: boolean;
  chunk?: string | null;
  closed: boolean;
  exitCode: number | null;
};

interface ResizeResult {
  applied?: boolean;
  themeApplied?: boolean;
  themeSaved?: boolean;
  owner?: string | null;
  claimed?: boolean;
  sizeChanged?: boolean;
}

interface BoardState {
  locale: Locale;
  hostLocale: string;
  scope: BoardScope;
  userLockedScope: boolean;
  autoManagedFallback: boolean;
  pendingFocusBlockId: string;
  focusFallbackTried: boolean;
  etag: string;
  agents: Agent[];
  counts: BoardCounts;
  selectedId: string;
  selected: Agent | null;
  selectedStale: boolean;
  follow: boolean;
  boardVersion: number;
  boardInFlight: boolean;
  pendingForce: boolean;
  captureInFlight: boolean;
  streamMode: boolean;
  streamSeq: number;
  streamGen: number;
  streamAbort: AbortController | null;
  lastVt: string;
  lastCols: number;
  lastSourceCols: number;
  lastOwner: string;
  lastResizeKey: string;
  resizeTimer: number;
  resizeGen: number;
  themeTimer: number;
  themeGen: number;
  lastHostThemeKey: string;
  lastBlockThemeKey: string;
  hostScheme: '' | 'light' | 'dark';
  hostThemeManaged: boolean;
  hostName: string;
  homeDir: string;
  reenterAt: number;
  reenterPromise: Promise<void> | null;
  hostCollapsed: boolean;
  lastCapture: CapturePayload | null;
  captureLineCount: number;
  captureTruncated: boolean;
  captureAt: number;
  lastOk: number;
  lastError: string;
  loaded: boolean;
  cardNodes: Map<string, HTMLDivElement>;
  cardSig: string | null;
  closingIds: Set<string>;
  restoringIds: Set<string>;
  toastTimer: number;
  term: BoardTerminal | null;
  fontSizeDelta: number;
  lineHeightDelta: number;
  showExited: boolean;
  settingsVersion: number;
  settingsLoaded: boolean;
  settingsHostKey: string;
  settingsSaveTimer: number;
  settingsPendingPatch: Partial<UiSettings>;
  settingsOpen: boolean;
  termWriting: boolean;
  termThemeSig: string;
  termMetricsSig: string;
  streamUpdatedAt: number;
  pendingPaint: CapturePayload | null;
  pendingInput: string;
  inputInFlight: boolean;
  hoverTimer: number;
  pendingHover: string;
  lastHoverSent: string;
  wheelAcc: number;
  burstTimers: number[];
}

(() => {
'use strict';

const { Ghostty, Terminal } = window.GhosttyWeb || {};

/*
 * Rex Subagents — simplified interactive terminal board for rex_board sidecar.
 *
 * Endpoints:
 *   GET  /api/board?scope=conv|managed|all&etag=...&conversationId=...
 *   GET  /api/capture?mode=vt&blockId=...&sessionId=...
 *   POST /api/input   { blockId, sessionId, data }
 */

const POLL_MS = 1500;
const HIDDEN_POLL_MS = 15000;
const CAPTURE_MS = 850;
const STALE_AFTER_MS = 6000;
const MIN_FONT_SIZE = 6;
const MAX_FONT_SIZE = 72;
const FONT_SIZE_DELTA_KEY = 'rex_board_font_size_delta';
const LINE_HEIGHT_DELTA_KEY = 'rex_board_line_height_delta';
const SHOW_EXITED_KEY = 'rex_board_show_exited';
const LINE_HEIGHT_STEP = 0.1;
const MIN_LINE_HEIGHT = 0.8;
const MAX_LINE_HEIGHT = 3.0;
const ANTIGRAVITY_TERMINAL_FONT_SIZE = 13;
const FONT_SIZE_TOKENS = ['--terminal-font-size', '--vscode-terminal-font-size', '--editor-font-size', '--vscode-editor-font-size', '--font-size'];
const LINE_HEIGHT_TOKENS = ['--terminal-line-height', '--vscode-terminal-line-height', '--editor-line-height', '--vscode-editor-line-height', '--line-height'];
const AGENT_ICON_ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  claudecode: 'claude-code',
  codex: 'codex',
  opencode: 'opencode',
  pi: 'pi',
  dsh: 'deepseek-harness',
  deepseek: 'deepseek-harness',
  'deepseek-harness': 'deepseek-harness',
  deepseek_harness: 'deepseek-harness',
  agy: 'antigravity',
  antigravity: 'antigravity',
};
const AGENT_ICON_SVGS = {
  'claude-code':
    '<svg class="agent-svg" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path fill="#D97757" fill-rule="nonzero" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"></path>'
    + '</svg>',
  codex:
    '<svg class="agent-svg" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path fill="currentColor" fill-rule="evenodd" d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"></path>'
    + '</svg>',
  opencode:
    '<svg class="agent-svg" viewBox="0 0 256 321" aria-hidden="true">'
    + '<path fill="currentColor" opacity="0.35" d="M191.985 256.287H63.983V128.144h128.002z"></path>'
    + '<path fill="currentColor" fill-rule="evenodd" d="M192.001 64.072H63.999v192.214h128.002zM256 320.357H0V0h256z"></path>'
    + '</svg>',
  pi:
    '<svg class="agent-svg" viewBox="150 150 500 500" aria-hidden="true">'
    + '<path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"></path>'
    + '<path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"></path>'
    + '<path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z"></path>'
    + '</svg>',
  antigravity:
    '<svg class="agent-svg" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path fill="#3186FF" d="M12.006 3.02q1.736-.02 2.682 1.303q.945 1.323 1.648 2.985q.612 1.46 1.212 3.288q.6 1.829 1.256 3.683q.65 1.779 1.387 3.342q.736 1.564 1.703 2.643q.123.148.118.323t-.13.284q-.142.129-.31.135t-.31-.117q-1.745-1.627-2.933-3.434q-1.189-1.807-2.296-3.02q-.85-.95-1.823-1.51q-.972-.56-2.204-.54q-1.233-.02-2.205.54t-1.822 1.51q-1.108 1.213-2.296 3.02T2.75 20.889q-.14.123-.31.117t-.311-.135q-.123-.11-.129-.284t.117-.323q.967-1.06 1.704-2.633t1.387-3.352q.655-1.854 1.255-3.683t1.212-3.288q.704-1.662 1.649-2.985t2.682-1.304"></path>'
    + '</svg>',
  'deepseek-harness':
    '<svg class="agent-svg" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path fill="#4D6BFE" d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"></path>'
    + '</svg>',
};

function resolveAgentIcon(agentType: unknown) {
  const raw = String(agentType || '').trim();
  if (!raw) return null;
  const key = AGENT_ICON_ALIASES[raw.toLowerCase() as keyof typeof AGENT_ICON_ALIASES] as keyof typeof AGENT_ICON_SVGS | undefined;
  if (!key || !AGENT_ICON_SVGS[key]) return null;
  return { key, label: raw, svg: AGENT_ICON_SVGS[key] };
}

function buildAgentIcon(agentType: string, variant = 'card') {
  const meta = resolveAgentIcon(agentType);
  if (!meta) return null;
  const el = document.createElement('span');
  el.className = `agent-icon agent-icon-${variant} agent-type-${meta.key}`;
  el.innerHTML = meta.svg;
  if (variant === 'card') {
    el.title = meta.label;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', meta.label);
  } else {
    el.setAttribute('aria-hidden', 'true');
  }
  return el;
}
let ghostty: GhosttyEngine | null = null;
let ghosttyPromise: Promise<GhosttyEngine> | null = null;

async function ensureGhostty() {
  if (ghostty) return ghostty;
  if (!ghosttyPromise) {
    ghosttyPromise = (async () => {
      if (!Ghostty || typeof Terminal !== 'function') {
        throw new Error(t('ghosttyNotLoaded'));
      }
      try {
        const res = await apiFetch('/vendor/ghostty-vt.wasm', { method: 'GET' });
        if (res.ok) {
          const bytes = await res.arrayBuffer();
          if (bytes.byteLength > 0) {
            const mod = await WebAssembly.compile(bytes);
            let instance: WebAssembly.Instance;
            instance = await WebAssembly.instantiate(mod, {
              env: {
                log: (ptr: number, len: number) => {
                  const buf = new Uint8Array((instance.exports.memory as WebAssembly.Memory).buffer, ptr, len);
                  console.log('[ghostty-vt]', new TextDecoder().decode(buf));
                },
              },
            });
            ghostty = new Ghostty(instance);
            return ghostty;
          }
        }
      } catch {}
      ghostty = await Ghostty.load();
      return ghostty;
    })().catch((err) => {
      ghosttyPromise = null;
      throw err;
    });
  }
  return ghosttyPromise;
}

function loadDelta(key: string, precision = 0) {
  try {
    const raw = window.localStorage?.getItem(key);
    if (raw === null || raw === '') return 0;
    const val = Number(raw);
    if (!Number.isFinite(val)) return 0;
    const factor = 10 ** precision;
    return Math.round(val * factor) / factor;
  } catch {
    return 0;
  }
}

function saveDelta(key: string, delta: number) {
  try {
    if (!delta) window.localStorage?.removeItem(key);
    else window.localStorage?.setItem(key, String(delta));
  } catch {}
}

function loadBool(key: string, fallback = false) {
  try {
    const raw = window.localStorage?.getItem(key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function saveBool(key: string, value: boolean) {
  try {
    if (!value) window.localStorage?.removeItem(key);
    else window.localStorage?.setItem(key, '1');
  } catch {}
}

const API = {
  board: '/api/board',
  capture: '/api/capture',
  stream: '/api/stream',
  action: '/api/action',
  input: '/api/input',
  resize: '/api/resize',
  theme: '/api/theme',
  settings: '/api/settings',
} as const;

const BOARD_TOKEN = (() => {
  try {
    if (typeof window.__REX_BOARD_TOKEN__ === 'string' && window.__REX_BOARD_TOKEN__) return window.__REX_BOARD_TOKEN__;
    return new URLSearchParams(location.search).get('rexToken') || '';
  } catch {
    return '';
  }
})();

type InputId = 'autoscroll' | 'show-exited';
type ButtonId = 'restore-btn' | 'settings-reset-all' | 'font-dec' | 'font-inc' | 'font-reset' | 'line-dec' | 'line-inc' | 'line-reset';
type BoardElement<Id> = Id extends InputId ? HTMLInputElement : Id extends ButtonId ? HTMLButtonElement : HTMLElement;
const $ = <Id extends string>(id: Id) => document.getElementById(id) as BoardElement<Id>;
const params = new URLSearchParams(location.search);
let dynamicConversationId = '';
let backendConversationId = '';
const getConversationId = () => dynamicConversationId || window.sidecar?.conversationId || params.get('conversationId') || backendConversationId || '';

const I18N = {
  en: {
    scopeAria: 'Task scope',
    scopeConv: 'Conversation',
    scopeManaged: 'Managed',
    scopeAll: 'All',
    refresh: 'Refresh',
    settings: 'Settings',
    settingsTitle: 'Terminal Settings',
    resetAll: 'Reset',
    fontSizeLabel: 'Font Size',
    fontAdjustAria: 'Adjust font size offset',
    fontDec: 'Decrease font size',
    fontResetTitle: 'Reset font size offset',
    fontInc: 'Increase font size',
    lineHeightLabel: 'Line Height',
    lineAdjustAria: 'Adjust line height offset',
    lineDec: 'Decrease line height',
    lineResetTitle: 'Reset line height offset',
    lineInc: 'Increase line height',
    settingsFoot: 'Applies +/- offsets relative to the host app without overwriting host defaults.',
    sidebarAria: 'Task list',
    tasksHeading: 'Tasks',
    exitedToggleTitle: 'Toggle exited tasks visibility',
    emptyConvTitle: 'No subagents in this conversation yet',
    emptyConvBody: 'Dispatch a subagent with rex-superagent to monitor and interact with it here.',
    viewManaged: 'View Managed',
    viewAll: 'View All',
    retry: 'Retry',
    cardsAria: 'Subagent tasks',
    detailAria: 'Terminal view',
    autoscrollLabel: 'Auto Scroll',
    autoscrollTitle: 'Follow latest output',
    termHostAria: 'Interactive terminal',
    toBottom: 'Scroll to bottom',
    ghosttyNotLoaded: 'ghostty-web failed to load',
    requestTimeout: 'Request timed out',
    justNow: 'just now',
    minutesAgo: (n: number) => `${n}m ago`,
    hoursAgo: (n: number) => `${n}h ago`,
    daysAgo: (n: number) => `${n}d ago`,
    clipboardFailed: 'Failed to copy to clipboard',
    defaultVal: 'Default',
    appCurrentMeta: (base: string, cur: string) => `App ${base} · Current ${cur}`,
    appCurrentLineMeta: (base: string, cur: string, px: number) => `App ${base} · Current ${cur} (${px}px)`,
    inputFailed: (msg: string) => `Failed to send input: ${msg}`,
    settingsSaveFailed: (msg: string) => (msg ? `Failed to save settings: ${msg}` : 'Failed to save settings'),
    terminalExited: 'This terminal has exited',
    desktopCols: (cols: number, src: number) => `${cols}c (Desktop ${src}c)`,
    liveWord: 'Live',
    linesCount: (n: number) => `${n} lines`,
    noOutputYet: 'No terminal output yet',
    livePaused: 'Paused',
    liveReconnecting: 'Reconnecting',
    liveHiddenTitle: 'Page hidden; polling slowed',
    liveErrorTitle: (err: string) => (err ? `Connection issue: ${err}` : 'Connection issue'),
    liveAutoTitle: 'Auto-refreshing',
    listCount: (n: number) => `${n}`,
    exitedLabel: (n: number) => (n > 0 ? `Exited (${n})` : 'Exited'),
    doneWrittenTitle: 'done file written',
    closeSubagentTitle: 'Close subagent',
    closeSubagentAria: (label: string) => `Close subagent ${label}`,
    closedSubagentToast: (label: string) => `Closed ${label}`,
    closeSubagentFailed: (msg: string) => `Failed to close subagent: ${msg}`,
    restoreSubagent: 'Restore',
    restoringSubagent: 'Restoring…',
    restoreSubagentTitle: 'Restore subagent from saved snapshot',
    restoreSubagentAria: (label: string) => `Restore subagent ${label}`,
    restoredSubagentToast: (label: string) => `Restored ${label}`,
    restoreSubagentFailed: (msg: string) => `Failed to restore subagent: ${msg}`,
    exitedSnapshotReady: 'This subagent has exited. Restore it to resume the session.',
    hintRestoring: 'Restoring session…',
    hintClosing: 'Closing subagent…',
    snapshotWord: 'Snapshot',
    requestFailed: (err: string) => `Request failed: ${err}`,
    confirmSidecarRunning: 'Please verify the sidecar is running.',
    noActiveTasks: 'No active tasks',
    hiddenExitedBody: (n: number) => `${n} exited ${n === 1 ? 'task is' : 'tasks are'} hidden by default.`,
    showExitedBtn: (n: number) => `Show exited (${n})`,
    noMatchingSubagents: 'No matching subagents',
    noMatchingManagedBody: 'Managed scope only includes registered blocks or labels matching "<Prefix> - <Topic>".',
    noMatchingAllBody: 'No active blocks running an agent were found.',
    waitingTerminalOutput: 'Waiting for terminal output…',
    terminalLoadFailed: (msg: string) => `Terminal engine failed to load: ${msg}`,
    sidecarOfflineTitle: 'Unable to connect to sidecar',
    detailHiddenExitedBody: (n: number) => `${n} exited ${n === 1 ? 'task is' : 'tasks are'} hidden. Toggle "Exited" to inspect them.`,
    noAvailableTasks: 'No available tasks',
    noAvailableTasksBody: 'Switch scopes above or dispatch a subagent with rex-superagent to interact here.',
    selectTaskTitle: 'Select a task',
    selectTaskBody: 'Select a card to inspect and interact with its Rex terminal.',
    badgeOffline: (label: string) => `${label} · Offline`,
    hintApproval: 'Approval prompt detected — interact directly in the terminal below',
    hintExited: 'Process exited',
    exitedNoOutput: 'Process exited (no captured output)',
    exitedWithCode: (code: number) => `Exited (code ${code})`,
    retryingConnection: (msg: string) => `Retrying: ${msg}`,
    captureFailed: (msg: string) => `Capture failed: ${msg}`,
    status: {
      busy: 'Running',
      restoring: 'Restoring',
      closing: 'Closing',
      waiting_approval: 'Needs Approval',
      idle: 'Idle',
      exited: 'Exited',
      error: 'Error',
      unknown: 'Unknown',
      'non-agent': 'Non-agent',
    },
  },
  zh: {
    scopeAria: '任务范围',
    scopeConv: '当前对话',
    scopeManaged: '受控',
    scopeAll: '全部',
    refresh: '刷新',
    settings: '设置',
    settingsTitle: '终端设置',
    resetAll: '恢复默认',
    fontSizeLabel: '字号',
    fontAdjustAria: '调整字号偏移',
    fontDec: '减小字号',
    fontResetTitle: '恢复字号默认偏移',
    fontInc: '增大字号',
    lineHeightLabel: '行高',
    lineAdjustAria: '调整行高偏移',
    lineDec: '减小行高',
    lineResetTitle: '恢复行高默认偏移',
    lineInc: '增大行高',
    settingsFoot: '基于宿主应用当前值进行 +/- 偏移，不直接覆盖宿主默认配置。',
    sidebarAria: '任务列表',
    tasksHeading: '任务',
    exitedToggleTitle: '切换是否显示已退出的任务',
    emptyConvTitle: '当前对话还没有子任务',
    emptyConvBody: '用 rex-superagent 派发子代理后，这里会直接显示可交互终端。',
    viewManaged: '查看受控',
    viewAll: '查看全部',
    retry: '重试',
    cardsAria: '子代理任务',
    detailAria: '终端视图',
    autoscrollLabel: '自动跟随',
    autoscrollTitle: '跟随最新输出',
    termHostAria: '交互式终端',
    toBottom: '回到底部',
    ghosttyNotLoaded: 'ghostty-web 未加载',
    requestTimeout: '请求超时',
    justNow: '刚刚',
    minutesAgo: (n: number) => `${n} 分钟前`,
    hoursAgo: (n: number) => `${n} 小时前`,
    daysAgo: (n: number) => `${n} 天前`,
    clipboardFailed: '无法写入剪贴板',
    defaultVal: '默认',
    appCurrentMeta: (base: string, cur: string) => `App ${base} · 当前 ${cur}`,
    appCurrentLineMeta: (base: string, cur: string, px: number) => `App ${base} · 当前 ${cur} (${px}px)`,
    inputFailed: (msg: string) => `输入发送失败：${msg}`,
    settingsSaveFailed: (msg: string) => (msg ? `保存设置失败：${msg}` : '保存设置失败'),
    terminalExited: '该终端已退出',
    desktopCols: (cols: number, src: number) => `${cols}c (桌面 ${src}c)`,
    liveWord: '实时',
    linesCount: (n: number) => `${n} 行`,
    noOutputYet: '终端暂无输出',
    livePaused: '暂停',
    liveReconnecting: '重连中',
    liveHiddenTitle: '页面不可见，刷新已降频',
    liveErrorTitle: (err: string) => (err ? `连接异常：${err}` : '连接异常'),
    liveAutoTitle: '自动刷新中',
    listCount: (n: number) => `${n} 个`,
    exitedLabel: (n: number) => (n > 0 ? `已退出 (${n})` : '已退出'),
    doneWrittenTitle: 'done 文件已写入',
    closeSubagentTitle: '关闭子代理',
    closeSubagentAria: (label: string) => `关闭子代理 ${label}`,
    closedSubagentToast: (label: string) => `已关闭 ${label}`,
    closeSubagentFailed: (msg: string) => `关闭子代理失败：${msg}`,
    restoreSubagent: '恢复任务',
    restoringSubagent: '恢复中…',
    restoreSubagentTitle: '从已保存的快照恢复该子代理',
    restoreSubagentAria: (label: string) => `恢复子代理 ${label}`,
    restoredSubagentToast: (label: string) => `已恢复 ${label}`,
    restoreSubagentFailed: (msg: string) => `恢复子代理失败：${msg}`,
    exitedSnapshotReady: '该子代理已退出，可从已保存的快照恢复会话。',
    hintRestoring: '正在恢复会话…',
    hintClosing: '正在关闭子代理…',
    snapshotWord: '快照',
    requestFailed: (err: string) => `请求失败：${err}`,
    confirmSidecarRunning: '请确认 sidecar 正在运行。',
    noActiveTasks: '暂无活跃任务',
    hiddenExitedBody: (n: number) => `当前有 ${n} 个已退出任务（默认隐藏）。`,
    showExitedBtn: (n: number) => `显示已退出 (${n})`,
    noMatchingSubagents: '没有匹配的子代理',
    noMatchingManagedBody: '受控范围只包含注册过或符合「CC/Cdx/OC/Pi/DSH/Agy - 主题」的 block。',
    noMatchingAllBody: '当前没有发现任何带 agent 的活跃 block。',
    waitingTerminalOutput: '等待终端输出…',
    terminalLoadFailed: (msg: string) => `终端引擎加载失败：${msg}`,
    sidecarOfflineTitle: '无法连接 sidecar',
    detailHiddenExitedBody: (n: number) => `已隐藏 ${n} 个已退出任务，可开启「已退出」开关查看。`,
    noAvailableTasks: '暂无可用任务',
    noAvailableTasksBody: '切换顶部范围或用 rex-superagent 派发任务后，在这里直接交互终端。',
    selectTaskTitle: '选择一个任务',
    selectTaskBody: '选中后可直接在这里查看并操作 Rex 终端。',
    badgeOffline: (label: string) => `${label} · 离线`,
    hintApproval: '检测到审批确认 — 请直接在下方终端中按提示操作',
    hintExited: '该进程已退出',
    exitedNoOutput: '该进程已退出（无历史输出）',
    exitedWithCode: (code: number) => `已退出 (code ${code})`,
    retryingConnection: (msg: string) => `连接重试：${msg}`,
    captureFailed: (msg: string) => `读取失败：${msg}`,
    status: {
      busy: '运行中',
      restoring: '恢复中',
      closing: '退出中',
      waiting_approval: '等待审批',
      idle: '空闲',
      exited: '已退出',
      error: '错误',
      unknown: '未知',
      'non-agent': '非代理',
    },
  },
};

function normalizeLocale(raw: unknown): Locale {
  const value = String(raw || '').trim();
  return /^zh(?:$|[-_])/i.test(value) ? 'zh' : 'en';
}

function readMetaHostLocale() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rex-host-locale"]');
  const raw = typeof meta?.getAttribute === 'function' ? meta.getAttribute('content') : meta?.content;
  return typeof raw === 'string' ? raw.trim() : '';
}

function resolveInitialLocale(): Locale {
  const explicit = params.get('lang') || params.get('locale');
  if (explicit) return normalizeLocale(explicit);
  const hostLocale = params.get('hostLocale') || readMetaHostLocale();
  if (hostLocale) return normalizeLocale(hostLocale);
  const sidecarLocale = window.sidecar?.locale || window.sidecar?.language;
  if (sidecarLocale) return normalizeLocale(sidecarLocale);
  // Do not fall back to Electron/Chromium's navigator.language, which inherits the OS
  // locale (--lang=zh-CN) even when the host app UI (Antigravity / OpenCode) is English.
  return 'en';
}

type LocaleStrings = Omit<typeof I18N.en, 'status'>;
type LocaleTextKey = { [Key in keyof LocaleStrings]: LocaleStrings[Key] extends string ? Key : never }[keyof LocaleStrings];
type LocaleArgs<Entry> = Entry extends (...args: infer Args) => string ? Args : [];

function t<Key extends keyof LocaleStrings>(key: Key, ...args: LocaleArgs<LocaleStrings[Key]>): string {
  const dict = I18N[state.locale] || I18N.en;
  const entry = dict[key] !== undefined ? dict[key] : I18N.en[key];
  return typeof entry === 'function' ? (entry as (...values: typeof args) => string)(...args) : entry as string;
}

const STATUS_CLS = {
  busy: 'busy',
  restoring: 'busy',
  closing: 'closing',
  waiting_approval: 'waiting_approval',
  idle: 'idle',
  exited: 'exited',
  error: 'error',
  unknown: 'unknown',
  'non-agent': 'exited',
};
const statusInfo = (st: string) => {
  const dict = (I18N[state.locale] || I18N.en).status;
  return {
    label: dict[st as keyof typeof dict] || st || dict.unknown,
    cls: STATUS_CLS[st as keyof typeof STATUS_CLS] || 'unknown',
  };
};

const state: BoardState = {
  locale: resolveInitialLocale(),
  hostLocale: params.get('hostLocale') || readMetaHostLocale() || '',
  scope: 'conv',
  userLockedScope: false,
  autoManagedFallback: false,
  pendingFocusBlockId: params.get('blockId') || '',
  focusFallbackTried: false,
  etag: '',
  agents: [],
  counts: { conv: 0, managed: 0, all: 0, activeConv: 0, activeManaged: 0 },
  selectedId: '',
  selected: null,
  selectedStale: false,
  follow: true,
  boardVersion: 0,
  boardInFlight: false,
  pendingForce: false,
  captureInFlight: false,
  streamMode: false,
  streamSeq: 0,
  streamGen: 0,
  streamAbort: null,
  lastVt: '',
  lastCols: 0,
  lastSourceCols: 0,
  lastOwner: '',
  lastResizeKey: '',
  resizeTimer: 0,
  resizeGen: 0,
  themeTimer: 0,
  themeGen: 0,
  lastHostThemeKey: '',
  lastBlockThemeKey: '',
  hostScheme: '',
  hostThemeManaged: false,
  hostName: '',
  homeDir: '',
  reenterAt: 0,
  reenterPromise: null,
  hostCollapsed: false,
  lastCapture: null,
  captureLineCount: 0,
  captureTruncated: false,
  captureAt: 0,
  lastOk: 0,
  lastError: '',
  loaded: false,
  cardNodes: new Map(),
  cardSig: null,
  closingIds: new Set(),
  restoringIds: new Set(),
  toastTimer: 0,
  term: null,
  fontSizeDelta: loadDelta(FONT_SIZE_DELTA_KEY, 0),
  lineHeightDelta: loadDelta(LINE_HEIGHT_DELTA_KEY, 2),
  showExited: loadBool(SHOW_EXITED_KEY, false),
  settingsVersion: 0,
  settingsLoaded: false,
  settingsHostKey: '',
  settingsSaveTimer: 0,
  settingsPendingPatch: {},
  settingsOpen: false,
  termWriting: false,
  termThemeSig: '',
  termMetricsSig: '',
  streamUpdatedAt: 0,
  pendingPaint: null,
  pendingInput: '',
  inputInFlight: false,
  hoverTimer: 0,
  pendingHover: '',
  lastHoverSent: '',
  wheelAcc: 0,
  burstTimers: [],
};

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */
const apiFetch = (path: string, options?: RequestInit & { headers?: Record<string, string> }) => {
  let requestOptions = options;
  if (BOARD_TOKEN) {
    const headers = { ...(options?.headers || {}) };
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'x-rex-board-token')) {
      headers['x-rex-board-token'] = BOARD_TOKEN;
    }
    requestOptions = { ...(options || {}), headers };
  }
  return (window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch)(path, requestOptions);
};

type SettingsApiResponse = { ok?: boolean; host?: string; settings?: Partial<UiSettings>; updatedAt?: number; error?: string };
type GetOptions = { timeoutMs?: number; signal?: AbortSignal };
async function getJson(path: `${typeof API.board}?${string}`, options?: GetOptions): Promise<BoardPayload | { unchanged: true } | null>;
async function getJson(path: `${typeof API.stream}?${string}`, options?: GetOptions): Promise<StreamResult>;
async function getJson(path: `${typeof API.capture}?${string}`, options?: GetOptions): Promise<CapturePayload | null>;
async function getJson(path: typeof API.settings | `${typeof API.settings}?${string}`, options?: GetOptions): Promise<SettingsApiResponse | null>;
async function getJson(path: string, { timeoutMs = 12000, signal: externalSignal }: GetOptions = {}): Promise<unknown> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : 0;
  const onAbort = () => controller?.abort();
  if (externalSignal && controller) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await apiFetch(path, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (res.status === 304) return { unchanged: true };
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(body ? `${res.status} ${body.slice(0, 160)}` : `HTTP ${res.status}`);
    }
    return res.json();
  } catch (err) {
    if (timedOut) throw new Error(t('requestTimeout'));
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

async function postJson(path: typeof API.theme, payload: object): Promise<{ saved?: boolean; applied?: boolean }>;
async function postJson(path: typeof API.settings, payload: object): Promise<SettingsApiResponse>;
async function postJson(path: typeof API.resize, payload: object): Promise<ResizeResult>;
async function postJson(path: typeof API.action, payload: object): Promise<{ result?: { block_id?: string; blockId?: string } }>;
async function postJson(path: typeof API.input, payload: object): Promise<unknown>;
async function postJson(path: string, payload: object): Promise<unknown> {
  const res = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data: { ok?: boolean; error?: string } = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const toMs = (v: unknown) => {
  if (typeof v === 'string' && !/^\d+$/.test(v)) {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
};

function timeAgo(v: unknown) {
  const ms = toMs(v);
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 45_000) return t('justNow');
  const min = Math.round(diff / 60_000);
  if (min < 60) return t('minutesAgo', min);
  const hr = Math.round(diff / 3_600_000);
  if (hr < 24) return t('hoursAgo', hr);
  return t('daysAgo', Math.round(diff / 86_400_000));
}

function clockTime(v: unknown) {
  const ms = toMs(v);
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatCwd(cwd: unknown, homeDir = state.homeDir) {
  const raw = String(cwd || '');
  if (!raw) return '';
  const home = String(homeDir || '').trim().replace(/[\\/]+$/, '');
  if (!home) return raw;
  if (raw === home) return '~';
  if (raw.startsWith(`${home}/`)) return `~/${raw.slice(home.length + 1)}`;
  if (raw.startsWith(`${home}\\`)) return `~\\${raw.slice(home.length + 1)}`;
  return raw;
}

function toast(message: string, kind = '') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast${kind ? ` ${kind}` : ''}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

const GENERIC_LABELS = new Set(['shell', 'bash', 'zsh', 'sh', 'terminal', 'main', 'window']);
const agentLabel = (a: Agent | null) => {
  const label = String(a?.label || '').trim();
  const topic = String(a?.topic || '').trim();
  const title = String(a?.title || '').trim();
  if (label && !GENERIC_LABELS.has(label.toLowerCase())) return label;
  return topic || title || label || a?.agentType || a?.blockId || '';
};
const agentTask = (a: Agent | null) => {
  const summary = String(a?.taskSummary || '').trim();
  if (summary) return summary;
  const title = String(a?.title || '').trim();
  return title && title !== agentLabel(a) ? title : '';
};

/* ------------------------------------------------------------------ */
/* Theme                                                               */
/* ------------------------------------------------------------------ */
const colorCanvas = document.createElement('canvas');
colorCanvas.width = 1;
colorCanvas.height = 1;
const colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });

function resolveCssColor(expr: string, baseHex = '') {
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;color:${expr}`;
  document.documentElement.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  if (!colorCtx) {
    return { hex: baseHex || '#1d1f21', r: 29, g: 31, b: 33 };
  }
  colorCtx.clearRect(0, 0, 1, 1);
  if (baseHex) {
    colorCtx.fillStyle = baseHex;
    colorCtx.fillRect(0, 0, 1, 1);
  }
  colorCtx.fillStyle = computed || baseHex || '#1d1f21';
  colorCtx.fillRect(0, 0, 1, 1);
  const [r, g, b] = colorCtx.getImageData(0, 0, 1, 1).data;
  const toHex = (n: number) => n.toString(16).padStart(2, '0');
  return { hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`, r, g, b };
}

const ANSI_PALETTE_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

function hasResolvedHostTheme() {
  if (document.documentElement.style.getPropertyValue('--background').trim()) return true;
  return !window.sidecar && !state.hostThemeManaged;
}

function getHostName() {
  if (state.hostName) return state.hostName;
  if (window.sidecar) return 'antigravity';
  if (state.settingsHostKey && state.settingsHostKey !== 'default') return state.settingsHostKey;
  if (state.hostThemeManaged) return 'opencode';
  return 'standalone';
}

function buildTerminalTheme() {
  const bg = resolveCssColor('var(--rx-bg, #fafafa)');
  const termBg = resolveCssColor('var(--term-bg, var(--rx-bg, #fafafa))', bg.hex);
  const termFg = resolveCssColor('var(--term-fg, var(--rx-fg, #1d1f21))', termBg.hex);
  const mutedFg = resolveCssColor('var(--rx-muted-fg, #5d676f)', termBg.hex);
  const primary = resolveCssColor('var(--rx-primary, #0a66c2)', termBg.hex);
  const primaryFg = resolveCssColor('var(--rx-primary-fg, #ffffff)', primary.hex);

  const scheme = (state.hostScheme === 'light' || state.hostScheme === 'dark')
    ? state.hostScheme
    : ((0.2126 * termBg.r + 0.7152 * termBg.g + 0.0722 * termBg.b) / 255 < 0.45 ? 'dark' : 'light');
  const isDark = scheme === 'dark';

  const palette = isDark
    ? {
        black: '#484f58',
        red: '#ff7b72',
        green: '#7ee787',
        yellow: '#e3b341',
        blue: '#79c0ff',
        magenta: '#d2a8ff',
        cyan: '#76e3ea',
        white: '#d0d7de',
        brightBlack: mutedFg.hex,
        brightRed: '#ffa198',
        brightGreen: '#a5f3ab',
        brightYellow: '#f2cc60',
        brightBlue: '#a5d6ff',
        brightMagenta: '#e2c5ff',
        brightCyan: '#a5f3fc',
        brightWhite: termFg.hex,
      }
    : {
        black: '#1f2328',
        red: '#cf222e',
        green: '#1a7f37',
        yellow: '#9a6700',
        blue: '#0969da',
        magenta: '#8250df',
        cyan: '#0e7490',
        white: mutedFg.hex,
        brightBlack: mutedFg.hex,
        brightRed: '#a40e26',
        brightGreen: '#116329',
        brightYellow: '#7d4e00',
        brightBlue: '#0550ae',
        brightMagenta: '#6639ba',
        brightCyan: '#155e75',
        brightWhite: termFg.hex,
      };

  const theme = {
    background: termBg.hex,
    foreground: termFg.hex,
    cursor: primary.hex,
    cursorAccent: primaryFg.hex,
    selectionBackground: `rgba(${primary.r}, ${primary.g}, ${primary.b}, ${isDark ? 0.32 : 0.22})`,
    ...palette,
  };

  const rexTheme = {
    scheme,
    foreground: theme.foreground,
    background: theme.background,
    cursor: theme.cursor,
    palette: ANSI_PALETTE_KEYS.map((key, idx) => `${idx}=${theme[key]}`),
  };

  return { theme, scheme, rexTheme };
}

const measureCanvas = document.createElement('canvas');
const measureCtx = measureCanvas.getContext('2d');

function measureNativeFont(fontSize: number, fontFamily: string): FontMetrics {
  if (!measureCtx) {
    return {
      width: Math.ceil(fontSize * 0.6),
      height: Math.ceil(fontSize) + 2,
      baseline: Math.ceil(fontSize * 0.8) + 1,
    };
  }
  measureCtx.font = `${fontSize}px ${fontFamily}`;
  const m = measureCtx.measureText('M');
  const width = Math.ceil(m.width);
  const ascent = m.actualBoundingBoxAscent || fontSize * 0.8;
  const descent = m.actualBoundingBoxDescent || fontSize * 0.2;
  const height = Math.ceil(ascent + descent) + 2;
  const baseline = Math.ceil(ascent) + 1;
  return { width, height, baseline };
}

function readHostFontSize(rootStyle: CSSStyleDeclaration, host: HTMLElement) {
  for (const token of FONT_SIZE_TOKENS) {
    const raw = rootStyle.getPropertyValue(token).trim();
    if (!raw) continue;
    const numeric = Number(raw);
    const value = Number.isFinite(numeric) ? `${numeric}px` : raw;
    if (!CSS.supports('font-size', value)) continue;
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden';
    probe.style.fontSize = value;
    document.documentElement.appendChild(probe);
    const size = parseFloat(getComputedStyle(probe).fontSize);
    probe.remove();
    if (Number.isFinite(size) && size > 0) return size;
  }
  const explicitInlineSize = host?.style?.fontSize || document.body?.style?.fontSize || document.documentElement?.style?.fontSize;
  if (explicitInlineSize) {
    const explicitPx = parseFloat(getComputedStyle(host).fontSize);
    if (Number.isFinite(explicitPx) && explicitPx > 0) return explicitPx;
  }
  return ANTIGRAVITY_TERMINAL_FONT_SIZE;
}

function readHostLineHeight(rootStyle: CSSStyleDeclaration, baseFontSize: number) {
  for (const token of LINE_HEIGHT_TOKENS) {
    const raw = rootStyle.getPropertyValue(token).trim();
    if (!raw || raw === 'normal') continue;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { ratio: numeric <= 4 ? numeric : numeric / baseFontSize, source: 'token' };
    }
    if (CSS.supports('line-height', raw)) {
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden';
      probe.style.fontSize = `${baseFontSize}px`;
      probe.style.lineHeight = raw;
      document.documentElement.appendChild(probe);
      const px = parseFloat(getComputedStyle(probe).lineHeight);
      probe.remove();
      if (Number.isFinite(px) && px > 0) {
        return { ratio: px / baseFontSize, source: 'token' };
      }
    }
  }
  if (rootStyle.lineHeight && rootStyle.lineHeight !== 'normal') {
    const px = parseFloat(rootStyle.lineHeight);
    const rootPx = parseFloat(rootStyle.fontSize) || baseFontSize;
    if (Number.isFinite(px) && px > 0 && Number.isFinite(rootPx) && rootPx > 0) {
      return { ratio: px / rootPx, source: 'host' };
    }
  }
  return { ratio: null, source: 'native' };
}

function readTerminalTypography(nativeMetrics: FontMetrics | null = null) {
  const host = $('terminal-host');
  const hostStyle = getComputedStyle(host);
  const rootStyle = getComputedStyle(document.documentElement);
  const fontFamily = hostStyle.fontFamily;
  const baseFontSize = Math.round(readHostFontSize(rootStyle, host) * 100) / 100;
  const fontSize = Math.max(
    MIN_FONT_SIZE,
    Math.min(MAX_FONT_SIZE, Math.round((baseFontSize + state.fontSizeDelta) * 100) / 100),
  );

  const metrics = nativeMetrics || measureNativeFont(fontSize, fontFamily);
  const hostLine = readHostLineHeight(rootStyle, baseFontSize);
  const baseLineHeight = hostLine.ratio !== null ? hostLine.ratio : (metrics.height / fontSize);
  const lineHeight = Math.max(
    MIN_LINE_HEIGHT,
    Math.min(MAX_LINE_HEIGHT, Math.round((baseLineHeight + state.lineHeightDelta) * 1000) / 1000),
  );
  const useNative = hostLine.source === 'native' && state.lineHeightDelta === 0;
  const cellHeight = useNative ? metrics.height : Math.max(4, Math.round(fontSize * lineHeight));
  const extra = cellHeight - metrics.height;
  const baseline = useNative
    ? metrics.baseline
    : Math.max(1, Math.min(cellHeight - 1, Math.round(metrics.baseline + extra / 2)));

  return {
    fontFamily,
    baseFontSize,
    fontSize,
    fontSizeDelta: state.fontSizeDelta,
    baseLineHeight,
    baseLineHeightSource: hostLine.source,
    lineHeight,
    lineHeightDelta: state.lineHeightDelta,
    cellWidth: metrics.width,
    cellHeight,
    baseline,
  };
}

function installLineHeightPatch(term: BoardTerminal) {
  const renderer = term?.renderer;
  if (!renderer || typeof renderer.measureFont !== 'function') return;
  const baseMeasureFont = renderer.measureFont.bind(renderer);
  renderer.measureFont = () => {
    const nativeMetrics = baseMeasureFont();
    const typo = readTerminalTypography(nativeMetrics);
    return {
      width: typo.cellWidth,
      height: typo.cellHeight,
      baseline: typo.baseline,
    };
  };
}

function scheduleSyncRexTheme(delayMs = 80) {
  clearTimeout(state.themeTimer);
  state.themeTimer = setTimeout(() => {
    void syncRexTheme();
  }, Math.max(0, delayMs));
}

async function syncRexTheme({ force = false } = {}) {
  if (!hasResolvedHostTheme()) return { skipped: true };
  const agent = state.selected;
  const hasLiveTarget = !!(agent && agent.alive && agent.status !== 'exited');
  if (!hasLiveTarget && getHostName() === 'standalone') return { skipped: true };

  const { rexTheme } = buildTerminalTheme();
  const host = getHostName();
  const conversationId = getConversationId();
  const hostKey = JSON.stringify({ host, conversationId, rexTheme });
  const blockKey = hasLiveTarget ? `${agent.blockId}:${JSON.stringify(rexTheme)}` : '';

  if (!force && hostKey === state.lastHostThemeKey && (!blockKey || blockKey === state.lastBlockThemeKey)) {
    return { skipped: true };
  }

  const targetBlockId = hasLiveTarget ? agent.blockId : '';
  const themeGen = ++state.themeGen;
  try {
    const res = await postJson(API.theme, {
      conversationId,
      host,
      theme: rexTheme,
      ...(hasLiveTarget ? { blockId: targetBlockId, sessionId: agent.sessionId || '' } : {}),
    });
    if (themeGen !== state.themeGen) return res;
    if (res?.saved) state.lastHostThemeKey = hostKey;
    if (hasLiveTarget && state.selectedId === targetBlockId) {
      if (res?.applied) state.lastBlockThemeKey = blockKey;
      else state.lastBlockThemeKey = '';
    }
    return res;
  } catch {
    return null;
  }
}

function applyTerminalTheme() {
  const typo = readTerminalTypography();
  renderSettingsControls(typo);
  scheduleSyncRexTheme();
  const term = state.term;
  if (!term) return;
  const { theme } = buildTerminalTheme();
  const themeSig = JSON.stringify(theme);
  const metricsSig = `${typo.fontFamily}|${typo.fontSize}|${typo.cellWidth}|${typo.cellHeight}|${typo.baseline}`;
  if (themeSig !== state.termThemeSig) {
    const previousFocus = document.activeElement;
    const terminalFocused = term.element.contains(previousFocus);
    stopStreamLoop();
    term.dispose();
    state.term = null;
    state.pendingPaint = null;
    ensureTerminal();
    if (!terminalFocused) (previousFocus as HTMLElement | null)?.focus();
    fitTerminal();
    if (state.lastCapture && !state.streamMode) {
      paintVt(state.lastCapture, true);
      scheduleCapture(CAPTURE_MS);
    } else if (state.selected) void startStreamLoop();
  } else if (metricsSig !== state.termMetricsSig) {
    const fontChanged = term.options.fontFamily !== typo.fontFamily || term.options.fontSize !== typo.fontSize;
    if (term.options.fontFamily !== typo.fontFamily) term.options.fontFamily = typo.fontFamily;
    if (term.options.fontSize !== typo.fontSize) term.options.fontSize = typo.fontSize;
    if (!fontChanged && term.renderer) {
      term.renderer.remeasureFont();
      term.handleFontChange();
    }
  }
  state.termMetricsSig = metricsSig;
  handleTerminalResize();
}

function syncScheme() {
  const root = document.documentElement;
  const hostBg = root.style.getPropertyValue('--background').trim();
  const explicitTheme = state.hostScheme === 'light' || state.hostScheme === 'dark' ? state.hostScheme : '';
  if (explicitTheme) {
    if (root.dataset.theme !== explicitTheme) root.dataset.theme = explicitTheme;
  } else if (hostBg) {
    const bg = resolveCssColor('var(--background, #fafafa)');
    const lum = (0.2126 * bg.r + 0.7152 * bg.g + 0.0722 * bg.b) / 255;
    const scheme = lum < 0.45 ? 'dark' : 'light';
    if (root.dataset.theme !== scheme) root.dataset.theme = scheme;
  } else if (matchMedia('(prefers-color-scheme: dark)').matches) {
    if (root.dataset.theme !== 'dark') root.dataset.theme = 'dark';
  } else if (root.dataset.theme !== 'light') {
    root.dataset.theme = 'light';
  }
  applyTerminalTheme();
}

new MutationObserver(() => syncScheme()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['style'],
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => syncScheme());
document.fonts?.addEventListener?.('loadingdone', () => applyTerminalTheme());
document.fonts?.ready?.then(() => applyTerminalTheme()).catch(() => {});
function applyStaticLocale() {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key as LocaleTextKey);
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', t(key as LocaleTextKey));
  }
  for (const el of document.querySelectorAll('[data-i18n-aria]')) {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key as LocaleTextKey));
  }
}

function setLocale(rawLocale: unknown) {
  if (params.get('lang') || params.get('locale')) return;
  const next = normalizeLocale(rawLocale);
  if (next === state.locale) return;
  state.locale = next;
  applyStaticLocale();
  renderSettingsControls();
  renderLive();
  state.cardSig = null;
  renderTaskList();
  renderDetail();
  refreshCaptureStatus();
}

function applyHostLocale(rawLocale: unknown) {
  const nextLocale = typeof rawLocale === 'string' ? rawLocale.trim() : '';
  if (!nextLocale) return;
  if (nextLocale !== state.hostLocale || normalizeLocale(nextLocale) !== state.locale) {
    state.hostLocale = nextLocale;
    setLocale(nextLocale);
  }
}

function isBoardScope(value: unknown): value is BoardScope {
  return ['conv', 'managed', 'all'].includes(value as BoardScope);
}

function applyHostContext(payload: HostContext | undefined) {
  if (!payload || typeof payload !== 'object') return;
  if (typeof payload.host === 'string' && payload.host.trim()) {
    state.hostName = payload.host.trim();
    if (state.settingsHostKey !== state.hostName && Object.keys(state.settingsPendingPatch).length === 0) {
      void loadUiSettings();
    }
  }
  state.hostThemeManaged = true;
  applyHostLocale(payload.locale);
  const nextConv = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  const nextBlockId = typeof payload.blockId === 'string' ? payload.blockId : '';
  const nextScope = isBoardScope(payload.scope) ? payload.scope : '';
  const convChanged = nextConv !== dynamicConversationId;
  if (convChanged) {
    dynamicConversationId = nextConv;
    state.userLockedScope = false;
  }
  if (nextBlockId) {
    state.pendingFocusBlockId = nextBlockId;
    state.focusFallbackTried = false;
  }
  if (nextScope) {
    state.userLockedScope = nextScope !== 'conv';
    state.autoManagedFallback = false;
    if (state.scope !== nextScope) {
      setScope(nextScope, { userInitiated: false });
      return;
    }
  } else if (convChanged && nextConv && !state.userLockedScope && state.scope !== 'conv') {
    state.autoManagedFallback = false;
    setScope('conv', { userInitiated: false });
    return;
  }
  if (convChanged) {
    reloadBoard();
  } else if (nextBlockId && !focusPendingAgent()) {
    void pollBoard(true);
  }
}

function applyThemeChange(payload: HostThemePayload | undefined) {
  state.hostThemeManaged = true;
  // The embed host injects a one-off inline background color on load; point it at the live
  // theme variable instead so later light/dark switches repaint the root canvas too.
  document.documentElement.style.backgroundColor = 'var(--rx-bg)';
  const scheme = payload?.scheme ?? payload?.themeType;
  if (scheme === 'light' || scheme === 'dark') {
    state.hostScheme = scheme;
    document.documentElement.dataset.theme = scheme;
  }
  for (const [key, value] of Object.entries(payload?.cssVariables || {})) {
    if (key.startsWith('--')) document.documentElement.style.setProperty(key, value);
  }
  requestAnimationFrame(syncScheme);
}

window.__rexApplyHostContext = (hostPayload, themePayload) => {
  if (themePayload) applyThemeChange(themePayload);
  if (hostPayload) applyHostContext(hostPayload);
};

window.addEventListener('opencode:message', (event: Event) => {
  const detail = (event as CustomEvent<{ type?: string; host?: HostContext | null; theme?: HostThemePayload | null; payload?: unknown } | null>).detail;
  if (!detail || typeof detail !== 'object') return;
  if (detail.type === 'rex-sync') {
    window.__rexApplyHostContext?.(detail.host ?? null, detail.theme ?? null);
  } else if (detail.type === 'theme-change') {
    applyThemeChange(detail.payload as HostThemePayload | undefined);
  } else if (detail.type === 'rex-host-context') {
    applyHostContext(detail.payload as HostContext | undefined);
  }
});

window.addEventListener('message', (event: MessageEvent<HostMessage | null>) => {
  if (event.data?.type === 'theme-change') {
    if (!window.sidecar && (event.source === window || event.source === window.parent)) {
      applyThemeChange(event.data.payload);
      return;
    }
    const agyScheme = event.data?.payload?.scheme ?? event.data?.payload?.themeType;
    if (agyScheme === 'light' || agyScheme === 'dark') {
      state.hostScheme = agyScheme;
    }
    requestAnimationFrame(syncScheme);
  } else if (event.data?.type === 'rex-host-context') {
    if (event.source === window || event.source === window.parent) {
      applyHostContext(event.data.payload);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Interactive terminal                                                */
/* ------------------------------------------------------------------ */
function ensureTerminal() {
  if (state.term) return state.term;
  const host = $('terminal-host');
  const surface = document.createElement('div');
  surface.className = 'terminal-surface';
  host.replaceChildren(surface);
  const { theme } = buildTerminalTheme();
  const typo = readTerminalTypography();
  state.termThemeSig = JSON.stringify(theme);
  state.termMetricsSig = `${typo.fontFamily}|${typo.fontSize}|${typo.cellWidth}|${typo.cellHeight}|${typo.baseline}`;
  const term = new Terminal!({
    ghostty,
    scrollback: 5000,
    cursorBlink: true,
    fontSize: typo.fontSize,
    fontFamily: typo.fontFamily,
    theme,
  });
  term.open(surface);
  installLineHeightPatch(term);
  term.renderer.remeasureFont();
  term.handleFontChange();
  state.term = term;

  installTerminalImeSupport(term);
  attachTerminalMouse(term);

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && ev.code === 'KeyC' && term.hasSelection()) {
      if (!document.execCommand('copy')) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => toast(t('clipboardFailed'), 'error'));
      }
      return true;
    }
    return false;
  });
  surface.addEventListener('copy', (event) => {
    const selection = term.getSelection();
    if (!selection || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', selection);
    event.preventDefault();
  });

  term.onScroll(() => {
    if (state.termWriting) return;
    if (term.buffer.active.type === 'alternate') return;
    const atBottom = term.getViewportY() === 0;
    if (atBottom !== state.follow) {
      state.follow = atBottom;
      $('autoscroll').checked = atBottom;
    }
    updateToBottom();
  });

  term.onSelectionChange(() => {
    if (!term.hasSelection() && state.pendingPaint && !state.streamMode) {
      const next = state.pendingPaint;
      state.pendingPaint = null;
      paintVt(next);
    }
  });

  return term;
}

function installTerminalImeSupport(term: BoardTerminal) {
  const surface = term.element;
  const textarea = term.textarea ?? surface.querySelector<HTMLTextAreaElement>('textarea') ?? null;
  const canvas = term.renderer.getCanvas();
  const DEDUP_WINDOW_MS = 100;
  const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  // Avoid a nested contenteditable editing host wrapping <canvas> + <textarea>:
  // Chromium/CEF drops or mishandles IME compositions on contenteditable containers
  // containing an absolutely positioned textarea, while <textarea> itself is a native
  // editable input target that works reliably across Electron, CEF OSR (OpenCode Rune),
  // and browsers.
  surface.removeAttribute('contenteditable');
  if (textarea) {
    textarea.tabIndex = -1;
  }

  const preeditEl = document.createElement('span');
  preeditEl.className = 'terminal-ime-preedit hidden';
  preeditEl.setAttribute('aria-hidden', 'true');
  surface.appendChild(preeditEl);

  let isComposing = false;
  let activePreedit = '';
  let inKeyDown = false;
  let inCompositionEnd = false;
  let clearTextareaTimer = 0;

  type RecentData = { data: string; at: number } | null;
  let lastKeyDown: RecentData = null;
  let lastBeforeInput: RecentData = null;
  let lastComposition: RecentData = null;
  let lastPaste: RecentData = null;

  const isDuplicateOf = (slot: RecentData, data: string) => slot !== null && slot.data === data && (now() - slot.at) < DEDUP_WINDOW_MS;
  const isContextMenuTextarea = () => !!textarea && textarea.style.pointerEvents === 'auto' && textarea.style.zIndex === '1000';

  const cleanupSurfaceTextNodes = () => {
    for (let i = surface.childNodes.length - 1; i >= 0; i--) {
      const child = surface.childNodes[i];
      if (child.nodeType === 3) surface.removeChild(child);
    }
  };

  const scheduleClearTextarea = () => {
    if (!textarea) return;
    if (clearTextareaTimer) clearTimeout(clearTextareaTimer);
    clearTextareaTimer = setTimeout(() => {
      clearTextareaTimer = 0;
      if (!isComposing && !isContextMenuTextarea() && textarea.value) {
        textarea.value = '';
      }
    }, 0);
  };

  const syncImeAnchor = () => {
    const metrics = term.renderer.getMetrics();
    const cursor = term.wasmTerm?.getCursor?.() ?? { x: 0, y: 0 };
    const col = Math.min(Math.max(cursor.x || 0, 0), Math.max(term.cols - 1, 0));
    const row = Math.min(Math.max(cursor.y || 0, 0), Math.max(term.rows - 1, 0));
    const leftPx = (canvas.offsetLeft || 0) + col * metrics.width;
    const topPx = (canvas.offsetTop || 0) + row * metrics.height;
    const cellHeightPx = `${metrics.height}px`;
    const fontSizePx = `${term.options.fontSize}px`;
    const fontFamily = term.options.fontFamily;

    if (textarea && !isContextMenuTextarea()) {
      const taWidth = Math.max(metrics.width, 16);
      const maxLeft = Math.max(0, (surface.clientWidth || 0) - taWidth);
      textarea.style.position = 'absolute';
      textarea.style.left = `${Math.min(leftPx, maxLeft)}px`;
      textarea.style.top = `${topPx}px`;
      textarea.style.width = `${taWidth}px`;
      textarea.style.height = cellHeightPx;
      textarea.style.lineHeight = cellHeightPx;
      textarea.style.fontSize = fontSizePx;
      textarea.style.fontFamily = fontFamily;
      textarea.style.opacity = '0';
      textarea.style.color = 'transparent';
      textarea.style.background = 'transparent';
      textarea.style.caretColor = 'transparent';
      textarea.style.clipPath = 'none';
      textarea.style.pointerEvents = 'none';
      textarea.style.zIndex = '-1';
    }

    const maxPreeditLeft = Math.max(0, (surface.clientWidth || 0) - metrics.width);
    preeditEl.style.left = `${Math.min(leftPx, maxPreeditLeft)}px`;
    preeditEl.style.top = `${topPx}px`;
    preeditEl.style.height = cellHeightPx;
    preeditEl.style.lineHeight = cellHeightPx;
    preeditEl.style.fontSize = fontSizePx;
    preeditEl.style.fontFamily = fontFamily;
  };

  const updatePreedit = (text: string) => {
    activePreedit = text;
    if (isComposing && text) {
      syncImeAnchor();
      preeditEl.textContent = text;
      preeditEl.classList.remove('hidden');
    } else {
      preeditEl.textContent = '';
      preeditEl.classList.add('hidden');
    }
  };

  const focusInput = () => {
    if (!textarea) {
      surface.focus({ preventScroll: true });
      return;
    }
    if (!isComposing && !isContextMenuTextarea() && textarea.value) {
      textarea.value = '';
    }
    syncImeAnchor();
    if (document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  };

  term.focus = () => {
    focusInput();
  };
  term.blur = () => {
    textarea?.blur();
    surface.blur();
  };

  const onSurfaceFocus = (event: FocusEvent) => {
    if (event.target === surface && textarea && !isContextMenuTextarea()) {
      focusInput();
    }
  };
  const onSurfaceMouseDown = (event: MouseEvent) => {
    if (event.target === surface) {
      event.preventDefault();
      focusInput();
    }
  };
  const onSurfaceClick = () => {
    // Re-sync after ghostty-web SelectionManager's document click handler collapses the
    // right-click context-menu textarea back to fixed 0x0.
    setTimeout(() => {
      if (!isContextMenuTextarea()) syncImeAnchor();
    }, 0);
  };
  const onSurfaceFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (next && surface.contains(next)) return;
    isComposing = false;
    updatePreedit('');
    scheduleClearTextarea();
  };

  const onKeyDownCapture = (event: KeyboardEvent) => {
    // Any fresh key press (including IME keyCode 229) starts new input so identical
    // consecutive characters are never treated as cross-event duplicates.
    lastKeyDown = null;
    lastComposition = null;
    lastBeforeInput = null;
    if (textarea && textarea.style.position !== 'absolute' && !isContextMenuTextarea()) {
      syncImeAnchor();
    }
    if (!isComposing && !event.isComposing && event.keyCode !== 229) {
      inKeyDown = true;
      queueMicrotask(() => {
        inKeyDown = false;
      });
    }
  };

  const onPasteCapture = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const data = event.clipboardData?.getData('text/plain');
    if (data) {
      lastPaste = { data, at: now() };
      term.paste(data);
    }
  };

  const onCompositionStartCapture = (event: CompositionEvent) => {
    isComposing = true;
    lastComposition = null;
    syncImeAnchor();
    updatePreedit(event.data || '');
  };

  const onCompositionUpdateCapture = (event: CompositionEvent) => {
    isComposing = true;
    syncImeAnchor();
    updatePreedit(event.data || '');
  };

  const onCompositionEndCapture = () => {
    isComposing = false;
    updatePreedit('');
    inCompositionEnd = true;
    queueMicrotask(() => {
      inCompositionEnd = false;
    });
    scheduleClearTextarea();
    cleanupSurfaceTextNodes();
  };

  const onBeforeInputCapture = (event: Event) => {
    const inputEvent = event as InputEvent;
    const inputType = inputEvent.inputType || '';

    // Let active IME composition run natively on <textarea> without hitting
    // ghostty-web 0.4.0's bubble-phase `beforeinput` preventDefault() on `surface`.
    if (isComposing || inputEvent.isComposing || inputType === 'insertCompositionText' || inputType === 'deleteCompositionText') {
      if (inputEvent.target === textarea) {
        inputEvent.stopPropagation();
      }
      return;
    }

    if (inputType === 'insertFromPaste') {
      const pasted = inputEvent.data ?? inputEvent.dataTransfer?.getData('text/plain') ?? '';
      inputEvent.preventDefault();
      inputEvent.stopPropagation();
      if (!pasted) return;
      if (isDuplicateOf(lastPaste, pasted)) {
        lastPaste = null;
        return;
      }
      lastPaste = { data: pasted, at: now() };
      term.paste(pasted);
      scheduleClearTextarea();
      return;
    }

    let output: string | null = null;
    switch (inputType) {
      case 'insertText':
      case 'insertReplacementText':
      case 'insertFromComposition': {
        const text = inputEvent.data ?? inputEvent.dataTransfer?.getData('text/plain') ?? '';
        output = text.length > 0 ? text.replace(/\r?\n/g, '\r') : null;
        break;
      }
      case 'insertLineBreak':
      case 'insertParagraph':
        output = '\r';
        break;
      case 'deleteContentBackward':
        output = '\x7F';
        break;
      case 'deleteContentForward':
        output = '\x1B[3~';
        break;
      default:
        if (inputEvent.target === textarea) {
          inputEvent.preventDefault();
          inputEvent.stopPropagation();
        }
        return;
    }

    inputEvent.preventDefault();
    inputEvent.stopPropagation();
    if (!output) return;

    if (isDuplicateOf(lastKeyDown, output)) {
      lastKeyDown = null;
      return;
    }
    if (isDuplicateOf(lastComposition, output)) {
      lastComposition = null;
      return;
    }

    lastBeforeInput = { data: output, at: now() };
    sendTerminalInput(output);
    scheduleClearTextarea();
  };

  const onInputFallback = (event: Event) => {
    const inputEvent = event as InputEvent;
    const inputType = inputEvent.inputType || '';
    if (isComposing || inputEvent.isComposing || inputType === 'insertCompositionText' || inputType === 'deleteCompositionText') {
      return;
    }
    if (isContextMenuTextarea()) return;

    const text = (typeof inputEvent.data === 'string' && inputEvent.data)
      ? inputEvent.data
      : (inputEvent.target === textarea && textarea ? textarea.value : '');
    const acceptableType = !inputType
      || inputType === 'insertText'
      || inputType === 'insertReplacementText'
      || inputType === 'insertFromComposition';

    if (acceptableType && text.length > 0) {
      const output = text.replace(/\r?\n/g, '\r');
      if (isDuplicateOf(lastKeyDown, output)) {
        lastKeyDown = null;
      } else if (isDuplicateOf(lastBeforeInput, output)) {
        lastBeforeInput = null;
      } else if (isDuplicateOf(lastComposition, output)) {
        lastComposition = null;
      } else if (isDuplicateOf(lastPaste, text)) {
        lastPaste = null;
      } else {
        lastBeforeInput = { data: output, at: now() };
        sendTerminalInput(output);
      }
    }

    if (textarea && !isComposing && !isContextMenuTextarea()) {
      textarea.value = '';
    }
    cleanupSurfaceTextNodes();
  };

  surface.addEventListener('focus', onSurfaceFocus);
  surface.addEventListener('mousedown', onSurfaceMouseDown);
  surface.addEventListener('click', onSurfaceClick);
  surface.addEventListener('focusout', onSurfaceFocusOut);
  surface.addEventListener('keydown', onKeyDownCapture, { capture: true });
  surface.addEventListener('paste', onPasteCapture, { capture: true });
  surface.addEventListener('compositionstart', onCompositionStartCapture, { capture: true });
  surface.addEventListener('compositionupdate', onCompositionUpdateCapture, { capture: true });
  surface.addEventListener('compositionend', onCompositionEndCapture, { capture: true });
  surface.addEventListener('beforeinput', onBeforeInputCapture, { capture: true });
  surface.addEventListener('input', onInputFallback);
  textarea?.addEventListener('focus', syncImeAnchor);

  const dataDisp = term.onData((data) => {
    if (inKeyDown) {
      lastKeyDown = { data, at: now() };
      sendTerminalInput(data);
      return;
    }
    if (inCompositionEnd) {
      const normalized = data.replace(/\r?\n/g, '\r');
      if (isDuplicateOf(lastBeforeInput, normalized)) {
        lastBeforeInput = null;
        return;
      }
      lastComposition = { data: normalized, at: now() };
      sendTerminalInput(data);
      return;
    }
    sendTerminalInput(data);
  });

  const cursorDisp = term.onCursorMove(() => syncImeAnchor());
  const renderDisp = term.onRender(() => {
    if (activePreedit || document.activeElement === textarea) syncImeAnchor();
  });
  const resizeDisp = term.onResize(() => syncImeAnchor());
  const scrollDisp = term.onScroll(() => syncImeAnchor());

  syncImeAnchor();

  term.loadAddon({
    activate() {},
    dispose() {
      if (clearTextareaTimer) clearTimeout(clearTextareaTimer);
      dataDisp.dispose();
      cursorDisp.dispose();
      renderDisp.dispose();
      resizeDisp.dispose();
      scrollDisp.dispose();
      surface.removeEventListener('focus', onSurfaceFocus);
      surface.removeEventListener('mousedown', onSurfaceMouseDown);
      surface.removeEventListener('click', onSurfaceClick);
      surface.removeEventListener('focusout', onSurfaceFocusOut);
      surface.removeEventListener('keydown', onKeyDownCapture, { capture: true });
      surface.removeEventListener('paste', onPasteCapture, { capture: true });
      surface.removeEventListener('compositionstart', onCompositionStartCapture, { capture: true });
      surface.removeEventListener('compositionupdate', onCompositionUpdateCapture, { capture: true });
      surface.removeEventListener('compositionend', onCompositionEndCapture, { capture: true });
      surface.removeEventListener('beforeinput', onBeforeInputCapture, { capture: true });
      surface.removeEventListener('input', onInputFallback);
      textarea?.removeEventListener('focus', syncImeAnchor);
      preeditEl.remove();
    },
  });
}

function attachTerminalMouse(term: BoardTerminal) {
  const canvas = term.renderer.getCanvas();
  let pressed = -1;
  const tracking = (event: MouseEvent) => !event.shiftKey && term.hasMouseTracking();
  const inLiveView = () => term.getViewportY() === 0;

  function reportMouse(event: MouseEvent, button: number, release = false, clamp = false) {
    const rect = canvas.getBoundingClientRect();
    const cell = term.renderer.getMetrics();
    const pixelMode = term.getMode(1016);
    const unitWidth = pixelMode ? 1 : cell.width;
    const unitHeight = pixelMode ? 1 : cell.height;
    const maxX = pixelMode ? rect.width : term.cols;
    const maxY = pixelMode ? rect.height : term.rows;
    let column = Math.floor((event.clientX - rect.left) / unitWidth) + 1;
    let row = Math.floor((event.clientY - rect.top) / unitHeight) + 1;
    if (!clamp && (column < 1 || column > maxX || row < 1 || row > maxY)) return false;
    column = Math.max(1, Math.min(maxX, column));
    row = Math.max(1, Math.min(maxY, row));
    const modifiers = (event.altKey ? 8 : 0) | (event.ctrlKey ? 16 : 0);
    if (pixelMode || term.getMode(1006)) {
      sendTerminalInput(`\x1b[<${button | modifiers};${column};${row}${release ? 'm' : 'M'}`);
    } else {
      const code = (release ? 3 : button) | modifiers;
      if (term.getMode(1015)) sendTerminalInput(`\x1b[${code + 32};${column};${row}M`);
      else if (term.getMode(1005) || (column <= 223 && row <= 223)) {
        sendTerminalInput('\x1b[M' + String.fromCodePoint(code + 32, column + 32, row + 32));
      }
    }
    return true;
  }

  canvas.addEventListener('mousedown', (event) => {
    const cur = state.selected;
    const curStatus = effectiveStatus(cur);
    if (!cur || !cur.alive || curStatus === 'exited' || curStatus === 'closing' || curStatus === 'restoring') {
      return;
    }
    term.focus();
    if (!tracking(event) || !inLiveView() || event.button > 2) return;
    pressed = event.button;
    if (reportMouse(event, pressed)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true });
  canvas.addEventListener('mousemove', (event) => {
    if (!tracking(event) || !inLiveView()) return;
    if (!event.buttons) pressed = -1;
    if (term.getMode(1003) || (pressed !== -1 && term.getMode(1002))) {
      reportMouse(event, 32 + (pressed === -1 ? 3 : pressed));
    }
  });
  canvas.addEventListener('contextmenu', (event) => {
    if (tracking(event) && inLiveView()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true });
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== pressed) return;
    pressed = -1;
    if (tracking(event) && inLiveView() && !term.getMode(9)) reportMouse(event, event.button, true, true);
  };
  document.addEventListener('mouseup', onMouseUp);
  term.loadAddon({ activate() {}, dispose: () => document.removeEventListener('mouseup', onMouseUp) });

  term.attachCustomWheelEventHandler((event) => {
    if (!term.wasmTerm.isAlternateScreen()) return false;
    if (!event.deltaY || event.shiftKey) return true;
    const step = term.renderer.getMetrics().height;
    const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * step
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? event.deltaY * step * term.rows : event.deltaY;
    if (Math.sign(state.wheelAcc) !== Math.sign(delta)) state.wheelAcc = 0;
    state.wheelAcc += delta;
    const up = state.wheelAcc < 0;
    const count = Math.min(5, Math.floor(Math.abs(state.wheelAcc) / step));
    if (count) {
      state.wheelAcc %= step;
      if (term.hasMouseTracking()) {
        for (let tick = 0; tick < count; tick++) reportMouse(event, up ? 64 : 65);
      } else {
        const seq = `\x1b${term.getMode(1) ? 'O' : '['}${up ? 'A' : 'B'}`;
        sendTerminalInput(seq.repeat(count));
      }
    }
    return true;
  });
}

function handleTerminalResize() {
  const host = $('terminal-host');
  const visible = !!(host && host.clientWidth > 0 && host.clientHeight > 0);
  const wasCollapsed = state.hostCollapsed;
  state.hostCollapsed = !visible;
  const resized = fitTerminal();
  refreshCaptureStatus();
  if (wasCollapsed && visible && state.selected) {
    void reenterTerminalView({ force: true, restartStream: false });
    return;
  }
  scheduleSyncTerminalSize();
  if (resized && !state.streamMode && state.lastCapture && !state.term!.hasSelection()) {
    paintVt(state.lastCapture, true);
  }
}

function scheduleSyncTerminalSize(delayMs = 120) {
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(() => {
    void syncTerminalSize();
  }, Math.max(0, delayMs));
}

async function syncTerminalSize({ force = false, claim = true, rehydrateOnChange = true } = {}): Promise<(ResizeResult & { skipped?: boolean }) | null> {
  const agent = state.selected;
  const term = state.term;
  const host = $('terminal-host');
  if (!agent || !term || !agent.alive || agent.status === 'exited') return { skipped: true };
  if (document.hidden || !host || host.clientWidth <= 0 || host.clientHeight <= 0) return { skipped: true };
  const columns = term.cols;
  const rows = term.rows;
  if (!columns || !rows) return { skipped: true };
  const cell = term.renderer.getMetrics();
  const cellWidthPx = cell.width;
  const cellHeightPx = cell.height;
  const { rexTheme, scheme } = buildTerminalTheme();
  const hostThemeReady = hasResolvedHostTheme();
  const themeSig = hostThemeReady ? JSON.stringify(rexTheme) : '';
  const key = `${agent.blockId}:${columns}x${rows}:${cellWidthPx}x${cellHeightPx}:${scheme}:${themeSig}`;
  const sizeMismatch = !!(state.lastSourceCols && state.lastSourceCols !== columns);
  if (!force && !sizeMismatch && key === state.lastResizeKey) return { skipped: true };
  state.lastResizeKey = key;

  const targetBlockId = agent.blockId;
  const resizeGen = ++state.resizeGen;
  const hostName = getHostName();
  const conversationId = getConversationId();
  try {
    const res = await postJson(API.resize, {
      blockId: targetBlockId,
      sessionId: agent.sessionId || '',
      columns,
      rows,
      cellWidthPx,
      cellHeightPx,
      claim,
      ...(hostThemeReady ? { conversationId, host: hostName, theme: rexTheme } : {}),
    });
    if (state.selectedId !== targetBlockId || resizeGen !== state.resizeGen) return res;
    if (!res?.applied) {
      if (state.lastResizeKey === key) state.lastResizeKey = '';
      return res;
    }
    if (hostThemeReady && res?.themeApplied) {
      state.lastBlockThemeKey = `${targetBlockId}:${themeSig}`;
      if (res?.themeSaved) state.lastHostThemeKey = JSON.stringify({ host: hostName, conversationId, rexTheme });
    } else if (hostThemeReady && res?.themeApplied === false) {
      if (state.lastResizeKey === key) state.lastResizeKey = '';
    }
    state.lastOwner = res.owner || '';
    state.lastSourceCols = columns;
    refreshCaptureStatus();

    const changed = !!(res.claimed || res.sizeChanged || sizeMismatch);
    if (rehydrateOnChange && changed) {
      if (state.streamMode) {
        setTimeout(() => {
          if (state.selectedId === targetBlockId && resizeGen === state.resizeGen && !document.hidden) {
            void startStreamLoop();
          }
        }, 140);
      } else {
        setTimeout(() => {
          if (state.selectedId === targetBlockId && resizeGen === state.resizeGen && !document.hidden) {
            void pollCapture();
          }
        }, 160);
      }
    }
    return res;
  } catch {
    if (state.lastResizeKey === key) state.lastResizeKey = '';
    return null;
  }
}

async function reenterTerminalView({ force = true, restartStream = false } = {}) {
  const agent = state.selected;
  const host = $('terminal-host');
  if (!agent || !state.term || document.hidden || !host || host.clientWidth <= 0 || host.clientHeight <= 0) {
    return;
  }
  const now = Date.now();
  if (state.reenterPromise && now - state.reenterAt < 250) {
    return state.reenterPromise;
  }
  state.reenterAt = now;
  const targetBlockId = agent.blockId;
  const run = (async () => {
    if (fitTerminal()) refreshCaptureStatus();
    if (!agent.alive || agent.status === 'exited') return;
    const prevSourceCols = state.lastSourceCols;
    const res = await syncTerminalSize({ force, claim: true, rehydrateOnChange: false });
    if (state.selectedId !== targetBlockId || document.hidden) return;
    const changed = !!(res?.applied && (res.claimed || res.sizeChanged || (prevSourceCols && prevSourceCols !== state.term?.cols)));
    if (changed) {
      await new Promise((r) => setTimeout(r, 140));
      if (state.selectedId !== targetBlockId || document.hidden) return;
      if (state.streamMode || restartStream) {
        void startStreamLoop();
      } else {
        void pollCapture();
      }
      return;
    }
    if (restartStream) {
      void startStreamLoop();
    }
  })().finally(() => {
    if (state.reenterPromise === run) state.reenterPromise = null;
  });
  state.reenterPromise = run;
  return run;
}

function setSettingsOpen(open: boolean) {
  state.settingsOpen = !!open;
  $('settings-popover').classList.toggle('hidden', !state.settingsOpen);
  $('settings-btn').setAttribute('aria-expanded', String(state.settingsOpen));
  if (state.settingsOpen) renderSettingsControls();
}

function formatPx(value: number) {
  return Number.isInteger(value) ? `${value}px` : `${Number(value.toFixed(1))}px`;
}

function formatFontDelta(delta: number) {
  if (!delta) return t('defaultVal');
  return `${delta > 0 ? '+' : ''}${Number.isInteger(delta) ? delta : Number(delta.toFixed(1))}px`;
}

function formatLineHeightDelta(delta: number) {
  if (!delta) return t('defaultVal');
  return `${delta > 0 ? '+' : ''}${delta.toFixed(1)}`;
}

function renderSettingsControls(typo = readTerminalTypography()) {
  const fontChanged = typo.fontSizeDelta !== 0;
  const lineChanged = typo.lineHeightDelta !== 0;
  const customized = fontChanged || lineChanged;

  $('settings-btn').dataset.customized = String(customized);
  $('settings-reset-all').disabled = !customized;

  $('setting-font-meta').textContent = t('appCurrentMeta', formatPx(typo.baseFontSize), formatPx(typo.fontSize));
  $('font-dec').disabled = typo.fontSize <= MIN_FONT_SIZE;
  $('font-inc').disabled = typo.fontSize >= MAX_FONT_SIZE;
  $('font-reset').textContent = formatFontDelta(typo.fontSizeDelta);
  $('font-reset').disabled = !fontChanged;
  $('font-reset').dataset.modified = String(fontChanged);

  $('setting-line-meta').textContent = t('appCurrentLineMeta', typo.baseLineHeight.toFixed(2), typo.lineHeight.toFixed(2), typo.cellHeight);
  $('line-dec').disabled = typo.lineHeight <= MIN_LINE_HEIGHT;
  $('line-inc').disabled = typo.lineHeight >= MAX_LINE_HEIGHT;
  $('line-reset').textContent = formatLineHeightDelta(typo.lineHeightDelta);
  $('line-reset').disabled = !lineChanged;
  $('line-reset').dataset.modified = String(lineChanged);
}

function normalizeClientHost(raw: string) {
  const key = raw.trim().toLowerCase();
  if (!key || key === 'standalone') return '';
  return key;
}

function applyUiSettings(next: Partial<UiSettings>) {
  let typographyChanged = false;
  let showExitedChanged = false;
  if (typeof next.fontSizeDelta === 'number' && Number.isFinite(next.fontSizeDelta)) {
    const val = Math.round(next.fontSizeDelta);
    const normalized = val === 0 ? 0 : val;
    if (normalized !== state.fontSizeDelta) {
      state.fontSizeDelta = normalized;
      typographyChanged = true;
    }
    saveDelta(FONT_SIZE_DELTA_KEY, normalized);
  }
  if (typeof next.lineHeightDelta === 'number' && Number.isFinite(next.lineHeightDelta)) {
    const rounded = Math.round(next.lineHeightDelta * 100) / 100;
    const normalized = Math.abs(rounded) < 0.001 ? 0 : rounded;
    if (normalized !== state.lineHeightDelta) {
      state.lineHeightDelta = normalized;
      typographyChanged = true;
    }
    saveDelta(LINE_HEIGHT_DELTA_KEY, normalized);
  }
  if (typeof next.showExited === 'boolean') {
    if (next.showExited !== state.showExited) {
      state.showExited = next.showExited;
      showExitedChanged = true;
    }
    saveBool(SHOW_EXITED_KEY, next.showExited);
    const toggle = $('show-exited');
    if (toggle) toggle.checked = next.showExited;
  }
  if (typographyChanged) {
    applyTerminalTheme();
  }
  if (showExitedChanged) {
    renderTaskList();
    syncSelection();
  }
}

async function loadUiSettings() {
  const reqVersion = state.settingsVersion;
  const host = normalizeClientHost(getHostName());
  const url: typeof API.settings | `${typeof API.settings}?${string}` = host ? `${API.settings}?host=${encodeURIComponent(host)}` : API.settings;
  try {
    const res = await getJson(url, { timeoutMs: 8000 });
    if (reqVersion !== state.settingsVersion) return;
    if (!res?.ok || !res.settings || typeof res.settings !== 'object') return;
    state.settingsLoaded = true;
    if (typeof res.host === 'string' && res.host) state.settingsHostKey = res.host;
    applyUiSettings(res.settings);
  } catch {
    // 静默降级到 localStorage / 默认值，兼容旧版后端或离线初始化
  }
}

function flushPendingSettings() {
  if (state.settingsSaveTimer) {
    clearTimeout(state.settingsSaveTimer);
    state.settingsSaveTimer = 0;
  }
  const patch = state.settingsPendingPatch;
  if (!Object.keys(patch).length) return;
  state.settingsPendingPatch = {};
  const host = normalizeClientHost(getHostName());
  const body: { host?: string; settings: Partial<UiSettings> } = host
    ? { host, settings: patch }
    : { settings: patch };
  void postJson(API.settings, body)
    .then((res) => {
      if (res && typeof res.host === 'string' && res.host) state.settingsHostKey = res.host;
    })
    .catch((err) => {
      toast(t('settingsSaveFailed', String((err as Error | null)?.message || '').slice(0, 80)), 'error');
    });
}

function queueSaveUiSettings(patch: Partial<UiSettings>) {
  state.settingsVersion += 1;
  state.settingsPendingPatch = { ...state.settingsPendingPatch, ...patch };
  if (state.settingsSaveTimer) clearTimeout(state.settingsSaveTimer);
  state.settingsSaveTimer = setTimeout(() => {
    state.settingsSaveTimer = 0;
    flushPendingSettings();
  }, 120);
}

function adjustFontSize(step: number | null) {
  const typo = readTerminalTypography();
  if (step === null) {
    state.fontSizeDelta = 0;
  } else {
    if ((step < 0 && typo.fontSize <= MIN_FONT_SIZE) || (step > 0 && typo.fontSize >= MAX_FONT_SIZE)) return;
    state.fontSizeDelta = Math.round(state.fontSizeDelta + step);
  }
  saveDelta(FONT_SIZE_DELTA_KEY, state.fontSizeDelta);
  queueSaveUiSettings({ fontSizeDelta: state.fontSizeDelta });
  applyTerminalTheme();
}

function adjustLineHeight(step: number | null) {
  const typo = readTerminalTypography();
  if (step === null) {
    state.lineHeightDelta = 0;
  } else {
    if ((step < 0 && typo.lineHeight <= MIN_LINE_HEIGHT) || (step > 0 && typo.lineHeight >= MAX_LINE_HEIGHT)) return;
    const next = Math.round((state.lineHeightDelta + step) * 100) / 100;
    state.lineHeightDelta = Math.abs(next) < 0.001 ? 0 : next;
  }
  saveDelta(LINE_HEIGHT_DELTA_KEY, state.lineHeightDelta);
  queueSaveUiSettings({ lineHeightDelta: state.lineHeightDelta });
  applyTerminalTheme();
}

function resetAllSettings() {
  state.fontSizeDelta = 0;
  state.lineHeightDelta = 0;
  saveDelta(FONT_SIZE_DELTA_KEY, 0);
  saveDelta(LINE_HEIGHT_DELTA_KEY, 0);
  queueSaveUiSettings({ fontSizeDelta: 0, lineHeightDelta: 0 });
  applyTerminalTheme();
}

function fitTerminal() {
  const term = state.term;
  if (!term) return false;
  const surface = term.element;
  if (surface.clientWidth <= 0 || surface.clientHeight <= 0) return false;
  const cell = term.renderer.getMetrics();
  const cols = Math.max(10, Math.min(500, Math.floor(surface.clientWidth / cell.width)));
  const rows = Math.max(4, Math.min(200, Math.floor(surface.clientHeight / cell.height)));
  if (term.cols !== cols || term.rows !== rows) {
    term.resize(cols, rows);
    return true;
  }
  return false;
}

function normalizeVt(vt: string) {
  if (!vt) return '';
  const trailRe = /(?:\x1b\[[0-9;?]*[mCKXG]|\s)+$/;
  return String(vt)
    .split(/\r?\n/)
    .map((line) => {
      const cleaned = line.replace(trailRe, '');
      if (!cleaned) return '';
      return cleaned.includes('\x1b[') ? `${cleaned}\x1b[0m` : cleaned;
    })
    .join('\n')
    .replace(/\n+$/, '');
}

function clearBurstTimers() {
  while (state.burstTimers.length) {
    clearTimeout(state.burstTimers.pop());
  }
  clearTimeout(state.hoverTimer);
  state.hoverTimer = 0;
  state.pendingHover = '';
}

function scheduleInputBursts() {
  if (state.streamMode) return;
  clearBurstTimers();
  for (const ms of [120, 380, 900]) {
    state.burstTimers.push(setTimeout(() => {
      if (state.selected && !state.streamMode) void pollCapture();
    }, ms));
  }
}

const PURE_MOUSE_HOVER_RE = /^(?:\x1b\[<35;\d+;\d+[Mm])+$/;

function extractLastHover(seq: string) {
  const matches = seq.match(/\x1b\[<35;\d+;\d+[Mm]/g);
  return matches ? matches[matches.length - 1] : '';
}

async function flushPendingInput() {
  if (state.inputInFlight) return;
  state.inputInFlight = true;
  try {
    while (state.pendingInput) {
      const agent = state.selected;
      if (!agent || agent.status === 'exited' || !agent.alive) {
        state.pendingInput = '';
        break;
      }
      const chunk = state.pendingInput;
      state.pendingInput = '';
      const targetBlockId = agent.blockId;
      const targetSessionId = agent.sessionId || '';
      try {
        await postJson(API.input, {
          blockId: targetBlockId,
          sessionId: targetSessionId,
          data: chunk,
        });
        if (!state.streamMode && state.selectedId === targetBlockId) {
          scheduleInputBursts();
        }
      } catch (err) {
        toast(t('inputFailed', String((err as Error).message || err).slice(0, 100)), 'error');
      }
    }
  } finally {
    state.inputInFlight = false;
  }
}

function sendTerminalInput(data: string) {
  const agent = state.selected;
  if (!agent || !data) return;
  if (agent.status === 'exited' || !agent.alive) {
    toast(t('terminalExited'), 'error');
    return;
  }
  // Mode 1003 (any-event mouse tracking, e.g. opencode) emits continuous hover
  // packets on cursor motion. Throttle pure hover packets to the latest cell so
  // clicks, typing, and wheel scrolling stay instantaneous.
  if (PURE_MOUSE_HOVER_RE.test(data)) {
    const last = extractLastHover(data);
    if (!last || last === state.lastHoverSent) return;
    state.pendingHover = last;
    if (!state.hoverTimer) {
      state.hoverTimer = setTimeout(() => {
        state.hoverTimer = 0;
        const hover = state.pendingHover;
        state.pendingHover = '';
        if (hover && hover !== state.lastHoverSent) {
          state.lastHoverSent = hover;
          state.pendingInput += hover;
          void flushPendingInput();
        }
      }, 90);
    }
    return;
  }
  if (state.pendingHover) {
    clearTimeout(state.hoverTimer);
    state.hoverTimer = 0;
    state.pendingHover = '';
  }
  state.pendingInput += data;
  void flushPendingInput();
}

function writeTerminal(term: BoardTerminal, data: string, reset = false, preserveView = true) {
  const wasNormal = term.buffer.active.type === 'normal';
  const savedOffset = wasNormal && preserveView ? term.getViewportY() : 0;
  const oldHistory = wasNormal ? term.getScrollbackLength() : 0;
  state.termWriting = true;
  try {
    if (reset) {
      state.wheelAcc = 0;
      state.pendingPaint = null;
      term.clearSelection();
    }
    term.write(reset ? '\x1bc' + data : data);
    if (term.buffer.active.type === 'normal' && wasNormal && preserveView && !state.follow) {
      const history = term.getScrollbackLength();
      const added = reset ? 0 : Math.max(0, history - oldHistory);
      if (reset || added || savedOffset) setTerminalViewport(term, Math.round(savedOffset) + added);
    } else if (reset || term.buffer.active.type === 'alternate') {
      setTerminalViewport(term, 0);
    }
  } finally {
    state.termWriting = false;
  }
  updateToBottom();
}

function setTerminalViewport(term: BoardTerminal, offset: number) {
  const smoothDuration = term.options.smoothScrollDuration;
  term.options.smoothScrollDuration = 0;
  term.smoothScrollTo(offset);
  term.options.smoothScrollDuration = smoothDuration;
}

function renderStreamStatus(owner: string, sourceCols: number, capturedAt: number) {
  if (capturedAt) state.streamUpdatedAt = capturedAt;
  const bits = [];
  if (owner && sourceCols && state.term?.cols && sourceCols !== state.term.cols) {
    bits.push(t('desktopCols', state.term.cols, sourceCols));
  }
  bits.push(t('liveWord'));
  const ts = capturedAt || state.streamUpdatedAt;
  if (ts) bits.push(clockTime(ts));
  $('capture-status').textContent = bits.join(' · ');
}

function renderCaptureFallbackStatus() {
  const cols = state.term?.cols || state.lastCols;
  const bits = [];
  if (state.lastOwner && state.lastSourceCols && cols && state.lastSourceCols !== cols) {
    bits.push(t('desktopCols', cols, state.lastSourceCols));
  }
  if (state.captureLineCount) bits.push(t('linesCount', state.captureLineCount));
  if (clockTime(state.captureAt)) bits.push(clockTime(state.captureAt));
  $('capture-status').textContent = bits.join(' · ');
}

function refreshCaptureStatus() {
  if (!state.selected) return;
  if (state.streamMode) {
    renderStreamStatus(state.lastOwner, state.lastSourceCols, state.streamUpdatedAt);
  } else if (state.lastCapture || state.captureAt) {
    renderCaptureFallbackStatus();
  }
}

function effectiveStatus(agent: Agent | null) {
  if (!agent) return 'unknown';
  if (state.closingIds.has(agent.blockId)) return 'closing';
  if (state.restoringIds.has(agent.blockId)) return 'restoring';
  return agent.status;
}

function setTerminalEmptyState(message: string, { showSpinner = false } = {}) {
  const textEl = $('terminal-empty-text');
  if (textEl) textEl.textContent = message;
  else $('terminal-empty').textContent = message;
  $('terminal-empty-spinner')?.classList?.toggle('hidden', !showSpinner);
}

function paintVt(data: CapturePayload, force = false) {
  const term = ensureTerminal();
  const raw = typeof data.vt === 'string' ? data.vt : '';
  const hasModesOrCursor = /\x1b\[\?[0-9;]+[hl]|\x1b\[\d+;\d+H/.test(raw);
  const vt = hasModesOrCursor ? raw.replace(/\r?\n$/, '') : normalizeVt(raw).replace(/\n/g, '\r\n');

  if (term.hasSelection()) {
    state.pendingPaint = data;
    return;
  }
  state.lastCapture = data;
  state.lastSourceCols = Number(data.cols) || 0;
  state.lastOwner = data.owner || '';
  if (fitTerminal()) {
    scheduleSyncTerminalSize(80);
  }
  const cols = term.cols;
  if (!force && vt === state.lastVt && cols === state.lastCols) {
    return;
  }

  state.lastVt = vt;
  state.lastCols = cols;
  writeTerminal(term, vt, true);

  $('terminal-empty').classList.toggle('hidden', vt.length > 0);
  if (!vt) setTerminalEmptyState(t('noOutputYet'));
}

/* ------------------------------------------------------------------ */
/* Board polling                                                       */
/* ------------------------------------------------------------------ */
let boardTimer: number | undefined;
let boardSpinTimer: number | undefined;

function scheduleBoard(delay: number) {
  clearTimeout(boardTimer);
  boardTimer = setTimeout(pollBoard, delay);
}

async function pollBoard(force = false) {
  if (state.boardInFlight) {
    if (force) state.pendingForce = true;
    return;
  }
  state.boardInFlight = true;
  if (force) {
    state.etag = '';
    const btn = $('refresh-btn');
    btn.classList.remove('spinning');
    void btn.offsetWidth;
    btn.classList.add('spinning');
  }
  const requestScope = state.scope;
  const convId = getConversationId();
  const version = state.boardVersion;
  const isCurrentRequest = () => version === state.boardVersion
    && requestScope === state.scope && convId === getConversationId();
  const query = new URLSearchParams({ scope: requestScope });
  if (convId) query.set('conversationId', convId);
  if (state.etag) query.set('etag', state.etag);

  try {
    const data = await getJson(`${API.board}?${query.toString()}`);
    if (!isCurrentRequest()) {
      state.pendingForce = true;
      return;
    }
    state.lastOk = Date.now();
    state.lastError = '';
    if (!data || data.unchanged) {
      state.loaded = true;
      renderLive();
      renderEmptyStates();
      if (!state.selectedId) renderDetail();
      return;
    }
    state.etag = data.etag || '';
    state.loaded = true;
    if (typeof data.conversationId === 'string' && data.conversationId) {
      backendConversationId = data.conversationId;
    }
    if (typeof data.hostName === 'string' && data.hostName.trim() && !state.hostName) {
      state.hostName = data.hostName.trim();
    }
    if (typeof data.hostLocale === 'string' && data.hostLocale.trim()) {
      applyHostLocale(data.hostLocale);
    }
    if (data.hostTheme && typeof data.hostTheme === 'object') {
      applyThemeChange(data.hostTheme);
    }
    if (typeof data.homeDir === 'string') {
      state.homeDir = data.homeDir;
    }
    state.counts = {
      conv: Number(data.counts?.conv) || 0,
      managed: Number(data.counts?.managed) || 0,
      all: Number(data.counts?.all) || 0,
      activeConv: Number(data.counts?.activeConv ?? data.counts?.conv) || 0,
      activeManaged: Number(data.counts?.activeManaged ?? data.counts?.managed) || 0,
    };
    state.agents = Array.isArray(data.agents) ? data.agents : [];
    if (state.autoManagedFallback && !state.userLockedScope && state.scope === 'managed' && getConversationId() && state.counts.conv > 0) {
      state.autoManagedFallback = false;
      setScope('conv', { userInitiated: false });
      return;
    }
    renderTaskList();
    syncSelection();
    renderLive();
  } catch (err) {
    if (!isCurrentRequest()) {
      state.pendingForce = true;
      return;
    }
    state.lastError = (err as Error | null)?.message || String(err);
    renderLive();
    renderEmptyStates();
    if (!state.selectedId) renderDetail();
  } finally {
    state.boardInFlight = false;
    if (force) {
      clearTimeout(boardSpinTimer);
      boardSpinTimer = setTimeout(() => $('refresh-btn').classList.remove('spinning'), 700);
    }
    if (state.pendingForce) {
      state.pendingForce = false;
      void pollBoard(true);
    } else {
      scheduleBoard(document.hidden ? HIDDEN_POLL_MS : POLL_MS);
    }
  }
}

function renderLive() {
  const live = $('live');
  const label = $('live-label');
  const hidden = document.hidden;
  const stale = !hidden && (!state.lastOk || Date.now() - state.lastOk > STALE_AFTER_MS);
  live.classList.toggle('paused', hidden);
  live.classList.toggle('stale', stale && !hidden);
  label.textContent = hidden ? t('livePaused') : stale ? t('liveReconnecting') : t('liveWord');
  live.title = hidden
    ? t('liveHiddenTitle')
    : stale
      ? t('liveErrorTitle', state.lastError)
      : t('liveAutoTitle');
}

function isExitedAgent(agent: Agent | null) {
  return !agent || agent.status === 'exited' || agent.alive === false;
}

function getVisibleAgents() {
  if (state.showExited) return state.agents;
  return state.agents.filter((a) => !isExitedAgent(a));
}

function getExitedCount() {
  let count = 0;
  for (const agent of state.agents) {
    if (isExitedAgent(agent)) count += 1;
  }
  return count;
}

function setShowExited(show: boolean) {
  saveBool(SHOW_EXITED_KEY, show);
  state.showExited = show;
  queueSaveUiSettings({ showExited: show });
  renderTaskList();
  syncSelection();
}

function renderTaskList() {
  const visible = getVisibleAgents();
  renderCounts(visible);
  renderCards(visible);
  renderEmptyStates(visible);
}

function renderCounts(visible: Agent[]) {
  const convCount = state.showExited ? state.counts.conv : state.counts.activeConv;
  const managedCount = state.showExited ? state.counts.managed : state.counts.activeManaged;
  $('count-conv').textContent = String(convCount);
  $('count-managed').textContent = String(managedCount);
  $('count-all').textContent = String(state.counts.all);
  $('empty-count-managed').textContent = String(managedCount);
  $('empty-count-all').textContent = String(state.counts.all);
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.scope-btn')) {
    btn.setAttribute('aria-pressed', btn.dataset.scope === state.scope ? 'true' : 'false');
  }
  const visibleCount = visible.length;
  const exitedCount = getExitedCount();
  $('list-meta').textContent = visibleCount ? t('listCount', visibleCount) : '';
  $('show-exited').checked = state.showExited;
  $('show-exited-label').textContent = t('exitedLabel', exitedCount);
  const showExitedToggle = state.scope !== 'all' && exitedCount > 0;
  $('show-exited').closest('.exited-toggle')?.classList.toggle('hidden', !showExitedToggle);
}

function doneMark() {
  const span = document.createElement('span');
  span.className = 'done-mark';
  span.title = t('doneWrittenTitle');
  span.innerHTML =
    '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"></path></svg>';
  return span;
}

function canCloseAgent(agent: Agent | null) {
  if (!agent || agent.managed === false || isExitedAgent(agent)) return false;
  const st = effectiveStatus(agent);
  if (st === 'closing' || st === 'restoring') return false;
  return !!(agent.doneDetected || st === 'idle' || st === 'error');
}

function canRestoreExitedAgent(agent: Agent | null) {
  return !!(agent && agent.managed !== false && isExitedAgent(agent) && agent.snapshotAvailable);
}

async function closeSubagent(agent: Agent) {
  if (!canCloseAgent(agent)) return;
  const blockId = agent.blockId;
  if (!blockId || state.closingIds.has(blockId)) return;
  state.closingIds.add(blockId);
  if (state.selectedId === blockId) {
    stopStreamLoop();
  }
  renderTaskList();
  renderDetail();
  let succeeded = false;
  try {
    await postJson(API.action, {
      action: 'close',
      blockId,
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    });
    succeeded = true;
    toast(t('closedSubagentToast', agentLabel(agent)));
    state.etag = '';
    await pollBoard(true);
  } catch (err) {
    toast(t('closeSubagentFailed', (err as Error | null)?.message || String(err)), 'error');
  } finally {
    state.closingIds.delete(blockId);
    if (!succeeded) {
      renderTaskList();
      renderDetail();
    } else {
      renderTaskList();
      renderDetail();
    }
  }
}

async function restoreSubagent(agent: Agent) {
  if (!canRestoreExitedAgent(agent)) return;
  const blockId = agent.blockId;
  if (!blockId || state.restoringIds.has(blockId)) return;
  state.restoringIds.add(blockId);
  renderTaskList();
  renderDetail();
  try {
    const res = await postJson(API.action, {
      action: 'restore',
      blockId,
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    });
    const newBlockId = res?.result?.block_id || res?.result?.blockId || '';
    if (newBlockId) {
      state.pendingFocusBlockId = newBlockId;
      state.focusFallbackTried = false;
    }
    toast(t('restoredSubagentToast', agentLabel(agent)));
    state.etag = '';
    await pollBoard(true);
  } catch (err) {
    toast(t('restoreSubagentFailed', (err as Error | null)?.message || String(err)), 'error');
  } finally {
    state.restoringIds.delete(blockId);
    renderTaskList();
    renderDetail();
  }
}

function doneActionSlot(agent: Agent) {
  const slot = document.createElement('span');
  slot.className = agent.doneDetected ? 'done-slot' : 'done-slot close-only-slot';
  const closing = state.closingIds.has(agent.blockId);
  slot.classList.toggle('closing', closing);

  if (agent.doneDetected) {
    slot.appendChild(doneMark());
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'done-close-btn';
  closeBtn.disabled = closing;
  closeBtn.title = t('closeSubagentTitle');
  closeBtn.setAttribute('aria-label', t('closeSubagentAria', agentLabel(agent)));
  closeBtn.innerHTML =
    '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"></path></svg>';
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void closeSubagent(agent);
  });
  slot.appendChild(closeBtn);
  return slot;
}

function restoreActionSlot(agent: Agent) {
  const slot = document.createElement('span');
  slot.className = 'done-slot restore-slot';
  const restoring = state.restoringIds.has(agent.blockId);
  slot.classList.toggle('closing', restoring);

  if (agent.doneDetected) {
    slot.appendChild(doneMark());
  } else {
    const snapIcon = document.createElement('span');
    snapIcon.className = 'done-mark snap-mark';
    snapIcon.title = t('restoreSubagentTitle');
    snapIcon.innerHTML =
      '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2M3.5 3.5v3h3"></path></svg>';
    slot.appendChild(snapIcon);
  }

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'done-close-btn restore-card-btn';
  restoreBtn.disabled = restoring;
  restoreBtn.title = t('restoreSubagentTitle');
  restoreBtn.setAttribute('aria-label', t('restoreSubagentAria', agentLabel(agent)));
  restoreBtn.innerHTML =
    '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8a4.5 4.5 0 1 0 1.3-3.2M3.5 3.5v3h3"></path></svg>';
  restoreBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void restoreSubagent(agent);
  });
  slot.appendChild(restoreBtn);
  return slot;
}

function buildCard(agent: Agent) {
  const info = statusInfo(effectiveStatus(agent));
  const card = document.createElement('div');
  card.className = 'card';
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.dataset.blockId = agent.blockId;
  card.setAttribute('aria-pressed', agent.blockId === state.selectedId ? 'true' : 'false');

  const top = document.createElement('div');
  top.className = 'card-top';
  const dot = document.createElement('span');
  dot.className = `status-dot ${info.cls}`;
  top.appendChild(dot);

  const label = document.createElement('span');
  label.className = 'card-label';
  label.textContent = agentLabel(agent);
  label.title = agentLabel(agent);
  top.appendChild(label);

  if (agent.agentType) {
    const icon = buildAgentIcon(agent.agentType, 'card');
    if (icon) {
      top.appendChild(icon);
    } else {
      const chip = document.createElement('span');
      chip.className = 'agent-chip';
      chip.textContent = agent.agentType;
      chip.title = agent.agentType;
      top.appendChild(chip);
    }
  }
  if (canCloseAgent(agent)) {
    top.appendChild(doneActionSlot(agent));
  } else if (canRestoreExitedAgent(agent)) {
    top.appendChild(restoreActionSlot(agent));
  } else if (agent.doneDetected) {
    top.appendChild(doneMark());
  }
  card.appendChild(top);

  const summary = agentTask(agent);
  if (summary) {
    const task = document.createElement('span');
    task.className = 'card-task';
    task.textContent = summary;
    task.title = summary;
    card.appendChild(task);
  }

  const foot = document.createElement('div');
  foot.className = 'card-foot';
  const st = document.createElement('span');
  st.className = `card-status ${info.cls}`;
  st.textContent = info.label;
  foot.appendChild(st);
  if (agent.cwd) {
    const displayCwd = formatCwd(agent.cwd);
    const cwd = document.createElement('span');
    cwd.className = 'card-cwd';
    cwd.textContent = displayCwd === '~' ? '~' : (displayCwd.split(/[\\/]/).filter(Boolean).pop() || displayCwd);
    cwd.title = displayCwd;
    foot.appendChild(cwd);
  }
  const time = document.createElement('span');
  time.className = 'card-time';
  time.textContent = timeAgo(agent.updatedAt || agent.createdAt);
  foot.appendChild(time);
  card.appendChild(foot);
  return card;
}

function renderCards(visible: Agent[]) {
  const list = $('cards');
  const sig = visible
    .map((a) =>
      [
        a.blockId,
        a.status,
        a.alive === false ? '0' : '1',
        a.agentType,
        agentLabel(a),
        agentTask(a),
        formatCwd(a.cwd),
        a.doneDetected ? '1' : '0',
        a.managed === false ? '0' : '1',
        a.snapshotAvailable ? '1' : '0',
        a.restoredFrom ? '1' : '0',
        state.closingIds.has(a.blockId) ? '1' : '0',
        state.restoringIds.has(a.blockId) ? '1' : '0',
      ].join('\u0001'),
    )
    .join('\u0002');
  if (sig === state.cardSig) {
    for (const [id, card] of state.cardNodes) {
      const sel = id === state.selectedId;
      card.classList.toggle('selected', sel);
      card.setAttribute('aria-pressed', sel ? 'true' : 'false');
    }
    return;
  }
  state.cardSig = sig;

  const scroller = $('task-list');
  const keepTop = scroller.scrollTop;
  const frag = document.createDocumentFragment();
  state.cardNodes.clear();
  for (const agent of visible) {
    const card = buildCard(agent);
    card.classList.toggle('dim', isExitedAgent(agent));
    card.classList.toggle('selected', agent.blockId === state.selectedId);
    card.addEventListener('click', () => selectAgent(agent.blockId));
    card.addEventListener('keydown', (event) => {
      if (event.target !== card) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        void selectAgent(agent.blockId);
      }
    });
    state.cardNodes.set(agent.blockId, card);
    frag.appendChild(card);
  }
  list.replaceChildren(frag);
  scroller.scrollTop = keepTop;
}

function renderEmptyStates(visible = getVisibleAgents()) {
  const hiddenExited = state.showExited ? 0 : getExitedCount();
  const empty = visible.length === 0;
  const errored = !!state.lastError;
  const settled = state.loaded || errored;
  $('list-skeleton').classList.toggle('hidden', settled);
  $('list-error').classList.toggle('hidden', !errored || (state.loaded && !empty));
  $('list-error-body').textContent = state.lastError
    ? t('requestFailed', state.lastError)
    : t('confirmSidecarRunning');
  const showEmpty = settled && empty && !errored;
  const onlyHiddenExited = showEmpty && hiddenExited > 0;
  const showConv = showEmpty && !onlyHiddenExited && state.scope === 'conv';
  const showOther = showEmpty && (onlyHiddenExited || state.scope !== 'conv');
  $('list-empty-conv').classList.toggle('hidden', !showConv);
  $('list-empty-other').classList.toggle('hidden', !showOther);
  $('root').classList.toggle('no-tasks', showEmpty);
  $('root').classList.toggle('has-hidden-exited', hiddenExited > 0);
  const showExitedBtn = $('empty-show-exited-btn');
  if (onlyHiddenExited) {
    $('list-empty-other-title').textContent = t('noActiveTasks');
    $('list-empty-other-body').textContent = t('hiddenExitedBody', hiddenExited);
    showExitedBtn.textContent = t('showExitedBtn', hiddenExited);
    showExitedBtn.classList.remove('hidden');
  } else if (showOther) {
    $('list-empty-other-title').textContent = t('noMatchingSubagents');
    $('list-empty-other-body').textContent =
      state.scope === 'managed'
        ? t('noMatchingManagedBody')
        : t('noMatchingAllBody');
    showExitedBtn.classList.add('hidden');
  } else {
    showExitedBtn.classList.add('hidden');
  }
}

/* ------------------------------------------------------------------ */
/* Selection + detail                                                  */
/* ------------------------------------------------------------------ */
function findAgent(blockId: string | undefined) {
  return state.agents.find((a) => a.blockId === blockId) || null;
}

function findVisibleAgent(blockId: string) {
  return getVisibleAgents().find((a) => a.blockId === blockId) || null;
}

function scrollCardIntoView(blockId: string) {
  if (!blockId) return;
  const card = state.cardNodes.get(blockId);
  if (!card) return;
  requestAnimationFrame(() => {
    try {
      card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {}
  });
}

function statusPriority(agent: Agent | null) {
  switch (agent?.status) {
    case 'waiting_approval':
      return 4;
    case 'busy':
      return 3;
    case 'idle':
      return 2;
    default:
      return agent?.alive && agent?.status !== 'exited' ? 1 : 0;
  }
}

function pickPreferredAgent(agents: Agent[], convId: string) {
  if (!Array.isArray(agents) || agents.length === 0) return null;
  let best = agents[0];
  let bestScore = -1;
  for (const agent of agents) {
    const convMatch = convId && agent.conversationId === convId ? 10 : 0;
    const score = convMatch + statusPriority(agent);
    if (score > bestScore) {
      bestScore = score;
      best = agent;
    }
  }
  return best;
}

let captureTimer: number | undefined;

function stopStreamLoop() {
  state.streamGen += 1;
  if (state.streamAbort) {
    try { state.streamAbort.abort(); } catch {}
    state.streamAbort = null;
  }
  clearTimeout(captureTimer);
}

async function selectAgent(blockId: string, { auto = false } = {}) {
  if (state.selectedId === blockId) {
    const cur = state.selected;
    const curStatus = effectiveStatus(cur);
    const interactive = !!cur && cur.alive && curStatus !== 'exited' && curStatus !== 'closing' && curStatus !== 'restoring';
    if (!auto && interactive) state.term?.focus();
    if (interactive) void reenterTerminalView({ force: true, restartStream: false });
    return;
  }
  stopStreamLoop();
  clearBurstTimers();
  clearTimeout(state.resizeTimer);
  state.resizeGen += 1;
  state.reenterPromise = null;
  state.selectedId = blockId;
  state.selected = findAgent(blockId);
  state.selectedStale = false;
  state.streamMode = false;
  state.streamSeq = 0;
  state.streamUpdatedAt = 0;
  state.pendingInput = '';
  state.lastHoverSent = '';
  state.wheelAcc = 0;
  state.lastVt = '';
  state.lastCols = 0;
  state.lastSourceCols = 0;
  state.lastOwner = '';
  state.lastResizeKey = '';
  state.lastBlockThemeKey = '';
  state.lastCapture = null;
  state.pendingPaint = null;
  state.captureAt = 0;
  state.follow = true;
  $('autoscroll').checked = true;
  if (state.term) {
    writeTerminal(state.term, '', true, false);
  }
  $('terminal-empty').classList.remove('hidden');
  const initialStatus = effectiveStatus(state.selected);
  setTerminalEmptyState(
    initialStatus === 'restoring' ? t('hintRestoring') : t('waitingTerminalOutput'),
    { showSpinner: initialStatus === 'restoring' },
  );
  $('capture-status').textContent = '';
  updateToBottom();
  for (const [id, card] of state.cardNodes) {
    card.classList.toggle('selected', id === blockId);
    card.setAttribute('aria-pressed', id === blockId ? 'true' : 'false');
  }
  renderDetail();
  if (state.selected && isExitedAgent(state.selected)) {
    return;
  }
  try {
    await ensureGhostty();
  } catch (err) {
    if (state.selectedId === blockId) {
      $('terminal-empty').classList.remove('hidden');
      setTerminalEmptyState(t('terminalLoadFailed', String((err as Error | null)?.message || err).slice(0, 80)));
    }
    return;
  }
  if (state.selectedId !== blockId) return;
  const term = ensureTerminal();
  fitTerminal();
  refreshCaptureStatus();
  if (!auto) term.focus();
  const resizeRes = await syncTerminalSize({ force: true, claim: true, rehydrateOnChange: false });
  if (state.selectedId !== blockId) return;
  if (resizeRes?.applied && (resizeRes.claimed || resizeRes.sizeChanged)) {
    await new Promise((r) => setTimeout(r, 140));
    if (state.selectedId !== blockId) return;
  }
  void startStreamLoop();
}

function focusPendingAgent() {
  if (!state.pendingFocusBlockId) return false;
  const target = findAgent(state.pendingFocusBlockId);
  if (!target) return false;
  state.pendingFocusBlockId = '';
  state.focusFallbackTried = false;
  if (!state.showExited && isExitedAgent(target)) {
    state.showExited = true;
    renderTaskList();
  }
  if (state.selectedId === target.blockId) {
    state.selected = target;
    renderDetail();
  }
  void selectAgent(target.blockId, { auto: true });
  scrollCardIntoView(target.blockId);
  return true;
}

function syncSelection() {
  if (focusPendingAgent()) return;
  if (state.pendingFocusBlockId) {
    if (state.loaded && state.scope === 'conv' && !state.focusFallbackTried) {
      state.focusFallbackTried = true;
      setScope('managed', { userInitiated: false });
      return;
    }
    if (state.loaded) {
      state.pendingFocusBlockId = '';
    }
  }

  const visible = getVisibleAgents();
  const found = state.selectedId ? findVisibleAgent(state.selectedId) : null;
  const wasStale = state.selectedStale;
  if (found) {
    state.selected = found;
    state.selectedStale = false;
    if (wasStale) void startStreamLoop();
    renderDetail();
    return;
  }

  if (visible.length > 0) {
    const preferred = pickPreferredAgent(visible, getConversationId());
    if (preferred) {
      void selectAgent(preferred.blockId, { auto: true });
      scrollCardIntoView(preferred.blockId);
      return;
    }
  }

  if (state.selectedId) {
    stopStreamLoop();
    state.selectedId = '';
    state.selected = null;
    state.selectedStale = false;
  }
  renderDetail();
}

function renderDetail() {
  const agent = state.selected;
  const emptyEl = $('detail-empty');
  const bodyEl = $('detail-body');
  if (!agent) {
    bodyEl.classList.add('hidden');
    emptyEl.classList.remove('hidden');
    const visibleCount = getVisibleAgents().length;
    const hiddenExited = state.showExited ? 0 : getExitedCount();
    if (state.lastError && state.agents.length === 0) {
      $('detail-empty-title').textContent = t('sidecarOfflineTitle');
      $('detail-empty-body').textContent = state.lastError;
    } else if (state.loaded && visibleCount === 0 && hiddenExited > 0) {
      $('detail-empty-title').textContent = t('noActiveTasks');
      $('detail-empty-body').textContent = t('detailHiddenExitedBody', hiddenExited);
    } else if (state.loaded && visibleCount === 0) {
      $('detail-empty-title').textContent = t('noAvailableTasks');
      $('detail-empty-body').textContent = t('noAvailableTasksBody');
    } else {
      $('detail-empty-title').textContent = t('selectTaskTitle');
      $('detail-empty-body').textContent = t('selectTaskBody');
    }
    return;
  }
  emptyEl.classList.add('hidden');
  bodyEl.classList.remove('hidden');

  const effStatus = effectiveStatus(agent);
  const info = statusInfo(effStatus);
  const badge = $('detail-badge');
  badge.className = `badge ${info.cls}`;
  badge.textContent = state.selectedStale ? t('badgeOffline', info.label) : info.label;

  $('detail-label').textContent = agentLabel(agent);
  const detailAgent = $('detail-agent');
  const agentType = String(agent.agentType || '').trim();
  const detailIcon = buildAgentIcon(agentType, 'inline');
  detailAgent.textContent = '';
  detailAgent.replaceChildren?.();
  if (detailIcon) {
    detailAgent.className = 'agent-chip agent-chip-with-icon';
    detailAgent.title = agentType;
    const textEl = document.createElement('span');
    textEl.className = 'agent-chip-label';
    textEl.textContent = agentType;
    detailAgent.appendChild(detailIcon);
    detailAgent.appendChild(textEl);
  } else {
    detailAgent.className = 'agent-chip';
    detailAgent.title = agentType;
    detailAgent.textContent = agentType;
  }
  detailAgent.classList.toggle('hidden', !agentType);
  const displayCwd = formatCwd(agent.cwd);
  $('meta-cwd').textContent = displayCwd;
  $('meta-cwd').title = agent.cwd || '';

  const detailHead = $('detail-head') || document.querySelector('.detail-head');
  const panel = document.querySelector('.terminal-panel');
  const waiting = effStatus === 'waiting_approval';
  const closingStatus = effStatus === 'closing';
  const restoringStatus = effStatus === 'restoring';
  const gone = agent.status === 'exited' || !agent.alive;
  const inactive = gone || closingStatus || restoringStatus || state.selectedStale;
  detailHead?.classList?.toggle('is-waiting', waiting);
  panel?.classList?.toggle('is-waiting', waiting);
  panel?.classList?.toggle('is-inactive', inactive);
  $('terminal-host')?.classList?.toggle('is-inactive', inactive);
  if (inactive) {
    state.term?.blur?.();
  }

  const autoscrollInput = $('autoscroll');
  if (autoscrollInput) {
    autoscrollInput.disabled = inactive;
    autoscrollInput.closest?.('.switch')?.classList?.toggle('is-disabled', inactive);
  }

  const restorable = canRestoreExitedAgent(agent);
  const restoring = state.restoringIds.has(agent.blockId);
  const restoreBtn = $('restore-btn');
  if (restoreBtn) {
    restoreBtn.classList.toggle('hidden', !restorable || restoring);
    restoreBtn.disabled = restoring;
    const labelSpan = restoreBtn.querySelector?.('[data-i18n="restoreSubagent"]');
    if (labelSpan) labelSpan.textContent = restoring ? t('restoringSubagent') : t('restoreSubagent');
  }

  if (restoringStatus) {
    if (state.term && gone) {
      writeTerminal(state.term, '', true, false);
    }
    if (!$('terminal-empty').classList.contains('hidden') || gone) {
      $('terminal-empty').classList.remove('hidden');
      setTerminalEmptyState(t('hintRestoring'), { showSpinner: true });
    }
    if (gone) $('capture-status').textContent = '';
  } else if (closingStatus) {
    $('capture-status').textContent = '';
  } else if (gone) {
    if (state.term) {
      writeTerminal(state.term, '', true, false);
    }
    $('terminal-empty').classList.remove('hidden');
    setTerminalEmptyState(restorable ? t('exitedSnapshotReady') : t('exitedNoOutput'), { showSpinner: false });
    $('capture-status').textContent = '';
  }

  const hint = $('term-hint');
  hint.className = 'term-hint';
  if (waiting) {
    hint.textContent = t('hintApproval');
    hint.classList.add('warn');
  } else if (closingStatus) {
    hint.textContent = t('hintClosing');
    hint.classList.add('readonly');
  } else if (restoringStatus) {
    hint.textContent = t('hintRestoring');
    hint.classList.add('readonly');
  } else if (gone) {
    hint.textContent = t('hintExited');
    hint.classList.add('readonly');
  } else {
    hint.textContent = '';
    hint.classList.add('hidden');
  }
}

/* ------------------------------------------------------------------ */
/* Live streaming + Capture fallback                                   */
/* ------------------------------------------------------------------ */
function scheduleCapture(delay: number) {
  clearTimeout(captureTimer);
  captureTimer = setTimeout(pollCapture, delay);
}

async function startStreamLoop() {
  const agent = state.selected;
  if (!agent || state.selectedStale || document.hidden) return;
  if (agent.status === 'exited' || !agent.alive) {
    state.streamMode = false;
    $('terminal-empty').classList.remove('hidden');
    const restoring = state.restoringIds.has(agent.blockId);
    setTerminalEmptyState(
      restoring ? t('hintRestoring') : (canRestoreExitedAgent(agent) ? t('exitedSnapshotReady') : t('exitedNoOutput')),
      { showSpinner: restoring },
    );
    return;
  }
  if (!agent.sessionId) {
    state.streamMode = false;
    void pollCapture();
    return;
  }

  stopStreamLoop();
  const gen = state.streamGen;
  const targetId = agent.blockId;
  const targetSid = agent.sessionId;
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  state.streamAbort = ac;
  state.streamSeq = 0;
  state.streamMode = true;

  while (gen === state.streamGen && state.selectedId === targetId && !state.selectedStale && !document.hidden) {
    try {
      const query = new URLSearchParams({
        blockId: targetId,
        sessionId: targetSid,
        seq: String(state.streamSeq),
        waitMs: '15000',
      });
      const data = await getJson(`${API.stream}?${query.toString()}`, {
        timeoutMs: 22000,
        signal: ac?.signal,
      });
      if (gen !== state.streamGen || state.selectedId !== targetId) return;

      if (data?.supported === false) {
        state.streamMode = false;
        void pollCapture();
        return;
      }

      state.streamSeq = Number(data.seq) || state.streamSeq;
      const prevOwner = state.lastOwner;
      const prevSourceCols = state.lastSourceCols;
      state.lastOwner = data.owner || '';
      state.lastSourceCols = Number(data.cols) || 0;
      const term = ensureTerminal();
      if (fitTerminal()) {
        refreshCaptureStatus();
        scheduleSyncTerminalSize(60);
      }

      if (data.reset) {
        const initial = String(data.chunk || '').replace(/\r?\n$/, '');
        writeTerminal(term, initial, true);
        const stillRestoring = !initial && effectiveStatus(state.selected) === 'restoring';
        $('terminal-empty').classList.toggle('hidden', initial.length > 0);
        if (!initial) {
          setTerminalEmptyState(stillRestoring ? t('hintRestoring') : t('noOutputYet'), { showSpinner: stillRestoring });
        }
        renderStreamStatus(data.owner, data.cols, Date.now());
      } else if (data.chunk) {
        writeTerminal(term, String(data.chunk));
        $('terminal-empty').classList.add('hidden');
        renderStreamStatus(data.owner, data.cols, Date.now());
      } else if (state.lastSourceCols !== prevSourceCols || state.lastOwner !== prevOwner) {
        renderStreamStatus(data.owner, data.cols, state.streamUpdatedAt || Date.now());
      }

      if (data.closed || data.exitCode != null) {
        if (data.exitCode != null) {
          $('capture-status').textContent = t('exitedWithCode', data.exitCode);
        }
        return;
      }
    } catch (err) {
      if (gen !== state.streamGen || ac?.signal?.aborted) return;
      $('capture-status').textContent = t('retryingConnection', String((err as Error).message || err).slice(0, 60));
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

async function pollCapture() {
  const agent = state.selected;
  if (!agent) return;
  if (state.selectedStale || state.streamMode) return;
  if (state.captureInFlight || document.hidden) {
    scheduleCapture(document.hidden ? HIDDEN_POLL_MS : CAPTURE_MS);
    return;
  }
  state.captureInFlight = true;
  try {
    const query = new URLSearchParams({ mode: 'vt', blockId: agent.blockId });
    if (agent.sessionId) query.set('sessionId', agent.sessionId);
    const data = await getJson(`${API.capture}?${query.toString()}`);
    if (state.selectedId === agent.blockId && !state.streamMode && data) {
      state.captureLineCount = Number(data.lineCount) || 0;
      state.captureTruncated = !!data.truncated;
      state.captureAt = toMs(data.capturedAt) || Date.now();
      paintVt(data);
      renderCaptureFallbackStatus();
    }
  } catch (err) {
    if (state.selectedId === agent.blockId) {
      $('capture-status').textContent = t('captureFailed', String((err as Error).message || err).slice(0, 80));
    }
  } finally {
    state.captureInFlight = false;
    if (!state.streamMode) {
      scheduleCapture(document.hidden ? HIDDEN_POLL_MS : CAPTURE_MS);
    }
  }
}

function updateToBottom() {
  const term = state.term;
  if (!term) {
    $('to-bottom').classList.add('hidden');
    return;
  }
  const buf = term.buffer.active;
  if (buf.type === 'alternate') {
    $('to-bottom').classList.add('hidden');
    return;
  }
  $('to-bottom').classList.toggle('hidden', state.follow || term.getViewportY() === 0 || term.getScrollbackLength() === 0);
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */
function setScope(scope: BoardScope, { userInitiated = true } = {}) {
  if (userInitiated) {
    state.userLockedScope = true;
    state.autoManagedFallback = false;
  }
  if (scope === state.scope) return;
  state.scope = scope;
  reloadBoard();
}

function reloadBoard() {
  state.boardVersion += 1;
  state.etag = '';
  state.agents = [];
  state.loaded = false;
  state.lastError = '';
  renderTaskList();
  syncSelection();
  void pollBoard(true);
}

function bind() {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.scope-btn')) {
    btn.addEventListener('click', () => setScope(btn.dataset.scope as BoardScope, { userInitiated: true }));
  }
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-scope-jump]')) {
    btn.addEventListener('click', () => setScope(btn.dataset.scopeJump as BoardScope, { userInitiated: true }));
  }
  $('refresh-btn').addEventListener('click', () => pollBoard(true));
  $('retry-btn').addEventListener('click', () => pollBoard(true));
  $('empty-refresh-btn').addEventListener('click', () => pollBoard(true));
  $('show-exited').addEventListener('change', (e) => setShowExited((e.target as HTMLInputElement).checked));
  $('empty-show-exited-btn').addEventListener('click', () => setShowExited(true));

  const followBottom = () => {
    state.follow = true;
    $('autoscroll').checked = true;
    if (state.term) setTerminalViewport(state.term, 0);
    updateToBottom();
  };

  $('to-bottom').addEventListener('click', followBottom);
  $('restore-btn')?.addEventListener('click', () => {
    if (state.selected) void restoreSubagent(state.selected);
  });
  $('autoscroll').addEventListener('change', (e) => {
    if ((e.target as HTMLInputElement).disabled) return;
    state.follow = (e.target as HTMLInputElement).checked;
    if (state.follow) followBottom();
    else updateToBottom();
  });
  $('font-dec').addEventListener('click', () => adjustFontSize(-1));
  $('font-reset').addEventListener('click', () => adjustFontSize(null));
  $('font-inc').addEventListener('click', () => adjustFontSize(1));
  $('line-dec').addEventListener('click', () => adjustLineHeight(-LINE_HEIGHT_STEP));
  $('line-reset').addEventListener('click', () => adjustLineHeight(null));
  $('line-inc').addEventListener('click', () => adjustLineHeight(LINE_HEIGHT_STEP));
  $('settings-reset-all').addEventListener('click', () => resetAllSettings());
  $('settings-btn').addEventListener('click', () => setSettingsOpen(!state.settingsOpen));

  document.addEventListener('mousedown', (event) => {
    if (!state.settingsOpen) return;
    const popover = $('settings-popover');
    const btn = $('settings-btn');
    if (popover.contains(event.target as Node) || btn.contains(event.target as Node)) return;
    setSettingsOpen(false);
  }, true);

  document.addEventListener('keydown', (event) => {
    if (state.settingsOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSettingsOpen(false);
      $('settings-btn').focus();
    }
  }, true);

  new ResizeObserver(() => {
    if (state.term) handleTerminalResize();
  }).observe($('terminal-host'));

  $('terminal-host').addEventListener('pointerdown', () => {
    if (state.selected && state.term && state.lastSourceCols && state.lastSourceCols !== state.term.cols) {
      void reenterTerminalView({ force: true, restartStream: false });
    }
  });

  window.addEventListener('focus', () => {
    if (!document.hidden && Object.keys(state.settingsPendingPatch).length === 0) {
      void loadUiSettings();
    }
    if (state.selected && !document.hidden) {
      void reenterTerminalView({ force: true, restartStream: false });
    }
  });

  window.addEventListener('pagehide', () => {
    flushPendingSettings();
  });

  window.addEventListener('pageshow', () => {
    if (state.selected && !document.hidden) {
      void reenterTerminalView({ force: true, restartStream: true });
    }
  });

  document.addEventListener('visibilitychange', () => {
    renderLive();
    if (document.hidden) {
      flushPendingSettings();
      stopStreamLoop();
    } else {
      if (Object.keys(state.settingsPendingPatch).length === 0) {
        void loadUiSettings();
      }
      void pollBoard();
      if (state.selected) {
        void reenterTerminalView({ force: true, restartStream: true });
      }
    }
  });

  setInterval(() => {
    for (const card of state.cardNodes.values()) {
      const id = card.dataset.blockId;
      const agent = findAgent(id);
      const time = card.querySelector('.card-time');
      if (agent && time) time.textContent = timeAgo(agent.updatedAt || agent.createdAt);
    }
  }, 30_000);
}

function boot() {
  try {
    const path = location.pathname.replace(/\/+$/, '') || '/';
    const isSidebar = path.endsWith('/full');
    $('root').classList.remove('mode-aux');
    $('root').classList.add(isSidebar ? 'mode-sidebar' : 'mode-aux');
    const urlScope = params.get('scope');
    if (isBoardScope(urlScope)) {
      state.scope = urlScope;
      state.userLockedScope = urlScope !== 'conv';
    } else if (isSidebar && !getConversationId()) {
      state.scope = 'managed';
      state.autoManagedFallback = true;
    }
    applyStaticLocale();
    syncScheme();
    bind();
    renderSettingsControls();
    renderTaskList();
    renderDetail();
    void ensureGhostty().catch((err) => {
      toast(t('terminalLoadFailed', String(err?.message || err).slice(0, 80)), 'error');
    });
    void loadUiSettings();
    void pollBoard();
  } catch (err) {
    state.lastError = (err as Error | null)?.message || String(err);
    renderEmptyStates();
    renderLive();
  }
}

boot();
})();
