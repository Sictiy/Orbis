import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { SessionLiveTurnSchema } from "@orbis/protocol";

const nativeId = z.string().min(1).max(256);
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const activity = z.enum(["idle", "thinking", "writing", "runningTool", "awaitingApproval", "working"]);
const summary = z.strictObject({ id: nativeId, title: z.string().max(256), createdAt: timestamp, updatedAt: timestamp,
  messageCount: z.number().int().min(0).max(100_000), activity });
export const breezellCatalog = z.array(summary).max(200);
export const breezellModels = z.array(z.strictObject({ provider: z.string().min(1).max(128), model: z.string().min(1).max(256),
  name: z.string().min(1).max(256).optional(), current: z.boolean() })).max(500);
export const breezellMode = z.enum(["normal", "agent", "plan"]);
const breezellTokenUse = z.strictObject({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(), cacheWriteTokens: z.number().int().nonnegative().optional() });
const breezellMemory = z.strictObject({ id: z.string().max(256), summary: z.string().max(4_000), detail: z.string().max(12_000).optional(),
  priority: z.string().max(64).optional(), source: z.enum(["resident", "relevant"]).optional() });
const breezellMemoryUse = z.strictObject({ resident: z.number().int().nonnegative(), relevant: z.number().int().nonnegative(),
  complete: z.boolean(), inThisConversation: z.boolean() });
const breezellMessage = z.discriminatedUnion("kind", [
  z.strictObject({ index: timestamp, kind: z.literal("user"), text: z.string().max(100_000), time: timestamp.optional(), clientMessageId: nativeId.optional(),
    attachments: z.array(z.string().max(4096)).max(10).optional(), recalledMemories: z.array(breezellMemory).max(64).optional(),
    memoryUse: breezellMemoryUse.optional(), automatedBy: z.strictObject({ id: z.string().max(256), name: z.string().max(256) }).optional() }),
  z.strictObject({ index: timestamp, kind: z.literal("assistant"), text: z.string().max(100_000), time: timestamp.optional(),
    reasoning: z.string().max(100_000).optional(), usage: breezellTokenUse.optional() }),
  z.strictObject({ index: timestamp, kind: z.literal("tool"), time: timestamp.optional(), id: nativeId, name: z.string().min(1).max(256),
    status: z.enum(["invalid", "awaitingApproval", "running", "done", "failed", "rejected"]), params: z.record(z.string(), z.unknown()),
    result: z.string().max(20_000), resultLength: z.number().int().nonnegative(), mcpServer: z.string().max(256).optional(),
    plugin: z.strictObject({ id: z.string().max(256), name: z.string().max(256) }).optional() }),
  z.strictObject({ index: timestamp, kind: z.literal("error"), text: z.string().max(100_000), time: timestamp.optional() }),
]);
const breezellConversationUsage = breezellTokenUse.extend({ replies: z.number().int().nonnegative(), repliesWithoutUsage: z.number().int().nonnegative() });
export const breezellConversation = summary.extend({
  features: z.strictObject({ workspaceMessages: z.boolean(), show: z.boolean() }).optional(),
  messages: z.array(breezellMessage).max(250),
  streaming: z.union([z.string().max(100_000), z.strictObject({ text: z.string().max(100_000).optional(),
    reasoning: z.string().max(100_000).optional(), tool: z.string().max(256).optional() })]).optional(),
  turn: SessionLiveTurnSchema.optional(),
  usage: breezellConversationUsage.optional(),
  pendingApproval: z.strictObject({ id: nativeId, name: z.string().min(1).max(256), params: z.string().max(4_000).optional() }).optional(),
});
export type BreezellConversation = z.infer<typeof breezellConversation>;
const hexKey = z.string().regex(/^[a-f0-9]{64}$/u);
export const breezellBridgeFile = "breezell-bridge.json";
export const breezellBridgeConfig = z.strictObject({ port: z.number().int().min(1024).max(65535), token: hexKey,
  workspace: z.string().refine(isAbsolute).optional(), requestPermissions: z.boolean().optional() });
const localPath = z.string().max(4096).refine(isAbsolute);
const hello = z.strictObject({ type: z.literal("hello"), version: z.literal(1), nonce: hexKey, cwd: localPath,
  workspaceFile: localPath.optional() });
const authorize = z.strictObject({ type: z.literal("authorize"), proof: hexKey });
const reply = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("result"), id: nativeId, value: z.unknown() }),
  z.strictObject({ type: z.literal("failure"), id: nativeId, code: z.string().max(64) }),
  z.strictObject({ type: z.literal("changed"), conversationId: nativeId }),
]);
const workspaceKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const MAX_FRAME = 4 * 1024 * 1024;
const requestTimeout = 6_000;

export class BreezellConnectionError extends Error {}

export async function breezellAttachments(workspace: string, attachments: readonly string[]): Promise<string[]> {
  if (attachments.length > 10) throw new BreezellConnectionError("attachment_invalid");
  const root = await realpath(workspace);
  return Promise.all(attachments.map(async path => {
    try {
      if (!isAbsolute(path)) throw new Error();
      const target = await realpath(path);
      const fromRoot = relative(root, target);
      if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot) || !/\.(?:png|jpe?g|gif|webp)$/iu.test(target))
        throw new Error();
      const file = await stat(target);
      if (!file.isFile() || !file.size || file.size > 10 * 1024 * 1024) throw new Error();
      return target;
    } catch {
      throw new BreezellConnectionError("attachment_invalid");
    }
  }));
}

