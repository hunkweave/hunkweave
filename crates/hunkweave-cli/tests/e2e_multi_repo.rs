use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use async_trait::async_trait;
use hunkweave_ai::analyzer::{
    AnalysisInput, AnalysisProgress, Analyzer, AstHybridAnalyzer, DigestAiAnalyzer, StrategyKind,
};
use hunkweave_ai::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, ProviderKind,
};
use hunkweave_cli::targets::{collect_commit_subjects, resolve_targets};
use hunkweave_core::config::{Config, IgnoreMatcher};
use hunkweave_core::git::collect_repo_diff;
use hunkweave_core::ledger::{build_ai_input_digests, build_hunk_ledger};
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{HunkLedger, NoiseClass, ReviewNoteDraft};
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};
use reqwest::redirect::Policy;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::mpsc;

#[derive(Default)]
struct RecordedPrompts {
    calls: Vec<(String, String)>,
}

struct RecordingMockAiProvider {
    recorded: Arc<Mutex<RecordedPrompts>>,
    omit_hunk_id: Option<String>,
}

impl RecordingMockAiProvider {
    fn new(omit_hunk_id: Option<String>) -> Self {
        Self {
            recorded: Arc::new(Mutex::new(RecordedPrompts::default())),
            omit_hunk_id,
        }
    }

    fn prompts(&self) -> Vec<(String, String)> {
        self.recorded.lock().unwrap().calls.clone()
    }
}

#[async_trait]
impl AiProvider for RecordingMockAiProvider {
    fn name(&self) -> &str {
        "recording-mock"
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        Ok(())
    }

    async fn complete_json(
        &self,
        system: &str,
        user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.recorded
            .lock()
            .unwrap()
            .calls
            .push((system.to_string(), user.to_string()));

        let value = if system.contains("summarizing a batch") {
            let mut summaries = Vec::new();
            if user.contains("src/api.rs") {
                summaries.push(json!({
                    "rel_path": "src/api.rs",
                    "intent": "Expose /api/orders endpoint and validate order IDs",
                    "subsystem": "backend-api",
                    "risk_signals": ["input-validation"],
                    "references": ["/api/orders"]
                }));
            }
            if user.contains("src/client.ts") {
                summaries.push(json!({
                    "rel_path": "src/client.ts",
                    "intent": "Fetch orders from backend /api/orders endpoint",
                    "subsystem": "web-client",
                    "risk_signals": [],
                    "references": ["/api/orders"]
                }));
            }
            json!({ "file_summaries": summaries })
        } else {
            let parsed_user: Value = serde_json::from_str(user).unwrap_or_else(|_| json!({}));
            let mut backend_hunks = Vec::new();
            let mut web_hunks = Vec::new();

            let mut collected_ids: Vec<String> = Vec::new();
            if let Some(ids) = parsed_user
                .get("handwritten_hunk_ids")
                .and_then(|v| v.as_array())
            {
                for id_val in ids {
                    if let Some(id) = id_val.as_str() {
                        collected_ids.push(id.to_string());
                    }
                }
            } else if let Some(files) = parsed_user.get("files").and_then(|v| v.as_array()) {
                for file in files {
                    if let Some(ids) = file.get("hunk_ids").and_then(|v| v.as_array()) {
                        collected_ids
                            .extend(ids.iter().filter_map(|v| v.as_str()).map(str::to_string));
                    }
                    if let Some(hunks) = file.get("hunks").and_then(|v| v.as_array()) {
                        for hunk in hunks {
                            if let Some(id) = hunk.get("id").and_then(|v| v.as_str()) {
                                collected_ids.push(id.to_string());
                            }
                        }
                    }
                }
            }

            for id in collected_ids {
                if self.omit_hunk_id.as_deref() == Some(id.as_str()) {
                    continue;
                }
                if id.starts_with("web:") {
                    web_hunks.push(id);
                } else {
                    backend_hunks.push(id);
                }
            }

            let mut chapters = vec![json!({
                "id": "ch-backend-api",
                "order": 1,
                "title": "Backend Orders API",
                "risk": "medium",
                "kind": "feature",
                "summary": "Implements /api/orders handler and validation.",
                "key_decisions": [{
                    "title": "Order ID threshold",
                    "rationale": "Reject low placeholder IDs",
                    "hunk_ids": backend_hunks
                }],
                "hunk_ids": backend_hunks,
                "spec_refs": ["REQ-1"]
            })];
            if !web_hunks.is_empty() {
                chapters.push(json!({
                    "id": "ch-web-client",
                    "order": 2,
                    "title": "Web Orders Client",
                    "risk": "low",
                    "kind": "feature",
                    "summary": "Connects TS client to /api/orders.",
                    "key_decisions": [],
                    "hunk_ids": web_hunks,
                    "spec_refs": ["REQ-2"]
                }));
            }

            json!({
                "overview": "Cross-repo /api/orders endpoint and TypeScript client integration.",
                "chapters": chapters,
                "edges": [],
                "spec_traceability": [
                    {
                        "requirement": "REQ-1: Backend exposes /api/orders",
                        "status": "covered",
                        "chapter_ids": ["ch-backend-api"]
                    },
                    {
                        "requirement": "REQ-2: Web client fetches /api/orders",
                        "status": "covered",
                        "chapter_ids": ["ch-web-client"]
                    }
                ]
            })
        };

        Ok(AiJsonResponse {
            value,
            usage: AiUsage {
                input_tokens: Some(120),
                output_tokens: Some(60),
                prompt_bytes: system.len() + user.len(),
            },
            repair_attempts: 0,
        })
    }

