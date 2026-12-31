export type NoiseClass = "hand_written" | "generated" | "bulk_data";

export type FileRole =
  | "migration"
  | "schema_or_contract"
  | "test"
  | "config"
  | "docs"
  | "source";

export type ChapterKind = "feature" | "mechanical" | "unassigned" | "sensitive";

export type RiskLevel = "low" | "medium" | "high";

export type EdgeKind = "static" | "semantic";

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export type ExplainMode = "auto" | "example" | "diagram" | "interactive_html" | "ask";

export type ExplainUiMode = ExplainMode | "slides";

export type ExplainDepth = "guided" | "senior";

export interface VerificationQuestion {
  id: string;
  question: string;
  risk_area?: string;
  hunk_ids: string[];
}

export interface DriftAlert {
  title: string;
  detail: string;
  rule_source?: string;
  severity?: string;
  hunk_ids: string[];
}

export interface CallSiteMatch {
  rel_path: string;
  line: number;
  snippet: string;
  in_diff: boolean;
}

export interface SymbolCallSites {
  symbol: string;
  total_callers: number;
  outside_diff_count: number;
  truncated: boolean;
  callers: CallSiteMatch[];
}

export interface RepoMapModule {
  id: string;
  label: string;
  file_count: number;
  recent_commits: number;
  heat: "hot" | "warm" | "cool" | string;
  sample_files: string[];
  context_files: string[];
}

export interface RepoMapEdge {
  from_module: string;
  to_module: string;
  weight: number;
}

export interface RepoMap {
  repo_name: string;
  total_files: number;
  truncated: boolean;
  modules: RepoMapModule[];
  edges: RepoMapEdge[];
}

export interface ContextFileStatus {
  rel_path: string;
  kind: "ai_rules" | "docs" | "readme" | "ignore" | string;
  bytes: number;
  last_updated_unix: number | null;
  commits_since_update: number;
  status: "fresh" | "stale" | string;
}

export interface ModuleContextCoverage {
  module: string;
  has_context: boolean;
  recent_commits: number;
  status: "covered" | "missing" | string;
}

export interface RepoContextHealth {
  repo_name: string;
  files: ContextFileStatus[];
  modules: ModuleContextCoverage[];
  fresh_count: number;
  stale_count: number;
  missing_module_count: number;
  config_file?: string | null;
}

export interface RepoIndexStats {
  total_files: number;
  total_defs: number;
  total_refs: number;
  languages: string[];
}

export interface IndexSyncReport {
  total_files: number;
  reparsed_files: number;
  cached_files: number;
  removed_files: number;
  total_defs: number;
  total_refs: number;
  languages: string[];
  elapsed_ms: number;
}

export interface DocDriftFinding {
  doc_path: string;
  line: number;
  kind: "missing_file" | "missing_symbol" | string;
  reference: string;
  detail: string;
  suggestion?: string | null;
}

export interface DocDriftReport {
  checked_docs: number;
  verified_refs: number;
  findings: DocDriftFinding[];
  llm_tokens_used: number;
  index_stats: RepoIndexStats;
}

export interface ExternalCallerSite {
  repo_id: string;
  file_path: string;
  line: number;
  snippet: string;
}

export interface ExternalCallerGroup {
  symbol: string;
  repo_id: string;
  defined_in: string;
  callers: ExternalCallerSite[];
}

export interface BlastRadiusResponse {
  groups: ExternalCallerGroup[];
  total_external_callers: number;
  index_stats: RepoIndexStats;
}

export interface ContextSyncResponse {
  target_file: string;
  suggested_markdown: string;
  used_ai: boolean;
}

export interface WalkthroughLine {
  line_number: number;
  text: string;
  kind: "add" | "del" | "ctx" | string;
}

export interface WalkthroughStep {
  id: string;
  start_line: number;
  end_line: number;
  title: string;
  badge: string;
  explanation: string;
  file_path?: string | null;
}

export interface WalkthroughRequest {
  repo_id: string;
  file_path: string;
  scope?: "diff" | "full" | "trace";
  depth?: ExplainDepth;
  provider?: string;
  model?: string;
}

export interface WalkthroughResponse {
  repo_id: string;
  file_path: string;
  scope: "diff" | "full" | "trace" | string;
  lines: WalkthroughLine[];
  steps: WalkthroughStep[];
  used_ai: boolean;
  mermaid_sequence?: string | null;
}

export interface RepoEntrypoint {
  rel_path: string;
  kind: string;
  label: string;
}

export interface TourChapter {
  id: string;
  title: string;
  stage: number;
  summary: string;
  files: string[];
  deps: string[];
}

export interface FileGitNote {
  rel_path: string;
  commit_subject: string;
}

