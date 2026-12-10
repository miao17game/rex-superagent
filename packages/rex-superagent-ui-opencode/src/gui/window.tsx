import {
  Command,
  ComposerPill,
  LinkHandler,
  MenuItem,
  Panel,
  createKeyed,
  usePanel,
  type ComposerPillRow,
  type ComposerPillTone,
  type PanelTab,
} from "@opencode/plugin/gui";
import type { SetupContext } from "@opencode/plugin/gui";
import { Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { RexBoardIpc, type BoardAgent, type BoardSnapshot } from "./contract.ts";
import { RexSubagentsRpc } from "../rpc.ts";

const PANEL_ID = "board";
const REX_LOCAL_URL_RE = /^https:\/\/rex-superagent\.local(?:\/|$)/i;
const DESKTOP_HEARTBEAT_INTERVAL_MS = 15_000;
const DESKTOP_SESSION_TTL_MS = 45_000;
const DESKTOP_SYNC_TIMEOUT_MS = 5_000;
const DESKTOP_CLEANUP_TIMEOUT_MS = 1_500;

function createWindowClientId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return randomUuid;
  return `win-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function createTimeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

const CSS_TOKEN_CANDIDATES: Array<[string, string[]]> = [
  ["--background", ["--v2-background-bg-base", "--background-base"]],
  ["--foreground", ["--v2-text-text-base", "--text-base"]],
  ["--card", ["--v2-background-bg-layer-01", "--surface-raised-base", "--v2-background-bg-base"]],
  ["--card-border", ["--v2-border-border-base", "--border-base"]],
  ["--secondary", ["--v2-background-bg-layer-02", "--surface-base"]],
  ["--secondary-foreground", ["--v2-text-text-muted", "--text-weak"]],
  ["--muted", ["--v2-background-bg-layer-01", "--background-weak"]],
  ["--muted-foreground", ["--v2-text-text-muted", "--text-weak"]],
  ["--placeholder", ["--v2-text-text-faint", "--text-weaker"]],
  ["--border", ["--v2-border-border-muted", "--border-weak-base"]],
  ["--primary", ["--v2-background-bg-accent", "--text-interactive-base"]],
  ["--primary-foreground", ["--v2-text-text-contrast", "--text-on-interactive-base"]],
  ["--error", ["--v2-state-fg-danger", "--text-diff-delete-base"]],
  ["--font-family", ["--font-family-sans"]],
];

function collectThemeVariables(monoFont: string): Record<string, string> {
  const vars: Record<string, string> = {};
  if (typeof document === "undefined") return vars;
  const computed = getComputedStyle(document.documentElement);
  for (const [targetKey, candidates] of CSS_TOKEN_CANDIDATES) {
    for (const srcKey of candidates) {
      const value = computed.getPropertyValue(srcKey).trim();
      if (value) {
        vars[targetKey] = value;
        break;
      }
    }
  }
  if (monoFont) {
    vars["--terminal-font-family"] = monoFont;
  }
  return vars;
}

const GENERIC_LABELS = new Set(["shell", "bash", "zsh", "sh", "terminal", "main", "window"]);

function agentDisplayName(agent: BoardAgent): string {
  const label = agent.label.trim();
  const topic = agent.topic.trim();
  const title = agent.title.trim();
  if (label && !GENERIC_LABELS.has(label.toLowerCase())) return label;
  return topic || title || label || agent.agentType || agent.blockId;
}

function isZhLocale(locale: string): boolean {
  return /^zh(?:$|[-_])/i.test(locale.trim());
}

function summarizeAgents(agents: readonly BoardAgent[], zh: boolean): {
  label: string;
  tone?: ComposerPillTone;
  icon: "console" | "warning" | "circle-exclamation" | "circle-check";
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

function statusMeta(status: string, zh: boolean): { label: string; tone?: ComposerPillTone; icon: "console" | "warning" | "circle-exclamation" | "circle-check" } {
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

export function setupWindow(ctx: SetupContext<any>) {
  const boardIpc = ctx.desktop ? ctx.main(RexBoardIpc) : null;
  const panelKey = `${ctx.id}:${PANEL_ID}`;
  const isMac = typeof navigator !== "undefined" && /(Mac|iPhone|iPad)/i.test(navigator.platform);

  const [snapshot, setSnapshot] = createSignal<BoardSnapshot | null>(null);
  const [embedState, setEmbedState] = createSignal<{ embedId: string; url: string; port: number; pageReady: boolean } | null>(null);
  const [readyEmbedIds, setReadyEmbedIds] = createSignal<ReadonlySet<string>>(new Set());
  const [embedError, setEmbedError] = createSignal<string>("");
  const [overlayFrozen, setOverlayFrozen] = createSignal(false);

  // OpenCode Desktop's Embeds.View excludes `[role="tooltip"]` from auto-covering,
  // so tab-bar tooltips ("关闭标签页 ⌘W", etc.) sit underneath native WebContentsView.
  // Watch for visible tooltips/popovers overlapping the side panel and temporarily
  // toggle `frozen` so OpenCode swaps in the cached JPEG snapshot while hovered.
  let viewBoxRef: HTMLDivElement | undefined;
  if (typeof document !== "undefined") {
    let freezeTimer: ReturnType<typeof setTimeout> | undefined;
    const rectsOverlap = (a: DOMRect, b: DOMRect) =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const syncOverlayFrozen = () => {
      if (!viewBoxRef) {
        setOverlayFrozen(false);
        return;
      }
      const viewRect = viewBoxRef.getBoundingClientRect();
      if (viewRect.width <= 0 || viewRect.height <= 0) {
        setOverlayFrozen(false);
        return;
      }
      const poppers = document.querySelectorAll(
        '[data-popper-positioner]:has([role="tooltip"]), [data-component="tooltip-v2"][data-expanded]',
      );
      let overlaps = false;
      for (let i = 0; i < poppers.length; i++) {
        const el = poppers[i];
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rectsOverlap(viewRect, rect)) {
          overlaps = true;
          break;
        }
      }
      setOverlayFrozen(overlaps);
    };
    const scheduleFreezeCheck = () => {
      clearTimeout(freezeTimer);
      freezeTimer = setTimeout(syncOverlayFrozen, 16);
    };
    const bodyObserver = new MutationObserver(scheduleFreezeCheck);
    bodyObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-expanded", "data-closed"],
    });
    onCleanup(() => {
      clearTimeout(freezeTimer);
      bodyObserver.disconnect();
    });
  }

  const isPageReady = () => {
    const st = embedState();
    return Boolean(st && (st.pageReady || readyEmbedIds().has(st.embedId)));
  };

  async function ensureEmbedReady(conversationId = activeSessionId()) {
    if (!boardIpc) return;
    const initialLocale = uiLocale();
    const res = await boardIpc.ensureEmbed(
      { route: "/full", ...(initialLocale ? { locale: initialLocale } : {}) },
      { signal: ctx.signal },
    );
    if (ctx.signal.aborted) return;
    if (res.pageReady) {
      setReadyEmbedIds((prev) => {
        if (prev.has(res.embedId)) return prev;
        const next = new Set(prev);
        next.add(res.embedId);
        return next;
      });
    }
    setEmbedState((prev) => {
      const mergedReady = res.pageReady || readyEmbedIds().has(res.embedId) || Boolean(prev?.embedId === res.embedId && prev.pageReady);
      return { ...res, pageReady: mergedReady };
    });
    setEmbedError("");
    scheduleHostContextSync(conversationId);
  }

  const activeSessionId = () => ctx.sessions.current()?.id ?? "";
  const uiLocale = () => {
    try {
      const sdkLocale = typeof (ctx as { locale?: { locale?: () => string } }).locale?.locale === "function"
        ? (ctx as { locale: { locale: () => string } }).locale.locale()
        : "";
      if (sdkLocale) return sdkLocale;
    } catch {
      // fall back to DOM lang / navigator
    }
    const docLang = typeof document !== "undefined" ? document.documentElement?.lang?.trim() || "" : "";
    if (docLang) return docLang;
    // Do not fall back to Electron's navigator.language, which reflects OS AppleLanguages
    // (--lang=zh-CN) rather than the OpenCode Desktop UI language.
    return "";
  };
  const isZh = () => isZhLocale(uiLocale());

  async function refreshBoard(conversationId = activeSessionId()) {
    if (!boardIpc) return;
    try {
      const next = await boardIpc.getBoard({ scope: "conv", conversationId }, { signal: ctx.signal });
      if (!ctx.signal.aborted) setSnapshot(next);
    } catch {
      // ignore transient error
    }
  }

  let lastSyncErrorWarned = false;
  async function pushHostContext(
    conversationId = activeSessionId(),
    options?: { blockId?: string; scope?: "conv" | "managed" | "all" },
  ) {
    if (!boardIpc) return;
    try {
      const scheme = ctx.appearance.mode();
      const monoFont = ctx.appearance.font("mono");
      const cssVariables = collectThemeVariables(monoFont);
      const locale = uiLocale();
      const res = await boardIpc.syncContext(
        {
          conversationId,
          scheme,
          cssVariables,
          ...(locale ? { locale } : {}),
          ...(options?.blockId ? { blockId: options.blockId } : {}),
          ...(options?.scope ? { scope: options.scope } : {}),
        },
        { signal: ctx.signal },
      );
      lastSyncErrorWarned = false;
      if (res && res.ok === false && !ctx.signal.aborted) {
        setReadyEmbedIds(new Set<string>());
        setEmbedState(null);
        void ensureEmbedReady(conversationId).catch(() => {});
      }
    } catch (err) {
      if (!ctx.signal.aborted && !lastSyncErrorWarned) {
        lastSyncErrorWarned = true;
        console.warn("[rex-superagent-ui] syncContext failed", err);
      }
    }
  }

  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleHostContextSync(conversationId = activeSessionId()) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      void pushHostContext(conversationId);
    }, 60);
  }

  onCleanup(() => clearTimeout(syncTimer));

  if (boardIpc) {
    onCleanup(
      boardIpc.on("boardUpdated", (next) => {
        setSnapshot(next);
      }),
    );

    onCleanup(
      boardIpc.on("embedReady", (ev) => {
        setReadyEmbedIds((prev) => {
          if (prev.has(ev.embedId)) return prev;
          const next = new Set(prev);
          next.add(ev.embedId);
          return next;
        });
        setEmbedState((prev) => {
          if (prev && prev.embedId === ev.embedId && !prev.pageReady) {
            return { ...prev, pageReady: true };
          }
          return prev;
        });
      }),
    );

    // Pre-warm embed view and backend connection so opening the panel is instant
    void ensureEmbedReady().catch(() => {
      // Panel render will retry and surface error if still failing
    });

    createEffect(() => {
      const convId = activeSessionId();
      const _mode = ctx.appearance.mode();
      const _font = ctx.appearance.font("mono");
      const _locale = uiLocale();
      void _mode;
      void _font;
      void _locale;
      scheduleHostContextSync(convId);
      void refreshBoard(convId);
    });

    if (typeof document !== "undefined") {
      const observer = new MutationObserver(() => {
        scheduleHostContextSync(activeSessionId());
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "data-theme", "data-color-scheme", "class", "lang"],
      });
      onCleanup(() => observer.disconnect());
    }
  }

  // Register active Desktop sessions with each directory's server plugin so server.ts
  // only injects `--detached` for Desktop sessions (and their child sessions), never TUI.
  if (ctx.desktop) {
    type DesktopRpcTarget = {
      client: NonNullable<ReturnType<typeof ctx.sessions.list>[number]["server"]["client"]>;
      directory: string;
    };

    const windowClientId = createWindowClientId();
    const reportedTargets = new Map<string, DesktopRpcTarget>();
    let latestActiveTargets = new Map<string, DesktopRpcTarget & { sessionIds: string[] }>();
    let syncInFlight = false;
    let syncPending = false;
    let cleanedUp = false;

    const collectActiveTargets = () => {
      const grouped = new Map<string, DesktopRpcTarget & { ids: Set<string> }>();
      for (const session of ctx.sessions.list()) {
        const sid = session.id?.trim();
        const directory = session.location?.directory?.trim();
        const server = session.server;
        if (!sid || !directory || !server?.client || server.connected === false) continue;
        const targetKey = `${server.id}\0${directory}`;
        let entry = grouped.get(targetKey);
        if (!entry) {
          entry = { client: server.client, directory, ids: new Set<string>() };
          grouped.set(targetKey, entry);
        } else {
          entry.client = server.client;
        }
        entry.ids.add(sid);
      }

      const result = new Map<string, DesktopRpcTarget & { sessionIds: string[] }>();
      for (const [key, entry] of grouped) {
        result.set(key, {
          client: entry.client,
          directory: entry.directory,
          sessionIds: Array.from(entry.ids).sort(),
        });
      }
      return result;
    };

    const sendDesktopSync = async (
      target: DesktopRpcTarget,
      sessionIds: string[],
      timeoutMs: number,
    ): Promise<boolean> => {
      try {
        await target.client.rpc(RexSubagentsRpc).syncDesktopSessions(
          {
            clientId: windowClientId,
            sessionIds,
            ttlMs: DESKTOP_SESSION_TTL_MS,
          },
          {
            location: { directory: target.directory },
            signal: createTimeoutSignal(timeoutMs),
          },
        );
        return true;
      } catch {
        return false;
      }
    };

    const flushDesktopSessions = async () => {
      if (cleanedUp || ctx.signal.aborted) return;
      if (syncInFlight) {
        syncPending = true;
        return;
      }
      syncInFlight = true;
      try {
        do {
          syncPending = false;
          if (cleanedUp || ctx.signal.aborted) break;

          const activeSnapshot = new Map(latestActiveTargets);
          const removedKeys: Array<[string, DesktopRpcTarget]> = [];
          for (const [key, prevTarget] of reportedTargets) {
            if (!activeSnapshot.has(key)) {
              removedKeys.push([key, prevTarget]);
            }
          }

          await Promise.allSettled([
            ...Array.from(activeSnapshot.entries(), async ([key, target]) => {
              const ok = await sendDesktopSync(target, target.sessionIds, DESKTOP_SYNC_TIMEOUT_MS);
              if (ok && !cleanedUp) {
                reportedTargets.set(key, { client: target.client, directory: target.directory });
              }
            }),
            ...removedKeys.map(async ([key, prevTarget]) => {
              const ok = await sendDesktopSync(prevTarget, [], DESKTOP_SYNC_TIMEOUT_MS);
              if (ok) {
                reportedTargets.delete(key);
              }
            }),
          ]);
        } while (syncPending && !cleanedUp && !ctx.signal.aborted);
      } finally {
        syncInFlight = false;
      }
    };

    createEffect(() => {
      const nextTargets = collectActiveTargets();
      latestActiveTargets = nextTargets;
      void flushDesktopSessions();
    });

    const heartbeatTimer = setInterval(() => {
      latestActiveTargets = collectActiveTargets();
      void flushDesktopSessions();
    }, DESKTOP_HEARTBEAT_INTERVAL_MS);

    onCleanup(() => {
      cleanedUp = true;
      clearInterval(heartbeatTimer);
      const targetsToClear = new Map<string, DesktopRpcTarget>(reportedTargets);
      for (const [key, target] of latestActiveTargets) {
        if (!targetsToClear.has(key)) {
          targetsToClear.set(key, { client: target.client, directory: target.directory });
        }
      }
      reportedTargets.clear();
      latestActiveTargets.clear();
      for (const target of targetsToClear.values()) {
        // ctx.signal is already aborted during cleanup; use a short standalone timeout signal.
        void sendDesktopSync(target, [], DESKTOP_CLEANUP_TIMEOUT_MS);
      }
    });
  }

  const openBoard = (
    targetSession = ctx.sessions.current(),
    focus?: { blockId?: string; scope?: "conv" | "managed" | "all" },
  ) => {
    if (!targetSession) return;
    const isAlreadyVisible = !ctx.layout.narrow() && ctx.layout.state(panelKey, targetSession) === "visible";
    if (!isAlreadyVisible) {
      if (ctx.layout.narrow()) {
        ctx.layout.open(panelKey, targetSession, { tab: "open" });
      } else {
        ctx.layout.open(panelKey, targetSession, { tab: "select" });
      }
    }
    if (focus?.blockId || focus?.scope) {
      void pushHostContext(targetSession.id, focus);
    } else {
      scheduleHostContextSync(targetSession.id);
    }
  };

  const toggleBoard = () => {
    const session = ctx.sessions.current();
    if (!session) return;
    const state = ctx.layout.state(panelKey, session);
    if (!ctx.layout.narrow() && state === "visible") {
      ctx.layout.hide(panelKey, session);
      return;
    }
    openBoard(session);
  };

  const tabCache = new Map<string, PanelTab>();
  const getTab = (sessionKey: string): PanelTab => {
    const cached = tabCache.get(sessionKey);
    if (cached) return cached;
    const tab: PanelTab = {
      id: PANEL_ID,
      get title() {
        return "Rex Subagents";
      },
      closable: "compact",
      fallback: true,
      label: () => (
        <span class="flex min-w-0 items-center gap-1.5">
          <ctx.ui.Icon name="console" size="small" class="shrink-0" />
          <span class="truncate">Rex Subagents</span>
        </span>
      ),
    };
    tabCache.set(sessionKey, tab);
    return tab;
  };

  ctx.add(Panel, {
    id: PANEL_ID,
    region: "side",
    width: 680,
    mobile: {
      title: "Rex Subagents",
      order: 35,
      kind: "menu",
      icon: "console",
      cached: true,
    },
    list: (input) => {
      if (!input.open.includes(PANEL_ID)) {
        tabCache.delete(input.session.key);
        return [];
      }
      return [getTab(input.session.key)];
    },
    close: (input) => {
      tabCache.delete(input.session.key);
    },
    render: (props) => {
      const panel = usePanel();
      const visible = createMemo(() => panel.visible());

      onMount(() => {
        if (!boardIpc) return;
        if (!isPageReady()) {
          void ensureEmbedReady(props.session.id).catch((err) => {
            if (!ctx.signal.aborted) {
              setEmbedError(err instanceof Error ? err.message : String(err));
            }
          });
        }
        // Fallback: re-check main state in case embedReady event arrived before listener mounted
        const pollReady = setInterval(() => {
          if (isPageReady() || ctx.signal.aborted) {
            clearInterval(pollReady);
            return;
          }
          void ensureEmbedReady(props.session.id).catch(() => {});
        }, 300);
        onCleanup(() => clearInterval(pollReady));
      });

      createKeyed(
        () => visible() && isPageReady(),
        (shouldShow) => {
          if (!boardIpc) return;
          void boardIpc
            .setVisible({ visible: shouldShow }, { signal: ctx.signal })
            .then((res) => {
              if (shouldShow && res && !res.ok && !ctx.signal.aborted) {
                setReadyEmbedIds(new Set<string>());
                setEmbedState(null);
                void ensureEmbedReady(props.session.id).catch(() => {});
              }
            })
            .catch(() => {});
          if (shouldShow) {
            scheduleHostContextSync(props.session.id);
          }
        },
        {
          otherwise: () => {
            if (boardIpc) {
              void boardIpc.setVisible({ visible: false }, { signal: ctx.signal }).catch(() => {});
            }
          },
        },
      );

      return (
        <div
          ref={viewBoxRef}
          class="relative flex h-full w-full min-h-0 min-w-0 flex-1 overflow-hidden bg-v2-background-bg-base"
        >
          <Show
            when={ctx.desktop}
            fallback={
              <div class="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center text-v2-text-text-muted">
                <ctx.ui.Icon name="console" size="large" />
                <div class="text-sm font-medium text-v2-text-text-base">
                  {isZh() ? "Rex Subagents 看板" : "Rex Subagents Board"}
                </div>
                <div class="max-w-sm text-xs">
                  {isZh()
                    ? "内嵌实时终端面板仅在 OpenCode Desktop 桌面端可用；请在桌面客户端打开，或在本地终端执行 "
                    : "The embedded live terminal panel is only available in OpenCode Desktop; open it in the desktop app or run "}
                  <code>rex</code>
                  {isZh() ? " 查看子代理状态。" : " in your terminal to inspect subagents."}
                </div>
              </div>
            }
          >
            <Show
              when={!embedError()}
              fallback={
                <div class="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center text-v2-text-text-muted">
                  <ctx.ui.Icon name="circle-exclamation" size="large" class="text-v2-state-fg-danger" />
                  <div class="text-sm font-medium text-v2-text-text-base">
                    {isZh() ? "无法加载 Rex Subagents 面板" : "Failed to load Rex Subagents panel"}
                  </div>
                  <div class="max-w-md break-all text-xs">{embedError()}</div>
                </div>
              }
            >
              <ctx.embeds.View
                id={embedState()?.embedId}
                visible={visible() && isPageReady()}
                frozen={overlayFrozen()}
                page={embedState()?.url ?? "rex-subagents-board"}
                radius={panel.placement() === "mobile" ? 0 : 10}
                class="relative h-full w-full min-h-0 min-w-0 flex-1 overflow-hidden bg-v2-background-bg-base"
              >
                <div class="flex h-full w-full items-center justify-center text-xs text-v2-text-text-muted">
                  <Show when={!isPageReady()} fallback={null}>
                    <div class="flex items-center gap-2">
                      <ctx.ui.Loader size="small" />
                      <span>{isZh() ? "正在加载 Rex 终端看板…" : "Loading Rex terminal board…"}</span>
                    </div>
                  </Show>
                </div>
              </ctx.embeds.View>
            </Show>
          </Show>
        </div>
      );
    },
  });

  ctx.add(MenuItem, () => {
    const session = ctx.sessions.current();
    const state = session ? ctx.layout.state(panelKey, session) : "closed";
    const snap = snapshot();
    const activeCount = snap?.counts.conv || snap?.counts.managed || 0;
    return {
      menu: "session.panel" as const,
      id: "open",
      title: "Rex Subagents",
      icon: "console" as const,
      keybind: `${ctx.id}.toggle`,
      order: 25,
      opened: state !== "closed",
      description: activeCount > 0 ? `${activeCount}` : undefined,
      run: () => openBoard(),
    };
  });

  ctx.add(Command, () => {
    const zh = isZh();
    return {
      id: "toggle",
      title: zh ? "切换 Rex Subagents 面板" : "Toggle Rex Subagents Panel",
      description: zh ? "打开或隐藏 Rex 子代理实时终端看板" : "Show or hide the live Rex subagent terminal board",
      keywords: "rex subagent board terminal",
      group: zh ? "视图" : "View",
      section: "terminal" as const,
      bind: isMac ? "ctrl+meta+r" : "ctrl+alt+r",
      slash: { name: "rex-board", after: "terminal" },
      featured: true as const,
      editable: true as const,
      enabled: Boolean(ctx.sessions.current()),
      run: () => toggleBoard(),
    };
  });

  ctx.add(Command, () => {
    const zh = isZh();
    return {
      id: "open",
      title: zh ? "打开 Rex Subagents 面板" : "Open Rex Subagents Panel",
      description: zh ? "打开侧边栏并聚焦到 Rex 子代理终端看板" : "Open the side panel and focus the Rex subagent terminal board",
      keywords: "rex subagent board open",
      group: zh ? "视图" : "View",
      section: "terminal" as const,
      enabled: Boolean(ctx.sessions.current()),
      run: () => openBoard(),
    };
  });

  ctx.add(ComposerPill, {
    id: "subagents",
    order: 10,
    show: (input) => {
      const snap = snapshot();
      if (!snap) return undefined;
      const convId = input.session.id;
      const convAgents = snap.agents.filter((a) => !convId || a.conversationId === convId);
      const visibleAgents = convAgents.length > 0 ? convAgents : snap.agents.filter((a) => a.status === "waiting_approval");
      if (visibleAgents.length === 0) return undefined;

      const zh = isZh();
      const summary = summarizeAgents(visibleAgents, zh);
      const rows: ComposerPillRow[] = [
        ...visibleAgents.slice(0, 6).map((agent) => {
          const meta = statusMeta(agent.status, zh);
          const targetScope = agent.conversationId === convId ? "conv" : "managed";
          return {
            id: `agent-${agent.blockId}`,
            label: agentDisplayName(agent),
            icon: meta.icon,
            tone: meta.tone,
            detail: `${agent.agentType || "agent"} · ${meta.label}`,
            run: () => openBoard(input.session, { blockId: agent.blockId, scope: targetScope }),
          };
        }),
        {
          id: "open-board",
          label: zh ? "打开 Rex Subagents 面板" : "Open Rex Subagents panel",
          icon: "console",
          detail: embedState()?.port ? `:${embedState()!.port}` : undefined,
          run: () => openBoard(input.session, { scope: convAgents.length > 0 ? "conv" : "managed" }),
        },
      ];

      return {
        label: summary.label,
        icon: summary.icon,
        tone: summary.tone,
        title: "Rex Subagents",
        rows,
      };
    },
  });

  ctx.add(LinkHandler, {
    priority: 20,
    match: (link) => REX_LOCAL_URL_RE.test(link.href),
    open: (link) => {
      const targetSession = link.session ?? ctx.sessions.current();
      if (targetSession) {
        ctx.layout.open(panelKey, targetSession, { tab: "select" });
      }
    },
  });
}
