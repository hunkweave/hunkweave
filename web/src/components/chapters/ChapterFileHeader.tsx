import { isIdeHost, openInIdeDiff, openInIdeEditor } from "../../lib/ideBridge";
import { buildEditorUri, splitPath } from "../../lib/diff";
import type { FileEntry, HunkEntry, RepoInfo } from "../../types/api";
import { isMarkdownPath } from "../diff/MarkdownFilePreview";
import { Spinner } from "../ui";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCollapseAll,
  IconComment,
  IconCopy,
  IconCpu,
  IconExpandAll,
  IconExternalLink,
  IconFileSummary,
  IconSplit,
} from "../ui/Icons";
import type { FileSummaryState } from "../../hooks/useFileSummaries";

const STATUS_BADGE: Record<string, string> = {
  added: "text-emerald-700",
  untracked: "text-emerald-700",
  deleted: "text-rose-700",
  renamed: "text-violet-700",
};

export interface ChapterFileHeaderProps {
  fileKey: string;
  file: FileEntry;
  hunks: HunkEntry[];
  repo: RepoInfo | undefined;
  multiRepo: boolean;
  isCollapsed: boolean;
  fileDone: boolean;
  fileReviewed: number;
  copied: boolean;
  openFileNotes: number;
  showMarkdownPreview: boolean;
  summaryState: FileSummaryState | undefined;
  editorUriTemplate: string;
  diagnosticsCount?: { errors: number; warnings: number };
  diagnosticsSnapshotCaveat?: boolean;
  canFoldBlocks?: boolean;
  allBlocksFolded?: boolean;
  showRibbonFullFileToggle?: boolean;
  ribbonFullFile?: boolean;
  onToggleRibbonFullFile?: () => void;
  onToggleFoldAll?: () => void;
  onToggleCollapse: () => void;
  onCopyPath: () => void;
  onToggleMarkdownPreview: () => void;
  onSummarizeFile?: () => void;
  onExplainFile: () => void;
  onAddNote: () => void;
  onToggleFileReviewed: () => void;
}

