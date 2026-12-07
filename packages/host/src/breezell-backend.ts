import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RecoverableSessionSource, SessionSyncPreparer, type AgentSessionSummary, type RemoteSessionEntry,
  createToolSummary, type ChatMessage, type InteractionRequest, type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata, type SessionLiveState } from "@orbis/protocol";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { breezellAttachments, breezellCatalog, breezellModels, BreezellConnectionError, listenBreezell,
  breezellMode, type BreezellConversation, type BreezellPeer } from "./breezell-connection.js";
import { BREEZELL_PREFIX } from "./device-agent-visibility.js";
import { exitViewCapability, matchesViewExit } from "./shared-session-view.js";
import { ActivationError } from "./spawner.js";

type RecordState = {
  peer: BreezellPeer;
  nativeId: string;
  models: z.infer<typeof breezellModels>;
  features?: BreezellConversation["features"];
  selectedModel?: z.infer<typeof breezellModels>[number];
  selectedMode?: z.infer<typeof breezellMode>;
  generation: string;
  source: RecoverableSessionSource;
  preparer: SessionSyncPreparer;
  entries: RemoteSessionEntry[];
  runtime?: RuntimeMetadata;
  live: SessionLiveState;
  fetching: boolean;
  dirty: boolean;
  sending: boolean;
  approval?: { requestId: string; toolCallId: string };
};

type CatalogRow = { summary: AgentSessionSummary; nativeId: string };
type Workspace = { peer: BreezellPeer; catalog: Map<string, CatalogRow>; timer: ReturnType<typeof setInterval>; listing: boolean; ready: boolean };
const modelKey = (model: z.infer<typeof breezellModels>[number]) => JSON.stringify([model.provider, model.model]);

function usageText(usage: Record<string, number | undefined>, label = "用量"): string | undefined {
  const fields = [["输入", usage.inputTokens], ["输出", usage.outputTokens], ["缓存读取", usage.cacheReadTokens], ["缓存写入", usage.cacheWriteTokens]] as const;
  const values = fields.filter(([, value]) => value !== undefined).map(([name, value]) => `${name} ${value!.toLocaleString("zh-CN")}`);
  return values.length ? `${label}：${values.join(" · ")}` : undefined;
}

