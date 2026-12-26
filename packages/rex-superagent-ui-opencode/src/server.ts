import { existsSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  createBackend,
  startStandaloneServer,
  type BoardBackend,
} from "@bigmogician/rex-superagent-board/backend";
import { WEB_ASSETS } from "./generated/web-assets.ts";
import { RexSubagentsRpc } from "./rpc.ts";

const SYSTEM_TAG = "rex-superagent-ui-integration";

const CONTEXT_GUIDE = `<${SYSTEM_TAG}>
When dispatching or managing CLI subagents via \`rex-superagent\` (\`subagent_ctl.py\`):
- By default, always pass \`--detached\` to \`subagent_ctl.py spawn\` so new subagents run as background Rex blocks without opening tabs or split panes in the Rex desktop app window (the user monitors and interacts with them in the OpenCode \`Rex Subagents\` side panel). This overrides the skill's default visible-tab behavior unless the user explicitly asks to open a tab or split in Rex.
- When you spawn a new managed subagent or resume an active one in this conversation, you may surface a one-click link once so the user can open the live side panel:
  [Rex Subagents](https://rex-superagent.local/board)
- Do not repeat that link on every turn if it was already surfaced in the conversation unless the user asks for it again.
- Keep using \`subagent_ctl.py\` (\`--auto-done\` + background \`watch\`) as the authoritative completion wakeup mechanism.
</${SYSTEM_TAG}>`;

const PLUGIN_ID = "rex-superagent-ui";
const DEFAULT_DESKTOP_SESSION_TTL_MS = 45_000;
const MIN_DESKTOP_SESSION_TTL_MS = 5_000;
const MAX_DESKTOP_SESSION_TTL_MS = 300_000;
const MAX_PARENT_TRACE_DEPTH = 16;
const STOP_GRACE_MS = 2_500;

export interface DesktopSessionRegistry {
  sync(clientId: string, sessionIds: readonly string[], ttlMs?: number, now?: number): number;
  has(sessionId: string, now?: number): boolean;
  prune(now?: number): void;
  clear(): void;
}

export function createDesktopSessionRegistry(
  defaultTtlMs = DEFAULT_DESKTOP_SESSION_TTL_MS,
): DesktopSessionRegistry {
  const clients = new Map<string, { sessionIds: Set<string>; expiresAt: number }>();

  const prune = (now = Date.now()) => {
    for (const [id, entry] of clients) {
      if (entry.expiresAt <= now) {
        clients.delete(id);
      }
    }
  };

  const countActive = () => {
    const active = new Set<string>();
    for (const entry of clients.values()) {
      for (const sid of entry.sessionIds) active.add(sid);
    }
    return active.size;
  };

  return {
    sync(clientId, sessionIds, ttlMs, now = Date.now()) {
      prune(now);
      const normalizedClientId = typeof clientId === "string" ? clientId.trim() : "";
      if (!normalizedClientId) return countActive();

      const normalizedIds = new Set<string>();
      for (const raw of sessionIds ?? []) {
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (trimmed) normalizedIds.add(trimmed);
      }

      if (normalizedIds.size === 0) {
        clients.delete(normalizedClientId);
        return countActive();
      }

      const rawTtl = typeof ttlMs === "number" && Number.isFinite(ttlMs) ? ttlMs : defaultTtlMs;
      const effectiveTtl = Math.min(MAX_DESKTOP_SESSION_TTL_MS, Math.max(MIN_DESKTOP_SESSION_TTL_MS, rawTtl));
      clients.set(normalizedClientId, {
        sessionIds: normalizedIds,
        expiresAt: now + effectiveTtl,
      });
      return countActive();
    },

    has(sessionId, now = Date.now()) {
      const normalized = typeof sessionId === "string" ? sessionId.trim() : "";
      if (!normalized) return false;
      prune(now);
      for (const entry of clients.values()) {
        if (entry.sessionIds.has(normalized)) return true;
      }
      return false;
    },

    prune,

    clear() {
      clients.clear();
    },
  };
}

export async function isDesktopSession(
  sessionId: string | undefined,
  registry: Pick<DesktopSessionRegistry, "has">,
  getSession: (id: string) => Promise<{ parentID?: string | null } | null | undefined>,
  now = Date.now(),
): Promise<boolean> {
  let cur = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!cur) return false;

  const visited = new Set<string>();
  for (let depth = 0; depth < MAX_PARENT_TRACE_DEPTH && cur; depth++) {
    if (registry.has(cur, now)) return true;
    if (visited.has(cur)) return false;
    visited.add(cur);

    let info: { parentID?: string | null } | null | undefined;
    try {
      info = await getSession(cur);
    } catch {
      return false;
    }
    cur = typeof info?.parentID === "string" ? info.parentID.trim() : "";
  }
  return false;
}

