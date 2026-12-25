import { Fragment, type ReactNode } from "react";

/**
 * Safe React-element Markdown renderer for AI-written prose (explanations, summaries, overviews).
 * Produces React nodes only (never raw HTML injection). Supports headings, paragraphs with hard
 * breaks, fenced code blocks (``` / ~~~), blockquotes, horizontal rules, GFM tables, nested/mixed
 * lists, inline code, bold, italic (snake_case-safe), strikethrough, and http(s)/mailto links.
 */

function isSafeHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    // Reject invalid or relative/script URLs.
  }
  return null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findClosingDelimiter(
  text: string,
  from: number,
  delim: string,
  requireBoundary: boolean
): number {
  let idx = from;
  while (idx <= text.length - delim.length) {
    if (text[idx] === "\\") {
      idx += 2;
      continue;
    }
    if (text[idx] === "`") {
      const tickRun = /^`+/.exec(text.slice(idx))?.[0].length ?? 1;
      const closeTick = text.indexOf("`".repeat(tickRun), idx + tickRun);
      if (closeTick !== -1) {
        idx = closeTick + tickRun;
        continue;
      }
    }
    if (text.startsWith(delim, idx)) {
      const before = idx > 0 ? text[idx - 1] : undefined;
      const after = text[idx + delim.length];
      // Prevent closing immediately after whitespace, and prevent intraword `_` closures.
      if (before !== undefined && !/\s/.test(before)) {
        if (!requireBoundary || !isWordChar(after)) {
          return idx;
        }
      }
    }
    idx += 1;
  }
  return -1;
}

function parseLinkAt(
  text: string,
  pos: number
): { label: string; href: string; end: number } | null {
  if (text[pos] !== "[") return null;
  let i = pos + 1;
  let depth = 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      const run = /^`+/.exec(text.slice(i))?.[0].length ?? 1;
      const close = text.indexOf("`".repeat(run), i + run);
      if (close !== -1) {
        i = close + run;
        continue;
      }
    }
    if (text[i] === "[") depth += 1;
    else if (text[i] === "]") {
      depth -= 1;
      if (depth === 0) break;
    }
    i += 1;
  }
  if (depth !== 0 || text[i] !== "]" || text[i + 1] !== "(") return null;

  const label = text.slice(pos + 1, i);
  let j = i + 2;
  let parenDepth = 1;
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2;
      continue;
    }
    if (text[j] === "(") parenDepth += 1;
    else if (text[j] === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) break;
    }
    j += 1;
  }
  if (parenDepth !== 0 || text[j] !== ")") return null;
  const rawDest = text.slice(i + 2, j).trim();
  // Strip optional angle brackets around URL and optional title in quotes.
  const destToken = rawDest.startsWith("<")
    ? rawDest.slice(1, rawDest.indexOf(">") > 0 ? rawDest.indexOf(">") : rawDest.length)
    : rawDest.split(/\s+/)[0];
  const href = isSafeHref(destToken);
  if (!href) return null;
  return { label, href, end: j + 1 };
}

