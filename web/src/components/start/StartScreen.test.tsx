import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../../lib/api";
import { resetIdeBridgeForTests } from "../../lib/ideBridge";
import type { StartApi } from "../../lib/startApi";
import type {
  GroupItem,
  OpenPr,
  PrPreview,
  RecentReviewItem,
  RepoDetail,
  RepoSummary,
  StartContext,
  StartPreview,
} from "../../types/start";
import { StartScreen } from "./StartScreen";

const ALL = { kind: "uncommitted", part: "all", untracked: true } as const;

function makeContext(overrides: Partial<StartContext> = {}): StartContext {
  return {
    cwd_repo: "/r/app",
    defaults: { spec_paths: [], intent: null, strategy: "digest-ai", provider: "auto", model: null },
    flags_given: { strategy: false, provider: false, model: false },
    providers: [
      { name: "claude", available: true },
      { name: "codex", available: true },
    ],
    auto_provider: "claude",
    last_analysis: null,
    ...overrides,
  };
}

const summary = (path: string, name: string): RepoSummary => ({
  path,
  name,
  branch: "main",
  missing: false,
  error: null,
});

const detailFor = (path: string): RepoDetail => ({
  path,
  name: path.split("/").pop() ?? path,
  branch: "main",
  default_scope: ALL,
  base_branch: "main",
  branches: ["main", "dev"],
  recent_commits: [
    { sha: "sha1", short_sha: "s1", subject: "newest", author: "a", unix_time: 1 },
    { sha: "sha2", short_sha: "s2", subject: "older", author: "a", unix_time: 0 },
  ],
  working: { staged: 1, unstaged: 1, untracked: 1 },
});

const PREVIEW: StartPreview = {
  repos: [{ path: "/r/app", files: 3, added: 10, removed: 2 }],
  send: { handwritten_files: 1, handwritten_lines: 12, generated_files: 1, bulk_files: 0, sensitive_files: 1 },
  commit_subjects: 2,
  spec_names: [],
  pr_specs: 0,
  fingerprint: "fp-1",
};

const PR: PrPreview = {
  url: "https://github.com/o/app/pull/7",
  number: 7,
  title: "Fix login",
  author: "octo",
  base_ref: "main",
  head_ref: "fix",
  repo_name: "o/app",
  files: 1,
  added: 1,
  removed: 0,
};

const OPEN_PR: OpenPr = {
  number: 12,
  title: "Add cache",
  author: "ann",
  url: "https://github.com/o/app/pull/12",
  head_ref: "cache",
};

const RECENT: RecentReviewItem = {
  id: "rv-9",
  title: "app uncommitted",
  repos: [{ name: "app", path: "/r/app", scope: ALL, pr_url: null }],
  strategy: "none",
  last_opened_at: 0,
  reviewed: 3,
  total: 10,
  open_notes: 1,
  open: true,
};

function makeApi(
  opts: { context?: StartContext; groups?: GroupItem[]; recent?: RecentReviewItem[] } = {}
): StartApi {
  return {
    getContext: vi.fn().mockResolvedValue(opts.context ?? makeContext()),
    listRepos: vi.fn().mockResolvedValue([summary("/r/app", "app"), summary("/r/web", "web")]),
    addRepo: vi.fn(),
    forgetRepo: vi.fn().mockResolvedValue({ forgotten: true }),
    inspectRepo: vi.fn((path: string) => Promise.resolve(detailFor(path))),
    previewRepo: vi.fn().mockResolvedValue({ files: 3, added: 10, removed: 2 }),
    listGroups: vi.fn().mockResolvedValue(opts.groups ?? []),
    createGroup: vi.fn(),
    updateGroup: vi.fn(),
    deleteGroup: vi.fn(),
    previewStart: vi.fn().mockResolvedValue(PREVIEW),
    start: vi.fn().mockResolvedValue({ review_id: "rv-1" }),
    getContextDraft: vi.fn().mockResolvedValue([]),
    saveContextDraft: vi.fn().mockImplementation(async (items) => items),
    previewContextFork: vi.fn().mockResolvedValue({
      preview: { ...PREVIEW, fingerprint: "fork-fp" },
      title: "app uncommitted (+1 context)",
      strategy: "none",
    }),
    startContextFork: vi.fn().mockResolvedValue({ review_id: "rv-v2" }),
    listRecent: vi.fn().mockResolvedValue(opts.recent ?? []),
    renameRecent: vi.fn().mockResolvedValue({ renamed: true }),
    deleteRecent: vi.fn().mockResolvedValue({ deleted: true }),
    closeReview: vi.fn().mockResolvedValue({ closed: true }),
    refreshReview: vi.fn().mockResolvedValue({ revision: 2 }),
    lookupPr: vi.fn().mockResolvedValue(PR),
    listOpenPrs: vi.fn().mockResolvedValue([OPEN_PR]),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Each act() flushes effects only when it ends, so step until debounce chains settle.
async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
  }
}

async function renderScreen(api: StartApi, navigate = vi.fn()) {
  render(<StartScreen api={api} navigate={navigate} />);
  await flush();
  return navigate;
}

const startButton = () => screen.getByRole("button", { name: /^(Start review|No AI provider)/ });
const strategySelect = () => screen.getByRole("radiogroup", { name: "Strategy" });
const selectedStrategyRadio = () =>
  within(strategySelect()).getByRole("radio", { checked: true });
const selectedStrategyValue = () => selectedStrategyRadio().getAttribute("data-value");
const selectStrategy = (value: string) => {
  const radio = within(strategySelect())
    .getAllByRole("radio")
    .find((el) => el.getAttribute("data-value") === value);
  if (!radio) throw new Error(`Strategy radio not found: ${value}`);
  fireEvent.click(radio);
};
const selectOption = (combobox: HTMLElement, value: string) => {
  fireEvent.click(combobox);
  const listbox = screen.getByRole("listbox");
  const option = within(listbox)
    .getAllByRole("option")
    .find((el) => el.getAttribute("data-value") === value);
  if (!option) throw new Error(`Option not found: ${value}`);
  fireEvent.click(option);
};
const providerSelect = () => screen.getByRole("combobox", { name: "Provider" });
const prField = () => screen.getByRole("textbox", { name: "Pull request" });
const lookUpButton = () => screen.getByRole("button", { name: "Look up" });
const prCards = () => screen.queryAllByTestId("pr-card");
const repoRow = (name: string) => screen.getByRole("checkbox", { name: `Review ${name}` }).closest("li") as HTMLElement;

async function openRecentTab() {
  const tab = screen.queryByRole("tab", { name: /Recent/i });
  if (tab && tab.getAttribute("aria-selected") !== "true") {
    fireEvent.click(tab);
  }
}