export function injectContextGuide(system: Array<{ text: string }> | undefined): boolean {
  if (!Array.isArray(system)) return false;
  const alreadyPresent = system.some((part) => typeof part?.text === "string" && part.text.includes(`<${SYSTEM_TAG}>`));
  if (alreadyPresent) return false;
  system.push({ text: CONTEXT_GUIDE });
  return true;
}

export function injectConversationEnv(
  input: { command?: string; env?: Record<string, string | undefined> },
): boolean {
  const command = typeof input?.command === "string" ? input.command : "";
  if (!command.includes("subagent_ctl.py")) return false;
  const env = (input.env ??= {});
  if (env.REX_SUPERAGENT_CONVERSATION_ID) return false;
  const sessionId = env.OPENCODE_SESSION_ID || process.env.OPENCODE_SESSION_ID || "";
  if (!sessionId) return false;
  env.REX_SUPERAGENT_CONVERSATION_ID = sessionId;
  return true;
}

export function buildBoardUrl(baseUrl: string, route?: string, locale?: string): string {
  const normalizedRoute = route && route.startsWith("/") ? route : "/";
  const url = new URL(`${baseUrl}${normalizedRoute}`);
  const trimmedLocale = typeof locale === "string" ? locale.trim() : "";
  if (trimmedLocale) {
    url.searchParams.set("hostLocale", trimmedLocale);
  }
  return url.toString();
}

