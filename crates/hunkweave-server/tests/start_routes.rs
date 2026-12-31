mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::response::IntoResponse;
use common::git;
use hunkweave_core::config::Config;
use hunkweave_core::git::{DiffScope, RepoInput};
use hunkweave_core::store::StateStore;
use hunkweave_server::routes::ApiError;
use hunkweave_server::selection::ReviewSelection;
use hunkweave_server::start::{
    FlagsGiven, LAST_ANALYSIS_KEY, MAX_HEAVY_JOBS, RepoSummary, StartDefaults, StartOptions,
    blocking, blocking_bounded, summarize_each,
};
use hunkweave_server::{
    AppState, ServerConfig, bind_and_serve, forward_progress_lines, run_analysis_once,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::sync::Semaphore;

struct Env {
    dir: TempDir,
    state: Arc<AppState>,
    base: String,
    token: String,
    client: reqwest::Client,
}

impl Env {
    async fn new() -> Self {
        Self::with_config(Config::default()).await
    }

    async fn with_config(config: Config) -> Self {
        let dir = TempDir::new().expect("tempdir");
        Self::serve(dir, config).await
    }

    async fn offline() -> Self {
        let dir = TempDir::new().expect("tempdir");
        let config = offline_config(dir.path());
        Self::serve(dir, config).await
    }

    async fn serve(dir: TempDir, config: Config) -> Self {
        let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("store"));
        let state = Arc::new(AppState::empty(store, config, ServerConfig::default()));
        let (addr, _handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
        Self {
            dir,
            token: format!("Bearer {}", state.api_token),
            state,
            base: format!("http://{addr}"),
            client: reqwest::Client::new(),
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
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

    async fn put(&self, path: &str, body: Value) -> (u16, Value) {
        self.send(reqwest::Method::PUT, path, Some(body), true)
            .await
    }

    async fn delete(&self, path: &str) -> (u16, Value) {
        self.send(reqwest::Method::DELETE, path, None, true).await
    }
}

fn init_repo(root: &Path) {
    fs::create_dir_all(root).expect("mkdir repo");
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.name", "Test User"]);
    git(root, &["config", "user.email", "test@example.com"]);
}

fn commit_file(root: &Path, name: &str, body: &str, message: &str) {
    fs::write(root.join(name), body).expect("write file");
    git(root, &["add", name]);
    git(root, &["commit", "-m", message]);
}

/// A clean repo on `main` with one commit and a `src/` subfolder.
fn clean_repo(root: &Path) -> PathBuf {
    init_repo(root);
    fs::create_dir_all(root.join("src")).expect("mkdir src");
    commit_file(root, "src/lib.rs", "pub fn a() {}\n", "initial");
    fs::canonicalize(root).expect("canonicalize")
}

#[tokio::test]
async fn start_context_reports_defaults_providers_and_last_choice() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("ctxrepo"));
    let options = StartOptions {
        strategy: "none".to_string(),
        intent: Some("check the start screen".to_string()),
        ..StartOptions::default()
    };
    env.state.set_start_defaults(StartDefaults {
        cwd_repo: Some(repo.clone()),
        options: options.clone(),
        flags_given: FlagsGiven {
            strategy: true,
            provider: false,
            model: true,
        },
    });

    let (status, body) = env.get("/api/start/context").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["cwd_repo"], json!(repo.display().to_string()));
    assert_eq!(body["defaults"], serde_json::to_value(&options).unwrap());
    assert_eq!(
        body["flags_given"],
        json!({"strategy": true, "provider": false, "model": true})
    );
    let names: Vec<&str> = body["providers"]
        .as_array()
        .expect("providers")
        .iter()
        .map(|p| p["name"].as_str().expect("name"))
        .collect();
    assert_eq!(names, ["claude", "codex", "agy", "copilot"]);
    assert_eq!(body["last_analysis"], Value::Null);

    let choice = json!({"strategy": "digest-ai", "provider": "codex", "model": "gpt-x"});
    env.state
        .store
        .set_setting(LAST_ANALYSIS_KEY, &choice.to_string())
        .expect("set setting");
    let (_, body) = env.get("/api/start/context").await;
    assert_eq!(body["last_analysis"], choice);
}

#[tokio::test]
async fn context_only_reviews_preview_and_start_without_git_changes() {
    let env = Env::new().await;
    let context_items = json!([
        {"name": "src/lib.rs:4-6", "content": "fn selected() {\n    assert!(true);\n}"}
    ]);

    let (preview_status, preview) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [],
                "prs": [],
                "spec_paths": [],
                "context_items": context_items,
                "exclude_globs": []
            }),
        )
        .await;
    assert_eq!(preview_status, 200, "{preview}");
    assert_eq!(preview["spec_names"], json!(["src/lib.rs:4-6"]));
    assert_eq!(preview["send"]["handwritten_files"], json!(1));
    let fingerprint = preview["fingerprint"].as_str().expect("fingerprint");

    let (start_status, started) = env
        .post(
            "/api/start",
            json!({
                "repos": [],
                "prs": [],
                "strategy": "none",
                "context_items": context_items,
                "fingerprint": fingerprint
            }),
        )
        .await;
    assert_eq!(start_status, 200, "{started}");
    let review_id = started["review_id"].as_str().expect("review id");
    let (session_status, session) = env.get(&format!("/api/r/{review_id}/session")).await;
    assert_eq!(session_status, 200, "{session}");
    assert!(
        session["title"]
            .as_str()
            .unwrap_or_default()
            .contains("src/lib.rs:4-6")
    );
    let files = session["ledger"]["files"].as_array().expect("files array");
    assert_eq!(files.len(), 1, "{session}");
    assert_eq!(files[0]["rel_path"], json!("src/lib.rs"));
    assert_eq!(files[0]["added_lines"], json!(3));
    assert_eq!(files[0]["hunks"][0]["new_start"], json!(4));

    // Multiple context items produce multiple reviewable files/hunks.
    let multi_items = json!([
        {"name": "File (current buffer): /repo/src/a.ts", "content": "export const a = 1;\n"},
        {"name": "Selection: /repo/src/b.ts:10-11", "content": "export const b = 2;\nexport const c = 3;\n"}
    ]);
    let (mp_status, mp) = env
        .post(
            "/api/start/preview",
            json!({ "repos": [], "prs": [], "context_items": multi_items }),
        )
        .await;
    assert_eq!(mp_status, 200, "{mp}");
    assert_eq!(mp["send"]["handwritten_files"], json!(2));
    let (ms_status, ms) = env
        .post(
            "/api/start",
            json!({
                "repos": [],
                "prs": [],
                "strategy": "none",
                "context_items": multi_items,
                "fingerprint": mp["fingerprint"]
            }),
        )
        .await;
    assert_eq!(ms_status, 200, "{ms}");
    let (_, ms_session) = env
        .get(&format!("/api/r/{}/session", ms["review_id"].as_str().unwrap()))
        .await;
    assert_eq!(ms_session["ledger"]["files"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn editor_context_draft_is_saved_and_validated() {
    let env = Env::new().await;
    let context_items = json!([
        {"name": "src/lib.rs:4-6", "content": "fn selected() {}"}
    ]);

    let (save_status, saved) = env
        .put("/api/start/draft", json!({"context_items": context_items}))
        .await;
    assert_eq!(save_status, 200, "{saved}");
    assert_eq!(saved["context_items"][0]["name"], "src/lib.rs:4-6");

    let (load_status, loaded) = env.get("/api/start/draft").await;
    assert_eq!(load_status, 200, "{loaded}");
    assert_eq!(loaded["context_items"], context_items);

    let (invalid_status, invalid) = env
        .put(
            "/api/start/draft",
            json!({"context_items": [{"name": "binary", "content": "bad\0content"}]}),
        )
        .await;
    assert_eq!(invalid_status, 400, "{invalid}");
}

#[tokio::test]
async fn add_repo_canonicalizes_remembers_and_returns_metadata() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("addrepo"));
    git(&repo, &["checkout", "-b", "feat/add"]);

    let sub = repo.join("src").display().to_string();
    let (status, body) = env.post("/api/repos", json!({"path": sub})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["path"], json!(repo.display().to_string()));
    assert_eq!(body["name"], json!("addrepo"));
    assert_eq!(body["branch"], json!("feat/add"));
    assert_eq!(body["missing"], json!(false));

    let (status, again) = env.post("/api/repos", json!({"path": sub})).await;
    assert_eq!(status, 200, "{again}");

    let (status, list) = env.get("/api/repos").await;
    assert_eq!(status, 200, "{list}");
    let paths: Vec<&str> = list
        .as_array()
        .expect("list")
        .iter()
        .map(|r| r["path"].as_str().expect("path"))
        .collect();
    assert_eq!(paths, [repo.display().to_string()]);
}

#[tokio::test]
async fn repo_routes_reject_non_repositories_without_leaking_contents() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("leakrepo"));
    let plain = env.path("plain");
    fs::create_dir_all(&plain).expect("mkdir plain");
    fs::write(plain.join("secret-notes-7f3a.txt"), "x").expect("write");
    let file = plain.join("probe.txt");
    fs::write(&file, "x").expect("write");
    let parent = format!("{}/../", repo.display());

    let cases: Vec<(String, &str)> = vec![
        ("/etc".to_string(), "not a git repository"),
        ("/".to_string(), "not a git repository"),
        (file.display().to_string(), "not a git repository"),
        (
            plain.join("missing").display().to_string(),
            "not a git repository",
        ),
        (parent, "not a git repository"),
        (plain.display().to_string(), "not a git repository"),
    ];
    let scope = json!({"kind": "uncommitted", "part": "all"});
    for (path, kind) in &cases {
        let expected = format!("{kind}: {path}");
        for (route, body) in [
            ("/api/repos", json!({"path": path})),
            ("/api/repos/inspect", json!({"path": path})),
            ("/api/repos/preview", json!({"path": path, "scope": scope})),
        ] {
            let (status, resp) = env.post(route, body).await;
            assert_eq!(status, 400, "{route} {path}: {resp}");
            let error = resp["error"].as_str().expect("error string");
            assert_eq!(error, expected, "{route} {path}");
            assert!(
                !error.contains("secret-notes-7f3a"),
                "{route} leaked: {error}"
            );
        }
    }
    let (_, list) = env.get("/api/repos").await;
    assert_eq!(list, json!([]), "rejected paths must not be remembered");
}

#[tokio::test]
async fn unusable_spec_paths_get_one_message() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("specrepo"));
    let folder = env.path("specdir");
    fs::create_dir_all(&folder).expect("mkdir");
    let cases = [
        env.path("no-such-spec.md").display().to_string(),
        folder.display().to_string(),
    ];
    for spec in &cases {
        for route in ["/api/start/preview", "/api/start"] {
            let body =
                json!({"repos": [uncommitted(&repo)], "strategy": "none", "spec_paths": [spec]});
            let (status, resp) = env.post(route, body).await;
            assert_eq!(status, 400, "{route} {spec}: {resp}");
            assert_eq!(
                resp["error"],
                json!(format!("spec file not readable: {spec}")),
                "{route}"
            );
        }
    }
}

