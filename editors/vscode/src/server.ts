import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { resolveHunkweaveBinary, type BinarySource } from "./binary.js";
import {
  expectedCliVersionForExtension,
  isServerOlderThan,
  parseHandshakeLine,
  type HeadlessHandshake,
} from "./handshake.js";

const execFileAsync = promisify(execFile);
const API_REQUEST_TIMEOUT_MS = 120_000;

export type ServerState =
  | { status: "stopped"; error?: string }
  | { status: "starting" }
  | { status: "running"; handshake: HeadlessHandshake; source: BinarySource };

export interface ApiProxyResult {
  ok: boolean;
  status: number;
  bodyText: string;
}

export interface CliUpgradeResult {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  upgraded: boolean;
  supported: boolean;
  binary_path: string | null;
  message: string;
}

/**
 * Manages the `hunkweave serve --headless --json --exit-on-stdin-eof` child process
 * and proxies authenticated HTTP and SSE requests using the launch `Bearer` token.
 */
export class HunkweaveServerManager implements vscode.Disposable {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<HeadlessHandshake> | null = null;
  private state: ServerState = { status: "stopped" };
  private disposed = false;
  private manuallyStopped = false;
  private warnedVersionDrift = false;
  private readonly knownRepoRoots = new Set<string>();
  private readonly onDidChangeStatusEmitter = new vscode.EventEmitter<ServerState>();
  readonly onDidChangeStatus = this.onDidChangeStatusEmitter.event;

  constructor(
    private readonly extensionPath: string,
    private readonly output: vscode.OutputChannel,
    private readonly extensionVersion?: string
  ) {}

  getState(): ServerState {
    return this.state;
  }

  private setState(next: ServerState): void {
    this.state = next;
    this.onDidChangeStatusEmitter.fire(next);
  }

