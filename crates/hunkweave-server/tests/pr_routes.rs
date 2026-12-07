mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use common::git;
use hunkweave_ai::analyzer::StrategyKind;
use hunkweave_core::config::Config;
use hunkweave_core::git::DiffScope;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::CoreError;
use hunkweave_server::collect::collect_review_data;
use hunkweave_server::pr::{
    OpenPr, PrMetadata, PrMetadataFetcher, PrRef, pr_cache_repo_path, resolve_pr_targets,
};
use hunkweave_server::review::Review;
use hunkweave_server::selection::ReviewSelection;
use hunkweave_server::start::MAX_HEAVY_JOBS;
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};
use serde_json::{Value, json};
use tempfile::TempDir;

const URL: &str = "https://example.test/acme/app/pull/7";
const CLONE_URL: &str = "https://example.test/acme/app.git";

/// A PR host whose PR can move, fail or stall; counts every lookup.
struct FakeHost {
    meta: Mutex<PrMetadata>,
    failure: Mutex<Option<String>>,
    stall: Mutex<Option<Duration>>,
    calls: AtomicUsize,
    cwds: Mutex<Vec<PathBuf>>,
    open: Vec<OpenPr>,
}

impl FakeHost {
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    fn fail_with(&self, msg: &str) {
        *self.failure.lock().unwrap() = Some(msg.to_string());
    }

    fn edit(&self, f: impl FnOnce(&mut PrMetadata)) {
        f(&mut self.meta.lock().unwrap());
    }

    fn error(&self) -> Option<CoreError> {
        let failure = self.failure.lock().unwrap().clone();
        failure.map(CoreError::Other)
    }
}

#[async_trait]
impl PrMetadataFetcher for FakeHost {
    async fn fetch_pr_metadata(
        &self,
        _pr_ref: &PrRef,
        cwd: &Path,
    ) -> Result<PrMetadata, CoreError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.cwds.lock().unwrap().push(cwd.to_path_buf());
        // A real gh/glab cannot start in a missing directory.
        if !cwd.is_dir() {
            return Err(CoreError::Other(format!(
                "failed to run gh: no such directory {}",
                cwd.display()
            )));
        }
        let stall = *self.stall.lock().unwrap();
        if let Some(stall) = stall {
            std::thread::sleep(stall);
        }
        if let Some(err) = self.error() {
            return Err(err);
        }
        Ok(self.meta.lock().unwrap().clone())
    }

    async fn list_open(&self, _repo_root: &Path) -> Result<Vec<OpenPr>, CoreError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        match self.error() {
            Some(err) => Err(err),
            None => Ok(self.open.clone()),
        }
    }
}