export interface ArchitecturalTour {
  repo_name: string;
  preset: string;
  focus_prefix?: string | null;
  entrypoints: RepoEntrypoint[];
  chapters: TourChapter[];
  selected_files: string[];
  git_notes: FileGitNote[];
  index_stats: RepoIndexStats;
}

export interface TaskFileHit {
  rel_path: string;
  reason: string;
  symbols: string[];
}

export interface CommitHint {
  short_sha: string;
  subject: string;
}

export interface TaskLocateResponse {
  query: string;
  files: TaskFileHit[];
  test_files: string[];
  similar_commits: CommitHint[];
}

export interface ExploreStartResponse {
  review_id: string;
  tour: ArchitecturalTour;
}

export interface BulkSummary {
  added_lines: number;
  removed_lines: number;
  is_binary: boolean;
  detected_statements_or_keys: string[];
  head_preview: string[];
  tail_preview: string[];
  summary_note: string;
}

export interface HunkEntry {
  id: string;
  content_hash: string;
  repo_id: string;
  file_path: string;
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  header: string;
  context_hint: string | null;
  added_lines: number;
  removed_lines: number;
  is_bulk_placeholder: boolean;
  lines: string[];
}

export interface FileEntry {
  repo_id: string;
  rel_path: string;
  old_path: string | null;
  status: FileStatus;
  role: FileRole;
  noise: NoiseClass;
  is_sensitive: boolean;
  is_binary: boolean;
  added_lines: number;
  removed_lines: number;
  head_line_count?: number | null;
  bulk_summary: BulkSummary | null;
  hunks: HunkEntry[];
}

export interface RepoInfo {
  repo_id: string;
  root: string;
  branch: string | null;
  range_label: string;
  stream_key: string;
  pr_url: string | null;
  is_readonly_cache: boolean;
}

export interface HunkLedger {
  repos: RepoInfo[];
  files: FileEntry[];
}

export interface DecisionCard {
  title: string;
  rationale: string;
  hunk_ids: string[];
}

export interface Chapter {
  id: string;
  order: number;
  title: string;
  risk: RiskLevel;
  kind: ChapterKind;
  summary: string;
  key_decisions: DecisionCard[];
  verification_questions?: VerificationQuestion[];
  drift_alerts?: DriftAlert[];
  hunk_ids: string[];
  spec_refs: string[];
}

export interface ChapterEdge {
  from_chapter: string;
  to_chapter: string;
  kind: EdgeKind;
  label: string;
}

export interface SpecTraceItem {
  requirement: string;
  status: string;
  chapter_ids: string[];
}

export interface CoverageStats {
  total_handwritten_hunks: number;
  assigned_handwritten_hunks: number;
  folded_noise_files: number;
}

export interface ReviewPlan {
  schema_version: number;
  strategy: string;
  overview: string;
  chapters: Chapter[];
  edges: ChapterEdge[];
  spec_traceability: SpecTraceItem[];
  orphan_hunk_ids: string[];
  unassigned_hunk_ids: string[];
  coverage_stats: CoverageStats;
}

export interface ReviewNoteDraft {
  chapter_id?: string | null;
  hunk_id?: string | null;
  content_hash?: string | null;
  repo_id?: string | null;
  file_path?: string | null;
  line_start?: number | null;
  line_end?: number | null;
  body: string;
  severity?: string | null;
}

export interface ReviewNote {
  id: string;
  session_id: string;
  repo_stream_key: string;
  origin_note_id?: string | null;
  chapter_id: string | null;
  hunk_id: string | null;
  content_hash: string | null;
  repo_id: string | null;
  file_path: string | null;
  line_start: number | null;
  line_end: number | null;
  body: string;
  severity: string | null;
  resolved: boolean;
  created_at: number;
}

export interface ExplainPayload {
  format: ExplainMode;
  markdown: string | null;
  mermaid: string | null;
  sanitized_html: string | null;
  widget_url?: string | null;
  cached: boolean;
}

export interface HydratedContextItem {
  id: string;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  source: "ide" | "ast" | string;
  snippet: string;
  est_tokens: number;
}

export interface HydrateContextRequest {
  repo_id: string;
  file_path: string;
  selected_text: string;
  symbol_query?: string;
  exclude_ids?: string[];
  budget_tokens?: number;
}

export interface HydrateContextResponse {
  symbols: HydratedContextItem[];
  skipped_sensitive: number;
  budget_tokens: number;
  used_tokens: number;
}

export interface ExplainRequest {
  repo_id: string;
  file_path: string;
  content_hash?: string | null;
  start_line: number;
  end_line: number;
  selected_text: string;
  mode: ExplainMode;
  chapter_summary?: string | null;
  symbol_name?: string | null;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  question?: string | null;
  follow_up?: string | null;
  prior_markdown?: string | null;
  prior_mermaid?: string | null;
  prior_html?: string | null;
  refresh?: boolean;
  depth?: ExplainDepth;
  hydrated_context?: HydratedContextItem[];
}

