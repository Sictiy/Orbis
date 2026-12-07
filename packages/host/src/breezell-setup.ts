import { execFile, spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { breezellBridgeConfig, breezellBridgeFile } from "./breezell-connection.js";

const execute = promisify(execFile);
const extensionId = "orbis-local.orbis-breezell";
const bundle = fileURLToPath(new URL("../../breezell-extension/", import.meta.url));

export class BreezellSetupError extends Error {}

type RunningBreezell = {
  processId: number;
  started: number;
};

async function listRunningBreezell(env: NodeJS.ProcessEnv): Promise<RunningBreezell[]> {
  if (process.platform !== "win32") return [];
  try {
    const { stdout } = await execute(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          "Get-CimInstance Win32_Process -Filter \"Name='Breezell.exe'\" |",
          "Where-Object { [string]::IsNullOrWhiteSpace($_.CommandLine) } |",
          "Select-Object ProcessId, CreationDate |",
          "ConvertTo-Json -Compress",
        ].join(" "),
      ],
      {
        timeout: 5_000,
        windowsHide: true,
        env: { ...process.env, ...env },
        maxBuffer: 64 * 1024,
      },
    );
    if (!stdout.trim()) return [];
    const parsed = JSON.parse(stdout) as
      | { ProcessId: number; CreationDate: string | Date }
      | Array<{ ProcessId: number; CreationDate: string | Date }>;
    return (Array.isArray(parsed) ? parsed : [parsed]).map(({ ProcessId, CreationDate }) => ({
      processId: ProcessId,
      started: new Date(CreationDate).getTime(),
    }));
  } catch {
    return [];
  }
}

async function reloadRunningBreezell(env: NodeJS.ProcessEnv, previous: RunningBreezell[]): Promise<boolean> {
  if (process.platform !== "win32" || previous.length === 0) return false;
  const ids = previous.map(({ processId }) => processId).join(",");
  const started = previous.map(({ started }) => started).join(",");
  try {
    await execute(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          `$ids = @(${ids})`,
          `$started = @(${started})`,
          "$processes = @(Get-Process -Id $ids -ErrorAction SilentlyContinue |",
          "Where-Object { [math]::Abs($_.StartTime.ToUniversalTime().Subtract([DateTime]::UnixEpoch).TotalMilliseconds - $started[0]) -lt 5000 })",
          "if ($processes.Count -gt 0) {",
          "  $processes | Stop-Process -Force",
          "  $processes | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue",
          "  exit 0",
          "}",
          "exit 3",
        ].join(" "),
      ],
      { timeout: 25_000, windowsHide: true, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 },
    );
  } catch {
    return false;
  }
  return (await listRunningBreezell(env)).length === 0;
}

async function launchBreezell(env: NodeJS.ProcessEnv, exe: string, uri: string, waitForWindow: boolean): Promise<boolean> {
  const child = spawn(exe, ["--open-url", uri], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  child.on("error", () => {});
  child.unref();
  if (!waitForWindow) return true;
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await listRunningBreezell(env)).length > 0) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

async function findBreezell(env: NodeJS.ProcessEnv): Promise<{ exe: string; cli: string } | undefined> {
  const roots = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs"), env.ProgramFiles, env["ProgramFiles(x86)"]];
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue;
    const app = join(root, "Breezell"), exe = join(app, "Breezell.exe"), cli = join(app, "resources", "app", "out", "cli.js");
    const files = await Promise.all([stat(exe).catch(() => undefined), stat(cli).catch(() => undefined)]);
    if (files.every(file => file?.isFile())) return { exe, cli };
  }
}