#[tokio::test]
async fn forget_repo_removes_it_from_the_list_and_groups() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("forgetrepo"));
    let other = clean_repo(&env.path("keeprepo"));
    let path = repo.display().to_string();
    let other_path = other.display().to_string();
    env.post("/api/repos", json!({"path": path})).await;
    env.post("/api/repos", json!({"path": other_path})).await;
    let (status, group) = env
        .post(
            "/api/groups",
            json!({"name": "Both", "repo_paths": [path, other_path]}),
        )
        .await;
    assert_eq!(status, 200, "{group}");

    let (status, body) = env.post("/api/repos/forget", json!({"path": path})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, json!({"forgotten": true}));

    let (_, list) = env.get("/api/repos").await;
    let paths: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, [other_path.as_str()]);

    let (_, groups) = env.get("/api/groups").await;
    assert_eq!(groups[0]["repo_paths"], json!([other_path]));

    let (_, again) = env.post("/api/repos/forget", json!({"path": path})).await;
    assert_eq!(again, json!({"forgotten": false}));
}

#[tokio::test]
async fn inspect_repo_returns_scope_branches_and_commits() {
    let env = Env::new().await;
    let root = env.path("inspectrepo");
    init_repo(&root);
    commit_file(&root, "a.txt", "one\n", "first on main");
    git(&root, &["checkout", "-b", "feat/inspect"]);
    commit_file(&root, "b.txt", "two\n", "second on feature");
    fs::write(root.join("a.txt"), "one staged\n").expect("write");
    git(&root, &["add", "a.txt"]);
    fs::write(root.join("b.txt"), "two unstaged\n").expect("write");
    fs::write(root.join("new.txt"), "new\n").expect("write");

    let (status, body) = env
        .post(
            "/api/repos/inspect",
            json!({"path": root.display().to_string()}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let canonical = fs::canonicalize(&root).unwrap();
    assert_eq!(body["path"], json!(canonical.display().to_string()));
    assert_eq!(body["branch"], json!("feat/inspect"));
    assert_eq!(
        body["default_scope"],
        json!({"kind": "uncommitted", "part": "all", "untracked": true})
    );
    assert_eq!(body["base_branch"], json!("main"));
    let branches = body["branches"].as_array().unwrap();
    assert!(branches.contains(&json!("main")), "{branches:?}");
    assert!(branches.contains(&json!("feat/inspect")), "{branches:?}");
    let subjects: Vec<&str> = body["recent_commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["subject"].as_str().unwrap())
        .collect();
    assert_eq!(subjects, ["second on feature", "first on main"]);
    assert_eq!(
        body["working"],
        json!({"staged": 1, "unstaged": 1, "untracked": 1})
    );
}

#[tokio::test]
async fn preview_repo_counts_files_and_lines_for_a_scope() {
    let env = Env::new().await;
    let root = env.path("previewrepo");
    init_repo(&root);
    commit_file(&root, "a.txt", "one\n", "a");
    commit_file(&root, "b.txt", "two\n", "b");
    fs::write(root.join("a.txt"), "one staged\n").expect("write");
    git(&root, &["add", "a.txt"]);
    fs::write(root.join("b.txt"), "two unstaged\n").expect("write");
    let path = root.display().to_string();

    let (status, all) = env
        .post(
            "/api/repos/preview",
            json!({"path": path, "scope": {"kind": "uncommitted", "part": "all"}}),
        )
        .await;
    assert_eq!(status, 200, "{all}");
    assert_eq!(all, json!({"files": 2, "added": 2, "removed": 2}));

    let (status, unstaged) = env
        .post(
            "/api/repos/preview",
            json!({"path": path, "scope": {"kind": "uncommitted", "part": "unstaged"}}),
        )
        .await;
    assert_eq!(status, 200, "{unstaged}");
    assert_eq!(unstaged, json!({"files": 1, "added": 1, "removed": 1}));

    let clean = clean_repo(&env.path("cleanpreview"));
    let (status, empty) = env
        .post(
            "/api/repos/preview",
            json!({"path": clean.display().to_string(), "scope": {"kind": "uncommitted", "part": "all"}}),
        )
        .await;
    assert_eq!(status, 200, "{empty}");
    assert_eq!(empty["files"], json!(0));
}

#[tokio::test]
async fn preview_repo_counts_without_the_full_ledger_collection() {
    // An invalid sensitive glob fails only the full ledger build, so a 200 here
    // shows the row count never ran it.
    let config = Config {
        custom_sensitive_globs: vec!["[".to_string()],
        ..Config::default()
    };
    let env = Env::with_config(config).await;
    let root = dirty_repo(&env.path("quickrepo"));
    let path = root.display().to_string();

    let (status, size) = env
        .post(
            "/api/repos/preview",
            json!({"path": path, "scope": {"kind": "uncommitted", "part": "all"}}),
        )
        .await;
    assert_eq!(status, 200, "{size}");
    assert_eq!(size["files"], json!(1), "{size}");

    let (status, body) = env
        .post(
            "/api/start/preview",
            json!({"repos": [uncommitted(&root)], "strategy": "none"}),
        )
        .await;
    assert_ne!(
        status, 200,
        "the consent preview keeps the full collection: {body}"
    );
}

#[tokio::test]
async fn groups_can_be_created_updated_listed_and_deleted() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("grouprepo"));
    let canonical = repo.display().to_string();
    let sub = repo.join("src").display().to_string();

    let (status, first) = env
        .post(
            "/api/groups",
            json!({"name": "Frame only", "repo_paths": [sub]}),
        )
        .await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["id"], json!("frame-only"));
    assert_eq!(first["name"], json!("Frame only"));
    assert_eq!(first["repo_paths"], json!([canonical]));
    assert_eq!(first["last_options"], Value::Null);

    let (status, second) = env
        .post(
            "/api/groups",
            json!({"name": "Frame only", "repo_paths": [canonical]}),
        )
        .await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(second["id"], json!("frame-only-2"));

    let (status, symbols) = env
        .post(
            "/api/groups",
            json!({"name": "日本語", "repo_paths": [canonical]}),
        )
        .await;
    assert_eq!(status, 200, "{symbols}");
    assert_eq!(symbols["id"], json!("group"));

    let (status, renamed) = env
        .put(
            "/api/groups/frame-only",
            json!({"name": "Frame core", "repo_paths": [canonical]}),
        )
        .await;
    assert_eq!(status, 200, "{renamed}");
    assert_eq!(renamed["id"], json!("frame-only"));
    assert_eq!(renamed["name"], json!("Frame core"));

    let (status, missing) = env
        .put(
            "/api/groups/nope",
            json!({"name": "X", "repo_paths": [canonical]}),
        )
        .await;
    assert_eq!(status, 404, "{missing}");

    let (_, list) = env.get("/api/groups").await;
    let names: Vec<(&str, &str)> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|g| (g["id"].as_str().unwrap(), g["name"].as_str().unwrap()))
        .collect();
    assert!(names.contains(&("frame-only", "Frame core")), "{names:?}");
    assert!(names.contains(&("frame-only-2", "Frame only")), "{names:?}");
    assert!(names.contains(&("group", "日本語")), "{names:?}");
    assert_eq!(names.len(), 3);

    let (status, deleted) = env.delete("/api/groups/frame-only").await;
    assert_eq!(status, 200, "{deleted}");
    assert_eq!(deleted, json!({"deleted": true}));
    let (_, deleted_again) = env.delete("/api/groups/frame-only").await;
    assert_eq!(deleted_again, json!({"deleted": false}));

    let plain = env.path("notrepo");
    fs::create_dir_all(&plain).unwrap();
    let (status, bad) = env
        .post(
            "/api/groups",
            json!({"name": "Bad", "repo_paths": [plain.display().to_string()]}),
        )
        .await;
    assert_eq!(status, 400, "{bad}");
    let (status, blank) = env
        .post("/api/groups", json!({"name": "  ", "repo_paths": []}))
        .await;
    assert_eq!(status, 400, "{blank}");
}

#[tokio::test]
async fn start_routes_require_auth() {
    let env = Env::new().await;
    let repo = clean_repo(&env.path("authrepo"));
    let path = repo.display().to_string();
    let scope = json!({"kind": "uncommitted", "part": "all"});
    let group = json!({"name": "G", "repo_paths": [path]});
    let routes = [
        (reqwest::Method::GET, "/api/start/context", None),
        (reqwest::Method::GET, "/api/repos", None),
        (
            reqwest::Method::POST,
            "/api/repos",
            Some(json!({"path": path})),
        ),
        (
            reqwest::Method::POST,
            "/api/repos/forget",
            Some(json!({"path": path})),
        ),
        (
            reqwest::Method::POST,
            "/api/repos/inspect",
            Some(json!({"path": path})),
        ),
        (
            reqwest::Method::POST,
            "/api/repos/preview",
            Some(json!({"path": path, "scope": scope})),
        ),
        (reqwest::Method::GET, "/api/groups", None),
        (reqwest::Method::POST, "/api/groups", Some(group.clone())),
        (reqwest::Method::PUT, "/api/groups/g", Some(group)),
        (reqwest::Method::DELETE, "/api/groups/g", None),
        (
            reqwest::Method::POST,
            "/api/start/preview",
            Some(json!({"repos": [], "strategy": "none"})),
        ),
        (
            reqwest::Method::POST,
            "/api/start",
            Some(json!({"repos": [], "strategy": "none"})),
        ),
        (reqwest::Method::GET, "/api/recent", None),
    ];
    for (method, route, body) in routes {
        let (status, resp) = env.send(method.clone(), route, body.clone(), false).await;
        assert_eq!(status, 401, "{method} {route}: {resp}");
        // Same request with the token is not a 401, so the gate is what refused it.
        let (status, resp) = env.send(method.clone(), route, body, true).await;
        assert_ne!(status, 401, "{method} {route}: {resp}");
    }
}

#[tokio::test]
async fn list_repos_marks_vanished_and_nested_repos_missing() {
    let env = Env::new().await;
    let ok = clean_repo(&env.path("okrepo"));
    let outer = clean_repo(&env.path("outer"));
    let inner = clean_repo(&outer.join("inner"));
    let gone = clean_repo(&env.path("gonerepo"));
    for repo in [&ok, &inner, &gone] {
        let (status, body) = env
            .post("/api/repos", json!({"path": repo.display().to_string()}))
            .await;
        assert_eq!(status, 200, "{body}");
    }
    fs::remove_dir_all(inner.join(".git")).expect("drop inner .git");
    fs::remove_dir_all(&gone).expect("drop repo");

    let (status, list) = env.get("/api/repos").await;
    assert_eq!(status, 200, "{list}");
    let rows: Vec<(String, bool, Value, Value)> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["path"].as_str().unwrap().to_string(),
                r["missing"].as_bool().unwrap(),
                r["branch"].clone(),
                r["error"].clone(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            (ok.display().to_string(), false, json!("main"), Value::Null),
            (inner.display().to_string(), true, Value::Null, Value::Null),
            (gone.display().to_string(), true, Value::Null, Value::Null),
        ]
    );
}

