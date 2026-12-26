/* eslint-disable @typescript-eslint/no-require-imports, no-undef */
const vscode = require('vscode');
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { existsSync } = require('node:fs');
const { readFile, realpath } = require('node:fs/promises');
const { homedir } = require('node:os');
const { isAbsolute, join } = require('node:path');

const permissions = ['chat.read', 'chat.send'];
const workspaceKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const API_ERRORS = new Set(['BreezellRateLimited', 'BreezellInvalidRequest', 'BreezellPermissionDenied', 'BreezellNotSignedIn']);

async function localBridgeConfig() {
  const folder = vscode.workspace.workspaceFolders;
  if (!folder?.length || folder.some(item => item.uri.scheme !== 'file') || vscode.env.remoteName) return;
  const workspaceFile = vscode.workspace.workspaceFile;
  if (folder.length > 1 && workspaceFile?.scheme !== 'file') return;
  const choice = vscode.workspace.getConfiguration('orbisBreezell').get('bridgeFile');
  const current = join(homedir(), '.orbis'), legacy = join(homedir(), '.pi-remote');
  const path = choice || join(!existsSync(current) && existsSync(legacy) ? legacy : current, 'breezell-bridge.json');
  if (!isAbsolute(path)) return;
  const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''));
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      typeof config.token !== 'string' || !/^[a-f0-9]{64}$/u.test(config.token) ||
      config.workspace !== undefined && (typeof config.workspace !== 'string' || !isAbsolute(config.workspace))) return;
  const cwd = await realpath(folder[0].uri.fsPath);
  if (config.workspace && (folder.length !== 1 || workspaceKey(cwd) !== workspaceKey(await realpath(config.workspace)))) return;
  return { ...config, cwd, ...(workspaceFile?.scheme === 'file' ? { workspaceFile: await realpath(workspaceFile.fsPath) } : {}) };
}

function summary(row) {
  const time = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return { id: row.id, title: String(row.title ?? '').slice(0, 256), createdAt: time(row.createdAt),
    updatedAt: time(row.updatedAt), messageCount: Math.min(100_000, time(row.messageCount)), activity: row.activity ?? 'idle' };
}

