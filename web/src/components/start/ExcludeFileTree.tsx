import { useEffect, useMemo, useRef, useState } from "react";
import { buildFileTree, type FileTreeNode, type FolderNode } from "../../lib/fileTree";
import type { PreviewFileItem } from "../../types/start";
import { IconChevronDown, IconChevronRight, IconFile, IconFolder, IconFolderOpen } from "../ui/Icons";

interface ExcludeFileTreeProps {
  files: PreviewFileItem[];
  multiRepo: boolean;
  onToggleFile: (file: PreviewFileItem) => void;
  onToggleFolder: (folder: FolderNode<PreviewFileItem>, exclude: boolean) => void;
  onOnlyFile?: (file: PreviewFileItem) => void;
  onSetAllExcluded?: (excludeAll: boolean) => void;
  onInspectFile?: (file: PreviewFileItem) => void;
}

function FolderCheckbox({
  checked,
  indeterminate,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      aria-label={label}
      title="Include or exclude this folder and all its children"
      onChange={onChange}
    />
  );
}

export function ExcludeFileTree({
  files,
  multiRepo,
  onToggleFile,
  onToggleFolder,
  onOnlyFile,
  onSetAllExcluded,
  onInspectFile,
}: ExcludeFileTreeProps) {
  const tree = useMemo(
    () => buildFileTree(files, (f) => f.repo_id, (f) => f.rel_path, multiRepo),
    [files, multiRepo]
  );
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const toggleExpand = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNode = (node: FileTreeNode<PreviewFileItem>, depth: number) => {
    const padLeft = 4 + depth * 14;
    if (node.kind === "folder") {
      const expanded = !collapsedIds.has(node.id);
      const total = node.files.length;
      const excludedCount = node.files.filter((f) => f.excluded).length;
      const includedCount = total - excludedCount;
      const allExcluded = total > 0 && excludedCount === total;
      const someExcluded = excludedCount > 0 && excludedCount < total;
      const folderAdded = node.files.reduce((sum, f) => sum + f.added, 0);
      const folderRemoved = node.files.reduce((sum, f) => sum + f.removed, 0);
      const folderLabel = node.dirPath ? `${node.repoId}/${node.dirPath}` : node.repoId;
      const checkboxLabel = node.dirPath
        ? `Include folder ${multiRepo ? folderLabel : node.dirPath}`
        : `Include folder ${node.repoId}`;

      return (
        <li key={node.id}>
          <div
            style={{ paddingLeft: `${padLeft}px` }}
            className={`flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs ${
              allExcluded ? "text-slate-400" : "text-slate-800 hover:bg-slate-100"
            }`}
          >
            <button
              type="button"
              onClick={() => toggleExpand(node.id)}
              aria-expanded={expanded}
              aria-label={expanded ? `Collapse ${node.name}` : `Expand ${node.name}`}
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-800"
            >
              {expanded ? (
                <IconChevronDown className="h-3 w-3" />
              ) : (
                <IconChevronRight className="h-3 w-3" />
              )}
            </button>
            <FolderCheckbox
              checked={!allExcluded}
              indeterminate={someExcluded}
              label={checkboxLabel}
              onChange={() => onToggleFolder(node, !allExcluded)}
            />
            {expanded ? (
              <IconFolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            ) : (
              <IconFolder className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            )}
            <button
              type="button"
              onClick={() => toggleExpand(node.id)}
              className={`min-w-0 flex-1 truncate text-left font-mono font-medium ${
                allExcluded ? "line-through" : ""
              }`}
              title={node.dirPath || node.repoId}
            >
              {node.name}
            </button>
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-500">
              {includedCount}/{total}
            </span>
            <span className="shrink-0 font-mono text-[10px] tabular-nums">
              <span className="text-emerald-700">+{folderAdded}</span>{" "}
              <span className="text-rose-700">−{folderRemoved}</span>
            </span>
          </div>
          {expanded && (
            <ul className="space-y-0.5">
              {node.children.map((child) => renderNode(child, depth + 1))}
            </ul>
          )}
        </li>
      );
    }

    const file = node.item;
    return (
      <li key={node.id}>
        <div
          style={{ paddingLeft: `${padLeft + 18}px` }}
          className={`flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs ${
            file.excluded ? "bg-slate-100/80 text-slate-400" : "bg-[var(--hw-card)] text-slate-800 hover:bg-[var(--hw-accent-soft)]/50"
          }`}
        >
          <input
            type="checkbox"
            checked={!file.excluded}
            aria-label={`Include ${file.rel_path}`}
            onChange={() => onToggleFile(file)}
          />
          <IconFile className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          {onInspectFile ? (
            <button
              type="button"
              onClick={() => onInspectFile(file)}
              title={`Click to view diff of ${file.rel_path}`}
              className={`min-w-0 flex-1 truncate text-left font-mono hover:text-[var(--hw-accent-text)] hover:underline ${
                file.excluded ? "line-through" : ""
              }`}
            >
              {node.name}
            </button>
          ) : (
            <span
              title={file.rel_path}
              className={`min-w-0 flex-1 truncate text-left font-mono ${
                file.excluded ? "line-through" : ""
              }`}
            >
              {node.name}
            </span>
          )}
          {onOnlyFile && (
            <button
              type="button"
              onClick={() => onOnlyFile(file)}
              aria-label={`Only ${file.rel_path}`}
              title={`Review only ${file.rel_path} (exclude all other files)`}
              className="shrink-0 rounded border border-slate-200 bg-[var(--hw-card)] px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)] hover:text-[var(--hw-accent-text)]"
            >
              Only
            </button>
          )}
          {file.is_sensitive && (
            <span className="shrink-0 rounded border border-rose-200 bg-rose-50 px-1 text-[10px] text-rose-700">
              sensitive
            </span>
          )}
          {file.noise !== "hand_written" && (
            <span className="shrink-0 rounded border border-slate-200 bg-white px-1 text-[10px] uppercase text-slate-600">
              {file.noise === "bulk_data" ? "bulk" : file.noise}
            </span>
          )}
          <span className="shrink-0 font-mono text-[11px] tabular-nums">
            <span className="text-emerald-700">+{file.added}</span>{" "}
            <span className="text-rose-700">−{file.removed}</span>
          </span>
        </div>
      </li>
    );
  };

  const includedTotal = files.filter((f) => !f.excluded).length;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 pb-1 text-[11px] text-slate-600">
        <span className="font-mono">
          {includedTotal}/{files.length} included
        </span>
        {onSetAllExcluded && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onSetAllExcluded(false)}
              disabled={includedTotal === files.length}
              title="Include all files (clear exclude patterns)"
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
            >
              Include all
            </button>
            <button
              type="button"
              onClick={() => onSetAllExcluded(true)}
              disabled={includedTotal === 0}
              title="Exclude all files (**)"
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
            >
              Exclude all
            </button>
          </div>
        )}
      </div>
      <ul className="max-h-64 space-y-0.5 overflow-y-auto pr-1">{tree.map((n) => renderNode(n, 0))}</ul>
    </div>
  );
}
