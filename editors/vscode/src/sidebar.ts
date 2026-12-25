import * as vscode from "vscode";
import type { HunkweaveServerManager } from "./server.js";

interface RecentReviewItem {
  id: string;
  title: string;
  strategy: string;
  reviewed: number | null;
  total: number | null;
  open: boolean;
}

class ActionTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    description: string,
    iconId: string,
    commandId: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.command = { command: commandId, title: label };
  }
}

/** Quick Start sidebar actions for launching reviews inside the IDE. */
export class ActionsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    return [
      new ActionTreeItem(
        "Open Start Screen",
        "Repos, PRs & options",
        "rocket",
        "hunkweave.openStart"
      ),
      new ActionTreeItem(
        "Review Working Tree",
        "Unstaged & untracked",
        "git-compare",
        "hunkweave.reviewWorkingTree"
      ),
      new ActionTreeItem(
        "Review Staged Changes",
        "Index vs HEAD",
        "diff-added",
        "hunkweave.reviewStaged"
      ),
      new ActionTreeItem(
        "Review Branch Range...",
        "e.g. main..HEAD",
        "git-branch",
        "hunkweave.reviewBranchRange"
      ),
      new ActionTreeItem(
        "Review Pull Request...",
        "GitHub PR / GitLab MR",
        "git-pull-request",
        "hunkweave.reviewPr"
      ),
    ];
  }
}

/** Recent and currently open Hunkweave review sessions. */
export class ReviewsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly server: HunkweaveServerManager) {}

  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.emitter.dispose();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(): Promise<vscode.TreeItem[]> {
    const state = this.server.getState();
    if (state.status !== "running") {
      const hint = new vscode.TreeItem(
        state.status === "starting"
          ? "Starting sidecar server..."
          : "Open Cockpit or Start a review to load recent sessions"
      );
      hint.iconPath = new vscode.ThemeIcon("info");
      return [hint];
    }

    try {
      const res = await this.server.apiRequest("/api/recent");
      if (!res.ok) {
        return [new vscode.TreeItem(`Failed to load reviews (HTTP ${res.status})`)];
      }
      const items = JSON.parse(res.bodyText) as RecentReviewItem[];
      if (items.length === 0) {
        const empty = new vscode.TreeItem("No recent reviews yet");
        empty.iconPath = new vscode.ThemeIcon("history");
        return [empty];
      }

      return items.map((item) => {
        const label = item.title || item.id;
        const reviewed = item.reviewed ?? 0;
        const total = item.total ?? 0;
        const treeItem = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        const progress = total > 0 ? `${reviewed}/${total} hunks` : item.strategy;
        treeItem.description = `${progress}${item.open ? " · active" : ""}`;
        treeItem.tooltip = `${label}\nStrategy: ${item.strategy}\n${progress}`;
        treeItem.iconPath = new vscode.ThemeIcon(
          total > 0 && reviewed >= total
            ? "pass-filled"
            : item.open
              ? "play-circle"
              : "book"
        );
        treeItem.command = {
          command: "hunkweave.openReview",
          title: "Open Review",
          arguments: [item.id],
        };
        return treeItem;
      });
    } catch (err) {
      return [
        new vscode.TreeItem(
          `Could not fetch reviews: ${err instanceof Error ? err.message : String(err)}`
        ),
      ];
    }
  }
}

/** Displays sidecar server status, binary source, and diagnostic actions. */
export class ServerTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  private readonly statusSub: vscode.Disposable;

  constructor(private readonly server: HunkweaveServerManager) {
    this.statusSub = server.onDidChangeStatus(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  dispose(): void {
    this.statusSub.dispose();
    this.emitter.dispose();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    const state = this.server.getState();
    const statusItem = new vscode.TreeItem(
      state.status === "running"
        ? `Running · v${state.handshake.server_version}`
        : state.status === "starting"
          ? "Starting sidecar..."
          : "Stopped"
    );
    statusItem.description =
      state.status === "running"
        ? `127.0.0.1:${state.handshake.port} (${state.source})`
        : state.status === "starting"
          ? "Launching headless server"
          : state.error ?? "Starts on first action";
    statusItem.iconPath = new vscode.ThemeIcon(
      state.status === "running"
        ? "circle-filled"
        : state.status === "starting"
          ? "sync~spin"
          : state.error
            ? "error"
            : "circle-outline"
    );

    const restartItem = new ActionTreeItem(
      "Restart Sidecar Server",
      "Reload config & CLI",
      "debug-restart",
      "hunkweave.restartServer"
    );
    const startItem = new ActionTreeItem(
      "Start Sidecar Server",
      "Start Hunkweave after stopping it",
      "play",
      "hunkweave.startServer"
    );
    const stopItem = new ActionTreeItem(
      "Stop Sidecar Server",
      "Keep it stopped until started again",
      "debug-stop",
      "hunkweave.stopServer"
    );
    const upgradeItem = new ActionTreeItem(
      "Check for CLI Updates",
      "Run hunkweave upgrade",
      "cloud-download",
      "hunkweave.upgradeCli"
    );
    const logsItem = new ActionTreeItem(
      "Show Server Logs",
      "Open Output channel",
      "output",
      "hunkweave.showLogs"
    );

    return [statusItem, startItem, stopItem, restartItem, upgradeItem, logsItem];
  }
}
