import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { rewriteWebviewHtml } from "./handshake.js";
import type { HunkweaveServerManager } from "./server.js";
import type { HunkweaveStatusBar } from "./statusBar.js";

interface ReviewNoteMarker {
  noteId: string;
  hunkId: string | null;
  contentHash: string | null;
  repoRoot: string;
  relPath: string;
  lineStart: number;
  lineEnd: number | null;
  body: string;
  severity: string | null;
  changed: boolean;
}

type WebviewInboundMessage =
  | { type: "webview-ready" }
  | { type: "api-request"; id: string; method?: string; url: string; body?: string }
  | { type: "sse-get-start"; id: string; url: string }
  | { type: "sse-post-start"; id: string; url: string; body?: string }
  | { type: "sse-abort"; id: string }
  | { type: "open-file"; repoRoot: string; relPath: string; line?: number }
  | {
      type: "code-action";
      repoRoot: string;
      relPath: string;
      line: number;
      action: "hover" | "definition";
      symbolName?: string | null;
    }
  | { type: "open-native-diff"; repoRoot: string; relPath: string; status?: string }
  | { type: "review-progress"; reviewed: number; total: number; reviewId: string }
  | {
      type: "review-notes";
      reviewId: string;
      markers: ReviewNoteMarker[];
    };

interface FocusReviewNote {
  reviewId: string;
  noteId: string;
  hunkId: string | null;
  contentHash: string | null;
}

interface ContextForkRequest {
  reviewId: string;
  item: { name: string; content: string };
}

function resolveColorThemeKind(kind: vscode.ColorThemeKind): "light" | "dark" {
  return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
    ? "dark"
    : "light";
}

