import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ChatMessageSchema, DEVICE_FEATURE_BREEZELL, RuntimeEventSchema, type RuntimeEvent } from "@orbis/protocol";
import { expect, it, vi } from "vitest";
import { BreezellBackend } from "./breezell-backend.js";
import { BreezellPeer, breezellConversation } from "./breezell-connection.js";
import { enableBreezellWorkspaces } from "./breezell-setup.js";
import { allowsAgentIdentity, allowsRuntime, deviceAgentView } from "./device-agent-visibility.js";

function unusedPort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => error || !address || typeof address === "string" ? reject(error) : resolve(address.port));
    });
  });
}

function activateExtension(source: string, vscode: object) {
  const subscriptions: { dispose(): void }[] = [];
  const module = { exports: { activate: (...args: [{ subscriptions: typeof subscriptions }]) => { void args; } } };
  const require = createRequire(import.meta.url);
  runInNewContext(source, { require: (name: string) => name === "vscode" ? vscode : require(name), module,
    WebSocket, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval });
  module.exports.activate({ subscriptions });
  return () => subscriptions.splice(0).forEach(item => item.dispose());
}

it("migrates one folder to all workspaces without changing the credential or port", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbis-breezell-config-"));
  const path = join(root, "breezell-bridge.json");
  const original = { port: 47881, token: randomBytes(32).toString("hex") };
  const signal = new AbortController().signal;
  try {
    await writeFile(path, JSON.stringify({ ...original, workspace: root }));
    expect(await enableBreezellWorkspaces(root, root, signal)).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...original, requestPermissions: true });
    expect(await enableBreezellWorkspaces(root, root, signal)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("requests permission only from an authenticated Host and shares it with later workspaces", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orbis-breezell-windows-")));
  const config = join(root, "breezell-bridge.json"), workspaceFile = join(root, "test.code-workspace");
  const settings = { port: await unusedPort(), token: randomBytes(32).toString("hex"), requestPermissions: true };
  const backend = new BreezellBackend({ hostId: "test-host", online: vi.fn(), offline: vi.fn(), event: vi.fn(), changed: vi.fn() });
  const grants = new Set<string>();
  const requestPermission = vi.fn(async (permission: string) => { grants.add(permission); return true; });
  const noSubscription = () => ({ dispose() {} });
  const windows: (() => void)[] = [];
  const summary = { id: "same-native-id", createdAt: 10, updatedAt: 20, messageCount: 1, activity: "idle" };
  const extension = await readFile(new URL("../../breezell-extension/extension.cjs", import.meta.url), "utf8");
  const openWindow = (title: string, savedWorkspace?: string) => {
    const row = { ...summary, title };
    const send = vi.fn(async (_text: string, options: { conversationId: string; model?: { provider: string; model: string } }) => options);
    const list = vi.fn(async () => [row]);
    let reconnect = () => {};
    const close = activateExtension(extension, {
      breezell: { apiVersion: 1, models: { list: async () => [] }, app: { focus: () => ({ lastUsed: !savedWorkspace }) },
        permissionState: async (permission: string) => grants.has(permission) ? "granted" : "ask", requestPermission,
        account: { isSignedIn: true, onDidChangeSignIn: noSubscription },
        onDidChangePermissions: (listener: () => void) => { reconnect = listener; return noSubscription(); },
        chat: { listConversations: list, getConversation: async () => ({ ...row, messages: [] }), send, stop: vi.fn(),
          onDidChangeConversation: noSubscription, onDidStartTurn: noSubscription, onDidFinishTurn: noSubscription,
          conversationOfTurn: () => row.id } },
      workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
        workspaceFile: savedWorkspace && { scheme: "file", fsPath: savedWorkspace },
        getConfiguration: () => ({ get: () => config }), onDidChangeWorkspaceFolders: noSubscription,
        onDidChangeConfiguration: noSubscription }, env: {}, commands: { registerCommand: noSubscription }, window: {},
    });
    windows.push(close);
    return { close, list, send, reconnect: () => reconnect() };
  };
  try {
    await writeFile(workspaceFile, "{}");
    await writeFile(config, JSON.stringify(settings));
    expect(await backend.start(root)).toBe(true);
    await writeFile(config, JSON.stringify({ ...settings, token: randomBytes(32).toString("hex") }));
    const folder = openWindow("Folder");
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(requestPermission).not.toHaveBeenCalled();
    expect(folder.list).not.toHaveBeenCalled();
    await writeFile(config, JSON.stringify(settings));
    folder.reconnect();
    await vi.waitFor(() => expect(backend.isReady()).toBe(true));
    const workspace = openWindow("Saved workspace", workspaceFile);
    await vi.waitFor(async () => expect(await backend.catalog()).toHaveLength(2));
    expect(requestPermission.mock.calls).toEqual([["chat.read"], ["chat.send"]]);
    const rows = await backend.catalog();
    expect(new Set(rows.map(row => row.sessionId)).size).toBe(2);
    const row = rows.find(row => row.name === "Saved workspace")!;
    await backend.activate({ type: "resume", sessionId: row.sessionId });
    expect(backend.dispatchCommand(row.sessionId, "message", { type: "user_message", text: "Hello" })).toBe("handled");
    await vi.waitFor(() => expect(workspace.send).toHaveBeenCalledExactlyOnceWith("Hello", { conversationId: summary.id }));
    expect(folder.send).not.toHaveBeenCalled();
    workspace.close();
    await vi.waitFor(async () => expect((await backend.catalog()).map(item => item.name)).toEqual(["Folder"]));
  } finally {
    windows.forEach(close => close());
    backend.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("attaches native history with the packaged extension, resumes after reconnect and drops revoked permission", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orbis-breezell-")));
  const config = join(root, "breezell-bridge.json");
  const events: RuntimeEvent[] = [];
  const online = vi.fn(), offline = vi.fn(), changed = vi.fn();
  const makeBackend = () => new BreezellBackend({ hostId: "test-host", online, offline, changed,
    event: (_, event) => events.push(RuntimeEventSchema.parse(event)) });
  let backend = makeBackend();
  let disposeExtension: (() => void) | undefined;
  let notify: (event: { conversationId: string }) => void = () => {};
  let startTurn: (turn: { turnId: string }) => void = () => {};
  let finishTurn: (turn: { turnId: string; outcome: string; durationMs: number }) => void = () => {};
  let permissionChanged = () => {};
  let allowed = true;
  const availableModels = [
    { provider: "breezell", model: "breezell/fast", name: "Fast model", current: true },
    { provider: "breezell", model: "breezell/reasoning", name: "Reasoning model", current: false },
  ];
  const summary = { id: "native-a", title: "Existing Breezell conversation", createdAt: 10, updatedAt: 20, messageCount: 4, activity: "idle" };
  const messages = [
    { kind: "user", index: 0, time: 10, text: "Desktop greeting" },
    { kind: "user", index: 1, time: 11, text: "Remember this", attachments: ["D:/project/image.png"],
      recalledMemories: [{ id: "memory-a", summary: "Project uses TypeScript", detail: "Keep strict types", priority: "high", source: "relevant" }],
      memoryUse: { resident: 1, relevant: 1, complete: true, inThisConversation: true }, automatedBy: { id: "plugin-a", name: "Review helper" } },
    { kind: "assistant", index: 2, time: 12, text: "I will check the project.", reasoning: "Inspecting the relevant files.",
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 5 } },
    { kind: "tool", index: 3, time: 13, id: "tool-a", name: "shell", status: "done", params: { command: "npm test", secret: "never project raw params" },
      result: "All checks passed", resultLength: 17 },
  ];
  let streaming: string | { text?: string; reasoning?: string; tool?: string } | undefined;
  let pendingApproval: { id: string; name: string; params: unknown } | undefined;
  const show = vi.fn(async () => true);
  const send = vi.fn(async (text: string, options: { conversationId: string; model?: { provider: string; model: string }; mode?: "normal" | "agent" | "plan"; attachments?: string[] }) => {
    messages.push({ kind: "user", index: messages.length, time: 30, text });
    return options;
  });
  const stop = vi.fn(async () => { summary.activity = "idle"; streaming = undefined; });
  const approve = vi.fn(async () => { pendingApproval = undefined; summary.activity = "idle"; });
  const reject = vi.fn(async () => { pendingApproval = undefined; summary.activity = "idle"; });
  const requestPermission = vi.fn(async (permission: string) => {
    permissionChanged();
    return permission === "models.select" || permission === "chat.approve";
  });
  const noSubscription = () => ({ dispose() {} });
  const vscode = {
    breezell: { apiVersion: 1, models: { list: async () => availableModels }, permissionState: async (permission: string) =>
      permission === "models.select" || permission === "chat.approve" ? "ask" : allowed ? "granted" : "denied", requestPermission,
      onDidChangePermissions: (listener: () => void) => { permissionChanged = listener; return noSubscription(); },
      account: { isSignedIn: true, onDidChangeSignIn: noSubscription },
      chat: { listConversations: async () => [summary, { ...summary, id: "subagent", subagent: {} }], show,
        getConversation: async () => ({ ...summary, messages: [...messages, ...(pendingApproval ? [{ ...pendingApproval, index: messages.length, kind: "tool", status: "awaitingApproval" }] : [])],
          streaming, usage: { inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 200, replies: 3, repliesWithoutUsage: 1 } }),
        send, stop, approve, reject,
        onDidChangeConversation: (listener: typeof notify) => { notify = listener; return noSubscription(); },
        onDidStartTurn: (listener: typeof startTurn) => { startTurn = listener; return noSubscription(); },
        onDidFinishTurn: (listener: typeof finishTurn) => { finishTurn = listener; return noSubscription(); },
        conversationOfTurn: () => summary.id },
    },
    workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      getConfiguration: () => ({ get: () => config }), onDidChangeWorkspaceFolders: noSubscription, onDidChangeConfiguration: noSubscription },
    env: {}, commands: { registerCommand: noSubscription }, window: {},
  };
  const port = await unusedPort(), token = randomBytes(32).toString("hex");
  const hostConfig = { port, token, workspace: root };
  const outsideRoot = await mkdtemp(join(tmpdir(), "orbis-breezell-outside-"));
  try {
    await writeFile(config, JSON.stringify(hostConfig));
    expect(await backend.start(root)).toBe(true);
    const extension = await readFile(new URL("../../breezell-extension/extension.cjs", import.meta.url), "utf8");
    // A different local credential must not expose a catalog or allow editor calls.
    await writeFile(config, JSON.stringify({ ...hostConfig, token: randomBytes(32).toString("hex") }));
    disposeExtension = activateExtension(extension, vscode);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(backend.isReady()).toBe(false);
    expect(await backend.catalog()).toEqual([]);
    await writeFile(config, JSON.stringify(hostConfig));
    permissionChanged();

    await vi.waitFor(() => expect(backend.isReady()).toBe(true));
    const rows = await backend.catalog();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const id = row.sessionId;
    expect(allowsAgentIdentity(deviceAgentView(), row)).toBe(false);
    expect(allowsRuntime(deviceAgentView(), id)).toBe(false);
    expect(allowsAgentIdentity(deviceAgentView(new Set([DEVICE_FEATURE_BREEZELL])), row)).toBe(true);
    await expect(backend.activate({ type: "new", cwd: root })).rejects.toThrow("Breezell");
    await backend.activate({ type: "resume", sessionId: id });
    expect(online).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: id, status: "idle" }));
    expect(requestPermission).toHaveBeenCalledExactlyOnceWith("models.select");
    const capabilities = [...events].reverse().find(event => event.type === "runtime.capabilities");
    expect(capabilities?.type === "runtime.capabilities" && capabilities.capabilities.commands).toContainEqual(expect.objectContaining({
      name: "model", argument: expect.objectContaining({ options: [
        { value: '["breezell","breezell/fast"]', label: "Fast model" },
        { value: '["breezell","breezell/reasoning"]', label: "Reasoning model" },
      ] }),
    }));
    expect(events.some(event => event.type === "session.patch" && JSON.stringify(event).includes("Desktop greeting"))).toBe(true);
    const historyPatch = events.find((event): event is Extract<RuntimeEvent, { type: "session.patch" }> => event.type === "session.patch" &&
      event.entries?.some(entry => JSON.stringify(entry).includes("Desktop greeting")) === true);
    const historyEntries = historyPatch?.entries ?? [];
    const assistantHistory = historyEntries.find(entry => {
      const message = ChatMessageSchema.safeParse(entry.data.message);
      return message.success && message.data.role === "assistant";
    });
    const assistantMessage = ChatMessageSchema.parse(assistantHistory?.data.message);
    expect(assistantMessage.content).toEqual(expect.arrayContaining([{ type: "thinking", text: "Inspecting the relevant files." }]));
    expect(assistantHistory?.data.breezellUsage).toEqual({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 5 });
    const userHistory = historyEntries.find(entry => {
      const message = ChatMessageSchema.safeParse(entry.data.message);
      return message.success && message.data.role === "user" && message.data.messageId.endsWith(":1");
    });
    const userMessage = ChatMessageSchema.parse(userHistory?.data.message);
    expect(userMessage.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "render", renderKind: "image" }),
      expect.objectContaining({ type: "render", renderKind: "breezell_memory" }),
      expect.objectContaining({ type: "render", renderKind: "breezell_memory_use" }),
      expect.objectContaining({ type: "render", renderKind: "breezell_plugin_message" }),
    ]));
    const toolHistory = historyEntries.find(entry => {
      const message = ChatMessageSchema.safeParse(entry.data.message);
      return message.success && message.data.role === "tool";
    });
    expect(ChatMessageSchema.parse(toolHistory?.data.message)).toMatchObject({ toolCallId: "tool-a",
      toolSummary: { inputSummary: { text: "npm test", omitted: false, originalBytes: 8 },
        resultSummary: { text: "All checks passed", omitted: false, originalBytes: 17 } } });
    const usageHistory = historyEntries.find(entry => entry.type === "custom_message");
    expect(usageHistory?.data.breezellConversationUsage).toMatchObject({
      inputTokens: 1_200, outputTokens: 300, replies: 3, repliesWithoutUsage: 1,
    });
    expect(JSON.stringify(historyPatch?.entries)).not.toContain("never project raw params");
    expect(backend.dispatchCommand(id, "open-breezell", { type: "slash.execute", name: "open", args: "" })).toBe("handled");
    await vi.waitFor(() => expect(show).toHaveBeenCalledExactlyOnceWith("native-a"));
    expect(events).toContainEqual({ type: "command.result", commandId: "open-breezell", ok: true, status: "success" });
    expect(backend.dispatchCommand(id, "send", { type: "user_message", text: "Phone greeting", messageId: "phone-message" })).toBe("handled");
    await vi.waitFor(() => expect(events).toContainEqual({ type: "command.result", commandId: "send", ok: true, status: "success" }));
    expect(send).toHaveBeenCalledExactlyOnceWith("Phone greeting", { conversationId: "native-a" });
    const modelKey = '["breezell","breezell/reasoning"]';
    expect(backend.dispatchCommand(id, "model", { type: "slash.execute", name: "model", args: modelKey })).toBe("handled");
    expect(events).toContainEqual({ type: "command.result", commandId: "model", ok: true, status: "success" });
    expect(online).toHaveBeenLastCalledWith(expect.objectContaining({ modelSelection: { model: modelKey } }));
    backend.dispatchCommand(id, "send-with-model", { type: "user_message", text: "Use the selected model" });
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith("Use the selected model", {
      conversationId: "native-a", model: { provider: "breezell", model: "breezell/reasoning" },
    }));
    expect(backend.dispatchCommand(id, "mode", { type: "slash.execute", name: "mode", args: "plan" })).toBe("handled");
    backend.dispatchCommand(id, "send-with-mode", { type: "user_message", text: "Continue in plan mode" });
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith("Continue in plan mode", {
      conversationId: "native-a", model: { provider: "breezell", model: "breezell/reasoning" }, mode: "plan",
    }));
    const imagePath = join(root, ".orbis-uploads", "image-hash", "image.png");
    await mkdir(join(root, ".orbis-uploads", "image-hash"), { recursive: true });
    await writeFile(imagePath, "image fixture");
    backend.dispatchCommand(id, "send-image", { type: "user_message", text: "Describe this image", attachments: [imagePath] });
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith("Describe this image", {
      conversationId: "native-a", model: { provider: "breezell", model: "breezell/reasoning" }, mode: "plan", attachments: [imagePath],
    }));
    const outsideImage = join(outsideRoot, "image.png");
    await writeFile(outsideImage, "outside fixture");
    backend.dispatchCommand(id, "send-outside-image", { type: "user_message", text: "Reject this image", attachments: [outsideImage] });
    await vi.waitFor(() => expect(events).toContainEqual({ type: "command.result", commandId: "send-outside-image", ok: false,
      status: "failure", error: expect.stringContaining("Breezell 工作区") }));
    expect(send).toHaveBeenCalledTimes(4);
    notify({ conversationId: summary.id });
    await vi.waitFor(async () => expect(await backend.readSessionEntry(id, id, `${id}:4`)).toMatchObject({
      data: { message: { clientMessageId: "phone-message" } },
    }));

    pendingApproval = { id: "tool-approval", name: "run_command", params: { command: "npm test" } };
    summary.activity = "awaitingApproval";
    notify({ conversationId: summary.id });
    await vi.waitFor(() => expect(events.some(event => event.type === "interaction.requested" && event.request.extensionId === "breezell" &&
      event.request.kind === "confirm" && event.request.toolName === "run_command")).toBe(true));
    const approval = [...events].reverse().find(event => event.type === "interaction.requested" && event.request.extensionId === "breezell");
    expect(approval?.type).toBe("interaction.requested");
    if (approval?.type !== "interaction.requested") throw new Error("missing Breezell approval request");
    expect(backend.dispatchCommand(id, "approve-tool", { type: "interaction.respond", requestId: approval.request.requestId,
      extensionId: "breezell", response: { kind: "confirm", value: true } })).toBe("handled");
    await vi.waitFor(() => expect(approve).toHaveBeenCalledExactlyOnceWith(summary.id));
    expect(requestPermission).toHaveBeenCalledWith("chat.approve");
    await vi.waitFor(() => expect(events).toContainEqual({ type: "interaction.resolved", requestId: approval.request.requestId, source: "remote" }));

    pendingApproval = { id: "tool-rejection", name: "delete_file", params: { path: "notes.txt" } };
    summary.activity = "awaitingApproval";
    notify({ conversationId: summary.id });
    await vi.waitFor(() => expect(events.filter(event => event.type === "interaction.requested" && event.request.extensionId === "breezell")).toHaveLength(2));
    const rejection = [...events].reverse().find(event => event.type === "interaction.requested" && event.request.extensionId === "breezell");
    if (rejection?.type !== "interaction.requested") throw new Error("missing Breezell rejection request");
    backend.dispatchCommand(id, "reject-tool", { type: "interaction.respond", requestId: rejection.request.requestId,
      extensionId: "breezell", response: { kind: "confirm", value: false } });
    await vi.waitFor(() => expect(reject).toHaveBeenCalledExactlyOnceWith(summary.id));

    pendingApproval = { id: "old-call", name: "run_command", params: {} };
    summary.activity = "awaitingApproval";
    notify({ conversationId: summary.id });
    await vi.waitFor(() => expect(events.filter(event => event.type === "interaction.requested")).toHaveLength(3));
    const old = events.filter(event => event.type === "interaction.requested").at(-1)!;
    requestPermission.mockImplementationOnce(async () => {
      pendingApproval = { id: "replacement-call", name: "delete_file", params: {} };
      return true;
    });
    backend.dispatchCommand(id, "approve-stale", { type: "interaction.respond", requestId: old.request.requestId,
      extensionId: "breezell", response: { kind: "confirm", value: true } });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "command.result", commandId: "approve-stale", ok: false })));
    expect(approve).toHaveBeenCalledTimes(1);
    pendingApproval = undefined;

    summary.activity = "writing";
    streaming = { text: "Live from desktop", reasoning: "Checking the live diff.", tool: "read_file" };
    startTurn({ turnId: "native-turn" });
    notify({ conversationId: summary.id });
    await vi.waitFor(() => expect(events.some(event => event.type === "session.patch" && JSON.stringify(event).includes("Live from desktop"))).toBe(true));
    const livePatch = events.filter((event): event is Extract<RuntimeEvent, { type: "session.patch" }> => event.type === "session.patch")
      .at(-1);
    expect(livePatch?.live.messages[0]?.message.content).toEqual(expect.arrayContaining([
      { type: "thinking", text: "Checking the live diff." },
      { type: "text", text: "Live from desktop" },
      { type: "render", renderKind: "breezell_streaming_tool", text: "正在调用工具：read_file" },
    ]));
    expect(backend.dispatchCommand(id, "stop", { type: "stop" })).toBe("handled");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    finishTurn({ turnId: "native-turn", outcome: "stopped", durationMs: 120 });
    await vi.waitFor(() => expect(events.some(event => event.type === "session.patch" && event.live.turn?.turnId === "native-turn" &&
      event.live.turn.outcome === "cancelled")).toBe(true));

    backend.close();
    await vi.waitFor(() => expect(offline).toHaveBeenCalledWith(id, "breezell_disconnected"));
    backend = makeBackend();
    await backend.start(root);
    permissionChanged();
    await vi.waitFor(() => expect(backend.isReady()).toBe(true));
    expect((await backend.catalog())[0]?.sessionId).toBe(id);
    // Previous hosts and plugins exchange this text-only read document without feature metadata.
    const legacyRead = vi.spyOn(BreezellPeer.prototype, "read").mockImplementation(function (this: BreezellPeer, conversationId) {
      return this.request("read", breezellConversation, { conversationId });
    });
    try {
      await backend.activate({ type: "resume", sessionId: id });
      const commands = events.filter(event => event.type === "runtime.capabilities").at(-1)?.capabilities.commands;
      expect(commands?.map(command => command.name)).not.toContain("mode");
      expect(backend.dispatchCommand(id, "legacy-mode", { type: "slash.execute", name: "mode", args: "plan" })).toBe("unsupported");
      expect(backend.dispatchCommand(id, "legacy-image", { type: "user_message", text: "Image", attachments: [imagePath] })).toBe("unsupported");
    } finally { legacyRead.mockRestore(); }
    expect(send).toHaveBeenCalledTimes(4);

    allowed = false;
    permissionChanged();
    await vi.waitFor(() => expect(backend.isReady()).toBe(false));
    expect(backend.dispatchCommand(id, "offline", { type: "stop" })).toBe("offline");
  } finally {
    disposeExtension?.();
    backend.close();
    await rm(root, { recursive: true, force: true });
    await rm(outsideRoot, { recursive: true, force: true });
  }
}, 12_000);
