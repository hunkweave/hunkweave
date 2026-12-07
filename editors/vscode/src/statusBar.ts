import * as vscode from "vscode";

/** Displays active review hunk progress in the VS Code status bar. */
export class HunkweaveStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      50
    );
    this.item.command = "hunkweave.openStart";
    this.item.tooltip = "Open Hunkweave Review Cockpit";
  }

  updateProgress(reviewed: number, total: number, reviewId?: string): void {
    if (total <= 0) {
      this.item.hide();
      return;
    }
    const icon = reviewed >= total ? "$(pass-filled)" : "$(book)";
    this.item.text = `${icon} Hunkweave: ${reviewed}/${total} hunks`;
    this.item.command = reviewId
      ? {
          command: "hunkweave.openReview",
          title: "Open Review",
          arguments: [reviewId],
        }
      : "hunkweave.openStart";
    this.item.show();
  }

  clear(): void {
    this.item.hide();
  }

  dispose(): void {
    this.item.dispose();
  }
}
