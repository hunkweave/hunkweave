import { useEffect, useState } from "react";
import type { StartApi } from "../../lib/startApi";
import type { ArchitecturalTour, TaskLocateResponse } from "../../types/api";
import type { RepoSummary } from "../../types/start";
import { Badge, Button, InlineAlert, Input, LoadingState, RadioGroup, Select } from "../ui";
import { IconArrowRight, IconBook, IconGitBranch, IconSearch } from "../ui/Icons";

export interface ExploreCodebasePanelProps {
  api: StartApi;
  repos: RepoSummary[];
  onOpenedReview: (reviewId: string) => void;
}

type ExplorePreset = "arch" | "onboarding" | "locate";

/**
 * Start Screen "Explore Codebase" panel (NR-016 Phase 3).
 * Opens any repository, crate, or folder into a non-breaking reading tour with zero git diff required.
 */
export function ExploreCodebasePanel({
  api,
  repos,
  onOpenedReview,
}: ExploreCodebasePanelProps) {
  const validRepos = repos.filter((r) => !r.missing);
  const [repoPath, setRepoPath] = useState(validRepos[0]?.path ?? "");
  const [focusPrefix, setFocusPrefix] = useState("");
  const [preset, setPreset] = useState<ExplorePreset>("arch");
  const [tour, setTour] = useState<ArchitecturalTour | null>(null);
  const [loadingTour, setLoadingTour] = useState(false);
  const [tourError, setTourError] = useState<string | null>(null);
  const [taskQuery, setTaskQuery] = useState("");
  const [locating, setLocating] = useState(false);
  const [located, setLocated] = useState<TaskLocateResponse | null>(null);
  const [locateError, setLocateError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (!repoPath && validRepos[0]?.path) {
      setRepoPath(validRepos[0].path);
    }
  }, [repoPath, validRepos]);

  const loadPreview = async () => {
    if (!repoPath || !api.previewExplore) return;
    setLoadingTour(true);
    setTourError(null);
    try {
      const res = await api.previewExplore({
        repo_path: repoPath,
        focus_prefix: focusPrefix.trim() || undefined,
        preset,
      });
      setTour(res);
    } catch (err) {
      setTourError(err instanceof Error ? err.message : "Could not build exploration tour");
    } finally {
      setLoadingTour(false);
    }
  };

  useEffect(() => {
    if (repoPath && api.previewExplore) {
      void loadPreview();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPath]);

  const runLocate = async () => {
    const q = taskQuery.trim();
    if (!q || !repoPath || !api.locateExploreTask) return;
    setLocating(true);
    setLocateError(null);
    try {
      const res = await api.locateExploreTask({ repo_path: repoPath, query: q });
      setLocated(res);
    } catch (err) {
      setLocateError(err instanceof Error ? err.message : "Task search failed");
    } finally {
      setLocating(false);
    }
  };

  const handleStart = async () => {
    if (!repoPath || !api.startExplore) return;
    setStarting(true);
    setTourError(null);
    try {
      const res = await api.startExplore({
        repo_path: repoPath,
        focus_prefix: focusPrefix.trim() || undefined,
        preset,
      });
      onOpenedReview(res.review_id);
    } catch (err) {
      setTourError(err instanceof Error ? err.message : "Could not open exploration session");
    } finally {
      setStarting(false);
    }
  };

  if (validRepos.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-5 text-center text-xs text-[var(--hw-muted)]">
        Add a repository in the <strong>Repositories</strong> tab first to explore its architecture and flows.
      </div>
    );
  }

  return (
    <section
      data-testid="explore-codebase-panel"
      className="space-y-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4 shadow-2xs"
    >
      <div className="space-y-2.5 text-xs">
        <div className="grid grid-cols-[6.5rem_1fr] items-center gap-2">
          <label htmlFor="explore-repo-select" className="font-medium text-[var(--hw-text-secondary)]">
            Repository
          </label>
          <Select
            id="explore-repo-select"
            value={repoPath}
            onChange={setRepoPath}
            className="w-full font-mono"
            options={validRepos.map((r) => ({ value: r.path, label: r.name }))}
          />
        </div>
        <div className="grid grid-cols-[6.5rem_1fr] items-center gap-2">
          <label htmlFor="explore-focus-input" className="font-medium text-[var(--hw-text-secondary)]">
            Focus folder
          </label>
          <div className="flex items-center gap-1.5">
            <Input
              id="explore-focus-input"
              mono
              value={focusPrefix}
              onChange={(e) => setFocusPrefix(e.target.value)}
              placeholder="Entire repository (or e.g. crates/hunkweave-server)"
              className="flex-1"
            />
            <Button variant="secondary" size="sm" loading={loadingTour} onClick={() => void loadPreview()}>
              Preview
            </Button>
          </div>
        </div>
      </div>

      <RadioGroup
        variant="cards"
        ariaLabel="Exploration preset"
        value={preset}
        onChange={(next) => setPreset(next as ExplorePreset)}
        options={[
          {
            value: "arch",
            label: "Architectural Tour",
            description: "Entrypoints → API → Core → Storage",
            icon: <IconGitBranch className="h-3.5 w-3.5 shrink-0" />,
          },
          {
            value: "onboarding",
            label: "Day 1 Onboarding",
            description: "3-stage reading track for new devs",
            icon: <IconBook className="h-3.5 w-3.5 shrink-0" />,
          },
          {
            value: "locate",
            label: "Where Do I Change X?",
            description: "Pinpoint files, tests & commits",
            icon: <IconSearch className="h-3.5 w-3.5 shrink-0" />,
          },
        ]}
      />

      {preset === "locate" && (
        <div className="space-y-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-3">
          <div className="flex items-center gap-2">
            <Input
              aria-label="Describe task or feature"
              value={taskQuery}
              onChange={(e) => setTaskQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void runLocate();
                }
              }}
              placeholder="e.g. add a new route for doc drift checks"
              className="flex-1"
            />
            <Button
              variant="primary"
              size="sm"
              loading={locating}
              disabled={!taskQuery.trim()}
              onClick={() => void runLocate()}
            >
              Locate
            </Button>
          </div>
          {locateError && <InlineAlert tone="danger">{locateError}</InlineAlert>}
          {located && (
            <div data-testid="locate-results" className="space-y-1.5 text-[11px]">
              {located.files.length === 0 ? (
                <p className="text-[var(--hw-muted)]">No matching files found for &ldquo;{located.query}&rdquo;.</p>
              ) : (
                located.files.map((hit) => (
                  <div
                    key={hit.rel_path}
                    className="flex items-center justify-between gap-2 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1.5 font-mono"
                  >
                    <span className="truncate text-[var(--hw-text)]">{hit.rel_path}</span>
                    <Badge tone="accent">{hit.reason}</Badge>
                  </div>
                ))
              )}
              {located.test_files.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[var(--hw-muted)]">
                  <span>Matching tests:</span>
                  {located.test_files.map((t) => (
                    <Badge key={t} tone="success" mono>
                      {t}
                    </Badge>
                  ))}
                </div>
              )}
              {located.similar_commits.length > 0 && (
                <div className="space-y-0.5 pt-0.5 text-[var(--hw-muted)]">
                  {located.similar_commits.map((c) => (
                    <div key={c.short_sha} className="truncate font-mono text-[10.5px]">
                      {c.short_sha} · {c.subject}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {loadingTour && !tour && <LoadingState label="Indexing repository & detecting entrypoints…" inline />}
      {tourError && <InlineAlert tone="danger">{tourError}</InlineAlert>}

      {tour && (
        <div className="space-y-2.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-3">
          {tour.entrypoints.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] font-medium text-[var(--hw-muted)]">Entrypoints:</span>
              {tour.entrypoints.slice(0, 6).map((ep) => (
                <Badge key={ep.rel_path} tone="neutral" mono>
                  {ep.rel_path}
                </Badge>
              ))}
            </div>
          )}
          <div className="grid gap-1.5 sm:grid-cols-2">
            {tour.chapters.map((ch) => (
              <div
                key={ch.id}
                className="rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-2"
              >
                <div className="text-xs font-semibold text-[var(--hw-text)]">{ch.title}</div>
                <div className="mt-0.5 text-[10.5px] text-[var(--hw-muted)]">
                  {ch.files.length} key file{ch.files.length === 1 ? "" : "s"}
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hw-border)] pt-2">
            <span className="text-[11px] text-[var(--hw-muted)]">
              SQLite · {tour.index_stats.total_files} indexed files · {tour.selected_files.length} files in tour (0 git diff needed)
            </span>
            <Button
              variant="primary"
              size="sm"
              loading={starting}
              disabled={!api.startExplore || tour.selected_files.length === 0}
              onClick={() => void handleStart()}
              trailingIcon={<IconArrowRight className="h-3.5 w-3.5" />}
            >
              Start Exploring
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
