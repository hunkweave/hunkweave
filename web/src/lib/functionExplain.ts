export interface FunctionExplainInputParam {
  name: string;
  type?: string;
  description?: string;
}

export interface FunctionExplainExample {
  label: string;
  input: string;
  output: string;
  note?: string;
}

export interface FunctionExplainSlide {
  title: string;
  startLine: number;
  endLine: number;
  narration: string;
  state: Array<{ name: string; value: string }>;
}

export interface FunctionExplainData {
  purpose: string;
  inputs: FunctionExplainInputParam[];
  rules: string[];
  output: string;
  sideEffects: string;
  examples: FunctionExplainExample[];
  slides: FunctionExplainSlide[];
}

export interface FunctionExplainRequest {
  repoId: string;
  filePath: string;
  symbolName: string;
  startLine: number;
  endLine: number;
  code: string;
  contentHash?: string | null;
  chapterSummary?: string | null;
  kind?: "function" | "selection";
  followUp?: string;
}

/** Builds a concise prompt requesting a structured JSON response for the adaptive Black Box + Slides view. */
export function buildFunctionExplainPrompt(req: FunctionExplainRequest): string {
  const numbered = req.code
    .split("\n")
    .map((line, idx) => `${req.startLine + idx}: ${line}`)
    .join("\n");

  const isSelection = req.kind === "selection";
  const intro = isSelection
    ? `Explain the selected code in \`${req.filePath}\` (lines ${req.startLine}-${req.endLine})${
        req.symbolName ? ` (near \`${req.symbolName}\`)` : ""
      }.`
    : `Explain the function/symbol \`${req.symbolName}\` in \`${req.filePath}\` (lines ${req.startLine}-${req.endLine}).`;

  const lines = [
    intro,
    "Return ONLY valid JSON (no prose outside JSON) matching this exact schema:",
    `{
  "purpose": "1-2 sentence plain-English purpose",
  "inputs": [{ "name": "param", "type": "Type", "description": "short role" }],
  "rules": ["3-5 bullet rules/invariants"],
  "output": "Return type and meaning",
  "sideEffects": "Pure · No I/O OR concise list of mutations/I/O",
  "examples": [
    { "label": "Happy Path", "input": "concrete args", "output": "concrete result", "note": "why" },
    { "label": "Edge Case", "input": "concrete edge args", "output": "concrete result", "note": "why" }
  ],
  "slides": [
    {
      "title": "Short step title",
      "startLine": ${req.startLine},
      "endLine": ${Math.min(req.endLine, req.startLine + 3)},
      "narration": "1-2 sentence explanation of what happens here",
      "state": [{ "name": "var", "value": "example value at this step" }]
    }
  ]
}`,
  ];

  if (isSelection) {
    lines.push(
      "For declarative snippets (structs, interfaces, types, config), `examples` and slide `state` may be empty arrays `[]`, and `output`/`sideEffects` may be omitted or empty strings."
    );
  }

  if (req.followUp?.trim()) {
    lines.push(
      `Follow-up request to apply: ${req.followUp.trim()}. Return the COMPLETE updated valid JSON matching the schema above.`
    );
  }

  lines.push(
    "Use as many slides as match the real logical steps (typically 2-3 for short snippets, 4-7 for longer or branching code) with exact 1-based line numbers from the snippet below:",
    "```",
    numbered,
    "```"
  );

  return lines.join("\n");
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map(asString).filter(Boolean);
}

/**
 * Safely parses JSON returned by the AI model for Style 3 Function Explain.
 * Strips optional markdown code fences and returns `null` if non-JSON so the UI falls back to Markdown.
 */
export function parseFunctionExplainResponse(raw: string): FunctionExplainData | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  } else {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidate = trimmed.slice(firstBrace, lastBrace + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const purpose = asString(obj.purpose);
  if (!purpose) return null;

  const inputs: FunctionExplainInputParam[] = Array.isArray(obj.inputs)
    ? obj.inputs
        .map((item): FunctionExplainInputParam | null => {
          if (!item || typeof item !== "object") return null;
          const row = item as Record<string, unknown>;
          const name = asString(row.name);
          if (!name) return null;
          return {
            name,
            type: asString(row.type) || undefined,
            description: asString(row.description) || undefined,
          };
        })
        .filter((x): x is FunctionExplainInputParam => x !== null)
    : [];

  const examples: FunctionExplainExample[] = Array.isArray(obj.examples)
    ? obj.examples
        .map((item): FunctionExplainExample | null => {
          if (!item || typeof item !== "object") return null;
          const row = item as Record<string, unknown>;
          const label = asString(row.label) || "Example";
          const input = asString(row.input);
          const output = asString(row.output);
          if (!input && !output) return null;
          return {
            label,
            input,
            output,
            note: asString(row.note) || undefined,
          };
        })
        .filter((x): x is FunctionExplainExample => x !== null)
    : [];

  const slides: FunctionExplainSlide[] = Array.isArray(obj.slides)
    ? obj.slides
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const row = item as Record<string, unknown>;
          const title = asString(row.title);
          const narration = asString(row.narration);
          const startLine = Number(row.startLine);
          const endLine = Number(row.endLine);
          if (!title && !narration) return null;
          const safeStart = Number.isFinite(startLine) && startLine > 0 ? Math.floor(startLine) : 1;
          const safeEnd =
            Number.isFinite(endLine) && endLine >= safeStart ? Math.floor(endLine) : safeStart;
          const state = Array.isArray(row.state)
            ? row.state
                .map((s) => {
                  if (!s || typeof s !== "object") return null;
                  const sRow = s as Record<string, unknown>;
                  const name = asString(sRow.name);
                  const value = asString(sRow.value);
                  if (!name) return null;
                  return { name, value };
                })
                .filter((x): x is { name: string; value: string } => x !== null)
            : [];
          return {
            title: title || "Step",
            startLine: safeStart,
            endLine: safeEnd,
            narration,
            state,
          };
        })
        .filter((x): x is FunctionExplainSlide => x !== null)
    : [];

  return {
    purpose,
    inputs,
    rules: asStringArray(obj.rules),
    output: asString(obj.output),
    sideEffects: asString(obj.sideEffects),
    examples,
    slides,
  };
}
