import { describe, expect, it } from "vitest";
import { createDemoHunkweaveApi } from "./demoReview";
import { buildPrReviewDigest } from "./prDigest";

describe("buildPrReviewDigest", () => {
  it("formats coverage, chapter risk tags, verification checklist, and open notes", async () => {
    const api = createDemoHunkweaveApi();
    const session = await api.getSession();
    const md = buildPrReviewDigest({
      title: session.title,
      plan: session.plan,
      ledger: session.ledger,
      reviewedHashes: new Set(["demo-hash-rl-1"]),
      notes: session.notes,
    });

    expect(md).toContain("### Code Review Digest — Demo: Token Bucket Rate Limiter");
    expect(md).toContain("**Coverage:** 1/3 hunks (33%) across 3 file(s)");
    expect(md).toContain("**[HIGH]** Token Bucket Core");
    expect(md).toContain("#### Verification Checklist");
    expect(md).toContain("- [ ] Does a huge negative `cost` leave `tokens` unchanged?");
    expect(md).toContain("#### Open Notes");
    expect(md).toContain("`src/rate_limiter.rs:33` [suggestion]");
    expect(md).toContain("Generated with [Hunkweave]");
  });
});
