import { WebContentsView, type BrowserWindow } from "electron";
import type { Embed, MainContext } from "@opencode/plugin/gui/main";
import { createBackend, startStandaloneServer } from "@bigmogician/rex-superagent-board/backend";
import { WEB_ASSETS } from "../generated/web-assets.ts";
import { RexBoardIpc, type BoardAgent, type BoardSnapshot } from "./contract.ts";

interface WindowSlot {
  windowId: number;
  view: WebContentsView;
  embed: Embed;
  route: string;
  loaded: boolean;
  visible: boolean;
  conversationId: string;
  focusBlockId: string;
  focusScope: "" | "conv" | "managed" | "all";
  scheme: "light" | "dark";
  cssVariables: Record<string, string>;
  locale: string;
  hostLocale: string;
  localeInFlight: boolean;
  lastEtag: string;
}

const POLL_INTERVAL_MS = 2500;

async function readWindowLocale(win: BrowserWindow): Promise<string> {
  if (win.isDestroyed()) return "";
  const contents = win.webContents;
  if (contents.isDestroyed() || contents.isLoadingMainFrame()) return "";
  try {
    const locale: unknown = await contents.executeJavaScript("document.documentElement?.lang ?? ''");
    return typeof locale === "string" ? locale.trim() : "";
  } catch {
    return "";
  }
}

function decodeWebAssets(): Map<string, { body: string | Buffer; contentType: string }> {
  const map = new Map<string, { body: string | Buffer; contentType: string }>();
  for (const [pathname, asset] of Object.entries(WEB_ASSETS)) {
    const buf = Buffer.from(asset.base64, "base64");
    const body = asset.encoding === "binary" ? buf : buf.toString("utf8");
    map.set(pathname, { body, contentType: asset.contentType });
  }
  return map;
}

function buildInjectScript(slot: WindowSlot): string {
  const themePayload = {
    type: "theme-change",
    payload: {
      scheme: slot.scheme,
      cssVariables: slot.cssVariables,
    },
  };
  const hostPayload = {
    type: "rex-host-context",
    payload: {
      host: "opencode",
      conversationId: slot.conversationId,
      ...(slot.locale ? { locale: slot.locale } : {}),
      ...(slot.focusBlockId ? { blockId: slot.focusBlockId } : {}),
      ...(slot.focusScope ? { scope: slot.focusScope } : {}),
    },
  };
  const themeJson = JSON.stringify(themePayload);
  const hostJson = JSON.stringify(hostPayload);
  const hostArgJson = JSON.stringify(hostPayload.payload);
  const themeArgJson = JSON.stringify(themePayload.payload);
  return [
    `if (typeof window.__rexApplyHostContext === "function") { window.__rexApplyHostContext(${hostArgJson}, ${themeArgJson}); }`,
    `else { window.postMessage(${themeJson}, "*"); window.postMessage(${hostJson}, "*"); }`,
  ].join(" ");
}

function buildEmbedUrl(baseUrl: string, route: string, locale: string): string {
  const normalizedRoute = route && route.startsWith("/") ? route : "/full";
  const url = new URL(`${baseUrl}${normalizedRoute}`);
  if (locale.trim()) {
    url.searchParams.set("hostLocale", locale.trim());
  }
  return url.toString();
}

function normalizeAgent(raw: Record<string, unknown>): BoardAgent {
  return {
    blockId: String(raw.blockId ?? ""),
    sessionId: String(raw.sessionId ?? ""),
    sessionLabel: String(raw.sessionLabel ?? ""),
    windowId: String(raw.windowId ?? ""),
    windowLabel: String(raw.windowLabel ?? ""),
    label: String(raw.label ?? ""),
    topic: String(raw.topic ?? ""),
    agentType: String(raw.agentType ?? ""),
    status: String(raw.status ?? "unknown"),
    managed: Boolean(raw.managed),
    cwd: String(raw.cwd ?? ""),
    title: String(raw.title ?? ""),
    taskSummary: String(raw.taskSummary ?? ""),
    conversationId: String(raw.conversationId ?? ""),
    alive: Boolean(raw.alive),
    doneDetected: Boolean(raw.doneDetected),
    snapshotAvailable: Boolean(raw.snapshotAvailable),
  };
}

