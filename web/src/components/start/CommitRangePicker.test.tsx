import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommitRangePicker } from "./CommitRangePicker";
import type { CommitPage, CommitSummary } from "../../types/start";

const sampleCommits: CommitSummary[] = [
  {
    sha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
    short_sha: "aaaa111",
    subject: "polish focus bar icons",
    author: "Alice",
    unix_time: Math.floor(Date.now() / 1000) - 600,
    refs: ["HEAD -> main"],
  },
  {
    sha: "bbbb2222cccc3333dddd4444eeee5555ffff6666",
    short_sha: "bbbb222",
    subject: "add dynamic commit picker",
    author: "Bob",
    unix_time: Math.floor(Date.now() / 1000) - 3600,
    refs: [],
  },
  {
    sha: "cccc3333dddd4444eeee5555ffff666600007777",
    short_sha: "cccc333",
    subject: "release prep",
    author: "Alice",
    unix_time: Math.floor(Date.now() / 1000) - 86400,
    refs: ["v0.3.0"],
  },
];

describe("CommitRangePicker", () => {
  it("supports direct custom range input and include uncommitted toggle", () => {
    const onChange = vi.fn();
    render(
      <CommitRangePicker
        repoName="hunkweave"
        range="HEAD~2..HEAD"
        includeUncommitted={false}
        initialCommits={sampleCommits}
        onChange={onChange}
      />
    );

    fireEvent.change(screen.getByLabelText("Commit range"), {
      target: { value: "v0.3.0..HEAD" },
    });
    expect(onChange).toHaveBeenCalledWith({
      range: "v0.3.0..HEAD",
      include_uncommitted: false,
    });

    fireEvent.click(screen.getByLabelText("Also include uncommitted changes"));
    expect(onChange).toHaveBeenCalledWith({
      range: "HEAD~2..HEAD",
      include_uncommitted: true,
    });
  });

  it("opens a dialog, selects a 2-click draft range, paginates, switches operator, and applies only on Apply range", async () => {
    const page2Commit: CommitSummary = {
      sha: "dddd4444eeee5555ffff66660000777711118888",
      short_sha: "dddd444",
      subject: "older commit",
      author: "Cara",
      unix_time: Math.floor(Date.now() / 1000) - 172800,
      refs: [],
    };
    const onListCommits = vi.fn(
      async ({ offset = 0 }: { query?: string; offset?: number; limit?: number }): Promise<CommitPage> =>
        offset === 0
          ? { commits: sampleCommits, has_more: true }
          : { commits: [page2Commit], has_more: false }
    );
    const onChange = vi.fn();

    render(
      <CommitRangePicker
        repoName="hunkweave"
        range="HEAD~1..HEAD"
        includeUncommitted={false}
        initialCommits={[]}
        onListCommits={onListCommits}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Pick commits…" }));
    expect(screen.getByRole("dialog", { name: "Pick commit range" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("polish focus bar icons")).toBeInTheDocument());
    expect(onListCommits).toHaveBeenCalledWith({ query: undefined, offset: 0, limit: 25 });

    // Tag preset appears from refs
    expect(screen.getByRole("button", { name: "Since v0.3.0" })).toBeInTheDocument();

    // Two-click range selection updates draft preview without mutating parent yet
    fireEvent.click(screen.getByRole("option", { name: /aaaa111/ }));
    expect(screen.getByTestId("commit-picker-range-preview")).toHaveTextContent("aaaa111^..aaaa111");
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("option", { name: /cccc333/ }));
    expect(screen.getByTestId("commit-picker-range-preview")).toHaveTextContent("cccc333^..aaaa111");
    expect(onChange).not.toHaveBeenCalled();

    // Load more commits
    fireEvent.click(screen.getByRole("button", { name: "Load more commits" }));
    await waitFor(() => expect(screen.getByText("older commit")).toBeInTheDocument());
    expect(onListCommits).toHaveBeenLastCalledWith({ query: undefined, offset: 3, limit: 25 });

    // Operator switcher updates draft range
    fireEvent.click(screen.getByRole("button", { name: "..." }));
    expect(screen.getByTestId("commit-picker-range-preview")).toHaveTextContent("cccc333^...aaaa111");

    // Apply commits the draft range and closes the dialog
    fireEvent.click(screen.getByRole("button", { name: "Apply range" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      range: "cccc333^...aaaa111",
      include_uncommitted: false,
    });
    expect(screen.queryByRole("dialog", { name: "Pick commit range" })).not.toBeInTheDocument();
  });

  it("discards draft changes when cancelled and toggles Include oldest caret", () => {
    const onChange = vi.fn();
    render(
      <CommitRangePicker
        range="cccc333^..aaaa111"
        includeUncommitted={false}
        initialCommits={sampleCommits}
        onChange={onChange}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Pick commits…" }));
    fireEvent.click(screen.getByLabelText("Include oldest (^)"));
    expect(screen.getByTestId("commit-picker-range-preview")).toHaveTextContent("cccc333..aaaa111");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Pick commit range" })).not.toBeInTheDocument();
  });
});