function projectMessages(hostId: string, sessionId: string, value: BreezellConversation): RemoteSessionEntry[] {
  const entries: RemoteSessionEntry[] = [];
  for (const row of value.messages) {
    const entryId = `${sessionId}:${row.index}`;
    const timestamp = row.time ?? value.createdAt;
    const parentId = entries.at(-1)?.entryId ?? null;
    if (row.kind === "tool") {
      const toolName = row.plugin ? `${row.plugin.name}: ${row.name}` : row.name;
      const path = typeof row.params.path === "string" ? row.params.path : typeof row.params.file_path === "string" ? row.params.file_path : undefined;
      const command = typeof row.params.command === "string" && /^(?:bash|shell|execute|commandExecution|Bash)$/iu.test(row.name)
        ? row.params.command : undefined;
      const pattern = typeof row.params.pattern === "string" && /^(?:Grep|Glob)$/u.test(row.name) ? row.params.pattern : undefined;
      const inputSummary = command ?? (path && /^(?:read|write|edit|Read|Write|Edit|MultiEdit|NotebookEdit)$/u.test(row.name) ? path : pattern);
      const failed = row.status === "failed" || row.status === "invalid";
      const phase = row.status === "awaitingApproval" || row.status === "running" ? "running"
        : row.status === "rejected" ? "cancelled" : "finished";
      const summary = createToolSummary({ tool: { agent: { hostId, agentKind: "breezell", sessionId }, toolCallId: row.id },
        toolName, phase, order: row.index, ...(failed ? { isError: true } : {}),
        ...(inputSummary === undefined ? {} : { inputSummary }), ...(row.result ? { resultSummary: row.result } : {}),
        contents: [
          { part: "arguments", format: "json", availability: "temporarily-unavailable", readCapability: "none" },
          { part: "result", format: "text", availability: "temporarily-unavailable", readCapability: "none" },
        ] });
      const message: ChatMessage = { messageId: entryId, role: "tool", timestamp, toolCallId: row.id, toolName,
        ...(failed ? { isError: true } : {}), content: [], toolSummary: summary };
      entries.push({ entryId, parentId, timestamp: String(timestamp), type: "message",
        data: { message, breezellTool: { status: row.status, resultLength: row.resultLength,
          ...(row.mcpServer ? { mcpServer: row.mcpServer } : {}), ...(row.plugin ? { plugin: row.plugin } : {}) } } });
      continue;
    }
    const content: ChatMessage["content"] = [];
    let role: ChatMessage["role"] = row.kind === "user" ? "user" : "assistant";
    if (row.kind === "assistant" && row.reasoning) content.push({ type: "thinking", text: row.reasoning });
    if (row.kind === "user" && row.automatedBy) content.push({ type: "render", renderKind: "breezell_plugin_message",
      text: `由 ${row.automatedBy.name} 插件发送` });
    if (row.text) content.push({ type: "text", text: row.text });
    if (row.kind === "user") {
      for (const attachment of row.attachments ?? []) {
        const name = basename(attachment.replace(/[\\/]+$/u, "")) || attachment;
        const image = /\.(?:png|jpe?g|gif|webp)$/iu.test(name);
        content.push({ type: "render", renderKind: image ? "image" : "document", text: `${image ? "图片" : "附件"}：${name}` });
      }
      for (const memory of row.recalledMemories ?? []) content.push({ type: "render", renderKind: "breezell_memory",
        text: `记忆：${memory.summary}${memory.detail ? `\n${memory.detail}` : ""}` });
      if (row.memoryUse) content.push({ type: "render", renderKind: "breezell_memory_use",
        text: `已注入 ${row.memoryUse.resident + row.memoryUse.relevant} 条记忆（常驻 ${row.memoryUse.resident} · 相关 ${row.memoryUse.relevant}）` });
    }
    if (row.kind === "assistant" && row.usage) {
      const text = usageText(row.usage);
      if (text) content.push({ type: "render", renderKind: "breezell_usage", text });
    }
    if (!content.length) content.push({ type: "text", text: "" });
    if (row.kind === "error") role = "assistant";
    const message: ChatMessage = { messageId: entryId, role, timestamp, content,
      ...(row.kind === "error" ? { isError: true } : {}), ...(row.kind === "user" && row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}) };
    entries.push({ entryId, parentId, timestamp: String(timestamp), type: "message",
      data: { message, ...(row.kind === "assistant" && row.usage ? { breezellUsage: row.usage } : {}),
        ...(row.kind === "user" && row.memoryUse ? { breezellMemoryUse: row.memoryUse } : {}) } });
  }
  if (value.usage && entries.length) {
    const text = usageText(value.usage, `会话累计用量（${value.usage.replies} 次回复，${value.usage.repliesWithoutUsage} 次无用量数据）`);
    if (text) {
      const entryId = `${sessionId}:usage`;
      const timestamp = value.updatedAt;
      const message: ChatMessage = { messageId: entryId, role: "custom", timestamp,
        content: [{ type: "render", renderKind: "breezell_conversation_usage", text }] };
      entries.push({ entryId, parentId: entries.at(-1)!.entryId, timestamp: String(timestamp), type: "custom_message",
        data: { display: true, content: message.content, breezellConversationUsage: value.usage } });
    }
  }
  return entries;
}

export class BreezellBackend implements AgentBackend {
  readonly kind = "breezell" as const;
  readonly archivedCatalogSupported = false;
  // The plugin sees bounded catalogs from currently open workspaces.
  readonly catalogComplete = false;
  readonly #controller = new AbortController();
  readonly #records = new Map<string, RecordState>();
  readonly #workspaces = new Map<BreezellPeer, Workspace>();

  constructor(readonly options: {
    hostId: string;
    online: (runtime: RuntimeMetadata) => void;
    offline: (runtimeId: string, reason: string) => void;
    event: (runtimeId: string, event: RuntimeEvent) => void;
    changed: (availabilityChanged: boolean) => void;
  }) {}