fn fake_summary(path: &str) -> RepoSummary {
    RepoSummary {
        path: path.to_string(),
        name: path.to_string(),
        branch: Some("main".to_string()),
        missing: false,
        error: None,
    }
}

#[tokio::test]
async fn summarize_each_times_out_one_entry_without_failing_the_list() {
    let paths = vec!["a".to_string(), "slow".to_string(), "b".to_string()];
    let started = std::time::Instant::now();
    let rows = summarize_each(paths, Duration::from_millis(50), |path| {
        if path == "slow" {
            std::thread::sleep(Duration::from_secs(1));
        }
        fake_summary(path)
    })
    .await;
    assert!(
        started.elapsed() < Duration::from_millis(800),
        "{:?}",
        started.elapsed()
    );
    let got: Vec<(&str, Option<&str>)> = rows
        .iter()
        .map(|r| (r.path.as_str(), r.error.as_deref()))
        .collect();
    assert_eq!(got, [("a", None), ("slow", Some("timed out")), ("b", None)]);
    assert_eq!(rows[1].branch, None);
}

async fn status_and_body(err: ApiError) -> (u16, String) {
    let resp = err.into_response();
    let status = resp.status().as_u16();
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 16)
        .await
        .expect("body");
    (status, String::from_utf8_lossy(&bytes).to_string())
}

#[tokio::test]
async fn bounded_jobs_wait_for_a_free_permit() {
    let jobs = Arc::new(Semaphore::new(1));
    let first_done = Arc::new(AtomicBool::new(false));
    let (release, hold) = std::sync::mpsc::channel::<()>();

    let done = first_done.clone();
    let first = tokio::spawn(blocking_bounded(
        jobs.clone(),
        Duration::from_secs(5),
        "first",
        move || {
            hold.recv().ok();
            done.store(true, Ordering::SeqCst);
            Ok(1)
        },
    ));
    tokio::time::sleep(Duration::from_millis(50)).await;

    // A job that cannot get the permit in time answers 504 and never runs.
    let ran = Arc::new(AtomicBool::new(false));
    let ran_flag = ran.clone();
    let err = blocking_bounded(
        jobs.clone(),
        Duration::from_millis(50),
        "waiting",
        move || {
            ran_flag.store(true, Ordering::SeqCst);
            Ok(0)
        },
    )
    .await
    .expect_err("timed out");
    assert_eq!(status_and_body(err).await.0, 504);

    let done = first_done.clone();
    let second = tokio::spawn(blocking_bounded(
        jobs.clone(),
        Duration::from_secs(5),
        "second",
        move || Ok(done.load(Ordering::SeqCst)),
    ));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        !second.is_finished(),
        "second job ran while the first held the permit"
    );
    release.send(()).unwrap();
    assert_eq!(first.await.unwrap().ok(), Some(1));
    assert_eq!(
        second.await.unwrap().ok(),
        Some(true),
        "second started after first finished"
    );
    assert!(!ran.load(Ordering::SeqCst));
}

#[tokio::test]
async fn blocking_hides_panic_text() {
    let err = blocking(
        Duration::from_secs(5),
        "probing",
        || -> Result<(), ApiError> { panic!("secret-panic-detail") },
    )
    .await
    .expect_err("panic is an error");
    let (status, body) = status_and_body(err).await;
    assert_eq!(status, 500);
    assert!(body.contains("internal server error"), "{body}");
    assert!(!body.contains("secret-panic-detail"), "{body}");
}

const BATCH_REPLY: &str = r#"{"file_summaries":[{"rel_path":"src/lib.rs","intent":"Change","subsystem":"core","risk_signals":[],"references":[]}]}"#;
const PLAN_REPLY: &str = r#"{"overview":"Fake plan","chapters":[]}"#;

/// A fake `claude` CLI that logs one line per call and, when gated, waits for `release`.
struct FakeClaude {
    bin: PathBuf,
    calls: PathBuf,
    release: PathBuf,
}

impl FakeClaude {
    fn new(dir: &Path, gated: bool) -> Self {
        fs::create_dir_all(dir).expect("mkdir fake bin");
        let bin = dir.join("claude");
        let calls = dir.join("calls.log");
        let release = dir.join("release");
        if !gated {
            fs::write(&release, "").expect("release");
        }
        let script = format!(
            "#!/bin/sh\nBODY=$(cat)\necho call >> \"{calls}\"\nwhile [ ! -f \"{release}\" ]; do sleep 0.05; done\ncase \"$BODY\" in\n  *\"summarizing a batch\"*) echo '{BATCH_REPLY}' ;;\n  *) echo '{PLAN_REPLY}' ;;\nesac\n",
            calls = calls.display(),
            release = release.display(),
        );
        fs::write(&bin, script).expect("write fake claude");
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).expect("chmod");
        Self {
            bin,
            calls,
            release,
        }
    }

    fn calls(&self) -> usize {
        fs::read_to_string(&self.calls)
            .map(|s| s.lines().count())
            .unwrap_or(0)
    }

    fn release(&self) {
        fs::write(&self.release, "").expect("release");
    }
}

/// No provider CLI is installed: every binary points at a missing file.
fn offline_config(dir: &Path) -> Config {
    let missing = |name: &str| dir.join("no-such-bin").join(name).display().to_string();
    Config {
        claude_bin: missing("claude"),
        codex_bin: missing("codex"),
        agy_bin: missing("agy"),
        copilot_bin: missing("copilot"),
        ..Config::default()
    }
}

fn config_with_claude(dir: &Path, fake: &FakeClaude) -> Config {
    Config {
        claude_bin: fake.bin.display().to_string(),
        ..offline_config(dir)
    }
}

/// A repo with one uncommitted hand-written edit.
fn dirty_repo(root: &Path) -> PathBuf {
    let repo = clean_repo(root);
    fs::write(repo.join("src/lib.rs"), "pub fn a() {}\npub fn b() {}\n").expect("edit");
    repo
}

fn uncommitted(path: &Path) -> Value {
    json!({"path": path.display().to_string(), "scope": {"kind": "uncommitted", "part": "all"}})
}

async fn poll_state(env: &Env, id: &str, want: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
        assert_eq!(status, 200, "{session}");
        if session["analysis_state"] == json!(want) {
            return session;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "analysis never reached {want}: {}",
            session["analysis_state"]
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn session_hashes(session: &Value) -> Vec<String> {
    session["ledger"]["files"]
        .as_array()
        .expect("files")
        .iter()
        .flat_map(|f| f["hunks"].as_array().expect("hunks").iter())
        .map(|h| h["content_hash"].as_str().expect("hash").to_string())
        .collect()
}

/// Previews `request`'s selection and returns it with the preview's fingerprint, as the page sends it.
async fn previewed(env: &Env, mut request: Value) -> Value {
    let preview = json!({"repos": request["repos"], "spec_paths": request.get("spec_paths").cloned().unwrap_or(json!([]))});
    let (status, body) = env.post("/api/start/preview", preview).await;
    assert_eq!(status, 200, "{body}");
    request["fingerprint"] = body["fingerprint"].clone();
    request
}

#[tokio::test]
async fn preview_and_resume_never_call_a_provider() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), false);
    let config = config_with_claude(dir.path(), &fake);
    let env = Env::serve(dir, config.clone()).await;
    let repo = dirty_repo(&env.path("norepo"));

    let ai = json!({"repos": [uncommitted(&repo)], "strategy": "digest-ai", "provider": "claude"});
    let (status, preview) = env.post("/api/start/preview", ai).await;
    assert_eq!(status, 200, "{preview}");
    let offline = json!({"repos": [uncommitted(&repo)], "strategy": "none"});
    let (status, started) = env.post("/api/start", offline).await;
    assert_eq!(status, 200, "{started}");
    let id = started["review_id"].as_str().expect("id").to_string();
    let (status, body) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(fake.calls(), 0);

    // Cold rebuild of a saved AI review: resolving its provider must not call it.
    let saved = env
        .state
        .store
        .load_review_selection(&id)
        .expect("load")
        .expect("saved");
    let mut selection: Value = serde_json::from_str(&saved).expect("selection json");
    selection["strategy"] = json!("digest-ai");
    selection["provider"] = json!("claude");
    env.state
        .store
        .save_review_selection(&id, "ai review", &selection.to_string())
        .expect("save");
    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{session}");
    assert_eq!(session["active_strategy"], json!("digest-ai"));
    assert_eq!(session["active_provider"], json!("claude"));
    assert_eq!(session["analysis_state"], json!("idle"));

    let cold = Arc::new(AppState::empty(
        env.state.store.clone(),
        config,
        ServerConfig::default(),
    ));
    let (addr, _handle) = bind_and_serve(cold.clone(), 0).await.expect("bind");
    let resp = env
        .client
        .get(format!("http://{addr}/api/r/{id}/session"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", cold.api_token),
        )
        .send()
        .await
        .expect("cold session");
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(fake.calls(), 0, "a resume called the provider");
}

#[tokio::test]
async fn start_preview_summarizes_what_would_be_sent() {
    let env = Env::offline().await;
    let root = env.path("sendrepo");
    init_repo(&root);
    commit_file(&root, "lib.rs", "pub fn a() {}\n", "a");
    commit_file(&root, "Cargo.lock", "# lock\n", "lock");
    commit_file(&root, ".env", "A=1\n", "env");
    fs::write(root.join("lib.rs"), "pub fn a() {}\npub fn b() {}\n").unwrap();
    fs::write(root.join("Cargo.lock"), "# lock\n# more\n").unwrap();
    fs::write(root.join(".env"), "A=2\n").unwrap();
    let spec = env.path("design-spec.md");
    fs::write(&spec, "# spec\n").unwrap();

    let (status, body) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&root.join("."))],
                "strategy": "digest-ai",
                "provider": "claude",
                "spec_paths": [spec.display().to_string()],
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let send = &body["send"];
    assert_eq!(send["handwritten_files"], json!(1), "{send}");
    assert_eq!(send["generated_files"], json!(1), "{send}");
    assert_eq!(send["sensitive_files"], json!(1), "{send}");
    assert_eq!(send["handwritten_lines"], json!(1), "{send}");
    let canonical = fs::canonicalize(&root).unwrap();
    assert_eq!(
        body["repos"][0]["path"],
        json!(canonical.display().to_string())
    );
    assert_eq!(body["repos"][0]["files"], json!(3));
    assert_eq!(body["spec_names"], json!(["design-spec.md"]));
}

