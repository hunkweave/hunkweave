import { useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../../lib/markdown";
import type { FileContextResponse, FileEntry, HunkEntry } from "../../types/api";
import { MermaidDiagramBlock } from "../explain/MermaidDiagramBlock";

export function isMarkdownPath(relPath: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(relPath);
}

function reconstructMarkdownFromHunks(hunks: HunkEntry[], isDeleted: boolean): string {
  const lines: string[] = [];
  for (const hunk of hunks) {
    if (hunk.is_bulk_placeholder) continue;
    for (const raw of hunk.lines) {
      if (isDeleted) {
        if (raw.startsWith("-")) lines.push(raw.slice(1));
        else if (raw.startsWith(" ")) lines.push(raw.slice(1));
        else if (!raw.startsWith("+")) lines.push(raw);
      } else {
        if (raw.startsWith("+")) lines.push(raw.slice(1));
        else if (raw.startsWith(" ")) lines.push(raw.slice(1));
        else if (!raw.startsWith("-")) lines.push(raw);
      }
    }
  }
  return lines.join("\n");
}

export interface MarkdownFilePreviewProps {
  file: FileEntry;
  hunks: HunkEntry[];
  onLoadFileContext?: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
}

/** Rendered Markdown reader view for `.md` / `.markdown` / `.mdx` files using pure React nodes. */
export function MarkdownFilePreview({ file, hunks, onLoadFileContext }: MarkdownFilePreviewProps) {
  const isDeleted = file.status === "deleted";
  const fallbackText = useMemo(() => reconstructMarkdownFromHunks(hunks, isDeleted), [hunks, isDeleted]);
  const [loadedText, setLoadedText] = useState<string | null>(null);
  const [truncatedNotice, setTruncatedNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(onLoadFileContext));
  const loadFileContextRef = useRef(onLoadFileContext);
  loadFileContextRef.current = onLoadFileContext;

  useEffect(() => {
    let alive = true;
    setLoadedText(null);
    setTruncatedNotice(null);

    const loader = loadFileContextRef.current;
    if (!loader) {
      setLoading(false);
      return;
    }

    setLoading(true);
    loader(file.repo_id, file.rel_path, 1, 10000, isDeleted ? "old" : "head")
      .then((resp) => {
        if (!alive) return;
        if (resp.lines.length > 0) {
          setLoadedText(resp.lines.join("\n"));
          if (typeof resp.total_lines === "number" && resp.total_lines > resp.lines.length) {
            setTruncatedNotice(
              `Showing first ${resp.lines.length} of ${resp.total_lines} lines in Markdown preview.`
            );
          }
        }
      })
      .catch(() => {
        // Fallback smoothly to hunk-reconstructed markdown when context fetch fails.
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [file.repo_id, file.rel_path, isDeleted]);

  const markdownSource = loadedText ?? fallbackText;

  return (
    <div data-testid="markdown-file-preview" className="bg-white">
      {(isDeleted || truncatedNotice || (loading && loadedText === null)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-1.5 text-[11px] text-slate-600">
          <span>
            {isDeleted
              ? "Showing deleted Markdown content"
              : truncatedNotice ?? "Loading full Markdown file…"}
          </span>
        </div>
      )}
      <article className="max-w-4xl px-6 py-5">
        {markdownSource.trim() ? (
          <Markdown
            text={markdownSource}
            renderMermaid={(code, key) => (
              <MermaidDiagramBlock key={key} code={code} title={`${file.rel_path} (Mermaid)`} />
            )}
          />
        ) : (
          <p className="text-xs italic text-slate-500">
            {loading ? "Loading Markdown preview…" : "No Markdown content available to preview."}
          </p>
        )}
      </article>
    </div>
  );
}
