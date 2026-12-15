import crypto from 'node:crypto';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const MAX_CHUNKS_BYTES = 512 * 1024;
const STREAM_IDLE_MS = 25_000;
const BOARD_VERSION = typeof __REX_BOARD_VERSION__ === 'string' ? __REX_BOARD_VERSION__ : '0.0.0';

export interface RexSocketOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  uid?: number | null;
}

export interface ResolveRexSocketOptions extends RexSocketOptions {
  statFn?: (candidate: string) => Promise<{ isSocket(): boolean }>;
}

export interface RexRpcError extends Error {
  status?: number;
  code?: string;
}

interface WebSocketMessage {
  opcode: number;
  data: Buffer;
}

interface WebSocketClose {
  code: number;
  reason: string;
}

interface UnixWebSocket {
  onMessage(listener: (message: WebSocketMessage) => void): () => boolean;
  onClose(listener: (event: WebSocketClose) => void): () => boolean;
  sendText(text: string): void;
  sendBin(data: Buffer): void;
  close(code?: number): void;
  readonly closed: boolean;
}

type ControlFrame =
  | { type: 'welcome'; client?: { id?: string } }
  | { type: 'response'; id?: string | number | null; error?: { message?: string; status?: number | string; code?: string }; payload?: unknown };

type TerminalControlFrame =
  | { type: 'resize'; cols: number; rows: number; owner?: string }
  | { type: 'child_exited'; exit_code: number };

export interface RexTerminalSize {
  columns: number;
  rows: number;
  owner?: string;
  cell_width_px?: number;
  cell_height_px?: number;
}

export interface RexControlResponses {
  'data.connect': { ticket: string };
  'session.own_block': { blocks?: { block_id: string; owner?: string }[] };
}

export interface RexBlockResponses {
  format: { content?: string };
  size: RexTerminalSize;
}

type RpcResult<Methods, Method> = Method extends keyof Methods ? Methods[Method] : unknown;

export interface RexRpcOptions {
  socketPath: string;
}

export interface RexStreamOptions {
  seq?: string | number;
  waitMs?: string | number;
}

export interface RexStreamPoll {
  ok: true;
  blockId: string;
  sessionId: string;
  seq: number;
  reset: boolean;
  chunk: string | null | undefined;
  cols: number;
  rows: number;
  owner: string;
  exitCode: number | null;
  closed: boolean;
}

export interface RexRpcClient {
  getClientId(): string;
  call<Method extends string>(method: Method, payload?: object, sessionId?: string): Promise<RpcResult<RexControlResponses, Method>>;
  blockCall<Method extends string>(sessionId: string, blockId: string, blockMethod: Method, args?: object): Promise<RpcResult<RexBlockResponses, Method>>;
  formatVt(sessionId: string, blockId: string): Promise<string>;
  pollStream(sessionId: string, blockId: string, options?: RexStreamOptions): Promise<RexStreamPoll>;
  invalidateStream(sessionId: string, blockId: string): void;
  close(): void;
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  timer: NodeJS.Timeout;
}

interface StreamWaiter {
  resolve(): void;
  timer: NodeJS.Timeout;
}

interface BlockStream {
  key: string;
  sid: string;
  bid: string;
  seq: number;
  minSeq: number;
  chunks: { seq: number; data: string; bytes: number }[];
  totalBytes: number;
  cols: number;
  rows: number;
  owner: string;
  exitCode: number | null;
  closed: boolean;
  error: unknown;
  ws: UnixWebSocket | null;
  lastTouch: number;
  waiters: Set<StreamWaiter>;
  idleTimer: NodeJS.Timeout | null;
  readyPromise: Promise<BlockStream> | null;
  initialVt?: string | null;
}

export function ensurePrefix(value: string | null | undefined, kind: string) {
  if (!value) return '';
  return value.startsWith(`${kind}:`) ? value : `${kind}:${value}`;
}

function getClientPlatform() {
  switch (process.platform) {
    case 'darwin':
      return 'macos';
    case 'linux':
      return 'linux';
    case 'win32':
      return 'windows';
    case 'freebsd':
      return 'freebsd';
    default:
      return 'other';
  }
}