fn git_out(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .expect("run git");
    assert!(out.status.success(), "git {args:?} failed");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(root: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (name, body) in files {
        fs::write(root.join(name), body).expect("write file");
        git(root, &["add", name]);
    }
    git(root, &["commit", "-m", message]);
    git_out(root, &["rev-parse", "HEAD"])
}

/// The PR's commits: `heads[0]` changes one line of one file, `heads[1]` edits it again
/// and adds a second file, `heads[2]` adds a third.
struct PrRepo {
    checkout: PathBuf,
    base: String,
    heads: Vec<String>,
}

fn init(root: &Path) {
    fs::create_dir_all(root).expect("mkdir");
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.name", "Test User"]);
    git(root, &["config", "user.email", "test@example.com"]);
}

/// A local bare remote and a clone of it whose `origin` names the PR's clone URL, with
/// every PR commit already present, so resolving never touches the network.
fn pr_repo(dir: &Path) -> PrRepo {
    let remote = dir.join("remote.git");
    fs::create_dir_all(&remote).expect("mkdir remote");
    git(&remote, &["init", "--bare", "-b", "main"]);
    let seed = dir.join("seed");
    init(&seed);
    let base = commit(&seed, &[("a.txt", "one\n")], "base");
    git(
        &seed,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&seed, &["push", "origin", "main"]);
    git(&seed, &["checkout", "-b", "feat/pr"]);
    let heads = vec![
        commit(&seed, &[("a.txt", "one\ntwo\n")], "two"),
        commit(
            &seed,
            &[("a.txt", "one\ntwo\nthree\n"), ("b.txt", "b\n")],
            "three and b",
        ),
        commit(&seed, &[("c.txt", "c\n")], "c"),
    ];
    git(&seed, &["push", "origin", "feat/pr"]);
    let checkout = dir.join("app");
    git(
        dir,
        &[
            "clone",
            remote.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    git(&checkout, &["remote", "set-url", "origin", CLONE_URL]);
    PrRepo {
        checkout: fs::canonicalize(&checkout).expect("canonicalize"),
        base,
        heads,
    }
}

fn meta(base: &str, head: &str) -> PrMetadata {
    PrMetadata {
        host: "example.test".to_string(),
        owner: "acme".to_string(),
        repo: "app".to_string(),
        number: 7,
        url: URL.to_string(),
        clone_url: CLONE_URL.to_string(),
        title: "Add two".to_string(),
        author: "octo".to_string(),
        body: "Adds a second line.".to_string(),
        base_ref_name: "main".to_string(),
        head_ref_name: "feat/pr".to_string(),
        base_sha: base.to_string(),
        head_sha: head.to_string(),
    }
}

struct Env {
    dir: TempDir,
    state: Arc<AppState>,
    base: String,
    token: String,
    client: reqwest::Client,
    host: Arc<FakeHost>,
    pr: PrRepo,
    provider_log: PathBuf,
}

impl Env {
    async fn new() -> Self {
        Self::with(true).await
    }

    /// `remember_checkout: false` leaves the PR to the cache clone.
    async fn with(remember_checkout: bool) -> Self {
        let dir = TempDir::new().expect("tempdir");
        let bin = dir.path().join("bin");
        fs::create_dir_all(&bin).expect("mkdir bin");
        let provider_log = dir.path().join("provider-calls.log");
        let claude = bin.join("claude");
        fs::write(
            &claude,
            format!(
                "#!/bin/sh\necho call >> \"{}\"\nexit 1\n",
                provider_log.display()
            ),
        )
        .expect("write fake claude");
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).expect("chmod");
        let missing = |name: &str| bin.join("missing").join(name).display().to_string();
        let config = Config {
            claude_bin: claude.display().to_string(),
            codex_bin: missing("codex"),
            agy_bin: missing("agy"),
            ..Config::default()
        };

        let pr = pr_repo(dir.path());
        let host = Arc::new(FakeHost {
            meta: Mutex::new(meta(&pr.base, &pr.heads[0])),
            failure: Mutex::new(None),
            stall: Mutex::new(None),
            calls: AtomicUsize::new(0),
            cwds: Mutex::new(Vec::new()),
            open: vec![OpenPr {
                number: 7,
                title: "Add two".to_string(),
                author: "octo".to_string(),
                url: URL.to_string(),
                head_ref: "feat/pr".to_string(),
            }],
        });
        let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("store"));
        let state = Arc::new(AppState::empty(store, config, ServerConfig::default()));
        state.set_pr_host(host.clone());
        state.set_pr_cache_base(dir.path().join("cache"));
        let (addr, _handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
        let env = Self {
            token: format!("Bearer {}", state.api_token),
            base: format!("http://{addr}"),
            client: reqwest::Client::new(),
            dir,
            state,
            host,
            pr,
            provider_log,
        };
        if remember_checkout {
            let path = env.checkout();
            let (status, body) = env.post("/api/repos", json!({"path": path})).await;
            assert_eq!(status, 200, "{body}");
        }
        env
    }

    fn checkout(&self) -> String {
        self.pr.checkout.display().to_string()
    }

    fn provider_calls(&self) -> usize {
        fs::read_to_string(&self.provider_log)
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }

    fn move_head(&self, index: usize) {
        let head = self.pr.heads[index].clone();
        self.host.edit(|m| m.head_sha = head);
    }

    /// Another real repository that was never remembered.
    fn unremembered_repo(&self) -> String {
        let root = self.dir.path().join("other");
        init(&root);
        commit(&root, &[("x.txt", "x\n")], "x");
        fs::canonicalize(&root)
            .expect("canonicalize")
            .display()
            .to_string()
    }

    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
        auth: bool,
    ) -> (u16, Value) {
        // Same-origin header so the CSRF guard passes and only the auth gate decides.
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.base))
            .header(reqwest::header::ORIGIN, &self.base);
        if auth {
            req = req.header(reqwest::header::AUTHORIZATION, &self.token);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.expect("request");
        let status = resp.status().as_u16();
        let text = resp.text().await.expect("body");
        (
            status,
            serde_json::from_str(&text).unwrap_or(Value::String(text)),
        )
    }

    async fn get(&self, path: &str) -> (u16, Value) {
        self.send(reqwest::Method::GET, path, None, true).await
    }

    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        self.send(reqwest::Method::POST, path, Some(body), true)
            .await
    }

    async fn delete(&self, path: &str) -> (u16, Value) {
        self.send(reqwest::Method::DELETE, path, None, true).await
    }

    async fn start_offline(&self) -> String {
        let (status, body) = self
            .post(
                "/api/start",
                json!({"repos": [], "prs": [URL], "strategy": "none"}),
            )
            .await;
        assert_eq!(status, 200, "{body}");
        body["review_id"].as_str().expect("id").to_string()
    }

    async fn file_count(&self, id: &str) -> usize {
        let (status, session) = self.get(&format!("/api/r/{id}/session")).await;
        assert_eq!(status, 200, "{session}");
        session["ledger"]["files"].as_array().expect("files").len()
    }

    async fn head_lines(&self, id: &str) -> Value {
        let (status, body) = self
            .get(&format!(
                "/api/r/{id}/file-context?repo_id=app&path=a.txt&side=head&start_line=1&end_line=20"
            ))
            .await;
        assert_eq!(status, 200, "{body}");
        body["lines"].clone()
    }

    fn saved_selection(&self, id: &str) -> ReviewSelection {
        let json = self
            .state
            .store
            .load_review_selection(id)
            .expect("load")
            .expect("saved");
        serde_json::from_str(&json).expect("selection")
    }
}