export function renderInline(text: string, keyPrefix = "i", depth = 0): ReactNode[] {
  if (depth > 6) return [text];
  const out: ReactNode[] = [];
  let plain = "";
  let i = 0;
  let seq = 0;

  const flushPlain = () => {
    if (plain) {
      out.push(plain);
      plain = "";
    }
  };
  const nextKey = () => `${keyPrefix}-${seq++}`;

  while (i < text.length) {
    const ch = text[i];

    // Escaped punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span (` or ``)
    if (ch === "`") {
      const tickMatch = /^`+/.exec(text.slice(i));
      const tickCount = tickMatch ? tickMatch[0].length : 1;
      const ticks = "`".repeat(tickCount);
      const close = text.indexOf(ticks, i + tickCount);
      if (close !== -1) {
        flushPlain();
        let codeText = text.slice(i + tickCount, close);
        if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && codeText.trim() !== "") {
          codeText = codeText.slice(1, -1);
        }
        out.push(
          <code
            key={nextKey()}
            className="rounded border border-slate-200 bg-slate-100 px-1 py-0.5 font-mono text-[0.85em] text-slate-800"
          >
            {codeText}
          </code>
        );
        i = close + tickCount;
        continue;
      }
    }

    // Links [label](url)
    if (ch === "[") {
      const link = parseLinkAt(text, i);
      if (link) {
        flushPlain();
        const k = nextKey();
        out.push(
          <a
            key={k}
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-700 underline decoration-sky-400/70 hover:text-sky-900"
          >
            {renderInline(link.label, `${k}-a`, depth + 1)}
          </a>
        );
        i = link.end;
        continue;
      }
    }

    // Bold + Italic (*** or ___)
    if (text.startsWith("***", i) && text[i + 3] && !/\s/.test(text[i + 3])) {
      const close = findClosingDelimiter(text, i + 3, "***", false);
      if (close > i + 3) {
        flushPlain();
        const k = nextKey();
        out.push(
          <strong key={k} className="font-semibold text-slate-900">
            <em>{renderInline(text.slice(i + 3, close), `${k}-bi`, depth + 1)}</em>
          </strong>
        );
        i = close + 3;
        continue;
      }
    }

    // Bold (** or __ at word boundary)
    if (text.startsWith("**", i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelimiter(text, i + 2, "**", false);
      if (close > i + 2) {
        flushPlain();
        const k = nextKey();
        out.push(
          <strong key={k} className="font-semibold text-slate-900">
            {renderInline(text.slice(i + 2, close), `${k}-b`, depth + 1)}
          </strong>
        );
        i = close + 2;
        continue;
      }
    }
    if (
      text.startsWith("__", i) &&
      !isWordChar(text[i - 1]) &&
      text[i + 2] &&
      !/\s/.test(text[i + 2])
    ) {
      const close = findClosingDelimiter(text, i + 2, "__", true);
      if (close > i + 2) {
        flushPlain();
        const k = nextKey();
        out.push(
          <strong key={k} className="font-semibold text-slate-900">
            {renderInline(text.slice(i + 2, close), `${k}-b`, depth + 1)}
          </strong>
        );
        i = close + 2;
        continue;
      }
    }

    // Strikethrough (~~)
    if (text.startsWith("~~", i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelimiter(text, i + 2, "~~", false);
      if (close > i + 2) {
        flushPlain();
        const k = nextKey();
        out.push(
          <del key={k} className="text-slate-500 line-through">
            {renderInline(text.slice(i + 2, close), `${k}-s`, depth + 1)}
          </del>
        );
        i = close + 2;
        continue;
      }
    }

    // Italic (* or _ at word boundary)
    if (ch === "*" && text[i + 1] && !/\s/.test(text[i + 1]) && text[i + 1] !== "*") {
      const close = findClosingDelimiter(text, i + 1, "*", false);
      if (close > i + 1) {
        flushPlain();
        const k = nextKey();
        out.push(<em key={k}>{renderInline(text.slice(i + 1, close), `${k}-e`, depth + 1)}</em>);
        i = close + 1;
        continue;
      }
    }
    if (
      ch === "_" &&
      !isWordChar(text[i - 1]) &&
      text[i + 1] &&
      !/\s/.test(text[i + 1]) &&
      text[i + 1] !== "_"
    ) {
      const close = findClosingDelimiter(text, i + 1, "_", true);
      if (close > i + 1) {
        flushPlain();
        const k = nextKey();
        out.push(<em key={k}>{renderInline(text.slice(i + 1, close), `${k}-e`, depth + 1)}</em>);
        i = close + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

const HEADING_CLASSES: Record<number, string> = {
  1: "mt-3 first:mt-0 text-base font-semibold text-slate-900 border-b border-slate-200 pb-1",
  2: "mt-3 first:mt-0 text-sm font-semibold text-slate-900",
  3: "mt-2 first:mt-0 text-sm font-semibold text-slate-800",
  4: "mt-2 first:mt-0 text-xs font-semibold uppercase tracking-wide text-slate-700",
  5: "mt-1.5 first:mt-0 text-xs font-semibold text-slate-700",
  6: "mt-1.5 first:mt-0 text-xs font-medium text-slate-600",
};

const FENCE_OPEN_RE = /^\s*(```+|~~~+)(.*)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_ITEM_RE = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const TABLE_ALIGN_RE = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*(?::?-{1,}:?\s*\|?)?\s*$|^\s*\|\s*:?-{1,}:?\s*\|\s*$/;

type TableAlign = "left" | "center" | "right";

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (trimmed[i] === "`") {
      const tickRun = /^`+/.exec(trimmed.slice(i))?.[0].length ?? 1;
      const close = trimmed.indexOf("`".repeat(tickRun), i + tickRun);
      if (close !== -1) {
        current += trimmed.slice(i, close + tickRun);
        i = close + tickRun;
        continue;
      }
    }
    if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlign[] {
  return splitTableRow(line).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const header = lines[idx];
  const sep = lines[idx + 1];
  if (!header.includes("|") || !TABLE_ALIGN_RE.test(sep)) return false;
  const headerCells = splitTableRow(header);
  const alignCells = parseTableAlignments(sep);
  return headerCells.length > 0 && headerCells.length === alignCells.length;
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  textLines: string[];
  children: ParsedListBlock[];
}

interface ParsedListBlock {
  ordered: boolean;
  items: ParsedListItem[];
}

function collectList(lines: string[], start: number): { block: ParsedListBlock; next: number } {
  const firstMatch = LIST_ITEM_RE.exec(lines[start]);
  const baseIndent = firstMatch ? firstMatch[1].length : 0;
  const ordered = Boolean(firstMatch?.[3]);
  const items: ParsedListItem[] = [];
  let i = start;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      // Allow single blank line if the next non-blank line continues the same list level or nested children.
      const look = lines[i + 1];
      if (look !== undefined) {
        const nextList = LIST_ITEM_RE.exec(look);
        if (nextList && (nextList[1].length > baseIndent || (nextList[1].length === baseIndent && Boolean(nextList[3]) === ordered))) {
          i += 1;
          continue;
        }
      }
      break;
    }

    const match = LIST_ITEM_RE.exec(line);
    if (match) {
      const indent = match[1].length;
      const itemOrdered = Boolean(match[3]);
      if (indent < baseIndent || (indent === baseIndent && itemOrdered !== ordered)) {
        break;
      }
      if (indent > baseIndent && items.length > 0) {
        const nested = collectList(lines, i);
        items[items.length - 1].children.push(nested.block);
        i = nested.next;
        continue;
      }
      items.push({
        indent,
        ordered: itemOrdered,
        textLines: [match[4]],
        children: [],
      });
      i += 1;
      continue;
    }

    // Continuation line for previous item unless another top-level block starts.
    if (
      items.length > 0 &&
      (/^\s{2,}\S/.test(line) || (!FENCE_OPEN_RE.test(line) && !HEADING_RE.test(line) && !HR_RE.test(line) && !/^\s*>/.test(line)))
    ) {
      items[items.length - 1].textLines.push(line.trim());
      i += 1;
      continue;
    }
    break;
  }

  return { block: { ordered, items }, next: i };
}

function renderListBlock(block: ParsedListBlock, keyPrefix: string): ReactNode {
  const ListTag = block.ordered ? "ol" : "ul";
  return (
    <ListTag
      key={keyPrefix}
      className={`my-1.5 space-y-1 pl-5 text-slate-800 ${block.ordered ? "list-decimal" : "list-disc"}`}
    >
      {block.items.map((item, idx) => (
        <li key={idx} className="leading-relaxed">
          {renderParagraphLines(item.textLines, `${keyPrefix}-i${idx}`)}
          {item.children.map((child, cIdx) => renderListBlock(child, `${keyPrefix}-i${idx}-c${cIdx}`))}
        </li>
      ))}
    </ListTag>
  );
}

function renderParagraphLines(paraLines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  paraLines.forEach((raw, idx) => {
    const isHardBreak = /\s{2}$/.test(raw) || raw.endsWith("\\");
    const clean = isHardBreak ? (raw.endsWith("\\") ? raw.slice(0, -1) : raw.trimEnd()) : raw;
    if (idx > 0) {
      const prevRaw = paraLines[idx - 1];
      const prevHard = /\s{2}$/.test(prevRaw) || prevRaw.endsWith("\\");
      out.push(prevHard ? <br key={`${keyPrefix}-br-${idx}`} /> : " ");
    }
    out.push(
      <Fragment key={`${keyPrefix}-ln-${idx}`}>
        {renderInline(clean, `${keyPrefix}-in-${idx}`)}
      </Fragment>
    );
  });
  return out;
}

function renderBlocks(
  lines: string[],
  keyPrefix: string,
  renderMermaid?: (code: string, key: string) => ReactNode
): ReactNode[] {
  const blocks: ReactNode[] = [];
  let i = 0;
  let seq = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const lang = fenceMatch[2].trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const trimmed = lines[i].trim();
        if (
          trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          trimmed.split("").every((c) => c === fenceChar)
        ) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      const k = `${keyPrefix}-code-${seq++}`;
      const bodyText = body.join("\n");
      if (renderMermaid && lang.toLowerCase() === "mermaid") {
        blocks.push(renderMermaid(bodyText, k));
        continue;
      }
      blocks.push(
        <div key={k} className="my-2 overflow-hidden rounded-md border border-slate-200 bg-slate-50">
          {lang && (
            <div className="border-b border-slate-200 bg-slate-100/80 px-3 py-1 font-mono text-[10px] font-medium uppercase tracking-wide text-slate-600">
              {lang}
            </div>
          )}
          <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-800">
            <code>{bodyText}</code>
          </pre>
        </div>
      );
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${seq++}`} className="my-3 border-slate-200" />);
      i += 1;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length, 6);
      const k = `${keyPrefix}-h-${seq++}`;
      blocks.push(
        <div
          key={k}
          role="heading"
          aria-level={level}
          className={HEADING_CLASSES[level] ?? HEADING_CLASSES[3]}
        >
          {renderInline(heading[2], k)}
        </div>
      );
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && (/^\s*>/.test(lines[i]) || (lines[i].trim() !== "" && !LIST_ITEM_RE.test(lines[i]) && !HEADING_RE.test(lines[i]) && !FENCE_OPEN_RE.test(lines[i]) && quoted.length > 0 && /^\s*>/.test(lines[i - 1])))) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const k = `${keyPrefix}-q-${seq++}`;
      blocks.push(
        <blockquote
          key={k}
          className="my-2 space-y-1.5 rounded-r border-l-2 border-slate-300 bg-slate-50 py-1.5 pl-3 pr-2 text-slate-700"
        >
          {renderBlocks(quoted, k, renderMermaid)}
        </blockquote>
      );
      continue;
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows: string[][] = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        lines[i].includes("|") &&
        !FENCE_OPEN_RE.test(lines[i])
      ) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const k = `${keyPrefix}-tbl-${seq++}`;
      const alignClass = (idx: number) =>
        aligns[idx] === "center"
          ? "text-center"
          : aligns[idx] === "right"
          ? "text-right"
          : "text-left";
      blocks.push(
        <div key={k} className="my-2 overflow-x-auto rounded-md border border-slate-200 bg-white">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50">
                {headers.map((cell, cIdx) => (
                  <th
                    key={cIdx}
                    className={`border-r border-slate-200 px-3 py-1.5 font-semibold text-slate-800 last:border-r-0 ${alignClass(cIdx)}`}
                  >
                    {renderInline(cell, `${k}-th-${cIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b border-slate-100 last:border-b-0 odd:bg-[var(--hw-card)] even:bg-[var(--hw-subtle)]/50">
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className={`border-r border-slate-100 px-3 py-1.5 text-slate-700 last:border-r-0 ${alignClass(cIdx)}`}
                    >
                      {renderInline(row[cIdx] ?? "", `${k}-td-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const { block, next } = collectList(lines, i);
      blocks.push(renderListBlock(block, `${keyPrefix}-list-${seq++}`));
      i = next;
      continue;
    }

    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !FENCE_OPEN_RE.test(lines[i]) &&
      !HEADING_RE.test(lines[i]) &&
      !HR_RE.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !LIST_ITEM_RE.test(lines[i]) &&
      !isTableStart(lines, i)
    ) {
      para.push(lines[i]);
      i += 1;
    }
    const k = `${keyPrefix}-p-${seq++}`;
    blocks.push(
      <p key={k} className="leading-relaxed text-slate-800">
        {renderParagraphLines(para, k)}
      </p>
    );
  }

  return blocks;
}

export function Markdown({
  text,
  renderMermaid,
}: {
  text: string;
  renderMermaid?: (code: string, key: string) => ReactNode;
}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return (
    <div className="space-y-2 text-sm leading-relaxed text-slate-800">
      {renderBlocks(lines, "md", renderMermaid)}
    </div>
  );
}
