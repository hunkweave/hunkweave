import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentPromptModal } from "./AgentPromptModal";
import type { ReviewNote } from "../../types/api";

const sampleNote: ReviewNote = {
  id: "n-1",
  session_id: "rv-1",
  repo_stream_key: "repo#main",
  chapter_id: "ch-1",
  hunk_id: "h-1",
  content_hash: "hash-1",
  repo_id: "repo",
  file_path: "src/store.rs",
  line_start: 42,
  line_end: 42,
  body: "Use `session_id` to isolate **hunk_reviews**.",
  severity: "warning",
  resolved: false,
  created_at: 1700000000,
};

describe("AgentPromptModal rich Markdown rendering", () => {
  it("renders note bodies as Markdown and toggles exported prompts between Rendered and Raw", async () => {
    const onExportPrompt = vi
      .fn()
      .mockResolvedValue("### Fixes\n\n- Update `src/store.rs`");

    render(
      <AgentPromptModal
        open
        notes={[sampleNote]}
        changedNotes={[]}
        onClose={vi.fn()}
        onToggleResolved={vi.fn().mockResolvedValue(undefined)}
        onDeleteNote={vi.fn().mockResolvedValue(undefined)}
        onResolveAll={vi.fn().mockResolvedValue(undefined)}
        onExportPrompt={onExportPrompt}
        onExportMarkdown={vi.fn().mockResolvedValue("")}
      />
    );

    // Note body renders inline <strong> and <code>
    expect(screen.getByText("hunk_reviews").tagName.toLowerCase()).toBe("strong");
    expect(screen.getByText("session_id").tagName.toLowerCase()).toBe("code");

    fireEvent.click(screen.getByRole("button", { name: "Copy Agent Fix Prompt" }));
    await waitFor(() =>
      expect(screen.getByTestId("exported-prompt-rendered")).toBeInTheDocument()
    );
    expect(screen.getByRole("heading", { name: "Fixes" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByRole("textbox")).toHaveValue("### Fixes\n\n- Update `src/store.rs`");
  });
});