function activate(context) {
  const api = vscode.breezell;
  const chat = api?.chat;
  const supported = api?.apiVersion === 1 && typeof WebSocket === 'function' &&
    ['listConversations', 'getConversation', 'send', 'stop', 'onDidChangeConversation', 'onDidStartTurn', 'onDidFinishTurn', 'conversationOfTurn']
      .every(key => typeof chat?.[key] === 'function');
  let socket;
  let connecting = false;
  let prompting = false;
  let disposed = false;
  let generation = 0;
  const receipts = new Map();
  const turns = new Map();
  const changes = new Set();
  let changeTimer;

  const close = () => {
    generation++;
    const connection = socket;
    socket = undefined;
    connection?.close();
  };
  const permissionStates = () => Promise.all(permissions.map(permission => api.permissionState(permission)));
  const allowed = async () => (await permissionStates()).every(state => state === 'granted');
  async function optionalPermission(permission) {
    const state = await api.permissionState(permission);
    if (state !== 'ask') return state === 'granted';
    return api.requestPermission(permission);
  }
  const emit = (connection, message) => {
    if (socket === connection && connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
  };
  const changed = id => {
    if (!id || !socket) return;
    changes.add(id);
    changeTimer ??= setTimeout(() => {
      changeTimer = undefined;
      if (socket) for (const conversationId of changes) emit(socket, { type: 'changed', conversationId });
      changes.clear();
    }, 200);
  };

  async function serve(event, connection) {
    let request;
    try { request = JSON.parse(event.data); } catch { return; }
    if (typeof request?.id !== 'string' || request.id.length > 256) return;
    const { method, id, conversationId } = request;
    if (!['list', 'read', 'send', 'stop', 'models', 'approve', 'reject', 'show'].includes(method)) return;
    if (!['list', 'models'].includes(method) && (typeof conversationId !== 'string' || !conversationId || conversationId.length > 256)) return;
    const failure = code => emit(connection, { type: 'failure', id, code });
    try {
      const permitted = await allowed();
      if (socket !== connection) return;
      if (!permitted) { failure('BreezellPermissionDenied'); close(); return; }
      let value;
      if (method === 'list') {
        value = (await chat.listConversations()).filter(row => !row.subagent).slice(0, 200).map(summary);
      } else if (method === 'models') {
        if (!await optionalPermission('models.select')) {
          failure('BreezellPermissionDenied'); return;
        }
        if (socket !== connection) return;
        value = await api.models.list();
      } else {
        const conversation = await chat.getConversation(conversationId);
        if (conversation?.id !== conversationId || conversation.subagent) { failure('BreezellInvalidRequest'); return; }
        if (socket !== connection) return;
        if (method === 'read') {
          const detailed = request.detailVersion === 2;
          const messages = [];
          const budget = { remaining: 450_000 };
          const take = (value, limit) => {
            const text = String(value ?? '').slice(0, Math.min(limit, budget.remaining));
            budget.remaining -= text.length;
            return text;
          };
          for (const row of conversation.messages.slice(-250).reverse()) {
            if (!['user', 'assistant', 'tool', 'error'].includes(row.kind)) continue;
            if (!detailed && row.kind === 'tool') continue;
            const entry = { index: row.index, kind: row.kind };
            if (Number.isSafeInteger(row.time) && row.time >= 0) entry.time = row.time;
            if (row.kind === 'tool') {
              entry.id = String(row.id ?? '').slice(0, 256);
              entry.name = String(row.name ?? 'tool').slice(0, 256);
              entry.status = row.status;
              entry.params = {};
              for (const key of ['command', 'path', 'file_path', 'pattern']) {
                if (typeof row.params?.[key] === 'string') entry.params[key] = take(row.params[key], 4_000);
              }
              entry.resultLength = Number.isSafeInteger(row.resultLength) && row.resultLength >= 0 ? row.resultLength : String(row.result ?? '').length;
              entry.result = take(row.result, 20_000);
              if (typeof row.mcpServer === 'string') entry.mcpServer = row.mcpServer.slice(0, 256);
              if (row.plugin && typeof row.plugin.id === 'string' && typeof row.plugin.name === 'string')
                entry.plugin = { id: row.plugin.id.slice(0, 256), name: row.plugin.name.slice(0, 256) };
            } else {
              entry.text = take(row.text, 100_000);
              if (detailed && row.kind === 'assistant') {
                if (typeof row.reasoning === 'string') entry.reasoning = take(row.reasoning, 100_000);
                if (row.usage && typeof row.usage === 'object') entry.usage = row.usage;
              } else if (row.kind === 'user') {
                const receipt = receipts.get(JSON.stringify([conversationId, row.index]));
                if (receipt?.text === row.text && receipt.time === row.time) entry.clientMessageId = receipt.messageId;
                if (detailed && Array.isArray(row.attachments)) entry.attachments = row.attachments.slice(0, 10).map(path => take(path, 4096));
                if (detailed && Array.isArray(row.recalledMemories)) entry.recalledMemories = row.recalledMemories.slice(0, 64).map(memory => ({
                  id: take(memory.id, 256), summary: take(memory.summary, 4_000),
                  ...(typeof memory.detail === 'string' ? { detail: take(memory.detail, 12_000) } : {}),
                  ...(typeof memory.priority === 'string' ? { priority: memory.priority.slice(0, 64) } : {}),
                  ...(memory.source === 'resident' || memory.source === 'relevant' ? { source: memory.source } : {}),
                }));
                if (detailed && row.memoryUse && typeof row.memoryUse === 'object') entry.memoryUse = row.memoryUse;
                if (detailed && row.automatedBy && typeof row.automatedBy.id === 'string' && typeof row.automatedBy.name === 'string')
                  entry.automatedBy = { id: row.automatedBy.id.slice(0, 256), name: row.automatedBy.name.slice(0, 256) };
              }
            }
            messages.push(entry);
            if (budget.remaining === 0) break;
          }
          const pendingApprovals = conversation.messages.filter(row => row.kind === 'tool' && row.status === 'awaitingApproval' &&
            typeof row.id === 'string' && typeof row.name === 'string');
          let params;
          if (pendingApprovals.length === 1 && pendingApprovals[0].params !== undefined) {
            try { params = JSON.stringify(pendingApprovals[0].params)?.slice(0, 4000); }
            catch { params = '工具参数无法显示'; }
          }
          const pendingApproval = pendingApprovals.length === 1 ? { id: pendingApprovals[0].id,
            name: pendingApprovals[0].name, ...(params === undefined ? {} : { params }) } : undefined;
          value = { ...summary(conversation), messages: messages.reverse(), turn: turns.get(conversationId),
            ...(!detailed ? { streaming: conversation.streaming?.text?.slice(0, 100_000) } : {
              features: { workspaceMessages: true, show: typeof chat.show === 'function' },
            ...(typeof conversation.streaming === 'string' ? { streaming: take(conversation.streaming, 100_000) } : conversation.streaming ? {
              streaming: { ...(typeof conversation.streaming.text === 'string' ? { text: take(conversation.streaming.text, 100_000) } : {}),
                ...(typeof conversation.streaming.reasoning === 'string' ? { reasoning: take(conversation.streaming.reasoning, 100_000) } : {}),
                ...(typeof conversation.streaming.tool === 'string' ? { tool: conversation.streaming.tool.slice(0, 256) } : {}) },
            } : {}),
            ...(conversation.usage ? { usage: conversation.usage } : {}),
            ...(pendingApproval && typeof chat.approve === 'function' && typeof chat.reject === 'function' ? { pendingApproval } : {}) }) };
        } else if (method === 'stop') {
          await chat.stop(conversationId);
          value = true;
        } else if (method === 'show') {
          if (typeof chat.show !== 'function') { failure('BreezellInvalidRequest'); return; }
          await chat.show(conversationId);
          value = true;
        } else if (method === 'approve' || method === 'reject') {
          if (typeof chat[method] !== 'function') { failure('BreezellInvalidRequest'); return; }
          if (!await optionalPermission('chat.approve')) {
            failure('BreezellPermissionDenied'); return;
          }
          // A desktop user can resolve the original tool call while the permission dialog is open.
          const latest = await chat.getConversation(conversationId);
          if (socket !== connection) return;
          const pending = latest?.messages.filter(row => row.kind === 'tool' && row.status === 'awaitingApproval');
          if (latest?.id !== conversationId || latest.subagent || latest.activity !== 'awaitingApproval' || pending?.length !== 1 ||
              pending[0].id !== request.toolCallId) { failure('BreezellInvalidRequest'); return; }
          await chat[method](conversationId);
          value = true;
        } else {
          const { text, messageId } = request;
          if (typeof text !== 'string' || !text.trim() || text.length > 100_000) { failure('BreezellInvalidRequest'); return; }
          const attachments = request.attachments;
          if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 10 ||
              attachments.some(path => typeof path !== 'string' || path.length > 4096 || !isAbsolute(path)))) {
            failure('BreezellInvalidRequest'); return;
          }
          const model = request.model;
          if (model !== undefined && (typeof model?.provider !== 'string' || typeof model?.model !== 'string')) {
            failure('BreezellInvalidRequest'); return;
          }
          const mode = request.mode;
          if (mode !== undefined && !['normal', 'agent', 'plan'].includes(mode)) { failure('BreezellInvalidRequest'); return; }
          const result = await chat.send(text, { conversationId, ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(attachments?.length ? { attachments } : {}) });
          value = result.conversationId;
          if (value === conversationId && typeof messageId === 'string' && messageId.length > 0 && messageId.length <= 256) {
            const after = await Promise.resolve(chat.getConversation(conversationId)).catch(() => undefined);
            const previous = conversation.messages.at(-1)?.index ?? -1;
            const added = after?.messages.filter(row => row.kind === 'user' && row.index > previous);
            if (socket === connection && added?.length === 1 && added[0].text === text) {
              const row = added[0];
              receipts.set(JSON.stringify([conversationId, row.index]), { messageId, text, time: row.time });
              if (receipts.size > 256) receipts.delete(receipts.keys().next().value);
            }
          }
        }
      }
      emit(connection, { type: 'result', id, value });
      if (socket === connection && (method === 'send' || method === 'stop')) changed(conversationId);
    } catch (error) {
      failure(API_ERRORS.has(error?.name) ? error.name : 'unconfirmed');
      if (socket === connection && (error?.name === 'BreezellPermissionDenied' || error?.name === 'BreezellNotSignedIn')) close();
    }
  }

  async function connect() {
    if (!supported || disposed || socket || connecting) return;
    connecting = true;
    const attempt = generation;
    try {
      const config = await localBridgeConfig();
      if (!config || disposed || attempt !== generation || api.account.isSignedIn === false) return;
      const states = await permissionStates();
      const needsPermission = states.some(state => state !== 'granted');
      if (needsPermission && (!config.requestPermissions || prompting || states.includes('denied') || !(await api.app?.focus())?.lastUsed)) return;
      if (disposed || attempt !== generation) return;
      const connection = new WebSocket(`ws://127.0.0.1:${config.port}/breezell`);
      const clientNonce = randomBytes(32).toString('hex');
      let authorized = false;
      socket = connection;
      connection.addEventListener('open', () => emit(connection, { type: 'hello', version: 1, nonce: clientNonce, cwd: config.cwd,
        workspaceFile: config.workspaceFile }));
      connection.addEventListener('message', event => {
        if (socket !== connection) return;
        if (authorized) { void serve(event, connection); return; }
        try {
          const challenge = JSON.parse(event.data);
          if (challenge?.type !== 'challenge' || !/^[a-f0-9]{64}$/u.test(challenge.nonce) || !/^[a-f0-9]{64}$/u.test(challenge.proof)) {
            connection.close(4001); return;
          }
          const proof = role => createHmac('sha256', Buffer.from(config.token, 'hex'))
            .update(JSON.stringify([role, clientNonce, challenge.nonce, config.cwd, ...(config.workspaceFile ? [config.workspaceFile] : [])])).digest();
          if (!timingSafeEqual(proof('host'), Buffer.from(challenge.proof, 'hex'))) { connection.close(4001); return; }
          if (needsPermission) {
            close();
            prompting = true;
            void requestPermissions().catch(() => {}).finally(() => { prompting = false; void connect(); });
            return;
          }
          authorized = true;
          emit(connection, { type: 'authorize', proof: proof('extension').toString('hex') });
        } catch { connection.close(4001); }
      });
      connection.addEventListener('close', () => { if (socket === connection) socket = undefined; });
    } catch { /* The command below reports missing configuration without printing the token. */ }
    finally { connecting = false; }
  }

  async function requestPermissions() {
    for (const permission of permissions) {
      const state = await api.permissionState(permission);
      if (state !== 'granted' && (state !== 'ask' || !await api.requestPermission(permission))) return false;
    }
    return true;
  }

  context.subscriptions.push(vscode.commands.registerCommand('orbisBreezell.connect', async () => {
    if (!supported) { void vscode.window.showErrorMessage('This Breezell build does not expose the required plugin API.'); return; }
    if (!await localBridgeConfig().catch(() => undefined)) {
      void vscode.window.showErrorMessage('Open a local workspace in Breezell and enable the Breezell agent in Orbis Host.'); return;
    }
    if (!await requestPermissions()) { void vscode.window.showErrorMessage('Allow Orbis to read and send messages in Breezell → Box → Plugins.'); return; }
    await connect();
    void vscode.window.showInformationMessage('Orbis bridge configured. Start Orbis Host to publish this workspace.');
  }));
  if (!supported) return;
  if (typeof vscode.window.registerUriHandler === 'function') context.subscriptions.push(vscode.window.registerUriHandler({
    handleUri(uri) { if (uri.path === '/connect') void connect(); },
  }));
  let turnEventLane = Promise.resolve();
  const observeTurn = (turn, finished) => {
    const at = Date.now(), observedGeneration = generation;
    turnEventLane = turnEventLane.then(async () => {
      if (observedGeneration !== generation) return;
      const id = await chat.conversationOfTurn(turn.turnId);
      if (!id || observedGeneration !== generation) return;
      const previous = turns.get(id);
      const durationMs = Number.isSafeInteger(turn.durationMs) && turn.durationMs >= 0 ? turn.durationMs : 0;
      const startedAt = previous?.turnId === turn.turnId ? previous.startedAt : Math.max(0, at - durationMs);
      const outcome = { completed: 'completed', stopped: 'cancelled', error: 'failed' }[turn.outcome] || 'unknown';
      turns.set(id, { turnId: turn.turnId, startedAt, ...(finished ? { durationMs, outcome } : {}) });
      if (turns.size > 256) turns.delete(turns.keys().next().value);
      changed(id);
    }).catch(() => {});
  };
  const retry = setInterval(() => void connect(), 3_000);
  context.subscriptions.push(
    chat.onDidChangeConversation(change => changed(change.conversationId)),
    chat.onDidStartTurn(turn => observeTurn(turn, false)),
    chat.onDidFinishTurn(turn => observeTurn(turn, true)),
    api.onDidChangePermissions(async () => {
      // Granting the optional permission must not drop the request that opened its dialog.
      if (!await allowed().catch(() => false)) close();
      void connect();
    }),
    api.account.onDidChangeSignIn(() => { receipts.clear(); turns.clear(); close(); void connect(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { receipts.clear(); turns.clear(); close(); void connect(); }),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('orbisBreezell')) { close(); void connect(); } }),
    { dispose() { disposed = true; clearInterval(retry); clearTimeout(changeTimer); close(); } },
  );
  void connect();
}

module.exports = { activate };