export class BreezellPeer {
  readonly #requests = new Map<string, (error: Error | undefined, value?: unknown) => void>();
  constructor(readonly socket: WebSocket, readonly cwd: string, readonly workspace: string, changed: (id: string) => void, disconnected: () => void) {
    socket.on("message", bytes => {
      let parsed: unknown;
      try { parsed = JSON.parse(bytes.toString()); } catch { socket.close(1008); return; }
      const message = reply.safeParse(parsed);
      if (!message.success) { socket.close(1008); return; }
      const data = message.data;
      if (data.type === "changed") changed(data.conversationId);
      else if (data.type === "result") this.#requests.get(data.id)?.(undefined, data.value);
      else this.#requests.get(data.id)?.(new BreezellConnectionError(data.code));
    });
    socket.once("close", () => {
      for (const complete of this.#requests.values()) complete(new BreezellConnectionError("disconnected"));
      disconnected();
    });
  }

  read(conversationId: string): Promise<BreezellConversation> {
    return this.request("read", breezellConversation, { conversationId, detailVersion: 2 });
  }

  request<T>(method: "list" | "read" | "send" | "stop" | "models" | "approve" | "reject" | "show", schema: z.ZodType<T>, params: object = {}): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN || this.#requests.size >= 32) return Promise.reject(new BreezellConnectionError("unavailable"));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = method === "approve" || method === "reject" ? 120_000 : requestTimeout;
      const timer = setTimeout(() => this.#requests.get(id)?.(new BreezellConnectionError("timeout")), timeout);
      this.#requests.set(id, (error, value) => {
        clearTimeout(timer);
        this.#requests.delete(id);
        const result = error === undefined ? schema.safeParse(value) : undefined;
        if (result?.success) resolve(result.data);
        else reject(error ?? new BreezellConnectionError("invalid_response"));
      });
      this.socket.send(JSON.stringify({ method, id, ...params }), error => {
        if (error) this.#requests.get(id)?.(new BreezellConnectionError("disconnected"));
      });
    });
  }
}

export async function listenBreezell(stateDir: string, signal: AbortSignal, events: {
  connected: (peer: BreezellPeer) => void; changed: (peer: BreezellPeer, id: string) => void; disconnected: (peer: BreezellPeer) => void;
}): Promise<boolean> {
  let raw: string;
  try { raw = await readFile(join(stateDir, breezellBridgeFile), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  const config = breezellBridgeConfig.parse(JSON.parse(raw.replace(/^\uFEFF/u, "")));
  const workspace = config.workspace ? await realpath(config.workspace) : undefined;
  signal.throwIfAborted();
  const server = new WebSocketServer({ host: "127.0.0.1", port: config.port, path: "/breezell", maxPayload: MAX_FRAME,
    verifyClient: ({ origin }: { origin: string }) => !origin || origin === `http://127.0.0.1:${config.port}` || origin === `ws://127.0.0.1:${config.port}` });
  const peers = new Map<string, BreezellPeer>();
  const shutdown = () => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  };
  signal.addEventListener("abort", shutdown, { once: true });
  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, 15_000);
  heartbeat.unref();
  const alive = new WeakSet<WebSocket>();
  server.once("close", () => { clearInterval(heartbeat); signal.removeEventListener("abort", shutdown); });
  server.on("connection", socket => {
    socket.on("error", () => socket.terminate());
    if (server.clients.size > 48) { socket.close(1008); return; }
    alive.add(socket);
    socket.on("pong", () => alive.add(socket));
    const timer = setTimeout(() => socket.terminate(), 3_000);
    socket.once("close", () => clearTimeout(timer));
    socket.once("message", async bytes => {
      try {
        const data = hello.parse(JSON.parse(bytes.toString()));
        const cwd = await realpath(data.cwd);
        const location = data.workspaceFile ? await realpath(data.workspaceFile) : cwd;
        const key = workspaceKey(location);
        if ((workspace && (data.workspaceFile || workspaceKey(cwd) !== workspaceKey(workspace))) || peers.has(key) || signal.aborted ||
            socket.readyState !== WebSocket.OPEN) { socket.close(1008); return; }
        const nonce = randomBytes(32).toString("hex");
        const proof = (role: string) => createHmac("sha256", Buffer.from(config.token, "hex"))
          .update(JSON.stringify([role, data.nonce, nonce, data.cwd, ...(data.workspaceFile ? [data.workspaceFile] : [])])).digest();
        socket.once("message", answer => {
          try {
            const decoded = authorize.parse(JSON.parse(answer.toString()));
            if (peers.has(key) || peers.size >= 32 || signal.aborted || !timingSafeEqual(Buffer.from(decoded.proof, "hex"), proof("extension"))) {
              socket.close(1008); return;
            }
            clearTimeout(timer);
            const peer = new BreezellPeer(socket, cwd, location, id => events.changed(peer, id), () => {
              if (peers.get(key) === peer) { peers.delete(key); events.disconnected(peer); }
            });
            peers.set(key, peer);
            events.connected(peer);
          } catch { socket.close(1008); }
        });
        socket.send(JSON.stringify({ type: "challenge", nonce, proof: proof("host").toString("hex") }));
      } catch { socket.close(1008); }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.once("close", () => reject(new BreezellConnectionError("closed")));
  });
  return true;
}
