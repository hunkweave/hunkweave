import type { AnalysisState, FileRole, NoiseClass, ProviderModels } from "./api";

export type { ProviderModels };

export type UncommittedPart = "all" | "staged" | "unstaged";

export type ScopeChoice =
  | { kind: "uncommitted"; part: UncommittedPart; untracked: boolean }
  | { kind: "branch"; base: string; include_uncommitted: boolean }
  | { kind: "recent"; oldest: string; include_uncommitted: boolean }
  | { kind: "custom"; range: string; include_uncommitted?: boolean };

export interface StartOptions {
  spec_paths: string[];
  intent: string | null;
  strategy: string;
  provider: string | null;
  model: string | null;
  effort?: string | null;
  exclude_globs?: string[];
}

export interface FlagsGiven {
  strategy: boolean;
  provider: boolean;
  model: boolean;
}

export interface ProviderStatus {
  name: string;
  available: boolean;
}

export interface AnalysisChoice {
  strategy: string;
  provider: string | null;
  model: string | null;
  effort?: string | null;
}

export interface StartContext {
  cwd_repo: string | null;
  defaults: StartOptions;
  flags_given: FlagsGiven;
  providers: ProviderStatus[];
  auto_provider: string | null;
  last_analysis: AnalysisChoice | null;
}

export interface RepoSummary {
  path: string;
  name: string;
  branch: string | null;
  missing: boolean;
  error: string | null;
}

export interface CommitSummary {
  sha: string;
  short_sha: string;
  subject: string;
  author: string;
  unix_time: number;
  refs?: string[];
}

export interface CommitPage {
  commits: CommitSummary[];
  has_more: boolean;
}

export interface WorkingState {
  staged: number;
  unstaged: number;
  untracked: number;
}

export interface RepoDetail {
  path: string;
  name: string;
  branch: string | null;
  default_scope: ScopeChoice;
  base_branch: string | null;
  branches: string[];
  recent_commits: CommitSummary[];
  working: WorkingState;
}

export interface DiffSize {
  files: number;
  added: number;
  removed: number;
}

export interface GroupItem {
  id: string;
  name: string;
  repo_paths: string[];
  last_options: StartOptions | null;
}

export interface StartRepo {
  path: string;
  scope: ScopeChoice;
}

export interface StartRequest extends StartOptions {
  repos: StartRepo[];
  /** Canonical PR URLs; a PR review sets the repositories aside. */
  prs: string[];
  group_id: string | null;
  /** The fingerprint of the preview shown; required for an AI start. */
  fingerprint: string | null;
  context_items?: ReviewContextItem[];
}

export interface ReviewContextItem {
  name: string;
  content: string;
}

/** What a preview depends on: analysis choices are shown by the client, not re-collected. */
export interface PreviewRequest {
  repos: StartRepo[];
  prs: string[];
  spec_paths: string[];
  context_items?: ReviewContextItem[];
  exclude_globs?: string[];
}

export interface SendSummary {
  handwritten_files: number;
  handwritten_lines: number;
  generated_files: number;
  bulk_files: number;
  sensitive_files: number;
}

export interface PreviewFileItem {
  repo_id: string;
  repo_name: string;
  rel_path: string;
  role?: FileRole;
  noise: NoiseClass;
  is_sensitive: boolean;
  added: number;
  removed: number;
  excluded: boolean;
}

export interface StartPreview {
  repos: Array<{ path: string } & DiffSize>;
  send: SendSummary;
  commit_subjects: number;
  spec_names: string[];
  /** PR titles and descriptions sent as context. */
  pr_specs: number;
  fingerprint: string;
  files?: PreviewFileItem[];
}

export interface ForkContextPreview {
  preview: StartPreview;
  title: string;
  strategy: string;
}

export interface PrPreview {
  url: string;
  number: number;
  title: string;
  author: string;
  base_ref: string;
  head_ref: string;
  repo_name: string;
  files: number;
  added: number;
  removed: number;
}

export interface OpenPr {
  number: number;
  title: string;
  author: string;
  url: string;
  head_ref: string;
}

export interface RecentRepo {
  name: string;
  path: string;
  scope: ScopeChoice;
  pr_url: string | null;
}

export interface RecentReviewItem {
  id: string;
  title: string;
  repos: RecentRepo[];
  strategy: string;
  last_opened_at: number;
  reviewed: number | null;
  total: number | null;
  open_notes: number | null;
  open: boolean;
}

export type { AnalysisState };