#[tokio::test]
async fn pr_lookup_by_url_shows_title_author_and_size() {
    let env = Env::new().await;
    let (status, body) = env.post("/api/prs/lookup", json!({"pr": URL})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["url"], json!(URL));
    assert_eq!(body["number"], json!(7));
    assert_eq!(body["title"], json!("Add two"));
    assert_eq!(body["author"], json!("octo"));
    assert_eq!(body["repo_name"], json!("app"));
    assert_eq!(body["base_ref"], json!("main"));
    assert_eq!(body["head_ref"], json!("feat/pr"));
    assert_eq!(
        (&body["files"], &body["added"], &body["removed"]),
        (&json!(1), &json!(1), &json!(0)),
        "{body}"
    );
}

#[tokio::test]
async fn pr_lookup_by_number_needs_a_remembered_repository() {
    let env = Env::new().await;
    let (status, body) = env.post("/api/prs/lookup", json!({"pr": "7"})).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], json!("a PR number needs a repository"));

    let other = env.unremembered_repo();
    let (status, body) = env
        .post("/api/prs/lookup", json!({"pr": "7", "repo_path": other}))
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!(format!("not a remembered repository: {other}"))
    );
    assert_eq!(env.host.calls(), 0);

    let (status, body) = env
        .post(
            "/api/prs/lookup",
            json!({"pr": "7", "repo_path": env.checkout()}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["title"], json!("Add two"));
    let cwds = env.host.cwds.lock().unwrap().clone();
    assert_eq!(cwds, vec![env.pr.checkout.clone()]);
}

#[tokio::test]
async fn pr_lookup_rejects_malformed_input_without_spawning() {
    let env = Env::new().await;
    for bad in [
        "--upload-pack=x",
        "https://evil.test/../x/pull/1",
        "1; rm -rf /",
        "",
    ] {
        let (status, body) = env.post("/api/prs/lookup", json!({"pr": bad})).await;
        assert_eq!(status, 400, "{bad}: {body}");
    }
    assert_eq!(env.host.calls(), 0);
}

#[tokio::test]
async fn open_pr_list_comes_from_the_host_and_reports_its_error() {
    let env = Env::new().await;
    let (status, body) = env
        .post("/api/prs/open", json!({"path": env.checkout()}))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, serde_json::to_value(&env.host.open).unwrap());

    let plain = env.dir.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    let plain = plain.display().to_string();
    let (status, body) = env.post("/api/prs/open", json!({"path": plain})).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!(format!("not a git repository: {plain}"))
    );

    let other = env.unremembered_repo();
    let (status, body) = env.post("/api/prs/open", json!({"path": other})).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!(format!("not a remembered repository: {other}"))
    );
    assert_eq!(env.host.calls(), 1, "only the first list reached the host");

    env.host.fail_with("gh: not logged in");
    let (status, body) = env
        .post("/api/prs/open", json!({"path": env.checkout()}))
        .await;
    assert_eq!(status, 502, "{body}");
    assert!(
        body["error"].as_str().unwrap().contains("not logged in"),
        "{body}"
    );
}