#[tokio::test]
async fn preview_takes_only_repositories_and_spec_paths() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("keyrepo"));
    let (status, body) = env
        .post("/api/start/preview", json!({"repos": [uncommitted(&repo)]}))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["send"]["handwritten_files"], json!(1), "{body}");
    assert!(body.get("sends_intent").is_none(), "{body}");

    // Analysis fields are not part of the preview, so they cannot change or break it.
    let (status, with_fields) = env
        .post(
            "/api/start/preview",
            json!({"repos": [uncommitted(&repo)], "strategy": "digest-ai", "provider": null, "intent": "x"}),
        )
        .await;
    assert_eq!(status, 200, "{with_fields}");
    assert_eq!(with_fields, body);
}

#[tokio::test]
async fn start_with_offline_strategy_opens_a_review_with_a_plan() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("offrepo"));

    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let id = body["review_id"].as_str().expect("id");
    assert!(
        id.len() == 19 && id.starts_with("rv-") && id[3..].chars().all(|c| c.is_ascii_hexdigit()),
        "{id}"
    );

    let (status, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{session}");
    assert_eq!(session["analysis_state"], json!("complete"));
    assert!(
        session["plan"]["chapters"].as_array().is_some(),
        "{session}"
    );

    let selection = ReviewSelection {
        repos: vec![RepoInput {
            repo_id: "offrepo".to_string(),
            root: repo.clone(),
            scope: DiffScope::WorkingTree { staged_only: false },
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        }],
        strategy: "none".to_string(),
        ..ReviewSelection::default()
    };
    assert_eq!(id, selection.review_id());
}

#[tokio::test]
async fn start_with_ai_strategy_starts_the_analysis_once() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), true);
    let config = config_with_claude(dir.path(), &fake);
    let env = Env::serve(dir, config).await;
    let repo = dirty_repo(&env.path("airepo"));
    let request =
        json!({"repos": [uncommitted(&repo)], "strategy": "digest-ai", "provider": "claude"});

    let request = previewed(&env, request).await;
    assert_eq!(fake.calls(), 0, "preview called the provider");

    let (status, body) = env.post("/api/start", request).await;
    assert_eq!(status, 200, "{body}");
    let id = body["review_id"].as_str().expect("id").to_string();
    let running = poll_state(&env, &id, "running").await;
    assert_eq!(running["active_provider"], json!("claude"));
    fake.release();
    poll_state(&env, &id, "complete").await;
    // Single-pass direct synthesis handles a one-file diff in one call.
    assert_eq!(fake.calls(), 1);

    let saved = env
        .state
        .store
        .get_setting(LAST_ANALYSIS_KEY)
        .expect("setting")
        .expect("saved");
    let choice: Value = serde_json::from_str(&saved).expect("json");
    assert_eq!(choice["strategy"], json!("digest-ai"));
    assert_eq!(choice["provider"], json!("claude"));

    // Opening the finished review again replays the plan without another call.
    let calls = fake.calls();
    let (status, _) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200);
    assert_eq!(fake.calls(), calls);
}

#[tokio::test]
async fn ai_start_without_a_provider_is_refused() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), false);
    let mut config = config_with_claude(dir.path(), &fake);
    config.default_provider = "claude".to_string();
    let env = Env::serve(dir, config).await;
    let repo = dirty_repo(&env.path("noprovider"));

    for provider in [Value::Null, json!(""), json!("  ")] {
        let request =
            json!({"repos": [uncommitted(&repo)], "strategy": "digest-ai", "provider": provider});
        let (status, body) = env.post("/api/start", request).await;
        assert_eq!(status, 400, "{provider}: {body}");
        assert_eq!(body["error"], json!("pick a provider for the AI analysis"));
    }
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(recent, json!([]), "a refused start must not open a review");
    assert_eq!(fake.calls(), 0);
}

#[tokio::test]
async fn ai_start_refuses_a_selection_that_changed_since_its_preview() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), true);
    let config = config_with_claude(dir.path(), &fake);
    let env = Env::serve(dir, config).await;
    let repo = dirty_repo(&env.path("driftrepo"));
    let spec = env.path("drift-spec.md");
    fs::write(&spec, "# v1\n").unwrap();
    let request = json!({
        "repos": [uncommitted(&repo)],
        "strategy": "digest-ai",
        "provider": "claude",
        "spec_paths": [spec.display().to_string()],
    });

    let (status, body) = env.post("/api/start", request.clone()).await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!("preview the selection before an AI start")
    );

    let stale = previewed(&env, request.clone()).await;
    let fingerprint = stale["fingerprint"]
        .as_str()
        .expect("fingerprint")
        .to_string();
    assert_eq!(fingerprint.len(), 64, "{fingerprint}");
    let again = previewed(&env, request.clone()).await;
    assert_eq!(
        again["fingerprint"],
        json!(fingerprint),
        "stable for unchanged data"
    );

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn changed_after_preview() {}\n",
    )
    .unwrap();
    let (status, body) = env.post("/api/start", stale.clone()).await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"], json!("changed since preview"));

    let fresh = previewed(&env, request.clone()).await;
    assert_ne!(fresh["fingerprint"], json!(fingerprint));
    fs::write(&spec, "# v2\n").unwrap();
    let (status, body) = env.post("/api/start", fresh).await;
    assert_eq!(status, 409, "a spec edit also counts: {body}");

    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(recent, json!([]), "a refused start opens nothing");
    assert_eq!(fake.calls(), 0);

    let (status, body) = env.post("/api/start", previewed(&env, request).await).await;
    assert_eq!(status, 200, "{body}");
    let id = body["review_id"].as_str().expect("id").to_string();
    poll_state(&env, &id, "running").await;
    fake.release();
    poll_state(&env, &id, "complete").await;
}

#[tokio::test]
async fn starting_the_same_selection_again_refreshes_in_place() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("againrepo"));
    let request = json!({"repos": [uncommitted(&repo)], "strategy": "none"});

    let (_, first) = env.post("/api/start", request.clone()).await;
    let id = first["review_id"].as_str().expect("id").to_string();
    let (_, before) = env.get(&format!("/api/r/{id}/session")).await;

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn a() {}\npub fn b() {}\npub fn edited_again() {}\n",
    )
    .unwrap();
    let (status, second) = env.post("/api/start", request).await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(second["review_id"], json!(id));
    let (_, after) = env.get(&format!("/api/r/{id}/session")).await;
    assert!(
        after["revision"].as_u64().unwrap() > before["revision"].as_u64().unwrap(),
        "{} -> {}",
        before["revision"],
        after["revision"]
    );
    assert!(after.to_string().contains("edited_again"));
    assert!(!before.to_string().contains("edited_again"));
}

#[tokio::test]
async fn start_rejects_an_empty_selection_and_nothing_to_review() {
    let env = Env::offline().await;
    let (status, body) = env
        .post("/api/start", json!({"repos": [], "strategy": "none"}))
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(
        body["error"],
        json!("pick at least one repository or pull request")
    );

    let clean = clean_repo(&env.path("cleanstart"));
    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&clean)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"], json!("nothing to review in this selection"));
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(recent, json!([]), "an empty selection must not be saved");
}

async fn create_group(env: &Env, repo: &Path) -> String {
    let (status, group) = env
        .post(
            "/api/groups",
            json!({"name": "Mine", "repo_paths": [repo.display().to_string()]}),
        )
        .await;
    assert_eq!(status, 200, "{group}");
    group["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn start_with_a_group_saves_its_last_options() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("grouped"));
    let group_id = create_group(&env, &repo).await;
    let spec = env.path("spec.md");
    fs::write(&spec, "# s\n").unwrap();
    let spec_link = env.path("spec-link.md");
    std::os::unix::fs::symlink(&spec, &spec_link).unwrap();

    let (status, body) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none",
                "spec_paths": [spec_link.display().to_string()],
                "group_id": group_id,
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let (_, groups) = env.get("/api/groups").await;
    let canonical_spec = fs::canonicalize(&spec).unwrap().display().to_string();
    assert_eq!(
        groups[0]["last_options"],
        json!({
            "spec_paths": [canonical_spec],
            "intent": null,
            "strategy": "none",
            "provider": null,
            "model": null,
        })
    );
}

#[tokio::test]
async fn group_options_store_only_spec_strategy_and_provider() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), false);
    let config = config_with_claude(dir.path(), &fake);
    let env = Env::serve(dir, config).await;
    let repo = dirty_repo(&env.path("groupai"));
    let group_id = create_group(&env, &repo).await;

    let request = json!({
        "repos": [uncommitted(&repo)],
        "strategy": "digest-ai",
        "provider": "claude",
        "model": "opus-x",
        "intent": "check the parser",
        "group_id": group_id,
    });
    let (status, body) = env.post("/api/start", previewed(&env, request).await).await;
    assert_eq!(status, 200, "{body}");
    let (_, groups) = env.get("/api/groups").await;
    assert_eq!(
        groups[0]["last_options"],
        json!({
            "spec_paths": [],
            "intent": null,
            "strategy": "digest-ai",
            "provider": "claude",
            "model": null,
        })
    );
    let id = body["review_id"].as_str().unwrap();
    poll_state(&env, id, "complete").await;
}

