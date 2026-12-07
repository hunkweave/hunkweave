//! Fixtures and mock providers shared by the server integration tests.
#![allow(dead_code)]

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use hunkweave_ai::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, ProgressCallback, ProviderKind,
};
use hunkweave_core::config::IgnoreMatcher;
use hunkweave_core::git::{DiffScope, RepoInput, collect_repo_diff};
use hunkweave_core::ledger::build_hunk_ledger;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{HunkLedger, NoiseClass};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;

pub struct MockServerAiProvider {
    calls: AtomicUsize,
    explain_calls: AtomicUsize,
    reduce_plan: Mutex<Option<Value>>,
    explain_response: Mutex<Value>,
}

impl MockServerAiProvider {
    pub fn new(reduce_plan: Value, explain_response: Value) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            explain_calls: AtomicUsize::new(0),
            reduce_plan: Mutex::new(Some(reduce_plan)),
            explain_response: Mutex::new(explain_response),
        }
    }

    pub fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    pub fn explain_call_count(&self) -> usize {
        self.explain_calls.load(Ordering::SeqCst)
    }
}

fn batch_summary(intent: &str) -> Value {
    json!({
        "file_summaries": [{
            "rel_path": "src/lib.rs",
            "intent": intent,
            "subsystem": "core",
            "risk_signals": [],
            "references": []
        }]
    })
}

#[async_trait]
impl AiProvider for MockServerAiProvider {
    fn name(&self) -> &str {
        "mock-provider"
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
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let value = if system.contains("code-review explainer") {
            self.explain_calls.fetch_add(1, Ordering::SeqCst);
            self.explain_response.lock().unwrap().clone()
        } else if system.contains("summarize a single file change") {
            json!({ "summary": "Mock context summary for changed file." })
        } else if system.contains("summarizing a batch") {
            batch_summary("Add greet helper")
        } else {
            self.reduce_plan
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| json!({"overview": "empty", "chapters": []}))
        };

        Ok(AiJsonResponse {
            value,
            usage: AiUsage {
                input_tokens: Some(42),
                output_tokens: Some(21),
                prompt_bytes: 128,
            },
            repair_attempts: 0,
        })
    }

    async fn complete_json_with_progress(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
        on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        if let Some(cb) = on_progress {
            cb("Thinking through selection…".to_string());
        }
        self.complete_json(system, user, json_schema).await
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        Ok(AiTextResponse {
            text: "ok".to_string(),
            usage: AiUsage::default(),
            session_id: None,
        })
    }

    async fn complete_text_stream(
        &self,
        system: &str,
        user: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<hunkweave_ai::TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(cb) = on_progress {
            cb("Thinking through chat…".to_string());
        }
        if let Some(cb) = on_delta {
            cb("Streamed ".to_string());
            cb("chat answer.".to_string());
        }
        Ok(AiTextResponse {
            text: "Streamed chat answer.".to_string(),
            usage: AiUsage {
                input_tokens: Some(120),
                output_tokens: Some(45),
                prompt_bytes: system.len() + user.len(),
            },
            session_id: Some("mock-cli-sess-1".to_string()),
        })
    }
}

pub struct DelayedMockProvider {
    pub hunk_id: String,
    pub delay: std::time::Duration,
}

#[async_trait]
impl AiProvider for DelayedMockProvider {
    fn name(&self) -> &str {
        "delayed-mock"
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
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        tokio::time::sleep(self.delay).await;
        let value = if system.contains("summarizing a batch") {
            batch_summary("Delayed summary")
        } else {
            json!({
                "overview": "Rerun AI plan",
                "chapters": [{
                    "id": "ch-rerun",
                    "order": 1,
                    "title": "Rerun Chapter",
                    "risk": "medium",
                    "kind": "feature",
                    "summary": "Generated by delayed rerun",
                    "hunk_ids": [self.hunk_id.clone()]
                }]
            })
        };

        Ok(AiJsonResponse {
            value,
            usage: AiUsage::default(),
            repair_attempts: 0,
        })
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        Ok(AiTextResponse {
            text: "ok".to_string(),
            usage: AiUsage::default(),
            session_id: None,
        })
    }
}