  async ensureRunning(): Promise<HeadlessHandshake> {
    if (this.disposed) {
      throw new Error("Hunkweave extension is shutting down");
    }
    if (this.manuallyStopped) {
      throw new Error("Hunkweave server was stopped. Start it from the Hunkweave Server view.");
    }
    if (this.state.status === "running") {
      return this.state.handshake;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnServer().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async start(): Promise<HeadlessHandshake> {
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    this.manuallyStopped = false;
    return this.ensureRunning();
  }

  async stop(): Promise<void> {
    this.manuallyStopped = true;
    const pendingStart = this.startPromise;
    await this.stopProcess();
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    if (!this.disposed) {
      this.setState({ status: "stopped" });
    }
  }

  async restart(): Promise<HeadlessHandshake> {
    this.warnedVersionDrift = false;
    this.manuallyStopped = true;
    const pendingStart = this.startPromise;
    await this.stopProcess();
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    this.startPromise = null;
    this.manuallyStopped = false;
    return this.ensureRunning();
  }

  /** Checks whether a newer CLI release exists via `hunkweave upgrade --check --json`. */
  checkForCliUpdates(): Promise<CliUpgradeResult> {
    return this.execCliUpgrade(true);
  }

  /** Upgrades the resolved CLI binary in place via `hunkweave upgrade --json`. */
  upgradeCli(): Promise<CliUpgradeResult> {
    return this.execCliUpgrade(false);
  }

  private async execCliUpgrade(checkOnly: boolean): Promise<CliUpgradeResult> {
    const configuredPath = vscode.workspace
      .getConfiguration("hunkweave")
      .get<string>("binaryPath");
    const resolved = resolveHunkweaveBinary({
      configuredPath,
      extensionPath: this.extensionPath,
    });
    const args = checkOnly ? ["upgrade", "--check", "--json"] : ["upgrade", "--json"];
    this.output.appendLine(`[upgrade] running ${resolved.command} ${args.join(" ")}`);
    try {
      const { stdout, stderr } = await execFileAsync(resolved.command, args, {
        timeout: checkOnly ? 25_000 : 120_000,
      });
      if (stderr.trim()) {
        this.output.appendLine(`[upgrade] ${stderr.trim()}`);
      }
      return JSON.parse(stdout.trim()) as CliUpgradeResult;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const friendly = `Could not find "${resolved.command}". Set \`hunkweave.binaryPath\` or install hunkweave on PATH, then retry the upgrade.`;
        this.output.appendLine(`[upgrade] failed: ${friendly}`);
        throw new Error(friendly);
      }
      const execErr = err as Error & { stderr?: string; stdout?: string };
      const detail =
        execErr.stderr?.trim() ||
        execErr.stdout?.trim() ||
        (err instanceof Error ? err.message : String(err));
      if (detail.includes("unexpected argument '--json'")) {
        const friendly =
          "The installed hunkweave CLI is older than this extension and does not support `--json`. Run `hunkweave upgrade` in your terminal or set `hunkweave.binaryPath` to your newer binary.";
        this.output.appendLine(`[upgrade] failed: ${friendly}`);
        throw new Error(friendly);
      }
      this.output.appendLine(`[upgrade] failed: ${detail}`);
      throw new Error(detail);
    }
  }

  private async spawnServer(): Promise<HeadlessHandshake> {
    const configuredPath = vscode.workspace
      .getConfiguration("hunkweave")
      .get<string>("binaryPath");
    const resolved = resolveHunkweaveBinary({
      configuredPath,
      extensionPath: this.extensionPath,
    });
    if (this.manuallyStopped || this.disposed) {
      throw new Error("Hunkweave server was stopped while starting");
    }

    this.output.appendLine(
      `[sidecar] starting ${resolved.command} (source=${resolved.source})`
    );
    this.setState({ status: "starting" });

    const child = spawn(
      resolved.command,
      ["serve", "--headless", "--json", "--exit-on-stdin-eof"],
      {
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout });
    const stderrLines: string[] = [];

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        stderrLines.push(line);
        if (stderrLines.length > 20) stderrLines.shift();
        this.output.appendLine(`[server] ${line}`);
      }
    });

    return await new Promise<HeadlessHandshake>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        rl.close();
        void this.stopProcess();
        const errMsg = "Timed out waiting for hunkweave sidecar handshake";
        this.setState({ status: "stopped", error: errMsg });
        reject(new Error(errMsg));
      }, 15_000);

      rl.on("line", (line) => {
        if (settled) return;
        const handshake = parseHandshakeLine(line);
        if (!handshake) {
          this.output.appendLine(`[stdout] ${line}`);
          return;
        }
        if (this.manuallyStopped) {
          settled = true;
          clearTimeout(timer);
          rl.close();
          void this.stopProcess();
          reject(new Error("Hunkweave server was stopped while starting"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.output.appendLine(
          `[sidecar] ready at ${handshake.base_url} (v${handshake.server_version}, pid=${handshake.pid})`
        );
        this.setState({
          status: "running",
          handshake,
          source: resolved.source,
        });
        this.maybeWarnVersionDrift(handshake, resolved.source);
        resolve(handshake);
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.close();
        const hint =
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? `Could not find "${resolved.command}". Set \`hunkweave.binaryPath\` or install hunkweave on PATH.`
            : `Failed to start hunkweave sidecar: ${err.message}`;
        this.output.appendLine(`[error] ${hint}`);
        this.setState({ status: "stopped", error: hint });
        reject(new Error(hint));
      });

      child.on("exit", (code, signal) => {
        rl.close();
        if (this.child === child) {
          this.child = null;
        }
        const tail = stderrLines.slice(-3).join(" | ");
        const msg = `hunkweave sidecar exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`;
        this.output.appendLine(`[sidecar] ${msg}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const error = this.manuallyStopped ? undefined : msg;
          this.setState({ status: "stopped", error });
          reject(new Error(error ?? "Hunkweave server was stopped"));
        } else {
          this.setState({
            status: "stopped",
            error: this.disposed || this.manuallyStopped ? undefined : msg,
          });
        }
      });
    });
  }

  private maybeWarnVersionDrift(handshake: HeadlessHandshake, source: BinarySource): void {
    if (this.warnedVersionDrift) return;
    const expected = this.extensionVersion
      ? expectedCliVersionForExtension(this.extensionVersion)
      : null;
    const apiMismatch = handshake.api_version !== 1;
    const olderServer =
      source !== "bundled" &&
      expected !== null &&
      isServerOlderThan(handshake.server_version, expected);
    if (!apiMismatch && !olderServer) return;

    this.warnedVersionDrift = true;
    const message = apiMismatch
      ? `Hunkweave CLI (${handshake.server_version}) reported API v${handshake.api_version}, expected v1. Upgrade your binary.`
      : `Hunkweave CLI ${handshake.server_version} (${source}) is older than expected ${expected}. Run \`hunkweave upgrade\` to avoid missing features.`;
    this.output.appendLine(`[warn] ${message}`);
    void vscode.window
      .showWarningMessage(message, "Upgrade CLI", "Copy upgrade command")
      .then((choice) => {
        if (choice === "Upgrade CLI") {
          void vscode.commands.executeCommand("hunkweave.upgradeCli");
        } else if (choice === "Copy upgrade command") {
          void vscode.env.clipboard.writeText("hunkweave upgrade");
        }
      });
  }

  /** Returns workspace folders plus repo roots observed from sidecar session/repo responses. */
  getAllowedRepoRoots(): string[] {
    const roots = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      roots.add(folder.uri.fsPath);
    }
    for (const root of this.knownRepoRoots) {
      roots.add(root);
    }
    return Array.from(roots);
  }

  private recordTrustedRepoRoots(urlPath: string, bodyText: string): void {
    const cleanPath = urlPath.split("?")[0] ?? "";
    const isSession = /^\/api\/r\/[^/]+\/session$/.test(cleanPath);
    const isRepos = cleanPath === "/api/repos" || cleanPath === "/api/start/context";
    if (!isSession && !isRepos) return;
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      const add = (val: unknown) => {
        if (typeof val === "string" && val.trim().length > 0 && !val.includes("\0")) {
          this.knownRepoRoots.add(val);
        }
      };
      if (isSession) {
        const ledger = parsed?.ledger as { repos?: Array<{ root?: unknown }> } | undefined;
        if (Array.isArray(ledger?.repos)) {
          for (const repo of ledger.repos) add(repo?.root);
        }
      } else if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") add((item as { path?: unknown }).path);
        }
      } else if (parsed && typeof parsed === "object") {
        add(parsed.path);
        const repos = (parsed as { repos?: Array<{ path?: unknown }> }).repos;
        if (Array.isArray(repos)) {
          for (const repo of repos) add(repo?.path);
        }
      }
    } catch {
      // Best-effort extraction; invalid JSON is handled by caller.
    }
  }

  /** Executes a JSON or HTTP API call against the sidecar with Bearer authentication. */
  async apiRequest(urlPath: string, method = "GET", body?: string): Promise<ApiProxyResult> {
    const handshake = await this.ensureRunning();
    const targetUrl = resolveSidecarApiUrl(handshake.base_url, urlPath);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${handshake.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(targetUrl, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    });
    const bodyText = await response.text();
    if (response.ok) {
      this.recordTrustedRepoRoots(urlPath, bodyText);
    }
    return {
      ok: response.ok,
      status: response.status,
      bodyText,
    };
  }

  /** Subscribes to a GET SSE stream (e.g. `/api/r/{id}/analysis/stream`). */
  async openGetSse(
    urlPath: string,
    signal: AbortSignal,
    onData: (data: string) => void,
    onError: (message: string) => void
  ): Promise<void> {
    try {
      const handshake = await this.ensureRunning();
      const targetUrl = resolveSidecarApiUrl(handshake.base_url, urlPath);
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${handshake.token}`,
          Accept: "text/event-stream",
        },
        signal,
      });
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => "");
        onError(text.trim() || `HTTP ${response.status}`);
        return;
      }
      await consumeSseStream(response.body, signal, (_eventName, data) => {
        onData(data);
      });
    } catch (err) {
      if (signal.aborted) return;
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  /** Streams a POST SSE endpoint (Explain Selection, Ask chat, File Summary). */
  async openPostSse(
    urlPath: string,
    body: string,
    signal: AbortSignal,
    onEvent: (eventName: string, data: string) => void,
    onDone: () => void,
    onError: (message: string, status?: number) => void
  ): Promise<void> {
    try {
      const handshake = await this.ensureRunning();
      const targetUrl = resolveSidecarApiUrl(handshake.base_url, urlPath);
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${handshake.token}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body,
        signal,
      });
      if (!response.ok || !response.body) {
        const raw = await response.text().catch(() => "");
        let message = raw.trim() || `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(raw) as { error?: string };
          if (parsed.error) message = parsed.error;
        } catch {
          // Preserve raw text error.
        }
        onError(message, response.status);
        return;
      }
      await consumeSseStream(response.body, signal, onEvent);
      if (!signal.aborted) {
        onDone();
      }
    } catch (err) {
      if (signal.aborted) return;
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  private async stopProcess(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let done = false;
      let termTimer: NodeJS.Timeout;
      let killTimer: NodeJS.Timeout | undefined;
      let forceResolveTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        if (forceResolveTimer) clearTimeout(forceResolveTimer);
        child.removeListener("exit", finish);
        resolve();
      };
      child.once("exit", finish);
      termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Process may already have exited.
          }
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Process may already have exited.
              }
              forceResolveTimer = setTimeout(finish, 1_000);
            } else {
              finish();
            }
          }, 2_000);
        } else {
          finish();
        }
      }, 500);
      if (child.exitCode !== null || child.signalCode !== null) finish();
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
    });
  }

  /** Stops the sidecar and resolves once the child has exited (used by `deactivate`). */
  async shutdown(): Promise<void> {
    this.disposed = true;
    await this.stopProcess();
  }

  dispose(): void {
    void this.shutdown();
    this.onDidChangeStatusEmitter.dispose();
  }
}