export function resolveHostFontDir(execPath = process.execPath): string | null {
  try {
    const execDir = path.dirname(execPath);
    const candidates = [
      path.join(execDir, "fonts"),
      path.join(path.dirname(execDir), "Resources", "fonts"),
      path.join(path.dirname(execDir), "resources", "fonts"),
    ];
    for (const dir of candidates) {
      if (existsSync(path.join(dir, "OpenMono-Regular.ttf")) && existsSync(path.join(dir, "InterVariable.ttf"))) {
        return dir;
      }
    }
  } catch {
    // ignore inaccessible host paths
  }
  return null;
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

interface SharedBoardHost {
  readonly backend: BoardBackend;
  readonly server: Server;
  readonly port: number;
  readonly baseUrl: string;
}

interface SharedBoardHostState {
  promise: Promise<SharedBoardHost> | null;
  activeSetups: number;
  stopTimer?: ReturnType<typeof setTimeout> | null;
}

const SHARED_BOARD_HOST_KEY = Symbol.for("rex-superagent-ui.board-host.v2");

function sharedBoardState(): SharedBoardHostState {
  const holder = globalThis as unknown as Record<symbol, SharedBoardHostState | undefined>;
  let state = holder[SHARED_BOARD_HOST_KEY];
  if (!state) {
    state = { promise: null, activeSetups: 0, stopTimer: null };
    holder[SHARED_BOARD_HOST_KEY] = state;
  }
  return state;
}

function cancelScheduledStop(state: SharedBoardHostState): void {
  if (state.stopTimer) {
    clearTimeout(state.stopTimer);
    state.stopTimer = null;
  }
}

async function getOrStartSharedBoardHost(): Promise<SharedBoardHost> {
  const state = sharedBoardState();
  cancelScheduledStop(state);
  if (state.promise) {
    const current = state.promise;
    const existing = await current.catch(() => null);
    if (existing && existing.server.listening) {
      return existing;
    }
    if (state.promise === current) {
      state.promise = null;
    }
    if (existing) {
      existing.server.closeIdleConnections?.();
      await new Promise<void>((resolve) => existing.server.close(() => resolve()));
      existing.backend.close?.();
    }
  }
  if (!state.promise) {
    state.promise = (async () => {
      const staticAssets = decodeWebAssets();
      const backend = await createBackend({
        rexBin: undefined,
        staticAssets,
        fontDir: resolveHostFontDir,
        hostName: "opencode",
      });
      const server = await startStandaloneServer({ port: 0, backend });
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      if (!port) {
        server.close();
        backend.close?.();
        throw new Error("Failed to bind loopback port for rex-superagent board server");
      }
      return {
        backend,
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
      };
    })().catch((err) => {
      state.promise = null;
      throw err;
    });
  }
  return state.promise;
}

async function stopSharedBoardHost(): Promise<void> {
  const state = sharedBoardState();
  if (state.activeSetups > 0) return;
  cancelScheduledStop(state);
  const current = state.promise;
  state.promise = null;
  if (!current) return;
  const host = await current.catch(() => null);
  if (!host) return;
  host.server.closeIdleConnections?.();
  await new Promise<void>((resolve) => host.server.close(() => resolve()));
  host.backend.close?.();
}

function scheduleStopSharedBoardHost(state: SharedBoardHostState): void {
  cancelScheduledStop(state);
  // Delay shutdown briefly so hot reloads reuse the same loopback port instead of stranding open embeds.
  const timer = setTimeout(() => {
    state.stopTimer = null;
    if (state.activeSetups === 0) {
      void stopSharedBoardHost();
    }
  }, STOP_GRACE_MS);
  timer.unref?.();
  state.stopTimer = timer;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const boardState = sharedBoardState();
    cancelScheduledStop(boardState);
    boardState.activeSetups += 1;
    let disposed = false;
    const desktopRegistry = createDesktopSessionRegistry();
    const disposers: Array<{ dispose(): Promise<unknown> }> = [];

    try {
      const regContext = await ctx.session.hook("context", async (input) => {
        const fromDesktop = await isDesktopSession(input.sessionID, desktopRegistry, (id) =>
          ctx.session.get({ sessionID: id as typeof input.sessionID }),
        );
        if (!fromDesktop) return;
        injectContextGuide(input.system as Array<{ text: string }>);
      });
      disposers.push(regContext);

      const regShell = await ctx.shell.hook("create.before", (input) => {
        injectConversationEnv(input);
      });
      disposers.push(regShell);

      const regRpc = await ctx.rpc.register(RexSubagentsRpc, {
        async syncDesktopSessions(input) {
          const activeCount = desktopRegistry.sync(input.clientId, input.sessionIds, input.ttlMs);
          return { ok: true, activeCount };
        },

        async boardEndpoint(input) {
          try {
            const host = await getOrStartSharedBoardHost();
            let rexAvailable = false;
            try {
              const healthRes = await host.backend.handle("GET", "/api/health");
              const health = JSON.parse(String(healthRes.body || "{}")) as { rexAvailable?: boolean };
              rexAvailable = Boolean(health.rexAvailable);
            } catch {
              rexAvailable = false;
            }
            return {
              ok: true,
              port: host.port,
              baseUrl: host.baseUrl,
              url: buildBoardUrl(host.baseUrl, input.route, input.locale),
              rexAvailable,
            };
          } catch (err) {
            return {
              ok: false,
              port: 0,
              baseUrl: "",
              url: "",
              rexAvailable: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },

        async boardSummary(input) {
          try {
            const host = await getOrStartSharedBoardHost();
            const res = await host.backend.handle("GET", "/api/board", {
              scope: input.scope ?? "conv",
              conversationId: input.conversationId ?? "",
            });
            const data = JSON.parse(String(res.body || "{}")) as {
              etag?: string;
              rexAvailable?: boolean;
              counts?: { conv?: number; managed?: number; all?: number };
              agents?: Array<Record<string, unknown>>;
              conversationId?: string;
            };
            const agents = Array.isArray(data.agents)
              ? data.agents.map((a) => ({
                  blockId: String(a.blockId ?? ""),
                  sessionId: String(a.sessionId ?? ""),
                  agentType: String(a.agentType ?? ""),
                  status: String(a.status ?? "unknown"),
                  label: String(a.label ?? ""),
                  topic: String(a.topic ?? ""),
                  taskSummary: String(a.taskSummary ?? ""),
                  cwd: String(a.cwd ?? ""),
                  title: String(a.title ?? ""),
                  alive: Boolean(a.alive),
                  managed: Boolean(a.managed),
                  conversationId: String(a.conversationId ?? ""),
                  doneDetected: Boolean(a.doneDetected),
                  snapshotAvailable: Boolean(a.snapshotAvailable),
                }))
              : [];
            return {
              ok: true,
              rexAvailable: data.rexAvailable !== false,
              etag: String(data.etag ?? ""),
              conversationId: String(data.conversationId ?? input.conversationId ?? ""),
              counts: {
                conv: Number(data.counts?.conv) || 0,
                managed: Number(data.counts?.managed) || 0,
                all: Number(data.counts?.all) || 0,
              },
              agents,
            };
          } catch {
            return {
              ok: false,
              rexAvailable: false,
              etag: "",
              conversationId: input.conversationId ?? "",
              counts: { conv: 0, managed: 0, all: 0 },
              agents: [],
            };
          }
        },
      });
      disposers.push(regRpc);
    } catch (err) {
      desktopRegistry.clear();
      await Promise.allSettled(disposers.map((d) => d.dispose()));
      boardState.activeSetups = Math.max(0, boardState.activeSetups - 1);
      if (boardState.activeSetups === 0) {
        scheduleStopSharedBoardHost(boardState);
      }
      throw err;
    }

    return async () => {
      if (disposed) return;
      disposed = true;
      desktopRegistry.clear();
      await Promise.allSettled(disposers.map((d) => d.dispose()));
      boardState.activeSetups = Math.max(0, boardState.activeSetups - 1);
      if (boardState.activeSetups === 0) {
        scheduleStopSharedBoardHost(boardState);
      }
    };
  },
});