export function getDefaultRexSocketCandidates({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
}: RexSocketOptions = {}) {
  const candidates = [];
  if (env.REX_RUNTIME_DIR) {
    candidates.push(path.join(env.REX_RUNTIME_DIR, 'server.sock'));
  }
  if (platform === 'darwin') {
    candidates.push(path.join(homedir, 'Library/Application Support/rex/server.sock'));
  }
  if (env.XDG_RUNTIME_DIR) {
    candidates.push(path.join(env.XDG_RUNTIME_DIR, 'rex', 'server.sock'));
  }
  if (platform === 'linux' || platform === 'freebsd') {
    if (Number.isInteger(uid) && uid! >= 0) {
      candidates.push(`/run/user/${uid}/rex/server.sock`);
    }
    candidates.push('/run/rex/server.sock');
    if (platform === 'freebsd') {
      candidates.push('/var/run/rex/server.sock');
    }
  }
  return [...new Set(candidates)];
}

export async function resolveRexSocketPath({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  statFn = stat,
}: ResolveRexSocketOptions = {}) {
  if (env.REX_UNIX_SOCKET === '') return null;
  const candidates = env.REX_UNIX_SOCKET
    ? [env.REX_UNIX_SOCKET]
    : getDefaultRexSocketCandidates({ platform, env, homedir, uid });
  for (const candidate of candidates) {
    try {
      const info = await statFn(candidate);
      if (info.isSocket()) return candidate;
    } catch {}
  }
  return null;
}

function connectUnixWs(socketPath: string, reqPath: string, subprotocol: string) {
  return new Promise<UnixWebSocket>((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    let settled = false;
    const req = http.request({
      socketPath,
      path: reqPath,
      method: 'GET',
      headers: {
        Host: 'localhost',
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...(subprotocol ? { 'Sec-WebSocket-Protocol': subprotocol } : {}),
      },
    });

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    req.once('error', fail);
    req.once('response', (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => fail(new Error(`WebSocket HTTP ${res.statusCode}: ${body.slice(0, 200)}`)));
    });

    req.once('upgrade', (res, socket, head) => {
      const expected = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        return fail(new Error('Invalid WebSocket accept header'));
      }
      settled = true;

      let buf: Buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let fragOpcode = 0;
      let fragChunks: Buffer[] = [];
      let closed = false;
      const msgListeners = new Set<(message: WebSocketMessage) => void>();
      const closeListeners = new Set<(event: WebSocketClose) => void>();

      const emitClose = (code = 1006, reason = '') => {
        if (closed) return;
        closed = true;
        for (const fn of closeListeners) {
          try { fn({ code, reason }); } catch {}
        }
      };

      const sendFrame = (opcode: number, data: Buffer | Uint8Array = Buffer.alloc(0)) => {
        if (closed || socket.destroyed) return;
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const mask = crypto.randomBytes(4);
        let hdr;
        if (payload.length < 126) {
          hdr = Buffer.alloc(6);
          hdr[0] = 0x80 | opcode;
          hdr[1] = 0x80 | payload.length;
          mask.copy(hdr, 2);
        } else if (payload.length < 65536) {
          hdr = Buffer.alloc(8);
          hdr[0] = 0x80 | opcode;
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(payload.length, 2);
          mask.copy(hdr, 4);
        } else {
          hdr = Buffer.alloc(14);
          hdr[0] = 0x80 | opcode;
          hdr[1] = 0x80 | 127;
          hdr.writeBigUInt64BE(BigInt(payload.length), 2);
          mask.copy(hdr, 10);
        }
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
        socket.write(Buffer.concat([hdr, masked]));
      };

      socket.on('data', (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          let payload = buf.subarray(off + maskLen, off + maskLen + len);
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            payload = Buffer.from(payload);
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          }
          buf = buf.subarray(off + maskLen + len);

          if (opcode === 0x9) {
            sendFrame(0x0a, payload);
            continue;
          }
          if (opcode === 0xa) continue;
          if (opcode === 0x8) {
            const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
            const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
            try { sendFrame(0x8, payload.subarray(0, 2)); } catch {}
            socket.end();
            emitClose(code, reason);
            return;
          }
          if (opcode !== 0) {
            fragOpcode = opcode;
            fragChunks = [payload];
          } else {
            fragChunks.push(payload);
          }
          if (fin) {
            const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragChunks = [];
            for (const fn of msgListeners) {
              try { fn({ opcode: op, data: full }); } catch {}
            }
          }
        }
      });

      socket.on('close', () => emitClose(1006, 'closed'));
      socket.on('error', () => emitClose(1006, 'error'));

      resolve({
        onMessage(fn) { msgListeners.add(fn); return () => msgListeners.delete(fn); },
        onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
        sendText(text) { sendFrame(0x1, Buffer.from(text, 'utf8')); },
        sendBin(data) { sendFrame(0x2, data); },
        close(code = 1000) {
          if (closed) return;
          const b = Buffer.alloc(2);
          b.writeUInt16BE(code, 0);
          try { sendFrame(0x8, b); } catch {}
          socket.destroy();
          emitClose(code, 'client close');
        },
        get closed() { return closed; },
      });
    });

    req.end();
  });
}