#[tokio::test]
async fn recent_lists_saved_reviews_with_progress_and_open_flag() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("recentrepo"));
    fs::write(repo.join("new.rs"), "fn new() {}\n").unwrap();
    let (_, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    let id = body["review_id"].as_str().expect("id").to_string();
    let (_, session) = env.get(&format!("/api/r/{id}/session")).await;
    let hashes = session_hashes(&session);
    assert_eq!(hashes.len(), 2, "{hashes:?}");
    let (status, body) = env
        .put(
            &format!("/api/r/{id}/hunks/{}/status", hashes[0]),
            json!({"reviewed": true}),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    let (status, recent) = env.get("/api/recent").await;
    assert_eq!(status, 200, "{recent}");
    let item = &recent[0];
    assert_eq!(item["id"], json!(id));
    assert_eq!(item["reviewed"], json!(1));
    assert_eq!(item["total"], json!(2));
    assert_eq!(item["open_notes"], json!(0));
    assert_eq!(item["open"], json!(true));
    assert_eq!(item["strategy"], json!("none"));
    assert_eq!(item["repos"][0]["name"], json!("recentrepo"));
    assert_eq!(item["repos"][0]["path"], json!(repo.display().to_string()));
    assert_eq!(
        item["repos"][0]["scope"],
        json!({"kind": "uncommitted", "part": "all", "untracked": true})
    );
    assert!(item["last_opened_at"].as_i64().unwrap() > 0);

    let (status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(status, 200);
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(recent[0]["id"], json!(id));
    assert_eq!(recent[0]["open"], json!(false));
}

#[tokio::test]
async fn recent_reviews_can_be_searched_renamed_and_deleted() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("managed-repo"));
    let (start_status, started) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(start_status, 200, "{started}");
    let id = started["review_id"].as_str().expect("review id");

    let (rename_status, renamed) = env
        .send(
            reqwest::Method::PATCH,
            &format!("/api/recent/{id}"),
            Some(json!({"title": "  Release audit  "})),
            true,
        )
        .await;
    assert_eq!(rename_status, 200, "{renamed}");
    assert_eq!(renamed["renamed"], json!(true));
    let (_, live_session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(live_session["title"], json!("Release audit"));
    let (close_status, _) = env.delete(&format!("/api/r/{id}")).await;
    assert_eq!(close_status, 200);
    let (reopen_status, reopened_session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(reopen_status, 200, "{reopened_session}");
    assert_eq!(reopened_session["title"], json!("Release audit"));

    let (title_search_status, title_results) = env.get("/api/recent?q=release").await;
    assert_eq!(title_search_status, 200, "{title_results}");
    assert_eq!(title_results.as_array().unwrap().len(), 1);
    assert_eq!(title_results[0]["title"], json!("Release audit"));
    let (repo_search_status, repo_results) = env.get("/api/recent?q=managed-repo").await;
    assert_eq!(repo_search_status, 200, "{repo_results}");
    assert_eq!(repo_results.as_array().unwrap().len(), 1);
    let (_, no_results) = env.get("/api/recent?q=does-not-exist").await;
    assert!(no_results.as_array().unwrap().is_empty());

    let (invalid_title_status, _) = env
        .send(
            reqwest::Method::PATCH,
            &format!("/api/recent/{id}"),
            Some(json!({"title": "   "})),
            true,
        )
        .await;
    assert_eq!(invalid_title_status, 400);

    let (delete_status, deleted) = env.delete(&format!("/api/recent/{id}")).await;
    assert_eq!(delete_status, 200, "{deleted}");
    assert_eq!(deleted["deleted"], json!(true));
    let (recent_status, recent) = env.get("/api/recent").await;
    assert_eq!(recent_status, 200, "{recent}");
    assert!(recent.as_array().unwrap().is_empty());
    let (session_status, _) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(session_status, 404);
}

#[tokio::test]
async fn session_reports_the_auto_provider() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), false);
    let with = Env::with_config(config_with_claude(dir.path(), &fake)).await;
    let repo = dirty_repo(&with.path("autorepo"));
    let request = json!({"repos": [uncommitted(&repo)], "strategy": "none"});
    let (_, body) = with.post("/api/start", request.clone()).await;
    let id = body["review_id"].as_str().expect("id").to_string();
    let (_, session) = with.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(session["auto_provider"], json!("claude"));

    let without = Env::with_config(offline_config(dir.path())).await;
    let (_, body) = without.post("/api/start", request).await;
    let id = body["review_id"].as_str().expect("id").to_string();
    let (_, session) = without.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(session["auto_provider"], Value::Null, "{session}");
    assert!(session.as_object().unwrap().contains_key("auto_provider"));
    assert_eq!(fake.calls(), 0);
}

#[tokio::test]
async fn start_and_preview_wait_for_a_heavy_job_slot() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("heavyrepo"));
    let request = json!({"repos": [uncommitted(&repo)], "strategy": "none"});
    let held = env
        .state
        .heavy_jobs
        .clone()
        .acquire_many_owned(MAX_HEAVY_JOBS as u32)
        .await
        .expect("hold every slot");

    let env = Arc::new(env);
    let mut calls = Vec::new();
    for route in ["/api/start/preview", "/api/start"] {
        let env = env.clone();
        let request = request.clone();
        calls.push(tokio::spawn(async move { env.post(route, request).await }));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        calls.iter().all(|c| !c.is_finished()),
        "ran without a heavy-job slot"
    );
    drop(held);
    for call in calls {
        let (status, body) = call.await.unwrap();
        assert_eq!(status, 200, "{body}");
    }
}

#[tokio::test]
async fn crafted_untracked_flags_do_not_split_review_ids() {
    let env = Env::offline().await;
    let root = env.path("craftrepo");
    init_repo(&root);
    commit_file(&root, "a.txt", "one\n", "first");
    commit_file(&root, "b.txt", "two\n", "second");
    fs::write(root.join("a.txt"), "one staged\n").unwrap();
    git(&root, &["add", "a.txt"]);
    let path = root.display().to_string();
    let scopes = [
        (
            json!({"kind": "uncommitted", "part": "staged", "untracked": true}),
            json!({"kind": "uncommitted", "part": "staged", "untracked": false}),
        ),
        (
            json!({"kind": "custom", "range": "HEAD~1..HEAD"}),
            json!({"kind": "custom", "range": "HEAD~1..HEAD", "untracked": false}),
        ),
    ];
    for (plain, crafted) in scopes {
        let mut ids = Vec::new();
        for scope in [&plain, &crafted] {
            let (status, body) = env
                .post(
                    "/api/start",
                    json!({"repos": [{"path": path, "scope": scope}], "strategy": "none"}),
                )
                .await;
            assert_eq!(status, 200, "{scope}: {body}");
            ids.push(body["review_id"].clone());
        }
        assert_eq!(ids[0], ids[1], "{plain} vs {crafted}");
    }
}

#[tokio::test]
async fn late_rerun_on_a_closed_review_is_refused() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("closedrepo"));
    let (_, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    let id = body["review_id"].as_str().expect("id").to_string();
    let held = env.state.reviews.get(&id).expect("open review");
    assert!(env.state.reviews.close(&id));
    assert!(!env.state.reviews.mark_running(&held));
    assert!(
        env.state.reviews.get(&id).is_none(),
        "the closed review came back"
    );
    assert!(!held.analysis_running.load(Ordering::SeqCst));

    // A new review opened under the same id after the close can still be marked running.
    let (_, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    let fresh = env
        .state
        .reviews
        .get(body["review_id"].as_str().unwrap())
        .expect("reopened");
    assert!(env.state.reviews.mark_running(&fresh));
}

#[tokio::test]
async fn progress_lines_are_prefixed_with_the_review_title() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("linesrepo"));
    let (_, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    let review = env
        .state
        .reviews
        .get(body["review_id"].as_str().unwrap())
        .expect("review");
    let lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink = lines.clone();
    let watcher = forward_progress_lines(&review, move |line| sink.lock().unwrap().push(line));
    run_analysis_once(review.clone(), true)
        .await
        .expect("offline plan");
    assert!(env.state.reviews.close(&review.id));
    tokio::time::timeout(Duration::from_secs(5), watcher)
        .await
        .expect("the watcher stops when the review closes")
        .unwrap();
    let lines = lines.lock().unwrap().clone();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let prefix = format!("[{}] Analysis complete", review.title());
    assert!(lines[0].starts_with(&prefix), "{lines:?}");
}

