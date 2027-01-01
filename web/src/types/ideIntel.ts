export type IdeIntelMethod =
  | "capabilities"
  | "folding"
  | "hover"
  | "hoverLink"
  | "definition"
  | "diagnostics"
  | "references";

export interface IdeCapabilitiesResponse {
  ide: "jetbrains" | "vscode" | "none";
  hover: boolean;
  definition: boolean;
  folding: boolean;
  diagnostics: boolean;
  references: boolean;
  nativeDiffEmbed: boolean;
  indexing?: boolean;
}

export interface FoldRange {
  start_line: number;
  end_line: number;
  kind: "function" | "class" | "control" | "block" | "imports" | "comment" | "region" | string;
  label?: string | null;
}

export interface IdeFoldingResponse {
  ranges: FoldRange[];
  source: "ide" | "ast" | "heuristic";
  indexing?: boolean;
}

export interface IdeSourceTarget {
  repoRelPath?: string | null;
  absPath: string;
  line: number;
  column: number;
}

export type IdeSymbolKind =
  | "function"
  | "method"
  | "struct"
  | "class"
  | "interface"
  | "trait"
  | "enum"
  | "type"
  | "field"
  | "variable"
  | "constant"
  | "module"
  | "macro"
  | "other";

export type IdeDiagnosticTag = "unnecessary" | "deprecated";

export interface IdeHoverResponse {
  signature?: string | null;
  docsHtml?: string | null;
  docsMarkdown?: string | null;
  symbolName?: string | null;
  symbolKind?: IdeSymbolKind | null;
  isAtDefinition?: boolean;
  hasDefinition?: boolean;
  externalUrls?: string[];
  sourceTarget?: IdeSourceTarget | null;
  indexing?: boolean;
}

export interface IdeDefinitionTarget {
  repoRelPath?: string | null;
  absPath: string;
  line: number;
  column: number;
  symbolName?: string | null;
  previewStartLine?: number;
  previewLines?: string[];
  previewTruncated?: boolean;
}

export interface IdeDefinitionResponse {
  targets: IdeDefinitionTarget[];
  indexing?: boolean;
}

export interface IdeDiagnostic {
  line: number;
  startCol: number;
  endCol: number;
  severity: "error" | "warning" | "info";
  message: string;
  source?: string | null;
  tags?: IdeDiagnosticTag[];
}

export interface IdeDiagnosticsResponse {
  diagnostics: IdeDiagnostic[];
  indexing?: boolean;
}

export interface IdeReferenceMatch {
  repoRelPath?: string | null;
  absPath: string;
  line: number;
  column: number;
  snippet: string;
}

export interface IdeReferencesResponse {
  symbol: string;
  references: IdeReferenceMatch[];
  truncated: boolean;
  indexing?: boolean;
}