  start(stateDir: string): Promise<boolean> {
    return listenBreezell(stateDir, this.#controller.signal, {
      connected: peer => {
        const timer = setInterval(() => void this.#refreshCatalog(workspace), 3_000);
        timer.unref();
        const workspace: Workspace = { peer, timer, catalog: new Map(), ready: false, listing: false };
        this.#workspaces.set(peer, workspace);
        void this.#refreshCatalog(workspace);
      },
      changed: (peer, nativeId) => {
        for (const [id, record] of this.#records) {
          if (record.peer === peer && record.nativeId === nativeId) this.#scheduleRead(id, record);
        }
      },
      disconnected: peer => this.#disconnect(peer),
    });
  }

  close(): void {
    this.#controller.abort();
    for (const peer of this.#workspaces.keys()) this.#disconnect(peer);
  }

  isReady(): boolean { return [...this.#workspaces.values()].some(workspace => workspace.ready); }
  ownsRuntime(id: string): boolean { return id.startsWith(BREEZELL_PREFIX); }
  directoryEntries(): RuntimeMetadata[] { return [...this.#records.values()].flatMap(record => record.runtime ?? []); }
  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    return archived ? [] : [...this.#workspaces.values()].flatMap(workspace => [...workspace.catalog.values()].map(row => row.summary));
  }
  async setArchived(): Promise<void> { throw new Error("Breezell archiving is unavailable"); }
  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    return runtimeId === sessionId ? this.#records.get(runtimeId)?.source.entry(entryId) : undefined;
  }

  async activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (target.type === "new") throw new ActivationError("agent_unsupported", "请先在 Breezell 桌面端创建会话");
    const id = target.sessionId;
    const current = this.#records.get(id);
    if (current?.runtime) return { sessionId: id, spawnMode: "headless" };
    const workspace = [...this.#workspaces.values()].find(candidate => candidate.catalog.has(id));
    const row = workspace?.catalog.get(id);
    if (!workspace || !row) throw new ActivationError("session_not_found", "此 Breezell 工作区未连接，或会话已离开目录");
    const { peer } = workspace;
    if (!current && this.#records.size >= 32) throw new ActivationError("agent_unsupported", "Breezell 已接入的会话过多");
    const value = await peer.read(row.nativeId).catch(() => undefined);
    context?.requireCurrent?.();
    if (!value || !this.#workspaces.has(peer) || value.id !== row.nativeId)
      throw new ActivationError("session_not_found", "无法读取 Breezell 原生会话");
    if (!this.#records.has(id)) {
      const models = await peer.request("models", breezellModels).catch(() => []);
      context?.requireCurrent?.();
      if (!this.#workspaces.has(peer)) throw new ActivationError("session_not_found", "Breezell 工作区已断开连接");
      if (this.#records.has(id)) return { sessionId: id, spawnMode: "headless" };
      const record: RecordState = { peer, nativeId: row.nativeId, generation: randomUUID(), models, features: value.features, entries: [],
        source: new RecoverableSessionSource(id, event => this.options.event(id, event)), preparer: new SessionSyncPreparer(),
        live: { turn: null, messages: [], tools: [], complete: true }, fetching: false, dirty: false, sending: false };
      this.#records.set(id, record);
      this.#publish(id, record, peer, value);
      this.announce(id);
      this.#scheduleRead(id, record);
    }
    return { sessionId: id, spawnMode: "headless" };
  }

  announce(id: string): void {
    const record = this.#records.get(id);
    if (record?.runtime) this.options.event(id, { type: "runtime.capabilities", capabilities: { commands: [exitViewCapability(record.generation),
      ...(record.features?.show ? [{ name: "open", source: "builtin" as const, description: "在 Breezell 桌面端打开此会话" }] : []),
      ...(record.models.length ? [{ name: "model", source: "builtin" as const,
        argument: { kind: "select" as const, required: true,
          options: record.models.slice(0, 100).map(model => ({ value: modelKey(model), label: model.name ?? model.model })) } }] : []),
      ...(record.features?.workspaceMessages ? [{ name: "mode", source: "builtin" as const, description: "设置后续回复的会话模式",
        argument: { kind: "select" as const, required: true, ...(record.selectedMode ? { hint: record.selectedMode } : {}),
          options: breezellMode.options.map(value => ({ value, label: value })) } }] : [])] } });
  }

  dispatchCommand(id: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const record = this.#records.get(id);
    if (!record?.runtime) return "offline";
    if (command.type === "session.sync") {
      try {
        if (command.sessionId !== id) throw new Error();
        const source = record.source.published();
        this.options.event(id, record.preparer.select({ entries: record.entries, sessionId: id, source,
          leafId: source.checkpoint.head.leafId, request: { ...command, range: command.range ?? "preview" } }));
      } catch { this.options.event(id, { type: "runtime.error", commandId, recoverable: true, message: "无法同步 Breezell 历史" }); }
      return "handled";
    }
    if (command.type === "session.close") {
      if (!matchesViewExit(command, id, record.generation)) return "unsupported";
      this.options.event(id, { type: "command.result", commandId, ok: true, status: "success" });
      this.#retire(id, "view_closed");
      return "handled";
    }
    if (command.type === "interaction.respond") {
      if (command.extensionId !== "breezell" || command.response.kind !== "confirm") return "unsupported";
      void this.#respondToApproval(record, id, commandId, command.requestId, command.response.value);
      return "handled";
    }
    if (command.type === "slash.execute" && command.name === "open") {
      if (!record.features?.show || command.args.trim()) return "unsupported";
      void record.peer.request("show", z.literal(true), { conversationId: record.nativeId }).then(() => {
        this.options.event(id, { type: "command.result", commandId, ok: true, status: "success" });
      }, () => this.options.event(id, { type: "command.result", commandId, ok: false, status: "failure", error: "无法在 Breezell 中打开会话" }));
      return "handled";
    }
    if (command.type === "slash.execute" && command.name === "mode") {
      const selected = breezellMode.safeParse(command.args);
      if (!record.features?.workspaceMessages || !selected.success) return "unsupported";
      record.selectedMode = selected.data;
      this.announce(id);
      this.options.event(id, { type: "command.result", commandId, ok: true, status: "success" });
      return "handled";
    }
    if (command.type === "slash.execute" && command.name === "model") {
      const selected = record.models.find(model => modelKey(model) === command.args);
      if (!selected) return "unsupported";
      record.selectedModel = selected;
      this.#publishModel(id, record);
      this.options.event(id, { type: "command.result", commandId, ok: true, status: "success" });
      return "handled";
    }
    if (command.type !== "user_message" && command.type !== "stop") return "unsupported";
    if (command.type === "user_message" && (command.delivery !== undefined || (command.attachments?.length && !record.features?.workspaceMessages))) return "unsupported";
    void this.#command(record.peer, record, id, commandId, command);
    return "handled";
  }

  async #command(peer: BreezellPeer, record: RecordState, id: string, commandId: string,
    command: Extract<RuntimeCommand, { type: "user_message" | "stop" }>): Promise<void> {
    const result = (ok: boolean, error?: string, unconfirmed = false) => this.options.event(id,
      { type: "command.result", commandId, ok, status: ok ? "success" : unconfirmed ? "unconfirmed" : "failure", ...(error ? { error } : {}) });
    if (record.sending) { result(false, "Breezell 正在接收上一条命令"); return; }
    record.sending = true;
    try {
      const conversationId = record.nativeId;
      if (command.type === "stop") await peer.request("stop", z.literal(true), { conversationId });
      else await peer.request("send", z.literal(conversationId), { conversationId, text: command.text, messageId: command.messageId,
        ...(command.attachments?.length ? { attachments: await breezellAttachments(peer.cwd, command.attachments) } : {}),
        ...(record.selectedModel ? { model: { provider: record.selectedModel.provider, model: record.selectedModel.model } } : {}),
        ...(record.selectedMode ? { mode: record.selectedMode } : {}) });
      result(true);
    } catch (error) {
      const code = error instanceof BreezellConnectionError ? error.message : "unknown";
      if (code === "BreezellRateLimited") result(false, "Breezell 发送频率已达上限");
      else if (code === "attachment_invalid") result(false, "图片必须是 Breezell 工作区内不超过 10 MB 的 PNG、JPEG、GIF 或 WebP 文件");
      else if (code === "BreezellInvalidRequest") result(false, "Breezell 拒绝了请求，请检查会话是否正在运行");
      else if (code === "BreezellPermissionDenied" || code === "BreezellNotSignedIn") result(false, "请检查 Breezell 登录及插件权限");
      else result(false, "Breezell 命令结果未确认，请先查看会话", true);
    } finally {
      record.sending = false;
      this.#scheduleRead(id, record);
    }
  }

  async #respondToApproval(record: RecordState, id: string, commandId: string, requestId: string, accept: boolean): Promise<void> {
    const result = (ok: boolean, error?: string, unconfirmed = false) => this.options.event(id,
      { type: "command.result", commandId, ok, status: ok ? "success" : unconfirmed ? "unconfirmed" : "failure", ...(error ? { error } : {}) });
    const approval = record.approval;
    if (!approval || approval.requestId !== requestId) { result(false, "审批请求已失效"); return; }
    if (record.sending) { result(false, "Breezell 正在处理另一条命令"); return; }
    record.sending = true;
    try {
      const conversation = await record.peer.read(record.nativeId);
      if (conversation.pendingApproval?.id !== approval.toolCallId || conversation.activity !== "awaitingApproval") {
        delete record.approval;
        result(false, "Breezell 审批状态已变化，请刷新会话");
        this.options.event(id, { type: "interaction.cancelled", requestId, reason: "cancelled" });
        return;
      }
      await record.peer.request(accept ? "approve" : "reject", z.literal(true), {
        conversationId: record.nativeId, toolCallId: approval.toolCallId,
      });
      delete record.approval;
      this.options.event(id, { type: "interaction.resolved", requestId, source: "remote" });
      result(true);
    } catch (error) {
      const code = error instanceof BreezellConnectionError ? error.message : "unknown";
      if (code === "BreezellPermissionDenied" || code === "BreezellNotSignedIn") result(false, "请检查 Breezell 登录及审批权限");
      else if (code === "BreezellInvalidRequest") result(false, "Breezell 审批状态已变化，请刷新会话");
      else result(false, "Breezell 审批结果未确认，请先查看会话", true);
    } finally {
      record.sending = false;
      this.#scheduleRead(id, record);
    }
  }

  async #refreshCatalog(workspace: Workspace): Promise<void> {
    const { peer } = workspace;
    if (!this.#workspaces.has(peer) || workspace.listing) return;
    workspace.listing = true;
    try {
      const rows = await peer.request("list", breezellCatalog);
      if (!this.#workspaces.has(peer)) return;
      const next = new Map(rows.map(row => {
        const id = BREEZELL_PREFIX + createHash("sha256").update(JSON.stringify([peer.workspace, row.id])).digest("hex");
        const summary: AgentSessionSummary = { agentKind: this.kind, sessionId: id, cwd: peer.cwd, hostname: hostname(),
          name: row.title.trim() || "Breezell", createdAt: row.createdAt, modifiedAt: row.updatedAt, messageCount: row.messageCount };
        return [id, { nativeId: row.id, summary }] as const;
      }));
      const changed = !isDeepStrictEqual(workspace.catalog, next), readyChanged = !this.isReady();
      workspace.catalog = next;
      workspace.ready = true;
      if (changed || readyChanged) this.options.changed(readyChanged);
    } catch { if (this.#workspaces.has(peer)) peer.socket.close(1008); }
    finally { workspace.listing = false; }
  }

  #scheduleRead(id: string, record: RecordState): void {
    const { peer } = record;
    if (!this.#workspaces.has(peer) || this.#records.get(id) !== record) return;
    if (record.fetching || record.sending) { record.dirty = true; return; }
    record.fetching = true;
    void peer.read(record.nativeId).then(value => {
      if (record.sending) { record.dirty = true; return; }
      if (this.#workspaces.has(peer) && this.#records.get(id) === record && value.id === record.nativeId) this.#publish(id, record, peer, value);
    }).catch(() => {
      if (this.#records.get(id) === record) this.#retire(id, "breezell_read_unavailable");
    }).finally(() => {
      record.fetching = false;
      if (record.dirty) { record.dirty = false; this.#scheduleRead(id, record); }
    });
  }

  #publish(id: string, record: RecordState, peer: BreezellPeer, value: BreezellConversation): void {
    const running = value.activity !== "idle";
    const title = value.title.trim() || "Breezell";
    const currentModel = record.selectedModel ?? record.models.find(model => model.current);
    const runtime: RuntimeMetadata = { runtimeId: id, sessionId: id, cwd: peer.cwd, name: title, sessionName: title,
      hostname: hostname(), sessionGraphSync: true, status: value.activity === "awaitingApproval" ? "waiting_local_interaction" : running ? "running" : "idle",
      ...(currentModel ? { model: { provider: currentModel.provider, id: currentModel.model, name: currentModel.name ?? currentModel.model },
        modelSelection: { model: modelKey(currentModel) } } : {}) };
    const first = !record.runtime, changed = !isDeepStrictEqual(record.runtime, runtime);
    record.runtime = runtime;
    if (changed) this.options.online(runtime);
    if (first || changed) this.announce(id);
    const entries = projectMessages(this.options.hostId, id, value);
    const previousTurn = record.live.turn;
    const turn = value.turn ?? (running ? (previousTurn?.outcome === undefined ? previousTurn : null) ?? { turnId: randomUUID(), startedAt: Date.now() }
      : previousTurn && { ...previousTurn, outcome: previousTurn.outcome ?? "unknown" });
    const streaming = typeof value.streaming === "string" ? { text: value.streaming } : value.streaming;
    const streamingContent: ChatMessage["content"] = [];
    if (streaming?.reasoning) streamingContent.push({ type: "thinking", text: streaming.reasoning });
    if (streaming?.text) streamingContent.push({ type: "text", text: streaming.text });
    if (streaming?.tool) streamingContent.push({ type: "render", renderKind: "breezell_streaming_tool", text: `正在调用工具：${streaming.tool}` });
    const live: SessionLiveState = { turn, complete: true, tools: [], messages: turn && !turn.outcome && streamingContent.length ? [{
      message: { messageId: `${id}:${turn.turnId}:live`, role: "assistant", timestamp: turn.startedAt, content: streamingContent },
      finished: false, contentComplete: true,
    }] : [] };
    const historyChanged = !isDeepStrictEqual(record.entries, entries);
    if (historyChanged) { record.entries = entries; record.preparer.invalidate(); }
    if (first) record.source.reestablish();
    if (first || historyChanged || !isDeepStrictEqual(record.live, live)) record.source.transaction(() => {
      record.source.reconcile(entries, entries.at(-1)?.entryId ?? null);
      record.source.replaceLive(live);
      record.source.setAvailability(true, true);
    });
    record.live = live;
    const pending = value.pendingApproval;
    if (pending && value.activity === "awaitingApproval") {
      if (record.approval?.toolCallId !== pending.id) {
        if (record.approval) this.options.event(id, { type: "interaction.cancelled", requestId: record.approval.requestId, reason: "cancelled" });
        const approval = { requestId: randomUUID(), toolCallId: pending.id };
        record.approval = approval;
        const argumentSummary = pending.params ?? "";
        const request: InteractionRequest = { runtimeId: id, requestId: approval.requestId, extensionId: "breezell",
          kind: "confirm", title: "Breezell 工具调用需要批准", description: `工具：${pending.name}`,
          toolName: pending.name, argumentSummary, confirmLabel: "允许一次", cancelLabel: "拒绝", expiresAt: Date.now() + 15 * 60_000 };
        this.options.event(id, { type: "interaction.requested", request });
      }
    } else if (record.approval) {
      const requestId = record.approval.requestId;
      delete record.approval;
      this.options.event(id, { type: "interaction.cancelled", requestId, reason: "cancelled" });
    }
  }

  #publishModel(id: string, record: RecordState): void {
    const model = record.selectedModel;
    if (!record.runtime || !model) return;
    const runtime = { ...record.runtime, model: { provider: model.provider, id: model.model, name: model.name ?? model.model },
      modelSelection: { model: modelKey(model) } };
    record.runtime = runtime;
    this.options.online(runtime);
  }

  #retire(id: string, reason: string): void {
    if (this.#records.delete(id)) this.options.offline(id, reason);
  }

  #disconnect(peer: BreezellPeer): void {
    const workspace = this.#workspaces.get(peer);
    if (!workspace) return;
    clearInterval(workspace.timer);
    this.#workspaces.delete(peer);
    for (const [id, record] of this.#records) if (record.peer === peer) this.#retire(id, "breezell_disconnected");
    if (workspace.ready) this.options.changed(!this.isReady());
  }
}
