import plugin = require("@opencode/plugin");
import ui = require("@opencode/ui");

const PLUGIN_ID = "rex-superagent-ui";
const PANEL_ID = "board";
const REX_LOCAL_URL_RE = /^https:\/\/rex-superagent\.local(?:\/|$)/i;

const POLL_INTERVAL_MS = 2500;
const DESKTOP_HEARTBEAT_INTERVAL_MS = 15_000;
const DESKTOP_SESSION_TTL_MS = 45_000;
const RPC_TIMEOUT_S = 5;
const CLEANUP_TIMEOUT_S = 2;
const ENDPOINT_RECHECK_MIN_INTERVAL_MS = 5_000;
const ENDPOINT_RETRY_DELAYS_S = [0.25, 0.6, 1.2];

const GENERIC_LABELS = new Set(["shell", "bash", "zsh", "sh", "terminal", "main", "window"]);

interface BoardAgent {
  blockId: string;
  sessionId: string;
  agentType: string;
  status: string;
  label: string;
  topic: string;
  taskSummary: string;
  cwd: string;
  title: string;
  alive: boolean;
  managed: boolean;
  conversationId: string;
  doneDetected?: boolean;
  snapshotAvailable?: boolean;
}

interface BoardSnapshot {
  ok: boolean;
  rexAvailable?: boolean;
  etag?: string;
  conversationId: string;
  counts: {
    conv: number;
    managed: number;
    all: number;
  };
  agents: BoardAgent[];
}

interface BoardEndpointInfo {
  ok: boolean;
  port: number;
  baseUrl: string;
  url: string;
  rexAvailable: boolean;
  error?: string;
}

interface FocusTarget {
  blockId?: string;
  scope?: "conv" | "managed" | "all";
}

interface SyncTarget {
  server: string;
  directory: string;
  sessionIds: string[];
}

const CENTER_COL = Object.freeze({
  w: "full" as const,
  h: "full" as const,
  pad: 24,
  gap: 10,
  center: true,
  fill: "bg-base" as const,
});

const LOADING_ROW = Object.freeze({
  gap: 8,
  align: "center" as const,
});

const TITLE_TEXT = Object.freeze({
  size: 14,
  weight: "medium" as const,
  color: "text-base" as const,
  textAlign: "center" as const,
});

const BODY_TEXT = Object.freeze({
  size: 12,
  color: "text-weak" as const,
  textAlign: "center" as const,
  maxW: 360,
});

const DETAIL_TEXT = Object.freeze({
  size: 11,
  color: "text-weaker" as const,
  textAlign: "center" as const,
  maxW: 400,
});

function isZhLocale(locale: string): boolean {
  return /^zh(?:$|[-_])/i.test(locale.trim());
}

function agentDisplayName(agent: BoardAgent): string {
  const label = (agent.label || "").trim();
  const topic = (agent.topic || "").trim();
  const title = (agent.title || "").trim();
  if (label && !GENERIC_LABELS.has(label.toLowerCase())) return label;
  return topic || title || label || agent.agentType || agent.blockId;
}

function summarizeAgents(
  agents: readonly BoardAgent[],
  zh: boolean,
): {
  label: string;
  tone?: Tone;
  icon: IconName;
} {
  const waiting = agents.filter((a) => a.status === "waiting_approval").length;
  const errored = agents.filter((a) => a.status === "error").length;
  const busy = agents.filter((a) => a.status === "busy").length;
  const alive = agents.filter((a) => a.alive && a.status !== "exited").length;

  if (waiting > 0) {
    return {
      label: zh
        ? `${waiting} 个子代理等待审批`
        : `${waiting} ${waiting === 1 ? "subagent needs" : "subagents need"} approval`,
      tone: "warning",
      icon: "warning",
    };
  }
  if (errored > 0) {
    return {
      label: zh
        ? `${errored} 个子代理异常`
        : `${errored} ${errored === 1 ? "subagent" : "subagents"} errored`,
      tone: "danger",
      icon: "circle-exclamation",
    };
  }
  if (busy > 0) {
    return {
      label: zh
        ? `${busy} 个子代理运行中`
        : `${busy} ${busy === 1 ? "subagent" : "subagents"} running`,
      icon: "console",
    };
  }
  if (alive > 0) {
    return {
      label: zh
        ? `${alive} 个子代理空闲`
        : `${alive} ${alive === 1 ? "subagent" : "subagents"} idle`,
      tone: "success",
      icon: "circle-check",
    };
  }
  return {
    label: zh
      ? `${agents.length} 个子代理已结束`
      : `${agents.length} ${agents.length === 1 ? "subagent" : "subagents"} finished`,
    tone: "success",
    icon: "console",
  };
}

function statusMeta(
  status: string,
  zh: boolean,
): {
  label: string;
  tone?: Tone;
  icon: IconName;
} {
  switch (status) {
    case "waiting_approval":
      return { label: zh ? "等待审批" : "Needs Approval", tone: "warning", icon: "warning" };
    case "error":
      return { label: zh ? "错误" : "Error", tone: "danger", icon: "circle-exclamation" };
    case "busy":
      return { label: zh ? "运行中" : "Running", icon: "console" };
    case "idle":
      return { label: zh ? "空闲" : "Idle", tone: "success", icon: "circle-check" };
    default:
      return { label: zh ? "已退出" : "Exited", icon: "console" };
  }
}