/** Sticky per-file card header showing status, badges, AI actions, editor links, and review toggle. */
export function ChapterFileHeader({
  file,
  hunks,
  repo,
  multiRepo,
  isCollapsed,
  fileDone,
  fileReviewed,
  copied,
  openFileNotes,
  showMarkdownPreview,
  summaryState,
  editorUriTemplate,
  diagnosticsCount,
  diagnosticsSnapshotCaveat = false,
  canFoldBlocks,
  allBlocksFolded,
  showRibbonFullFileToggle,
  ribbonFullFile = false,
  onToggleRibbonFullFile,
  onToggleFoldAll,
  onToggleCollapse,
  onCopyPath,
  onToggleMarkdownPreview,
  onSummarizeFile,
  onExplainFile,
  onAddNote,
  onToggleFileReviewed,
}: ChapterFileHeaderProps) {
  const { dir, name } = splitPath(file.rel_path);

  return (
    <header
      className={`sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border border-[var(--hw-border)] px-2.5 py-1.5 backdrop-blur-xs ${
        fileDone ? "bg-emerald-50/95" : "bg-[var(--hw-chrome)]/95"
      } ${isCollapsed ? "rounded-lg" : "rounded-t-lg"}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          aria-expanded={!isCollapsed}
          aria-label={isCollapsed ? `Expand ${name}` : `Collapse ${name}`}
          onClick={onToggleCollapse}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-600 hover:bg-slate-200 hover:text-slate-900"
        >
          {isCollapsed ? (
            <IconChevronRight className="h-3.5 w-3.5" />
          ) : (
            <IconChevronDown className="h-3.5 w-3.5" />
          )}
        </button>
        {multiRepo && (
          <span className="shrink-0 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-800">
            {file.repo_id}
          </span>
        )}
        <span className="min-w-0 truncate font-mono text-xs" title={file.rel_path}>
          <span className="text-slate-500">{dir}</span>
          <span className="font-semibold text-slate-900">{name}</span>
        </span>
        <button
          type="button"
          onClick={onCopyPath}
          title={copied ? "Copied relative path" : "Copy relative file path"}
          aria-label={`Copy path ${name}`}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-800"
        >
          {copied ? (
            <IconCheck className="h-3.5 w-3.5 text-emerald-600" />
          ) : (
            <IconCopy className="h-3.5 w-3.5" />
          )}
        </button>
        {file.status !== "modified" && (
          <span className={`shrink-0 text-[11px] font-medium ${STATUS_BADGE[file.status] ?? "text-slate-600"}`}>
            {file.status === "renamed" && file.old_path ? `renamed from ${file.old_path}` : file.status}
          </span>
        )}
        {file.role !== "source" && (
          <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] uppercase text-slate-600">
            {file.role.replace(/_/g, " ")}
          </span>
        )}
        {file.is_sensitive && (
          <span className="shrink-0 rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
            Sensitive · Local Only
          </span>
        )}
        {openFileNotes > 0 && (
          <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
            {openFileNotes} open note{openFileNotes === 1 ? "" : "s"}
          </span>
        )}
        {diagnosticsCount && diagnosticsCount.errors > 0 && (
          <span
            data-testid="file-errors-badge"
            title={`${diagnosticsCount.errors} IDE error${diagnosticsCount.errors === 1 ? "" : "s"}${
              diagnosticsSnapshotCaveat ? " — live IDE diagnostics reflect current files on disk" : ""
            }`}
            className="shrink-0 rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-700"
          >
            {diagnosticsCount.errors}E
          </span>
        )}
        {diagnosticsCount && diagnosticsCount.warnings > 0 && (
          <span
            data-testid="file-warnings-badge"
            title={`${diagnosticsCount.warnings} IDE warning${diagnosticsCount.warnings === 1 ? "" : "s"}${
              diagnosticsSnapshotCaveat ? " — live IDE diagnostics reflect current files on disk" : ""
            }`}
            className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700"
          >
            {diagnosticsCount.warnings}W
          </span>
        )}
        <span className="shrink-0 font-mono text-[11px]">
          <span className="text-emerald-700">+{file.added_lines}</span>{" "}
          <span className="text-rose-700">−{file.removed_lines}</span>
        </span>
        {showRibbonFullFileToggle && onToggleRibbonFullFile && (
          <button
            type="button"
            onClick={onToggleRibbonFullFile}
            aria-pressed={ribbonFullFile}
            aria-label="Toggle full file in Ribbon"
            className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
              ribbonFullFile
                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)]"
            }`}
          >
            {ribbonFullFile ? "Full file" : "Changes only"}
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 text-xs">
        {isMarkdownPath(file.rel_path) && !file.is_binary && (
          <button
            type="button"
            aria-pressed={showMarkdownPreview}
            aria-label={
              showMarkdownPreview ? "Show Markdown source diff" : "Preview rendered Markdown"
            }
            title={
              showMarkdownPreview ? "Switch to source diff" : "Preview rendered Markdown"
            }
            onClick={onToggleMarkdownPreview}
            className={`rounded border px-2 py-0.5 text-[11px] font-medium transition ${
              showMarkdownPreview
                ? "border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100"
                : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
            }`}
          >
            Preview
          </button>
        )}
        {canFoldBlocks && onToggleFoldAll && (
          <button
            type="button"
            onClick={onToggleFoldAll}
            aria-label={allBlocksFolded ? `Expand code blocks in ${name}` : `Fold code blocks in ${name}`}
            title={allBlocksFolded ? "Expand all folded blocks (if/for/functions)" : "Fold all code blocks (if/for/functions)"}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
          >
            {allBlocksFolded ? (
              <IconExpandAll className="h-3.5 w-3.5" />
            ) : (
              <IconCollapseAll className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        {onSummarizeFile && !file.is_sensitive && (
          <button
            type="button"
            onClick={onSummarizeFile}
            aria-label={`Summarize ${name}`}
            title="Quick AI summary of this file"
            className={`inline-flex h-6 w-6 items-center justify-center rounded transition ${
              summaryState?.summary
                ? "bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            {summaryState?.loading ? (
              <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
            ) : (
              <IconFileSummary className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={onExplainFile}
          disabled={file.is_sensitive}
          aria-label="Explain"
          title={
            file.is_sensitive
              ? "Sensitive files stay local and cannot be sent to AI providers"
              : "Explain changes in this file (or select specific lines first, e)"
          }
          className="inline-flex h-6 w-6 items-center justify-center rounded text-sky-700 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconCpu className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onAddNote}
          aria-label="Add note"
          title="Add a review note (n)"
          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
        >
          <IconComment className="h-3.5 w-3.5" />
        </button>
        {repo?.is_readonly_cache === true ? (
          <span
            className="px-1.5 py-0.5 text-[11px] text-slate-400"
            title="Standalone PR caches have no local checkout to open"
          >
            No local checkout
          </span>
        ) : (
          <>
            {isIdeHost() && repo?.root && (
              <button
                type="button"
                onClick={() => openInIdeDiff(repo.root, file.rel_path, file.status)}
                aria-label="Open Native Diff"
                title={`Open native IDE diff for ${file.rel_path}`}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
              >
                <IconSplit className="h-3.5 w-3.5" />
              </button>
            )}
            {isIdeHost() && repo?.root ? (
              <button
                type="button"
                onClick={() => openInIdeEditor(repo.root, file.rel_path, hunks[0]?.new_start ?? 1)}
                aria-label="Open in Editor"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                title={`Open ${file.rel_path} in your editor`}
              >
                <IconExternalLink className="h-3.5 w-3.5" />
              </button>
            ) : (
              <a
                href={buildEditorUri(editorUriTemplate, repo?.root, file.rel_path, hunks[0]?.new_start ?? 1)}
                aria-label="Open in Editor"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                title={`Open ${file.rel_path} in your editor`}
              >
                <IconExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </>
        )}
        <button
          type="button"
          role="checkbox"
          aria-checked={fileDone}
          onClick={onToggleFileReviewed}
          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono transition ${
            fileDone
              ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
          }`}
          title={fileDone ? "Unmark file reviewed (r)" : "Mark file reviewed (r)"}
        >
          {fileDone && <IconCheck className="h-3 w-3" />}
          <span>
            {fileReviewed}/{hunks.length}
          </span>
        </button>
      </div>
    </header>
  );
}
