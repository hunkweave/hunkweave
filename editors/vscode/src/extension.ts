import * as vscode from "vscode";
import { CockpitPanelManager } from "./cockpitPanel.js";
import { HunkweaveServerManager } from "./server.js";
import {
  ActionsTreeProvider,
  ReviewsTreeProvider,
  ServerTreeProvider,
} from "./sidebar.js";
import { HunkweaveStatusBar } from "./statusBar.js";

type QuickScope =
  | { kind: "working_tree" }
  | { kind: "staged" }
  | { kind: "range"; range: string };

interface StartContextResponse {
  defaults: {
    strategy: string;
    provider: string | null;
    model: string | null;
  };
}

interface StartPreviewResponse {
  fingerprint: string;
}

interface RecentReviewContextTarget {
  id: string;
  title: string;
  open: boolean;
}

let activeServer: HunkweaveServerManager | null = null;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Hunkweave");
  const extVersion = (context.extension.packageJSON as { version?: string } | undefined)?.version;
  const server = new HunkweaveServerManager(context.extensionPath, output, extVersion);
  activeServer = server;
  const statusBar = new HunkweaveStatusBar();

  const actionsProvider = new ActionsTreeProvider();
  const reviewsProvider = new ReviewsTreeProvider(server);
  const serverProvider = new ServerTreeProvider(server);

  const cockpit = new CockpitPanelManager(
    context.extensionUri,
    server,
    statusBar,
    output,
    () => reviewsProvider.refresh(),
    context.workspaceState
  );

  const syncReviewOpenContext = (): void => {
    void vscode.commands.executeCommand("setContext", "hunkweave.reviewOpen", cockpit.hasOpenReview());
  };
  cockpit.onDidChangeOpenReviews(syncReviewOpenContext);

  context.subscriptions.push(
    server.onDidChangeStatus(() => {
      reviewsProvider.refresh();
    }),
    reviewsProvider,
    serverProvider,
    output,
    server,
    statusBar,
    cockpit,
    vscode.window.registerWebviewPanelSerializer("hunkweave.cockpit", {
      deserializeWebviewPanel: (panel, state) => cockpit.revivePanel(panel, state),
    }),
    vscode.window.registerTreeDataProvider("hunkweave.actions", actionsProvider),
    vscode.window.registerTreeDataProvider("hunkweave.reviews", reviewsProvider),
    vscode.window.registerTreeDataProvider("hunkweave.server", serverProvider),
    vscode.commands.registerCommand("hunkweave.openStart", async () => {
      await runWithErrorBanner(() => cockpit.open("/"));
    }),
    vscode.commands.registerCommand("hunkweave.addFileContext", async (resource?: vscode.Uri) => {
      await runWithErrorBanner(() => addFileContext(server, cockpit, resource));
    }),
    vscode.commands.registerCommand("hunkweave.addSelectionContext", async () => {
      await runWithErrorBanner(() => addSelectionContext(server, cockpit));
    }),
    vscode.commands.registerCommand("hunkweave.openReview", async (reviewId?: string) => {
      if (!reviewId) {
        await runWithErrorBanner(async () => {
          const response = await server.apiRequest("/api/recent");
          if (!response.ok) {
            await cockpit.open("/");
            return;
          }
          const recent = JSON.parse(response.bodyText) as RecentReviewContextTarget[];
          if (!Array.isArray(recent) || recent.length === 0) {
            await cockpit.open("/");
            return;
          }
          const picked = await vscode.window.showQuickPick(
            [
              {
                label: "$(rocket) Open Start Screen",
                description: "Start a new review",
                reviewId: null as string | null,
              },
              ...recent.map((r) => ({
                label: r.title || r.id,
                description: r.open ? `${r.id} · active` : r.id,
                reviewId: r.id as string | null,
              })),
            ],
            { title: "Hunkweave: Open Review", placeHolder: "Choose a recent review or open Start Screen" }
          );
          if (!picked) return;
          if (!picked.reviewId) {
            await cockpit.open("/");
            return;
          }
          await cockpit.open(`/r/${encodeURIComponent(picked.reviewId)}`);
        });
        return;
      }
      await runWithErrorBanner(() =>
        cockpit.open(`/r/${encodeURIComponent(reviewId)}`)
      );
    }),
    vscode.commands.registerCommand(
      "hunkweave.openNote",
      async (
        reviewId?: string,
        noteId?: string,
        hunkId?: string | null,
        contentHash?: string | null
      ) => {
        if (!reviewId || !noteId) return;
        await runWithErrorBanner(() =>
          cockpit.openNoteInReview(reviewId, noteId, hunkId ?? null, contentHash ?? null)
        );
      }
    ),
    vscode.commands.registerCommand("hunkweave.reviewWorkingTree", async () => {
      await runWithErrorBanner(() =>
        startWorkspaceReview(server, cockpit, reviewsProvider, { kind: "working_tree" })
      );
    }),
    vscode.commands.registerCommand("hunkweave.reviewStaged", async () => {
      await runWithErrorBanner(() =>
        startWorkspaceReview(server, cockpit, reviewsProvider, { kind: "staged" })
      );
    }),
    vscode.commands.registerCommand("hunkweave.reviewBranchRange", async () => {
      const range = await vscode.window.showInputBox({
        title: "Hunkweave: Branch / Commit Range",
        prompt: "Enter a Git range to review across the workspace",
        value: "main..HEAD",
        placeHolder: "main..HEAD",
        validateInput: (val) => (val.trim() ? null : "Range cannot be empty"),
      });
      if (!range) return;
      await runWithErrorBanner(() =>
        startWorkspaceReview(server, cockpit, reviewsProvider, {
          kind: "range",
          range: range.trim(),
        })
      );
    }),
    vscode.commands.registerCommand("hunkweave.reviewPr", async () => {
      const prTarget = await vscode.window.showInputBox({
        title: "Hunkweave: Review Pull Request / Merge Request",
        prompt: "Enter a GitHub PR / GitLab MR URL or PR number (e.g. 42)",
        placeHolder: "https://github.com/org/repo/pull/42 or 42",
        validateInput: (val) => (val.trim() ? null : "PR URL or number is required"),
      });
      if (!prTarget) return;
      await runWithErrorBanner(() =>
        startPrReview(server, cockpit, reviewsProvider, prTarget.trim())
      );
    }),
    vscode.commands.registerCommand("hunkweave.refreshSidebar", () => {
      reviewsProvider.refresh();
      serverProvider.refresh();
    }),
    vscode.commands.registerCommand("hunkweave.restartServer", async () => {
      await runWithErrorBanner(async () => {
        await server.restart();
        reviewsProvider.refresh();
        void vscode.window.showInformationMessage("Hunkweave sidecar server restarted.");
      });
    }),
    vscode.commands.registerCommand("hunkweave.startServer", async () => {
      await runWithErrorBanner(async () => {
        await server.start();
        reviewsProvider.refresh();
        void vscode.window.showInformationMessage("Hunkweave sidecar server started.");
      });
    }),
    vscode.commands.registerCommand("hunkweave.stopServer", async () => {
      await server.stop();
      reviewsProvider.refresh();
      void vscode.window.showInformationMessage("Hunkweave sidecar server stopped.");
    }),
    vscode.commands.registerCommand("hunkweave.upgradeCli", async () => {
      await runWithErrorBanner(async () => {
        const checkResult = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Checking for Hunkweave CLI updates...",
            cancellable: false,
          },
          () => server.checkForCliUpdates()
        );

        if (!checkResult.supported) {
          void vscode.window.showWarningMessage(checkResult.message);
          return;
        }
        if (!checkResult.update_available) {
          void vscode.window.showInformationMessage(checkResult.message);
          return;
        }

        const choice = await vscode.window.showInformationMessage(
          `Hunkweave CLI update available: v${checkResult.current_version} → v${checkResult.latest_version}`,
          "Upgrade Now"
        );
        if (choice !== "Upgrade Now") return;

        const wasRunning = server.getState().status === "running";
        const upgradeResult = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Upgrading Hunkweave CLI to v${checkResult.latest_version}...`,
            cancellable: false,
          },
          async () => {
            // Stop the running sidecar first so Windows does not lock hunkweave.exe during upgrade.
            if (wasRunning) {
              await server.stop();
            }
            try {
              return await server.upgradeCli();
            } finally {
              if (wasRunning) {
                await server.restart();
              }
            }
          }
        );

        reviewsProvider.refresh();
        serverProvider.refresh();
        void vscode.window.showInformationMessage(
          wasRunning
            ? `${upgradeResult.message} Sidecar server restarted.`
            : upgradeResult.message
        );
      });
    }),
    vscode.commands.registerCommand("hunkweave.showLogs", () => {
      output.show(true);
    }),
    vscode.commands.registerCommand("hunkweave.explainSelection", () =>
      dispatchEditorAction(cockpit, "explain")
    ),
    vscode.commands.registerCommand("hunkweave.addReviewNote", () =>
      dispatchEditorAction(cockpit, "note")
    ),
    vscode.commands.registerCommand("hunkweave.walkthroughFile", () =>
      dispatchEditorAction(cockpit, "walkthrough")
    )
  );
}

async function dispatchEditorAction(
  cockpit: CockpitPanelManager,
  action: "explain" | "note" | "walkthrough"
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== "file") {
    void vscode.window.showWarningMessage("Open a file in the editor first.");
    return;
  }
  const doc = editor.document;
  const sel = editor.selection;
  let startLine: number;
  let endLine: number;
  let selectedText: string;
  if (!sel.isEmpty) {
    startLine = sel.start.line + 1;
    endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    selectedText = doc.getText(sel);
  } else {
    const line = Math.min(sel.active.line, Math.max(0, doc.lineCount - 1));
    startLine = line + 1;
    endLine = startLine;
    selectedText = doc.lineCount > 0 ? doc.lineAt(line).text : "";
  }
  const sent = await cockpit.dispatchNativeEditorAction({
    action,
    absPath: doc.uri.fsPath,
    startLine,
    endLine,
    selectedText,
  });
  if (!sent) {
    void vscode.window.showInformationMessage("Open a Hunkweave review tab first.");
  }
}

async function addFileContext(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager,
  resource?: vscode.Uri
): Promise<void> {
  const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
  if (!uri) {
    void vscode.window.showWarningMessage("Open a file before adding it as Hunkweave context.");
    return;
  }
  const source = await vscode.window.showQuickPick(
    [
      { label: "Saved file", description: "Read from disk; excludes unsaved editor changes" },
      { label: "Current buffer", description: "Includes unsaved editor changes" },
    ],
    { title: "Hunkweave: Add File as Context", placeHolder: "Choose which file contents to include" }
  );
  if (!source) return;

  let content: string;
  if (source.label === "Saved file") {
    const bytes = await vscode.workspace.fs.readFile(uri);
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } else {
    const document = await vscode.workspace.openTextDocument(uri);
    content = document.getText();
  }
  if (!content.trim()) {
    void vscode.window.showWarningMessage("The selected file is empty; no context was added.");
    return;
  }
  const name = vscode.workspace.asRelativePath(uri, false) || uri.fsPath;
  await addContextToChosenTarget(server, cockpit, { name: `File: ${name}`, content });
}

async function addSelectionContext(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) {
    void vscode.window.showWarningMessage("Select some code before adding Hunkweave context.");
    return;
  }
  const content = editor.document.getText(editor.selection);
  if (!content.trim()) {
    void vscode.window.showWarningMessage("The selection is empty; no context was added.");
    return;
  }
  const startLine = editor.selection.start.line + 1;
  const endLine = Math.max(startLine, editor.selection.end.line + (editor.selection.end.character > 0 ? 1 : 0));
  const file = vscode.workspace.asRelativePath(editor.document.uri, false) || editor.document.uri.fsPath;
  const name = `${file}:${startLine}-${endLine}`;
  await addContextToChosenTarget(server, cockpit, { name: `Selection: ${name}`, content });
}

async function addContextToChosenTarget(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager,
  item: { name: string; content: string }
): Promise<void> {
  const destination = await vscode.window.showQuickPick(
    [
      { label: "New review", description: "Add to the Start Screen context", targetType: "new" as const },
      { label: "Existing review…", description: "Preview a separate context version", targetType: "existing" as const },
    ],
    { title: "Hunkweave: Choose Context Destination", placeHolder: "Choose where to add this context" }
  );
  if (!destination) return;
  if (destination.targetType === "new") {
    await cockpit.addContextToNewReview(item);
    void vscode.window.showInformationMessage(`Added ${item.name} to the Hunkweave Start Screen context.`);
    return;
  }

  const response = await server.apiRequest("/api/recent");
  if (!response.ok) throw new Error(`Could not load recent Hunkweave reviews (HTTP ${response.status}).`);
  const recent = JSON.parse(response.bodyText) as RecentReviewContextTarget[];
  if (!Array.isArray(recent)) throw new Error("Hunkweave returned an invalid recent review list.");
  const openReviews = recent.filter((review) => review.open);
  if (openReviews.length === 0) {
    void vscode.window.showInformationMessage("There are no open reviews to add context to.");
    return;
  }
  const selected = await vscode.window.showQuickPick(
    openReviews.map((review) => ({
      label: review.title || review.id,
      description: review.id,
      reviewId: review.id,
    })),
    { title: "Hunkweave: Choose Review", placeHolder: "A separate review version will be created" }
  );
  if (!selected) return;
  await cockpit.addContextToReview(selected.reviewId, item);
  void vscode.window.showInformationMessage(
    `Previewing a new context version for ${selected.label}. The existing review will remain unchanged.`
  );
}

export async function deactivate(): Promise<void> {
  // Await the sidecar shutdown so VS Code does not exit with an orphaned child process.
  const server = activeServer;
  activeServer = null;
  await server?.shutdown();
}

async function resolveStartAnalysisDefaults(
  server: HunkweaveServerManager
): Promise<{ strategy: string; provider: string | null; model: string | null }> {
  const configured = vscode.workspace
    .getConfiguration("hunkweave")
    .get<string>("defaultStrategy");

  const ctxRes = await server.apiRequest("/api/start/context");
  if (!ctxRes.ok) {
    return {
      strategy: configured && configured !== "default" ? configured : "digest-ai",
      provider: null,
      model: null,
    };
  }
  const ctx = JSON.parse(ctxRes.bodyText) as StartContextResponse;
  const strategy =
    configured && configured !== "default" ? configured : ctx.defaults.strategy;
  return {
    strategy,
    provider: strategy === "none" ? null : ctx.defaults.provider,
    model: strategy === "none" ? null : ctx.defaults.model,
  };
}

function getWorkspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

async function startReviewWithPreview(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager,
  reviewsProvider: ReviewsTreeProvider,
  repos: Array<{ path: string; scope: unknown }>,
  prs: string[]
): Promise<void> {
  const analysis = await resolveStartAnalysisDefaults(server);
  const previewRes = await server.apiRequest(
    "/api/start/preview",
    "POST",
    JSON.stringify({
      repos,
      prs,
      spec_paths: [],
      exclude_globs: [],
    })
  );
  if (!previewRes.ok) {
    throw new Error(extractServerError(previewRes.bodyText, previewRes.status));
  }
  const preview = JSON.parse(previewRes.bodyText) as StartPreviewResponse;

  const startRes = await server.apiRequest(
    "/api/start",
    "POST",
    JSON.stringify({
      repos,
      prs,
      spec_paths: [],
      intent: null,
      strategy: analysis.strategy,
      provider: analysis.provider,
      model: analysis.model,
      exclude_globs: [],
      group_id: null,
      fingerprint: preview.fingerprint,
    })
  );
  if (!startRes.ok) {
    throw new Error(extractServerError(startRes.bodyText, startRes.status));
  }
  const data = JSON.parse(startRes.bodyText) as { review_id: string };
  reviewsProvider.refresh();
  await cockpit.open(`/r/${encodeURIComponent(data.review_id)}`);
}

async function startWorkspaceReview(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager,
  reviewsProvider: ReviewsTreeProvider,
  scope: QuickScope
): Promise<void> {
  const folders = getWorkspacePaths();
  if (folders.length === 0) {
    void vscode.window.showWarningMessage(
      "No workspace folder is open — opening Hunkweave Start Screen instead."
    );
    await cockpit.open("/");
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "Starting Hunkweave review...",
      cancellable: false,
    },
    async () => {
      const repos = folders.map((folderPath) => ({
        path: folderPath,
        scope:
          scope.kind === "working_tree"
            ? { kind: "uncommitted", part: "all", untracked: true }
            : scope.kind === "staged"
              ? { kind: "uncommitted", part: "staged", untracked: false }
              : { kind: "custom", range: scope.range, include_uncommitted: false },
      }));
      await startReviewWithPreview(server, cockpit, reviewsProvider, repos, []);
    }
  );
}

async function startPrReview(
  server: HunkweaveServerManager,
  cockpit: CockpitPanelManager,
  reviewsProvider: ReviewsTreeProvider,
  prTarget: string
): Promise<void> {
  const folders = getWorkspacePaths();
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Starting review for PR ${prTarget}...`,
      cancellable: false,
    },
    async () => {
      const lookupRes = await server.apiRequest(
        "/api/prs/lookup",
        "POST",
        JSON.stringify({
          pr: prTarget,
          repo_path: folders[0] ?? null,
        })
      );
      if (!lookupRes.ok) {
        throw new Error(extractServerError(lookupRes.bodyText, lookupRes.status));
      }
      const lookup = JSON.parse(lookupRes.bodyText) as { url: string };
      await startReviewWithPreview(server, cockpit, reviewsProvider, [], [lookup.url]);
    }
  );
}

function extractServerError(bodyText: string, status: number): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: string };
    if (parsed.error) return parsed.error;
  } catch {
    // Plain-text fallback below.
  }
  return bodyText.trim() || `HTTP ${status}`;
}

async function runWithErrorBanner(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const action = await vscode.window.showErrorMessage(
      `Hunkweave: ${message}`,
      "Show Logs"
    );
    if (action === "Show Logs") {
      await vscode.commands.executeCommand("hunkweave.showLogs");
    }
  }
}
