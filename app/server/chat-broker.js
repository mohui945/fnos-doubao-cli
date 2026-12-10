'use strict';
/**
 * 问答模式的常驻 ACP 进程与会话存储。
 *
 * 设计要点：
 *  - 只使用 Node 内置模块；
 *  - 每个运行身份一个 HOME，与终端 / 后台服务共用豆包登录态；
 *  - 问答工作区是 APP_VAR/chat-workspaces/<identity>，不加载 NAS 的 AGENTS.md；
 *  - 保存一份精简的本地对话，官方 sessionId 用于 ACP load 续接；
 *  - 工具白名单在运行时补丁与 ACP 客户端两处执行，未知工具一律拒绝；
 *  - 本模块不直接信任 HTTP 参数，会话 ID / 消息长度均做校验。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { patchRuntime, atLeast } = require('./runtime-patch');

const PROTOCOL_VERSION = 1;
const MAX_PROMPT = 200000;
const MAX_SESSIONS = 200;
const MAX_MESSAGES_PER_SESSION = 500;
const EVENT_LIMIT = 1000;

const WEB_TOOL_EXACT = new Set([
  'WebSearch', 'web_search', 'webSearch', 'general_search', 'google_search', 'BingWebSearch',
  'ImageSearch', 'image_search', 'ScholarSearch', 'scholar_search', 'visual_search',
  'web.fetch', 'web_fetch', 'WebFetch', 'neotix.webFetch.fetch',
]);

function allowTool(name) {
  const n = String(name || '').trim();
  if (!n || n.includes('__') || n.toLowerCase().startsWith('mcp')) return false;
  return WEB_TOOL_EXACT.has(n);
}

function runtimeVersion(root) {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).version || '');
  } catch (_) {
    return '';
  }
}

function safeId(value) {
  const id = String(value || '');
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : '';
}

function nowIso() {
  return new Date().toISOString();
}

function emptyStore() {
  return { version: 1, activeId: '', sessions: [] };
}

class ChatBroker extends EventEmitter {
  constructor(options) {
    super();
    this.appDest = options.appDest;
    this.appVar = options.appVar;
    this.log = options.log || (() => {});
    this.identity = options.identity; // () => { user, home }
    this.runtimeDir = options.runtimeDir; // () => path
    this.permissionMode = options.permissionMode || (() => 'ask_always');
    this.spawnFile = options.spawnFile || '';
    this.spawnArgs = options.spawnArgs || [];
    this.extraEnv = options.env || {};
    this.storeFile = '';
    this.pidFile = '';
    this.workdir = '';
    this.store = emptyStore();
    this.proc = null;
    this.buffer = '';
    this.nextRpcId = 1;
    this.pending = new Map();
    this.initialized = false;
    this.starting = null;
    this.stopping = false;
    this.restartTimer = null;
    this.failures = 0;
    this.nextStartAt = 0;
    this.epoch = 0;
    this.lastError = '';
    this.statusText = '待启动';
    this.activeTurn = null; // { sessionId, promptRequestId, startedAt, text }
    this.promptPreparing = false;
    this.loadedAcpId = '';
    this.events = [];
    this.eventSeq = 0;
    this.clients = new Set();
    this.loadStore();
  }

  identityKey() {
    const id = this.identity();
    return id.user === 'root' ? 'root' : safeId(id.user) || 'root';
  }

  syncIdentity() {
    const key = this.identityKey();
    if (key === this.loadedIdentity) return false;
    this.loadedIdentity = key;
    if (this.proc || this.starting) {
      this.epoch += 1;
      this.stopping = true;
      this.rejectPending(new Error('运行身份已切换'));
      this.killProc();
      this.proc = null;
      this.initialized = false;
      this.activeTurn = null;
      this.stopping = false;
      this.nextStartAt = 0;
      this.failures = 0;
    }
    this.loadStore();
    // 序号保持单调，避免浏览器用旧序号过滤掉新事件；只清空历史载荷。
    this.events = [];
    return true;
  }

  ensureDirs() {
    const key = this.identityKey();
    this.loadedIdentity = key;
    const base = path.join(this.appVar, 'chat', key);
    const work = path.join(this.appVar, 'chat-workspaces', key);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(base, 0o700); fs.chmodSync(work, 0o700); } catch (_) { /* ignore */ }
    const id = this.identity();
    if (id.user !== 'root') {
      try {
        const passwd = fs.readFileSync('/etc/passwd', 'utf8').split('\n')
          .find((line) => line.split(':')[0] === id.user);
        if (passwd) {
          const uid = Number(passwd.split(':')[2]);
          const gid = Number(passwd.split(':')[3]);
          if (Number.isFinite(uid) && Number.isFinite(gid)) {
            fs.chownSync(base, uid, gid);
            fs.chownSync(work, uid, gid);
            fs.chmodSync(base, 0o700);
            fs.chmodSync(work, 0o700);
          }
        }
      } catch (_) { /* ignore */
      }
    }
    this.storeFile = path.join(base, 'conversations.json');
    this.pidFile = path.join(this.appVar, `chat-${key}.pid`);
    this.workdir = work;
  }

  loadStore() {
    this.ensureDirs();
    try {
      const data = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));
      if (data && Array.isArray(data.sessions)) {
        this.store = {
          version: 1,
          activeId: safeId(data.activeId) || '',
          sessions: data.sessions.filter((s) => s && safeId(s.id)).slice(0, MAX_SESSIONS),
        };
      }
    } catch (_) {
      this.store = emptyStore();
    }
    if (!this.store.sessions.some((s) => s.id === this.store.activeId)) {
      this.store.activeId = this.store.sessions[0]?.id || '';
    }
  }

  saveStore() {
    this.ensureDirs();
    const tmp = `${this.storeFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.storeFile);
  }

  publicSession(s, includeMessages) {
    const out = {
      id: s.id,
      acpSessionId: s.acpSessionId || '',
      title: s.title || '新对话',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
      lastError: s.lastError || '',
    };
    if (includeMessages) out.messages = (s.messages || []).slice(-MAX_MESSAGES_PER_SESSION);
    return out;
  }

  listSessions() {
    return this.store.sessions
      .slice()
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map((s) => this.publicSession(s, false));
  }

  getSession(id) {
    return this.store.sessions.find((s) => s.id === id) || null;
  }

  status() {
    const id = this.identity();
    const runtime = this.runtimeInfo();
    return {
      running: !!(this.proc && this.initialized),
      starting: !!this.starting,
      pid: this.proc ? this.proc.pid || 0 : 0,
      state: this.statusText,
      error: this.lastError,
      runtimeVersion: runtime.version,
      supported: runtime.supported,
      reason: runtime.reason,
      user: id.user,
      activeId: this.store.activeId,
      activeTurn: this.activeTurn ? {
        sessionId: this.activeTurn.sessionId,
        startedAt: this.activeTurn.startedAt,
      } : null,
      keepalive: true,
      eventSeq: this.eventSeq,
    };
  }

  runtimeInfo() {
    try {
      const root = this.runtimeDir();
      let version = runtimeVersion(root);
      if (root.endsWith(path.join('runtime', 'current')) && version !== '2.40.2') {
        const target = path.join(path.dirname(root), '2.40.2');
        if (fs.existsSync(path.join(target, 'doubao'))) version = '2.40.2';
      }
      if (!atLeast(version, 2, 39)) {
        return {
          version,
          supported: false,
          reason: `当前内置运行时 ${version || '未知'} 不支持独立问答，请先在「管理 → 上游升级」升级到 2.39.1 或更高版本。`,
        };
      }
      if (atLeast(version, 2, 41)) {
        return {
          version,
          supported: false,
          reason: `问答安全补丁尚未适配运行时 ${version}，已停止问答以避免绕过工具限制；请等待应用更新。`,
        };
      }
      const marker = fs.readFileSync(
        path.join(root, 'resources/js_app/entry-cli-router/main.js'), 'utf8'
      );
      if (!marker.includes('const __DBF_CHAT__=')) {
        return { version, supported: false, preparing: true, reason: '正在应用问答安全补丁，请稍候。' };
      }
      return { version, supported: true, reason: '' };
    } catch (err) {
      return { version: '', supported: false, reason: `运行时不可用：${err.message}` };
    }
  }

  applyRuntimePatch() {
    const root = this.runtimeDir();
    if (this.spawnFile) return { version: 'test', changed: [] };
    if (runtimeVersion(root) !== '2.40.2') {
      const staged = path.join(path.dirname(root), '2.40.2');
      if (fs.existsSync(path.join(staged, 'doubao'))) {
        const link = path.join(path.dirname(root), 'current.tmp');
        try {
          fs.rmSync(link, { force: true });
          fs.symlinkSync(staged, link);
          fs.renameSync(link, root);
        } catch (err) {
          this.log(`切换 2.40.2 运行时失败：${err.message}`);
        }
      }
    }
    fs.accessSync(path.join(root, 'doubao'), fs.constants.X_OK);
    const result = patchRuntime(root, { chat: true });
    if (result.permissionError) {
      this.log(`问答运行时的终端权限补丁未完全匹配：${result.permissionError}`);
    }
    return result;
  }

  emitEvent(type, data) {
    const event = { seq: ++this.eventSeq, type, at: Date.now(), ...data };
    this.events.push(event);
    if (this.events.length > EVENT_LIMIT) this.events.splice(0, this.events.length - EVENT_LIMIT);
    for (const res of this.clients) {
      try { res.write(`id: ${event.seq}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`); } catch (_) { /* ignore */ }
    }
    this.emit('event', event);
  }

  subscribe(req, res, afterSeq) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    for (const event of this.events) {
      if (event.seq <= afterSeq) continue;
      res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    this.clients.add(res);
    const ping = setInterval(() => {
      try { res.write(`: ping ${Date.now()}\n\n`); } catch (_) { /* ignore */ }
    }, 20000);
    ping.unref();
    req.on('close', () => {
      clearInterval(ping);
      this.clients.delete(res);
    });
  }

  rpc(method, params, timeout = 30000) {
    if (!this.proc || !this.proc.stdin || this.proc.killed) {
      return Promise.reject(new Error('问答进程尚未运行'));
    }
    const id = this.nextRpcId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`问答请求超时：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.proc.stdin.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
    promise.requestId = id;
    return promise;
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin || this.proc.killed) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch (_) { /* ignore */ }
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'session/update') {
      this.handleUpdate(msg.params || {});
      return;
    }
    if (msg.method === 'session/request_permission') {
      this.handlePermission(msg);
      return;
    }
    if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file' ||
        msg.method.startsWith('terminal/')) {
      this.denyRequest(msg, '问答模式已禁用文件和终端操作');
      return;
    }
    if (msg.method === 'elicitation/create') {
      const result = { outcome: { outcome: 'cancelled' } };
      try {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
      } catch (_) { /* ignore */ }
    }
  }

  denyRequest(msg, message) {
    if (msg.id === undefined) return;
    const body = {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message },
    };
    try { this.proc.stdin.write(JSON.stringify(body) + '\n'); } catch (_) { /* ignore */ }
  }

  handlePermission(msg) {
    const p = msg.params || {};
    const call = p.toolCall || {};
    const name = call.title || call.rawInput?.tool_name || call.name || '';
    const options = Array.isArray(p.options) ? p.options : [];
    const reject = options.find((o) => /reject|deny|cancel/i.test(`${o.optionId} ${o.kind}`));
    const allow = options.find((o) => /allow/i.test(`${o.optionId} ${o.kind}`));
    const allowed = allowTool(name);
    const option = allowed ? allow : reject;
    if (!option) {
      this.denyRequest(msg, '没有可用的拒绝选项');
      return;
    }
    if (!allowed) this.recordBlocked(p.sessionId, name);
    const result = { outcome: { outcome: 'selected', optionId: option.optionId } };
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    } catch (_) { /* ignore */ }
  }

  recordBlocked(acpSessionId, tool) {
    const name = String(tool || '未知工具').slice(0, 120);
    const s = this.store.sessions.find((x) => x.acpSessionId === acpSessionId);
    if (!s) return;
    const msg = {
      id: crypto.randomUUID(),
      role: 'notice',
      text: `已阻止非联网工具：${name}`,
      at: nowIso(),
    };
    s.messages.push(msg);
    s.updatedAt = msg.at;
    this.trimMessages(s);
    this.saveStore();
    this.emitEvent('message', { sessionId: s.id, message: msg });
  }

  handleUpdate(params) {
    const acpId = params.sessionId;
    const update = params.update || {};
    const kind = update.sessionUpdate;
    const turn = this.activeTurn;
    if (!turn || turn.acpSessionId !== acpId) return;
    const s = this.getSession(turn.sessionId);
    if (!s) return;

    if (kind === 'agent_message_chunk') {
      const text = update.content?.text || '';
      if (!text) return;
      const offset = turn.text.length;
      turn.text += text;
      let assistant = s.messages.find((m) => m.id === turn.assistantId);
      if (!assistant) {
        assistant = { id: turn.assistantId, role: 'assistant', text: '', at: nowIso(), streaming: true };
        s.messages.push(assistant);
      }
      assistant.text = turn.text;
      s.updatedAt = assistant.at;
      this.emitEvent('delta', { sessionId: s.id, messageId: assistant.id, text, offset });
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = update.content?.text || '';
      if (text) this.emitEvent('thought', { sessionId: s.id, text: text.slice(0, 2000) });
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const title = String(update.title || update.rawInput?.tool_name || '工具').slice(0, 120);
      const status = String(update.status || kind);
      const allowed = allowTool(title);
      this.emitEvent('tool', {
        sessionId: s.id,
        toolCallId: update.toolCallId || '',
        title,
        status,
        allowed,
      });
    }
  }

  async start() {
    if (this.proc && this.initialized) return this.status();
    if (this.starting) return this.starting;
    if (Date.now() < this.nextStartAt) {
      throw new Error(this.lastError || `问答进程将在 ${Math.ceil((this.nextStartAt - Date.now()) / 1000)} 秒后重试`);
    }
    let info = this.runtimeInfo();
    if (!info.supported && !info.preparing) {
      this.lastError = info.reason;
      this.statusText = '需要升级运行时';
      throw new Error(info.reason);
    }
    this.applyRuntimePatch();
    info = this.runtimeInfo();
    if (!info.supported) {
      this.lastError = info.reason;
      this.statusText = '问答不可用';
      throw new Error(info.reason);
    }
    this.ensureDirs();

    const id = this.identity();
    const bin = path.join(this.runtimeDir(), 'doubao');
    const args = ['acp', 'serve', '--permission-mode=default', '-C', this.workdir];
    const env = {
      ...process.env,
      HOME: id.home,
      DOUBAO_CLI_HOME: id.home,
      DOUBAO_PERMISSION_MODE: 'ask_always',
      DOUBAO_CHAT_ONLY: '1',
      USER: id.user,
      LOGNAME: id.user,
      TERM: 'xterm-256color',
      ...(this.extraEnv || {}),
    };
    let file = this.spawnFile || bin;
    let spawnArgs = this.spawnFile ? (this.spawnArgs || []) : args;
    let spawnEnv = env;
    if (id.user !== 'root' && !this.spawnFile) {
      file = 'runuser';
      spawnArgs = ['-u', id.user, '--', 'env',
        `HOME=${id.home}`, `DOUBAO_CLI_HOME=${id.home}`,
        'DOUBAO_PERMISSION_MODE=ask_always', 'DOUBAO_CHAT_ONLY=1',
        `USER=${id.user}`, `LOGNAME=${id.user}`,
        'PATH=/usr/local/bin:/usr/bin:/bin', bin, ...args];
      spawnEnv = process.env;
    }

    this.statusText = '正在启动';
    this.lastError = '';
    const epoch = this.epoch;
    this.starting = (async () => {
      const out = fs.openSync(path.join(this.appVar, 'chat.log'), 'a');
      const proc = spawn(file, spawnArgs, {
        cwd: this.workdir,
        env: spawnEnv,
        detached: false,
        stdio: ['pipe', 'pipe', out],
      });
      fs.closeSync(out);
      this.proc = proc;
      this.buffer = '';
      if (proc.pid) {
        try { fs.writeFileSync(this.pidFile, String(proc.pid), { mode: 0o644 }); } catch (_) { /* ignore */ }
      }
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => this.onStdout(chunk));
      proc.on('error', (err) => this.onExit(proc, err));
      proc.on('exit', (code, signal) => this.onExit(proc, null, code, signal));

      const result = await this.rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'doubao-fnos-chat', version: '1.0.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          mcp: false,
        },
      }, 20000);
      if (epoch !== this.epoch) {
        try { proc.kill('SIGTERM'); } catch (_) { /* ignore */ }
        throw new Error('运行身份已切换，旧问答启动已取消');
      }
      if (!result || result.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error('问答进程的 ACP 协议版本不兼容');
      }
      this.notify('notifications/initialized', {});
      this.initialized = true;
      this.loadedAcpId = '';
      this.failures = 0;
      this.nextStartAt = 0;
      this.statusText = '运行中';
      this.lastError = '';
      this.log(`问答 ACP 已启动 pid=${proc.pid} user=${id.user}`);
      this.emitEvent('status', { status: this.status() });
      return this.status();
    })();

    try {
      return await this.starting;
    } catch (err) {
      if (epoch === this.epoch) {
        this.lastError = this.friendlyError(err);
        this.statusText = /login|auth/i.test(err.message) ? '需要登录' : '启动失败';
        this.failures = Math.min(this.failures + 1, 6);
        const backoff = Math.min(5 * 2 ** this.failures, 300);
        this.nextStartAt = Date.now() + backoff * 1000;
        this.killProc();
        this.scheduleRestart(backoff * 1000);
      }
      throw err;
    } finally {
      if (epoch === this.epoch) this.starting = null;
    }
  }

  friendlyError(err) {
    const raw = String(err?.message || err || '');
    if (/login_required|Authentication required|Run doubao login/i.test(raw)) {
      return '当前运行身份尚未登录豆包，请先在「终端」完成扫码登录，然后点“重新连接”。';
    }
    return raw.slice(0, 500);
  }

  onStdout(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try { this.handleMessage(JSON.parse(line)); } catch (err) {
        this.log(`问答协议解析失败：${err.message}`);
      }
    }
    if (this.buffer.length > 8 * 1024 * 1024) {
      this.log('问答输出缓冲区超限，重启进程');
      this.killProc();
    }
  }

  onExit(proc, err, code, signal) {
    if (proc && this.proc !== proc) return;
    if (!this.proc) return;
    const unexpected = !this.stopping;
    this.initialized = false;
    this.proc = null;
    this.loadedAcpId = '';
    try {
      if (fs.readFileSync(this.pidFile, 'utf8').trim() === String(proc?.pid || '')) {
        fs.rmSync(this.pidFile, { force: true });
      }
    } catch (_) { /* ignore */ }
    this.rejectPending(new Error('问答进程已退出'));
    if (this.activeTurn) this.finishActive(false, '问答进程中断，上次回复可能不完整。');
    if (unexpected) {
      this.failures = Math.min(this.failures + 1, 6);
      const backoff = Math.min(5 * 2 ** this.failures, 300);
      this.nextStartAt = Date.now() + backoff * 1000;
      this.lastError = err ? err.message : `问答进程退出（code=${code} signal=${signal}）`;
      this.statusText = '等待重连';
      this.log(`问答 ACP 退出：${this.lastError}，${backoff} 秒后重试`);
      this.scheduleRestart(backoff * 1000);
    } else {
      this.statusText = '已停止';
    }
    this.emitEvent('status', { status: this.status() });
  }

  rejectPending(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  scheduleRestart(delay) {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start().catch(() => {});
    }, delay);
    if (this.restartTimer.unref) this.restartTimer.unref();
  }

  async guard() {
    if (this.proc || this.starting || Date.now() < this.nextStartAt) return;
    try { await this.start(); } catch (_) { /* start 已记录原因并安排退避 */ }
  }

  killProc() {
    const p = this.proc;
    if (!p) return;
    try { p.kill('SIGTERM'); } catch (_) { /* ignore */ }
    setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) { /* ignore */ } }, 3000).unref();
  }

  async restart() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.nextStartAt = 0;
    this.failures = 0;
    this.lastError = '';
    if (this.proc) {
      this.stopping = true;
      const p = this.proc;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3500);
        p.once('exit', () => { clearTimeout(timer); resolve(); });
        try { p.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
      });
      this.stopping = false;
      if (this.proc === p) {
        this.proc = null;
        this.initialized = false;
      }
    }
    this.epoch += 1;
    return this.start();
  }

  async stop() {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.killProc();
  }

  createSession(title) {
    const s = {
      id: crypto.randomUUID(),
      acpSessionId: '',
      title: String(title || '新对话').slice(0, 80),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      messages: [],
      lastError: '',
    };
    this.store.sessions.unshift(s);
    this.store.sessions = this.store.sessions.slice(0, MAX_SESSIONS);
    this.store.activeId = s.id;
    this.saveStore();
    this.emitEvent('sessions', { activeId: s.id });
    return s;
  }

  async ensureAcpSession(s) {
    if (!this.initialized) {
      this.nextStartAt = 0;
      await this.start();
    }
    if (this.loadedAcpId === s.acpSessionId && s.acpSessionId) return s.acpSessionId;
    if (s.acpSessionId) {
      try {
        await this.rpc('session/load', {
          sessionId: s.acpSessionId,
          cwd: this.workdir,
          mcpServers: [],
          additionalDirectories: [],
        }, 60000);
        this.loadedAcpId = s.acpSessionId;
        return s.acpSessionId;
      } catch (err) {
        this.log(`恢复 ACP 会话失败，将创建新会话：${err.message}`);
        s.acpSessionId = '';
      }
    }
    const result = await this.rpc('session/new', {
      cwd: this.workdir,
      mcpServers: [],
      additionalDirectories: [],
      systemPrompt: {
        mode: 'override',
        content: [{
          type: 'text',
          text: '你是纯问答助手。只允许联网搜索和读取公开网页；不得读写文件、执行命令、操作浏览器、调用 MCP、创建子 Agent 或使用技能。' +
            '如果用户要求这些操作，直接说明问答模式不支持，不要尝试绕过。回答使用中文，除非用户使用其他语言。',
        }],
      },
    }, 60000);
    if (!result || !safeId(result.sessionId)) throw new Error('未能创建问答会话');
    s.acpSessionId = result.sessionId;
    this.loadedAcpId = result.sessionId;
    this.saveStore();
    return s.acpSessionId;
  }

  async selectSession(id) {
    const s = this.getSession(id);
    if (!s) throw new Error('会话不存在');
    if (this.activeTurn || this.promptPreparing) throw new Error('当前对话正在生成，请先停止');
    this.store.activeId = id;
    this.saveStore();
    if (s.acpSessionId && this.initialized) {
      try { await this.ensureAcpSession(s); } catch (err) { this.lastError = err.message; }
    }
    this.emitEvent('sessions', { activeId: id });
    return this.publicSession(s, true);
  }

  async removeSession(id) {
    if (this.activeTurn?.sessionId === id || this.promptPreparing) throw new Error('请先停止生成再删除对话');
    const idx = this.store.sessions.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const s = this.store.sessions[idx];
    if (s.acpSessionId && this.initialized) {
      try { await this.rpc('session/delete', { sessionId: s.acpSessionId }, 15000); } catch (_) { /* 本地仍删除 */ }
    }
    this.store.sessions.splice(idx, 1);
    if (this.store.activeId === id) this.store.activeId = this.store.sessions[0]?.id || '';
    this.saveStore();
    this.emitEvent('sessions', { activeId: this.store.activeId });
  }

  renameSession(id, title) {
    const s = this.getSession(id);
    if (!s) throw new Error('会话不存在');
    const t = String(title || '').trim().slice(0, 80);
    if (!t) throw new Error('标题不能为空');
    s.title = t;
    s.updatedAt = nowIso();
    this.saveStore();
    this.emitEvent('sessions', { activeId: this.store.activeId });
  }

  trimMessages(s) {
    if (s.messages.length <= MAX_MESSAGES_PER_SESSION) return;
    s.messages = s.messages.slice(-MAX_MESSAGES_PER_SESSION);
  }

  async prompt(sessionId, text) {
    if (this.activeTurn || this.promptPreparing) throw new Error('已有对话正在生成，请等待或先停止');
    const s = this.getSession(sessionId);
    if (!s) throw new Error('会话不存在');
    const content = String(text || '').trim();
    if (!content) throw new Error('问题不能为空');
    if (content.length > MAX_PROMPT) throw new Error(`问题过长，最多 ${MAX_PROMPT} 个字符`);
    this.promptPreparing = true;
    let acpId;
    try {
      if (!this.initialized) {
        this.nextStartAt = 0;
        await this.start();
      }
      acpId = await this.ensureAcpSession(s);
    } finally {
      this.promptPreparing = false;
    }
    const at = nowIso();
    const userMessage = { id: crypto.randomUUID(), role: 'user', text: content, at };
    s.messages.push(userMessage);
    if (!s.title || s.title === '新对话') s.title = content.replace(/\s+/g, ' ').slice(0, 42);
    s.updatedAt = at;
    s.lastError = '';
    this.trimMessages(s);
    this.saveStore();
    this.store.activeId = s.id;
    this.emitEvent('message', { sessionId: s.id, message: userMessage });
    this.emitEvent('sessions', { activeId: s.id });

    const assistantId = crypto.randomUUID();
    this.activeTurn = {
      sessionId: s.id,
      acpSessionId: acpId,
      assistantId,
      promptRequestId: 0,
      startedAt: at,
      text: '',
    };
    this.emitEvent('turn_start', { sessionId: s.id, assistantId, startedAt: at });
    this.statusText = '正在回答';

    // 先返回 HTTP，prompt 的 RPC 在后台等待；长回答不受网关请求超时影响。
    const promptCall = this.rpc('session/prompt', {
      sessionId: acpId,
      prompt: [{ type: 'text', text: content }],
    }, 30 * 60 * 1000);
    if (this.activeTurn) this.activeTurn.promptRequestId = promptCall.requestId;
    promptCall.then((result) => {
      if (!this.activeTurn || this.activeTurn.promptRequestId !== promptCall.requestId) return;
      this.finishActive(true, '', result?.stopReason || 'end_turn');
    }).catch((err) => {
      if (!this.activeTurn || this.activeTurn.promptRequestId !== promptCall.requestId) return;
      this.finishActive(false, this.friendlyError(err));
    });
    return { ok: true };
  }

  finishActive(ok, errorText, stopReason) {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;
    const s = this.getSession(turn.sessionId);
    if (s) {
      let assistant = s.messages.find((m) => m.id === turn.assistantId);
      if (!assistant && turn.text) {
        assistant = { id: turn.assistantId, role: 'assistant', text: turn.text, at: nowIso() };
        s.messages.push(assistant);
      }
      if (assistant) {
        assistant.streaming = false;
        assistant.at = assistant.at || nowIso();
      }
      if (!ok && stopReason === 'cancelled') {
        s.messages.push({ id: crypto.randomUUID(), role: 'notice', text: errorText || '已停止生成。', at: nowIso() });
      } else if (!ok) {
        s.lastError = errorText;
        s.messages.push({ id: crypto.randomUUID(), role: 'error', text: errorText, at: nowIso() });
      }
      s.updatedAt = nowIso();
      this.trimMessages(s);
      this.saveStore();
    }
    this.statusText = this.proc ? '运行中' : '等待重连';
    this.emitEvent('turn_end', {
      sessionId: turn.sessionId,
      assistantId: turn.assistantId,
      ok,
      error: errorText || '',
      stopReason: stopReason || '',
    });
    this.emitEvent('status', { status: this.status() });
  }

  async cancel(sessionId) {
    const turn = this.activeTurn;
    if (!turn || turn.sessionId !== sessionId) return;
    this.notify('session/cancel', { sessionId: turn.acpSessionId });
    // 某些版本取消后不返回 prompt 响应；立即解除本地忙碌状态，
    // 旧 RPC 的迟到响应会因 activeTurn / requestId 不匹配而被丢弃。
    this.finishActive(false, '已停止生成。', 'cancelled');
  }
}

module.exports = { ChatBroker, allowTool, safeId, WEB_TOOL_EXACT };