/** Owns the embedded Hunkweave Cockpit Webview tab and bridges API/SSE + editor calls. */
export class CockpitPanelManager implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private themeSub: vscode.Disposable | null = null;
  private readonly noteDecoration: vscode.TextEditorDecorationType;
  private readonly visibleEditorsSub: vscode.Disposable;
  private readonly streamControllers = new Map<vscode.WebviewPanel, Map<string, AbortController>>();
  private readonly readyPanels = new Set<vscode.WebviewPanel>();
  private readonly pendingContext = new Map<vscode.WebviewPanel, Array<{ name: string; content: string }>>();
  private readonly pendingContextForks = new Map<vscode.WebviewPanel, ContextForkRequest[]>();
  private readonly pendingNoteFocus = new Map<vscode.WebviewPanel, FocusReviewNote>();
  private readonly noteMarkersByReviewId = new Map<string, ReviewNoteMarker[]>();
  private activePanelKey: string | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly server: HunkweaveServerManager,
    private readonly statusBar: HunkweaveStatusBar,
    private readonly output: vscode.OutputChannel,
    private readonly onReviewListChanged: () => void
  ) {
    this.noteDecoration = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(extensionUri, "media", "note-marker.svg"),
      gutterIconSize: "contain",
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.warningForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    });
    this.visibleEditorsSub = vscode.window.onDidChangeVisibleTextEditors(() => {
      this.renderNoteMarkers();
    });
  }

  private readonly openingPanels = new Map<string, Promise<void>>();

  async open(initialPath = "/"): Promise<void> {
    const key = cockpitTabKey(initialPath);
    const inFlight = this.openingPanels.get(key);
    if (inFlight) {
      await inFlight;
      const existing = this.panels.get(key);
      if (existing) {
        existing.reveal(vscode.ViewColumn.Active);
        this.activatePanel(key);
        await existing.webview.postMessage({ type: "navigate", path: initialPath });
      }
      return;
    }

    const openTask = this.openInternal(key, initialPath);
    this.openingPanels.set(key, openTask);
    try {
      await openTask;
    } finally {
      if (this.openingPanels.get(key) === openTask) {
        this.openingPanels.delete(key);
      }
    }
  }

  private async openInternal(key: string, initialPath: string): Promise<void> {
    await this.server.ensureRunning();

    const existingPanel = this.panels.get(key);
    if (existingPanel) {
      existingPanel.reveal(vscode.ViewColumn.Active);
      this.activatePanel(key);
      await existingPanel.webview.postMessage({ type: "navigate", path: initialPath });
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
      key === "start"
        ? "Hunkweave: Start"
        : `Hunkweave: ${key.slice("review:".length).slice(0, 8)}`,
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

    this.themeSub ??= vscode.window.onDidChangeActiveColorTheme((colorTheme) => {
      for (const openPanel of this.panels.values()) {
        void openPanel.webview.postMessage({
          type: "theme",
          theme: resolveColorThemeKind(colorTheme.kind),
        });
      }
    });

    panel.webview.onDidReceiveMessage((raw) => {
      void this.handleMessage(panel, raw as WebviewInboundMessage);
    });

    panel.onDidDispose(() => {
      this.abortPanelStreams(panel);
      this.readyPanels.delete(panel);
      this.pendingContext.delete(panel);
      this.pendingContextForks.delete(panel);
      this.pendingNoteFocus.delete(panel);
      if (this.panels.get(key) === panel) {
        this.panels.delete(key);
        if (this.activePanelKey === key) this.activatePanel(null);
        if (key.startsWith("review:")) this.noteMarkersByReviewId.delete(key.slice("review:".length));
      }
    });

    this.panels.set(key, panel);
    this.activatePanel(key);
    panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.active) this.activatePanel(key);
    });
  }

  async addContextToNewReview(item: { name: string; content: string }): Promise<void> {
    await this.open("/");
    const panel = this.panels.get("start");
    if (!panel) throw new Error("Hunkweave Start Screen did not open");
    if (this.readyPanels.has(panel)) {
      await panel.webview.postMessage({ type: "add-context", item });
      return;
    }
    const pending = this.pendingContext.get(panel) ?? [];
    pending.push(item);
    this.pendingContext.set(panel, pending);
  }

  async addContextToReview(
    reviewId: string,
    item: { name: string; content: string }
  ): Promise<void> {
    await this.open("/");
    const panel = this.panels.get("start");
    if (!panel) throw new Error("Hunkweave Start Screen did not open");
    const request = { reviewId, item };
    if (this.readyPanels.has(panel)) {
      await panel.webview.postMessage({ type: "add-context-to-review", request });
      return;
    }
    const pending = this.pendingContextForks.get(panel) ?? [];
    pending.push(request);
    this.pendingContextForks.set(panel, pending);
  }

  async openNoteInReview(
    reviewId: string,
    noteId: string,
    hunkId: string | null,
    contentHash: string | null
  ): Promise<void> {
    const key = `review:${reviewId}`;
    const panel = this.panels.get(key);
    if (!panel) {
      await this.open(`/r/${encodeURIComponent(reviewId)}`);
    } else {
      panel.reveal(vscode.ViewColumn.Active);
      this.activatePanel(key);
    }

    const targetPanel = this.panels.get(key);
    if (!targetPanel) throw new Error("Hunkweave review tab did not open");
    const target = { reviewId, noteId, hunkId, contentHash };
    if (this.readyPanels.has(targetPanel)) {
      await targetPanel.webview.postMessage({ type: "focus-note", note: target });
    } else {
      this.pendingNoteFocus.set(targetPanel, target);
    }
  }

  private async handleMessage(
    panel: vscode.WebviewPanel,
    msg: WebviewInboundMessage
  ): Promise<void> {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "webview-ready": {
        this.readyPanels.add(panel);
        const pending = this.pendingContext.get(panel) ?? [];
        this.pendingContext.delete(panel);
        for (const item of pending) {
          await panel.webview.postMessage({ type: "add-context", item });
        }
        const pendingForks = this.pendingContextForks.get(panel) ?? [];
        this.pendingContextForks.delete(panel);
        for (const request of pendingForks) {
          await panel.webview.postMessage({ type: "add-context-to-review", request });
        }
        const note = this.pendingNoteFocus.get(panel);
        if (note) {
          this.pendingNoteFocus.delete(panel);
          await panel.webview.postMessage({ type: "focus-note", note });
        }
        break;
      }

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
        const panelStreams = this.getPanelStreams(panel);
        panelStreams.set(msg.id, controller);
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
              panelStreams.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-get-error",
                id: msg.id,
                error,
              });
            }
          )
          .finally(() => {
            panelStreams.delete(msg.id);
          });
        break;
      }

      case "sse-post-start": {
        const controller = new AbortController();
        const panelStreams = this.getPanelStreams(panel);
        panelStreams.set(msg.id, controller);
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
              panelStreams.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-post-done",
                id: msg.id,
              });
            },
            (error, status) => {
              panelStreams.delete(msg.id);
              void panel.webview.postMessage({
                type: "sse-post-error",
                id: msg.id,
                status,
                error,
              });
            }
          )
          .finally(() => {
            panelStreams.delete(msg.id);
          });
        break;
      }

      case "sse-abort": {
        const panelStreams = this.streamControllers.get(panel);
        const controller = panelStreams?.get(msg.id);
        if (controller) {
          controller.abort();
          panelStreams?.delete(msg.id);
        }
        break;
      }

      case "open-file": {
        await this.openWorkspaceFile(msg.repoRoot, msg.relPath, msg.line ?? 1);
        break;
      }

      case "code-action": {
        await this.invokeCodeAction(msg);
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

      case "review-notes": {
        const markers = Array.isArray(msg.markers) ? msg.markers.filter(validReviewNoteMarker) : [];
        this.noteMarkersByReviewId.set(msg.reviewId, markers);
        if (this.activePanelKey === `review:${msg.reviewId}`) {
          this.renderNoteMarkers();
        }
        break;
      }
    }
  }

  private activatePanel(key: string | null): void {
    this.activePanelKey = key;
    this.renderNoteMarkers();
  }

  private renderNoteMarkers(): void {
    const activeReviewId = this.activePanelKey?.startsWith("review:")
      ? this.activePanelKey.slice("review:".length)
      : null;
    const markers = activeReviewId ? this.noteMarkersByReviewId.get(activeReviewId) ?? [] : [];
    for (const editor of vscode.window.visibleTextEditors) {
      const decorations: vscode.DecorationOptions[] = [];
      for (const marker of markers) {
        const absPath = resolveRepoPath(marker.repoRoot, marker.relPath);
        if (!absPath || editor.document.uri.scheme !== "file" || editor.document.uri.fsPath !== absPath) continue;
        if (editor.document.lineCount === 0) continue;
        const line = Math.max(0, Math.min(marker.lineStart - 1, editor.document.lineCount - 1));
        const message = new vscode.MarkdownString();
        message.appendMarkdown(marker.changed ? "**Hunkweave note — code changed**\n\n" : "**Hunkweave review note**\n\n");
        message.appendText(marker.body);
        if (marker.severity) {
          message.appendMarkdown("\n\nSeverity: ");
          message.appendText(marker.severity);
        }
        const args = encodeURIComponent(JSON.stringify([
          activeReviewId,
          marker.noteId,
          marker.hunkId,
          marker.contentHash,
        ]));
        message.appendMarkdown(`\n\n[Open note in Hunkweave](command:hunkweave.openNote?${args})`);
        message.isTrusted = { enabledCommands: ["hunkweave.openNote"] };
        const start = new vscode.Position(line, 0);
        decorations.push({
          range: new vscode.Range(start, start),
          hoverMessage: message,
        });
      }
      editor.setDecorations(this.noteDecoration, decorations);
    }
  }

  private async openWorkspaceFile(
    repoRoot: string,
    relPath: string,
    line: number
  ): Promise<void> {
    const absPath = resolveRepoPath(repoRoot, relPath);
    if (!absPath) {
      void vscode.window.showErrorMessage(`Refusing to open path outside repository: ${relPath}`);
      return;
    }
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

  private async invokeCodeAction(msg: Extract<WebviewInboundMessage, { type: "code-action" }>) {
    const absPath = resolveRepoPath(msg.repoRoot, msg.relPath);
    if (!absPath) {
      void vscode.window.showErrorMessage(`Refusing to open path outside repository: ${msg.relPath}`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      if (doc.lineCount === 0) {
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: false,
        });
        return;
      }
      const line = Math.max(0, Math.min(msg.line - 1, doc.lineCount - 1));
      const text = doc.lineAt(line).text;
      const symbol = msg.symbolName?.match(/[A-Za-z_$][\w$]*/g)?.at(-1);
      const symbolColumn = symbol ? text.indexOf(symbol) : -1;
      const column = symbolColumn >= 0 ? symbolColumn : text.search(/\S|$/);
      const position = new vscode.Position(line, column);
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        selection: new vscode.Range(position, position),
        preserveFocus: false,
      });
      await vscode.commands.executeCommand(
        msg.action === "hover" ? "editor.action.showHover" : "editor.action.revealDefinition"
      );
    } catch (err) {
      this.output.appendLine(`[code-action:${msg.action}] failed for ${absPath}: ${String(err)}`);
      void vscode.window.showErrorMessage(
        `Could not ${msg.action === "hover" ? "show IDE hover for" : "go to the definition in"} ${msg.relPath}: ${String(err)}`
      );
    }
  }

  private async openNativeDiff(repoRoot: string, relPath: string): Promise<void> {
    const absPath = resolveRepoPath(repoRoot, relPath);
    if (!absPath) {
      void vscode.window.showErrorMessage(`Refusing to open path outside repository: ${relPath}`);
      return;
    }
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

  private getPanelStreams(panel: vscode.WebviewPanel): Map<string, AbortController> {
    let streams = this.streamControllers.get(panel);
    if (!streams) {
      streams = new Map();
      this.streamControllers.set(panel, streams);
    }
    return streams;
  }

  private abortPanelStreams(panel: vscode.WebviewPanel): void {
    const streams = this.streamControllers.get(panel);
    if (!streams) return;
    for (const controller of streams.values()) {
      controller.abort();
    }
    this.streamControllers.delete(panel);
  }

  dispose(): void {
    this.themeSub?.dispose();
    this.themeSub = null;
    this.visibleEditorsSub.dispose();
    this.noteDecoration.dispose();
    for (const panel of this.panels.values()) panel.dispose();
    this.panels.clear();
    this.readyPanels.clear();
    this.pendingContext.clear();
    this.pendingContextForks.clear();
    this.pendingNoteFocus.clear();
    this.openingPanels.clear();
    this.noteMarkersByReviewId.clear();
    this.activePanelKey = null;
    for (const panel of this.streamControllers.keys()) this.abortPanelStreams(panel);
  }
}