    async fn complete_text(&self, system: &str, user: &str) -> Result<AiTextResponse, AiError> {
        self.recorded
            .lock()
            .unwrap()
            .calls
            .push((system.to_string(), user.to_string()));
        Ok(AiTextResponse {
            text: "ok".to_string(),
            usage: AiUsage::default(),
            session_id: None,
        })
    }
}

fn git(repo: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git should execute");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        repo.display(),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("mkdir repo");
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.name", "Hunkweave E2E"]);
    git(dir, &["config", "user.email", "e2e@hunkweave.local"]);
}

fn write_and_commit(repo: &Path, rel_path: &str, contents: &str, message: &str) {
    let full = repo.join(rel_path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).expect("mkdir parent");
    }
    fs::write(&full, contents).expect("write file");
    git(repo, &["add", rel_path]);
    git(repo, &["commit", "-m", message]);
}

fn initial_backend_api_rs() -> String {
    let mut lines = vec![
        "pub fn banner() -> &'static str {".to_string(),
        "    \"backend-v1\"".to_string(),
        "}".to_string(),
    ];
    for idx in 1..=18 {
        lines.push(format!("// spacer_top_{idx}"));
    }
    lines.push("pub fn handle_orders() -> &'static str {".to_string());
    lines.push("    \"/v1/orders\"".to_string());
    lines.push("}".to_string());
    for idx in 1..=18 {
        lines.push(format!("// spacer_mid_{idx}"));
    }
    lines.push("pub fn validate_order(id: u64) -> bool {".to_string());
    lines.push("    id > 0".to_string());
    lines.push("}".to_string());
    lines.join("\n") + "\n"
}

fn feature_backend_api_rs(top_padding_lines: usize, validate_min: u64) -> String {
    let mut lines = Vec::new();
    for idx in 1..=top_padding_lines {
        lines.push(format!("// inserted_header_line_{idx}"));
    }
    lines.extend([
        "pub fn banner() -> &'static str {".to_string(),
        "    \"backend-v1\"".to_string(),
        "}".to_string(),
    ]);
    for idx in 1..=18 {
        lines.push(format!("// spacer_top_{idx}"));
    }
    lines.push("pub fn handle_orders() -> &'static str {".to_string());
    lines.push("    \"/api/orders\"".to_string());
    lines.push("}".to_string());
    for idx in 1..=18 {
        lines.push(format!("// spacer_mid_{idx}"));
    }
    lines.push("pub fn validate_order(id: u64) -> bool {".to_string());
    lines.push(format!("    id > {validate_min}"));
    lines.push("}".to_string());
    lines.join("\n") + "\n"
}

fn build_seed_sql(rows: usize) -> String {
    let mut out = String::new();
    for i in 1..=rows {
        out.push_str(&format!(
            "INSERT INTO seed_items (id, label) VALUES ({i}, 'bulk_seed_row_{i}');\n"
        ));
    }
    out
}

