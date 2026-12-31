import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StartApi } from "../../lib/startApi";
import type { ArchitecturalTour, TaskLocateResponse } from "../../types/api";
import { ExploreCodebasePanel } from "./ExploreCodebasePanel";

const TOUR: ArchitecturalTour = {
  repo_name: "demo",
  preset: "arch",
  entrypoints: [{ rel_path: "Cargo.toml", kind: "manifest", label: "Rust workspace" }],
  chapters: [
    {
      id: "entry",
      title: "1. Entrypoints & Boot",
      stage: 1,
      summary: "Boot entrypoints",
      files: ["src/main.rs"],
      deps: [],
    },
  ],
  selected_files: ["src/main.rs"],
  git_notes: [],
  index_stats: {
    total_files: 12,
    total_defs: 34,
    total_refs: 80,
    languages: ["rust"],
  },
};

const LOCATE: TaskLocateResponse = {
  query: "doc drift",
  files: [
    {
      rel_path: "src/doc_drift.rs",
      reason: "Defines check_doc_drift",
      symbols: ["check_doc_drift"],
    },
  ],
  test_files: ["tests/drift_test.rs"],
  similar_commits: [{ short_sha: "abc1234", subject: "add doc drift check" }],
};

describe("ExploreCodebasePanel", () => {
  it("previews architectural tour, locates task files, and starts exploring", async () => {
    const api = {
      previewExplore: vi.fn(async () => TOUR),
      locateExploreTask: vi.fn(async () => LOCATE),
      startExplore: vi.fn(async () => ({ review_id: "exp-1", tour: TOUR })),
    } as unknown as StartApi;
    const onOpenedReview = vi.fn();

    render(
      <ExploreCodebasePanel
        api={api}
        repos={[{ path: "/repo/demo", name: "demo", branch: "main", missing: false, error: null }]}
        onOpenedReview={onOpenedReview}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("1. Entrypoints & Boot")).toBeInTheDocument();
    });
    expect(screen.getByText("Cargo.toml")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /Where Do I Change X/i }));
    fireEvent.change(screen.getByRole("textbox", { name: "Describe task or feature" }), {
      target: { value: "doc drift" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Locate" }));

    await waitFor(() => {
      expect(screen.getByTestId("locate-results")).toHaveTextContent("src/doc_drift.rs");
    });
    expect(screen.getByText("tests/drift_test.rs")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Start Exploring" }));
    await waitFor(() => {
      expect(onOpenedReview).toHaveBeenCalledWith("exp-1");
    });
  });
});
