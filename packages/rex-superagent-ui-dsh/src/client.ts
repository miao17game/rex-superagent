import type { BoardTabProps, ClientContext, GuideIconProps, PillProps, Translate } from './types/client.js';

interface SummaryAgent {
  status: string;
  alive: boolean;
}

interface SummaryResponse {
  ok: boolean;
  error?: string;
  boardUrl?: string;
  agents?: SummaryAgent[];
}

window.__ModuleLoader__.load({
  id: '@bigmogician/rex-superagent-ui-dsh',
  factory(loadModule) {
    const React = loadModule('react');
    const h = React.createElement;
    const { useEffect, useMemo, useRef, useState } = React;

    const NS = 'rex-superagent';
    const SUMMARY_PATH = '/rex-superagent/summary';
    const SYNC_PATH = '/rex-superagent/sync';
    const POLL_MS = 3000;
    const SYNC_MS = 4000;
    const FETCH_TIMEOUT_MS = 12000;
    const BOARD_TAB_ID = '@bigmogician/rex-superagent-ui-dsh/board';
    const BOARD_TAB_KIND = 'rex-board';
    const REX_GLYPH_PATH = 'M 15.79 10.13 C 18.52 8.83 24.24 9.09 26.71 12.34 C 28.4 14.55 28.27 17.68 26.06 19.5 C 24.11 20.8 21.12 20.98 17.61 20.98 C 17.17 20.98 17.17 21.34 17.79 21.5 L 21.54 22.07 C 21.43 24.44 19.51 27.04 16.83 27.89 C 13.97 28.78 11.37 26.91 10.93 24.44 C 9.63 24.46 8.77 23.58 9.21 22.54 C 9.47 21.91 10.04 21.65 10.1 21.24 C 8.54 20.82 7.73 19.62 8.43 18.53 C 8.85 17.88 9.42 17.75 9.47 17.23 C 7.96 16.56 7.6 15.1 8.59 14.01 C 9.16 13.38 9.81 13.38 9.99 12.87 C 8.8 11.93 9 10.37 10.2 10.03 C 11.06 9.8 11.63 10.21 12.02 9.82 C 11.66 8.39 12.59 7.22 13.81 7.56 C 14.78 7.82 15.19 9.09 15.79 10.13 Z';

    const en = {
      'pill.waiting': '{count} subagents waiting for approval',
      'pill.waitingOne': '1 subagent waiting for approval',
      'pill.error': '{count} subagents errored',
      'pill.errorOne': '1 subagent errored',
      'pill.busy': '{count} subagents running',
      'pill.busyOne': '1 subagent running',
      'pill.idle': '{count} subagents idle',
      'pill.idleOne': '1 subagent idle',
      'pill.finished': '{count} subagents finished',
      'pill.finishedOne': '1 subagent finished',
      'pill.openTitle': 'Open Rex Subagents',
      'notice.openFailed': 'Unable to open the Rex Subagents board. Check that Rex and the board service are running.',
      'notice.popupBlocked': 'The Rex Subagents board could not open in a new window.',
      'board.title': 'Rex Subagents',
      'board.description': 'Open the Rex Subagents live board for this session',
      'board.loading': 'Opening the Rex Subagents board…',
      'board.unavailable': 'Rex Subagents board is unavailable.',
      'board.retry': 'Retry',
      'command.label': 'Rex Subagents',
      'command.description': 'Open the Rex Subagents live board',
      'shortcut.label': 'Open Rex Subagents board',
      'shortcut.noSession': 'Open a session first',
    };
    const zh = {
      'pill.waiting': '{count} 个子代理等待审批',
      'pill.waitingOne': '1 个子代理等待审批',
      'pill.error': '{count} 个子代理异常',
      'pill.errorOne': '1 个子代理异常',
      'pill.busy': '{count} 个子代理运行中',
      'pill.busyOne': '1 个子代理运行中',
      'pill.idle': '{count} 个子代理空闲',
      'pill.idleOne': '1 个子代理空闲',
      'pill.finished': '{count} 个子代理已结束',
      'pill.finishedOne': '1 个子代理已结束',
      'pill.openTitle': '打开 Rex Subagents 看板',
      'notice.openFailed': '无法打开 Rex Subagents 看板，请确认 Rex 与看板服务正在运行。',
      'notice.popupBlocked': '无法在新窗口打开 Rex Subagents 看板。',
      'board.title': 'Rex Subagents',
      'board.description': '打开当前会话的 Rex Subagents 实时看板',
      'board.loading': '正在打开 Rex Subagents 看板…',
      'board.unavailable': 'Rex Subagents 看板暂不可用。',
      'board.retry': '重试',
      'command.label': 'Rex Subagents',
      'command.description': '打开 Rex Subagents 实时看板',
      'shortcut.label': '打开 Rex Subagents 看板',
      'shortcut.noSession': '请先打开一个会话',
    };

    const TOKEN_MAP: [string, string[]][] = [
      ['--background', ['--dsw-alias-bg-base']],
      ['--foreground', ['--dsw-alias-label-primary']],
      ['--card', ['--dsw-alias-bg-layer-1']],
      ['--card-border', ['--dsw-alias-border-l1', '--dsw-alias-border-l2']],
      ['--secondary', ['--dsw-alias-bg-layer-2']],
      ['--secondary-foreground', ['--dsw-alias-label-secondary']],
      ['--muted', ['--dsw-alias-bg-layer-1']],
      ['--muted-foreground', ['--dsw-alias-label-secondary']],
      ['--placeholder', ['--dsw-alias-label-tertiary', '--dsw-alias-label-secondary']],
      ['--border', ['--dsw-alias-border-l1', '--dsw-alias-border-l2']],
      ['--primary', ['--dsw-alias-brand-primary']],
      ['--error', ['--dsw-alias-state-error-primary']],
      ['--font-family', ['--dsw-font-family']],
      ['--terminal-font-family', ['--ds-font-family-code', '--dsw-font-family']],
    ];

    const BODY_FIRST_TOKENS = new Set(['--font-family', '--terminal-font-family']);

    const PILL_CSS = [
      '.rex-dsh-pill-anchor{display:inline-flex;align-items:center;gap:4px;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));}',
      '.rex-dsh-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer;}',
      '.rex-dsh-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}',
      '.rex-dsh-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
      '.rex-dsh-dot{width:6px;height:6px;flex:none;border-radius:50%;background:var(--dsw-alias-state-idle-primary);}',
      '.rex-dsh-pill[data-tone="busy"] .rex-dsh-dot{background:var(--dsw-alias-brand-primary);}',
      '.rex-dsh-pill[data-tone="waiting"] .rex-dsh-dot{background:var(--dsw-alias-state-warn-primary);}',
      '.rex-dsh-pill[data-tone="danger"] .rex-dsh-dot{background:var(--dsw-alias-state-error-primary);}',
      '.rex-dsh-pill[data-tone="idle"] .rex-dsh-dot,.rex-dsh-pill[data-tone="success"] .rex-dsh-dot{background:var(--dsw-alias-state-success-primary);}',
      '.rex-dsh-label{min-width:0;overflow:hidden;text-overflow:ellipsis;}',
      '.rex-dsh-notice{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-state-error-primary);}',
    ].join('');

    const BOARD_PANEL_CSS = [
      '.rex-dsh-board{display:flex;flex:1 1 auto;flex-direction:column;width:100%;height:100%;min-height:0;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);}',
      '.rex-dsh-board-frame{display:block;flex:1;width:100%;height:100%;min-height:0;border:0;background:var(--dsw-alias-bg-base);}',
      '.rex-dsh-board-state{display:flex;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:10px;box-sizing:border-box;width:100%;min-height:0;padding:24px;color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,13px);text-align:center;}',
      '.rex-dsh-board-retry{padding:4px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;}',
      '.rex-dsh-board-retry:hover{background:var(--dsw-alias-interactive-bg-hover);}',
      '.rex-dsh-board-retry:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}',
    ].join('');

    const noticeListeners = new Set<(value: string) => void>();
    let noticeValue = '';
    let noticeTimer: number & { unref?: () => void } = 0;

    function emitNotice(value: string) {
      noticeValue = value;
      for (const listener of noticeListeners) {
        try { listener(value); } catch {}
      }
    }

    function showNotice(message: string) {
      if (!message) return;
      if (noticeTimer) clearTimeout(noticeTimer);
      emitNotice(message);
      noticeTimer = setTimeout(() => {
        noticeTimer = 0;
        emitNotice('');
      }, 6000);
      if (noticeTimer && typeof noticeTimer.unref === 'function') noticeTimer.unref();
    }

    function clearNotice() {
      if (noticeTimer) {
        clearTimeout(noticeTimer);
        noticeTimer = 0;
      }
      if (noticeValue) emitNotice('');
    }

    function subscribeNotice(listener: (value: string) => void) {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    }

    function RexGuideIcon({ size = 26, className }: GuideIconProps = {}) {
      return h('svg', { width: size, height: size, viewBox: '0 0 36 36', fill: 'none', className, 'aria-hidden': 'true' },
        h('defs', null,
          h('linearGradient', { id: 'rex-dsh-guide-grad', x1: 8, y1: 8, x2: 28, y2: 29, gradientUnits: 'userSpaceOnUse' },
            h('stop', { offset: '0%', stopColor: '#67C7FE' }),
            h('stop', { offset: '100%', stopColor: '#4D6BFE' }),
          ),
          h('mask', { id: 'rex-dsh-guide-cut', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 36, height: 36 },
            h('rect', { width: 36, height: 36, fill: '#ffffff' }),
            h('ellipse', { cx: '15.01', cy: '16.77', rx: '1.95', ry: '2.55', transform: 'rotate(-5 15.01 16.77)', fill: '#000000' }),
          ),
        ),
        h('path', { d: REX_GLYPH_PATH, fill: 'url(#rex-dsh-guide-grad)', mask: 'url(#rex-dsh-guide-cut)' }),
      );
    }

    function currentLocaleTag() {
      try {
        return document.documentElement.lang || navigator.language || 'en';
      } catch {
        return 'en';
      }
    }

    function readHostTheme() {
      if (typeof document === 'undefined') return null;
      const root = document.documentElement;
      const body = document.body;
      const scheme = body && body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light';
      const rootStyle = getComputedStyle(root);
      const bodyStyle = body ? getComputedStyle(body) : null;
      const cssVariables: Record<string, string> = {};
      for (const [target, sources] of TOKEN_MAP) {
        let value = '';
        const bodyFirst = BODY_FIRST_TOKENS.has(target);
        const primaryStyle = bodyFirst && bodyStyle ? bodyStyle : rootStyle;
        const secondaryStyle = bodyFirst ? rootStyle : bodyStyle;
        for (const source of sources) {
          value = primaryStyle.getPropertyValue(source).trim();
          if (!value && secondaryStyle) value = secondaryStyle.getPropertyValue(source).trim();
          if (value) break;
        }
        if (value) cssVariables[target] = value;
      }
      return { scheme, cssVariables };
    }

    async function hostFetch(url: string, options: RequestInit) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : 0;
      try {
        const requestOptions: RequestInit = { credentials: 'same-origin', ...(options || {}) };
        if (controller) requestOptions.signal = controller.signal;
        return await fetch(url, requestOptions);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function fetchSummary(sessionId: string | undefined, locale: string) {
      const query = new URLSearchParams();
      if (sessionId) query.set('conversationId', sessionId);
      const language = locale || currentLocaleTag();
      if (language) query.set('locale', language);
      const response = await hostFetch(`${SUMMARY_PATH}?${query.toString()}`, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data: SummaryResponse | null = await response.json();
      if (!data || data.ok !== true) throw new Error((data && data.error) || 'Rex Subagents board unavailable');
      return data;
    }

    function summarizeAgents(agents: SummaryAgent[] | null | undefined, t: Translate) {
      if (!Array.isArray(agents) || agents.length === 0) return null;
      const waiting = agents.filter((agent) => agent.status === 'waiting_approval').length;
      const errored = agents.filter((agent) => agent.status === 'error').length;
      const busy = agents.filter((agent) => agent.status === 'busy' || agent.status === 'restoring' || agent.status === 'closing').length;
      const alive = agents.filter((agent) => agent.alive && agent.status !== 'exited').length;
      const label = (kind: string, count: number) => t(`pill.${kind}${count === 1 ? 'One' : ''}`, { count });
      if (waiting > 0) return { tone: 'waiting', label: label('waiting', waiting) };
      if (errored > 0) return { tone: 'danger', label: label('error', errored) };
      if (busy > 0) return { tone: 'busy', label: label('busy', busy) };
      if (alive > 0) return { tone: 'idle', label: label('idle', alive) };
      return { tone: 'success', label: label('finished', agents.length) };
    }

    function installHostSync() {
      if (typeof document === 'undefined' || typeof window === 'undefined' || typeof fetch !== 'function') {
        return () => {};
      }
      let disposed = false;
      let inflight = false;
      let lastBody = '';
      let scheduled = 0;
      const push = () => {
        if (disposed || inflight || document.visibilityState === 'hidden') return;
        const theme = readHostTheme();
        const body = JSON.stringify({ locale: currentLocaleTag(), theme });
        if (body === lastBody) return;
        inflight = true;
        hostFetch(SYNC_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        }).then((response) => {
          if (response.ok) lastBody = body;
        }).catch(() => {}).finally(() => {
          inflight = false;
        });
      };
      const schedule = () => {
        if (scheduled) return;
        scheduled = setTimeout(() => {
          scheduled = 0;
          push();
        }, 120);
      };
      const observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'lang'] });
      if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['style', 'class', 'data-ds-dark-theme'] });
      const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
      if (media && typeof media.addEventListener === 'function') media.addEventListener('change', schedule);
      window.addEventListener('focus', schedule);
      document.addEventListener('visibilitychange', schedule);
      const interval = setInterval(push, SYNC_MS);
      schedule();
      return () => {
        disposed = true;
        if (scheduled) clearTimeout(scheduled);
        clearInterval(interval);
        observer.disconnect();
        if (media && typeof media.removeEventListener === 'function') media.removeEventListener('change', schedule);
        window.removeEventListener('focus', schedule);
        document.removeEventListener('visibilitychange', schedule);
      };
    }

    function RexPill(props: PillProps) {
      const { sessionId, t, openBoard } = props;
      const [snapshot, setSnapshot] = useState<SummaryResponse | null>(null);
      const [notice, setNotice] = useState(noticeValue);
      const aliveRef = useRef(true);
      useEffect(() => {
        aliveRef.current = true;
        setNotice(noticeValue);
        const unsubscribeNotice = subscribeNotice((value) => {
          if (aliveRef.current) setNotice(value);
        });
        let inflight = false;
        const load = () => {
          if (inflight) return;
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          inflight = true;
          fetchSummary(sessionId, currentLocaleTag())
            .then((data) => {
              if (aliveRef.current) setSnapshot(data);
            })
            .catch(() => {
              if (aliveRef.current) setSnapshot(null);
            })
            .finally(() => {
              inflight = false;
            });
        };
        load();
        const timer = setInterval(load, POLL_MS);
        const onVisibility = () => {
          if (document.visibilityState !== 'hidden') load();
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
          aliveRef.current = false;
          unsubscribeNotice();
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [sessionId]);
      const view = useMemo(() => summarizeAgents(snapshot && snapshot.agents, t), [snapshot, t]);
      if (!view && !notice) return null;
      const open = () => {
        void Promise.resolve(openBoard(sessionId)).catch(() => {});
      };
      return h('div', { className: 'rex-dsh-pill-anchor', 'data-rex-subagents': '' },
        h('style', null, PILL_CSS),
        view ? h('button', {
          type: 'button',
          className: 'rex-dsh-pill',
          'data-tone': view.tone,
          title: t('pill.openTitle'),
          'aria-label': `${view.label} — ${t('pill.openTitle')}`,
          onClick: open,
        },
          h('span', { className: 'rex-dsh-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'rex-dsh-label' }, view.label),
        ) : null,
        notice ? h('span', { className: 'rex-dsh-notice', role: 'status' }, notice) : null,
      );
    }

    function RexBoardTab(props: BoardTabProps) {
      const { sessionId, t, loadBoardUrl } = props;
      const [view, setView] = useState({ url: '', error: '' });
      const [attempt, setAttempt] = useState(0);
      useEffect(() => {
        let alive = true;
        setView({ url: '', error: '' });
        Promise.resolve()
          .then(() => loadBoardUrl(sessionId))
          .then((url) => {
            if (!alive) return;
            if (url) setView({ url, error: '' });
            else setView({ url: '', error: t('board.unavailable') });
          })
          .catch((error) => {
            if (!alive) return;
            console.warn('[rex-superagent-ui] Rex Subagents board tab unavailable:', error);
            setView({ url: '', error: t('board.unavailable') });
          });
        return () => { alive = false; };
      }, [sessionId, attempt, loadBoardUrl, t]);
      if (!view.url) {
        return h('div', { className: 'rex-dsh-board' },
          h('style', null, BOARD_PANEL_CSS),
          h('div', { className: 'rex-dsh-board-state', role: 'status' },
            h('span', null, view.error || t('board.loading')),
            view.error ? h('button', {
              type: 'button',
              className: 'rex-dsh-board-retry',
              onClick: () => setAttempt((value) => value + 1),
            }, t('board.retry')) : null,
          ),
        );
      }
      return h('div', { className: 'rex-dsh-board' },
        h('style', null, BOARD_PANEL_CSS),
        h('iframe', {
          className: 'rex-dsh-board-frame',
          src: view.url,
          title: t('board.title'),
          allow: 'clipboard-read; clipboard-write',
          referrerPolicy: 'no-referrer',
        }),
      );
    }

    function apply(ctx: ClientContext) {
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'rex-superagent-ui: dictionaries');
      const t = ctx.locale.bind(NS);
      const loadBoardUrl = async (sessionId?: string) => {
        const summary = await fetchSummary(sessionId, currentLocaleTag());
        return typeof summary.boardUrl === 'string' ? summary.boardUrl : '';
      };

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: BOARD_TAB_ID,
        kind: BOARD_TAB_KIND,
        title: () => t('board.title'),
        guide: [{
          id: 'open',
          order: 40,
          title: () => t('board.title'),
          description: () => t('board.description'),
          icon: RexGuideIcon,
        }],
      }), 'rex-superagent-ui: board tab type');

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: BOARD_TAB_ID,
        locale: NS,
        inject: () => ({ loadBoardUrl }),
      }, RexBoardTab)), 'rex-superagent-ui: board tab body');

      let opening = false;
      const openBoard = async (sessionId?: string) => {
        if (opening) return false;
        opening = true;
        try {
          const summary = await fetchSummary(sessionId, currentLocaleTag());
          const url = typeof summary.boardUrl === 'string' ? summary.boardUrl : '';
          if (!url) {
            showNotice(t('notice.openFailed'));
            return false;
          }
          const hasBoardTab = typeof ctx.sidebarRightTabs?.get === 'function'
            && ctx.sidebarRightTabs.get(BOARD_TAB_KIND) !== undefined;
          if (hasBoardTab) {
            ctx.sidebarRight.openTab(BOARD_TAB_KIND);
            clearNotice();
            return true;
          }
          if (typeof window !== 'undefined') {
            let opened = null;
            try { opened = window.open(url, '_blank'); } catch {}
            if (opened) {
              try { opened.opener = null; } catch {}
              clearNotice();
              return true;
            }
            showNotice(t('notice.popupBlocked'));
            return false;
          }
          showNotice(t('notice.openFailed'));
          return false;
        } catch (error) {
          console.warn('[rex-superagent-ui] unable to open the Rex Subagents board:', error);
          showNotice(t('notice.openFailed'));
          return false;
        } finally {
          opening = false;
        }
      };

      ctx.effect(() => installHostSync(), 'rex-superagent-ui: host context sync');

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'rex-subagents',
        order: 20,
        locale: NS,
        inject: () => ({ openBoard }),
      }, RexPill));

      ctx.inject(['commandUi'], (scope) => {
        scope.effect(() => scope.commandUi.register({
          name: 'rex-board',
          label: () => t('command.label'),
          description: () => t('command.description'),
          available: () => true,
          ui: {
            kind: 'action',
            run: (session) => {
              void openBoard(session.sessionId);
            },
          },
        }), 'rex-superagent-ui: /rex-board command');
      });

      ctx.inject(['shortcuts'], (scope) => {
        scope.effect(() => scope.shortcuts.register({
          id: 'rex-subagents.open',
          label: () => t('shortcut.label'),
          aliases: ['rex', 'rex board', 'rex subagents', 'board'],
          defaults: {
            'desktop:macos': { code: 'KeyR', modifiers: ['primary', 'alt'] },
            'desktop:windows': { code: 'KeyR', modifiers: ['primary', 'alt'] },
            'desktop:linux': { code: 'KeyR', modifiers: ['primary', 'alt'] },
          },
          regions: ['page', 'editable', 'terminal'],
          modals: [],
          resolve: () => {
            const target = ctx.sidebarRight.mounted?.getSnapshot?.();
            if (!target) return { status: 'blocked', reason: t('shortcut.noSession') };
            return {
              status: 'handled',
              run: () => {
                void openBoard(target);
              },
            };
          },
        }), 'rex-superagent-ui: shortcut');
      });
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      apply,
    };
  },
});