function makeRpcError(errorObj: Extract<ControlFrame, { type: 'response' }>['error']) {
  const err: RexRpcError = new Error(errorObj?.message || 'Rex RPC error');
  err.status = Number(errorObj?.status) || 502;
  err.code = errorObj?.code || 'rpc_error';
  return err;
}

export function createRexRpc({ socketPath }: RexRpcOptions): RexRpcClient {
  let ctrl: UnixWebSocket | null = null;
  let connecting: Promise<UnixWebSocket> | null = null;
  let clientId = '';
  let nextReqId = 1;
  const pending = new Map<string, PendingCall>();
  const attached = new Map<string, Promise<unknown>>();
  const streams = new Map<string, BlockStream>();
  let disposed = false;

  async function ensureControl() {
    if (disposed) throw new Error('Rex RPC is closed');
    if (ctrl && !ctrl.closed) return ctrl;
    if (connecting) return connecting;

    connecting = (async () => {
      const ws = await connectUnixWs(socketPath, '/api/control', 'rex.control.v1');
      let welcomeResolve!: (frame: Extract<ControlFrame, { type: 'welcome' }>) => void;
      let welcomeReject!: (reason: unknown) => void;
      const welcomePromise = new Promise<Extract<ControlFrame, { type: 'welcome' }>>((resolve, reject) => {
        welcomeResolve = resolve;
        welcomeReject = reject;
      });
      let welcomed = false;

      ws.onMessage(({ opcode, data }) => {
        if (opcode !== 0x1) return;
        let msg: ControlFrame;
        try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
        if (!welcomed && msg.type === 'welcome') {
          welcomed = true;
          clientId = msg.client?.id || '';
          welcomeResolve(msg);
          return;
        }
        if (msg.type === 'response' && msg.id != null) {
          const entry = pending.get(String(msg.id));
          if (!entry) return;
          pending.delete(String(msg.id));
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(makeRpcError(msg.error));
          else entry.resolve(msg.payload || {});
        }
      });

      ws.onClose(() => {
        if (ctrl === ws) {
          ctrl = null;
          clientId = '';
        }
        attached.clear();
        for (const [id, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Rex control connection closed'));
          pending.delete(id);
        }
        if (!welcomed) welcomeReject(new Error('Rex control closed before welcome'));
      });

      ws.sendText(JSON.stringify({
        type: 'hello',
        api_revision: 24,
        client: { kind: 'other', platform: getClientPlatform(), name: 'rex-superagent-board', version: BOARD_VERSION },
      }));

      await welcomePromise;
      ctrl = ws;
      return ws;
    })().finally(() => {
      connecting = null;
    });

    return connecting;
  }

  async function rawCall(method: string, payload: object = {}, timeoutMs = 15_000) {
    const ws = await ensureControl();
    const id = String(nextReqId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          const err: RexRpcError = new Error(`Rex RPC ${method} timed out`);
          err.status = 504;
          reject(err);
        }
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.sendText(JSON.stringify({ type: 'request', id, method, payload }));
    });
  }

  async function ensureAttached(sessionId: string) {
    const sid = ensurePrefix(sessionId, 'session');
    if (!sid) return '';
    await ensureControl();
    let promise = attached.get(sid);
    if (!promise) {
      promise = rawCall('session.attach', { session_id: sid }).catch((err) => {
        attached.delete(sid);
        throw err;
      });
      attached.set(sid, promise);
    }
    await promise;
    return sid;
  }

  async function call<Method extends string>(method: Method, payload: object = {}, sessionId = '') {
    if (sessionId) await ensureAttached(sessionId);
    return rawCall(method, payload) as Promise<RpcResult<RexControlResponses, Method>>;
  }

  async function blockCall<Method extends string>(sessionId: string, blockId: string, blockMethod: Method, args: object = {}) {
    const sid = ensurePrefix(sessionId, 'session');
    const bid = ensurePrefix(blockId, 'block');
    if (!sid) {
      const err: RexRpcError = new Error('sessionId is required for Rex RPC blockCall');
      err.status = 400;
      throw err;
    }
    await ensureAttached(sid);
    return rawCall(`com.superlogical.terminal.${blockMethod}`, {
      session_id: sid,
      block_id: bid,
      args,
    }) as Promise<RpcResult<RexBlockResponses, Method>>;
  }

  async function formatVt(sessionId: string, blockId: string) {
    const baseArgs = {
      format: 'vt',
      trim: false,
      extra_cursor: true,
      extra_modes: true,
      extra_scrolling_region: true,
      extra_style: true,
      extra_palette: true,
      extra_charsets: true,
      extra_tabstops: true,
    };
    try {
      const res = await blockCall(sessionId, blockId, 'format', baseArgs);
      return String(res?.content || '');
    } catch (err) {
      if ((err as RexRpcError).code === 'too_large') {
        const res = await blockCall(sessionId, blockId, 'format', { ...baseArgs, max_bytes: 524288 });
        return String(res?.content || '');
      }
      throw err;
    }
  }

  function createBlockStream(sessionId: string, blockId: string) {
    const sid = ensurePrefix(sessionId, 'session');
    const bid = ensurePrefix(blockId, 'block');
    const key = `${sid}/${bid}`;

    const st: BlockStream = {
      key,
      sid,
      bid,
      seq: 0,
      minSeq: 1,
      chunks: [],
      totalBytes: 0,
      cols: 120,
      rows: 36,
      owner: '',
      exitCode: null,
      closed: false,
      error: null,
      ws: null,
      lastTouch: Date.now(),
      waiters: new Set(),
      idleTimer: null,
      readyPromise: null,
    };

    const touch = () => {
      st.lastTouch = Date.now();
      clearTimeout(st.idleTimer!);
      st.idleTimer = setTimeout(() => {
        if (Date.now() - st.lastTouch >= STREAM_IDLE_MS) {
          cleanupStream(key);
        }
      }, STREAM_IDLE_MS + 100);
    };

    const notifyWaiters = () => {
      for (const w of [...st.waiters]) {
        st.waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve();
      }
    };

    const appendVtChunk = (text: string) => {
      if (!text) return;
      st.seq += 1;
      const bytes = Buffer.byteLength(text);
      st.chunks.push({ seq: st.seq, data: text, bytes });
      st.totalBytes += bytes;
      while (st.chunks.length > 1 && st.totalBytes > MAX_CHUNKS_BYTES) {
        const dropped = st.chunks.shift()!;
        st.totalBytes -= dropped.bytes;
        st.minSeq = st.chunks[0]?.seq ?? st.seq + 1;
      }
      notifyWaiters();
    };

    const handleControlApc = (jsonStr: string) => {
      let msg: TerminalControlFrame;
      try { msg = JSON.parse(jsonStr); } catch { return; }
      if (msg.type === 'resize') {
        if (Number.isInteger(msg.cols) && msg.cols > 0) st.cols = msg.cols;
        if (Number.isInteger(msg.rows) && msg.rows > 0) st.rows = msg.rows;
        st.owner = msg.owner || '';
        notifyWaiters();
      } else if (msg.type === 'child_exited') {
        st.exitCode = Number.isInteger(msg.exit_code) ? msg.exit_code : 0;
        notifyWaiters();
      }
    };

    st.readyPromise = (async () => {
      touch();
      const ticketRes = await call('data.connect', {
        session_id: sid,
        block_id: bid,
        data_ref_id: 'terminal',
        subprotocol: 'rex.data.terminal.v1',
      }, sid);
      const ticket = Buffer.from(ticketRes.ticket, 'base64url');
      if (ticket.length !== 16) throw new Error('Invalid Rex data ticket');

      const ws = await connectUnixWs(socketPath, '/api/data', 'rex.data.terminal.v1');
      st.ws = ws;

      let welcomed = false;
      let nonce = '';
      let markerPrefix = '';
      let phase = 'snapshot'; // 'snapshot' -> 'ready'
      let rawBuf: Buffer = Buffer.alloc(0);
      let textCarry = '';
      let snapshotResolve!: (trailing: string) => void;
      let snapshotReject!: (reason: unknown) => void;
      const snapshotDone = new Promise<string>((resolve, reject) => {
        snapshotResolve = resolve;
        snapshotReject = reject;
      });

      const stripAndFeedVt = (incoming: string) => {
        let str = textCarry + incoming;
        textCarry = '';
        let out = '';
        let cursor = 0;

        while (cursor < str.length) {
          const idx = str.indexOf(markerPrefix, cursor);
          if (idx < 0) {
            // Hold a trailing partial prefix so split ESC_rex1;<nonce>; isn't leaked.
            let hold = 0;
            const maxCheck = Math.min(markerPrefix.length - 1, str.length - cursor);
            for (let k = maxCheck; k >= 1; k--) {
              if (str.endsWith(markerPrefix.slice(0, k))) {
                hold = k;
                break;
              }
            }
            out += str.slice(cursor, str.length - hold);
            if (hold > 0) textCarry = str.slice(str.length - hold);
            break;
          }
          if (idx > cursor) out += str.slice(cursor, idx);
          const endIdx = str.indexOf('\x1b\\', idx + markerPrefix.length);
          if (endIdx < 0) {
            textCarry = str.slice(idx);
            break;
          }
          const jsonStr = str.slice(idx + markerPrefix.length, endIdx);
          handleControlApc(jsonStr);
          cursor = endIdx + 2;
        }
        if (out && phase === 'ready') appendVtChunk(out);
      };

      ws.onMessage(({ opcode, data }) => {
        if (opcode !== 0x2) return;
        if (!welcomed) {
          if (data.length >= 32 && data[0] === 0x81) {
            welcomed = true;
            nonce = data.readBigUInt64LE(24).toString();
            markerPrefix = `\x1b_rex1;${nonce};`;
            return;
          }
          if (data.length >= 2 && data[0] === 0x82) {
            const err: RexRpcError = new Error(`Rex data handshake rejected (0x${data[1].toString(16)})`);
            err.status = 502;
            snapshotReject(err);
            ws.close(1000);
            return;
          }
          return;
        }

        if (phase === 'snapshot') {
          rawBuf = rawBuf.length ? Buffer.concat([rawBuf, data]) : data;
          const prefixBuf = Buffer.from(markerPrefix, 'utf8');
          const start = rawBuf.indexOf(prefixBuf);
          if (start < 0) return;
          const end = rawBuf.indexOf(Buffer.from('\x1b\\', 'utf8'), start + prefixBuf.length);
          if (end < 0) return;
          const jsonStr = rawBuf.subarray(start + prefixBuf.length, end).toString('utf8');
          handleControlApc(jsonStr);
          const rest = rawBuf.subarray(end + 2).toString('utf8');
          rawBuf = Buffer.alloc(0);
          snapshotResolve(rest);
          return;
        }

        stripAndFeedVt(data.toString('utf8'));
      });

      ws.onClose(({ code }) => {
        st.closed = true;
        if (!welcomed) snapshotReject(new Error(`Rex data stream closed (${code})`));
        notifyWaiters();
        if (streams.get(key) === st) {
          setTimeout(() => {
            if (streams.get(key) === st) streams.delete(key);
          }, 5000);
        }
      });

      ws.sendBin(Buffer.concat([Buffer.from([0x01]), ticket]));
      const trailingAfterResize = await snapshotDone;
      const [vtSnap, sizeInfo] = await Promise.all([
        formatVt(sid, bid),
        blockCall(sid, bid, 'size').catch(() => null),
      ]);
      if (sizeInfo) {
        if (Number.isInteger(sizeInfo.columns) && sizeInfo.columns > 0) st.cols = sizeInfo.columns;
        if (Number.isInteger(sizeInfo.rows) && sizeInfo.rows > 0) st.rows = sizeInfo.rows;
        st.owner = sizeInfo.owner || '';
      }
      // Transition to live mode; feed any APCs from trailingAfterResize (such as initial theme)
      // while using formatVt as the authoritative initial screen + modes + cursor baseline.
      stripAndFeedVt(trailingAfterResize);
      phase = 'ready';
      st.seq = 1;
      st.minSeq = 2;
      st.chunks = [];
      st.totalBytes = 0;
      st.initialVt = vtSnap;
      notifyWaiters();
      return st;
    })().catch((err) => {
      st.error = err;
      st.closed = true;
      cleanupStream(key);
      throw err;
    });

    streams.set(key, st);
    return st;
  }

  function cleanupStream(key: string) {
    const st = streams.get(key);
    if (!st) return;
    streams.delete(key);
    clearTimeout(st.idleTimer!);
    try { st.ws?.close(1000); } catch {}
    for (const w of [...st.waiters]) {
      st.waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  async function pollStream(sessionId: string, blockId: string, { seq = 0, waitMs = 20_000 }: RexStreamOptions = {}): Promise<RexStreamPoll> {
    const sid = ensurePrefix(sessionId, 'session');
    const bid = ensurePrefix(blockId, 'block');
    if (!sid) throw new Error('sessionId is required for stream');
    const key = `${sid}/${bid}`;
    let st = streams.get(key);
    if (!st || (st.closed && st.error)) {
      if (st) cleanupStream(key);
      st = createBlockStream(sid, bid);
    }
    st.lastTouch = Date.now();
    clearTimeout(st.idleTimer!);
    st.idleTimer = setTimeout(() => {
      if (Date.now() - st.lastTouch >= STREAM_IDLE_MS) cleanupStream(key);
    }, STREAM_IDLE_MS + 100);

    await st.readyPromise;

    const reqSeq = Math.max(0, Number(seq) || 0);
    if (reqSeq === 0 || (st.seq > 1 && reqSeq < st.minSeq - 1)) {
      const vt = reqSeq === 0 && st.seq === 1 ? st.initialVt : await formatVt(sid, bid);
      return {
        ok: true,
        blockId,
        sessionId,
        seq: st.seq,
        reset: true,
        chunk: vt,
        cols: st.cols,
        rows: st.rows,
        owner: st.owner,
        exitCode: st.exitCode,
        closed: st.closed,
      };
    }

    const collect = () => {
      if (reqSeq >= st.seq) return '';
      return st.chunks.filter((c) => c.seq > reqSeq).map((c) => c.data).join('');
    };

    let chunk = collect();
    if (!chunk && !st.closed && (waitMs as number) > 0) {
      await new Promise<void>((resolve) => {
        const entry = {
          resolve,
          timer: setTimeout(() => {
            st.waiters.delete(entry);
            resolve();
          }, Math.min(25_000, Math.max(50, Number(waitMs) || 20_000))),
        };
        st.waiters.add(entry);
      });
      chunk = collect();
    }

    return {
      ok: true,
      blockId,
      sessionId,
      seq: st.seq,
      reset: false,
      chunk,
      cols: st.cols,
      rows: st.rows,
      owner: st.owner,
      exitCode: st.exitCode,
      closed: st.closed,
    };
  }

  function invalidateStream(sessionId: string, blockId: string) {
    const sid = ensurePrefix(sessionId, 'session');
    const bid = ensurePrefix(blockId, 'block');
    if (!sid || !bid) return;
    const st = streams.get(`${sid}/${bid}`);
    if (st) {
      st.initialVt = null;
    }
  }

  function close() {
    disposed = true;
    clientId = '';
    for (const key of [...streams.keys()]) cleanupStream(key);
    try { ctrl?.close(1000); } catch {}
    ctrl = null;
  }

  return {
    getClientId() { return clientId; },
    call,
    blockCall,
    formatVt,
    pollStream,
    invalidateStream,
    close,
  };
}