function normalizeResolvedColor(raw: string): string {
  const trimmed = raw.trim();
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed) && trimmed.slice(7).toLowerCase() === "ff") {
    return trimmed.slice(0, 7);
  }
  return trimmed;
}

const THEME_TOKEN_MAP: ReadonlyArray<readonly [string, SemanticToken]> = [
  ["--background", "bg-base"],
  ["--foreground", "text-base"],
  ["--card", "surface-1"],
  ["--card-border", "border-base"],
  ["--secondary", "surface-2"],
  ["--secondary-foreground", "text-weak"],
  ["--muted", "bg-weak"],
  ["--muted-foreground", "text-weak"],
  ["--placeholder", "text-weaker"],
  ["--border", "border-weak"],
  ["--primary", "accent"],
  ["--primary-foreground", "text-on-accent"],
  ["--error", "status-danger"],
];

const UI_FONT_FALLBACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif';
const MONO_FONT_FALLBACK =
  'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

function cssFontStack(name: string, fallback: string): string {
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  const head =
    /^["']/.test(trimmed) || trimmed.includes(",")
      ? trimmed
      : /\s/.test(trimmed)
        ? `"${trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
        : trimmed;
  return `${head}, ${fallback}`;
}

function collectThemeVariables(Theme: ThemeService): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [cssKey, token] of THEME_TOKEN_MAP) {
    try {
      const value = normalizeResolvedColor(Theme.Resolve(token));
      if (value) vars[cssKey] = value;
    } catch {
      // ignore unsupported token on older host
    }
  }
  try {
    const sans = Theme.Font("sans");
    if (sans.trim()) vars["--font-family"] = cssFontStack(sans, UI_FONT_FALLBACK);
  } catch {
    // ignore
  }
  try {
    const mono = Theme.Font("mono");
    if (mono.trim()) vars["--terminal-font-family"] = cssFontStack(mono, MONO_FONT_FALLBACK);
  } catch {
    // ignore
  }
  return vars;
}

function buildInjectScript(
  hostPayload: {
    host: string;
    conversationId: string;
    locale?: string;
    blockId?: string;
    scope?: "conv" | "managed" | "all";
  },
  themePayload: {
    scheme: "light" | "dark";
    cssVariables: Record<string, string>;
  },
): string {
  const hostArgJson = JSON.stringify(hostPayload);
  const themeArgJson = JSON.stringify(themePayload);
  const themeMsgJson = JSON.stringify({ type: "theme-change", payload: themePayload });
  const hostMsgJson = JSON.stringify({ type: "rex-host-context", payload: hostPayload });
  return [
    `if (typeof window.__rexApplyHostContext === "function") { window.__rexApplyHostContext(${hostArgJson}, ${themeArgJson}); }`,
    `else { window.postMessage(${themeMsgJson}, "*"); window.postMessage(${hostMsgJson}, "*"); }`,
  ].join(" ");
}

function parseUrlFocus(href: string): FocusTarget {
  const focus: FocusTarget = {};
  const queryStart = href.indexOf("?");
  if (queryStart < 0) return focus;
  const query = href.slice(queryStart + 1).split("#")[0] || "";
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
    const key = decodeURIComponent(rawKey).trim();
    const val = decodeURIComponent(rawVal).trim();
    if (key === "blockId" && val) focus.blockId = val;
    if (key === "scope" && (val === "conv" || val === "managed" || val === "all")) {
      focus.scope = val;
    }
  }
  return focus;
}

function unwrapRpcOutput<T>(json: unknown): T | null {
  if (!json || typeof json !== "object") return null;
  const rec = json as Record<string, unknown>;
  if ("output" in rec && rec.output && typeof rec.output === "object") {
    return rec.output as T;
  }
  return rec as T;
}

function formatRpcError(res: ServerResponse | null | undefined, fallback: string): string {
  if (!res) return fallback;
  if (res.json && typeof res.json === "object") {
    const rec = res.json as Record<string, unknown>;
    const nested = rec.output && typeof rec.output === "object" ? (rec.output as Record<string, unknown>) : rec;
    if (typeof nested.error === "string" && nested.error.trim()) return nested.error.trim();
    if (typeof rec.message === "string" && rec.message.trim()) {
      return res.status ? `HTTP ${res.status}: ${rec.message.trim()}` : rec.message.trim();
    }
  }
  if (typeof res.error === "string" && res.error.trim()) {
    return res.status ? `HTTP ${res.status}: ${res.error.trim()}` : res.error.trim();
  }
  if (res.status) return `${fallback} (HTTP ${res.status})`;
  return fallback;
}

function collectSyncTargets(Sessions: SessionsService): Map<string, SyncTarget> {
  const grouped = new Map<string, { server: string; directory: string; ids: Set<string> }>();
  const seen: Session[] = [];
  const openSessions = Sessions.Open();
  if (Array.isArray(openSessions)) seen.push(...openSessions);
  const routed = Sessions.Routed();
  if (routed) seen.push(routed);

  for (const session of seen) {
    const sid = (session?.id || "").trim();
    const directory = (session?.directory || "").trim();
    const server = (session?.serverId || "local").trim() || "local";
    if (!sid || !directory) continue;
    const key = `${server}\0${directory}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = { server, directory, ids: new Set<string>() };
      grouped.set(key, entry);
    }
    entry.ids.add(sid);
  }

  const result = new Map<string, SyncTarget>();
  for (const [key, entry] of grouped) {
    result.set(key, {
      server: entry.server,
      directory: entry.directory,
      sessionIds: Array.from(entry.ids).sort(),
    });
  }
  return result;
}

