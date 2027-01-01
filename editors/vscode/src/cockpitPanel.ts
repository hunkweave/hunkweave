import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { rewriteWebviewHtml } from "./handshake.js";
import type { RevBookServerManager } from "./server.js";
import type { RevBookStatusBar } from "./statusBar.js";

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
  | { type: "open-file"; repoRoot: string; relPath: string; line?: number; column?: number }
  | { type: "open-abs-file"; absPath: string; line?: number; column?: number }
  | { type: "open-route"; path: string; title?: string }
  | { type: "route-changed"; path: string; reviewId: string | null; title?: string | null }
  | { type: "clipboard-write"; id: string; text: string }
  | { type: "clipboard-read"; id: string }
  | {
      type: "ide-intel-request";
      id: string;
      method: "capabilities" | "folding" | "hover" | "hoverLink" | "definition" | "diagnostics" | "references";
      params?: Record<string, unknown>;
    }
  | {
      type: "code-action";
      repoRoot: string;
      relPath: string;
      line: number;
      action: "hover" | "definition";
      symbolName?: string | null;
    }
  | { type: "open-external-url"; url: string }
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

/** Owns the embedded RevBook Cockpit Webview tab and bridges API/SSE + editor calls. */
export class CockpitPanelManager implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private themeSub: vscode.Disposable | null = null;
  private readonly noteDecoration: vscode.TextEditorDecorationType;
  private readonly visibleEditorsSub: vscode.Disposable;
  private readonly diagnosticsSub: vscode.Disposable;
  private readonly watchedDiagnosticFiles = new Map<
    vscode.WebviewPanel,
    Map<string, { repoRoot: string; relPath: string }>
  >();
  private readonly pendingDiagTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly streamControllers = new Map<vscode.WebviewPanel, Map<string, AbortController>>();
  private readonly readyPanels = new Set<vscode.WebviewPanel>();
  private readonly pendingContext = new Map<vscode.WebviewPanel, Array<{ name: string; content: string }>>();
  private readonly pendingContextForks = new Map<vscode.WebviewPanel, ContextForkRequest[]>();
  private readonly pendingNoteFocus = new Map<vscode.WebviewPanel, FocusReviewNote>();
  private readonly noteMarkersByReviewId = new Map<string, ReviewNoteMarker[]>();
  private readonly panelRoutes = new Map<vscode.WebviewPanel, string>();
  private readonly panelReviewIds = new Map<vscode.WebviewPanel, string | null>();
  private activePanel: vscode.WebviewPanel | null = null;
  private activePanelKey: string | null = null;
  private readonly disposedPanels = new WeakSet<vscode.WebviewPanel>();
  private readonly openReviewsEmitter = new vscode.EventEmitter<void>();
  /** Fires when a review tab is opened or closed (drives the `revbook.reviewOpen` context key). */
  readonly onDidChangeOpenReviews = this.openReviewsEmitter.event;
  /** Absolute paths returned by language servers (library/SDK sources) that the webview may open for a short time. */
  private readonly lspPathAllowlist = new Map<string, number>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly server: RevBookServerManager,
    private readonly statusBar: RevBookStatusBar,
    private readonly output: vscode.OutputChannel,
    private readonly onReviewListChanged: () => void,
    private readonly workspaceState?: vscode.Memento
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
    this.diagnosticsSub = vscode.languages.onDidChangeDiagnostics((event) => {
      this.scheduleDiagnosticsPush(event.uris);
    });
  }

  private readonly openingPanels = new Map<string, Promise<void>>();

  async open(initialPath = "/", title?: string): Promise<void> {
    const key = cockpitTabKey(initialPath);
    const inFlight = this.openingPanels.get(key);
    if (inFlight) {
      await inFlight;
      const existing = this.panels.get(key);
      if (existing) {
        if (title) existing.title = formatCockpitTabTitle(key, title);
        existing.reveal(vscode.ViewColumn.Active);
        this.activatePanel(key, existing);
        await this.post(existing, { type: "navigate", path: initialPath });
      }
      return;
    }

    const openTask = this.openInternal(key, initialPath, title);
    this.openingPanels.set(key, openTask);
    try {
      await openTask;
    } finally {
      if (this.openingPanels.get(key) === openTask) {
        this.openingPanels.delete(key);
      }
    }
  }

  /** Restores a webview panel deserialized across a VS Code reload/restart. */
  async revivePanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    const rawPath =
      state && typeof state === "object" && typeof (state as { path?: unknown }).path === "string"
        ? (state as { path: string }).path
        : "/";
    let targetPath = rawPath.startsWith("/") ? rawPath : "/";
    const key = cockpitTabKey(targetPath);

    try {
      await this.server.ensureRunning();
    } catch (err) {
      this.output.appendLine(`[revivePanel] sidecar failed to start: ${String(err)}`);
    }

    if (key.startsWith("review:")) {
      const reviewId = key.slice("review:".length);
      if (reviewId !== "__demo__") {
        try {
          const res = await this.server.apiRequest("/api/recent");
          if (res.ok) {
            const recent = JSON.parse(res.bodyText) as Array<{ id?: string }>;
            if (Array.isArray(recent) && !recent.some((r) => r.id === reviewId)) {
              targetPath = "/";
            }
          }
        } catch {
          // Keep original path; the cockpit UI will display an explicit error/reopen prompt if unreachable.
        }
      }
    }

    const resolvedKey = cockpitTabKey(targetPath);
    const existing = this.panels.get(resolvedKey);
    if (existing && existing !== panel) {
      existing.reveal(vscode.ViewColumn.Active);
      panel.dispose();
      return;
    }

    const webRootUri = vscode.Uri.joinPath(this.extensionUri, "media", "web");
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [webRootUri],
    };
    this.attachPanel(panel, resolvedKey, targetPath);
  }

  private async openInternal(key: string, initialPath: string, title?: string): Promise<void> {
    await this.server.ensureRunning();

    const existingPanel = this.panels.get(key);
    if (existingPanel) {
      if (title) existingPanel.title = formatCockpitTabTitle(key, title);
      existingPanel.reveal(vscode.ViewColumn.Active);
      this.activatePanel(key, existingPanel);
      await this.post(existingPanel, { type: "navigate", path: initialPath });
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
      "revbook.cockpit",
      formatCockpitTabTitle(key, title),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [webRootUri],
      }
    );
    this.attachPanel(panel, key, initialPath, title);
  }

  private attachPanel(
    panel: vscode.WebviewPanel,
    key: string,
    initialPath: string,
    title?: string
  ): void {
    const webRootUri = vscode.Uri.joinPath(this.extensionUri, "media", "web");
    const indexHtmlPath = path.join(webRootUri.fsPath, "index.html");
    if (!fs.existsSync(indexHtmlPath)) {
      this.output.appendLine(`[webview] missing bundled UI at ${indexHtmlPath}`);
      panel.dispose();
      return;
    }

    panel.title = formatCockpitTabTitle(key, title);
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
        void this.post(openPanel, {
          type: "theme",
          theme: resolveColorThemeKind(colorTheme.kind),
        });
      }
    });

    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseInboundMessage(raw);
      if (!msg) {
        this.output.appendLine("[webview] dropped malformed message");
        return;
      }
      void this.handleMessage(panel, msg);
    });

    panel.onDidDispose(() => {
      this.disposedPanels.add(panel);
      this.abortPanelStreams(panel);
      this.readyPanels.delete(panel);
      this.pendingContext.delete(panel);
      this.pendingContextForks.delete(panel);
      this.pendingNoteFocus.delete(panel);
      this.panelRoutes.delete(panel);
      this.panelReviewIds.delete(panel);
      this.watchedDiagnosticFiles.delete(panel);
      if (this.panels.get(key) === panel) {
        this.panels.delete(key);
        if (this.activePanel === panel || this.activePanelKey === key) this.activatePanel(null, null);
        if (key.startsWith("review:")) this.noteMarkersByReviewId.delete(key.slice("review:".length));
      }
      if (!this.hasOpenReview()) {
        this.statusBar.clear();
      }
      this.persistOpenTabs();
      this.openReviewsEmitter.fire();
    });

    this.panels.set(key, panel);
    this.panelRoutes.set(panel, initialPath);
    this.panelReviewIds.set(panel, key.startsWith("review:") ? key.slice("review:".length) : null);
    this.persistOpenTabs();
    this.openReviewsEmitter.fire();
    this.activatePanel(key, panel);
    panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.active) this.activatePanel(key, webviewPanel);
    });
  }

  async addContextToNewReview(item: { name: string; content: string }): Promise<void> {
    await this.open("/");
    const panel = this.panels.get("start");
    if (!panel) throw new Error("RevBook Start Screen did not open");
    if (this.readyPanels.has(panel)) {
      await this.post(panel, { type: "add-context", item });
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
    if (!panel) throw new Error("RevBook Start Screen did not open");
    const request = { reviewId, item };
    if (this.readyPanels.has(panel)) {
      await this.post(panel, { type: "add-context-to-review", request });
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
    if (!targetPanel) throw new Error("RevBook review tab did not open");
    const target = { reviewId, noteId, hunkId, contentHash };
    if (this.readyPanels.has(targetPanel)) {
      await this.post(targetPanel, { type: "focus-note", note: target });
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
          await this.post(panel, { type: "add-context", item });
        }
        const pendingForks = this.pendingContextForks.get(panel) ?? [];
        this.pendingContextForks.delete(panel);
        for (const request of pendingForks) {
          await this.post(panel, { type: "add-context-to-review", request });
        }
        const note = this.pendingNoteFocus.get(panel);
        if (note) {
          this.pendingNoteFocus.delete(panel);
          await this.post(panel, { type: "focus-note", note });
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
          await this.post(panel, {
            type: "api-response",
            id: msg.id,
            ok: result.ok,
            status: result.status,
            bodyText: result.bodyText,
          });
        } catch (err) {
          await this.post(panel, {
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
        panelStreams.get(msg.id)?.abort();
        panelStreams.set(msg.id, controller);
        void this.server
          .openGetSse(
            msg.url,
            controller.signal,
            (data) => {
              void this.post(panel, {
                type: "sse-get-message",
                id: msg.id,
                data,
              });
            },
            (error) => {
              this.releaseStream(panelStreams, msg.id, controller);
              void this.post(panel, {
                type: "sse-get-error",
                id: msg.id,
                error,
              });
            }
          )
          .finally(() => {
            this.releaseStream(panelStreams, msg.id, controller);
          });
        break;
      }

      case "sse-post-start": {
        const controller = new AbortController();
        const panelStreams = this.getPanelStreams(panel);
        panelStreams.get(msg.id)?.abort();
        panelStreams.set(msg.id, controller);
        void this.server
          .openPostSse(
            msg.url,
            msg.body ?? "{}",
            controller.signal,
            (event, data) => {
              void this.post(panel, {
                type: "sse-post-event",
                id: msg.id,
                event,
                data,
              });
            },
            () => {
              this.releaseStream(panelStreams, msg.id, controller);
              void this.post(panel, {
                type: "sse-post-done",
                id: msg.id,
              });
            },
            (error, status) => {
              this.releaseStream(panelStreams, msg.id, controller);
              void this.post(panel, {
                type: "sse-post-error",
                id: msg.id,
                status,
                error,
              });
            }
          )
          .finally(() => {
            this.releaseStream(panelStreams, msg.id, controller);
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
        await this.openWorkspaceFile(msg.repoRoot, msg.relPath, msg.line ?? 1, msg.column ?? 1);
        break;
      }

      case "open-abs-file": {
        await this.openAbsoluteWorkspaceFile(msg.absPath, msg.line ?? 1, msg.column ?? 1);
        break;
      }

      case "open-route": {
        if (msg.path.startsWith("/")) {
          await this.open(msg.path, msg.title);
        }
        break;
      }

      case "route-changed": {
        if (msg.path.startsWith("/")) {
          const prevReviewId = this.panelReviewIds.get(panel) ?? null;
          const nextReviewId = msg.reviewId ?? null;
          this.panelRoutes.set(panel, msg.path);
          this.panelReviewIds.set(panel, nextReviewId);
          const nextKey = nextReviewId ? `review:${nextReviewId}` : "start";
          if (msg.title?.trim() || prevReviewId !== nextReviewId) {
            panel.title = formatCockpitTabTitle(nextKey, msg.title);
          }
          this.persistOpenTabs();
          this.openReviewsEmitter.fire();
          if (this.activePanel === panel) {
            this.renderNoteMarkers();
          }
        }
        break;
      }

      case "clipboard-write": {
        try {
          await vscode.env.clipboard.writeText(msg.text);
          await this.post(panel, { type: "clipboard-response", id: msg.id, ok: true });
        } catch (err) {
          await this.post(panel, {
            type: "clipboard-response",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "clipboard-read": {
        try {
          const text = await vscode.env.clipboard.readText();
          await this.post(panel, { type: "clipboard-response", id: msg.id, ok: true, text });
        } catch (err) {
          await this.post(panel, {
            type: "clipboard-response",
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "ide-intel-request": {
        void this.handleIntelRequest(panel, msg);
        break;
      }

      case "code-action": {
        await this.invokeCodeAction(msg);
        break;
      }

      case "open-external-url": {
        if (/^https?:\/\//i.test(msg.url)) {
          try {
            await vscode.env.openExternal(vscode.Uri.parse(msg.url, true));
          } catch (err) {
            this.output.appendLine(`[open-external-url] failed: ${String(err)}`);
          }
        }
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
        if (this.getActiveReviewId() === msg.reviewId) {
          this.renderNoteMarkers();
        }
        break;
      }
    }
  }

  /** Posts to a webview, ignoring panels that were disposed (avoids "Webview is disposed" rejections). */
  private async post(panel: vscode.WebviewPanel, message: unknown): Promise<void> {
    if (this.disposedPanels.has(panel)) return;
    try {
      await panel.webview.postMessage(message);
    } catch {
      // Panel was disposed between the check and the post.
    }
  }

  private releaseStream(
    streams: Map<string, AbortController>,
    id: string,
    controller: AbortController
  ): void {
    if (streams.get(id) === controller) streams.delete(id);
  }

  private activatePanel(key: string | null, panel: vscode.WebviewPanel | null = null): void {
    this.activePanelKey = key;
    this.activePanel = panel ?? (key ? this.panels.get(key) ?? null : null);
    this.renderNoteMarkers();
  }

  private getActiveReviewId(): string | null {
    if (this.activePanel && this.panelReviewIds.has(this.activePanel)) {
      return this.panelReviewIds.get(this.activePanel) ?? null;
    }
    return this.activePanelKey?.startsWith("review:")
      ? this.activePanelKey.slice("review:".length)
      : null;
  }

  private persistOpenTabs(): void {
    if (!this.workspaceState) return;
    const routes = [...new Set([...this.panelRoutes.values()])];
    void this.workspaceState.update("revbook.openTabs", routes);
  }

  private renderNoteMarkers(): void {
    const activeReviewId = this.getActiveReviewId();
    const markers = activeReviewId ? this.noteMarkersByReviewId.get(activeReviewId) ?? [] : [];
    for (const editor of vscode.window.visibleTextEditors) {
      const decorations: vscode.DecorationOptions[] = [];
      for (const marker of markers) {
        const absPath = resolveExistingRepoPath(
          marker.repoRoot,
          marker.relPath,
          this.server.getAllowedRepoRoots()
        );
        if (!absPath || editor.document.uri.scheme !== "file") continue;
        const samePath =
          process.platform === "win32"
            ? editor.document.uri.fsPath.toLowerCase() === absPath.toLowerCase()
            : editor.document.uri.fsPath === absPath;
        if (!samePath) continue;
        if (editor.document.lineCount === 0) continue;
        const line = Math.max(0, Math.min(marker.lineStart - 1, editor.document.lineCount - 1));
        const message = new vscode.MarkdownString();
        message.appendMarkdown(marker.changed ? "**RevBook note — code changed**\n\n" : "**RevBook review note**\n\n");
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
        message.appendMarkdown(`\n\n[Open note in RevBook](command:revbook.openNote?${args})`);
        message.isTrusted = { enabledCommands: ["revbook.openNote"] };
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
    line: number,
    column = 1
  ): Promise<void> {
    const absPath = resolveExistingRepoPath(repoRoot, relPath, this.server.getAllowedRepoRoots());
    if (!absPath) {
      void vscode.window.showErrorMessage(`Refusing to open path outside repository: ${relPath}`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const targetLine = Math.max(0, line - 1);
      const targetCol = Math.max(0, column - 1);
      const pos = new vscode.Position(targetLine, targetCol);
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

  private async openAbsoluteWorkspaceFile(
    absPath: string,
    line: number,
    column = 1
  ): Promise<void> {
    if (!absPath || absPath.includes("\0")) return;
    const resolved = path.resolve(absPath);
    const inWorkspace = (vscode.workspace.workspaceFolders ?? []).some((folder) =>
      isWithinDirectory(path.resolve(folder.uri.fsPath), resolved)
    );
    if (!inWorkspace && !this.isLspAllowedPath(resolved)) {
      this.output.appendLine(`[open-abs-file] refusing path outside workspace: ${resolved}`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
      const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        selection: new vscode.Range(pos, pos),
        preserveFocus: false,
      });
    } catch (err) {
      this.output.appendLine(`[open-abs-file] failed for ${resolved}: ${String(err)}`);
    }
  }

  /** Forwards a native editor context-menu action to the active (or first open) review tab. */
  async dispatchNativeEditorAction(action: {
    action: "explain" | "note" | "walkthrough";
    absPath: string;
    startLine: number;
    endLine: number;
    selectedText: string;
  }): Promise<boolean> {
    const panel =
      this.activePanel && this.panelReviewIds.get(this.activePanel)
        ? this.activePanel
        : [...this.panelReviewIds.entries()].find(([, rid]) => Boolean(rid))?.[0] ??
          (() => {
            const reviewKey = [...this.panels.keys()].find((k) => k.startsWith("review:"));
            return reviewKey ? this.panels.get(reviewKey) : undefined;
          })();
    if (!panel) return false;
    panel.reveal(undefined, true);
    await this.post(panel, { type: "native-editor-action", ...action });
    return true;
  }

  hasOpenReview(): boolean {
    return (
      [...this.panelReviewIds.values()].some((rid) => Boolean(rid)) ||
      [...this.panels.keys()].some((k) => k.startsWith("review:"))
    );
  }

  private allowLspPath(absPath: string): void {
    const now = Date.now();
    for (const [key, expiry] of this.lspPathAllowlist) {
      if (expiry <= now) this.lspPathAllowlist.delete(key);
    }
    if (this.lspPathAllowlist.size >= 500) {
      const oldest = this.lspPathAllowlist.keys().next().value;
      if (oldest !== undefined) this.lspPathAllowlist.delete(oldest);
    }
    this.lspPathAllowlist.set(path.resolve(absPath), now + 10 * 60_000);
  }

  private isLspAllowedPath(absPath: string): boolean {
    const expiry = this.lspPathAllowlist.get(path.resolve(absPath));
    return expiry !== undefined && expiry > Date.now();
  }

  private scheduleDiagnosticsPush(uris: readonly vscode.Uri[]): void {
    if (this.watchedDiagnosticFiles.size === 0) return;
    for (const uri of uris) {
      if (uri.scheme !== "file") continue;
      const key = normalizeDiagPathKey(uri.fsPath);
      let hasWatcher = false;
      for (const panelMap of this.watchedDiagnosticFiles.values()) {
        if (panelMap.has(key)) {
          hasWatcher = true;
          break;
        }
      }
      if (!hasWatcher) continue;
      const prev = this.pendingDiagTimers.get(key);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.pendingDiagTimers.delete(key);
        const diagnostics = mapVsCodeDiagnostics(vscode.languages.getDiagnostics(uri));
        for (const [panel, panelMap] of this.watchedDiagnosticFiles.entries()) {
          const entry = panelMap.get(key);
          if (!entry) continue;
          void this.post(panel, {
            type: "ide-diagnostics-changed",
            repoRoot: entry.repoRoot,
            relPath: entry.relPath,
            diagnostics,
          });
        }
      }, 150);
      this.pendingDiagTimers.set(key, timer);
    }
  }

  private watchDiagnosticFile(
    panel: vscode.WebviewPanel,
    absPath: string,
    repoRoot: string,
    relPath: string
  ): void {
    let panelMap = this.watchedDiagnosticFiles.get(panel);
    if (!panelMap) {
      panelMap = new Map();
      this.watchedDiagnosticFiles.set(panel, panelMap);
    }
    const key = normalizeDiagPathKey(absPath);
    if (!panelMap.has(key) && panelMap.size >= 120) {
      const oldest = panelMap.keys().next().value;
      if (oldest !== undefined) panelMap.delete(oldest);
    }
    panelMap.set(key, { repoRoot, relPath });
  }

  private async handleIntelRequest(
    panel: vscode.WebviewPanel,
    msg: Extract<WebviewInboundMessage, { type: "ide-intel-request" }>
  ): Promise<void> {
    const params = msg.params ?? {};
    const str = (k: string): string => (typeof params[k] === "string" ? (params[k] as string) : "");
    const num = (k: string): number => (typeof params[k] === "number" ? (params[k] as number) : 1);
    const reply = (ok: boolean, payload?: unknown, error?: string) => {
      void this.post(panel, {
        type: "ide-intel-response",
        id: msg.id,
        ok,
        ...(ok ? { payload } : { error }),
      });
    };

    try {
      if (msg.method === "capabilities") {
        reply(true, {
          ide: "vscode",
          hover: true,
          definition: true,
          folding: true,
          diagnostics: true,
          references: true,
          nativeDiffEmbed: false,
        });
        return;
      }

      const repoRoot = str("repoRoot");
      const relPath = str("relPath");
      const absPath = resolveExistingRepoPath(repoRoot, relPath, this.server.getAllowedRepoRoots());
      if (!absPath) {
        reply(false, undefined, `Refusing path outside repository: ${relPath}`);
        return;
      }
      const uri = vscode.Uri.file(absPath);

      if (msg.method === "diagnostics") {
        this.watchDiagnosticFile(panel, absPath, repoRoot, relPath);
        let raw = vscode.languages.getDiagnostics(uri);
        if (raw.length === 0) {
          try {
            await vscode.workspace.openTextDocument(uri);
            raw = vscode.languages.getDiagnostics(uri);
          } catch {
            // Unreadable or binary files stay empty without failing the request.
          }
        }
        reply(true, { diagnostics: mapVsCodeDiagnostics(raw) });
        return;
      }

      if (msg.method === "folding") {
        const ranges =
          (await vscode.commands.executeCommand<vscode.FoldingRange[]>(
            "vscode.executeFoldingRangeProvider",
            uri
          )) ?? [];
        const foldDoc = await vscode.workspace.openTextDocument(uri);
        const symbolsByStartLine = await collectSymbolKinds(uri);
        const mapped = ranges
          .filter((r) => r.end > r.start)
          .map((r) => {
            const header = r.start < foldDoc.lineCount ? foldDoc.lineAt(r.start).text.trim() : "";
            const symbol = symbolsByStartLine.get(r.start);
            let kind: string;
            let label: string | null = null;
            if (r.kind === vscode.FoldingRangeKind.Imports) kind = "imports";
            else if (r.kind === vscode.FoldingRangeKind.Comment) kind = "comment";
            else if (r.kind === vscode.FoldingRangeKind.Region) kind = "region";
            else if (symbol) {
              kind = symbol.kind;
              label = symbol.name;
            } else if (CONTROL_FLOW_RE.test(header)) {
              kind = "control";
              label = header.slice(0, 120);
            } else kind = "block";
            return { start_line: r.start + 1, end_line: r.end + 1, kind, label };
          });
        reply(true, { ranges: mapped, source: "ide" });
        return;
      }

      const doc = await vscode.workspace.openTextDocument(uri);
      const lineIdx = Math.max(0, Math.min(num("line") - 1, Math.max(0, doc.lineCount - 1)));
      const colIdx = Math.max(0, num("column") - 1);
      const pos = new vscode.Position(lineIdx, colIdx);

      if (msg.method === "hoverLink") {
        // Doc-link navigation inside hover popups is a JetBrains-only concept; fail fast instead of timing out.
        reply(false, undefined, "hoverLink is not supported in VS Code");
        return;
      }

      if (msg.method === "hover") {
        const hovers =
          (await vscode.commands.executeCommand<vscode.Hover[]>(
            "vscode.executeHoverProvider",
            uri,
            pos
          )) ?? [];
        const parts: string[] = [];
        for (const h of hovers) {
          for (const c of h.contents) {
            if (typeof c === "string") parts.push(c);
            else if (typeof c === "object" && c !== null && "value" in c) {
              const lang = "language" in c && typeof c.language === "string" ? c.language : "";
              parts.push(lang ? `\`\`\`${lang}\n${c.value}\n\`\`\`` : c.value);
            }
          }
        }
        const docsMarkdown = parts.join("\n\n").trim() || null;
        const wordRange = doc.getWordRangeAtPosition(pos);
        const externalUrls = extractHttpUrls(docsMarkdown ?? "");
        let sourceTarget: {
          repoRelPath: string | null;
          absPath: string;
          line: number;
          column: number;
        } | null = null;
        try {
          const defs =
            (await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
              "vscode.executeDefinitionProvider",
              uri,
              pos
            )) ?? [];
          const first = defs[0];
          if (first) {
            const targetUri = "targetUri" in first ? first.targetUri : first.uri;
            const sel = locationSelection(first);
            if (targetUri.scheme === "file") {
              const targetAbs = path.resolve(targetUri.fsPath);
              if (!isWithinDirectory(path.resolve(repoRoot), targetAbs)) this.allowLspPath(targetAbs);
              sourceTarget = {
                repoRelPath: isWithinDirectory(path.resolve(repoRoot), targetAbs)
                  ? path.relative(path.resolve(repoRoot), targetAbs)
                  : null,
                absPath: targetAbs,
                line: sel.start.line + 1,
                column: sel.start.character + 1,
              };
            }
          }
        } catch {
          sourceTarget = null;
        }
        const symbolKind = classifyHoverSymbolKind(docsMarkdown);
        const hasDefinition = Boolean(sourceTarget);
        const isAtDefinition = Boolean(
          sourceTarget &&
            normalizeDiagPathKey(sourceTarget.absPath) === normalizeDiagPathKey(uri.fsPath) &&
            Math.abs(sourceTarget.line - (lineIdx + 1)) <= 1
        );
        reply(true, {
          docsMarkdown,
          symbolName: wordRange ? doc.getText(wordRange) : null,
          symbolKind,
          isAtDefinition,
          hasDefinition,
          externalUrls,
          sourceTarget,
        });
        return;
      }

      if (msg.method === "definition") {
        const defs =
          (await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
            "vscode.executeDefinitionProvider",
            uri,
            pos
          )) ?? [];
        const rootNorm = path.resolve(repoRoot);
        const targets = [];
        const seen = new Set<string>();
        for (const d of defs) {
          if (targets.length >= 10) break;
          const targetUri = "targetUri" in d ? d.targetUri : d.uri;
          const selection = locationSelection(d);
          const fullRange = "targetRange" in d && d.targetRange ? d.targetRange : selection;
          const targetAbs = path.resolve(targetUri.fsPath);
          const key = `${targetAbs}:${selection.start.line}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const inRepo = isWithinDirectory(rootNorm, targetAbs);
          if (!inRepo && targetUri.scheme === "file") this.allowLspPath(targetAbs);
          const repoRelPath = inRepo ? path.relative(rootNorm, targetAbs) : null;
          let previewLines: string[] = [];
          let previewTruncated = false;
          let symbolName: string | null = null;
          const startIdx = Math.max(0, Math.min(fullRange.start.line, selection.start.line));
          try {
            const targetDoc = await vscode.workspace.openTextDocument(targetUri);
            const word = targetDoc.getWordRangeAtPosition(selection.start);
            symbolName = word ? targetDoc.getText(word) : null;
            const scanLimit = Math.min(targetDoc.lineCount - 1, startIdx + 400);
            const scanLines: string[] = [];
            for (let i = startIdx; i <= scanLimit; i++) {
              scanLines.push(targetDoc.lineAt(i).text);
            }
            const relExpandedEnd = expandDeclarationEndLine(
              scanLines,
              0,
              Math.max(0, Math.min(scanLines.length - 1, fullRange.end.line - startIdx))
            );
            const expandedEndIdx = startIdx + relExpandedEnd;
            const rawEndIdx = Math.min(
              targetDoc.lineCount - 1,
              Math.max(expandedEndIdx, startIdx + 14)
            );
            const maxEndIdx = Math.min(targetDoc.lineCount - 1, startIdx + 249);
            const endIdx = Math.min(rawEndIdx, maxEndIdx);
            previewTruncated = rawEndIdx > maxEndIdx;
            for (let i = startIdx; i <= endIdx; i++) {
              previewLines.push(targetDoc.lineAt(i).text);
            }
          } catch {
            previewLines = [];
          }
          targets.push({
            repoRelPath,
            absPath: targetAbs,
            line: selection.start.line + 1,
            column: selection.start.character + 1,
            symbolName,
            previewStartLine: startIdx + 1,
            previewLines,
            previewTruncated,
          });
        }
        reply(true, { targets });
        return;
      }

      if (msg.method === "references") {
        const refs =
          (await vscode.commands.executeCommand<vscode.Location[]>(
            "vscode.executeReferenceProvider",
            uri,
            pos
          )) ?? [];
        const wordRange = doc.getWordRangeAtPosition(pos);
        const rootNorm = path.resolve(repoRoot);
        const truncated = refs.length > 60;
        const references = [];
        const seen = new Set<string>();
        for (const r of refs.slice(0, 60)) {
          const refAbs = path.resolve(r.uri.fsPath);
          const key = `${refAbs}:${r.range.start.line}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const refInRepo = isWithinDirectory(rootNorm, refAbs);
          if (!refInRepo && r.uri.scheme === "file") this.allowLspPath(refAbs);
          const repoRelPath = refInRepo ? path.relative(rootNorm, refAbs) : null;
          let snippet = "";
          try {
            const refDoc = await vscode.workspace.openTextDocument(r.uri);
            snippet = refDoc.lineAt(r.range.start.line).text.trim().slice(0, 180);
          } catch {
            snippet = "";
          }
          references.push({
            repoRelPath,
            absPath: refAbs,
            line: r.range.start.line + 1,
            column: r.range.start.character + 1,
            snippet,
          });
        }
        reply(true, {
          symbol: wordRange ? doc.getText(wordRange) : "",
          references,
          truncated,
        });
        return;
      }

      reply(false, undefined, `Unsupported IDE intelligence method: ${String(msg.method)}`);
    } catch (err) {
      reply(false, undefined, err instanceof Error ? err.message : String(err));
    }
  }

  private async invokeCodeAction(msg: Extract<WebviewInboundMessage, { type: "code-action" }>) {
    const absPath = resolveExistingRepoPath(
      msg.repoRoot,
      msg.relPath,
      this.server.getAllowedRepoRoots()
    );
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
    const absPath = resolveExistingRepoPath(repoRoot, relPath, this.server.getAllowedRepoRoots());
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
    this.openReviewsEmitter.dispose();
    this.visibleEditorsSub.dispose();
    this.diagnosticsSub.dispose();
    for (const timer of this.pendingDiagTimers.values()) clearTimeout(timer);
    this.pendingDiagTimers.clear();
    this.watchedDiagnosticFiles.clear();
    this.noteDecoration.dispose();
    for (const panel of this.panels.values()) panel.dispose();
    this.panels.clear();
    this.readyPanels.clear();
    this.pendingContext.clear();
    this.pendingContextForks.clear();
    this.pendingNoteFocus.clear();
    this.openingPanels.clear();
    this.noteMarkersByReviewId.clear();
    this.panelRoutes.clear();
    this.panelReviewIds.clear();
    this.activePanel = null;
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

function isWithinDirectory(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realPathForContainment(target: string): string {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

const RENAME_CACHE_TTL_MS = 30_000;
const renameMapCache = new Map<string, { ts: number; map: Map<string, string> }>();

function parseGitRenameMap(output: string): Map<string, string> {
  const pairs: Array<[string, string]> = [];
  for (const raw of output.split(/\r?\n/)) {
    const parts = raw.split("\t");
    if (parts.length < 3 || !parts[0].startsWith("R")) continue;
    const oldNorm = parts[1].trim().replace(/\\/g, "/");
    const newNorm = parts[2].trim().replace(/\\/g, "/");
    if (oldNorm && newNorm && oldNorm !== newNorm) {
      pairs.push([oldNorm, newNorm]);
    }
  }
  const map = new Map<string, string>();
  for (let i = pairs.length - 1; i >= 0; i--) {
    map.set(pairs[i][0], pairs[i][1]);
  }
  return map;
}

export function parseGitRenameChain(output: string, startRel: string): string | null {
  const start = startRel.replace(/\\/g, "/");
  const map = parseGitRenameMap(output);
  let cur = start;
  const seen = new Set<string>([cur]);
  for (let i = 0; i < 16; i++) {
    const next = map.get(cur);
    if (!next || seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  return cur !== start ? cur : null;
}

function getCachedRenameMap(root: string): Map<string, string> {
  const now = Date.now();
  const cached = renameMapCache.get(root);
  if (cached && now - cached.ts < RENAME_CACHE_TTL_MS) {
    return cached.map;
  }
  let map = new Map<string, string>();
  try {
    const out = execFileSync(
      "git",
      ["-c", "core.quotePath=false", "log", "-n", "100", "-M", "--diff-filter=R", "--name-status", "--format="],
      { cwd: root, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }
    );
    map = parseGitRenameMap(out);
  } catch {
    map = new Map<string, string>();
  }
  renameMapCache.set(root, { ts: now, map });
  return map;
}

/**
 * Resolves `relPath` inside `repoRoot` and, when reviewing a historical commit whose file was
 * later renamed on disk, follows git's rename chain while still enforcing containment checks.
 */
export function resolveExistingRepoPath(
  repoRoot: string,
  relPath: string,
  allowedRoots?: readonly string[]
): string | null {
  const absPath = resolveRepoPath(repoRoot, relPath, allowedRoots);
  if (!absPath) return null;
  if (fs.existsSync(absPath)) return absPath;
  const root = path.resolve(repoRoot);
  const map = getCachedRenameMap(root);
  const start = relPath.replace(/\\/g, "/");
  let cur = start;
  const seen = new Set<string>([cur]);
  for (let i = 0; i < 16; i++) {
    const next = map.get(cur);
    if (!next || seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  if (cur !== start) {
    const mapped = resolveRepoPath(repoRoot, cur, allowedRoots);
    if (mapped && fs.existsSync(mapped)) return mapped;
  }
  return absPath;
}

/**
 * Resolves `relPath` inside `repoRoot`, rejecting path traversal, symlink escapes,
 * and (when `allowedRoots` is provided) any `repoRoot` outside the trusted roots.
 */
export function resolveRepoPath(
  repoRoot: string,
  relPath: string,
  allowedRoots?: readonly string[]
): string | null {
  if (!repoRoot || !relPath || repoRoot.includes("\0") || relPath.includes("\0")) return null;
  if (path.isAbsolute(relPath)) return null;
  const root = path.resolve(repoRoot);
  const realRoot = realPathForContainment(root);
  if (allowedRoots !== undefined) {
    if (allowedRoots.length === 0) return null;
    const allowed = allowedRoots.some((candidate) => {
      if (!candidate || candidate.includes("\0")) return false;
      return isWithinDirectory(realPathForContainment(path.resolve(candidate)), realRoot);
    });
    if (!allowed) return null;
  }
  const resolved = path.resolve(root, relPath);
  if (!isWithinDirectory(root, resolved)) return null;
  const realTarget = realPathForContainment(resolved);
  if (!isWithinDirectory(realRoot, realTarget)) return null;
  return resolved;
}

function normalizeDiagPathKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function classifyHoverSymbolKind(
  docsMarkdown: string | null | undefined
):
  | "function"
  | "method"
  | "struct"
  | "class"
  | "interface"
  | "trait"
  | "enum"
  | "type"
  | "field"
  | "variable"
  | "constant"
  | "module"
  | "macro"
  | null {
  if (!docsMarkdown) return null;
  const sig = docsMarkdown.slice(0, 400);
  if (/\(method\)|\bmethod\b/i.test(sig)) return "method";
  if (/\(function\)|\b(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|function|func|def|fun)\s+\w+/i.test(sig)) return "function";
  if (/\bmacro_rules!\s|\bmacro\s+\w+|^\s*\w+!\s*\(/m.test(sig)) return "macro";
  if (/\bstruct\s+\w+/i.test(sig)) return "struct";
  if (/\binterface\s+\w+/i.test(sig)) return "interface";
  if (/\btrait\s+\w+/i.test(sig)) return "trait";
  if (/\benum\s+\w+/i.test(sig)) return "enum";
  if (/\bclass\s+\w+/i.test(sig)) return "class";
  if (/\btype\s+\w+/i.test(sig)) return "type";
  if (/\bconst\s+\w+|\bstatic\s+\w+/i.test(sig)) return "constant";
  if (/\(property\)|\bfield\b/i.test(sig)) return "field";
  if (/\b(mod|module|namespace|package)\s+\w+/i.test(sig)) return "module";
  if (/\(parameter\)|\(local\s+var\)|\b(let|var)\s+\w+/i.test(sig)) return "variable";
  return null;
}

export function mapVsCodeDiagnostics(
  diags: readonly vscode.Diagnostic[]
): Array<{
  line: number;
  startCol: number;
  endCol: number;
  severity: "error" | "warning" | "info";
  message: string;
  source: string | null;
  tags?: Array<"unnecessary" | "deprecated">;
}> {
  const errorKind = vscode.DiagnosticSeverity?.Error ?? 0;
  const warningKind = vscode.DiagnosticSeverity?.Warning ?? 1;
  const unnecessaryTag = vscode.DiagnosticTag?.Unnecessary ?? 1;
  const deprecatedTag = vscode.DiagnosticTag?.Deprecated ?? 2;
  return diags.slice(0, 200).map((d) => {
    const tags: Array<"unnecessary" | "deprecated"> = [];
    if (Array.isArray(d.tags)) {
      if (d.tags.includes(unnecessaryTag)) tags.push("unnecessary");
      if (d.tags.includes(deprecatedTag)) tags.push("deprecated");
    }
    return {
      line: d.range.start.line + 1,
      startCol: d.range.start.character + 1,
      endCol:
        d.range.end.line === d.range.start.line
          ? d.range.end.character + 1
          : d.range.start.character + 1,
      severity:
        d.severity === errorKind
          ? "error"
          : d.severity === warningKind
          ? "warning"
          : "info",
      message: d.message,
      source: d.source ?? null,
      ...(tags.length > 0 ? { tags } : {}),
    };
  });
}

const DECL_KEYWORD_RE =
  /\b(struct|enum|trait|impl|fn|class|interface|object|type|mod|const|static|def|fun|func|record|union|macro_rules)\b/;

/** Expands a declaration preview end line (0-based) across attributes, doc comments, and balanced braces. */
export function expandDeclarationEndLine(
  lines: readonly string[],
  startIdx: number,
  currentEndIdx: number,
  maxScanLines = 400
): number {
  if (lines.length === 0) return Math.max(0, startIdx);
  const safeStart = Math.max(0, Math.min(startIdx, lines.length - 1));
  const bestEnd = Math.max(safeStart, Math.min(currentEndIdx, lines.length - 1));
  const lastIdx = Math.min(lines.length - 1, safeStart + maxScanLines - 1);

  let inBlockComment = false;
  let inString = false;
  let escaped = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let sawBodyOpen = false;
  let sawDeclHeader = false;

  for (let idx = safeStart; idx <= lastIdx; idx++) {
    const raw = lines[idx];
    if (!inBlockComment && !inString && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = raw.trim();
      const isAttrOrComment =
        trimmed === "" ||
        trimmed.startsWith("#[") ||
        trimmed.startsWith("#![") ||
        trimmed.startsWith("@") ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*") ||
        trimmed.startsWith("*");
      if (!isAttrOrComment && DECL_KEYWORD_RE.test(trimmed)) {
        sawDeclHeader = true;
      }
    }
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = i + 1 < raw.length ? raw[i + 1] : "\0";
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inString = true;
        escaped = false;
        continue;
      }
      if (ch === "(") parenDepth++;
      else if (ch === ")" && parenDepth > 0) parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]" && bracketDepth > 0) bracketDepth--;
      else if (ch === "{") {
        braceDepth++;
        if (parenDepth === 0 && bracketDepth === 0) sawBodyOpen = true;
      } else if (ch === "}") {
        if (braceDepth > 0) braceDepth--;
        if (sawBodyOpen && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          return Math.max(bestEnd, idx);
        }
      } else if (
        ch === ";" &&
        sawDeclHeader &&
        !sawBodyOpen &&
        braceDepth === 0 &&
        parenDepth === 0 &&
        bracketDepth === 0
      ) {
        return Math.max(bestEnd, idx);
      }
    }
  }

  return sawBodyOpen ? Math.max(bestEnd, lastIdx) : bestEnd;
}

export function formatCockpitTabTitle(key: string, title?: string | null): string {
  if (key === "start") return "RevBook: Start";
  const trimmed = title?.trim() ?? "";
  if (trimmed) {
    const clipped = trimmed.length > 36 ? `${trimmed.slice(0, 35)}…` : trimmed;
    return `RevBook: ${clipped}`;
  }
  return `RevBook: ${key.slice("review:".length).slice(0, 8)}`;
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

const CONTROL_FLOW_RE = /^(\}\s*)?(if|else|for|while|loop|match|switch|try|catch|finally|do|when|foreach)\b/;

function locationSelection(loc: vscode.Location | vscode.LocationLink): vscode.Range {
  if ("targetSelectionRange" in loc && loc.targetSelectionRange) return loc.targetSelectionRange;
  if ("targetRange" in loc) return loc.targetRange;
  return loc.range;
}

/** Extracts unique http(s) links (markdown or bare) from hover text. */
export function extractHttpUrls(markdown: string): string[] {
  const urls = new Set<string>();
  for (const m of markdown.matchAll(/https?:\/\/[^\s)<>"'\]]+/g)) {
    urls.add(m[0].replace(/[.,;:]+$/, ""));
    if (urls.size >= 8) break;
  }
  return [...urls];
}

/** Maps start line (0-based) -> symbol kind bucket and name from the document symbol provider. */
async function collectSymbolKinds(
  uri: vscode.Uri
): Promise<Map<number, { kind: "function" | "class"; name: string }>> {
  const out = new Map<number, { kind: "function" | "class"; name: string }>();
  let symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation> = [];
  try {
    symbols =
      (await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation>>(
        "vscode.executeDocumentSymbolProvider",
        uri
      )) ?? [];
  } catch {
    return out;
  }
  const bucket = (k: vscode.SymbolKind): "function" | "class" | null => {
    switch (k) {
      case vscode.SymbolKind.Function:
      case vscode.SymbolKind.Method:
      case vscode.SymbolKind.Constructor:
        return "function";
      case vscode.SymbolKind.Class:
      case vscode.SymbolKind.Struct:
      case vscode.SymbolKind.Interface:
      case vscode.SymbolKind.Enum:
      case vscode.SymbolKind.Module:
      case vscode.SymbolKind.Namespace:
        return "class";
      default:
        return null;
    }
  };
  const visit = (items: Array<vscode.DocumentSymbol | vscode.SymbolInformation>): void => {
    for (const item of items) {
      const kind = bucket(item.kind);
      const range = "range" in item ? item.range : item.location.range;
      if (kind && !out.has(range.start.line)) out.set(range.start.line, { kind, name: item.name });
      if ("children" in item && item.children.length > 0) visit(item.children);
    }
  };
  visit(symbols);
  return out;
}

const INTEL_METHODS = new Set([
  "capabilities",
  "folding",
  "hover",
  "hoverLink",
  "definition",
  "diagnostics",
  "references",
]);

/** Structurally validates an untrusted webview message; returns null if malformed. */
export function parseInboundMessage(raw: unknown): WebviewInboundMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const str = (k: string): boolean => typeof m[k] === "string";
  const optNum = (k: string): boolean => m[k] === undefined || typeof m[k] === "number";
  const optStr = (k: string): boolean => m[k] === undefined || m[k] === null || typeof m[k] === "string";
  const ok = (): WebviewInboundMessage => raw as WebviewInboundMessage;
  switch (m.type) {
    case "webview-ready":
      return ok();
    case "api-request":
      return str("id") && str("url") && optStr("method") && optStr("body") ? ok() : null;
    case "sse-get-start":
      return str("id") && str("url") ? ok() : null;
    case "sse-post-start":
      return str("id") && str("url") && optStr("body") ? ok() : null;
    case "sse-abort":
      return str("id") ? ok() : null;
    case "open-file":
      return str("repoRoot") && str("relPath") && optNum("line") && optNum("column") ? ok() : null;
    case "open-abs-file":
      return str("absPath") && optNum("line") && optNum("column") ? ok() : null;
    case "open-route":
      return str("path") && optStr("title") ? ok() : null;
    case "route-changed":
      return str("path") && (m.reviewId === null || str("reviewId")) && optStr("title") ? ok() : null;
    case "clipboard-write":
      return str("id") && str("text") ? ok() : null;
    case "clipboard-read":
      return str("id") ? ok() : null;
    case "ide-intel-request":
      return str("id") &&
        typeof m.method === "string" &&
        INTEL_METHODS.has(m.method) &&
        (m.params === undefined || (typeof m.params === "object" && m.params !== null))
        ? ok()
        : null;
    case "code-action":
      return str("repoRoot") &&
        str("relPath") &&
        typeof m.line === "number" &&
        (m.action === "hover" || m.action === "definition") &&
        optStr("symbolName")
        ? ok()
        : null;
    case "open-external-url":
      return str("url") ? ok() : null;
    case "open-native-diff":
      return str("repoRoot") && str("relPath") ? ok() : null;
    case "review-progress":
      return typeof m.reviewed === "number" && typeof m.total === "number" && str("reviewId") ? ok() : null;
    case "review-notes":
      return str("reviewId") && Array.isArray(m.markers) ? ok() : null;
    default:
      return null;
  }
}
