import { fetchProviderModels, requestJson } from "./api";
import type { FileEntry } from "../types/api";
import type {
  DiffSize,
  GroupItem,
  OpenPr,
  PrPreview,
  ProviderModels,
  RecentReviewItem,
  RepoDetail,
  RepoSummary,
  ScopeChoice,
  StartContext,
  StartPreview,
  PreviewRequest,
  StartRepo,
  StartRequest,
} from "../types/start";

export interface StartApi {
  getContext(): Promise<StartContext>;
  listRepos(): Promise<RepoSummary[]>;
  addRepo(path: string): Promise<RepoSummary>;
  forgetRepo(path: string): Promise<{ forgotten: boolean }>;
  inspectRepo(path: string): Promise<RepoDetail>;
  previewRepo(path: string, scope: ScopeChoice): Promise<DiffSize>;
  listGroups(): Promise<GroupItem[]>;
  createGroup(name: string, repoPaths: string[]): Promise<GroupItem>;
  updateGroup(id: string, name: string, repoPaths: string[]): Promise<GroupItem>;
  deleteGroup(id: string): Promise<{ deleted: boolean }>;
  previewStart(req: PreviewRequest): Promise<StartPreview>;
  start(req: StartRequest): Promise<{ review_id: string }>;
  listRecent(): Promise<RecentReviewItem[]>;
  closeReview(id: string): Promise<{ closed: boolean }>;
  refreshReview(id: string): Promise<{ revision: number }>;
  lookupPr(pr: string, repoPath: string | null): Promise<PrPreview>;
  listOpenPrs(path: string): Promise<OpenPr[]>;
  getProviderModels?(provider: string, refresh?: boolean): Promise<ProviderModels>;
  previewFileDiff?(req: {
    repos: StartRepo[];
    prs: string[];
    repo_id: string;
    rel_path: string;
  }): Promise<{ file: FileEntry }>;
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

export function createStartApi(): StartApi {
  const review = (id: string) => `/api/r/${encodeURIComponent(id)}`;
  return {
    getContext: () => requestJson<StartContext>("/api/start/context"),
    listRepos: () => requestJson<RepoSummary[]>("/api/repos"),
    addRepo: (path) => requestJson<RepoSummary>("/api/repos", post({ path })),
    forgetRepo: (path) => requestJson<{ forgotten: boolean }>("/api/repos/forget", post({ path })),
    inspectRepo: (path) => requestJson<RepoDetail>("/api/repos/inspect", post({ path })),
    previewRepo: (path, scope) => requestJson<DiffSize>("/api/repos/preview", post({ path, scope })),
    listGroups: () => requestJson<GroupItem[]>("/api/groups"),
    createGroup: (name, repoPaths) =>
      requestJson<GroupItem>("/api/groups", post({ name, repo_paths: repoPaths })),
    updateGroup: (id, name, repoPaths) =>
      requestJson<GroupItem>(`/api/groups/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ name, repo_paths: repoPaths }),
      }),
    deleteGroup: (id) =>
      requestJson<{ deleted: boolean }>(`/api/groups/${encodeURIComponent(id)}`, { method: "DELETE" }),
    previewStart: (req) => requestJson<StartPreview>("/api/start/preview", post(req)),
    start: (req) => requestJson<{ review_id: string }>("/api/start", post(req)),
    listRecent: () => requestJson<RecentReviewItem[]>("/api/recent"),
    closeReview: (id) => requestJson<{ closed: boolean }>(review(id), { method: "DELETE" }),
    refreshReview: (id) => requestJson<{ revision: number }>(`${review(id)}/refresh`, { method: "POST" }),
    lookupPr: (pr, repoPath) => requestJson<PrPreview>("/api/prs/lookup", post({ pr, repo_path: repoPath })),
    listOpenPrs: (path) => requestJson<OpenPr[]>("/api/prs/open", post({ path })),
    getProviderModels: (provider, refresh = false) => fetchProviderModels(provider, refresh),
    previewFileDiff: (req) => requestJson<{ file: FileEntry }>("/api/start/preview/file", post(req)),
  };
}

export const startApi: StartApi = createStartApi();
