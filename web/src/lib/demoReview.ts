import type { HunkweaveApi } from "./api";
import { buildPrReviewDigest } from "./prDigest";
import type {
  ExplainPayload,
  FileEntry,
  RepoContextHealth,
  RepoMap,
  ReviewNote,
  SessionResponse,
  WalkthroughResponse,
} from "../types/api";

export const DEMO_REVIEW_ID = "demo";

const RATE_LIMITER_HEAD = [
  "use std::time::{Duration, Instant};",
  "",
  "/// Token bucket rate limiter with burst cap and monotonic clock clamping.",
  "pub struct TokenBucket {",
  "    capacity: f64,",
  "    tokens: f64,",
  "    refill_per_sec: f64,",
  "    last_refill: Instant,",
  "}",
  "",
  "impl TokenBucket {",
  "    pub fn new(capacity: f64, refill_per_sec: f64, now: Instant) -> Self {",
  "        let cap = capacity.max(1.0);",
  "        Self {",
  "            capacity: cap,",
  "            tokens: cap,",
  "            refill_per_sec: refill_per_sec.max(0.0),",
  "            last_refill: now,",
  "        }",
  "    }",
  "",
  "    pub fn try_acquire(&mut self, cost: f64, now: Instant) -> Result<(), Duration> {",
  "        let elapsed = now.saturating_duration_since(self.last_refill);",
  "        self.tokens = (self.tokens + elapsed.as_secs_f64() * self.refill_per_sec).min(self.capacity);",
  "        self.last_refill = now;",
  "        let needed = cost.max(0.0);",
  "        if self.tokens >= needed {",
  "            self.tokens -= needed;",
  "            Ok(())",
  "        } else if self.refill_per_sec <= 0.0 {",
  "            Err(Duration::from_secs(60))",
  "        } else {",
  "            let wait_secs = ((needed - self.tokens) / self.refill_per_sec).max(0.05);",
  "            Err(Duration::from_secs_f64(wait_secs))",
  "        }",
  "    }",
  "}",
];

const RATE_LIMITER_BASE = [
  "use std::time::Instant;",
  "",
  "pub struct TokenBucket {",
  "    capacity: f64,",
  "    tokens: f64,",
  "    refill_per_sec: f64,",
  "    last_refill: Instant,",
  "}",
  "",
  "impl TokenBucket {",
  "    pub fn new(capacity: f64, refill_per_sec: f64, now: Instant) -> Self {",
  "        Self { capacity, tokens: capacity, refill_per_sec, last_refill: now }",
  "    }",
  "",
  "    pub fn try_acquire(&mut self, cost: f64, now: Instant) -> bool {",
  "        let elapsed = now.duration_since(self.last_refill);",
  "        self.tokens += elapsed.as_secs_f64() * self.refill_per_sec;",
  "        self.last_refill = now;",
  "        if self.tokens >= cost {",
  "            self.tokens -= cost;",
  "            true",
  "        } else {",
  "            false",
  "        }",
  "    }",
  "}",
];

const AUTH_MIDDLEWARE_HEAD = [
  "import type { NextFunction, Request, Response } from \"express\";",
  "import { checkRateLimit } from \"../rateLimiterClient\";",
  "",
  "export async function authRateLimitMiddleware(",
  "  req: Request,",
  "  res: Response,",
  "  next: NextFunction",
  "): Promise<void> {",
  "  const key = req.headers[\"x-api-key\"]?.toString() || req.ip || \"anonymous\";",
  "  const decision = await checkRateLimit(key);",
  "  if (!decision.allowed) {",
  "    const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));",
  "    res.setHeader(\"Retry-After\", String(retryAfter));",
  "    res.status(429).json({ error: \"rate_limited\", retry_after_secs: retryAfter });",
  "    return;",
  "  }",
  "  next();",
  "}",
];

const AUTH_MIDDLEWARE_BASE = [
  "import type { NextFunction, Request, Response } from \"express\";",
  "",
  "export async function authRateLimitMiddleware(",
  "  _req: Request,",
  "  _res: Response,",
  "  next: NextFunction",
  "): Promise<void> {",
  "  next();",
  "}",
];