fn collect_multi_repo_ledger(
    ws_root: &Path,
    config: &Config,
) -> (Vec<hunkweave_core::git::RepoInput>, HunkLedger, Vec<String>) {
    let target_args = vec![
        "./backend:main..HEAD".to_string(),
        "./web:main..HEAD".to_string(),
    ];
    let repos = resolve_targets(&target_args, ws_root, false, false).expect("resolve targets");
    let commit_subjects = collect_commit_subjects(&repos);

    let mut diffs = Vec::with_capacity(repos.len());
    let mut ignores = std::collections::HashMap::new();
    for repo in &repos {
        diffs.push(collect_repo_diff(repo).expect("collect repo diff"));
        ignores.insert(
            repo.repo_id.clone(),
            IgnoreMatcher::from_repo_root(&repo.root).expect("ignore matcher"),
        );
    }

    let ledger = build_hunk_ledger(
        diffs,
        &ignores,
        config.bulk_line_threshold,
        &config.custom_sensitive_globs,
    )
    .expect("build hunk ledger");

    (repos, ledger, commit_subjects)
}

fn assert_prompts_safe_and_folded(prompts: &[(String, String)], label: &str) {
    assert!(
        !prompts.is_empty(),
        "{label} should record at least one AI prompt"
    );
    for (system, user) in prompts {
        assert!(
            !system.contains("supersecret123") && !user.contains("supersecret123"),
            "{label} leaked .env secret into AI prompt!"
        );
        assert!(
            !system.contains("bulk_seed_row_500")
                && !user.contains("bulk_seed_row_500")
                && !system.contains("bulk_seed_row_1250")
                && !user.contains("bulk_seed_row_1250"),
            "{label} leaked bulk SQL seed rows into AI prompt!"
        );
    }
}