function createWindowClientId(System: SystemService): string {
  try {
    const id = System.RandomId();
    if (id) return id;
  } catch {
    // fall through
  }
  return `win-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const windowHalf = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Theme = ctx.GetService("Theme");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");
  const Embeds = ctx.GetService("Embeds");
  const Popover = ctx.GetService("Popover");

  const isDesktop = App.Platform !== "web";
  const isMac = App.Platform === "macos";
  const windowClientId = createWindowClientId(System);

  const uiChanged = ctx.CreateSignal();

  let disposed = false;
  let snapshot: BoardSnapshot | null = null;
  let lastBoardKey = "";
  let embedId: string | null = null;
  let embedBaseUrl = "";
  let embedStatus: EmbedState["status"] | "idle" = "idle";
  let embedError = "";
  let embedCreating = false;
  let lastEndpointCheckAt = 0;
  let endpointCheckInFlight = false;
  let summaryHadFailure = false;
  let lastPanelWidth = 680;
  let lastPanelHeight = 720;
  let pendingFocus: FocusTarget | null = null;
  let pollInFlight = false;
  let panelActiveSessionId = "";

  const reportedTargets = new Map<string, { server: string; directory: string }>();
  let latestTargets = new Map<string, SyncTarget>();
  let syncInFlight = false;
  let syncPending = false;

  const uiLocale = (): string => {
    try {
      return (App.Locale() || "").trim();
    } catch {
      return "";
    }
  };
  const isZh = (): boolean => isZhLocale(uiLocale());

  const activeSession = (): Session | null => {
    try {
      return Sessions.Routed();
    } catch {
      return null;
    }
  };

  const activeSessionId = (): string => activeSession()?.id ?? "";

  const activeRpcOptions = (sessionOverride?: Session | null): { server?: string; directory?: string; timeout: number } => {
    const sess = sessionOverride ?? activeSession();
    const opts: { server?: string; directory?: string; timeout: number } = { timeout: RPC_TIMEOUT_S };
    if (sess?.serverId) opts.server = sess.serverId;
    if (sess?.directory) opts.directory = sess.directory;
    return opts;
  };

  async function callPluginRpc<T>(
    method: string,
    payload: Record<string, unknown>,
    opts: { server?: string; directory?: string; timeout?: number } = {},
  ): Promise<{ ok: boolean; data: T | null; res: ServerResponse | null }> {
    const basePath = `/api/rpc/${PLUGIN_ID}/${method}`;
    const path = opts.directory
      ? `${basePath}?location%5Bdirectory%5D=${Server.EncodeUri(opts.directory)}`
      : basePath;
    const reqOpts: ServerRequestOptions = { timeout: opts.timeout ?? RPC_TIMEOUT_S };
    if (opts.server) reqOpts.server = opts.server;
    const res = await Server.RequestAsync("POST", path, { input: payload }, reqOpts);
    if (!res?.ok) {
      return { ok: false, data: null, res: res ?? null };
    }
    const data = unwrapRpcOutput<T>(res.json);
    return { ok: Boolean(data), data, res };
  }

  let pillContribution: Contribution | null = null;
  let menuContribution: Contribution | null = null;

  function notifyPanelChanged() {
    uiChanged.Fire();
  }

  function notifySummaryChanged() {
    pillContribution?.Refresh();
    menuContribution?.Refresh();
  }

  function notifyAllChanged() {
    uiChanged.Fire();
    pillContribution?.Refresh();
    menuContribution?.Refresh();
  }

  async function pushContextToEmbed(sessionIdOverride?: string, focusOverride?: FocusTarget | null) {
    if (disposed || !embedId) return;
    const state = Embeds.State(embedId);
    if (state.status !== "ready") return;

    const convId = sessionIdOverride ?? panelActiveSessionId ?? activeSessionId();
    const locale = uiLocale();
    const focus = focusOverride ?? pendingFocus;
    const hostPayload: {
      host: string;
      conversationId: string;
      locale?: string;
      blockId?: string;
      scope?: "conv" | "managed" | "all";
    } = {
      host: "opencode",
      conversationId: convId,
      ...(locale ? { locale } : {}),
      ...(focus?.blockId ? { blockId: focus.blockId } : {}),
      ...(focus?.scope ? { scope: focus.scope } : {}),
    };
    const themePayload = {
      scheme: (Theme.IsDark() ? "dark" : "light") as "light" | "dark",
      cssVariables: collectThemeVariables(Theme),
    };

    try {
      const posted = Embeds.PostMessage(embedId, {
        type: "rex-sync",
        host: hostPayload,
        theme: themePayload,
      });
      if (!posted) {
        await Embeds.EvalAsync(embedId, buildInjectScript(hostPayload, themePayload));
      }
      if (focus) {
        pendingFocus = null;
      }
    } catch {
      // Fallback to EvalAsync if PostMessage threw
      try {
        await Embeds.EvalAsync(embedId, buildInjectScript(hostPayload, themePayload));
        if (focus) pendingFocus = null;
      } catch {
        // embed might still be loading; Changed signal will retry when ready
      }
    }
  }

  function scheduleContextSync(sessionIdOverride?: string) {
    if (disposed) return;
    task.spawn(async () => {
      await pushContextToEmbed(sessionIdOverride);
    });
  }

  function isTransientRpcFailure(
    res: ServerResponse | null,
    data: BoardEndpointInfo | null,
  ): boolean {
    if (data && data.ok === false) return true;
    if (!res) return true;
    if (res.status === 0 || res.status === 400 || res.status === 404 || res.status === 408 || res.status === 429) {
      return true;
    }
    return res.status >= 500;
  }

  async function requestBoardEndpoint(withRetry: boolean): Promise<{
    ok: boolean;
    data: BoardEndpointInfo | null;
    res: ServerResponse | null;
  }> {
    const locale = uiLocale();
    const maxAttempts = withRetry ? ENDPOINT_RETRY_DELAYS_S.length + 1 : 1;
    let lastResult: { ok: boolean; data: BoardEndpointInfo | null; res: ServerResponse | null } = {
      ok: false,
      data: null,
      res: null,
    };
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (disposed) return lastResult;
      lastResult = await callPluginRpc<BoardEndpointInfo>(
        "boardEndpoint",
        { route: "/", ...(locale ? { locale } : {}) },
        activeRpcOptions(),
      );
      if (lastResult.ok && lastResult.data?.ok && lastResult.data?.url) {
        return lastResult;
      }
      const canRetry =
        attempt < maxAttempts - 1 &&
        isTransientRpcFailure(lastResult.res, lastResult.data) &&
        typeof task?.wait === "function";
      if (!canRetry) break;
      await task.wait(ENDPOINT_RETRY_DELAYS_S[attempt]);
    }
    return lastResult;
  }

  async function verifyOrReconnectEmbed(force = false) {
    if (disposed || !isDesktop || embedCreating || endpointCheckInFlight) return;
    if (!embedId) {
      if (embedStatus === "error") {
        await ensureEmbedCreated(true);
      }
      return;
    }
    const st = Embeds.State(embedId);
    if (st.status === "closed" || st.status === "unavailable") return;
    const now = Date.now();
    if (!force && now - lastEndpointCheckAt < ENDPOINT_RECHECK_MIN_INTERVAL_MS) return;

    endpointCheckInFlight = true;
    try {
      const { ok, data } = await requestBoardEndpoint(false);
      if (disposed || !embedId) return;
      if (!ok || !data || !data.ok || !data.url || !data.baseUrl) return;
      lastEndpointCheckAt = Date.now();
      const portChanged = Boolean(embedBaseUrl && data.baseUrl !== embedBaseUrl);
      const needsRecover = st.status === "error" || embedStatus === "error";
      if (portChanged || needsRecover) {
        embedBaseUrl = data.baseUrl;
        embedError = "";
        embedStatus = "loading";
        notifyPanelChanged();
        if (typeof Embeds.Navigate === "function") {
          Embeds.Navigate(embedId, data.url);
        } else {
          await ensureEmbedCreated(true);
        }
        return;
      }
      if (!embedBaseUrl) {
        embedBaseUrl = data.baseUrl;
      }
    } catch {
      // keep current embed state; next focus/reconnect/poll recovery will retry
    } finally {
      endpointCheckInFlight = false;
    }
  }

  async function ensureEmbedCreated(forceRetry = false) {
    if (disposed || !isDesktop) return;
    if (!Embeds.Available()) {
      embedError = isZh()
        ? "当前桌面版本不支持内嵌 Web 视图（Embeds 不可用）。"
        : "Embedded web views are unavailable in this desktop build.";
      embedStatus = "unavailable";
      notifyPanelChanged();
      return;
    }
    if (embedCreating) return;
    const previousId = embedId;
    if (previousId && !forceRetry) {
      const st = Embeds.State(previousId);
      if (st.status !== "closed" && st.status !== "error" && st.status !== "unavailable") {
        embedStatus = st.status;
        if (st.status === "ready") {
          await pushContextToEmbed();
        }
        void verifyOrReconnectEmbed(false);
        return;
      }
    }
    if (previousId) {
      embedId = null;
      embedBaseUrl = "";
      try {
        Embeds.Close(previousId);
      } catch {
        // ignore
      }
    }

    embedCreating = true;
    embedError = "";
    embedStatus = "loading";
    notifyPanelChanged();

    try {
      const { ok, data, res } = await requestBoardEndpoint(true);
      if (disposed) return;

      if (!ok || !data || !data.ok || !data.url) {
        const fallback = isZh() ? "无法获取 Rex 看板服务地址" : "Failed to obtain Rex board server URL";
        embedError = data?.error || formatRpcError(res, fallback);
        embedStatus = "error";
        notifyPanelChanged();
        return;
      }

      const nextEndpoint = data;
      const newEmbedId = await Embeds.CreateAsync({
        url: nextEndpoint.url,
        title: "Rex Subagents",
        width: Math.max(320, lastPanelWidth),
        height: Math.max(320, lastPanelHeight),
        backgroundColor: "bg-base",
      });
      if (disposed) {
        try {
          Embeds.Close(newEmbedId);
        } catch {
          // ignore
        }
        return;
      }
      embedId = newEmbedId;
      embedBaseUrl = nextEndpoint.baseUrl;
      lastEndpointCheckAt = Date.now();
      const st = Embeds.State(newEmbedId);
      embedStatus = st.status;
      embedError = st.error || "";
      notifyPanelChanged();
      if (st.status === "ready") {
        await pushContextToEmbed();
      }
    } catch (err) {
      if (!disposed) {
        embedError = err instanceof Error ? err.message : String(err);
        embedStatus = "error";
        notifyPanelChanged();
      }
    } finally {
      embedCreating = false;
    }
  }

  async function refreshBoardSummary(sessionOverride?: Session | null) {
    if (disposed || pollInFlight) return;
    const sess = sessionOverride ?? activeSession();
    const convId = sess?.id ?? "";
    pollInFlight = true;
    try {
      const { ok, data } = await callPluginRpc<BoardSnapshot>(
        "boardSummary",
        { scope: "conv", conversationId: convId },
        activeRpcOptions(sess),
      );
      if (disposed) return;
      if (!ok || !data || !data.ok) {
        summaryHadFailure = true;
        return;
      }
      const recovered = summaryHadFailure;
      summaryHadFailure = false;
      const next = data;
      const nextKey = `${next.conversationId}|${next.etag || ""}|${next.counts.conv}:${next.counts.managed}:${next.counts.all}|${next.agents.map((a: BoardAgent) => `${a.blockId}:${a.status}:${a.alive ? 1 : 0}`).join(",")}`;
      if (nextKey !== lastBoardKey) {
        lastBoardKey = nextKey;
        snapshot = next;
        notifySummaryChanged();
      }
      if (recovered && (embedId || embedStatus === "error")) {
        void verifyOrReconnectEmbed(true);
      }
    } catch {
      summaryHadFailure = true;
    } finally {
      pollInFlight = false;
    }
  }

  async function sendDesktopSync(
    target: { server: string; directory: string },
    sessionIds: string[],
    timeoutS: number,
  ): Promise<boolean> {
    try {
      const { ok } = await callPluginRpc<{ ok: boolean; activeCount: number }>(
        "syncDesktopSessions",
        {
          clientId: windowClientId,
          sessionIds,
          ttlMs: DESKTOP_SESSION_TTL_MS,
        },
        {
          server: target.server,
          directory: target.directory,
          timeout: timeoutS,
        },
      );
      return ok;
    } catch {
      return false;
    }
  }

  async function flushDesktopSessions() {
    if (disposed || !isDesktop) return;
    if (syncInFlight) {
      syncPending = true;
      return;
    }
    syncInFlight = true;
    try {
      do {
        syncPending = false;
        if (disposed) break;

        const activeSnapshot = new Map(latestTargets);
        const removed: Array<[string, { server: string; directory: string }]> = [];
        for (const [key, prev] of reportedTargets) {
          if (!activeSnapshot.has(key)) {
            removed.push([key, prev]);
          }
        }

        await Promise.allSettled([
          ...Array.from(activeSnapshot.entries(), async ([key, target]) => {
            const ok = await sendDesktopSync(target, target.sessionIds, RPC_TIMEOUT_S);
            if (ok && !disposed) {
              reportedTargets.set(key, { server: target.server, directory: target.directory });
            }
          }),
          ...removed.map(async ([key, prev]) => {
            const ok = await sendDesktopSync(prev, [], RPC_TIMEOUT_S);
            if (ok) {
              reportedTargets.delete(key);
            }
          }),
        ]);
      } while (syncPending && !disposed);
    } finally {
      syncInFlight = false;
    }
  }

  function triggerDesktopSessionSync() {
    if (disposed || !isDesktop) return;
    latestTargets = collectSyncTargets(Sessions);
    task.spawn(flushDesktopSessions);
  }

  function openBoard(sessionIdOverride?: string, focus?: FocusTarget) {
    const targetSessionId = sessionIdOverride || activeSessionId();
    if (!targetSessionId) return;
    panelActiveSessionId = targetSessionId;
    if (focus && (focus.blockId || focus.scope)) {
      pendingFocus = focus;
    }
    const narrow = Layout.Narrow();
    const state = Layout.PanelState(PANEL_ID, targetSessionId);
    const alreadyVisible = !narrow && state === "visible";
    if (!alreadyVisible) {
      Layout.OpenPanel(PANEL_ID, {
        sessionId: targetSessionId,
        mode: narrow ? "open" : "select",
      });
    }
    if (!embedId) {
      task.spawn(async () => {
        await ensureEmbedCreated();
      });
    } else if (focus?.blockId || focus?.scope) {
      task.spawn(async () => {
        await pushContextToEmbed(targetSessionId, focus);
        await verifyOrReconnectEmbed(false);
      });
    } else {
      scheduleContextSync(targetSessionId);
      task.spawn(async () => {
        await verifyOrReconnectEmbed(false);
      });
    }
  }

  function toggleBoard() {
    const targetSessionId = activeSessionId();
    if (!targetSessionId) return;
    const state = Layout.PanelState(PANEL_ID, targetSessionId);
    if (!Layout.Narrow() && state === "visible") {
      Layout.HidePanel(PANEL_ID, { sessionId: targetSessionId });
      return;
    }
    openBoard(targetSessionId);
  }

  // Subscribe to host signals
  Embeds.Changed.Connect((changedId) => {
    if (disposed || changedId !== embedId) return;
    const st = Embeds.State(changedId);
    if (st.status === "closed") {
      embedId = null;
      embedBaseUrl = "";
      embedStatus = "idle";
      embedError = "";
      notifyPanelChanged();
      return;
    }
    const prevStatus = embedStatus;
    const prevError = embedError;
    embedStatus = st.status;
    embedError = st.error || (st.status === "unavailable" ? "Embedded web views are unavailable." : "");
    if (embedStatus !== prevStatus || embedError !== prevError) {
      notifyPanelChanged();
    }
    if (st.status === "ready") {
      task.spawn(async () => {
        await pushContextToEmbed();
      });
    }
  });

  Theme.Changed.Connect(() => {
    if (disposed) return;
    scheduleContextSync();
  });

  App.LocaleChanged.Connect(() => {
    if (disposed) return;
    scheduleContextSync();
    notifyAllChanged();
  });

  Sessions.RoutedChanged.Connect((sess) => {
    if (disposed) return;
    const sid = sess?.id ?? "";
    if (sid) panelActiveSessionId = sid;
    scheduleContextSync(sid);
    triggerDesktopSessionSync();
    task.spawn(async () => {
      await refreshBoardSummary(sess ?? null);
    });
  });

  Sessions.Changed.Connect(() => {
    if (disposed) return;
    triggerDesktopSessionSync();
  });

  Server.Connected.Connect((connected) => {
    if (disposed || !connected) return;
    triggerDesktopSessionSync();
    task.spawn(async () => {
      await refreshBoardSummary();
      await verifyOrReconnectEmbed(true);
    });
  });

  // Periodic board summary polling & desktop session TTL heartbeat
  const pollTimer = setInterval(() => {
    if (disposed) return;
    task.spawn(async () => {
      await refreshBoardSummary();
    });
  }, POLL_INTERVAL_MS);

  const heartbeatTimer = setInterval(() => {
    if (disposed || !isDesktop) return;
    triggerDesktopSessionSync();
  }, DESKTOP_HEARTBEAT_INTERVAL_MS);

  // Initial sync on window mount
  if (isDesktop) {
    triggerDesktopSessionSync();
    task.spawn(async () => {
      await refreshBoardSummary();
    });
  }

  // Cleanup on window close / reload / disable / quit
  ctx.Disposing.Connect(() => {
    disposed = true;
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    if (embedId) {
      const closingId = embedId;
      embedId = null;
      try {
        Embeds.Close(closingId);
      } catch {
        // ignore
      }
    }
    if (isDesktop) {
      const targetsToClear = new Map<string, { server: string; directory: string }>(reportedTargets);
      for (const [key, target] of latestTargets) {
        if (!targetsToClear.has(key)) {
          targetsToClear.set(key, { server: target.server, directory: target.directory });
        }
      }
      reportedTargets.clear();
      latestTargets.clear();
      for (const target of targetsToClear.values()) {
        task.spawn(async () => {
          await sendDesktopSync(target, [], CLEANUP_TIMEOUT_S);
        });
      }
    }
  });

  // Contributions
  ctx.AddPanel({
    id: PANEL_ID,
    title: "Rex Subagents",
    description: isZh()
      ? "实时监控并交互受控 CLI 子代理终端"
      : "Monitor and interact with managed CLI subagent terminals",
    icon: "console",
    order: 35,
    width: 680,
    fallback: true,
    // Launcher entry is contributed via `AddMenuItem({ menu: "session.panel" })` below
    // (for shortcut badge, count detail, and hover prewarm); keep `launcher: false`
    // so the host does not render a duplicate launcher row.
    launcher: false,
    mobile: {
      title: "Rex Subagents",
      order: 35,
      kind: "menu",
      icon: "console",
      cached: true,
    },
    onFocus: (props) => {
      panelActiveSessionId = props.sessionId;
      if (!embedId) {
        task.spawn(async () => {
          await ensureEmbedCreated();
        });
      } else {
        scheduleContextSync(props.sessionId);
        task.spawn(async () => {
          await verifyOrReconnectEmbed(false);
        });
      }
    },
    render: (view, props) => {
      if (props.width > 0) lastPanelWidth = props.width;
      if (props.height > 0) lastPanelHeight = props.height;
      if (props.sessionId && props.sessionId !== panelActiveSessionId) {
        panelActiveSessionId = props.sessionId;
        scheduleContextSync(props.sessionId);
      }
      if (isDesktop && props.active && !embedId && !embedCreating && embedStatus === "idle") {
        task.defer(() => {
          task.spawn(async () => {
            await ensureEmbedCreated();
          });
        });
      }

      const zh = isZh();
      const canMountEmbed = Boolean(
        embedId && embedStatus !== "closed" && embedStatus !== "error" && embedStatus !== "unavailable",
      );

      // Do not wrap `ui.embed` in `view.Memo`: the host clears this surface's mounted-embed
      // guard whenever a render runs without rebuilding `ui.embed`, which hides the CEF tab
      // (freezing frames and resetting hover cursors). Stable node keys preserve the surface.
      if (!isDesktop) {
        return ui.col(CENTER_COL, [
          ui.icon("console", { size: 28, color: "icon-weak" }),
          ui.text(zh ? "Rex Subagents 看板" : "Rex Subagents Board", TITLE_TEXT),
          ui.text(
            zh
              ? "内嵌实时终端面板仅在 OpenCode Desktop 桌面端可用；请在桌面客户端打开，或在本地终端执行 rex 查看子代理状态。"
              : "The embedded live terminal panel is only available in OpenCode Desktop; open it in the desktop app or run rex in your terminal to inspect subagents.",
            BODY_TEXT,
          ),
        ]);
      }

      if (embedError) {
        return ui.col(CENTER_COL, [
          ui.icon("circle-exclamation", { size: 28, tone: "danger" }),
          ui.text(
            zh ? "无法加载 Rex Subagents 面板" : "Failed to load Rex Subagents panel",
            TITLE_TEXT,
          ),
          ui.text(embedError, DETAIL_TEXT),
          ui.button({
            text: zh ? "重试" : "Retry",
            variant: "neutral",
            size: "small",
            onPress: view.Handler(async () => {
              await ensureEmbedCreated(true);
            }),
          }),
        ]);
      }

      if (canMountEmbed && embedId) {
        return ui.col(
          {
            key: "rex-embed-root",
            w: "full",
            h: "full",
            minW: 0,
            minH: 0,
            grow: 1,
            fill: "bg-base",
          },
          [
            ui.embed({
              key: `rex-embed-${embedId}`,
              embed: embedId,
              w: "full",
              h: "full",
              grow: 1,
              radius: props.placement === "mobile" ? 0 : 10,
              label: "Rex Subagents",
            }),
          ],
        );
      }

      return ui.col(CENTER_COL, [
        ui.row(LOADING_ROW, [
          ui.loader({ size: 14 }),
          ui.text(
            zh ? "正在加载 Rex 终端看板…" : "Loading Rex terminal board…",
            { size: 12, color: "text-weak" },
          ),
        ]),
      ]);
    },
  });

  menuContribution = ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: "Rex Subagents",
    description: isZh()
      ? "实时监控并交互受控 CLI 子代理终端"
      : "Monitor and interact with managed CLI subagent terminals",
    icon: "console",
    keybind: `${PLUGIN_ID}.toggle`,
    order: 25,
    opened: (sessionId) => Layout.PanelState(PANEL_ID, sessionId) !== "closed",
    detail: () => {
      const count = snapshot?.counts.conv || snapshot?.counts.managed || 0;
      return count > 0 ? String(count) : undefined;
    },
    hover: () => {
      if (isDesktop && !embedId && !embedCreating && embedStatus === "idle") {
        task.spawn(async () => {
          await ensureEmbedCreated();
        });
      }
    },
    run: (targetSessionId) => {
      openBoard(typeof targetSessionId === "string" && targetSessionId ? targetSessionId : undefined);
    },
  });

  ctx.AddCommand({
    id: "toggle",
    title: isZh() ? "切换 Rex Subagents 面板" : "Toggle Rex Subagents Panel",
    description: isZh()
      ? "打开或隐藏 Rex 子代理实时终端看板"
      : "Show or hide the live Rex subagent terminal board",
    keywords: "rex subagent board terminal",
    group: isZh() ? "视图" : "View",
    section: "terminal",
    bind: isMac ? "ctrl+meta+r" : "ctrl+alt+r",
    slash: { name: "rex-board", after: "terminal" },
    featured: true,
    editable: true,
    requiresSession: true,
    enabled: () => Boolean(activeSession()),
    run: () => {
      toggleBoard();
    },
  });

  ctx.AddCommand({
    id: "open",
    title: isZh() ? "打开 Rex Subagents 面板" : "Open Rex Subagents Panel",
    description: isZh()
      ? "打开侧边栏并聚焦到 Rex 子代理终端看板"
      : "Open the side panel and focus the Rex subagent terminal board",
    keywords: "rex subagent board open",
    group: isZh() ? "视图" : "View",
    section: "terminal",
    requiresSession: true,
    enabled: () => Boolean(activeSession()),
    run: () => {
      openBoard();
    },
  });

  function buildComposerPillModel(convId: string): {
    summary: { label: string; icon: IconName; tone?: Tone };
    rows: ComposerPillRow[];
  } | null {
    if (!snapshot) return null;
    const convAgents = snapshot.agents.filter((a) => !convId || a.conversationId === convId);
    const visibleAgents =
      convAgents.length > 0
        ? convAgents
        : snapshot.agents.filter((a) => a.status === "waiting_approval");
    if (visibleAgents.length === 0) return null;

    const zh = isZh();
    const summary = summarizeAgents(visibleAgents, zh);
    const rows: ComposerPillRow[] = [
      ...visibleAgents.slice(0, 6).map((agent) => {
        const meta = statusMeta(agent.status, zh);
        const targetScope: "conv" | "managed" = agent.conversationId === convId ? "conv" : "managed";
        return {
          id: `agent-${agent.blockId}`,
          label: agentDisplayName(agent),
          icon: meta.icon,
          tone: meta.tone,
          detail: `${agent.agentType || "agent"} · ${meta.label}`,
          run: () => openBoard(convId, { blockId: agent.blockId, scope: targetScope }),
        };
      }),
      {
        id: "open-board",
        label: zh ? "打开 Rex Subagents 面板" : "Open Rex Subagents panel",
        icon: "console",
        run: () => openBoard(convId, { scope: convAgents.length > 0 ? "conv" : "managed" }),
      },
    ];
    return { summary, rows };
  }

  pillContribution = ctx.AddComposerPill({
    id: "subagents",
    order: 10,
    show: (props) => {
      const model = buildComposerPillModel(props.sessionId);
      if (!model) return undefined;
      return {
        label: model.summary.label,
        icon: model.summary.icon,
        tone: model.summary.tone,
        title: "Rex Subagents",
        rows: model.rows,
      };
    },
    // Host 2.6.3 only opens a pill menu when `renderMenu` exists; a `rows`-only
    // pill logs no press handler and does nothing when clicked.
    renderMenu: (view, props) => {
      const model = buildComposerPillModel(props.sessionId);
      if (!model) return null;
      const closeAndRun = (row: ComposerPillRow) =>
        view.Handler(() => {
          try {
            Popover?.Close();
          } catch {
            // ignore hosts without a popover service
          }
          row.run?.();
        });
      const children: UiNode[] = [];
      model.rows.forEach((row, index) => {
        if (row.id === "open-board" && index > 0) {
          children.push(
            ui.col({ key: "rex-pill-divider", w: "full", h: 1, my: 4, fill: "border-weak" }),
          );
        }
        const rowChildren: UiNode[] = [
          ui.icon(row.icon || "console", {
            size: 14,
            ...(row.tone ? { tone: row.tone } : { color: "icon-weak" }),
          }),
          ui.text(row.label, {
            key: `rex-pill-label-${row.id}`,
            size: 13,
            color: "text-base",
            grow: 1,
            minW: 0,
            truncate: true,
          }),
        ];
        if (row.detail) {
          rowChildren.push(
            ui.text(row.detail, {
              key: `rex-pill-detail-${row.id}`,
              size: 13,
              color: "text-muted",
              shrink: true,
              maxW: 120,
              truncate: true,
            }),
          );
        }
        children.push(
          ui.row(
            {
              key: `rex-pill-${row.id}`,
              w: "full",
              h: 28,
              px: 8,
              gap: 8,
              align: "center",
              radius: 4,
              role: "button",
              label: row.detail ? `${row.label} ${row.detail}` : row.label,
              hover: "surface-hover",
              press: "surface-press",
              onPress: closeAndRun(row),
            },
            rowChildren,
          ),
        );
      });
      // Host frame is 320 pt wide with a 4.5 pt inner padding; keep the menu at `full`
      // width so rows never overflow the frame and left/right gutters stay symmetric.
      return ui.col({ key: "rex-pill-menu", w: "full", gap: 0 }, children);
    },
  });

  ctx.AddLinkHandler({
    id: "rex-local",
    priority: 20,
    match: (link) => REX_LOCAL_URL_RE.test(link.href),
    exists: (link) => REX_LOCAL_URL_RE.test(link.href),
    open: (link) => {
      const targetSessionId = link.sessionId || activeSessionId();
      if (!targetSessionId) return;
      const focus = parseUrlFocus(link.href);
      openBoard(targetSessionId, focus);
    },
  });
});

export = windowHalf;