function validReviewNoteMarker(value: unknown): value is ReviewNoteMarker {
  if (!value || typeof value !== "object") return false;
  const marker = value as Partial<ReviewNoteMarker>;
  return (
    typeof marker.repoRoot === "string" &&
    typeof marker.noteId === "string" &&
    (marker.hunkId === null || typeof marker.hunkId === "string") &&
    (marker.contentHash === null || typeof marker.contentHash === "string") &&
    typeof marker.relPath === "string" &&
    Number.isInteger(marker.lineStart) &&
    (marker.lineStart ?? 0) > 0 &&
    typeof marker.body === "string" &&
    (marker.lineEnd === null || Number.isInteger(marker.lineEnd)) &&
    (marker.severity === null || typeof marker.severity === "string") &&
    typeof marker.changed === "boolean"
  );
}

/** Resolves `relPath` inside `repoRoot`, returning `null` if it escapes the repository root. */
export function resolveRepoPath(repoRoot: string, relPath: string): string | null {
  if (!repoRoot || !relPath || relPath.includes("\0")) return null;
  const root = path.resolve(repoRoot);
  const resolved = path.resolve(root, relPath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return resolved;
}

export function cockpitTabKey(routePath: string): string {
  const match = /^\/r\/([^/?#]+)/.exec(routePath);
  if (!match) return "start";
  try {
    return `review:${decodeURIComponent(match[1])}`;
  } catch {
    return `review:${match[1]}`;
  }
}
