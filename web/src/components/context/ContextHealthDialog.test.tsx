import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DocDriftReport, RepoContextHealth } from "../../types/api";
import { ContextHealthDialog } from "./ContextHealthDialog";

const HEALTH: RepoContextHealth = {
  repo_name: "hunkweave",
  files: [
    {
      rel_path: "AGENTS.md",
      kind: "ai_rules",
      bytes: 400,
      last_updated_unix: null,
      commits_since_update: 0,
      status: "fresh",
    },
  ],
  modules: [],
  fresh_count: 1,
  stale_count: 0,
  missing_module_count: 0,
  config_file: ".hunkweave.toml",
};

describe("ContextHealthDialog doc drift check", () => {
  it("shows 0-token clean banner when no drift findings exist", async () => {
    const cleanDrift: DocDriftReport = {
      checked_docs: 1,
      verified_refs: 12,
      findings: [],
      llm_tokens_used: 0,
      index_stats: {
        total_files: 42,
        total_defs: 120,
        total_refs: 310,
        languages: ["rust", "typescript"],
      },
    };
    render(
      <ContextHealthDialog
        open
        onClose={vi.fn()}
        loadHealth={async () => HEALTH}
        loadDrift={async () => cleanDrift}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("doc-drift-section")).toBeInTheDocument();
    });
    expect(screen.getByText(".hunkweave.toml")).toBeInTheDocument();
    expect(screen.getByText("0 tok")).toBeInTheDocument();
    expect(screen.getByText(/0 LLM tokens needed/i)).toBeInTheDocument();
  });

  it("renders deterministic missing_file and missing_symbol findings", async () => {
    const drifted: DocDriftReport = {
      checked_docs: 1,
      verified_refs: 8,
      findings: [
        {
          doc_path: "AGENTS.md",
          line: 14,
          kind: "missing_file",
          reference: "src/old.rs",
          detail: "References `src/old.rs`, which does not exist in the repository.",
        },
        {
          doc_path: "AGENTS.md",
          line: 22,
          kind: "missing_symbol",
          reference: "GhostPicker",
          detail: "References `GhostPicker`, which is not defined in any indexed source file.",
        },
      ],
      llm_tokens_used: 0,
      index_stats: {
        total_files: 42,
        total_defs: 120,
        total_refs: 310,
        languages: ["rust"],
      },
    };
    render(
      <ContextHealthDialog
        open
        onClose={vi.fn()}
        loadHealth={async () => HEALTH}
        loadDrift={async () => drifted}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("AGENTS.md:14")).toBeInTheDocument();
    });
    expect(screen.getByText("Missing file")).toBeInTheDocument();
    expect(screen.getByText("AGENTS.md:22")).toBeInTheDocument();
    expect(screen.getByText("Missing symbol")).toBeInTheDocument();
  });
});
