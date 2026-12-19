import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackend, type Backend } from '../vendor/backend.mjs';
import { generateBoardToken, startBoardServer } from './board-server.js';
import {
  buildBoardUrl,
  createHostRequestHandler,
  createHostState,
  sanitizeConversationId,
  type HostRequestHandler,
} from './host-integration.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(PACKAGE_ROOT, 'vendor', 'web');
const VENDOR_DIR = path.join(WEB_DIR, 'vendor');
const HOST_ROUTE = '/rex-superagent';
const SHELL_ENV_CONTRIBUTOR = 'rex-superagent-ui';
const SHELL_ENV_KEY = 'DSH_REX_BOARD_URL';
const PROMPT_SECTION = 'integration:rex-superagent';
const PROMPT_ORDER = 9000;

type Cleanup = () => void;

interface EffectScope {
  effect(setup: () => Cleanup, label: string): void;
}

interface ShellExecution {
  agent?: { session?: { header?: { id?: string } } };
}

interface HostServices {
  webServer: {
    register(route: { kind: 'prefix'; path: string; auth: 'anonymous'; handler: HostRequestHandler }): Cleanup;
  };
  shellEnv: {
    register(contributor: {
      name: string;
      variables: Record<string, { description: string }>;
      resolve(execution?: ShellExecution): Partial<Record<string, string>>;
    }): Cleanup;
  };
  systemPrompt: {
    section(section: { name: string; order: number; interpolate: boolean; text: string }): Cleanup;
  };
}

interface HostContext extends EffectScope {
  logger?: { warn?(message: string): void };
  inject<Service extends keyof HostServices>(
    services: [Service],
    setup: (scope: EffectScope & Pick<HostServices, Service>) => void,
  ): void;
}

type BoardService = Awaited<ReturnType<typeof startBoardServer>> & { backend: Backend };

export const name = 'rex-superagent-ui';

export const CONTEXT_GUIDE = `<rex-superagent-ui-integration>
CLI subagents orchestrated with the \`rex-superagent\` skill (\`subagent_ctl.py\`) run in Rex terminals that the user watches and steers in the DSH "Rex Subagents" board (opened from the status pill below the composer, the \`/rex-board\` command, or a direct board URL).
- By default pass \`--detached\` to \`subagent_ctl.py spawn\` so subagents run as background Rex blocks instead of opening tabs or split panes in the Rex desktop window. This overrides the skill's visible-tab default unless the user explicitly asks for a tab or split in Rex.
- DSH exports this session's id as \`DSH_SESSION_ID\`; \`subagent_ctl.py\` binds it to the registry automatically, so the board's Conversation scope follows the current DSH session.
- When spawning or resuming a subagent, you may share the direct board link from \`$DSH_REX_BOARD_URL\` once (for example with \`printf '%s' "$DSH_REX_BOARD_URL"\`); do not repeat it on every turn unless the user asks again.
- Keep \`subagent_ctl.py\` (\`--auto-done\` plus background \`watch\`) as the authoritative completion wakeup mechanism.
</rex-superagent-ui-integration>`;

export function apply(ctx: HostContext) {
  const logger = ctx.logger;
  const state = createHostState();
  const token = generateBoardToken();
  let service: BoardService | null = null;
  let disposed = false;

  const ready = (async () => {
    const backend = await createBackend({
      webDir: WEB_DIR,
      vendorDir: VENDOR_DIR,
      getConversationId: () => state.conversationId || '',
      getHostLocale: () => state.locale || '',
      getHostTheme: () => state.theme,
      hostName: 'dsh',
    });
    if (disposed) {
      backend.close?.();
      throw new Error('rex-superagent-ui was disposed before its board server started');
    }
    const started = await startBoardServer({ backend, token });
    if (disposed) {
      await started.close();
      backend.close?.();
      throw new Error('rex-superagent-ui was disposed while its board server was starting');
    }
    service = { backend, ...started };
    return service;
  })();

  ready.catch((error: Error | null | undefined) => {
    if (!disposed) {
      try { logger?.warn?.(`[rex-superagent-ui] Rex Subagents board server unavailable: ${error?.message || error}`); } catch {}
    }
  });

  ctx.effect(() => () => {
    disposed = true;
    const current = service;
    service = null;
    if (!current) return;
    try { current.backend.close?.(); } catch {}
    void current.close().catch(() => {});
  }, 'rex-superagent-ui: board server');

  const boardUrlFor = (conversationId: string) => buildBoardUrl({
    origin: service?.origin || '',
    token,
    conversationId: conversationId || state.conversationId,
    locale: state.locale,
  });

  const handleHostRequest = createHostRequestHandler({
    state,
    buildUrl: ({ conversationId, locale }) => buildBoardUrl({
      origin: service?.origin || '',
      token,
      conversationId,
      locale,
    }),
    async handleBoard(conversationId) {
      const current = await ready;
      const result = await current.backend.handle('GET', '/api/board', {
        scope: 'conv',
        conversationId,
      });
      if (result.status !== 200) throw new Error(`board request failed (HTTP ${result.status})`);
      return JSON.parse(String(result.body || '{}'));
    },
  });

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: HOST_ROUTE,
      auth: 'anonymous',
      handler: handleHostRequest,
    }), 'rex-superagent-ui: host routes');
  });

  ctx.inject(['shellEnv'], (scope) => {
    scope.effect(() => scope.shellEnv.register({
      name: SHELL_ENV_CONTRIBUTOR,
      variables: {
        [SHELL_ENV_KEY]: { description: 'Direct URL of the Rex Subagents board bound to the calling DSH session.' },
      },
      resolve: (execution) => {
        const sessionId = sanitizeConversationId(execution?.agent?.session?.header?.id || '');
        if (!sessionId || !service?.origin) return {};
        return { [SHELL_ENV_KEY]: boardUrlFor(sessionId) };
      },
    }), 'rex-superagent-ui: shell environment');
  });

  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => scope.systemPrompt.section({
      name: PROMPT_SECTION,
      order: PROMPT_ORDER,
      interpolate: false,
      text: CONTEXT_GUIDE,
    }), 'rex-superagent-ui: prompt section');
  });
}