export interface FileSummaryRequest {
  repo_id: string;
  file_path: string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  refresh?: boolean;
  depth?: ExplainDepth;
  hydrated_context?: HydratedContextItem[];
}

export interface FileSummaryResponse {
  summary: string;
  cached: boolean;
  usage?: AiUsage | null;
}

export interface AiUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  prompt_bytes: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AskChatRequest {
  repo_id: string;
  file_path: string;
  content_hash?: string | null;
  start_line: number;
  end_line: number;
  selected_text: string;
  chapter_summary?: string | null;
  symbol_name?: string | null;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  session_id?: string | null;
  messages: ChatMessage[];
  depth?: ExplainDepth;
  hydrated_context?: HydratedContextItem[];
}

export interface AskChatResponse {
  reply: string;
  usage: AiUsage;
  provider: string;
  model: string;
  session_id?: string | null;
}

export interface AnalyzeOptions {
  strategy: string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  refresh?: boolean;
  exclude_globs?: string[];
}

export interface SessionState {
  session_id: string;
  ledger: HunkLedger;
  reviewed_hashes: string[];
  plan: ReviewPlan | null;
  notes: ReviewNote[];
  changed_notes: ReviewNote[];
  editor_uri_template: string;
}

export type AnalysisState = "idle" | "running" | "complete" | "failed";

export interface SessionResponse extends SessionState {
  active_strategy: string;
  active_provider: string;
  active_model?: string | null;
  active_effort?: string | null;
  auto_provider: string | null;
  review_id: string;
  verification_parent?: ReviewVersionLink | null;
  verification_versions?: ReviewVersionLink[];
  title: string;
  revision: number;
  analysis_state: AnalysisState;
  exclude_globs?: string[];
  ignore_whitespace?: boolean;
}

export interface ReviewVersionLink {
  review_id: string;
  title: string;
}

export interface ModelInfo {
  id: string;
  label: string;
  detail?: string | null;
}

export interface ProviderModels {
  provider: string;
  available: boolean;
  supports_live_list: boolean;
  models: ModelInfo[];
  hint: string;
  source?: string | null;
  error?: string | null;
}

export interface FileContextQuery {
  repo_id: string;
  path: string;
  side?: "old" | "base" | "head" | "head_commit";
  start_line?: number;
  end_line?: number;
  full_diff?: boolean;
}

export interface FileContextResponse {
  repo_id: string;
  path: string;
  side: string;
  start_line: number;
  end_line: number;
  is_binary: boolean;
  full_diff: boolean;
  total_lines?: number | null;
  lines: string[];
  diff_lines: string[];
}

export interface HunkStatusResponse {
  content_hash: string;
  reviewed: boolean;
}

export interface ChapterReviewedResponse {
  chapter_id: string;
  reviewed: boolean;
  updated_count: number;
}

export interface UpdateNoteRequest {
  body?: string;
  resolved?: boolean;
}

export interface ResolveAllNotesResponse {
  resolved_count: number;
}

export interface DeleteNoteResponse {
  deleted: boolean;
  id: string;
}

export interface ExportPromptResponse {
  prompt: string;
}

export interface ExportMarkdownResponse {
  markdown: string;
}

export interface RerunResponse {
  status: string;
  strategy: string;
  provider: string;
  plan: ReviewPlan | null;
  revision?: number;
}

export interface VerificationReport {
  dropped_phantom_hunks: number;
  deduped_hunks: number;
  rescued_unassigned_hunks: number;
  dropped_invalid_edges: number;
  merged_overflow_chapters: number;
}

export interface AnalysisMetrics {
  strategy: string;
  provider: string;
  wall_ms: number;
  ast_ms: number;
  map_ms: number;
  reduce_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  prompt_bytes: number;
  repair_retries: number;
  rescued_hunks: number;
}

export type AnalysisProgress =
  | { Stage: string }
  | { BatchStarted: { index: number; total: number } }
  | { BatchDone: { index: number; total: number } }
  | "Synthesizing"
  | "Verifying"
  | { Usage: { input_tokens: number; output_tokens: number; prompt_bytes: number } }
  | { Log: string }
  | {
      Complete: {
        plan: ReviewPlan;
        report: VerificationReport;
        metrics: AnalysisMetrics;
      };
    }
  | { Failed: string };

export interface HealthResponse {
  api_version: number;
  server_version: string;
  embed_ui: boolean;
  open_reviews: number;
  providers: string[];
}

export interface CliUpgradeResponse {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  upgraded: boolean;
  supported: boolean;
  binary_path: string | null;
  message: string;
}

export interface PromptItem {
  id: string;
  category: string;
  name: string;
  description: string;
  structured: boolean;
  variables: string[];
  default_template: string;
  override_template: string | null;
  effective_template: string;
}

export interface PromptsResponse {
  prompts: PromptItem[];
}
