import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { DEVICE_FEATURE_BREEZELL, RuntimeEventSchema, type RuntimeEvent } from "@orbis/protocol";
import { expect, it, vi } from "vitest";
import { BreezellBackend } from "./breezell-backend.js";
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
  const module = { exports: { activate: (_: { subscriptions: typeof subscriptions }) => {} } };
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
  const backend = new BreezellBackend({ online: vi.fn(), offline: vi.fn(), event: vi.fn(), changed: vi.fn() });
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
  const makeBackend = () => new BreezellBackend({ online, offline, changed, event: (_, event) => events.push(RuntimeEventSchema.parse(event)) });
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
  const summary = { id: "native-a", title: "Existing Breezell conversation", createdAt: 10, updatedAt: 20, messageCount: 1, activity: "idle" };
  const messages = [{ kind: "user", index: 0, time: 10, text: "Desktop greeting" }];
  let streaming: { text: string } | undefined;
  const send = vi.fn(async (text: string, options: { conversationId: string; model?: { provider: string; model: string } }) => {
    messages.push({ kind: "user", index: messages.length, time: 30, text });
    return options;
  });
  const stop = vi.fn(async () => { summary.activity = "idle"; streaming = undefined; });
  const noSubscription = () => ({ dispose() {} });
  const vscode = {
    breezell: { apiVersion: 1, models: { list: async () => availableModels }, permissionState: async (permission: string) =>
      permission === "models.select" || allowed ? "granted" : "denied",
      onDidChangePermissions: (listener: () => void) => { permissionChanged = listener; return noSubscription(); },
      account: { isSignedIn: true, onDidChangeSignIn: noSubscription },
      chat: { listConversations: async () => [summary, { ...summary, id: "subagent", subagent: {} }],
        getConversation: async () => ({ ...summary, messages: [...messages], streaming }), send, stop,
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
    const capabilities = [...events].reverse().find(event => event.type === "runtime.capabilities");
    expect(capabilities?.type === "runtime.capabilities" && capabilities.capabilities.commands).toContainEqual(expect.objectContaining({
      name: "model", argument: expect.objectContaining({ options: [
        { value: '["breezell","breezell/fast"]', label: "Fast model" },
        { value: '["breezell","breezell/reasoning"]', label: "Reasoning model" },
      ] }),
    }));
    expect(events.some(event => event.type === "session.patch" && JSON.stringify(event).includes("Desktop greeting"))).toBe(true);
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
    await vi.waitFor(() => expect(events.some(event => event.type === "session.patch" && JSON.stringify(event).includes("phone-message"))).toBe(true));

    summary.activity = "writing";
    streaming = { text: "Live from desktop" };
    startTurn({ turnId: "native-turn" });
    notify({ conversationId: summary.id });
    await vi.waitFor(() => expect(events.some(event => event.type === "session.patch" && JSON.stringify(event).includes("Live from desktop"))).toBe(true));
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
    await backend.activate({ type: "resume", sessionId: id });
    expect(send).toHaveBeenCalledTimes(2);

    allowed = false;
    permissionChanged();
    await vi.waitFor(() => expect(backend.isReady()).toBe(false));
    expect(backend.dispatchCommand(id, "offline", { type: "stop" })).toBe("offline");
  } finally {
    disposeExtension?.();
    backend.close();
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);