#[tokio::test]
async fn preview_and_start_of_a_pr_open_a_pr_review() {
    let env = Env::new().await;
    let (status, preview) = env
        .post(
            "/api/start/preview",
            json!({"repos": [], "prs": [URL], "spec_paths": []}),
        )
        .await;
    assert_eq!(status, 200, "{preview}");
    assert_eq!(preview["repos"].as_array().expect("repos").len(), 1);
    assert_eq!(preview["repos"][0]["files"], json!(1));
    assert_eq!(preview["pr_specs"], json!(1));
    assert_eq!(preview["fingerprint"].as_str().expect("fp").len(), 64);

    let id = env.start_offline().await;
    let selection = env.saved_selection(&id);
    assert_eq!(selection.repos.len(), 1);
    assert_eq!(selection.repos[0].pr_url.as_deref(), Some(URL));
    assert_eq!(selection.extra_specs[0].0, "PR #7 (acme/app)");
    assert_eq!(id, selection.review_id());
    // The review holds the commits it was opened on, not the movable PR refs.
    assert_eq!(
        selection.repos[0].scope,
        DiffScope::CommitRefs {
            base_sha: env.pr.base.clone(),
            head_sha: env.pr.heads[0].clone(),
        }
    );
}

#[tokio::test]
async fn pr_spellings_share_one_review_id() {
    let env = Env::new().await;
    // The host answers with a non-canonical URL; the review keeps the canonical one.
    env.host.edit(|m| m.url = format!("{URL}/files"));
    let (status, body) = env
        .post("/api/prs/lookup", json!({"pr": format!("{URL}/")}))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["url"], json!(URL));

    let mut ids = Vec::new();
    for spelling in [format!("{URL}/"), format!("{URL}/files"), URL.to_string()] {
        let (status, body) = env
            .post(
                "/api/start",
                json!({"repos": [], "prs": [spelling], "strategy": "none"}),
            )
            .await;
        assert_eq!(status, 200, "{spelling}: {body}");
        ids.push(body["review_id"].as_str().expect("id").to_string());
    }
    assert!(ids.iter().all(|id| *id == ids[0]), "{ids:?}");
    assert_eq!(
        env.saved_selection(&ids[0]).repos[0].pr_url.as_deref(),
        Some(URL)
    );
}

#[tokio::test]
async fn start_refuses_prs_mixed_with_repositories() {
    let env = Env::new().await;
    let repo = json!({"path": env.checkout(), "scope": {"kind": "uncommitted", "part": "all"}});
    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [repo], "prs": [URL], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!("choose repositories or pull requests, not both")
    );
    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [], "prs": [], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!("pick at least one repository or pull request")
    );
    assert_eq!(env.host.calls(), 0);
}

#[tokio::test]
async fn ai_start_refuses_a_pr_that_changed_since_its_preview() {
    let env = Env::new().await;
    let preview = json!({"repos": [], "prs": [URL], "spec_paths": []});
    let start = |fingerprint: &Value| json!({"repos": [], "prs": [URL], "strategy": "digest-ai", "provider": "claude", "fingerprint": fingerprint});

    let (status, body) = env.post("/api/start/preview", preview.clone()).await;
    assert_eq!(status, 200, "{body}");
    let stale = body["fingerprint"].clone();
    env.move_head(1);
    let (status, body) = env.post("/api/start", start(&stale)).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"], json!("changed since preview"));

    let (status, body) = env.post("/api/start/preview", preview).await;
    assert_eq!(status, 200, "{body}");
    let fresh = body["fingerprint"].clone();
    assert_ne!(fresh, stale);
    // The description is sent too, so an edit to it alone is a change.
    env.host.edit(|m| m.body = "Now also adds b.".to_string());
    let (status, body) = env.post("/api/start", start(&fresh)).await;
    assert_eq!(status, 409, "{body}");

    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(recent, json!([]), "a refused start opens nothing");
    assert_eq!(env.provider_calls(), 0);
}

