const MAX_CONVERSATION_ID = 256;
const MAX_LOCALE = 64;
const MAX_THEME_KEYS = 64;
const MAX_THEME_VALUE = 1024;
const MAX_BODY_BYTES = 256 * 1024;
const SUMMARY_PATH = '/rex-superagent/summary';
const SYNC_PATH = '/rex-superagent/sync';

export function sanitizeConversationId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CONVERSATION_ID) return '';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  return trimmed;
}

export function sanitizeLocale(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_LOCALE) return '';
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(trimmed) ? trimmed : '';
}

export function sanitizeHostTheme(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const theme = {};
  if (raw.scheme === 'light' || raw.scheme === 'dark') theme.scheme = raw.scheme;
  const variables = {};
  const source = raw.cssVariables;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [key, value] of Object.entries(source).slice(0, MAX_THEME_KEYS)) {
      if (!/^--[A-Za-z0-9-]{1,80}$/.test(key) || typeof value !== 'string') continue;
      const clean = value.trim();
      if (!clean || clean.length > MAX_THEME_VALUE || /[;{}<>]/.test(clean)) continue;
      variables[key] = clean;
    }
  }
  if (Object.keys(variables).length) theme.cssVariables = variables;
  return Object.keys(theme).length ? theme : null;
}

export function createHostState() {
  return { conversationId: '', locale: '', theme: null };
}

export function buildBoardUrl({ origin, token, conversationId = '', locale = '' }) {
  if (!origin || !token) return '';
  let url;
  try {
    url = new URL('/', origin);
  } catch {
    return '';
  }
  url.searchParams.set('token', token);
  const conversation = sanitizeConversationId(conversationId);
  if (conversation) url.searchParams.set('conversationId', conversation);
  const language = sanitizeLocale(locale);
  if (language) url.searchParams.set('hostLocale', language);
  return url.toString();
}

export function parseSyncPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const payload = {};
  const conversationId = sanitizeConversationId(raw.conversationId);
  if (conversationId) payload.conversationId = conversationId;
  const locale = sanitizeLocale(raw.locale);
  if (locale) payload.locale = locale;
  const theme = sanitizeHostTheme(raw.theme);
  if (theme) payload.theme = theme;
  return payload;
}

export function summarizeBoardPayload(payload, { conversationId = '', boardUrl = '' } = {}) {
  const agents = (Array.isArray(payload?.agents) ? payload.agents : []).map((agent) => ({
    blockId: String(agent?.blockId ?? ''),
    sessionId: String(agent?.sessionId ?? ''),
    agentType: String(agent?.agentType ?? ''),
    status: String(agent?.status ?? 'unknown'),
    label: String(agent?.label ?? ''),
    topic: String(agent?.topic ?? ''),
    taskSummary: String(agent?.taskSummary ?? ''),
    cwd: String(agent?.cwd ?? ''),
    title: String(agent?.title ?? ''),
    alive: Boolean(agent?.alive),
    managed: Boolean(agent?.managed),
    conversationId: String(agent?.conversationId ?? ''),
  }));
  const resolvedConversation = typeof payload?.conversationId === 'string' && payload.conversationId
    ? payload.conversationId
    : conversationId;
  return {
    ok: true,
    conversationId: resolvedConversation,
    counts: {
      conv: Number(payload?.counts?.conv) || 0,
      managed: Number(payload?.counts?.managed) || 0,
      all: Number(payload?.counts?.all) || 0,
    },
    agents,
    ...(boardUrl ? { boardUrl } : {}),
  };
}

function writeJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

async function readJsonBody(request) {
  const declared = Number(request.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const error = new Error('Request body is too large');
    error.status = 413;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON body');
    error.status = 400;
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const error = new Error('JSON body must be an object');
    error.status = 400;
    throw error;
  }
  return parsed;
}

export function createHostRequestHandler({ state, handleBoard, buildUrl }) {
  return async function handleHostRequest(request, response) {
    const method = String(request.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1');
    } catch {
      writeJson(response, 400, { ok: false, error: 'Invalid request URL' });
      return;
    }
    if (url.pathname === SUMMARY_PATH) {
      if (method !== 'GET') {
        writeJson(response, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      const requestedConversation = sanitizeConversationId(url.searchParams.get('conversationId'));
      const requestedLocale = sanitizeLocale(url.searchParams.get('locale'));
      if (requestedLocale) state.locale = requestedLocale;
      if (requestedConversation) state.conversationId = requestedConversation;
      const conversationId = requestedConversation || state.conversationId || '';
      const boardUrl = buildUrl({ conversationId, locale: state.locale });
      try {
        const payload = await handleBoard(conversationId);
        const summary = summarizeBoardPayload(payload, { conversationId, boardUrl });
        if (summary.conversationId) state.conversationId = summary.conversationId;
        writeJson(response, 200, summary);
      } catch (error) {
        writeJson(response, 200, {
          ok: false,
          conversationId,
          counts: { conv: 0, managed: 0, all: 0 },
          agents: [],
          ...(boardUrl ? { boardUrl } : {}),
          error: error?.message || 'Rex Subagents board is unavailable',
        });
      }
      return;
    }
    if (url.pathname === SYNC_PATH) {
      if (method !== 'POST') {
        writeJson(response, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(request);
      } catch (error) {
        writeJson(response, error.status || 400, { ok: false, error: error.message || 'Invalid request body' });
        return;
      }
      const payload = parseSyncPayload(body);
      if (payload.conversationId) state.conversationId = payload.conversationId;
      if (payload.locale) state.locale = payload.locale;
      if (payload.theme) state.theme = payload.theme;
      writeJson(response, 200, { ok: true });
      return;
    }
    writeJson(response, 404, { ok: false, error: 'Not Found' });
  };
}
