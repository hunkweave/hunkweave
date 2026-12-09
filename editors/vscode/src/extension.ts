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

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Hunkweave");
  const extVersion = (context.extension.packageJSON as { version?: string } | undefined)?.version;
  const server = new HunkweaveServerManager(context.extensionPath, output, extVersion);
  const statusBar = new HunkweaveStatusBar();

  const actionsProvider = new ActionsTreeProvider();
  const reviewsProvider = new ReviewsTreeProvider(server);
  const serverProvider = new ServerTreeProvider(server);

  const cockpit = new CockpitPanelManager(
    context.extensionUri,
    server,
    statusBar,
    output,
    () => reviewsProvider.refresh()
  );

  server.onDidChangeStatus((state) => {
    if (state.status === "running") {
      reviewsProvider.refresh();
    }
  });

  context.subscriptions.push(
    output,
    server,
    statusBar,
    cockpit,
    vscode.window.registerTreeDataProvider("hunkweave.actions", actionsProvider),
    vscode.window.registerTreeDataProvider("hunkweave.reviews", reviewsProvider),
    vscode.window.registerTreeDataProvider("hunkweave.server", serverProvider),
    vscode.commands.registerCommand("hunkweave.openStart", async () => {
      await runWithErrorBanner(() => cockpit.open("/"));
    }),
    vscode.commands.registerCommand("hunkweave.openReview", async (reviewId?: string) => {
      if (!reviewId) {
        await runWithErrorBanner(() => cockpit.open("/"));
        return;
      }
      await runWithErrorBanner(() =>
        cockpit.open(`/r/${encodeURIComponent(reviewId)}`)
      );
    }),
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

        const upgradeResult = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Upgrading Hunkweave CLI to v${checkResult.latest_version}...`,
            cancellable: false,
          },
          () => server.upgradeCli()
        );

        await server.restart();
        reviewsProvider.refresh();
        serverProvider.refresh();
        void vscode.window.showInformationMessage(
          `${upgradeResult.message} Sidecar server restarted.`
        );
      });
    }),
    vscode.commands.registerCommand("hunkweave.showLogs", () => {
      output.show(true);
    })
  );
}

export function deactivate(): void {
  // Subscriptions registered on context handle server & panel teardown cleanly.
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