/** Upgrade the same local profile in place; the port and credential survive an upgrade. */
export async function enableBreezellWorkspaces(stateDir: string, defaultStateDir: string, signal: AbortSignal): Promise<boolean> {
  const target = join(stateDir, breezellBridgeFile);
  const previous = await readFile(target, "utf8").then(raw => breezellBridgeConfig.parse(JSON.parse(raw.replace(/^\uFEFF/u, ""))), error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  signal.throwIfAborted();
  if (stateDir !== defaultStateDir) {
    if (previous) return false; // Explicit profiles may share a narrower scope on purpose.
    throw new BreezellSetupError("此 Host 使用自定义状态目录。请在 Breezell 用户设置中指定桥接文件。");
  }
  if (previous?.requestPermissions === true && previous.workspace === undefined) return false;
  const config = { port: previous?.port ?? randomInt(49_152, 65_536), token: previous?.token ?? randomBytes(32).toString("hex"),
    requestPermissions: true };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      if (process.platform === "win32") {
        const options = { windowsHide: true, timeout: 5_000, signal };
        const { stdout } = await execute("whoami.exe", ["/user", "/fo", "csv", "/nh"], options);
        const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/u.exec(stdout)?.[1];
        if (!sid) throw new Error("Could not resolve the current Windows user SID");
        // Restrict the empty file before writing the shared credential. The ACL follows the rename.
        await execute("icacls.exe", [temporary, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "*S-1-5-18:(F)", "*S-1-5-32-544:(F)"], options);
      }
      await handle.writeFile(JSON.stringify(config));
      await handle.sync();
    } finally { await handle.close(); }
    signal.throwIfAborted();
    await rename(temporary, target);
  } finally { await unlink(temporary).catch(() => undefined); }
  return true;
}

export async function prepareBreezellDesktop(stateDir: string, defaultStateDir: string, signal: AbortSignal): Promise<(() => void) | undefined> {
  const app = await findBreezell(process.env);
  if (!app) throw new BreezellSetupError("请先安装 Breezell 桌面版，再重新启用此 Agent。");
  const initialProcesses = await listRunningBreezell(process.env);
  const vsix = join(bundle, "orbis-breezell.vsix");
  const manifest = await readFile(join(bundle, "package.json"), "utf8")
    .then(raw => JSON.parse(raw) as { version: string });
  const call = (args: string[]) => execute(app.exe, [app.cli, ...args], { signal, windowsHide: true, timeout: 25_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, maxBuffer: 256 * 1024 });
  const matches = (output: string) => output.split(/\r?\n/u).some(line => line.trim().toLowerCase() === `${extensionId}@${manifest.version}`);
  let installed = false;
  try {
    const list = ["--list-extensions", "--show-versions"];
    if (!matches((await call(list)).stdout)) {
      if (!(await stat(vsix).catch(() => undefined))?.isFile()) throw new BreezellSetupError("Host 安装包缺少 Breezell 扩展，请更新 Host。");
      await call(["--install-extension", vsix, "--force"]);
      if (!matches((await call(list)).stdout)) throw new Error("Breezell extension was not registered");
      installed = true;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof BreezellSetupError) throw error;
    throw new BreezellSetupError("Breezell 扩展安装未完成，请重新启用此 Agent 后重试。");
  }
  const configured = await enableBreezellWorkspaces(stateDir, defaultStateDir, signal);
  const changed = installed || configured;
  const running = initialProcesses.length > 0;
  if (changed && running) {
    const stopped = await reloadRunningBreezell(process.env, initialProcesses);
    signal.throwIfAborted();
    if (!stopped && (await listRunningBreezell(process.env)).length > 0)
      throw new BreezellSetupError("Breezell 扩展已更新，但运行中的 Breezell 未能自动重启。请退出 Breezell 后重新启用此 Agent。");
    if (!(await launchBreezell(process.env, app.exe, `breezell://${extensionId}/connect`, true)))
      throw new BreezellSetupError("Breezell 扩展已更新并关闭，但未能自动重新打开。请打开 Breezell 后重新启用此 Agent。");
    return undefined;
  }
  if (!changed) return undefined;
  return () => {
    if (signal.aborted) return;
    void launchBreezell(process.env, app.exe, `breezell://${extensionId}/connect`, false);
  };
}
