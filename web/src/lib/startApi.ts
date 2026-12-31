import { fetchProviderModels, requestJson } from "./api";
import type {
  ArchitecturalTour,
  DocDriftReport,
  ExploreStartResponse,
  FileEntry,
  IndexSyncReport,
  RepoContextHealth,
  RepoMap,
  TaskLocateResponse,
} from "../types/api";
import type {
  CommitPage,
  DiffSize,
  ForkContextPreview,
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
  ReviewContextItem,
} from "../types/start";

export interface StartApi {
  getContext(): Promise<StartContext>;
  listRepos(): Promise<RepoSummary[]>;
  addRepo(path: string): Promise<RepoSummary>;
  forgetRepo(path: string): Promise<{ forgotten: boolean }>;
  inspectRepo(path: string): Promise<RepoDetail>;
  listRepoCommits?(
    path: string,
    opts?: { query?: string; offset?: number; limit?: number }
  ): Promise<CommitPage>;
  previewRepo(path: string, scope: ScopeChoice): Promise<DiffSize>;
  listGroups(): Promise<GroupItem[]>;
  createGroup(name: string, repoPaths: string[]): Promise<GroupItem>;
  updateGroup(id: string, name: string, repoPaths: string[]): Promise<GroupItem>;
  deleteGroup(id: string): Promise<{ deleted: boolean }>;
  previewStart(req: PreviewRequest): Promise<StartPreview>;
  start(req: StartRequest): Promise<{ review_id: string }>;
  getContextDraft(): Promise<ReviewContextItem[]>;
  saveContextDraft(contextItems: ReviewContextItem[]): Promise<ReviewContextItem[]>;
  previewContextFork(id: string, contextItems: ReviewContextItem[]): Promise<ForkContextPreview>;
  startContextFork(
    id: string,
    contextItems: ReviewContextItem[],
    fingerprint: string
  ): Promise<{ review_id: string }>;
  listRecent(query?: string): Promise<RecentReviewItem[]>;
  renameRecent(id: string, title: string): Promise<{ renamed: boolean }>;
  deleteRecent(id: string): Promise<{ deleted: boolean }>;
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
  getRepoMap?(path: string): Promise<RepoMap>;
  getContextHealth?(path: string): Promise<RepoContextHealth>;
  getDocDrift?(path: string): Promise<DocDriftReport>;
  syncIndex?(path: string): Promise<IndexSyncReport>;
  previewExplore?(req: {
    repo_path: string;
    focus_prefix?: string;
    preset?: string;
  }): Promise<ArchitecturalTour>;
  locateExploreTask?(req: {
    repo_path: string;
    query: string;
  }): Promise<TaskLocateResponse>;
  startExplore?(req: {
    repo_path: string;
    focus_prefix?: string;
    preset?: string;
  }): Promise<ExploreStartResponse>;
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
    listRepoCommits: (path, opts) =>
      requestJson<CommitPage>(
        "/api/repos/commits",
        post({
          path,
          query: opts?.query,
          offset: opts?.offset ?? 0,
          limit: opts?.limit ?? 25,
        })
      ),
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
    getContextDraft: async () =>
      (await requestJson<{ context_items: ReviewContextItem[] }>("/api/start/draft")).context_items,
    saveContextDraft: async (contextItems) =>
      (
        await requestJson<{ context_items: ReviewContextItem[] }>("/api/start/draft", {
          method: "PUT",
          body: JSON.stringify({ context_items: contextItems }),
        })
      ).context_items,
    previewContextFork: (id, contextItems) =>
      requestJson<ForkContextPreview>(`${review(id)}/fork/preview`, {
        method: "POST",
        body: JSON.stringify({ context_items: contextItems }),
      }),
    startContextFork: (id, contextItems, fingerprint) =>
      requestJson<{ review_id: string }>(`${review(id)}/fork`, {
        method: "POST",
        body: JSON.stringify({ context_items: contextItems, fingerprint }),
      }),
    listRecent: (query) =>
      requestJson<RecentReviewItem[]>(query ? `/api/recent?q=${encodeURIComponent(query)}` : "/api/recent"),
    renameRecent: (id, title) =>
      requestJson<{ renamed: boolean }>(`/api/recent/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }),
    deleteRecent: (id) =>
      requestJson<{ deleted: boolean }>(
        `/api/recent/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      ),
    closeReview: (id) => requestJson<{ closed: boolean }>(review(id), { method: "DELETE" }),
    refreshReview: (id) => requestJson<{ revision: number }>(`${review(id)}/refresh`, { method: "POST" }),
    lookupPr: (pr, repoPath) => requestJson<PrPreview>("/api/prs/lookup", post({ pr, repo_path: repoPath })),
    listOpenPrs: (path) => requestJson<OpenPr[]>("/api/prs/open", post({ path })),
    getProviderModels: (provider, refresh = false) => fetchProviderModels(provider, refresh),
    previewFileDiff: (req) => requestJson<{ file: FileEntry }>("/api/start/preview/file", post(req)),
    getRepoMap: (path) =>
      requestJson<RepoMap>(`/api/start/repo-map?${new URLSearchParams({ path }).toString()}`),
    getContextHealth: (path) =>
      requestJson<RepoContextHealth>(
        `/api/start/context-health?${new URLSearchParams({ path }).toString()}`
      ),
    getDocDrift: (path) =>
      requestJson<DocDriftReport>(
        `/api/start/context-drift?${new URLSearchParams({ path }).toString()}`
      ),
    syncIndex: (path) =>
      requestJson<IndexSyncReport>(
        `/api/start/index/sync?${new URLSearchParams({ path }).toString()}`,
        { method: "POST" }
      ),
    previewExplore: (req) => requestJson<ArchitecturalTour>("/api/start/explore/preview", post(req)),
    locateExploreTask: (req) =>
      requestJson<TaskLocateResponse>("/api/start/explore/locate", post(req)),
    startExplore: (req) => requestJson<ExploreStartResponse>("/api/start/explore/start", post(req)),
  };
}

export const startApi: StartApi = createStartApi();