#[tokio::test]
async fn resume_refetches_the_pr_head() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    assert_eq!(env.file_count(&id).await, 1);

    env.move_head(1);
    env.host.edit(|m| m.title = "Add three and b".to_string());
    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(env.file_count(&id).await, 2);
    let saved = env.saved_selection(&id);
    assert_eq!(
        saved.extra_specs[0].1.lines().next(),
        Some("# Add three and b")
    );

    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    // Moved again after the close: the rebuild must fetch, not reuse the saved commits.
    env.move_head(2);
    env.host.edit(|m| m.title = "Add c".to_string());
    assert_eq!(env.file_count(&id).await, 3);
    let saved = env.saved_selection(&id);
    assert_eq!(saved.extra_specs[0].1.lines().next(), Some("# Add c"));
    assert_eq!(
        saved.repos[0].scope,
        DiffScope::CommitRefs {
            base_sha: env.pr.base.clone(),
            head_sha: env.pr.heads[2].clone(),
        }
    );
}

#[tokio::test]
async fn an_open_pr_review_keeps_its_commits_when_the_pr_moves() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    let before = env.head_lines(&id).await;
    assert_eq!(before, json!(["one", "two"]));

    env.move_head(1);
    let (status, body) = env.post("/api/prs/lookup", json!({"pr": URL})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["files"], json!(2), "the lookup sees the new head");

    assert_eq!(env.file_count(&id).await, 1);
    assert_eq!(env.head_lines(&id).await, before);

    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(env.file_count(&id).await, 2);
    assert_eq!(env.head_lines(&id).await, json!(["one", "two", "three"]));
}

#[tokio::test]
async fn resume_reports_an_unreachable_pr_instead_of_a_stale_review() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    env.host
        .fail_with("gh: could not resolve host example.test");

    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 502, "{body}");
    let error = body["error"].as_str().expect("error");
    assert!(
        error.contains(&format!("could not refresh pull request {URL}")),
        "{error}"
    );

    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    let (status, body) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 502, "{body}");
    let (_, reviews) = env.get("/api/reviews").await;
    assert!(
        reviews
            .as_array()
            .expect("reviews")
            .iter()
            .all(|r| r["id"] != json!(id)),
        "{reviews}"
    );
}

#[tokio::test]
async fn pr_refresh_and_rebuild_run_as_bounded_jobs() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    env.state.set_pr_timeout(Duration::from_secs(1));

    // No free heavy-job slot: the refresh gives up at the limit without asking the host.
    let held = env
        .state
        .heavy_jobs
        .clone()
        .acquire_many_owned(MAX_HEAVY_JOBS as u32)
        .await
        .expect("hold every slot");
    let calls = env.host.calls();
    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 504, "{body}");
    assert_eq!(env.host.calls(), calls);
    drop(held);

    *env.host.stall.lock().unwrap() = Some(Duration::from_millis(2500));
    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 504, "{body}");
    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    let (status, body) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 504, "{body}");
}