async function lookUp(text: string) {
  const prTab = screen.queryByRole("tab", { name: /Pull requests/i });
  if (prTab && prTab.getAttribute("aria-selected") !== "true") {
    fireEvent.click(prTab);
  }
  fireEvent.change(prField(), { target: { value: text } });
  fireEvent.click(lookUpButton());
  await flush();
}

const offlineContext = () => makeContext({ auto_provider: null, defaults: { ...makeContext().defaults, strategy: "none" } });

describe("StartScreen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    delete window.acquireVsCodeApi;
    resetIdeBridgeForTests();
    vi.useRealTimers();
  });

  it("preselects the launch repository with its default scope and shows its counts", async () => {
    const api = makeApi();
    await renderScreen(api);

    expect(screen.getByRole("checkbox", { name: "Review app" })).toBeChecked();
    const part = screen.getByRole("combobox", { name: "Uncommitted part" });
    expect(part).toHaveTextContent("All uncommitted");
    expect(api.previewRepo).toHaveBeenCalledWith("/r/app", ALL);
    expect(screen.getByTestId("counts-app")).toHaveTextContent("3 files +10 −2");

    expect(screen.getByRole("checkbox", { name: "Review web" })).not.toBeChecked();
    expect(api.inspectRepo).not.toHaveBeenCalledWith("/r/web");
  });

  it("restores and persists the editor context draft", async () => {
    const item = { name: "src/lib.rs:4-6", content: "fn selected() {}" };
    const api = makeApi();
    vi.mocked(api.getContextDraft).mockResolvedValue([item]);
    await renderScreen(api);

    expect(screen.getByText("src/lib.rs:4-6")).toBeInTheDocument();
    expect(api.saveContextDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove context src/lib.rs:4-6" }));
    await flush();
    expect(api.saveContextDraft).toHaveBeenLastCalledWith([]);
  });

  it("previews and creates a context version from an open recent review", async () => {
    const item = { name: "src/lib.rs:4-6", content: "fn selected() {}" };
    const api = makeApi({ recent: [RECENT] });
    vi.mocked(api.getContextDraft).mockResolvedValue([item]);
    const navigate = vi.fn();
    const { unmount } = render(<StartScreen api={api} navigate={navigate} />);
    await flush();

    await openRecentTab();
    fireEvent.click(screen.getByRole("button", { name: "More actions for app uncommitted" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "+ Context version" }));
    await flush();
    expect(api.previewContextFork).toHaveBeenCalledWith("rv-9", [item]);
    expect(screen.getByRole("dialog", { name: "Create a review version with context" })).toHaveTextContent(
      "exact diff snapshot"
    );

    fireEvent.click(screen.getByRole("button", { name: "Create version" }));
    await flush();
    expect(api.startContextFork).toHaveBeenCalledWith("rv-9", [item], "fork-fp");
    expect(api.saveContextDraft).toHaveBeenLastCalledWith([]);
    expect(navigate).toHaveBeenCalledWith("/r/rv-v2");
    unmount();
  });

  it("previews native context for the selected review without clearing the Start Screen draft", async () => {
    const item = { name: "src/lib.rs:4-6", content: "fn selected() {}" };
    const api = makeApi({ recent: [RECENT] });
    const navigate = vi.fn();
    window.acquireVsCodeApi = () => ({ postMessage: vi.fn() });
    resetIdeBridgeForTests();
    render(<StartScreen api={api} navigate={navigate} />);
    await flush();

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        data: {
          type: "add-context-to-review",
          request: { reviewId: "rv-9", item },
        },
      }));
    });
    await flush();
    expect(api.previewContextFork).toHaveBeenCalledWith("rv-9", [item]);
    expect(screen.getByRole("dialog", { name: "Create a review version with context" })).toHaveTextContent(
      "exact diff snapshot"
    );

    const draftSaveCount = vi.mocked(api.saveContextDraft).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Create version" }));
    await flush();
    expect(api.startContextFork).toHaveBeenCalledWith("rv-9", [item], "fork-fp");
    expect(api.saveContextDraft).toHaveBeenCalledTimes(draftSaveCount);
    expect(navigate).toHaveBeenCalledWith("/r/rv-v2");
  });

  it("a row with nothing to review cannot be included and Start stays disabled", async () => {
    const api = makeApi();
    vi.mocked(api.previewRepo).mockResolvedValue({ files: 0, added: 0, removed: 0 });
    await renderScreen(api);

    expect(screen.getByTestId("counts-app")).toHaveTextContent("nothing to review");
    expect(startButton()).toBeDisabled();
  });

  it("staged only hides the untracked checkbox and unstaged only shows it checked", async () => {
    await renderScreen(makeApi());
    const part = screen.getByRole("combobox", { name: "Uncommitted part" });

    selectOption(part, "staged");
    expect(screen.queryByRole("checkbox", { name: "Include new untracked files" })).toBeNull();

    selectOption(part, "unstaged");
    expect(screen.getByRole("checkbox", { name: "Include new untracked files" })).toBeChecked();
  });

  it("branch scope uses the detected base and commit range picks a commit dynamically", async () => {
    const api = makeApi();
    await renderScreen(api);

    selectOption(screen.getByRole("combobox", { name: "Scope" }), "branch");
    await flush();
    expect(api.previewRepo).toHaveBeenLastCalledWith("/r/app", {
      kind: "branch",
      base: "main",
      include_uncommitted: false,
    });

    selectOption(screen.getByRole("combobox", { name: "Scope" }), "custom");
    fireEvent.click(screen.getByRole("button", { name: "Pick commits…" }));
    fireEvent.click(screen.getByRole("option", { name: /s2 older/ }));
    fireEvent.click(screen.getByRole("button", { name: "Apply range" }));
    await flush();
    expect(api.previewRepo).toHaveBeenLastCalledWith("/r/app", {
      kind: "custom",
      range: "s2^..s2",
      include_uncommitted: false,
    });
  });

  it("changing_scope_clears_the_size_until_recounted", async () => {
    const api = makeApi({ context: offlineContext() });
    await renderScreen(api);
    expect(startButton()).toBeEnabled();

    const recount = deferred<{ files: number; added: number; removed: number }>();
    vi.mocked(api.previewRepo).mockReturnValueOnce(recount.promise);
    selectOption(screen.getByRole("combobox", { name: "Uncommitted part" }), "staged");

    expect(screen.getByTestId("counts-app")).not.toHaveTextContent("3 files");
    expect(startButton()).toBeDisabled();
    await flush();
    expect(startButton()).toBeDisabled();

    await act(async () => recount.resolve({ files: 1, added: 4, removed: 0 }));
    expect(screen.getByTestId("counts-app")).toHaveTextContent("1 files +4 −0");
    expect(startButton()).toBeEnabled();
  });

  it("AI choice shows what leaves the machine and the Start button names the provider", async () => {
    await renderScreen(makeApi());

    expect(selectedStrategyValue()).toBe("digest-ai");
    expect(screen.getByTestId("send-summary")).toHaveTextContent("to claude");
    await flush();
    const text = screen.getByTestId("send-summary").textContent ?? "";
    expect(text).toContain("1 hand-written file");
    expect(text).toContain("Names and sizes of 1 generated and 0 bulk files are sent; their contents stay on this machine.");
    expect(text).toContain("1 sensitive file stays on this machine (only the count is sent).");
    expect(startButton()).toHaveTextContent("Start review and send to claude");
  });

  it("the consent summary mentions the intent when it is sent", async () => {
    await renderScreen(makeApi());
    expect(screen.getByTestId("send-summary")).not.toHaveTextContent("your intent");
    fireEvent.change(screen.getByLabelText("Intent"), { target: { value: "fix login" } });
    expect(screen.getByTestId("send-summary")).toHaveTextContent("your intent");
    fireEvent.change(screen.getByLabelText("Intent"), { target: { value: "   " } });
    expect(screen.getByTestId("send-summary")).not.toHaveTextContent("your intent");
  });

  it("changing intent, model or provider does not ask for a new preview", async () => {
    const api = makeApi();
    await renderScreen(api);
    expect(api.previewStart).toHaveBeenCalledTimes(1);
    expect(api.previewStart).toHaveBeenCalledWith({ repos: [{ path: "/r/app", scope: ALL }], prs: [], spec_paths: [] });
    expect(startButton()).toBeEnabled();

    fireEvent.change(screen.getByLabelText("Intent"), { target: { value: "fix login" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "m-2" } });
    selectOption(providerSelect(), "codex");
    expect(startButton()).toBeEnabled();
    await flush();
    expect(api.previewStart).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("send-summary")).toHaveTextContent("to codex");
    expect(startButton()).toHaveTextContent("Start review and send to codex");
  });

  it("ai_start_waits_for_a_preview_of_the_current_selection", async () => {
    const api = makeApi();
    const first = deferred<StartPreview>();
    vi.mocked(api.previewStart).mockReturnValueOnce(first.promise);
    await renderScreen(api);
    await flush();

    expect(api.previewStart).toHaveBeenCalledTimes(1);
    expect(startButton()).toBeDisabled();
    await act(async () => first.resolve(PREVIEW));
    expect(startButton()).toBeEnabled();

    const second = deferred<StartPreview>();
    vi.mocked(api.previewStart).mockReturnValueOnce(second.promise);
    fireEvent.change(screen.getByLabelText("Spec files"), { target: { value: "/a.md" } });
    expect(startButton()).toBeDisabled();
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(expect.objectContaining({ spec_paths: ["/a.md"] }));
    expect(startButton()).toBeDisabled();
    await act(async () => second.resolve(PREVIEW));
    expect(startButton()).toBeEnabled();

    vi.mocked(api.previewStart).mockRejectedValueOnce(new Error("spec file not readable: /x.md"));
    fireEvent.change(screen.getByLabelText("Spec files"), { target: { value: "/x.md" } });
    await flush();
    expect(screen.getByTestId("send-summary")).toHaveTextContent("spec file not readable: /x.md");
    expect(startButton()).toBeDisabled();
  });

  it("an AI start sends the fingerprint of the preview it showed", async () => {
    const api = makeApi();
    await renderScreen(api);
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: "fp-1", provider: "claude" }));
  });

  it("a selection that changed since the preview is previewed again before Start is offered", async () => {
    const api = makeApi();
    const navigate = await renderScreen(api);
    expect(api.previewStart).toHaveBeenCalledTimes(1);
    vi.mocked(api.start).mockRejectedValueOnce(new HttpError("changed since preview", 409));
    const fresh = deferred<StartPreview>();
    vi.mocked(api.previewStart).mockReturnValueOnce(fresh.promise);

    fireEvent.click(startButton());
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    expect(api.previewStart).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("changed since the summary");
    expect(screen.getByTestId("send-summary")).toHaveTextContent("Preparing what would be sent");
    expect(startButton()).toBeDisabled();

    await act(async () => fresh.resolve({ ...PREVIEW, fingerprint: "fp-2" }));
    expect(startButton()).toBeEnabled();
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenLastCalledWith(expect.objectContaining({ fingerprint: "fp-2" }));
    expect(navigate).toHaveBeenCalledWith("/r/rv-1");
  });

  it("another 409 shows the server's message without previewing again", async () => {
    const api = makeApi();
    await renderScreen(api);
    vi.mocked(api.start).mockRejectedValueOnce(new HttpError("an analysis is already running", 409));
    fireEvent.click(startButton());
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("an analysis is already running");
    expect(api.previewStart).toHaveBeenCalledTimes(1);
  });

  it("offline is preselected when no provider is installed", async () => {
    const api = makeApi({ context: makeContext({ auto_provider: null }) });
    await renderScreen(api);
    await flush();

    expect(selectedStrategyValue()).toBe("none");
    expect(startButton()).toHaveTextContent("Start review (offline)");
    expect(startButton()).toBeEnabled();
    expect(api.previewStart).not.toHaveBeenCalled();
  });

  it("last choice wins over the first-run rule and CLI flags win over the last choice", async () => {
    const last = { strategy: "none", provider: "auto", model: null };
    const { unmount } = render(
      <StartScreen api={makeApi({ context: makeContext({ last_analysis: last }) })} navigate={vi.fn()} />
    );
    await flush();
    expect(selectedStrategyValue()).toBe("none");
    unmount();

    const flagged = makeContext({
      last_analysis: last,
      flags_given: { strategy: true, provider: false, model: false },
    });
    render(<StartScreen api={makeApi({ context: flagged })} navigate={vi.fn()} />);
    await flush();
    expect(selectedStrategyValue()).toBe("digest-ai");
  });

  it("switching to an AI strategy after an offline last choice sends the provider it shows", async () => {
    const context = makeContext({ last_analysis: { strategy: "none", provider: null, model: null } });
    const api = makeApi({ context });
    await renderScreen(api);
    expect(selectedStrategyValue()).toBe("none");

    selectStrategy("digest-ai");
    await flush();
    expect(startButton()).toHaveTextContent("Start review and send to claude");
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ strategy: "digest-ai", provider: "claude" }));
  });

  it("the first run preselects the configured provider when it is installed, else auto", async () => {
    const configured = (provider: string) =>
      makeContext({ defaults: { ...makeContext().defaults, provider } });
    const api = makeApi({ context: configured("codex") });
    const { unmount } = render(<StartScreen api={api} navigate={vi.fn()} />);
    await flush();
    expect(providerSelect()).toHaveAttribute("data-value", "codex");
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ provider: "codex" }));
    unmount();

    render(<StartScreen api={makeApi({ context: configured("agy") })} navigate={vi.fn()} />);
    await flush();
    expect(providerSelect()).toHaveAttribute("data-value", "auto");
  });

  it("a CLI flag overrides only its own field", async () => {
    const context = makeContext({
      defaults: { spec_paths: [], intent: null, strategy: "none", provider: "auto", model: "m-cli" },
      flags_given: { strategy: false, provider: false, model: true },
      last_analysis: { strategy: "digest-ai", provider: "codex", model: "m-last" },
    });
    await renderScreen(makeApi({ context }));

    expect(selectedStrategyValue()).toBe("digest-ai");
    expect(providerSelect()).toHaveAttribute("data-value", "codex");
    expect(screen.getByLabelText("Model")).toHaveValue("m-cli");
  });

  it("starting sends the selection and navigates to the review", async () => {
    const api = makeApi({ context: offlineContext() });
    const navigate = await renderScreen(api);

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith({
      spec_paths: [],
      intent: null,
      strategy: "none",
      provider: "auto",
      model: null,
      repos: [{ path: "/r/app", scope: ALL }],
      prs: [],
      group_id: null,
      fingerprint: null,
    });
    expect(navigate).toHaveBeenCalledWith("/r/rv-1");
  });

  it("a rejected start shows the server's message and does not navigate", async () => {
    const api = makeApi({ context: offlineContext() });
    vi.mocked(api.start).mockRejectedValue(new Error("spec file not found: /gone.md"));
    const navigate = await renderScreen(api);

    fireEvent.click(startButton());
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("spec file not found: /gone.md");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("Enter starts the review when nothing else has focus", async () => {
    const api = makeApi({ context: offlineContext() });
    await renderScreen(api);

    fireEvent.keyDown(screen.getByLabelText("Intent"), { key: "Enter" });
    expect(api.start).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Enter" });
    await flush();
    expect(api.start).toHaveBeenCalledTimes(1);
  });

  it("picking a group ticks exactly its repositories and applies its last options", async () => {
    const group: GroupItem = {
      id: "g1",
      name: "Web only",
      repo_paths: ["/r/web"],
      last_options: { spec_paths: [], intent: null, strategy: "none", provider: "auto", model: null },
    };
    const api = makeApi({ groups: [group] });
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Web only" }));
    await flush();
    expect(screen.getByRole("checkbox", { name: "Review app" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Review web" })).toBeChecked();
    expect(api.inspectRepo).toHaveBeenCalledWith("/r/web");
    expect(selectedStrategyValue()).toBe("none");

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(
      expect.objectContaining({ repos: [{ path: "/r/web", scope: ALL }], group_id: "g1" })
    );
  });

  it("adding a repository validates the path live, then remembers and ticks it", async () => {
    const api = makeApi();
    vi.mocked(api.addRepo).mockResolvedValue(summary("/r/new", "new"));
    await renderScreen(api);

    const add = screen.getByRole("button", { name: "Add repository" });
    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/r/new" } });
    expect(add).toBeDisabled();
    await flush();
    expect(api.inspectRepo).toHaveBeenCalledWith("/r/new");
    expect(screen.getByTestId("add-check")).toHaveTextContent("git repository · branch main · 3 uncommitted files");
    expect(add).toBeEnabled();

    fireEvent.click(add);
    await flush();
    expect(api.addRepo).toHaveBeenCalledWith("/r/new");
    expect(screen.getByRole("checkbox", { name: "Review new" })).toBeChecked();
  });

  it("an invalid path shows the error and cannot be added", async () => {
    const api = makeApi();
    vi.mocked(api.inspectRepo).mockImplementation((path) =>
      path === "/etc" ? Promise.reject(new Error("not a git repository: /etc")) : Promise.resolve(detailFor(path))
    );
    await renderScreen(api);

    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/etc" } });
    await flush();
    expect(screen.getByTestId("add-check")).toHaveTextContent("not a git repository: /etc");
    expect(screen.getByRole("button", { name: "Add repository" })).toBeDisabled();
  });

  it("a rejected add shows the server's message under the field", async () => {
    const api = makeApi();
    vi.mocked(api.addRepo).mockRejectedValue(new Error("not a git repository: /r/new"));
    await renderScreen(api);

    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/r/new" } });
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    await flush();
    expect(screen.getByTestId("add-check")).toHaveTextContent("not a git repository: /r/new");
    expect(screen.queryByRole("checkbox", { name: "Review new" })).toBeNull();
  });

  it("resume refreshes then navigates; a gone repository shows the message", async () => {
    const api = makeApi({ recent: [RECENT] });
    const navigate = await renderScreen(api);

    await openRecentTab();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await flush();
    expect(api.refreshReview).toHaveBeenCalledWith("rv-9");
    expect(navigate).toHaveBeenCalledWith("/r/rv-9");

    navigate.mockClear();
    vi.mocked(api.refreshReview).mockRejectedValueOnce(new Error("repository no longer exists: /gone"));
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("repository no longer exists: /gone");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("open reviews can be closed from the recent list", async () => {
    const api = makeApi({ recent: [RECENT] });
    await renderScreen(api);

    await openRecentTab();
    const recent = screen.getByRole("region", { name: "Recent reviews" });
    expect(within(recent).getByText("3/10 reviewed")).toBeInTheDocument();
    fireEvent.click(within(recent).getByRole("button", { name: "More actions for app uncommitted" }));
    fireEvent.click(within(recent).getByRole("menuitem", { name: "Close" }));
    await flush();
    expect(api.closeReview).toHaveBeenCalledWith("rv-9");
    expect(api.listRecent).toHaveBeenCalledTimes(2);
  });

  it("searches all saved reviews and supports renaming and deleting a recent review", async () => {
    const api = makeApi({ recent: [RECENT] });
    await renderScreen(api);
    await openRecentTab();
    const recent = screen.getByRole("region", { name: "Recent reviews" });

    expect(within(recent).getByText("app uncommitted")).toBeInTheDocument();
    fireEvent.change(within(recent).getByRole("searchbox", { name: "Search recent reviews" }), {
      target: { value: "repo-name" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(api.listRecent).toHaveBeenLastCalledWith("repo-name");

    fireEvent.click(within(recent).getByRole("button", { name: "More actions for app uncommitted" }));
    fireEvent.click(within(recent).getByRole("menuitem", { name: "Rename app uncommitted" }));
    const renameInput = within(recent).getByRole("textbox", { name: "Title for rv-9" });
    fireEvent.change(renameInput, { target: { value: "Aborted" } });
    fireEvent.keyDown(renameInput, { key: "Escape" });
    expect(within(recent).queryByRole("textbox", { name: "Title for rv-9" })).not.toBeInTheDocument();

    fireEvent.click(within(recent).getByRole("button", { name: "More actions for app uncommitted" }));
    fireEvent.click(within(recent).getByRole("menuitem", { name: "Rename app uncommitted" }));
    fireEvent.change(within(recent).getByRole("textbox", { name: "Title for rv-9" }), {
      target: { value: "Release review" },
    });
    vi.mocked(api.listRecent).mockResolvedValue([{ ...RECENT, title: "Release review" }]);
    fireEvent.click(within(recent).getByRole("button", { name: "Save" }));
    await flush();
    expect(api.renameRecent).toHaveBeenCalledWith("rv-9", "Release review");

    fireEvent.click(within(recent).getByRole("button", { name: "More actions for Release review" }));
    fireEvent.click(within(recent).getByRole("menuitem", { name: "Delete Release review" }));
    expect(api.deleteRecent).not.toHaveBeenCalled();
    fireEvent.click(within(recent).getByRole("button", { name: "Confirm delete Release review" }));
    await flush();
    expect(api.deleteRecent).toHaveBeenCalledWith("rv-9");
  });

  it("Enter on the focused Options summary does not start the review", async () => {
    const api = makeApi({ context: offlineContext() });
    await renderScreen(api);
    expect(startButton()).toBeEnabled();

    const summaryEl = screen.getByText("Options");
    summaryEl.focus();
    fireEvent.keyDown(summaryEl, { key: "Enter" });
    await flush();
    expect(api.start).not.toHaveBeenCalled();
  });

  it("picking a group applies only its spec, strategy and provider; intent and a CLI model survive", async () => {
    const group: GroupItem = {
      id: "g1",
      name: "Web only",
      repo_paths: ["/r/web"],
      last_options: { spec_paths: ["/g.md"], intent: null, strategy: "none", provider: "codex", model: null },
    };
    const context = makeContext({
      defaults: { spec_paths: [], intent: "fix login", strategy: "digest-ai", provider: "auto", model: "m-cli" },
      flags_given: { strategy: false, provider: true, model: true },
    });
    const api = makeApi({ context, groups: [group] });
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Web only" }));
    await flush();
    expect(selectedStrategyValue()).toBe("none");
    expect(screen.getByLabelText("Intent")).toHaveValue("fix login");
    expect(screen.getByLabelText("Model")).toHaveValue("m-cli");
    expect(providerSelect()).toHaveAttribute("data-value", "auto");
    expect(screen.getByLabelText("Spec files")).toHaveValue("/g.md");
  });

  it("the spec files field keeps a trailing comma so a second path can be typed", async () => {
    const api = makeApi({ context: offlineContext() });
    await renderScreen(api);

    const specs = screen.getByLabelText("Spec files");
    fireEvent.change(specs, { target: { value: "/a.md," } });
    expect(specs).toHaveValue("/a.md,");
    fireEvent.change(specs, { target: { value: "/a.md,/b.md" } });
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ spec_paths: ["/a.md", "/b.md"] }));
  });

  it("a ticked row whose count failed keeps Start disabled until it is unticked", async () => {
    const group: GroupItem = { id: "g1", name: "Both", repo_paths: ["/r/app", "/r/web"], last_options: null };
    const api = makeApi({ context: offlineContext(), groups: [group] });
    vi.mocked(api.previewRepo).mockImplementation((path) =>
      path === "/r/web"
        ? Promise.reject(new Error("counting timed out"))
        : Promise.resolve({ files: 3, added: 10, removed: 2 })
    );
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    await flush();
    expect(screen.getByTestId("counts-web")).toHaveTextContent("counting timed out");
    expect(screen.getByTestId("counts-web")).toHaveTextContent("untick");
    expect(startButton()).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Review web" }));
    expect(startButton()).toBeEnabled();
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(
      expect.objectContaining({ repos: [{ path: "/r/app", scope: ALL }], group_id: null })
    );
  });

  it("the live add check names the default scope it counted", async () => {
    const api = makeApi();
    vi.mocked(api.inspectRepo).mockImplementation((path) =>
      Promise.resolve({
        ...detailFor(path),
        default_scope: path === "/r/new" ? { kind: "branch", base: "main", include_uncommitted: false } : ALL,
      })
    );
    await renderScreen(api);
    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/r/new" } });
    await flush();
    expect(screen.getByTestId("add-check")).toHaveTextContent("3 files vs main");
  });

  it("a failed count in the live add check keeps Add disabled", async () => {
    const api = makeApi();
    vi.mocked(api.previewRepo).mockImplementation((path) =>
      path === "/r/new" ? Promise.reject(new Error("timed out")) : Promise.resolve({ files: 3, added: 10, removed: 2 })
    );
    await renderScreen(api);
    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "/r/new" } });
    await flush();
    expect(screen.getByTestId("add-check")).toHaveTextContent("could not count changes: timed out");
    expect(screen.getByTestId("add-check")).not.toHaveTextContent("✓");
    expect(screen.getByRole("button", { name: "Add repository" })).toBeDisabled();
  });

  it("failed forget, close and delete show the server's message", async () => {
    const group: GroupItem = { id: "g1", name: "Web only", repo_paths: ["/r/web"], last_options: null };
    const api = makeApi({ recent: [RECENT], groups: [group] });
    vi.mocked(api.forgetRepo).mockRejectedValue(new Error("forget failed"));
    vi.mocked(api.closeReview).mockRejectedValue(new Error("close failed"));
    vi.mocked(api.deleteGroup).mockRejectedValue(new Error("delete failed"));
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Forget web" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("forget failed");
    expect(screen.getByRole("checkbox", { name: "Review web" })).toBeInTheDocument();

    await openRecentTab();
    fireEvent.click(screen.getByRole("button", { name: "More actions for app uncommitted" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("close failed");

    fireEvent.click(screen.getByRole("tab", { name: /Repositories/i }));
    fireEvent.click(screen.getByRole("button", { name: "Delete group Web only" }));
    expect(api.deleteGroup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete group Web only" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("delete failed");
    expect(screen.getByRole("button", { name: "Web only" })).toBeInTheDocument();
  });

  it("a failed group save keeps the dialog open with the message", async () => {
    const api = makeApi();
    vi.mocked(api.createGroup).mockRejectedValue(new Error("group name taken"));
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "+ Group" }));
    const dialog = screen.getByRole("dialog", { name: "New group" });
    fireEvent.change(within(dialog).getByLabelText("Group name"), { target: { value: "Mine" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "app" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save group" }));
    await flush();
    expect(screen.getByRole("dialog", { name: "New group" })).toHaveTextContent("group name taken");
  });

  it("a remembered AI choice falls back to offline when no provider is available now", async () => {
    const context = makeContext({
      auto_provider: null,
      last_analysis: { strategy: "digest-ai", provider: "auto", model: null },
    });
    await renderScreen(makeApi({ context }));
    expect(selectedStrategyValue()).toBe("none");
  });

  it("a group's remembered AI choice falls back to offline when its provider is not installed", async () => {
    const aiGroup = (id: string, name: string, provider: string): GroupItem => ({
      id,
      name,
      repo_paths: ["/r/web"],
      last_options: { spec_paths: [], intent: null, strategy: "digest-ai", provider, model: null },
    });
    const context = makeContext({
      defaults: { ...makeContext().defaults, strategy: "none" },
      providers: [
        { name: "claude", available: true },
        { name: "codex", available: false },
      ],
    });
    const api = makeApi({ context, groups: [aiGroup("g1", "Codex group", "codex"), aiGroup("g2", "Claude group", "claude")] });
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Codex group" }));
    await flush();
    expect(selectedStrategyValue()).toBe("none");

    fireEvent.click(screen.getByRole("button", { name: "Claude group" }));
    await flush();
    expect(selectedStrategyValue()).toBe("digest-ai");
  });

  it("pasting_a_pr_url_shows_title_author_and_size", async () => {
    const api = makeApi();
    await renderScreen(api);
    await lookUp(PR.url);

    expect(api.lookupPr).toHaveBeenCalledWith(PR.url, null);
    const card = prCards()[0];
    expect(card).toHaveTextContent("#7");
    expect(card).toHaveTextContent("Fix login");
    expect(card).toHaveTextContent("by octo");
    expect(card).toHaveTextContent("1 file +1 −0");
    expect(prField()).toHaveValue("");
  });

  it("a_pr_number_needs_a_repository", async () => {
    const api = makeApi();
    await renderScreen(api);
    fireEvent.click(screen.getByRole("tab", { name: /Pull requests/i }));
    fireEvent.change(prField(), { target: { value: "7" } });

    const select = screen.getByRole("combobox", { name: "Repository for the PR number" });
    fireEvent.click(select);
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent)).toEqual(["in repository…", "app", "web"]);
    fireEvent.click(select);
    expect(lookUpButton()).toBeDisabled();
    selectOption(select, "/r/web");
    expect(lookUpButton()).toBeEnabled();
    fireEvent.click(lookUpButton());
    await flush();
    expect(api.lookupPr).toHaveBeenCalledWith("7", "/r/web");
  });

  it("lookup_errors_show_inline", async () => {
    const api = makeApi();
    vi.mocked(api.lookupPr).mockRejectedValueOnce(new Error(`could not open pull request ${PR.url}: gh: not logged in`));
    await renderScreen(api);
    await lookUp(PR.url);

    const section = screen.getByRole("region", { name: "Pull requests" });
    expect(within(section).getByRole("alert")).toHaveTextContent("gh: not logged in");
    expect(prCards()).toHaveLength(0);
  });

  it("picking_a_pr_sets_repository_rows_aside", async () => {
    const api = makeApi();
    const navigate = await renderScreen(api);
    expect(screen.getByRole("checkbox", { name: "Review app" })).toBeChecked();

    await lookUp(PR.url);
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith({ repos: [], prs: [PR.url], spec_paths: [] });
    fireEvent.click(screen.getByRole("tab", { name: /Repositories/i }));
    expect(screen.getByRole("checkbox", { name: "Review app" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Review web" })).toBeDisabled();
    expect(screen.getByText(/Reviewing pull requests — repository selections are set aside/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /Pull requests/i }));
    fireEvent.click(screen.getByRole("button", { name: "Remove pull request 7" }));
    await flush();
    expect(prCards()).toHaveLength(0);
    expect(api.previewStart).toHaveBeenLastCalledWith({ repos: [{ path: "/r/app", scope: ALL }], prs: [], spec_paths: [] });
    fireEvent.click(screen.getByRole("tab", { name: /Repositories/i }));
    expect(screen.getByRole("checkbox", { name: "Review app" })).toBeEnabled();
    expect(screen.getByRole("checkbox", { name: "Review app" })).toBeChecked();

    await lookUp(PR.url);
    await flush();
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ repos: [], prs: [PR.url] }));
    expect(navigate).toHaveBeenCalledWith("/r/rv-1");
  });

  it("a_pr_with_nothing_to_review_keeps_start_disabled", async () => {
    const api = makeApi({ context: offlineContext() });
    vi.mocked(api.lookupPr).mockResolvedValue({ ...PR, files: 0, added: 0, removed: 0 });
    await renderScreen(api);
    expect(startButton()).toBeEnabled();

    await lookUp(PR.url);
    expect(prCards()[0]).toHaveTextContent("nothing to review");
    expect(startButton()).toBeDisabled();
  });

  it("show_open_prs_loads_on_click_and_adds_a_pr", async () => {
    const api = makeApi();
    vi.mocked(api.lookupPr).mockResolvedValue({ ...PR, number: 12, url: OPEN_PR.url, title: OPEN_PR.title });
    await renderScreen(api);
    expect(api.listOpenPrs).not.toHaveBeenCalled();

    fireEvent.click(within(repoRow("app")).getByRole("button", { name: "Show open PRs" }));
    await flush();
    expect(api.listOpenPrs).toHaveBeenCalledTimes(1);
    expect(api.listOpenPrs).toHaveBeenCalledWith("/r/app");

    fireEvent.click(within(repoRow("app")).getByRole("button", { name: "#12 Add cache — ann" }));
    await flush();
    expect(api.lookupPr).toHaveBeenCalledWith(OPEN_PR.url, null);
    expect(prCards()).toHaveLength(1);
    expect(prCards()[0]).toHaveTextContent("Add cache");
  });

  it("open_pr_errors_show_on_their_row", async () => {
    const api = makeApi();
    vi.mocked(api.listOpenPrs).mockRejectedValueOnce(new Error("gh is not installed"));
    await renderScreen(api);

    fireEvent.click(within(repoRow("app")).getByRole("button", { name: "Show open PRs" }));
    await flush();
    expect(within(repoRow("app")).getByRole("alert")).toHaveTextContent("gh is not installed");
    expect(within(repoRow("web")).queryByRole("alert")).toBeNull();
  });

  it("consent_summary_mentions_the_pr_description", async () => {
    const api = makeApi();
    vi.mocked(api.previewStart).mockImplementation(async (req) => (req.prs.length ? { ...PREVIEW, pr_specs: 1 } : PREVIEW));
    await renderScreen(api);
    expect(screen.getByTestId("send-summary")).not.toHaveTextContent("the pull request's title and description");

    await lookUp(PR.url);
    await flush();
    expect(screen.getByTestId("send-summary")).toHaveTextContent("the pull request's title and description");
  });

  it("consent_summary_pluralises_several_pr_descriptions", async () => {
    const api = makeApi();
    vi.mocked(api.previewStart).mockImplementation(async (req) => (req.prs.length ? { ...PREVIEW, pr_specs: 2 } : PREVIEW));
    await renderScreen(api);

    await lookUp(PR.url);
    await flush();
    const summary = screen.getByTestId("send-summary");
    expect(summary).toHaveTextContent("2 pull requests' titles and descriptions");
    expect(summary).not.toHaveTextContent("the pull request's title and description");
  });

  it("recent_pr_reviews_show_the_pr", async () => {
    const recent = { ...RECENT, repos: [{ ...RECENT.repos[0], pr_url: "https://github.com/o/app/pull/12" }] };
    await renderScreen(makeApi({ recent: [recent] }));

    await openRecentTab();
    const section = screen.getByRole("region", { name: "Recent reviews" });
    expect(section).toHaveTextContent("app · pull/12");
    expect(section).not.toHaveTextContent("· uncommitted");
  });

  it("looking_up_a_selected_pr_again_refreshes_its_card", async () => {
    const api = makeApi({ context: offlineContext() });
    vi.mocked(api.lookupPr)
      .mockResolvedValueOnce({ ...PR, files: 0, added: 0, removed: 0 })
      .mockResolvedValueOnce({ ...PR, files: 2, added: 5, removed: 1 });
    await renderScreen(api);

    await lookUp(PR.url);
    expect(prCards()[0]).toHaveTextContent("nothing to review");
    expect(startButton()).toBeDisabled();

    await lookUp(PR.url);
    expect(prCards()).toHaveLength(1);
    expect(prCards()[0]).toHaveTextContent("2 files +5 −1");
    expect(startButton()).toBeEnabled();
  });

  it("a_pr_start_sends_no_group", async () => {
    const group: GroupItem = { id: "g1", name: "Both", repo_paths: ["/r/app"], last_options: null };
    const api = makeApi({ context: offlineContext(), groups: [group] });
    await renderScreen(api);
    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    await flush();

    await lookUp(PR.url);
    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ prs: [PR.url], group_id: null }));
  });

  it("a_group_start_without_prs_still_sends_the_group", async () => {
    const group: GroupItem = { id: "g1", name: "Both", repo_paths: ["/r/app"], last_options: null };
    const api = makeApi({ context: offlineContext(), groups: [group] });
    await renderScreen(api);
    fireEvent.click(screen.getByRole("button", { name: "Both" }));
    await flush();

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ prs: [], group_id: "g1" }));
  });

  it("an_open_pr_item_is_disabled_while_its_lookup_runs", async () => {
    const api = makeApi();
    const pending = deferred<PrPreview>();
    vi.mocked(api.lookupPr).mockReturnValueOnce(pending.promise);
    await renderScreen(api);
    fireEvent.click(within(repoRow("app")).getByRole("button", { name: "Show open PRs" }));
    await flush();

    const item = within(repoRow("app")).getByRole("button", { name: "#12 Add cache — ann" });
    expect(item).toBeEnabled();
    fireEvent.click(item);
    expect(item).toBeDisabled();
    fireEvent.click(item);
    expect(api.lookupPr).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve({ ...PR, url: OPEN_PR.url, number: 12 }));
    fireEvent.click(screen.getByRole("tab", { name: /Repositories/i }));
    expect(within(repoRow("app")).getByRole("button", { name: "#12 Add cache — ann" })).toBeEnabled();
  });

  it("a_lookup_keeps_text_typed_while_it_ran", async () => {
    const api = makeApi();
    const pending = deferred<PrPreview>();
    vi.mocked(api.lookupPr).mockReturnValueOnce(pending.promise);
    await renderScreen(api);

    fireEvent.click(screen.getByRole("tab", { name: /Pull requests/i }));
    fireEvent.change(prField(), { target: { value: PR.url } });
    fireEvent.click(lookUpButton());
    fireEvent.change(prField(), { target: { value: "https://github.com/o/app/pull/8" } });
    await act(async () => pending.resolve(PR));
    expect(prField()).toHaveValue("https://github.com/o/app/pull/8");
    expect(prCards()).toHaveLength(1);
  });

  it("a_missing_repository_offers_no_open_prs", async () => {
    const api = makeApi();
    vi.mocked(api.listRepos).mockResolvedValue([summary("/r/app", "app"), { ...summary("/r/web", "web"), missing: true }]);
    await renderScreen(api);

    expect(within(repoRow("app")).getByRole("button", { name: "Show open PRs" })).toBeInTheDocument();
    expect(within(repoRow("web")).queryByRole("button", { name: "Show open PRs" })).toBeNull();
  });

  it("excludes files via globs or per-file checkboxes before starting analysis", async () => {
    const api = makeApi();
    vi.mocked(api.previewStart).mockResolvedValue({
      ...PREVIEW,
      files: [
        {
          repo_id: "app",
          repo_name: "app",
          rel_path: "src/main.rs",
          noise: "hand_written",
          is_sensitive: false,
          added: 10,
          removed: 2,
          excluded: false,
        },
        {
          repo_id: "app",
          repo_name: "app",
          rel_path: "tests/snapshot.snap",
          noise: "hand_written",
          is_sensitive: false,
          added: 4,
          removed: 0,
          excluded: false,
        },
      ],
    });
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: /Filter files/i }));
    const snapCheckbox = screen.getByRole("checkbox", { name: "Include tests/snapshot.snap" });
    expect(snapCheckbox).toBeChecked();
    fireEvent.click(snapCheckbox);

    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["tests/snapshot.snap"] })
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Exclude globs" }), {
      target: { value: "*.snap, docs/**" },
    });
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["*.snap", "docs/**"] })
    );

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(
      expect.objectContaining({ exclude_globs: ["*.snap", "docs/**"] })
    );
  });

  it("toggles quick exclude preset icons and selects a discovered CLI model", async () => {
    const api = makeApi();
    api.getProviderModels = vi.fn(async (provider) => ({
      provider,
      available: true,
      supports_live_list: true,
      models: [
        { id: "fast-model", label: "Fast Model" },
        { id: "deep-model", label: "Deep Model" },
      ],
      hint: "Loaded 2 model(s) live from `agy models`.",
      source: "agy models",
      error: null,
    }));
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: "Exclude generated code (@generated)" }));
    fireEvent.click(screen.getByRole("button", { name: "Exclude bulk/lock/snapshot data (@bulk)" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["@generated", "@bulk"] })
    );

    fireEvent.click(screen.getByText("Options"));
    await flush();
    const modelDropdown = screen.getByRole("combobox", { name: "Pick discovered model" });
    selectOption(modelDropdown, "deep-model");
    expect(screen.getByLabelText("Model")).toHaveValue("deep-model");

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenCalledWith(
      expect.objectContaining({ model: "deep-model", exclude_globs: ["@generated", "@bulk"] })
    );
  });

  it("keeps file list mounted and updates checkboxes optimistically while preview syncs", async () => {
    const api = makeApi();
    const initialFiles = [
      {
        repo_id: "app",
        repo_name: "app",
        rel_path: "src/main.rs",
        role: "source" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        added: 10,
        removed: 2,
        excluded: false,
      },
      {
        repo_id: "app",
        repo_name: "app",
        rel_path: "tests/snapshot.snap",
        role: "test" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        added: 4,
        removed: 0,
        excluded: false,
      },
    ];
    vi.mocked(api.previewStart).mockResolvedValueOnce({ ...PREVIEW, files: initialFiles });
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: /Filter files/i }));
    const nextPreview = deferred<StartPreview>();
    vi.mocked(api.previewStart).mockReturnValueOnce(nextPreview.promise);

    fireEvent.click(screen.getByRole("checkbox", { name: "Include tests/snapshot.snap" }));
    await flush();

    // File list stays mounted with optimistic checkbox state while backend preview is still in flight.
    expect(screen.queryByText("Loading changed files…")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Include tests/snapshot.snap" })).not.toBeChecked();
    expect(screen.getByRole("status", { name: "Syncing preview" })).toBeInTheDocument();
    expect(startButton()).toBeDisabled();

    await act(async () =>
      nextPreview.resolve({
        ...PREVIEW,
        fingerprint: "fp-updated",
        files: [initialFiles[0], { ...initialFiles[1], excluded: true }],
      })
    );
    expect(screen.queryByRole("status", { name: "Syncing preview" })).toBeNull();
    expect(startButton()).toBeEnabled();

    fireEvent.click(startButton());
    await flush();
    expect(api.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ fingerprint: "fp-updated", exclude_globs: ["tests/snapshot.snap"] })
    );
  });

  it("toggles an entire folder via tree checkbox and opens file diff dialog when clicking a file", async () => {
    const api = makeApi();
    const files = [
      {
        repo_id: "app",
        repo_name: "app",
        rel_path: "src/main.rs",
        role: "source" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        added: 2,
        removed: 0,
        excluded: false,
      },
      {
        repo_id: "app",
        repo_name: "app",
        rel_path: "tests/unit_a.rs",
        role: "test" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        added: 5,
        removed: 1,
        excluded: false,
      },
      {
        repo_id: "app",
        repo_name: "app",
        rel_path: "tests/unit_b.rs",
        role: "test" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        added: 3,
        removed: 0,
        excluded: false,
      },
    ];
    vi.mocked(api.previewStart).mockImplementation(async (req) => ({
      ...PREVIEW,
      files: files.map((f) => {
        let excluded = false;
        for (const pat of req.exclude_globs ?? []) {
          const negated = pat.startsWith("!");
          const rule = negated ? pat.slice(1) : pat;
          const matches =
            rule === "**" ||
            rule === f.rel_path ||
            (rule.endsWith("/**") && f.rel_path.startsWith(rule.slice(0, -2)));
          if (matches) excluded = !negated;
        }
        return { ...f, excluded };
      }),
    }));
    api.previewFileDiff = vi.fn(async () => ({
      file: {
        repo_id: "app",
        rel_path: "src/main.rs",
        old_path: null,
        status: "modified" as const,
        role: "source" as const,
        noise: "hand_written" as const,
        is_sensitive: false,
        is_binary: false,
        added_lines: 1,
        removed_lines: 0,
        bulk_summary: null,
        hunks: [
          {
            id: "h-main",
            content_hash: "c-main",
            repo_id: "app",
            file_path: "src/main.rs",
            old_start: 1,
            old_count: 1,
            new_start: 1,
            new_count: 2,
            header: "@@ -1,1 +1,2 @@",
            context_hint: "fn main",
            added_lines: 1,
            removed_lines: 0,
            is_bulk_placeholder: false,
            lines: [" fn main() {", "+  let x = 42;"],
          },
        ],
      },
    }));
    await renderScreen(api);

    fireEvent.click(screen.getByRole("button", { name: /Filter files/i }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Include folder tests" }));
    await flush();

    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["tests/**"] })
    );
    expect(screen.getByRole("checkbox", { name: "Include tests/unit_a.rs" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include tests/unit_b.rs" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "main.rs" }));
    await flush();
    expect(api.previewFileDiff).toHaveBeenCalledWith(
      expect.objectContaining({ repo_id: "app", rel_path: "src/main.rs" })
    );
    expect(screen.getByText("let x = 42;")).toBeInTheDocument();

    // Re-include a single child file inside an excluded parent folder -> appends `!tests/unit_a.rs`.
    fireEvent.click(screen.getByRole("checkbox", { name: "Include tests/unit_a.rs" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["tests/**", "!tests/unit_a.rs"] })
    );
    expect(screen.getByRole("checkbox", { name: "Include tests/unit_a.rs" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include tests/unit_b.rs" })).not.toBeChecked();

    // Clicking that re-included child again removes `!tests/unit_a.rs` cleanly.
    fireEvent.click(screen.getByRole("checkbox", { name: "Include tests/unit_a.rs" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["tests/**"] })
    );

    // One-click "Only" sets `**, !<file>` to isolate a single file.
    fireEvent.click(screen.getByRole("button", { name: "Only src/main.rs" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["**", "!src/main.rs"] })
    );
    expect(screen.getByRole("checkbox", { name: "Include src/main.rs" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Include tests/unit_a.rs" })).not.toBeChecked();

    // Exclude all & Include all tree controls.
    fireEvent.click(screen.getByRole("button", { name: "Exclude all" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ exclude_globs: ["**"] })
    );
    fireEvent.click(screen.getByRole("button", { name: "Include all" }));
    await flush();
    expect(api.previewStart).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ exclude_globs: expect.anything() })
    );
  });

  it("exposes Settings drawer on Start page header with working theme switcher", async () => {
    await renderScreen(makeApi());
    const settingsBtn = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(settingsBtn);

    const drawer = screen.getByTestId("start-settings-drawer");
    expect(drawer).toBeInTheDocument();

    const darkBtn = within(drawer).getByRole("button", { name: "Dark" });
    fireEvent.click(darkBtn);
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    const lightBtn = within(drawer).getByRole("button", { name: "Light" });
    fireEvent.click(lightBtn);
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("start-settings-drawer")).toBeNull();
  });

  it("resets the Start button and refreshes recent reviews when navigate keeps StartScreen mounted", async () => {
    const api = makeApi();
    vi.mocked(api.start).mockResolvedValue({ review_id: "rv-new-tab" } as never);
    const navigate = await renderScreen(api);
    const initialRecentCalls = vi.mocked(api.listRecent).mock.calls.length;

    fireEvent.click(startButton());
    await flush();

    expect(navigate).toHaveBeenCalledWith("/r/rv-new-tab");
    const btn = startButton();
    expect(btn).not.toHaveTextContent("Starting…");
    expect(btn).toBeEnabled();
    expect(vi.mocked(api.listRecent).mock.calls.length).toBeGreaterThan(initialRecentCalls);
  });
});