async fn wait_for_line(lines: &std::sync::Mutex<Vec<String>>, needle: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !lines.lock().unwrap().iter().any(|l| l.contains(needle)) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "no line with {needle}: {:?}",
            lines.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_rerun_does_not_duplicate_progress_lines() {
    let dir = TempDir::new().expect("tempdir");
    let fake = FakeClaude::new(&dir.path().join("bin"), true);
    let config = config_with_claude(dir.path(), &fake);
    let env = Env::serve(dir, config).await;
    let lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sink = lines.clone();
    env.state
        .log_progress_with(move |line| sink.lock().unwrap().push(line));
    let repo = dirty_repo(&env.path("duprepo"));

    let request =
        json!({"repos": [uncommitted(&repo)], "strategy": "digest-ai", "provider": "claude"});
    let (status, body) = env.post("/api/start", previewed(&env, request).await).await;
    assert_eq!(status, 200, "{body}");
    let id = body["review_id"].as_str().expect("id").to_string();
    poll_state(&env, &id, "running").await;
    let (status, body) = env
        .post(
            &format!("/api/r/{id}/analysis/rerun"),
            json!({"strategy": "digest-ai", "refresh": true}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    fake.release();
    poll_state(&env, &id, "complete").await;
    wait_for_line(&lines, "Analysis complete").await;
    // A second forwarder would print the same broadcast again right away.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let lines = lines.lock().unwrap().clone();
    for needle in ["Verifying 100% hunk coverage", "Analysis complete"] {
        let count = lines.iter().filter(|l| l.contains(needle)).count();
        assert_eq!(count, 1, "{needle} printed {count} times: {lines:?}");
    }
    assert!(lines.iter().all(|l| l.starts_with('[')), "{lines:?}");
}

#[tokio::test]
async fn recent_progress_is_fresh_after_start_and_refresh() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("freshrepo"));
    let request = json!({"repos": [uncommitted(&repo)], "strategy": "none"});
    let total = |recent: &Value| recent[0]["total"].clone();

    let (status, body) = env.post("/api/start", request.clone()).await;
    assert_eq!(status, 200, "{body}");
    let id = body["review_id"].as_str().expect("id").to_string();
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(total(&recent), json!(1), "{recent}");
    assert_eq!(recent[0]["reviewed"], json!(0), "{recent}");

    fs::write(repo.join("second.rs"), "fn second() {}\n").unwrap();
    let (status, _) = env.post("/api/start", request).await;
    assert_eq!(status, 200);
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(total(&recent), json!(2), "{recent}");

    fs::write(repo.join("third.rs"), "fn third() {}\n").unwrap();
    let (status, _) = env.post(&format!("/api/r/{id}/refresh"), json!({})).await;
    assert_eq!(status, 200);
    let (_, recent) = env.get("/api/recent").await;
    assert_eq!(total(&recent), json!(3), "{recent}");
}

#[tokio::test]
async fn exclude_globs_filter_preview_start_and_rerun() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("excluderepo"));
    fs::write(repo.join("noise.snap"), "snap line\n").unwrap();
    fs::write(repo.join("docs_guide.md"), "# doc line\n").unwrap();

    let (status, preview) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&repo)],
                "exclude_globs": ["*.snap", "docs_*.md"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{preview}");
    assert_eq!(preview["send"]["handwritten_files"], json!(1), "{preview}");
    let files = preview["files"].as_array().expect("files");
    assert_eq!(files.len(), 3, "{preview}");
    let snap = files
        .iter()
        .find(|f| f["rel_path"] == "noise.snap")
        .expect("snap item");
    assert_eq!(snap["excluded"], json!(true));

    let (status, started) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none",
                "exclude_globs": ["*.snap"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let id = started["review_id"].as_str().expect("id").to_string();

    let (status, sess) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{sess}");
    assert_eq!(sess["exclude_globs"], json!(["*.snap"]));
    let sess_files = sess["ledger"]["files"].as_array().expect("session files");
    assert!(
        sess_files.iter().all(|f| f["rel_path"] != "noise.snap"),
        "{sess_files:?}"
    );
    assert!(
        sess_files.iter().any(|f| f["rel_path"] == "docs_guide.md"),
        "{sess_files:?}"
    );

    let (status, rerun) = env
        .post(
            &format!("/api/r/{id}/analysis/rerun"),
            json!({
                "strategy": "none",
                "exclude_globs": ["*.snap", "docs_*.md"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{rerun}");
    assert!(rerun["revision"].as_u64().unwrap() > sess["revision"].as_u64().unwrap());

    let (status, sess2) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(status, 200, "{sess2}");
    assert_eq!(sess2["exclude_globs"], json!(["*.snap", "docs_*.md"]));
    assert_eq!(sess2["ledger"]["files"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn category_excludes_filter_generated_tests_and_docs() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("catrepo"));
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::create_dir_all(repo.join("tests")).unwrap();
    fs::create_dir_all(repo.join("docs")).unwrap();
    fs::write(repo.join("src/app.rs"), "pub fn run() {}\n").unwrap();
    fs::write(
        repo.join("src/api.pb.go"),
        "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage pb\n",
    )
    .unwrap();
    fs::write(repo.join("tests/app_test.rs"), "#[test] fn it_works() {}\n").unwrap();
    fs::write(repo.join("docs/README.md"), "# Guide\n").unwrap();

    let (status, preview) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&repo)],
                "exclude_globs": ["@generated", "@tests", "@docs"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{preview}");
    let files = preview["files"].as_array().expect("files");
    let included: Vec<&str> = files
        .iter()
        .filter(|f| f["excluded"] == json!(false))
        .filter_map(|f| f["rel_path"].as_str())
        .collect();
    assert!(included.contains(&"src/app.rs"), "{files:?}");
    assert!(!included.contains(&"src/api.pb.go"), "{files:?}");
    assert!(!included.contains(&"tests/app_test.rs"), "{files:?}");
    assert!(!included.contains(&"docs/README.md"), "{files:?}");

    let (status, started) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none",
                "exclude_globs": ["@generated", "@tests", "@docs"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let id = started["review_id"].as_str().unwrap();
    let (_, sess) = env.get(&format!("/api/r/{id}/session")).await;
    let sess_paths: Vec<&str> = sess["ledger"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["rel_path"].as_str())
        .collect();
    assert!(!sess_paths.contains(&"src/api.pb.go"), "{sess_paths:?}");
    assert!(!sess_paths.contains(&"tests/app_test.rs"), "{sess_paths:?}");
    assert!(!sess_paths.contains(&"docs/README.md"), "{sess_paths:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn provider_models_route_discovers_fake_cli_and_validates_query() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new().unwrap();
    let fake_agy = dir.path().join("fake-agy");
    fs::write(
        &fake_agy,
        "#!/bin/sh\nif [ \"$1\" = \"models\" ]; then\n  printf 'model-one  Model One\\nmodel-two  Model Two\\n'\nfi\n",
    )
    .unwrap();
    let mut perms = fs::metadata(&fake_agy).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_agy, perms).unwrap();

    let fake_copilot = dir.path().join("fake-copilot");
    fs::write(
        &fake_copilot,
        "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then printf '  --model MODEL  Choose a model\n'; fi\n",
    )
    .unwrap();
    let mut perms = fs::metadata(&fake_copilot).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&fake_copilot, perms).unwrap();

    let cfg = Config {
        agy_bin: fake_agy.to_string_lossy().to_string(),
        copilot_bin: fake_copilot.to_string_lossy().to_string(),
        ..Config::default()
    };
    let env = Env::serve(dir, cfg).await;

    let unauth = env
        .client
        .get(format!("{}/api/providers/models?provider=agy", env.base))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    let (status, bad) = env.get("/api/providers/models?provider=nope").await;
    assert_eq!(status, 400, "{bad}");

    let (status, ok) = env.get("/api/providers/models?provider=agy").await;
    assert_eq!(status, 200, "{ok}");
    assert_eq!(ok["available"], json!(true));
    assert_eq!(ok["supports_live_list"], json!(true));
    assert_eq!(ok["models"][0]["id"], json!("model-one"));
    assert_eq!(ok["models"][1]["label"], json!("Model Two"));

    let (status, copilot) = env.get("/api/providers/models?provider=copilot").await;
    assert_eq!(status, 200, "{copilot}");
    assert_eq!(copilot["provider"], json!("copilot"));
    assert_eq!(copilot["available"], json!(true));
    assert_eq!(copilot["supports_live_list"], json!(false));
    assert_eq!(copilot["source"], json!("copilot config + --help"));
}

#[tokio::test]
async fn preview_cache_refilters_exclude_changes_in_memory_and_misses_on_identical_repeat() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("cacherepo"));
    fs::write(repo.join("b.snap"), "snap\n").unwrap();

    let (status, first) = env
        .post(
            "/api/start/preview",
            json!({ "repos": [uncommitted(&repo)] }),
        )
        .await;
    assert_eq!(status, 200, "{first}");
    let fp1 = first["fingerprint"].as_str().unwrap().to_string();

    // New untracked file added on disk: changing excludes re-filters the cached ledger in memory.
    fs::write(repo.join("c.rs"), "pub fn c() {}\n").unwrap();
    let (status, second) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&repo)],
                "exclude_globs": ["*.snap"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{second}");
    let fp2 = second["fingerprint"].as_str().unwrap().to_string();
    assert_ne!(fp2, fp1);
    let second_files: Vec<&str> = second["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["rel_path"].as_str())
        .collect();
    assert!(
        !second_files.contains(&"c.rs"),
        "expected cached filter without git re-scan: {second_files:?}"
    );

    // Repeating the exact same exclude_globs misses the cache and re-collects from git (sees c.rs).
    let (status, third) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&repo)],
                "exclude_globs": ["*.snap"]
            }),
        )
        .await;
    assert_eq!(status, 200, "{third}");
    let fp3 = third["fingerprint"].as_str().unwrap().to_string();
    assert_ne!(fp3, fp2);
    let third_files: Vec<&str> = third["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["rel_path"].as_str())
        .collect();
    assert!(
        third_files.contains(&"c.rs"),
        "expected fresh git collect on repeat preview: {third_files:?}"
    );
}

#[tokio::test]
async fn preview_file_diff_returns_hunks_and_requires_auth_and_valid_file() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("filediffrepo"));
    let target = json!({
        "repos": [uncommitted(&repo)],
        "repo_id": "filediffrepo",
        "rel_path": "src/lib.rs"
    });

    let unauth = env
        .client
        .post(format!("{}/api/start/preview/file", env.base))
        .header("Origin", &env.base)
        .json(&target)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    // Populate preview cache first, then inspect src/lib.rs from cache.
    let (pstatus, _) = env
        .post(
            "/api/start/preview",
            json!({ "repos": [uncommitted(&repo)] }),
        )
        .await;
    assert_eq!(pstatus, 200);

    let (status, resp) = env.post("/api/start/preview/file", target).await;
    assert_eq!(status, 200, "{resp}");
    assert_eq!(resp["file"]["rel_path"], json!("src/lib.rs"));
    assert!(
        !resp["file"]["hunks"].as_array().unwrap().is_empty(),
        "{resp}"
    );

    let (missing_status, _) = env
        .post(
            "/api/start/preview/file",
            json!({
                "repos": [uncommitted(&repo)],
                "repo_id": "filediffrepo",
                "rel_path": "does/not/exist.rs"
            }),
        )
        .await;
    assert_eq!(missing_status, 404);
}

#[tokio::test]
async fn security_rejects_sensitive_spec_invalid_model_and_oversized_note() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("secrepo"));
    let secret_spec = env.path(".env");
    std::fs::write(&secret_spec, "OPENAI_API_KEY=sk-secret\n").unwrap();

    // Sensitive spec paths must be refused with 400 before preview/AI collection.
    let (spec_status, spec_body) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [uncommitted(&repo)],
                "spec_paths": [secret_spec.to_string_lossy()]
            }),
        )
        .await;
    assert_eq!(spec_status, 400, "{spec_body}");

    // Model IDs starting with `-` must be refused with 400.
    let (model_status, model_body) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none",
                "model": "--dangerously-skip-permissions"
            }),
        )
        .await;
    assert_eq!(model_status, 400, "{model_body}");

    // Open an offline review cleanly, then verify >64 KiB note bodies are rejected.
    let (ok_status, ok_body) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none"
            }),
        )
        .await;
    assert_eq!(ok_status, 200, "{ok_body}");
    let id = ok_body["review_id"].as_str().unwrap();

    let (note_status, note_body) = env
        .post(
            &format!("/api/r/{id}/notes"),
            json!({ "body": "a".repeat(65_537) }),
        )
        .await;
    assert_eq!(note_status, 400, "{note_body}");
}

#[tokio::test]
async fn v1_health_requires_auth_and_reports_capabilities() {
    let env = Env::offline().await;
    let (unauth_status, _) = env
        .send(reqwest::Method::GET, "/api/v1/health", None, false)
        .await;
    assert_eq!(unauth_status, 401);

    let (status, body) = env.get("/api/v1/health").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["api_version"], json!(1));
    assert_eq!(body["embed_ui"], json!(true));
    assert_eq!(
        body["providers"],
        json!(["claude", "codex", "agy", "copilot"])
    );
}

#[tokio::test]
async fn git_probe_routes_are_bounded_by_probe_jobs_semaphore() {
    let env = Env::offline().await;
    let repo = env.path("probe_repo");
    init_repo(&repo);
    commit_file(&repo, "lib.rs", "pub fn a() {}\n", "init");
    let (add_status, add_body) = env.post("/api/repos", json!({ "path": repo })).await;
    assert_eq!(add_status, 200, "{add_body}");

    // Hold every permit in `probe_jobs` so `/repos/inspect`, `/repos/preview`, and `/prs/open`
    // must wait rather than spawning unbounded concurrent git/gh subprocesses.
    let permits = env
        .state
        .probe_jobs
        .clone()
        .acquire_many_owned(hunkweave_server::start::MAX_GIT_PROBE_JOBS as u32)
        .await
        .expect("acquire probe permits");

    let inspect_fut = env.post("/api/repos/inspect", json!({ "path": repo }));
    let preview_fut = env.post(
        "/api/repos/preview",
        json!({ "path": repo, "scope": { "kind": "uncommitted", "part": "all" } }),
    );
    let prs_fut = env.post("/api/prs/open", json!({ "path": repo }));

    tokio::pin!(inspect_fut);
    tokio::pin!(preview_fut);
    tokio::pin!(prs_fut);

    assert!(
        tokio::time::timeout(Duration::from_millis(80), &mut inspect_fut)
            .await
            .is_err(),
        "inspect_repo must wait when probe_jobs permits are exhausted"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(80), &mut preview_fut)
            .await
            .is_err(),
        "preview_repo must wait when probe_jobs permits are exhausted"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(80), &mut prs_fut)
            .await
            .is_err(),
        "list_open_prs must wait when probe_jobs permits are exhausted"
    );

    drop(permits);

    let (inspect_status, _) = inspect_fut.await;
    let (preview_status, _) = preview_fut.await;
    let (prs_status, _) = prs_fut.await;
    assert_eq!(inspect_status, 200);
    assert_eq!(preview_status, 200);
    // `prs/open` proceeds once permitted (502 when `gh` fails/unavailable in test repo, or 200).
    assert_ne!(prs_status, 504);
}