#[tokio::test]
async fn e2e_multi_repo_analyzers_server_and_continuity() {
    let ws = TempDir::new().expect("tempdir");
    let backend_dir = ws.path().join("backend");
    let web_dir = ws.path().join("web");
    init_repo(&backend_dir);
    init_repo(&web_dir);

    // Base commits on `main`
    fs::write(
        backend_dir.join("Cargo.toml"),
        "[package]\nname = \"backend\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    fs::create_dir_all(backend_dir.join("src")).unwrap();
    fs::write(backend_dir.join("src/api.rs"), initial_backend_api_rs()).unwrap();
    fs::write(backend_dir.join(".env"), "DB_SECRET=initial\n").unwrap();
    git(&backend_dir, &["add", "."]);
    git(&backend_dir, &["commit", "-m", "base backend"]);

    fs::write(
        web_dir.join("package.json"),
        "{\"name\": \"web\", \"version\": \"0.1.0\"}\n",
    )
    .unwrap();
    fs::create_dir_all(web_dir.join("src")).unwrap();
    fs::write(
        web_dir.join("src/client.ts"),
        "export async function fetchOrders() {\n  return fetch(\"/v1/orders\");\n}\n",
    )
    .unwrap();
    git(&web_dir, &["add", "."]);
    git(&web_dir, &["commit", "-m", "base web"]);

    // Feature branches with PR-like changes
    git(&backend_dir, &["checkout", "-b", "feat/orders"]);
    fs::write(
        backend_dir.join("src/api.rs"),
        feature_backend_api_rs(0, 10),
    )
    .unwrap();
    fs::create_dir_all(backend_dir.join("migrations")).unwrap();
    fs::write(
        backend_dir.join("migrations/001_seed.sql"),
        build_seed_sql(2500),
    )
    .unwrap();
    fs::write(backend_dir.join(".env"), "DB_SECRET=supersecret123\n").unwrap();
    git(&backend_dir, &["add", "."]);
    git(
        &backend_dir,
        &["commit", "-m", "feat(backend): add /api/orders and seed"],
    );

    git(&web_dir, &["checkout", "-b", "feat/orders-ui"]);
    fs::create_dir_all(web_dir.join("src/generated")).unwrap();
    fs::write(
        web_dir.join("src/generated/api.ts"),
        "// @generated by openapi-codegen\nexport interface OrderDto { id: number; }\n",
    )
    .unwrap();
    fs::write(
        web_dir.join("src/client.ts"),
        "import type { OrderDto } from \"./generated/api\";\nexport async function fetchOrders(): Promise<OrderDto[]> {\n  const res = await fetch(\"/api/orders\");\n  return res.json();\n}\n",
    )
    .unwrap();
    git(&web_dir, &["add", "."]);
    git(
        &web_dir,
        &["commit", "-m", "feat(web): consume /api/orders"],
    );

    let spec_path = ws.path().join("plan.md");
    let spec_body = "# Orders Spec\n- REQ-1: Backend exposes /api/orders\n- REQ-2: Web client fetches /api/orders\n";
    fs::write(&spec_path, spec_body).unwrap();

    let config = Config::default();
    let (repos, ledger, commit_subjects) = collect_multi_repo_ledger(ws.path(), &config);

    // Verify ledger classification & folding
    let seed_file = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "backend" && f.rel_path == "migrations/001_seed.sql")
        .expect("seed sql file in ledger");
    assert_eq!(seed_file.noise, NoiseClass::BulkData);
    assert!(seed_file.bulk_summary.is_some());

    let gen_file = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "web" && f.rel_path == "src/generated/api.ts")
        .expect("generated ts file in ledger");
    assert_eq!(gen_file.noise, NoiseClass::Generated);

    let env_file = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "backend" && f.rel_path == ".env")
        .expect(".env file in ledger");
    assert!(env_file.is_sensitive);

    let api_file = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "backend" && f.rel_path == "src/api.rs")
        .expect("backend src/api.rs in ledger");
    assert_eq!(api_file.hunks.len(), 2, "expected 2 hunks in src/api.rs");
    let hunk1_initial = api_file.hunks[0].clone();
    let hunk2_initial = api_file.hunks[1].clone();

    let web_client_file = ledger
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "web" && f.rel_path == "src/client.ts")
        .expect("web src/client.ts in ledger");
    let omitted_hunk_id = web_client_file.hunks[0].id.0.clone();

    let analysis_input = AnalysisInput {
        digests: build_ai_input_digests(&ledger),
        ledger: ledger.clone(),
        commit_subjects,
        spec_texts: vec![("plan.md".to_string(), spec_body.to_string())],
        repos: repos.clone(),
    };

    // Run DigestAiAnalyzer (intentionally omitting web hunk so verifier rescues it into Unassigned)
    let digest_provider = RecordingMockAiProvider::new(Some(omitted_hunk_id.clone()));
    let (tx1, _rx1) = mpsc::channel::<AnalysisProgress>(32);
    let (digest_plan, digest_report, _) = DigestAiAnalyzer
        .analyze(&analysis_input, &digest_provider, tx1)
        .await
        .expect("DigestAiAnalyzer succeeds");
    assert_prompts_safe_and_folded(&digest_provider.prompts(), "DigestAiAnalyzer");
    assert_eq!(digest_report.rescued_unassigned_hunks, 1);
    assert_eq!(digest_plan.unassigned_hunk_ids, vec![omitted_hunk_id]);
    assert_eq!(
        digest_plan.coverage_stats.assigned_handwritten_hunks
            + digest_plan.unassigned_hunk_ids.len(),
        digest_plan.coverage_stats.total_handwritten_hunks
    );
    assert!(digest_plan.orphan_hunk_ids.is_empty());
    assert_eq!(digest_plan.coverage_stats.folded_noise_files, 2);

    // Run AstHybridAnalyzer on the same multi-repo input with full assignment (0 rescued)
    let ast_provider = Arc::new(RecordingMockAiProvider::new(None));
    let (tx2, _rx2) = mpsc::channel::<AnalysisProgress>(32);
    let (ast_plan, ast_report, _) = AstHybridAnalyzer
        .analyze(&analysis_input, ast_provider.as_ref(), tx2)
        .await
        .expect("AstHybridAnalyzer succeeds");
    assert_prompts_safe_and_folded(&ast_provider.prompts(), "AstHybridAnalyzer");
    assert_eq!(
        ast_plan.coverage_stats.assigned_handwritten_hunks,
        ast_plan.coverage_stats.total_handwritten_hunks
    );
    assert!(ast_plan.unassigned_hunk_ids.is_empty());
    assert!(ast_plan.orphan_hunk_ids.is_empty());
    assert_eq!(ast_report.rescued_unassigned_hunks, 0);
    assert_eq!(ast_plan.coverage_stats.folded_noise_files, 2);

    // Start real hunkweave-server with isolated StateStore
    let db_path = ws.path().join("state.db");
    let store = Arc::new(StateStore::open(&db_path).expect("open state db"));
    let state = Arc::new(AppState::new(
        "sess-e2e-1",
        ledger.clone(),
        repos.clone(),
        vec![("plan.md".to_string(), spec_body.to_string())],
        Some(ast_plan.clone()),
        store.clone(),
        Some(ast_provider),
        StrategyKind::AstHybrid,
        config.clone(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));
    let launch_token = state.launch_token.clone();
    let (addr, server_handle) = bind_and_serve(state, 0).await.expect("bind_and_serve");
    let base = format!("http://{addr}");

    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("reqwest client");

    // 1. GET / serves the start screen; the launched review serves the same built Vite SPA HTML
    let start_res = client.get(format!("{base}/")).send().await.expect("GET /");
    assert_eq!(start_res.status(), reqwest::StatusCode::OK);
    let start_html = start_res.text().await.expect("start html");
    assert!(
        start_html.contains("<div id=\"root\"></div>") && start_html.contains("/assets/"),
        "expected built Vite SPA HTML at /, got:\n{start_html}"
    );
    let root_res = client
        .get(format!("{base}/r/sess-e2e-1"))
        .send()
        .await
        .expect("GET /r/sess-e2e-1");
    assert_eq!(root_res.status(), reqwest::StatusCode::OK);
    let root_html = root_res.text().await.expect("root html");
    assert!(
        root_html.contains("<div id=\"root\"></div>") && root_html.contains("/assets/"),
        "expected built Vite SPA HTML, got:\n{root_html}"
    );

    // 2. Auth handshake sets session cookie
    let auth_res = client
        .get(format!("{base}/auth?token={launch_token}"))
        .send()
        .await
        .expect("GET /auth");
    assert_eq!(auth_res.status(), reqwest::StatusCode::FOUND);
    let cookie_pair = auth_res
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie")
        .split(';')
        .next()
        .expect("cookie kv")
        .to_string();

    // 3. GET /api/r/<id>/session returns in < 1s with folded BulkData/Generated, sensitive flag, 100% coverage
    let t0 = Instant::now();
    let session_res = client
        .get(format!("{base}/api/r/sess-e2e-1/session"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .send()
        .await
        .expect("GET session");
    let session_elapsed = t0.elapsed();
    assert_eq!(session_res.status(), reqwest::StatusCode::OK);
    assert!(
        session_elapsed.as_millis() < 1000,
        "GET /api/r/<id>/session took {}ms (>= 1000ms)",
        session_elapsed.as_millis()
    );
    let session_json: Value = session_res.json().await.expect("session json");
    let total_hw = session_json["plan"]["coverage_stats"]["total_handwritten_hunks"]
        .as_u64()
        .unwrap();
    let assigned_hw = session_json["plan"]["coverage_stats"]["assigned_handwritten_hunks"]
        .as_u64()
        .unwrap();
    assert!(total_hw > 0);
    assert_eq!(assigned_hw, total_hw);
    assert_eq!(
        session_json["plan"]["coverage_stats"]["folded_noise_files"].as_u64(),
        Some(2)
    );
    let session_files = session_json["ledger"]["files"]
        .as_array()
        .expect("ledger.files array");
    assert!(
        session_files
            .iter()
            .any(|f| { f["rel_path"] == "migrations/001_seed.sql" && f["noise"] == "bulk_data" })
    );
    assert!(
        session_files
            .iter()
            .any(|f| { f["rel_path"] == "src/generated/api.ts" && f["noise"] == "generated" })
    );
    assert!(
        session_files
            .iter()
            .any(|f| { f["rel_path"] == ".env" && f["is_sensitive"] == true })
    );

    // Mark hunk 1 reviewed + attach note to hunk 2
    let put_res = client
        .put(format!(
            "{base}/api/r/sess-e2e-1/hunks/{}/status",
            hunk1_initial.content_hash.as_str()
        ))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(reqwest::header::ORIGIN, &base)
        .json(&json!({ "reviewed": true }))
        .send()
        .await
        .expect("PUT hunk status");
    assert_eq!(put_res.status(), reqwest::StatusCode::OK);

    let note_draft = ReviewNoteDraft {
        chapter_id: Some("ch-backend-api".to_string()),
        hunk_id: Some(hunk2_initial.id.0.clone()),
        content_hash: Some(hunk2_initial.content_hash.0.clone()),
        repo_id: Some("backend".to_string()),
        file_path: Some("src/api.rs".to_string()),
        line_start: Some(hunk2_initial.new_start),
        line_end: Some(hunk2_initial.new_start + hunk2_initial.new_count),
        body: "Check validate_order upper bound".to_string(),
        severity: Some("warning".to_string()),
    };
    let post_note_res = client
        .post(format!("{base}/api/r/sess-e2e-1/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(reqwest::header::ORIGIN, &base)
        .json(&note_draft)
        .send()
        .await
        .expect("POST notes");
    assert_eq!(post_note_res.status(), reqwest::StatusCode::CREATED);

    server_handle.abort();
    drop(store);

    // Continuity test: insert 12 lines above hunk 1 (preserving hunk 1 content_hash)
    // and modify hunk 2 so its note moves to `changed_notes`.
    write_and_commit(
        &backend_dir,
        "src/api.rs",
        &feature_backend_api_rs(12, 20),
        "chore: add file header comments and tighten validate_order",
    );

    let (repos2, ledger2, _) = collect_multi_repo_ledger(ws.path(), &config);
    let api_file2 = ledger2
        .files
        .iter()
        .find(|f| f.repo_id.as_str() == "backend" && f.rel_path == "src/api.rs")
        .expect("updated src/api.rs");
    let shifted_hunk1 = api_file2
        .hunks
        .iter()
        .find(|h| h.content_hash == hunk1_initial.content_hash)
        .expect("hunk 1 content_hash must remain identical after inserting 12 lines above");
    assert_eq!(shifted_hunk1.new_start, hunk1_initial.new_start + 12);
    assert!(
        !api_file2
            .hunks
            .iter()
            .any(|h| h.content_hash == hunk2_initial.content_hash),
        "edited hunk 2 must have a new content_hash"
    );

    let store2 = Arc::new(StateStore::open(&db_path).expect("reopen state db"));
    let uncloned = store2
        .load_notes_for_session("sess-e2e-2", &ledger2)
        .expect("load isolated notes");
    assert!(
        uncloned.attached.is_empty() && uncloned.changed_notes.is_empty(),
        "independent review sessions must not leak notes from sess-e2e-1"
    );
    let cloned = store2
        .clone_notes_to_session("sess-e2e-1", "sess-e2e-2")
        .expect("clone notes for verification continuity");
    assert_eq!(cloned, 1);
    let uncloned_reviewed = store2
        .load_reviewed_hashes_for_session(
            "sess-e2e-2",
            std::slice::from_ref(&hunk1_initial.content_hash.0),
        )
        .expect("load isolated reviewed hashes");
    assert!(
        uncloned_reviewed.is_empty(),
        "independent review sessions must not leak reviewed hunks from sess-e2e-1"
    );
    let cloned_reviewed = store2
        .clone_reviewed_to_session("sess-e2e-1", "sess-e2e-2")
        .expect("clone reviewed hashes for verification continuity");
    assert_eq!(cloned_reviewed, 1);
    let state2 = Arc::new(AppState::new(
        "sess-e2e-2",
        ledger2,
        repos2,
        vec![("plan.md".to_string(), spec_body.to_string())],
        None,
        store2,
        None,
        StrategyKind::None,
        config,
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));
    let launch_token2 = state2.launch_token.clone();
    let (addr2, server_handle2) = bind_and_serve(state2, 0).await.expect("bind_and_serve 2");
    let base2 = format!("http://{addr2}");

    let auth_res2 = client
        .get(format!("{base2}/auth?token={launch_token2}"))
        .send()
        .await
        .expect("GET /auth 2");
    assert_eq!(auth_res2.status(), reqwest::StatusCode::FOUND);
    let cookie2 = auth_res2
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie 2")
        .split(';')
        .next()
        .expect("cookie kv 2")
        .to_string();

    let session_res2 = client
        .get(format!("{base2}/api/r/sess-e2e-2/session"))
        .header(reqwest::header::COOKIE, &cookie2)
        .send()
        .await
        .expect("GET session 2");
    assert_eq!(session_res2.status(), reqwest::StatusCode::OK);
    let session_json2: Value = session_res2.json().await.expect("session json 2");

    let reviewed_hashes: Vec<String> =
        serde_json::from_value(session_json2["reviewed_hashes"].clone())
            .expect("reviewed_hashes array");
    assert!(
        reviewed_hashes.contains(&hunk1_initial.content_hash.0),
        "hunk 1 must retain reviewed=true via content_hash: {reviewed_hashes:?}"
    );

    let changed_notes = session_json2["changed_notes"]
        .as_array()
        .expect("changed_notes array");
    assert_eq!(
        changed_notes.len(),
        1,
        "expected 1 changed_note: {changed_notes:?}"
    );
    assert_eq!(
        changed_notes[0]["body"].as_str(),
        Some("Check validate_order upper bound")
    );
    assert_eq!(
        session_json2["notes"].as_array().map(Vec::len),
        Some(0),
        "edited hunk note should no longer be in active attached notes"
    );

    server_handle2.abort();
}
