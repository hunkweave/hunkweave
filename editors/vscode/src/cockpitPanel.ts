import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { rewriteWebviewHtml } from "./handshake.js";
import type { HunkweaveServerManager } from "./server.js";
import type { HunkweaveStatusBar } from "./statusBar.js";

type WebviewInboundMessage =
  | { type: "api-request"; id: string; method?: string; url: string; body?: string }
  | { type: "sse-get-start"; id: string; url: string }
  | { type: "sse-post-start"; id: string; url: string; body?: string }
  | { type: "sse-abort"; id: string }
  | { type: "open-file"; repoRoot: string; relPath: string; line?: number }
  | { type: "open-native-diff"; repoRoot: string; relPath: string; status?: string }
  | { type: "review-progress"; reviewed: number; total: number; reviewId: string };

function resolveColorThemeKind(kind: vscode.ColorThemeKind): "light" | "dark" {
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
    ? "dark"
    : "light";
}

/** Owns the embedded Hunkweave Cockpit Webview tab and bridges API/SSE + editor calls. */
export class CockpitPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private themeSub: vscode.Disposable | null = null;
  private readonly streamControllers = new Map<string, AbortController>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly server: HunkweaveServerManager,
    private readonly statusBar: HunkweaveStatusBar,
    private readonly output: vscode.OutputChannel,
    private readonly onReviewListChanged: () => void
  ) {}

  async open(initialPath = "/"): Promise<void> {
    await this.server.ensureRunning();

    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      await this.panel.webview.postMessage({ type: "navigate", path: initialPath });
      return;
    }

    const webRootUri = vscode.Uri.joinPath(this.extensionUri, "media", "web");
    const indexHtmlPath = path.join(webRootUri.fsPath, "index.html");
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(
        `Missing bundled cockpit UI at ${indexHtmlPath}. Run extension build / sync-web first.`
      );
    }

    const panel = vscode.window.createWebviewPanel(
      "hunkweave.cockpit",
      "Hunkweave Cockpit",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [webRootUri],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "activity-icon.svg");

    const rawHtml = fs.readFileSync(indexHtmlPath, "utf8");
    const initialTheme = resolveColorThemeKind(vscode.window.activeColorTheme.kind);
    panel.webview.html = rewriteWebviewHtml(
      rawHtml,
      (relAssetPath) =>
        panel.webview
          .asWebviewUri(vscode.Uri.joinPath(webRootUri, ...relAssetPath.split("/")))
          .toString(),
      panel.webview.cspSource,
      initialPath,
      initialTheme
    );

    this.themeSub?.dispose();
    this.themeSub = vscode.window.onDidChangeActiveColorTheme((colorTheme) => {
      if (this.panel === panel) {
        void panel.webview.postMessage({
          type: "theme",
          theme: resolveColorThemeKind(colorTheme.kind),
        });
      }
    });

    panel.webview.onDidReceiveMessage((raw) => {
      void this.handleMessage(panel, raw as WebviewInboundMessage);
    });

    panel.onDidDispose(() => {
      this.abortAllStreams();
      this.themeSub?.dispose();
      this.themeSub = null;
      if (this.panel === panel) {
        this.panel = null;
      }
    });

    this.panel = panel;
  }

  private async handleMessage(
    panel: vscode.WebviewPanel,
    msg: WebviewInboundMessage
  ): Promise<void> {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "api-request": {
        try {
          const result = await this.server.apiRequest(
            msg.url,
            msg.method ?? "GET",
            msg.body
          );
          if (msg.method && msg.method !== "GET" && msg.url.startsWith("/api/")) {
            this.onReviewListChanged();
          }
          await panel.webview.postMessage({
            type: "api-response",
            id: msg.id,
            ok: result.ok,
            status: result.status,
            bodyText: result.bodyText,
          });
        } catch (err) {
          await panel.webview.postMessage({
            type: "api-response",
            id: msg.id,
            ok: false,
            status: 502,
            bodyText: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "sse-get-start": {
        const controller = new AbortController();
        this.streamControllers.set(msg.id, controller);
        void this.server
          .openGetSse(
            msg.url,
            controller.signal,
            (data) => {
              void panel.webview.postMessage({
                type: "sse-get-message",
                id: msg.id,
                data,
              });
            },
            (error) => {
              this.streamControllers.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-get-error",
                id: msg.id,
                error,
              });
            }
          )
          .finally(() => {
            this.streamControllers.delete(msg.id);
          });
        break;
      }

      case "sse-post-start": {
        const controller = new AbortController();
        this.streamControllers.set(msg.id, controller);
        void this.server
          .openPostSse(
            msg.url,
            msg.body ?? "{}",
            controller.signal,
            (event, data) => {
              void panel.webview.postMessage({
                type: "sse-post-event",
                id: msg.id,
                event,
                data,
              });
            },
            () => {
              this.streamControllers.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-post-done",
                id: msg.id,
              });
            },
            (error, status) => {
              this.streamControllers.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-post-error",
                id: msg.id,
                status,
                error,
              });
            }
          )
          .finally(() => {
            this.streamControllers.delete(msg.id);
          });
        break;
      }

      case "sse-abort": {
        const controller = this.streamControllers.get(msg.id);
        if (controller) {
          controller.abort();
          this.streamControllers.delete(msg.id);
        }
        break;
      }

      case "open-file": {
        await this.openWorkspaceFile(msg.repoRoot, msg.relPath, msg.line ?? 1);
        break;
      }

      case "open-native-diff": {
        await this.openNativeDiff(msg.repoRoot, msg.relPath);
        break;
      }

      case "review-progress": {
        this.statusBar.updateProgress(msg.reviewed, msg.total, msg.reviewId);
        break;
      }
    }
  }

  private async openWorkspaceFile(
    repoRoot: string,
    relPath: string,
    line: number
  ): Promise<void> {
    const absPath = path.resolve(repoRoot, relPath);
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const targetLine = Math.max(0, line - 1);
      const pos = new vscode.Position(targetLine, 0);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        selection: new vscode.Range(pos, pos),
        preserveFocus: false,
      });
    } catch (err) {
      this.output.appendLine(`[open-file] failed for ${absPath}: ${String(err)}`);
      void vscode.window.showErrorMessage(`Could not open ${relPath}: ${String(err)}`);
    }
  }

  private async openNativeDiff(repoRoot: string, relPath: string): Promise<void> {
    const absPath = path.resolve(repoRoot, relPath);
    const fileUri = vscode.Uri.file(absPath);
    try {
      await vscode.commands.executeCommand("git.openChange", fileUri);
    } catch (err) {
      this.output.appendLine(
        `[open-native-diff] git.openChange unavailable for ${absPath}, opening file: ${String(err)}`
      );
      await this.openWorkspaceFile(repoRoot, relPath, 1);
    }
  }

  private abortAllStreams(): void {
    for (const controller of this.streamControllers.values()) {
      controller.abort();
    }
    this.streamControllers.clear();
  }

  dispose(): void {
    this.abortAllStreams();
    this.themeSub?.dispose();
    this.themeSub = null;
    this.panel?.dispose();
    this.panel = null;
  }
}