const TESTS_HEAD = [
  "use std::time::{Duration, Instant};",
  "use crate::rate_limiter::TokenBucket;",
  "",
  "#[test]",
  "fn caps_burst_and_returns_retry_after() {",
  "    let t0 = Instant::now();",
  "    let mut bucket = TokenBucket::new(2.0, 1.0, t0);",
  "    assert!(bucket.try_acquire(1.0, t0).is_ok());",
  "    assert!(bucket.try_acquire(1.0, t0).is_ok());",
  "    let err = bucket.try_acquire(1.0, t0).unwrap_err();",
  "    assert!(err >= Duration::from_millis(950));",
  "    let t1 = t0 + Duration::from_secs(10);",
  "    assert!(bucket.try_acquire(2.0, t1).is_ok());",
  "    assert!(bucket.try_acquire(1.0, t1).is_err());",
  "}",
];

const DEMO_FILES_CONTENT: Record<string, { base: string[]; head: string[] }> = {
  "src/rate_limiter.rs": { base: RATE_LIMITER_BASE, head: RATE_LIMITER_HEAD },
  "src/middleware/auth.ts": { base: AUTH_MIDDLEWARE_BASE, head: AUTH_MIDDLEWARE_HEAD },
  "tests/rate_limiter_test.rs": { base: [], head: TESTS_HEAD },
};

const DEMO_SLIDES_JSON = JSON.stringify({
  purpose:
    "Acquires tokens from a burst-capped bucket using monotonic elapsed time and returns a Retry-After duration when depleted.",
  inputs: [
    { name: "cost", type: "f64", description: "Tokens requested by the caller (clamped >= 0)" },
    { name: "now", type: "Instant", description: "Monotonic timestamp for refill calculation" },
  ],
  rules: [
    "Clock skew backwards is clamped to zero via saturating_duration_since.",
    "Refilled tokens never exceed configured burst capacity.",
    "Zero refill rate returns a 60s backoff instead of dividing by zero.",
  ],
  output: "Result<(), Duration> — Ok when allowed, Err(retry_after) when throttled.",
  sideEffects: "Mutates self.tokens and self.last_refill in place. No I/O.",
  examples: [
    {
      label: "Burst request within capacity",
      input: "capacity=2, tokens=2, cost=1, elapsed=0s",
      output: "Ok(()) (tokens=1)",
      note: "Allowed immediately",
    },
    {
      label: "Depleted bucket",
      input: "capacity=2, tokens=0.2, cost=1, refill=1/s",
      output: "Err(800ms)",
      note: "Caller converts to HTTP 429 Retry-After",
    },
  ],
  slides: [
    {
      title: "Clamp clock & refill tokens",
      startLine: 22,
      endLine: 25,
      narration:
        "Computes elapsed time safely and caps the refilled balance at `self.capacity` so idle periods cannot accumulate unbounded burst.",
      state: [
        { name: "elapsed", value: "2.0s" },
        { name: "tokens", value: "min(2.2, 2.0) = 2.0" },
      ],
    },
    {
      title: "Grant request when balance covers cost",
      startLine: 26,
      endLine: 29,
      narration: "Normalizes negative cost to 0.0 and deducts tokens when sufficient balance exists.",
      state: [
        { name: "needed", value: "1.0" },
        { name: "tokens", value: "1.0" },
      ],
    },
    {
      title: "Guard zero refill rate",
      startLine: 30,
      endLine: 31,
      narration: "Avoids division by zero when refill is paused by returning a fixed 60s backoff.",
      state: [{ name: "refill_per_sec", value: "0.0" }],
    },
    {
      title: "Compute Retry-After duration",
      startLine: 32,
      endLine: 35,
      narration:
        "Calculates seconds needed to reach the requested cost with a 50ms floor to prevent hot retry loops.",
      state: [{ name: "wait_secs", value: "0.80" }],
    },
  ],
});