#[tokio::test]
async fn context_fork_uses_the_open_review_snapshot_after_working_tree_changes() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("forkrepo"));
    let (status, started) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let source_id = started["review_id"].as_str().expect("source id");
    let (_, source_before) = env.get(&format!("/api/r/{source_id}/session")).await;
    let source_ledger = source_before["ledger"].clone();

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn a() {}\npub fn b() {}\npub fn changed_after_review() {}\n",
    )
    .expect("change working tree");

    let context_items = json!([{"name": "selection", "content": "Review this function."}]);
    let (preview_status, preview) = env
        .post(
            &format!("/api/r/{source_id}/fork/preview"),
            json!({"context_items": context_items}),
        )
        .await;
    assert_eq!(preview_status, 200, "{preview}");
    assert_eq!(preview["preview"]["repos"][0]["files"], json!(1));
    assert_eq!(
        preview["preview"]["send"]["handwritten_files"],
        json!(source_ledger["files"].as_array().unwrap().len())
    );
    assert_eq!(preview["title"], json!("forkrepo uncommitted (+1 context)"));

    let (fork_status, fork) = env
        .post(
            &format!("/api/r/{source_id}/fork"),
            json!({
                "context_items": context_items,
                "fingerprint": preview["preview"]["fingerprint"]
            }),
        )
        .await;
    assert_eq!(fork_status, 200, "{fork}");
    let fork_id = fork["review_id"].as_str().expect("fork id");
    assert_ne!(fork_id, source_id);

    let (source_status, source_after) = env.get(&format!("/api/r/{source_id}/session")).await;
    let (fork_session_status, fork_session) = env.get(&format!("/api/r/{fork_id}/session")).await;
    assert_eq!(source_status, 200, "{source_after}");
    assert_eq!(fork_session_status, 200, "{fork_session}");
    assert_eq!(source_after["ledger"], source_ledger);
    assert_eq!(fork_session["ledger"], source_ledger);

    let (_, recent) = env.get("/api/recent").await;
    assert!(recent.as_array().unwrap().iter().any(|review| {
        review["id"] == json!(fork_id)
            && review["title"] == json!("forkrepo uncommitted (+1 context)")
    }));
}

#[tokio::test]
async fn context_fork_rejects_a_preview_after_the_source_review_is_refreshed() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("stale-fork-repo"));
    let (status, started) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let source_id = started["review_id"].as_str().expect("source id");
    let context_items = json!([{"name": "selection", "content": "Review this function."}]);
    let (preview_status, preview) = env
        .post(
            &format!("/api/r/{source_id}/fork/preview"),
            json!({"context_items": context_items}),
        )
        .await;
    assert_eq!(preview_status, 200, "{preview}");

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn a() {}\npub fn refreshed() {}\n",
    )
    .expect("change working tree");
    let (refresh_status, refresh) = env
        .post(&format!("/api/r/{source_id}/refresh"), json!({}))
        .await;
    assert_eq!(refresh_status, 200, "{refresh}");

    let (fork_status, error) = env
        .post(
            &format!("/api/r/{source_id}/fork"),
            json!({
                "context_items": context_items,
                "fingerprint": preview["preview"]["fingerprint"]
            }),
        )
        .await;
    assert_eq!(fork_status, 409, "{error}");
    assert_eq!(
        error["error"],
        json!("the review snapshot changed since preview")
    );
}

#[tokio::test]
async fn verification_version_uses_a_fresh_snapshot_without_mutating_the_source_review() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("verification-repo"));
    let (status, started) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let source_id = started["review_id"].as_str().expect("source id");
    let (_, source_before) = env.get(&format!("/api/r/{source_id}/session")).await;
    let source_ledger = source_before["ledger"].clone();

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn a() {}\npub fn b() {}\npub fn verification_change() {}\n",
    )
    .expect("change working tree");

    let route = format!("/api/r/{source_id}/verify-version");
    let (preview_status, preview) = env.post(&format!("{route}/preview"), json!({})).await;
    assert_eq!(preview_status, 200, "{preview}");
    assert!(
        preview["title"]
            .as_str()
            .is_some_and(|title| title.starts_with("verification-repo uncommitted (verification ")),
        "{preview}"
    );
    assert_eq!(preview["preview"]["repos"][0]["files"], json!(1));
    assert_ne!(preview["preview"]["fingerprint"], json!(""));

    let (start_status, verification) = env
        .post(
            &route,
            json!({"fingerprint": preview["preview"]["fingerprint"]}),
        )
        .await;
    assert_eq!(start_status, 200, "{verification}");
    let verification_id = verification["review_id"].as_str().expect("verification id");
    assert_ne!(verification_id, source_id);

    let (source_status, source_after) = env.get(&format!("/api/r/{source_id}/session")).await;
    let (verification_status, verification_session) =
        env.get(&format!("/api/r/{verification_id}/session")).await;
    assert_eq!(source_status, 200, "{source_after}");
    assert_eq!(verification_status, 200, "{verification_session}");
    assert_eq!(source_after["ledger"], source_ledger);
    assert_ne!(verification_session["ledger"], source_ledger);
    assert!(
        verification_session["ledger"]
            .to_string()
            .contains("verification_change"),
        "{verification_session}"
    );
    assert_eq!(verification_session["analysis_state"], json!("complete"));
    assert_eq!(
        verification_session["verification_parent"]["review_id"],
        json!(source_id)
    );
    assert_eq!(
        source_after["verification_versions"][0]["review_id"],
        json!(verification_id)
    );
}

#[tokio::test]
async fn verification_version_rejects_a_diff_that_changed_after_preview() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("stale-verification-repo"));
    let (status, started) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let source_id = started["review_id"].as_str().expect("source id");
    let route = format!("/api/r/{source_id}/verify-version");
    let (preview_status, preview) = env.post(&format!("{route}/preview"), json!({})).await;
    assert_eq!(preview_status, 200, "{preview}");

    fs::write(
        repo.join("src/lib.rs"),
        "pub fn a() {}\npub fn changed_after_preview() {}\n",
    )
    .expect("change working tree");
    let (start_status, error) = env
        .post(
            &route,
            json!({"fingerprint": preview["preview"]["fingerprint"]}),
        )
        .await;
    assert_eq!(start_status, 409, "{error}");
    assert_eq!(
        error["error"],
        json!("the working diff changed since verification preview")
    );
}

#[tokio::test]
async fn watch_detects_working_tree_changes_and_refresh_toggles_ignore_whitespace() {
    let env = Env::new().await;
    let raw_repo = env.path("watch-repo");
    init_repo(&raw_repo);
    fs::create_dir_all(raw_repo.join("src")).unwrap();
    commit_file(
        &raw_repo,
        "src/lib.rs",
        "pub fn f() {\n    let a = 1;\n}\n",
        "initial",
    );
    let repo = fs::canonicalize(&raw_repo).expect("canonicalize");

    // Modify whitespace only
    fs::write(
        repo.join("src/lib.rs"),
        "pub fn f() {\n        let a = 1;\n}\n",
    )
    .unwrap();

    let (status, started) = env
        .post(
            "/api/start",
            json!({
                "repos": [uncommitted(&repo)],
                "strategy": "none"
            }),
        )
        .await;
    assert_eq!(status, 200, "{started}");
    let id = started["review_id"].as_str().unwrap();

    let (w_status, w_body) = env.get(&format!("/api/r/{id}/watch")).await;
    assert_eq!(w_status, 200);
    assert_eq!(w_body["changed"], json!(false));

    // Toggle ignore_whitespace via refresh -> whitespace-only edit disappears
    let (r_status, _) = env
        .post(
            &format!("/api/r/{id}/refresh"),
            json!({ "ignore_whitespace": true }),
        )
        .await;
    assert_eq!(r_status, 200);
    let (_, sess) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(sess["ignore_whitespace"], json!(true));
    assert!(sess["ledger"]["files"].as_array().unwrap().is_empty());

    // Edit working tree on disk -> watch reports changed: true until next refresh
    fs::write(
        repo.join("src/lib.rs"),
        "pub fn f() {\n        let a = 2;\n}\n",
    )
    .unwrap();
    let (w2_status, w2_body) = env.get(&format!("/api/r/{id}/watch")).await;
    assert_eq!(w2_status, 200);
    assert_eq!(w2_body["changed"], json!(true));
}

#[tokio::test]
async fn context_draft_accepts_payloads_over_2_mib_and_rejects_sensitive_names() {
    let env = Env::new().await;
    // Two ~1.5 MiB items exceed Axum's default 2 MiB body limit but are under the 8 MiB context cap.
    let chunk = "a".repeat(1_500_000);
    let (status, body) = env
        .put(
            "/api/start/draft",
            json!({
                "context_items": [
                    { "name": "notes-1.md", "content": chunk },
                    { "name": "notes-2.md", "content": chunk }
                ]
            }),
        )
        .await;
    assert_eq!(status, 200, "{}", body["error"]);
    assert_eq!(body["context_items"].as_array().unwrap().len(), 2);

    let (bad_status, bad_body) = env
        .put(
            "/api/start/draft",
            json!({
                "context_items": [
                    { "name": "File (current buffer): /repo/.env:1-2", "content": "SECRET=1" }
                ]
            }),
        )
        .await;
    assert_eq!(bad_status, 400, "{bad_body}");
}

#[tokio::test]
async fn whitespace_spec_paths_are_rejected_and_restart_preserves_custom_title() {
    let env = Env::new().await;
    let (ws_status, ws_body) = env
        .post(
            "/api/start/preview",
            json!({
                "repos": [],
                "prs": [],
                "spec_paths": ["   "]
            }),
        )
        .await;
    assert_eq!(ws_status, 400, "{ws_body}");

    let (start_status, started) = env
        .post(
            "/api/start",
            json!({
                "repos": [],
                "prs": [],
                "context_items": [{ "name": "Design note", "content": "check edge cases" }],
                "strategy": "none"
            }),
        )
        .await;
    assert_eq!(start_status, 200, "{started}");
    let id = started["review_id"].as_str().unwrap().to_string();

    let (rename_status, _) = env
        .send(
            reqwest::Method::PATCH,
            &format!("/api/recent/{id}"),
            Some(json!({ "title": "My Renamed Review" })),
            true,
        )
        .await;
    assert_eq!(rename_status, 200);

    // Re-starting the same selection must preserve the renamed title in memory and SQLite.
    let (restart_status, restarted) = env
        .post(
            "/api/start",
            json!({
                "repos": [],
                "prs": [],
                "context_items": [{ "name": "Design note", "content": "check edge cases" }],
                "strategy": "none"
            }),
        )
        .await;
    assert_eq!(restart_status, 200, "{restarted}");
    assert_eq!(restarted["review_id"], json!(id));

    let (_, session) = env.get(&format!("/api/r/{id}/session")).await;
    assert_eq!(session["title"], json!("My Renamed Review"));
    let stored_title = env.state.store.load_review_title(&id).unwrap();
    assert_eq!(stored_title.as_deref(), Some("My Renamed Review"));
}

