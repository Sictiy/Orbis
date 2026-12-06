import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RecoverableSessionSource, SessionSyncPreparer, type AgentSessionSummary, type RemoteSessionEntry,
  type RuntimeCommand, type RuntimeEvent, type RuntimeMetadata, type SessionLiveState } from "@orbis/protocol";
import type { AgentActivateContext, AgentActivateTarget, AgentBackend, BackendActivation, CommandDispatch } from "./agent-backend.js";
import { breezellCatalog, breezellModels, BreezellConnectionError, breezellConversation, listenBreezell, type BreezellConversation, type BreezellPeer } from "./breezell-connection.js";
import { BREEZELL_PREFIX } from "./device-agent-visibility.js";
import { exitViewCapability, matchesViewExit } from "./shared-session-view.js";
import { ActivationError } from "./spawner.js";

type RecordState = {
  peer: BreezellPeer;
  nativeId: string;
  models: z.infer<typeof breezellModels>;
  selectedModel?: z.infer<typeof breezellModels>[number];
  generation: string;
  source: RecoverableSessionSource;
  preparer: SessionSyncPreparer;
  entries: RemoteSessionEntry[];
  runtime?: RuntimeMetadata;
  live: SessionLiveState;
  fetching: boolean;
  dirty: boolean;
  sending: boolean;
};

type CatalogRow = { summary: AgentSessionSummary; nativeId: string };
type Workspace = { peer: BreezellPeer; catalog: Map<string, CatalogRow>; timer: ReturnType<typeof setInterval>; listing: boolean; ready: boolean };
const modelKey = (model: z.infer<typeof breezellModels>[number]) => JSON.stringify([model.provider, model.model]);

function projectMessages(sessionId: string, value: BreezellConversation): RemoteSessionEntry[] {
  const entries: RemoteSessionEntry[] = [];
  for (const row of value.messages) {
    const entryId = `${sessionId}:${row.index}`;
    const timestamp = row.time ?? value.createdAt;
    entries.push({ entryId, parentId: entries.at(-1)?.entryId ?? null, timestamp: String(timestamp), type: "message",
      data: { message: { messageId: entryId, role: row.kind === "user" ? "user" : "assistant", timestamp,
        content: [{ type: "text", text: row.text }], ...(row.kind === "error" ? { isError: true } : {}),
        ...(row.clientMessageId ? { clientMessageId: row.clientMessageId } : {}) } } });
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
    const value = await peer.request("read", breezellConversation, { conversationId: row.nativeId }).catch(() => undefined);
    context?.requireCurrent?.();
    if (!value || !this.#workspaces.has(peer) || value.id !== row.nativeId)
      throw new ActivationError("session_not_found", "无法读取 Breezell 原生会话");
    if (!this.#records.has(id)) {
      const models = await peer.request("models", breezellModels).catch(() => []);
      const record: RecordState = { peer, nativeId: row.nativeId, generation: randomUUID(), models, entries: [],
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
      ...(record.models.length ? [{ name: "model", source: "builtin" as const,
        argument: { kind: "select" as const, required: true,
          options: record.models.slice(0, 100).map(model => ({ value: modelKey(model), label: model.name ?? model.model })) } }] : [])] } });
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
    if (command.type === "slash.execute" && command.name === "model") {
      const selected = record.models.find(model => modelKey(model) === command.args);
      if (!selected) return "unsupported";
      record.selectedModel = selected;
      this.#publishModel(id, record);
      this.options.event(id, { type: "command.result", commandId, ok: true, status: "success" });
      return "handled";
    }
    if (command.type !== "user_message" && command.type !== "stop") return "unsupported";
    if (command.type === "user_message" && (command.attachments?.length || command.delivery !== undefined)) return "unsupported";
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
        ...(record.selectedModel ? { model: { provider: record.selectedModel.provider, model: record.selectedModel.model } } : {}) });
      result(true);
    } catch (error) {
      const code = error instanceof BreezellConnectionError ? error.message : "unknown";
      if (code === "BreezellRateLimited") result(false, "Breezell 发送频率已达上限");
      else if (code === "BreezellInvalidRequest") result(false, "Breezell 拒绝了请求，请检查会话是否正在运行");
      else if (code === "BreezellPermissionDenied" || code === "BreezellNotSignedIn") result(false, "请检查 Breezell 登录及插件权限");
      else result(false, "Breezell 命令结果未确认，请先查看会话", true);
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
    void peer.request("read", breezellConversation, { conversationId: record.nativeId }).then(value => {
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
    const entries = projectMessages(id, value);
    const previousTurn = record.live.turn;
    const turn = value.turn ?? (running ? (previousTurn?.outcome === undefined ? previousTurn : null) ?? { turnId: randomUUID(), startedAt: Date.now() }
      : previousTurn && { ...previousTurn, outcome: previousTurn.outcome ?? "unknown" });
    const live: SessionLiveState = { turn, complete: true, tools: [], messages: turn && !turn.outcome && value.streaming ? [{
      message: { messageId: `${id}:${turn.turnId}:live`, role: "assistant", timestamp: turn.startedAt,
        content: [{ type: "text", text: value.streaming }] }, finished: false, contentComplete: true,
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