/** Validates and resolves a webview-supplied sidecar API path strictly against `baseUrl`. */
export function resolveSidecarApiUrl(baseUrl: string, urlPath: string): string {
  if (!urlPath || !urlPath.startsWith("/api/") || urlPath.startsWith("//")) {
    throw new Error("Refusing invalid sidecar API path");
  }
  if (/[\u0000-\u001f\u007f\\@]/.test(urlPath)) {
    throw new Error("Refusing invalid sidecar API path");
  }
  const base = new URL(baseUrl);
  const resolved = new URL(urlPath, base);
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith("/api/")) {
    throw new Error("Refusing invalid sidecar API path");
  }
  return resolved.toString();
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: (eventName: string, data: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatchBlock = (block: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(":")) continue;
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const rawData = dataLines.join("\n");
    if (!rawData) return;
    onEvent(eventName, rawData);
  };

  while (!signal.aborted) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
    } else if (done) {
      buffer += decoder.decode();
    }

    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      const sepMatch = /^\r?\n\r?\n/.exec(buffer.slice(boundary));
      buffer = buffer.slice(boundary + (sepMatch ? sepMatch[0].length : 2));
      if (block.trim()) dispatchBlock(block);
      boundary = buffer.search(/\r?\n\r?\n/);
    }

    if (done) {
      if (buffer.trim()) dispatchBlock(buffer);
      break;
    }
  }
}