export async function setupMain(ctx: MainContext) {
  let latestConversationId = "";
  let rexAvailable = false;

  const staticAssets = decodeWebAssets();
  const backend = await createBackend({
    staticAssets,
    getConversationId: () => latestConversationId || process.env.REX_SUPERAGENT_CONVERSATION_ID || process.env.OPENCODE_SESSION_ID || "",
  });

  try {
    const healthRes = await backend.handle("GET", "/api/health");
    const health = JSON.parse(String(healthRes.body || "{}")) as { rexAvailable?: boolean };
    rexAvailable = Boolean(health.rexAvailable);
  } catch {
    rexAvailable = false;
  }

  const server = await startStandaloneServer({ port: 0, backend });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  ctx.log.write("info", "rex-board server started", { port, rexAvailable });

  const slots = new Map<number, WindowSlot>();

  function isAllowedUrl(url: string): boolean {
    if (!url || url === "about:blank") return true;
    return url === baseUrl || url.startsWith(`${baseUrl}/`);
  }

  async function pushContext(slot: WindowSlot) {
    if (!slot.loaded || slot.view.webContents.isDestroyed()) return;
    try {
      await slot.view.webContents.executeJavaScript(buildInjectScript(slot));
    } catch (err) {
      ctx.log.write("warn", "rex-board pushContext failed", {
        windowId: slot.windowId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function updateLocale(slot: WindowSlot, locale: string): boolean {
    if (!locale || locale === slot.locale) return false;
    ctx.log.write("info", "rex-board host locale updated", {
      windowId: slot.windowId,
      prev: slot.locale,
      next: locale,
    });
    slot.locale = locale;
    return true;
  }

  async function syncWindowLocale(win: BrowserWindow, slot: WindowSlot) {
    if (slot.localeInFlight) return;
    slot.localeInFlight = true;
    try {
      const locale = await readWindowLocale(win);
      if (!locale || slots.get(win.id) !== slot || ctx.signal.aborted) return;
      slot.hostLocale = locale;
      if (updateLocale(slot, locale)) await pushContext(slot);
    } finally {
      slot.localeInFlight = false;
    }
  }

  function disposeSlot(windowId: number) {
    const slot = slots.get(windowId);
    if (!slot) return;
    slots.delete(windowId);
    try {
      slot.embed.dispose();
    } catch {}
    try {
      if (!slot.view.webContents.isDestroyed()) {
        slot.view.webContents.close({ waitForBeforeUnload: false });
      }
    } catch {}
  }

  const closeListener = ctx.windows.on("close", (win) => {
    disposeSlot(win.id);
  });

  async function queryBoard(scope: "conv" | "managed" | "all", conversationId: string): Promise<BoardSnapshot> {
    const res = await backend.handle("GET", "/api/board", {
      scope,
      conversationId,
    });
    if (res.status !== 200) {
      return {
        ok: false,
        rexAvailable,
        etag: "",
        conversationId,
        counts: { conv: 0, managed: 0, all: 0 },
        agents: [],
      };
    }
    const data = JSON.parse(String(res.body || "{}")) as {
      etag?: string;
      conversationId?: string;
      counts?: { conv?: number; managed?: number; all?: number };
      agents?: Array<Record<string, unknown>>;
    };
    return {
      ok: true,
      rexAvailable,
      etag: String(data.etag ?? ""),
      conversationId: String(data.conversationId ?? conversationId),
      counts: {
        conv: Number(data.counts?.conv) || 0,
        managed: Number(data.counts?.managed) || 0,
        all: Number(data.counts?.all) || 0,
      },
      agents: Array.isArray(data.agents) ? data.agents.map(normalizeAgent) : [],
    };
  }

  const provider = ctx.provide(RexBoardIpc, {
    async ensureEmbed(input, caller) {
      const win = ctx.windows.get(caller.window);
      if (!win || win.isDestroyed()) {
        throw new Error(`Window ${caller.window} is unavailable`);
      }
      const route = input.route && input.route.startsWith("/") ? input.route : "/full";
      const initialLocale = typeof input.locale === "string" ? input.locale.trim() : "";
      const hostLocale = initialLocale ? "" : await readWindowLocale(win);
      caller.signal.throwIfAborted();
      if (win.isDestroyed()) throw new Error(`Window ${caller.window} is unavailable`);
      const existing = slots.get(caller.window);
      if (existing && !existing.view.webContents.isDestroyed()) {
        if (hostLocale) existing.hostLocale = hostLocale;
        const localeChanged = updateLocale(existing, existing.hostLocale || initialLocale);
        const targetUrl = buildEmbedUrl(baseUrl, route, existing.locale);
        if (existing.route !== route) {
          existing.route = route;
          existing.loaded = false;
          void existing.view.webContents.loadURL(targetUrl);
        } else if (localeChanged) {
          void pushContext(existing);
        }
        return { embedId: existing.embed.id, url: targetUrl, port, pageReady: existing.loaded };
      }
      if (existing) disposeSlot(caller.window);

      const view = new WebContentsView({
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          webviewTag: false,
          devTools: false,
        },
      });
      try {
        view.setBackgroundColor?.("#00000000");
      } catch {}
      const wc = view.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.on("will-navigate", (event, url) => {
        if (!isAllowedUrl(url)) event.preventDefault();
      });
      wc.on("will-redirect", (event, url) => {
        if (!isAllowedUrl(url)) event.preventDefault();
      });

      const embed = ctx.embeds.create(view, win);
      const slot: WindowSlot = {
        windowId: caller.window,
        view,
        embed,
        route,
        loaded: false,
        visible: false,
        conversationId: latestConversationId,
        focusBlockId: "",
        focusScope: "",
        scheme: "light",
        cssVariables: {},
        locale: hostLocale || initialLocale,
        hostLocale,
        localeInFlight: false,
        lastEtag: "",
      };
      slots.set(caller.window, slot);
      ctx.log.write("info", "rex-board embed created", {
        windowId: caller.window,
        route,
        locale: slot.locale,
      });

      const targetUrl = buildEmbedUrl(baseUrl, route, slot.locale);
      const markReady = () => {
        slot.loaded = true;
        void pushContext(slot);
        slot.focusBlockId = "";
        slot.focusScope = "";
        provider.emit("embedReady", { embedId: embed.id, url: buildEmbedUrl(baseUrl, slot.route, slot.locale) }, caller.window);
      };
      wc.on("did-finish-load", markReady);
      wc.on("did-fail-load", (_ev, code, desc) => {
        ctx.log.write("warn", "rex-board view load failed", { code, desc });
        markReady();
      });

      void wc.loadURL(targetUrl).then(() => {
        if (!slot.loaded && !wc.isDestroyed() && !wc.isLoading?.()) {
          markReady();
        }
      }).catch((err) => {
        ctx.log.write("warn", "rex-board loadURL rejected", { error: String(err) });
        markReady();
      });
      return { embedId: embed.id, url: targetUrl, port, pageReady: slot.loaded };
    },

    setVisible(input, caller) {
      const slot = slots.get(caller.window);
      if (!slot) return { ok: false };
      slot.visible = Boolean(input.visible);
      slot.embed.show(slot.visible);
      if (slot.visible) {
        void pushContext(slot);
      }
      return { ok: true };
    },

    async syncContext(input, caller) {
      if (input.conversationId) {
        latestConversationId = input.conversationId;
      }
      const slot = slots.get(caller.window);
      if (!slot || slot.view.webContents.isDestroyed()) {
        return { ok: false };
      }
      const nextLocale = typeof input.locale === "string" ? input.locale.trim() : "";
      updateLocale(slot, slot.hostLocale || nextLocale);
      slot.conversationId = input.conversationId;
      slot.scheme = input.scheme;
      slot.cssVariables = input.cssVariables;
      if (input.blockId) slot.focusBlockId = input.blockId;
      if (input.scope) slot.focusScope = input.scope;
      await pushContext(slot);
      if (slot.loaded) {
        slot.focusBlockId = "";
        slot.focusScope = "";
      }
      return { ok: true };
    },

    async getBoard(input, caller) {
      const slot = slots.get(caller.window);
      const convId = input.conversationId || slot?.conversationId || latestConversationId;
      return queryBoard(input.scope ?? "conv", convId);
    },

    async action(input) {
      try {
        const res = await backend.handle("POST", "/api/action", {
          action: input.action,
          blockId: input.blockId,
          sessionId: input.sessionId ?? "",
          ...(input.task !== undefined ? { task: input.task } : {}),
        });
        const payload = JSON.parse(String(res.body || "{}")) as { ok?: boolean; error?: string };
        if (res.status >= 400 || payload.ok === false) {
          return { ok: false, error: payload.error || `HTTP ${res.status}` };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  // Push board updates to open windows so ComposerPill and MenuItem stay fresh
  let pollInFlight = false;
  const lastBoardHash = new Map<number, string>();
  const pollTimer = setInterval(() => {
    if (ctx.signal.aborted) return;
    const windows = ctx.windows.list();
    // 宿主可能只重载主进程，不能指望旧窗口插件主动发送语言变化。
    for (const win of windows) {
      const slot = slots.get(win.id);
      if (slot) void syncWindowLocale(win, slot);
    }
    if (pollInFlight || !windows.length) return;
    pollInFlight = true;
    void (async () => {
      try {
        for (const win of windows) {
          if (win.isDestroyed()) continue;
          const slot = slots.get(win.id);
          const convId = slot?.conversationId || latestConversationId;
          if (!convId) continue;
          const snap = await queryBoard("conv", convId);
          if (lastBoardHash.get(win.id) === snap.etag && snap.etag) continue;
          lastBoardHash.set(win.id, snap.etag);
          provider.emit("boardUpdated", snap, win.id);
        }
      } catch {
        // ignore polling error
      } finally {
        pollInFlight = false;
      }
    })();
  }, POLL_INTERVAL_MS);

  return async () => {
    clearInterval(pollTimer);
    closeListener();
    provider.dispose();
    for (const id of [...slots.keys()]) {
      disposeSlot(id);
    }
    server.closeIdleConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    backend.close?.();
  };
}