pub struct DropFlag(pub Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Never answers; records when its in-flight call starts and when it is dropped.
pub struct HangingProvider {
    pub started: Arc<AtomicBool>,
    pub dropped: Arc<AtomicBool>,
    pub panic_instead: bool,
}

#[async_trait]
impl AiProvider for HangingProvider {
    fn name(&self) -> &str {
        "hanging-mock"
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        Ok(())
    }

    async fn complete_json(
        &self,
        _system: &str,
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        if self.panic_instead {
            panic!("provider blew up");
        }
        let _flag = DropFlag(self.dropped.clone());
        self.started.store(true, Ordering::SeqCst);
        std::future::pending::<()>().await;
        unreachable!()
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        Err(AiError::Analysis("unused".into()))
    }
}

/// Counts calls and holds each one until `release` is called.
pub struct BlockingProvider {
    pub calls: AtomicUsize,
    pub started: Arc<AtomicBool>,
    pub dropped: Arc<AtomicBool>,
    gate: Semaphore,
}

impl BlockingProvider {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            started: Arc::new(AtomicBool::new(false)),
            dropped: Arc::new(AtomicBool::new(false)),
            gate: Semaphore::new(0),
        })
    }

    pub fn release(&self) {
        self.gate.add_permits(Semaphore::MAX_PERMITS / 2);
    }

    pub fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl AiProvider for BlockingProvider {
    fn name(&self) -> &str {
        "blocking-mock"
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
        _user: &str,
        _json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let flag = DropFlag(self.dropped.clone());
        self.started.store(true, Ordering::SeqCst);
        let permit = self.gate.acquire().await.expect("gate open");
        permit.forget();
        std::mem::forget(flag);
        let value = if system.contains("summarizing a batch") {
            batch_summary("Blocked summary")
        } else {
            json!({"overview": "Blocked plan", "chapters": []})
        };
        Ok(AiJsonResponse {
            value,
            usage: AiUsage::default(),
            repair_attempts: 0,
        })
    }

    async fn complete_text(&self, _system: &str, _user: &str) -> Result<AiTextResponse, AiError> {
        Err(AiError::Analysis("unused".into()))
    }
}

pub async fn wait_for_flag(flag: &AtomicBool) -> bool {
    for _ in 0..200 {
        if flag.load(Ordering::SeqCst) {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    false
}

pub fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

pub struct TestRepoFixture {
    pub dir: TempDir,
    pub repo_root: PathBuf,
    pub db_path: PathBuf,
    pub ledger: HunkLedger,
    pub repos: Vec<RepoInput>,
    pub store: Arc<StateStore>,
    pub handwritten_hunk_id: String,
    pub handwritten_hash: String,
    pub bulk_rel_path: String,
}

pub fn setup_fixture() -> TestRepoFixture {
    let dir = TempDir::new().expect("tempdir");
    let repo_root = dir.path().join("repo");
    fs::create_dir_all(repo_root.join("src")).expect("mkdir src");

    git(&repo_root, &["init"]);
    git(&repo_root, &["config", "user.name", "Test User"]);
    git(&repo_root, &["config", "user.email", "test@example.com"]);

    fs::write(
        repo_root.join("src/lib.rs"),
        "pub fn greet() -> &'static str {\n    \"hello\"\n}\n",
    )
    .expect("write initial lib.rs");
    fs::write(repo_root.join(".env"), "SECRET=initial\n").expect("write .env");
    git(&repo_root, &["add", "."]);
    git(&repo_root, &["commit", "-m", "initial"]);

    // Modify hand-written file, add folded bulk file, and modify sensitive file.
    fs::write(
        repo_root.join("src/lib.rs"),
        "pub fn greet(name: &str) -> String {\n    format!(\"hello, {name}\")\n}\n\npub fn extra() -> usize {\n    42\n}\n",
    )
    .expect("modify lib.rs");

    let bulk_lines = (1..=40)
        .map(|i| format!("INSERT INTO items VALUES ({i});"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(repo_root.join("bulk.sql"), format!("{bulk_lines}\n")).expect("write bulk.sql");
    fs::write(repo_root.join(".env"), "SECRET=updated\n").expect("modify .env");

    let repo_input = RepoInput {
        repo_id: "repo".to_string(),
        root: repo_root.clone(),
        scope: DiffScope::WorkingTree { staged_only: false },
        branch_hint: Some("feat/server-test".to_string()),
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    };
    let raw = collect_repo_diff(&repo_input).expect("collect diff");
    let mut ignore = HashMap::new();
    ignore.insert(
        "repo".to_string(),
        IgnoreMatcher::from_repo_root(&repo_root).expect("ignore"),
    );

    // Use bulk_threshold=20 so bulk.sql is folded as BulkData while src/lib.rs stays HandWritten.
    let ledger = build_hunk_ledger(vec![raw], &ignore, 20, &[]).expect("build ledger");

    let hw_file = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .expect("src/lib.rs in ledger");
    let hw_hunk = hw_file.hunks.first().expect("lib.rs hunk");
    let handwritten_hunk_id = hw_hunk.id.0.clone();
    let handwritten_hash = hw_hunk.content_hash.0.clone();
    let bulk_file = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "bulk.sql")
        .expect("bulk.sql in ledger");
    assert_eq!(bulk_file.noise, NoiseClass::BulkData);
    let bulk_rel_path = bulk_file.rel_path.clone();

    let db_path = dir.path().join("state.db");
    let store = Arc::new(StateStore::open(&db_path).expect("open store"));

    TestRepoFixture {
        dir,
        repo_root,
        db_path,
        ledger,
        repos: vec![repo_input],
        store,
        handwritten_hunk_id,
        handwritten_hash,
        bulk_rel_path,
    }
}

pub async fn raw_http_request(addr: std::net::SocketAddr, request: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("connect");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write raw request");
    stream.shutdown().await.expect("shutdown write");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read response");
    String::from_utf8_lossy(&buf).to_string()
}