#[tokio::test]
async fn pr_routes_never_call_a_provider() {
    let env = Env::new().await;
    let (status, body) = env.post("/api/prs/lookup", json!({"pr": URL})).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = env
        .post("/api/prs/open", json!({"path": env.checkout()}))
        .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = env
        .post(
            "/api/start/preview",
            json!({"repos": [], "prs": [URL], "spec_paths": []}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let id = env.start_offline().await;
    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    assert_eq!(env.file_count(&id).await, 1);
    assert_eq!(env.provider_calls(), 0);
}

#[tokio::test]
async fn pr_routes_require_auth() {
    let env = Env::new().await;
    let routes = [
        ("/api/prs/lookup", json!({"pr": URL})),
        ("/api/prs/open", json!({"path": env.checkout()})),
    ];
    for (route, body) in routes {
        let (status, resp) = env
            .send(reqwest::Method::POST, route, Some(body.clone()), false)
            .await;
        assert_eq!(status, 401, "{route}: {resp}");
        let (status, resp) = env
            .send(reqwest::Method::POST, route, Some(body), true)
            .await;
        assert_ne!(status, 401, "{route}: {resp}");
    }
}

#[tokio::test]
async fn a_cache_backed_pr_review_stays_read_only_across_refresh_and_rebuild() {
    let env = Env::with(false).await;
    // The PR's cache clone already exists, with every commit, so nothing is fetched.
    let cache = pr_cache_repo_path(&env.dir.path().join("cache"), "example.test", "acme", "app");
    fs::create_dir_all(cache.parent().unwrap()).unwrap();
    let remote = env.dir.path().join("remote.git");
    git(
        env.dir.path(),
        &["clone", remote.to_str().unwrap(), cache.to_str().unwrap()],
    );
    git(&cache, &["remote", "set-url", "origin", CLONE_URL]);

    let id = env.start_offline().await;
    let read_only = |session: &Value| session["ledger"]["repos"][0]["is_readonly_cache"].clone();
    let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{session}");
    assert_eq!(read_only(&session), json!(true), "{session}");

    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (_, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(read_only(&session), json!(true), "after refresh: {session}");

    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{session}");
    assert_eq!(read_only(&session), json!(true), "after rebuild: {session}");
}

#[tokio::test]
async fn a_closed_pr_review_whose_cache_clone_was_deleted_reopens_with_a_new_clone() {
    let env = Env::with(false).await;
    let remote = env.dir.path().join("remote.git");
    env.host
        .edit(|m| m.clone_url = format!("file://{}", remote.display()));
    let id = env.start_offline().await;
    let cache = pr_cache_repo_path(&env.dir.path().join("cache"), "example.test", "acme", "app");
    assert_eq!(env.saved_selection(&id).repos[0].root, cache);

    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    fs::remove_dir_all(&cache).expect("delete the cache clone");

    let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{session}");
    assert!(cache.join(".git").is_dir(), "the clone is recreated");
    assert_eq!(
        session["ledger"]["files"].as_array().expect("files").len(),
        1
    );
}

#[tokio::test]
async fn only_open_and_refresh_reopen_a_closed_pr_review() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);

    // A passive poll must not reach gh or git.
    let calls = env.host.calls();
    let (status, body) = env.get(&format!("/api/r/{id}/revision")).await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(
        body["error"],
        json!("review is not open; reload to reopen it")
    );
    assert_eq!(env.host.calls(), calls);

    assert_eq!(env.file_count(&id).await, 1);
    assert_eq!(env.host.calls(), calls + 1);
    let (status, body) = env.get(&format!("/api/r/{id}/revision")).await;
    assert_eq!(status, 200, "{body}");
}

#[tokio::test]
async fn a_stalled_pr_rebuild_does_not_hold_up_another_closed_review() {
    let env = Env::new().await;
    let id = env.start_offline().await;
    // A second saved PR review: the same PR with one more spec, so another id.
    let mut other = env.saved_selection(&id);
    other
        .extra_specs
        .push(("notes".to_string(), "x".to_string()));
    let other_id = other.review_id();
    assert_ne!(other_id, id);
    env.state
        .store
        .save_review_selection(&other_id, "other", &serde_json::to_string(&other).unwrap())
        .expect("save");
    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);

    *env.host.stall.lock().unwrap() = Some(Duration::from_secs(3));
    let calls = env.host.calls();
    let rebuild = {
        let (client, url, token) = (
            env.client.clone(),
            format!("{}/api/r/{id}/session", env.base),
            env.token.clone(),
        );
        tokio::spawn(async move {
            client
                .get(url)
                .header(reqwest::header::AUTHORIZATION, token)
                .send()
                .await
        })
    };
    while env.host.calls() == calls {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let started = std::time::Instant::now();
    let (status, body) = env.get(&format!("/api/r/{other_id}/revision")).await;
    assert_eq!(status, 404, "{body}");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "waited {:?} behind the stalled rebuild",
        started.elapsed()
    );
    let resp = rebuild.await.unwrap().expect("rebuild request");
    assert_eq!(resp.status().as_u16(), 200);
}

#[tokio::test]
async fn a_cli_opened_pr_review_keeps_its_commits_when_the_pr_moves() {
    let env = Env::new().await;
    // What `hunkweave pr <url>` does before it serves the review.
    let bundle = resolve_pr_targets(
        &[URL.to_string()],
        env.host.as_ref(),
        std::slice::from_ref(&env.pr.checkout),
        &env.dir.path().join("cache"),
        true,
    )
    .await
    .expect("resolve");
    let selection = ReviewSelection {
        repos: bundle.repos,
        extra_specs: bundle.spec_texts,
        strategy: "none".to_string(),
        ..ReviewSelection::default()
    };
    let data = collect_review_data(&selection, &env.state.base_config).expect("collect");
    let id = selection.review_id();
    let review = Review::new(
        id.clone(),
        selection.title(),
        selection,
        data,
        env.state.store.clone(),
        None,
        StrategyKind::None,
        env.state.base_config.clone(),
    );
    env.state.open_review(review).await.expect("open");
    let before = env.head_lines(&id).await;
    assert_eq!(before, json!(["one", "two"]));

    env.move_head(1);
    let (status, body) = env.post("/api/prs/lookup", json!({"pr": URL})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(env.head_lines(&id).await, before);
}
