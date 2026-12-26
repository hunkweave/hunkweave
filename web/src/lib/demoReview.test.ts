import { describe, expect, it } from "vitest";
import { createDemoHunkweaveApi, DEMO_REVIEW_ID } from "./demoReview";
import { parseFunctionExplainResponse } from "./functionExplain";

describe("createDemoHunkweaveApi", () => {
  it("provides a valid in-memory multi-file session and mutates state cleanly", async () => {
    const api = createDemoHunkweaveApi();
    const initial = await api.getSession();
    expect(initial.review_id).toBe(DEMO_REVIEW_ID);
    expect(initial.ledger.files.length).toBe(3);
    expect(initial.plan?.chapters.length).toBe(2);

    await api.setHunkStatus("demo-hash-rl-1", true);
    const afterStatus = await api.getSession();
    expect(afterStatus.reviewed_hashes).toContain("demo-hash-rl-1");

    const note = await api.createNote({
      repo_id: "acme-api",
      file_path: "src/middleware/auth.ts",
      line_start: 10,
      body: "Verify header casing",
      severity: "warning",
    });
    expect(note.body).toBe("Verify header casing");
    expect((await api.getSession()).notes.some((n) => n.id === note.id)).toBe(true);

    await api.deleteNote(note.id);
    expect((await api.getSession()).notes.some((n) => n.id === note.id)).toBe(false);
  });

  it("returns valid walkthrough, repo map, context health, and slides explain payloads", async () => {
    const api = createDemoHunkweaveApi();
    const wt = await api.generateWalkthrough!({
      repo_id: "acme-api",
      file_path: "src/rate_limiter.rs",
      scope: "full",
    });
    expect(wt.steps.length).toBe(3);
    expect(wt.lines.length).toBeGreaterThan(20);

    const explain = await api.explainSelection({
      repo_id: "acme-api",
      file_path: "src/rate_limiter.rs",
      start_line: 22,
      end_line: 35,
      selected_text: "pub fn try_acquire() {}",
      mode: "ask",
      symbol_name: "try_acquire",
      question: "Return ONLY valid JSON",
    });
    const parsed = parseFunctionExplainResponse(explain.markdown ?? "");
    expect(parsed?.slides.length).toBe(4);

    const map = await api.getRepoMap!();
    expect(map.modules.length).toBe(3);
    expect(map.edges.length).toBe(2);

    const health = await api.getContextHealth!();
    expect(health.fresh_count).toBe(1);
    expect(health.stale_count).toBe(1);
  });
});
