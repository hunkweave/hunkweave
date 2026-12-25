const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const NOISE_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "return",
  "const",
  "let",
  "var",
  "fn",
  "fun",
  "func",
  "def",
  "pub",
  "private",
  "public",
  "protected",
  "static",
  "async",
  "await",
  "true",
  "false",
  "null",
  "undefined",
  "None",
  "Some",
  "Ok",
  "Err",
  "this",
  "self",
  "Self",
  "super",
  "new",
  "in",
  "of",
  "as",
  "is",
  "mut",
  "ref",
  "mod",
  "use",
  "import",
  "export",
  "from",
  "class",
  "struct",
  "enum",
  "trait",
  "impl",
  "interface",
  "type",
  "try",
  "catch",
  "finally",
  "throw",
  "throws",
  "when",
  "match",
  "loop",
  "val",
  "void",
]);

export interface CodeTokenHit {
  /** 1-based column pointing inside the token. */
  column: number;
  /** 1-based inclusive start column. */
  startCol: number;
  /** 1-based exclusive end column. */
  endCol: number;
  word: string;
}

/** Extracts an identifier token around a 0-based character offset inside `lineText`. */
export function extractTokenAtOffset(lineText: string, charOffset: number): CodeTokenHit | null {
  if (!lineText) return null;
  const idx = Math.max(0, Math.min(charOffset, lineText.length - 1));
  let anchor = idx;
  if (!IDENT_CHAR_RE.test(lineText[anchor])) {
    if (anchor > 0 && IDENT_CHAR_RE.test(lineText[anchor - 1])) {
      anchor -= 1;
    } else {
      return null;
    }
  }
  let start = anchor;
  while (start > 0 && IDENT_CHAR_RE.test(lineText[start - 1])) start -= 1;
  let end = anchor + 1;
  while (end < lineText.length && IDENT_CHAR_RE.test(lineText[end])) end += 1;

  const word = lineText.slice(start, end);
  if (word.length < 2 || /^\d+$/.test(word) || NOISE_KEYWORDS.has(word)) {
    return null;
  }
  return {
    column: anchor + 1,
    startCol: start + 1,
    endCol: end + 1,
    word,
  };
}

function charOffsetInContainer(container: HTMLElement, targetNode: Node, targetOffset: number): number | null {
  if (!container.contains(targetNode)) return null;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    if (current === targetNode) {
      return total + targetOffset;
    }
    total += current.textContent?.length ?? 0;
    current = walker.nextNode();
  }
  return null;
}

function buildTokenRange(
  container: HTMLElement,
  startOffset: number,
  endOffset: number
): Range | null {
  const doc = container.ownerDocument;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let total = 0;
  let startNode: Node | null = null;
  let startLocal = 0;
  let endNode: Node | null = null;
  let endLocal = 0;
  let current = walker.nextNode();
  while (current) {
    const len = current.textContent?.length ?? 0;
    if (!startNode && total + len >= startOffset) {
      startNode = current;
      startLocal = Math.max(0, startOffset - total);
    }
    if (startNode && total + len >= endOffset) {
      endNode = current;
      endLocal = Math.max(0, endOffset - total);
      break;
    }
    total += len;
    current = walker.nextNode();
  }
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode, startLocal);
  range.setEnd(endNode, endLocal);
  return range;
}

function isPointInsideTokenRect(
  container: HTMLElement,
  startOffset: number,
  endOffset: number,
  clientX: number,
  clientY: number
): boolean {
  const range = buildTokenRange(container, startOffset, endOffset);
  if (!range || typeof range.getBoundingClientRect !== "function") return true;
  const rect = range.getBoundingClientRect();
  // In jsdom tests without layout geometry, width & height are both 0; treat as inside.
  if (rect.width === 0 && rect.height === 0) return true;
  return (
    clientX >= rect.left - 2 &&
    clientX <= rect.right + 2 &&
    clientY >= rect.top - 2 &&
    clientY <= rect.bottom + 2
  );
}

/**
 * Resolves the exact identifier token under `(clientX, clientY)` inside a syntax-highlighted
 * code cell (`<td>` / `<div>` containing Shiki `<span>` tokens).
 */
export function resolveCodeTokenAtPoint(
  container: HTMLElement,
  clientX: number,
  clientY: number,
  lineText: string
): CodeTokenHit | null {
  if (!lineText) return null;
  const doc = container.ownerDocument;
  let node: Node | null = null;
  let offset = 0;

  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if ("caretPositionFromPoint" in doc) {
    const caret = (
      doc as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      }
    ).caretPositionFromPoint?.(clientX, clientY);
    if (caret) {
      node = caret.offsetNode;
      offset = caret.offset;
    }
  }

  if (!node) return null;
  const charOffset = charOffsetInContainer(container, node, offset);
  if (charOffset === null) return null;
  const hit = extractTokenAtOffset(lineText, charOffset);
  if (!hit) return null;
  if (!isPointInsideTokenRect(container, hit.startCol - 1, hit.endCol - 1, clientX, clientY)) {
    return null;
  }
  return hit;
}