function buildInitialDemoSession(): SessionResponse {
  const files: FileEntry[] = [
    {
      repo_id: "acme-api",
      rel_path: "src/rate_limiter.rs",
      old_path: null,
      status: "modified",
      role: "source",
      noise: "hand_written",
      is_sensitive: false,
      is_binary: false,
      added_lines: 18,
      removed_lines: 7,
      head_line_count: RATE_LIMITER_HEAD.length,
      bulk_summary: null,
      hunks: [
        {
          id: "demo-h1",
          content_hash: "demo-hash-rl-1",
          repo_id: "acme-api",
          file_path: "src/rate_limiter.rs",
          old_start: 1,
          old_count: 26,
          new_start: 1,
          new_count: 37,
          header: "@@ -1,26 +1,37 @@ impl TokenBucket",
          context_hint: "TokenBucket::try_acquire",
          added_lines: 18,
          removed_lines: 7,
          is_bulk_placeholder: false,
          lines: [
            "-use std::time::Instant;",
            "+use std::time::{Duration, Instant};",
            " ",
            "+/// Token bucket rate limiter with burst cap and monotonic clock clamping.",
            " pub struct TokenBucket {",
            "     capacity: f64,",
            "     tokens: f64,",
            "     refill_per_sec: f64,",
            "     last_refill: Instant,",
            " }",
            " ",
            " impl TokenBucket {",
            "     pub fn new(capacity: f64, refill_per_sec: f64, now: Instant) -> Self {",
            "-        Self { capacity, tokens: capacity, refill_per_sec, last_refill: now }",
            "+        let cap = capacity.max(1.0);",
            "+        Self {",
            "+            capacity: cap,",
            "+            tokens: cap,",
            "+            refill_per_sec: refill_per_sec.max(0.0),",
            "+            last_refill: now,",
            "+        }",
            "     }",
            " ",
            "-    pub fn try_acquire(&mut self, cost: f64, now: Instant) -> bool {",
            "-        let elapsed = now.duration_since(self.last_refill);",
            "-        self.tokens += elapsed.as_secs_f64() * self.refill_per_sec;",
            "+    pub fn try_acquire(&mut self, cost: f64, now: Instant) -> Result<(), Duration> {",
            "+        let elapsed = now.saturating_duration_since(self.last_refill);",
            "+        self.tokens = (self.tokens + elapsed.as_secs_f64() * self.refill_per_sec).min(self.capacity);",
            "         self.last_refill = now;",
            "-        if self.tokens >= cost {",
            "-            self.tokens -= cost;",
            "-            true",
            "+        let needed = cost.max(0.0);",
            "+        if self.tokens >= needed {",
            "+            self.tokens -= needed;",
            "+            Ok(())",
            "+        } else if self.refill_per_sec <= 0.0 {",
            "+            Err(Duration::from_secs(60))",
            "         } else {",
            "-            false",
            "+            let wait_secs = ((needed - self.tokens) / self.refill_per_sec).max(0.05);",
            "+            Err(Duration::from_secs_f64(wait_secs))",
            "         }",
            "     }",
            " }",
          ],
        },
      ],
    },
    {
      repo_id: "acme-api",
      rel_path: "src/middleware/auth.ts",
      old_path: null,
      status: "modified",
      role: "source",
      noise: "hand_written",
      is_sensitive: false,
      is_binary: false,
      added_lines: 11,
      removed_lines: 2,
      head_line_count: AUTH_MIDDLEWARE_HEAD.length,
      bulk_summary: null,
      hunks: [
        {
          id: "demo-h2",
          content_hash: "demo-hash-mw-1",
          repo_id: "acme-api",
          file_path: "src/middleware/auth.ts",
          old_start: 1,
          old_count: 9,
          new_start: 1,
          new_count: 18,
          header: "@@ -1,9 +1,18 @@ authRateLimitMiddleware",
          context_hint: "authRateLimitMiddleware",
          added_lines: 11,
          removed_lines: 2,
          is_bulk_placeholder: false,
          lines: [
            " import type { NextFunction, Request, Response } from \"express\";",
            "+import { checkRateLimit } from \"../rateLimiterClient\";",
            " ",
            " export async function authRateLimitMiddleware(",
            "-  _req: Request,",
            "-  _res: Response,",
            "+  req: Request,",
            "+  res: Response,",
            "   next: NextFunction",
            " ): Promise<void> {",
            "+  const key = req.headers[\"x-api-key\"]?.toString() || req.ip || \"anonymous\";",
            "+  const decision = await checkRateLimit(key);",
            "+  if (!decision.allowed) {",
            "+    const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));",
            "+    res.setHeader(\"Retry-After\", String(retryAfter));",
            "+    res.status(429).json({ error: \"rate_limited\", retry_after_secs: retryAfter });",
            "+    return;",
            "+  }",
            "   next();",
            " }",
          ],
        },
      ],
    },
    {
      repo_id: "acme-api",
      rel_path: "tests/rate_limiter_test.rs",
      old_path: null,
      status: "added",
      role: "test",
      noise: "hand_written",
      is_sensitive: false,
      is_binary: false,
      added_lines: TESTS_HEAD.length,
      removed_lines: 0,
      head_line_count: TESTS_HEAD.length,
      bulk_summary: null,
      hunks: [
        {
          id: "demo-h3",
          content_hash: "demo-hash-test-1",
          repo_id: "acme-api",
          file_path: "tests/rate_limiter_test.rs",
          old_start: 0,
          old_count: 0,
          new_start: 1,
          new_count: TESTS_HEAD.length,
          header: `@@ -0,0 +1,${TESTS_HEAD.length} @@ caps_burst_and_returns_retry_after`,
          context_hint: "caps_burst_and_returns_retry_after",
          added_lines: TESTS_HEAD.length,
          removed_lines: 0,
          is_bulk_placeholder: false,
          lines: TESTS_HEAD.map((l) => `+${l}`),
        },
      ],
    },
  ];

  const ledger: SessionResponse["ledger"] = {
    repos: [
      {
        repo_id: "acme-api",
        root: "/demo/acme-api",
        branch: "feat/rate-limiter",
        range_label: "main...HEAD",
        stream_key: "acme-api#feat/rate-limiter",
        pr_url: null,
        is_readonly_cache: true,
      },
    ],
    files,
  };

  return {
    session_id: "demo-session",
    review_id: DEMO_REVIEW_ID,
    title: "Demo: Token Bucket Rate Limiter & Auth Middleware",
    revision: 1,
    analysis_state: "complete",
    active_strategy: "ast-hybrid",
    active_provider: "demo",
    active_model: "sample-sandbox",
    auto_provider: null,
    editor_uri_template: "vscode://file/{repo_root}/{path}:{line}",
    reviewed_hashes: [],
    ledger,
    notes: [
      {
        id: "demo-note-1",
        session_id: "demo-session",
        repo_stream_key: "acme-api#feat/rate-limiter",
        chapter_id: "ch-core",
        hunk_id: "demo-h1",
        content_hash: "demo-hash-rl-1",
        repo_id: "acme-api",
        file_path: "src/rate_limiter.rs",
        line_start: 33,
        line_end: 34,
        body: "Consider rounding wait_secs up when emitting Retry-After so clients don't retry slightly too early.",
        severity: "suggestion",
        resolved: false,
        created_at: Math.floor(Date.now() / 1000) - 600,
      },
    ],
    changed_notes: [],
    plan: {
      schema_version: 1,
      strategy: "ast-hybrid",
      overview:
        "Introduces a monotonic, burst-capped TokenBucket limiter and enforces it in the API auth middleware with HTTP 429 Retry-After responses.",
      chapters: [
        {
          id: "ch-core",
          order: 1,
          title: "Token Bucket Core & Clock-Skew Guards",
          risk: "high",
          kind: "feature",
          summary:
            "Clamps burst capacity and elapsed time in `TokenBucket::try_acquire`, returning `Err(Duration)` backoff instead of a bare boolean.",
          key_decisions: [
            {
              title: "Return explicit Retry-After Duration",
              rationale:
                "Lets HTTP middleware return accurate backoff headers without duplicating refill math.",
              hunk_ids: ["demo-h1"],
            },
            {
              title: "Guard zero refill rate",
              rationale: "Avoids division-by-zero when a bucket is paused by returning a 60s backoff.",
              hunk_ids: ["demo-h1"],
            },
          ],
          verification_questions: [
            {
              id: "ch-core:q1",
              question: "Does a huge negative `cost` leave `tokens` unchanged?",
              risk_area: "Input validation",
              hunk_ids: ["demo-h1"],
            },
            {
              id: "ch-core:q2",
              question: "Is a 50ms minimum wait appropriate for high-throughput endpoints?",
              risk_area: "Latency",
              hunk_ids: ["demo-h1"],
            },
          ],
          drift_alerts: [
            {
              title: "Stale architecture doc",
              detail: "`docs/rate-limiting.md` still describes the previous fixed-window counter.",
              rule_source: "docs/rate-limiting.md",
              severity: "info",
              hunk_ids: ["demo-h1"],
            },
          ],
          hunk_ids: ["demo-h1"],
          spec_refs: ["RFC-42: Burst-capped rate limiting"],
        },
        {
          id: "ch-edge",
          order: 2,
          title: "Auth Middleware & Burst Unit Tests",
          risk: "medium",
          kind: "feature",
          summary:
            "Wires the rate limiter into `authRateLimitMiddleware` (returning HTTP 429 + `Retry-After`) and adds unit tests for burst capping and refill.",
          key_decisions: [
            {
              title: "Key by API key before IP",
              rationale: "Prevents shared NAT offices from throttling unrelated tenants.",
              hunk_ids: ["demo-h2"],
            },
          ],
          verification_questions: [
            {
              id: "ch-edge:q1",
              question: "Should `x-api-key` be hashed before sending to the rate limiter store?",
              risk_area: "Security",
              hunk_ids: ["demo-h2"],
            },
          ],
          hunk_ids: ["demo-h2", "demo-h3"],
          spec_refs: ["RFC-42: 429 Retry-After contract"],
        },
      ],
      edges: [
        {
          from_chapter: "ch-edge",
          to_chapter: "ch-core",
          kind: "static",
          label: "enforces TokenBucket backoff",
        },
      ],
      spec_traceability: [
        {
          requirement: "RFC-42: Burst-capped rate limiting with Retry-After",
          status: "covered",
          chapter_ids: ["ch-core", "ch-edge"],
        },
      ],
      orphan_hunk_ids: [],
      unassigned_hunk_ids: [],
      coverage_stats: {
        total_handwritten_hunks: 3,
        assigned_handwritten_hunks: 3,
        folded_noise_files: 0,
      },
    },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Creates an isolated, zero-network in-memory demo review cockpit API for first-time exploration. */
export function createDemoHunkweaveApi(): HunkweaveApi {
  const state = buildInitialDemoSession();
  let noteCounter = 2;

  const buildExplain = (req: {
    mode: string;
    question?: string | null;
    symbol_name?: string | null;
  }): ExplainPayload => {
    const wantsSlides =
      Boolean(req.question?.includes("Return ONLY valid JSON")) ||
      req.symbol_name === "try_acquire";
    if (wantsSlides) {
      return {
        format: "ask",
        markdown: DEMO_SLIDES_JSON,
        mermaid: null,
        sanitized_html: null,
        cached: true,
      };
    }
    return {
      format: (req.mode as ExplainPayload["format"]) || "auto",
      markdown:
        "### Why this change matters\n\n`TokenBucket::try_acquire` previously returned a `bool` and added uncapped elapsed time. Now it clamps clock skew (`saturating_duration_since`), caps burst at `self.capacity`, and returns `Err(Duration)` so HTTP middleware can emit an accurate `Retry-After` header.\n\n**Watch out for:** callers trusting client-supplied `x-api-key` headers without validation.",
      mermaid:
        req.mode === "diagram" || req.mode === "auto"
          ? "flowchart LR\n  Req[Incoming Request] --> MW[authRateLimitMiddleware]\n  MW --> RL[TokenBucket.try_acquire]\n  RL -->|Ok| Next[Route Handler]\n  RL -->|Err Duration| R429[HTTP 429 + Retry-After]"
          : null,
      sanitized_html: null,
      cached: true,
    };
  };

  return {
    getSession: async () => clone(state),
    refreshReview: async () => ({ revision: state.revision }),
    previewVerificationVersion: async () => {
      throw new Error("Verification versions are disabled in the Demo Sandbox.");
    },
    startVerificationVersion: async () => {
      throw new Error("Verification versions are disabled in the Demo Sandbox.");
    },
    getRevision: async () => ({ revision: state.revision }),
    watchReview: async () => ({ revision: state.revision, changed: false }),
    streamAnalysis: () => () => {},
    rerunAnalysis: async () => ({
      status: "complete",
      strategy: state.active_strategy,
      provider: state.active_provider,
      plan: clone(state.plan),
      revision: state.revision,
    }),
    getFileContext: async (query) => {
      const pair = DEMO_FILES_CONTENT[query.path];
      const all = query.side === "old" || query.side === "base" ? pair?.base ?? [] : pair?.head ?? [];
      const start = Math.max(1, query.start_line ?? 1);
      const end = Math.min(all.length, query.end_line ?? all.length);
      return {
        repo_id: query.repo_id,
        path: query.path,
        side: query.side ?? "head",
        start_line: start,
        end_line: Math.max(start, end),
        is_binary: false,
        full_diff: Boolean(query.full_diff),
        total_lines: all.length,
        lines: start <= end ? all.slice(start - 1, end) : [],
        diff_lines: [],
      };
    },
    getCallSites: async ({ symbol }) => ({
      symbol,
      total_callers: 2,
      outside_diff_count: 1,
      truncated: false,
      callers: [
        {
          rel_path: "src/middleware/auth.ts",
          line: 10,
          snippet: "const decision = await checkRateLimit(key);",
          in_diff: true,
        },
        {
          rel_path: "src/grpc/gateway.ts",
          line: 42,
          snippet: "limiter.try_acquire(1.0, Instant::now())?;",
          in_diff: false,
        },
      ],
    }),
    getRepoMap: async (): Promise<RepoMap> => ({
      repo_name: "acme-api",
      total_files: 3,
      truncated: false,
      modules: [
        {
          id: "src",
          label: "src",
          file_count: 1,
          recent_commits: 14,
          heat: "hot",
          sample_files: ["src/rate_limiter.rs"],
          context_files: ["AGENTS.md"],
        },
        {
          id: "src/middleware",
          label: "src/middleware",
          file_count: 1,
          recent_commits: 8,
          heat: "warm",
          sample_files: ["src/middleware/auth.ts"],
          context_files: [],
        },
        {
          id: "tests",
          label: "tests",
          file_count: 1,
          recent_commits: 5,
          heat: "cool",
          sample_files: ["tests/rate_limiter_test.rs"],
          context_files: [],
        },
      ],
      edges: [
        { from_module: "src/middleware", to_module: "src", weight: 3 },
        { from_module: "tests", to_module: "src", weight: 2 },
      ],
    }),
    getContextHealth: async (): Promise<RepoContextHealth> => ({
      repo_name: "acme-api",
      files: [
        {
          rel_path: "AGENTS.md",
          kind: "ai_rules",
          bytes: 1240,
          last_updated_unix: Math.floor(Date.now() / 1000) - 86_400,
          commits_since_update: 2,
          status: "fresh",
        },
        {
          rel_path: "docs/rate-limiting.md",
          kind: "docs",
          bytes: 3420,
          last_updated_unix: Math.floor(Date.now() / 1000) - 86_400 * 21,
          commits_since_update: 16,
          status: "stale",
        },
      ],
      modules: [
        { module: "src", has_context: true, recent_commits: 14, status: "covered" },
        { module: "src/middleware", has_context: false, recent_commits: 8, status: "missing" },
      ],
      fresh_count: 1,
      stale_count: 1,
      missing_module_count: 1,
    }),
    generateWalkthrough: async (req): Promise<WalkthroughResponse> => {
      const head = DEMO_FILES_CONTENT[req.file_path]?.head ?? RATE_LIMITER_HEAD;
      return {
        repo_id: req.repo_id,
        file_path: req.file_path,
        scope: req.scope ?? "full",
        used_ai: false,
        lines: head.map((text, idx) => ({
          line_number: idx + 1,
          text,
          kind: idx >= 21 && idx <= 35 && req.file_path === "src/rate_limiter.rs" ? "add" : "ctx",
        })),
        steps: [
          {
            id: "wt-1",
            start_line: 1,
            end_line: Math.min(10, head.length),
            title: "Imports & state layout",
            badge: "setup",
            explanation: "Declares imports and the core state held across requests.",
          },
          {
            id: "wt-2",
            start_line: Math.min(11, head.length),
            end_line: Math.min(25, head.length),
            title: "Initialization & refill math",
            badge: "core",
            explanation: "Clamps inputs and calculates monotonic elapsed refill without unbounded burst.",
          },
          {
            id: "wt-3",
            start_line: Math.min(26, head.length),
            end_line: head.length,
            title: "Decision & backoff output",
            badge: "guard",
            explanation: "Allows when balance covers cost or returns an explicit retry duration.",
          },
        ],
      };
    },
    setHunkStatus: async (contentHash, reviewed) => {
      const set = new Set(state.reviewed_hashes);
      if (reviewed) set.add(contentHash);
      else set.delete(contentHash);
      state.reviewed_hashes = [...set];
      return { content_hash: contentHash, reviewed };
    },
    setChapterReviewed: async (chapterId, reviewed) => {
      const chapter = state.plan?.chapters.find((c) => c.id === chapterId);
      const hashes = (chapter?.hunk_ids ?? [])
        .map((id) => state.ledger.files.flatMap((f) => f.hunks).find((h) => h.id === id)?.content_hash)
        .filter((h): h is string => Boolean(h));
      const set = new Set(state.reviewed_hashes);
      for (const h of hashes) {
        if (reviewed) set.add(h);
        else set.delete(h);
      }
      state.reviewed_hashes = [...set];
      return { chapter_id: chapterId, reviewed, updated_count: hashes.length };
    },
    resetReviewedProgress: async () => {
      const cleared = state.reviewed_hashes.length;
      state.reviewed_hashes = [];
      return { cleared_count: cleared };
    },
    createNote: async (draft) => {
      const note: ReviewNote = {
        id: `demo-note-${noteCounter++}`,
        session_id: state.session_id,
        repo_stream_key: "acme-api#feat/rate-limiter",
        chapter_id: draft.chapter_id ?? null,
        hunk_id: draft.hunk_id ?? null,
        content_hash: draft.content_hash ?? null,
        repo_id: draft.repo_id ?? null,
        file_path: draft.file_path ?? null,
        line_start: draft.line_start ?? null,
        line_end: draft.line_end ?? null,
        body: draft.body,
        severity: draft.severity ?? null,
        resolved: false,
        created_at: Math.floor(Date.now() / 1000),
      };
      state.notes = [note, ...state.notes];
      return clone(note);
    },
    resolveAllNotes: async () => {
      let count = 0;
      state.notes = state.notes.map((n) => {
        if (!n.resolved) count += 1;
        return { ...n, resolved: true };
      });
      return { resolved_count: count };
    },
    updateNote: async (id, body) => {
      const existing = state.notes.find((n) => n.id === id);
      if (!existing) throw new Error("Demo note not found");
      const updated: ReviewNote = {
        ...existing,
        body: body.body ?? existing.body,
        resolved: body.resolved ?? existing.resolved,
      };
      state.notes = state.notes.map((n) => (n.id === id ? updated : n));
      return clone(updated);
    },
    deleteNote: async (id) => {
      state.notes = state.notes.filter((n) => n.id !== id);
      return { deleted: true, id };
    },
    exportAgentPrompt: async (noteIds) => {
      const chosen = state.notes.filter(
        (n) => !n.resolved && (!noteIds || noteIds.includes(n.id))
      );
      const body = chosen
        .map(
          (n) =>
            `- **${n.file_path ?? "general"}${n.line_start ? `:${n.line_start}` : ""}**: ${n.body}`
        )
        .join("\n");
      return {
        prompt: `Address these review notes in \`acme-api\`:\n\n${body || "_No open notes._"}`,
      };
    },
    exportMarkdown: async () => ({
      markdown: buildPrReviewDigest({
        title: state.title,
        plan: state.plan,
        ledger: state.ledger,
        reviewedHashes: new Set(state.reviewed_hashes),
        notes: state.notes,
      }),
    }),
    explainSelection: async (req) => buildExplain(req),
    explainSelectionStream: async (req, opts) => {
      const payload = buildExplain(req);
      opts?.onProgress?.("Using built-in demo explanation");
      if (payload.markdown) opts?.onDelta?.(payload.markdown);
      return payload;
    },
    summarizeFile: async (req) => ({
      summary: `**${req.file_path}** — Demo summary: updates rate-limiting logic with safer bounds, explicit retry timing, and clearer failure behavior.`,
      cached: true,
    }),
    summarizeFileStream: async (req, opts) => {
      const summary = `**${req.file_path}** — Demo summary: updates rate-limiting logic with safer bounds, explicit retry timing, and clearer failure behavior.`;
      opts?.onDelta?.(summary);
      return { summary, cached: true };
    },
  };
}