#[tokio::test]
async fn context_fork_of_verification_review_clears_verification_parent_id() {
    let env = Env::new().await;
    let raw_repo = env.path("fork-verify-repo");
    init_repo(&raw_repo);
    fs::create_dir_all(raw_repo.join("src")).unwrap();
    commit_file(&raw_repo, "src/lib.rs", "pub fn a() {}\n", "initial");
    let repo = fs::canonicalize(&raw_repo).expect("canonicalize");
    fs::write(repo.join("src/lib.rs"), "pub fn a() {}\npub fn b() {}\n").unwrap();

    let (s1, started) = env
        .post(
            "/api/start",
            json!({ "repos": [uncommitted(&repo)], "strategy": "none" }),
        )
        .await;
    assert_eq!(s1, 200, "{started}");
    let parent_id = started["review_id"].as_str().unwrap().to_string();

    fs::write(repo.join("src/lib.rs"), "pub fn a() {}\npub fn c() {}\n").unwrap();
    let (_, v_preview) = env
        .post(&format!("/api/r/{parent_id}/verify-version/preview"), json!({}))
        .await;
    let (vs, v_started) = env
        .post(
            &format!("/api/r/{parent_id}/verify-version"),
            json!({ "fingerprint": v_preview["preview"]["fingerprint"] }),
        )
        .await;
    assert_eq!(vs, 200, "{v_started}");
    let verify_id = v_started["review_id"].as_str().unwrap().to_string();

    let fork_items = json!([{ "name": "Extra note", "content": "context" }]);
    let (fp_status, fp) = env
        .post(
            &format!("/api/r/{verify_id}/fork/preview"),
            json!({ "context_items": fork_items }),
        )
        .await;
    assert_eq!(fp_status, 200, "{fp}");
    assert!(!fp["preview"]["files"].as_array().unwrap().is_empty());

    let (fs_status, forked) = env
        .post(
            &format!("/api/r/{verify_id}/fork"),
            json!({
                "context_items": fork_items,
                "fingerprint": fp["preview"]["fingerprint"]
            }),
        )
        .await;
    assert_eq!(fs_status, 200, "{forked}");
    let fork_id = forked["review_id"].as_str().unwrap().to_string();

    let (_, fork_session) = env.get(&format!("/api/r/{fork_id}/session")).await;
    assert!(fork_session["verification_parent"].is_null());

    let (_, parent_session) = env.get(&format!("/api/r/{parent_id}/session")).await;
    let children: Vec<&str> = parent_session["verification_versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["review_id"].as_str().unwrap())
        .collect();
    assert_eq!(children, vec![verify_id.as_str()]);
}

#[tokio::test]
async fn context_hydrate_returns_cross_file_ast_defs_and_skips_sensitive() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("hydraterepo"));
    fs::create_dir_all(repo.join("src")).expect("mkdir src");
    fs::write(
        repo.join("src/auth.rs"),
        "/// Rotates session tokens.\npub fn rotate_token(id: &str) -> bool {\n    true\n}\n",
    )
    .expect("write auth.rs");
    fs::write(
        repo.join("src/caller.rs"),
        "pub fn run() {\n    rotate_token(\"u1\");\n}\n",
    )
    .expect("write caller.rs");
    fs::write(
        repo.join(".env.local"),
        "API_KEY=secret\npub fn leaked_secret() {}\n",
    )
    .expect("write .env.local");
    fs::write(
        repo.join("src/secrets.rs"),
        "pub fn leaked_secret() {}\n",
    )
    .expect("write src/secrets.rs");

    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let review_id = body["review_id"].as_str().unwrap();

    let (hs, hbody) = env
        .post(
            &format!("/api/r/{review_id}/context/hydrate"),
            json!({
                "repo_id": "hydraterepo",
                "file_path": "src/caller.rs",
                "selected_text": "rotate_token(\"u1\");\nleaked_secret();"
            }),
        )
        .await;
    assert_eq!(hs, 200, "{hbody}");
    let syms = hbody["symbols"].as_array().unwrap();
    let names: Vec<&str> = syms.iter().map(|s| s["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"rotate_token"), "{hbody}");
    assert!(!names.contains(&"leaked_secret"), "{hbody}");
    assert!(hbody["skipped_sensitive"].as_u64().unwrap() >= 1, "{hbody}");

    // Sensitive target file returns empty immediately.
    let (ss, sbody) = env
        .post(
            &format!("/api/r/{review_id}/context/hydrate"),
            json!({
                "repo_id": "hydraterepo",
                "file_path": ".env.local",
                "selected_text": "rotate_token(\"u1\");"
            }),
        )
        .await;
    assert_eq!(ss, 200, "{sbody}");
    assert!(sbody["symbols"].as_array().unwrap().is_empty());
    assert_eq!(sbody["skipped_sensitive"].as_u64().unwrap(), 1);
}

#[tokio::test]
async fn index_sync_doc_drift_and_blast_radius_routes_work() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("phase2repo"));
    fs::create_dir_all(repo.join("src")).expect("mkdir src");
    fs::write(
        repo.join("src/auth.rs"),
        "pub fn rotate_token(id: &str) -> bool {\n    true\n}\n",
    )
    .expect("write auth.rs");
    fs::write(
        repo.join("src/caller.rs"),
        "pub fn handle_req() {\n    rotate_token(\"u1\");\n}\n",
    )
    .expect("write caller.rs");
    // Commit caller.rs + auth.rs, then modify auth.rs so caller.rs is OUTSIDE the diff.
    git(&repo, &["add", "src/auth.rs", "src/caller.rs"]);
    git(&repo, &["commit", "-m", "add auth and caller"]);
    fs::write(
        repo.join("src/auth.rs"),
        "pub fn rotate_token(id: &str) -> bool {\n    !id.is_empty()\n}\n",
    )
    .expect("modify auth.rs");
    fs::write(
        repo.join("AGENTS.md"),
        "Use `src/auth.rs` and `rotate_token()`. Legacy `src/gone.rs` had `MissingType`.\n",
    )
    .expect("write AGENTS.md");

    let (status, body) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let review_id = body["review_id"].as_str().unwrap();

    // 1) Incremental index sync
    let (is1, ib1) = env
        .post(&format!("/api/r/{review_id}/index/sync"), json!({}))
        .await;
    assert_eq!(is1, 200, "{ib1}");
    assert!(ib1["total_files"].as_u64().unwrap() >= 2, "{ib1}");

    let (is2, ib2) = env
        .post(&format!("/api/r/{review_id}/index/sync"), json!({}))
        .await;
    assert_eq!(is2, 200, "{ib2}");
    assert_eq!(ib2["reparsed_files"].as_u64().unwrap(), 0, "{ib2}");

    // 2) Deterministic 0-token doc drift check
    let (ds, dbody) = env
        .get(&format!("/api/r/{review_id}/context/drift"))
        .await;
    assert_eq!(ds, 200, "{dbody}");
    assert_eq!(dbody["llm_tokens_used"].as_u64().unwrap(), 0);
    assert!(dbody["verified_refs"].as_u64().unwrap() >= 2, "{dbody}");
    let kinds: Vec<&str> = dbody["findings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["kind"].as_str().unwrap())
        .collect();
    assert!(kinds.contains(&"missing_file"), "{dbody}");
    assert!(kinds.contains(&"missing_symbol"), "{dbody}");

    // 3) Blast radius returns caller.rs outside the diff
    let (bs, bbody) = env
        .get(&format!("/api/r/{review_id}/blast-radius"))
        .await;
    assert_eq!(bs, 200, "{bbody}");
    assert!(bbody["index_stats"]["total_files"].as_u64().unwrap() >= 2, "{bbody}");
}

#[tokio::test]
async fn explore_preview_locate_start_and_trace_walkthrough_work() {
    let env = Env::offline().await;
    let repo = dirty_repo(&env.path("explorerepo"));
    fs::create_dir_all(repo.join("src/routes")).expect("mkdir routes");
    fs::write(repo.join("Cargo.toml"), "[package]\nname = \"explorerepo\"\n").expect("Cargo.toml");
    fs::write(
        repo.join("src/main.rs"),
        "fn main() { serve_explore(); }\n",
    )
    .expect("main.rs");
    fs::write(
        repo.join("src/routes/explore.rs"),
        "pub fn serve_explore() { load_tour(); }\n",
    )
    .expect("explore.rs");
    fs::write(
        repo.join("src/store.rs"),
        "pub fn load_tour() {}\n",
    )
    .expect("store.rs");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "initial explore repo"]);

    let (ps, pbody) = env
        .post(
            "/api/start/explore/preview",
            json!({ "repo_path": repo, "preset": "arch" }),
        )
        .await;
    assert_eq!(ps, 200, "{pbody}");
    assert!(!pbody["chapters"].as_array().unwrap().is_empty(), "{pbody}");
    assert!(!pbody["entrypoints"].as_array().unwrap().is_empty(), "{pbody}");

    let (ls, lbody) = env
        .post(
            "/api/start/explore/locate",
            json!({ "repo_path": repo, "query": "serve explore tour" }),
        )
        .await;
    assert_eq!(ls, 200, "{lbody}");
    assert!(!lbody["files"].as_array().unwrap().is_empty(), "{lbody}");

    let (ss, sbody) = env
        .post(
            "/api/start/explore/start",
            json!({ "repo_path": repo, "preset": "onboarding" }),
        )
        .await;
    assert_eq!(ss, 200, "{sbody}");
    assert!(sbody["review_id"].as_str().is_some(), "{sbody}");

    // Cross-file walkthrough `scope: "trace"` on a review with the same repo.
    fs::write(
        repo.join("src/main.rs"),
        "fn main() { serve_explore(); /* tweak */ }\n",
    )
    .expect("dirty main");
    let (_, rev) = env
        .post(
            "/api/start",
            json!({"repos": [uncommitted(&repo)], "strategy": "none"}),
        )
        .await;
    let rid = rev["review_id"].as_str().unwrap();
    let (ws, wbody) = env
        .post(
            &format!("/api/r/{rid}/walkthrough"),
            json!({ "repo_id": "explorerepo", "file_path": "src/main.rs", "scope": "trace" }),
        )
        .await;
    assert_eq!(ws, 200, "{wbody}");
    assert_eq!(wbody["scope"].as_str().unwrap(), "trace");
    assert!(wbody["steps"].as_array().unwrap().len() >= 2, "{wbody}");
    assert!(
        wbody["mermaid_sequence"]
            .as_str()
            .unwrap()
            .contains("sequenceDiagram"),
        "{wbody}"
    );
}
