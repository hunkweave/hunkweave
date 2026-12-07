use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use hunkweave_ai::analyzer::StrategyKind;
use hunkweave_cli::pr::{
    PrMetadata, PrMetadataFetcher, PrRef, pr_cache_repo_path, resolve_pr_targets,
};
use hunkweave_cli::targets::{collect_commit_subjects, log_range_for, parse_target_arg};
use hunkweave_cli::{
    AiConsent, describe_bind_error, describe_targets, format_preflight_banner, no_changes_message,
    resolve_ai_consent,
};
use hunkweave_core::config::Config;
use hunkweave_core::git::{DiffScope, RepoInput, collect_repo_diff};
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{CoreError, HunkLedger};
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};
use tempfile::TempDir;

fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git command should spawn");
    assert!(
        out.status.success(),
        "git {:?} failed in {}: {}",
        args,
        repo.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_git_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.name", "Hunkweave Test"]);
    git(dir, &["config", "user.email", "test@hunkweave.local"]);
}

fn commit_file(repo: &Path, rel_path: &str, contents: &str, msg: &str) -> String {
    fs::write(repo.join(rel_path), contents).unwrap();
    git(repo, &["add", rel_path]);
    git(repo, &["commit", "-m", msg]);
    git(repo, &["rev-parse", "HEAD"])
}

struct Diverged {
    remote: PathBuf,
    work: PathBuf,
    fork_point: String,
    base_tip: String,
    head_sha: String,
}

/// `main` gains a commit after the PR branch forked from it.
fn setup_diverged_remote(base_dir: &Path) -> Diverged {
    let remote = base_dir.join("remote.git");
    fs::create_dir_all(&remote).unwrap();
    git(&remote, &["init", "--bare", "-b", "main"]);

    let work = base_dir.join("work");
    init_git_repo(&work);
    let fork_point = commit_file(&work, "lib.rs", "pub fn base() {}\n", "base");
    git(
        &work,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );

    git(&work, &["checkout", "-b", "feat/pr"]);
    let head_sha = commit_file(
        &work,
        "feature.rs",
        "pub fn feature() {}\n",
        "feat: pr change",
    );
    git(&work, &["push", "origin", "feat/pr"]);
    git(&work, &["push", "origin", "HEAD:refs/pull/42/head"]);

    git(&work, &["checkout", "main"]);
    let base_tip = commit_file(
        &work,
        "later.rs",
        "pub fn later() {}\n",
        "chore: landed later",
    );
    git(&work, &["push", "origin", "main"]);
    git(&work, &["checkout", "feat/pr"]);

    Diverged {
        remote,
        work,
        fork_point,
        base_tip,
        head_sha,
    }
}

struct OneShotFetcher(PrMetadata);

#[async_trait]
impl PrMetadataFetcher for OneShotFetcher {
    async fn fetch_pr_metadata(
        &self,
        _pr_ref: &PrRef,
        _cwd: &Path,
    ) -> Result<PrMetadata, CoreError> {
        Ok(self.0.clone())
    }
}

const PR_URL: &str = "https://github.com/acme/api/pull/42";

fn pr_metadata(d: &Diverged) -> PrMetadata {
    PrMetadata {
        host: "github.com".to_string(),
        owner: "acme".to_string(),
        repo: "api".to_string(),
        number: 42,
        url: PR_URL.to_string(),
        clone_url: format!("file://{}", d.remote.display()),
        title: "PR".to_string(),
        author: String::new(),
        body: "Body".to_string(),
        base_ref_name: "main".to_string(),
        head_ref_name: "feat/pr".to_string(),
        base_sha: d.base_tip.clone(),
        head_sha: d.head_sha.clone(),
    }
}

#[tokio::test]
async fn pr_diff_starts_at_the_merge_base_not_the_base_branch_tip() {
    let tmp = TempDir::new().unwrap();
    let d = setup_diverged_remote(tmp.path());
    let cache_base = tmp.path().join("cache");

    let resolved = resolve_pr_targets(
        &[PR_URL.to_string()],
        &OneShotFetcher(pr_metadata(&d)),
        &[],
        &cache_base,
        false,
    )
    .await
    .unwrap();

    let repo = &resolved.repos[0];
    assert_eq!(
        git(&repo.root, &["rev-parse", "refs/hunkweave/pr/42/base"]),
        d.fork_point
    );
    assert_eq!(
        git(&repo.root, &["rev-parse", "refs/hunkweave/pr/42/head"]),
        d.head_sha
    );

    let paths: Vec<String> = collect_repo_diff(repo)
        .unwrap()
        .files
        .iter()
        .map(|f| f.rel_path.clone())
        .collect();
    assert_eq!(paths, vec!["feature.rs".to_string()], "{paths:?}");

    assert_eq!(
        collect_commit_subjects(&resolved.repos),
        vec!["feat: pr change".to_string()]
    );
}

#[tokio::test]
async fn pr_metadata_that_looks_like_git_options_is_rejected() {
    let tmp = TempDir::new().unwrap();
    let d = setup_diverged_remote(tmp.path());
    let marker = tmp.path().join("pwned");

    let mut cases = Vec::new();
    let mut meta = pr_metadata(&d);
    meta.base_ref_name = format!("--upload-pack=touch {}", marker.display());
    cases.push(meta);
    let mut meta = pr_metadata(&d);
    meta.head_ref_name = "-o".to_string();
    cases.push(meta);
    let mut meta = pr_metadata(&d);
    meta.head_ref_name = "main:refs/heads/main".to_string();
    cases.push(meta);
    let mut meta = pr_metadata(&d);
    meta.head_sha = "--upload-pack=x".to_string();
    cases.push(meta);

    for (idx, meta) in cases.into_iter().enumerate() {
        let cache_base = tmp.path().join(format!("cache-{idx}"));
        let err = resolve_pr_targets(
            &[PR_URL.to_string()],
            &OneShotFetcher(meta),
            &[],
            &cache_base,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, CoreError::InvalidConfig(_)), "{err}");
        assert!(err.to_string().contains("refusing"), "{err}");
    }
    assert!(!marker.exists());
}

#[tokio::test]
async fn interrupted_clone_leftovers_do_not_block_the_next_run() {
    let tmp = TempDir::new().unwrap();
    let d = setup_diverged_remote(tmp.path());
    let cache_base = tmp.path().join("cache");
    let cache_path = pr_cache_repo_path(&cache_base, "github.com", "acme", "api");

    // A half-written clone at the final path plus a stale temp sibling.
    fs::create_dir_all(cache_path.join(".git/objects")).unwrap();
    fs::write(cache_path.join(".git/config"), "[core]\n").unwrap();
    let stale_partial = cache_path.with_file_name("api.git.partial");
    fs::create_dir_all(stale_partial.join(".git")).unwrap();

    let resolved = resolve_pr_targets(
        &[PR_URL.to_string()],
        &OneShotFetcher(pr_metadata(&d)),
        &[],
        &cache_base,
        false,
    )
    .await
    .unwrap();

    assert_eq!(resolved.repos[0].root, cache_path);
    assert!(cache_path.join(".git/HEAD").is_file());
    assert!(!stale_partial.exists());
    assert!(
        !collect_repo_diff(&resolved.repos[0])
            .unwrap()
            .files
            .is_empty()
    );

    // A failed clone leaves nothing behind at either path.
    let mut meta = pr_metadata(&d);
    meta.repo = "gone".to_string();
    meta.clone_url = format!("file://{}", tmp.path().join("does-not-exist.git").display());
    let gone_path = pr_cache_repo_path(&cache_base, "github.com", "acme", "gone");
    resolve_pr_targets(
        &[PR_URL.to_string()],
        &OneShotFetcher(meta),
        &[],
        &cache_base,
        false,
    )
    .await
    .unwrap_err();
    assert!(!gone_path.exists());
    assert!(!gone_path.with_file_name("gone.git.partial").exists());
}

#[test]
fn commit_subjects_for_a_three_dot_range_exclude_base_branch_commits() {
    assert_eq!(log_range_for("main...HEAD"), "main..HEAD");
    assert_eq!(log_range_for("main..HEAD"), "main..HEAD");
    assert_eq!(log_range_for("main"), "main..HEAD");

    let tmp = TempDir::new().unwrap();
    let d = setup_diverged_remote(tmp.path());
    let repo = RepoInput {
        repo_id: "work".to_string(),
        root: d.work.clone(),
        scope: DiffScope::Range("main...HEAD".to_string()),
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    };
    assert_eq!(
        collect_commit_subjects(std::slice::from_ref(&repo)),
        vec!["feat: pr change".to_string()]
    );
}

#[test]
fn ai_consent_needs_a_terminal_or_yes() {
    let ask = |yes, tty, input: &str| {
        resolve_ai_consent(yes, tty, input.as_bytes(), "Continue?").unwrap()
    };
    // Piped stdin never counts as consent, even with an empty line or "y".
    assert_eq!(ask(false, false, "\n"), AiConsent::NonInteractive);
    assert_eq!(ask(false, false, "y\n"), AiConsent::NonInteractive);
    assert_eq!(ask(false, false, ""), AiConsent::NonInteractive);
    assert_eq!(ask(true, false, ""), AiConsent::Granted);
    assert_eq!(ask(false, true, "\n"), AiConsent::Granted);
    assert_eq!(ask(false, true, "yes\n"), AiConsent::Granted);
    assert_eq!(ask(false, true, "n\n"), AiConsent::Declined);
    assert_eq!(ask(false, true, ""), AiConsent::Declined);

    let banner = format_preflight_banner(&HunkLedger::default(), "claude", None);
    for needle in ["spec files", "commit subjects", "PR descriptions"] {
        assert!(banner.contains(needle), "{banner}");
    }
}

#[test]
fn friendly_messages_for_non_repo_and_empty_targets() {
    let tmp = TempDir::new().unwrap();
    let plain = tmp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    for arg in ["main..HEAD", ".", "main"] {
        let err = parse_target_arg(arg, &plain, false, false).unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.ends_with("is not inside a git repository"),
            "{arg}: {msg}"
        );
        assert!(msg.contains("plain"), "{arg}: {msg}");
        assert!(!msg.contains("fatal:"), "{arg}: {msg}");
    }

    let repos = vec![
        RepoInput {
            repo_id: "api".to_string(),
            root: plain.clone(),
            scope: DiffScope::Range("main...HEAD".to_string()),
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        },
        RepoInput {
            repo_id: "web".to_string(),
            root: plain,
            scope: DiffScope::WorkingTree { staged_only: false },
            branch_hint: None,
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        },
    ];
    assert_eq!(
        describe_targets(&repos),
        "api (main...HEAD), web (working tree)"
    );
    let msg = no_changes_message(&repos);
    assert!(
        msg.starts_with("No changes found for api (main...HEAD), web (working tree)\n"),
        "{msg}"
    );
    assert_eq!(msg.lines().count(), 2, "{msg}");
}

#[tokio::test]
async fn port_in_use_is_reported_with_the_port_and_a_way_out() {
    let tmp = TempDir::new().unwrap();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port();

    let state = Arc::new(AppState::new(
        "sess-port",
        HunkLedger::default(),
        Vec::new(),
        Vec::new(),
        None,
        Arc::new(StateStore::open(&tmp.path().join("state.db")).unwrap()),
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port,
            dev_web_url: None,
        },
    ));
    let err = bind_and_serve(state, port).await.unwrap_err();
    assert_eq!(
        describe_bind_error(&err, port),
        format!("port {port} is already in use — pass --port 0 or another port")
    );
}

fn hunkweave_cmd(cwd: &Path, home: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_hunkweave"));
    cmd.current_dir(cwd)
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null");
    cmd
}

#[test]
fn clean_tree_exits_2_with_no_changes_message_before_any_prompt() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("clean");
    init_git_repo(&repo);
    commit_file(&repo, "lib.rs", "pub fn a() {}\n", "init");

    let out = hunkweave_cmd(&repo, tmp.path())
        .args([".", "--no-open", "--strategy", "digest-ai"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(
        stderr.contains("No changes found for clean (main...HEAD)"),
        "{stderr}"
    );
    assert!(stderr.contains("Hint:"), "{stderr}");
    assert!(!stdout.contains("Continue?"), "{stdout}");
}

#[test]
fn missing_git_is_reported_by_name() {
    let tmp = TempDir::new().unwrap();
    let empty_path = tmp.path().join("no-bin");
    fs::create_dir_all(&empty_path).unwrap();

    let out = hunkweave_cmd(tmp.path(), tmp.path())
        .env("PATH", &empty_path)
        .args([".", "--no-open"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("git was not found on PATH"), "{stderr}");
    assert!(!stderr.contains("No such file or directory"), "{stderr}");
}

#[test]
fn piped_stdin_without_yes_falls_back_to_offline_grouping() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path().join("dirty");
    init_git_repo(&repo);
    commit_file(&repo, "lib.rs", "pub fn a() {}\n", "init");
    fs::write(repo.join("lib.rs"), "pub fn a() -> i32 { 1 }\n").unwrap();

    // An unusable provider name proves no provider is resolved, let alone called.
    let mut child = hunkweave_cmd(&repo, tmp.path())
        .args([
            ".",
            "--no-open",
            "--strategy",
            "digest-ai",
            "--provider",
            "not-a-provider",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(b"\n").unwrap();

    let mut stderr = BufReader::new(child.stderr.take().unwrap());
    let mut notice = String::new();
    stderr.read_line(&mut notice).unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut running = String::new();
    stdout.read_line(&mut running).unwrap();
    let still_running = child.try_wait().unwrap().is_none();
    let _ = child.kill();
    let _ = child.wait();

    assert!(notice.contains("stdin is not a terminal"), "{notice}");
    assert!(notice.contains("--strategy none"), "{notice}");
    assert!(running.contains("review cockpit running"), "{running}");
    assert!(still_running, "the review server should keep running");
}

#[test]
fn subdirectory_target_resolves_to_the_repo_toplevel_and_its_name() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("myrepo");
    std::fs::create_dir_all(repo.join("crates/inner")).unwrap();
    let ok = std::process::Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["init", "-q"])
        .status()
        .unwrap();
    assert!(ok.success());

    let repos =
        hunkweave_cli::targets::resolve_targets(&["crates/inner".to_string()], &repo, false, false)
            .unwrap();

    assert_eq!(repos[0].repo_id.as_str(), "myrepo");
    assert_eq!(repos[0].root, std::fs::canonicalize(&repo).unwrap());
}

fn dirty_fixture(tmp: &Path) -> PathBuf {
    let repo = tmp.join("dirty");
    init_git_repo(&repo);
    commit_file(&repo, "lib.rs", "pub fn a() {}\n", "init");
    fs::write(repo.join("lib.rs"), "pub fn a() -> i32 { 1 }\n").unwrap();
    repo
}

/// A launched server, killed and reaped on drop (also when a test panics).
struct Launched {
    child: std::process::Child,
    url: String,
    /// stdout lines printed before the URL.
    printed: Vec<String>,
    stderr: Arc<std::sync::Mutex<String>>,
    stderr_done: Option<std::thread::JoinHandle<()>>,
}

impl Launched {
    /// Stops the server and returns everything it wrote to stderr.
    fn stop(mut self) -> String {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(done) = self.stderr_done.take() {
            let _ = done.join();
        }
        self.stderr.lock().unwrap().clone()
    }
}

impl Drop for Launched {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Spawns the binary and waits up to `timeout` for its printed auth URL.
fn launch(cwd: &Path, home: &Path, args: &[&str], stdin: Stdio, timeout: Duration) -> Launched {
    let mut child = hunkweave_cmd(cwd, home)
        .args(args)
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    // Drained to EOF: a closed stdout would make the server's next println! panic.
    std::thread::spawn(move || {
        for line in stdout.lines() {
            let Ok(line) = line else { break };
            let _ = tx.send(line);
        }
    });
    let stderr = Arc::new(std::sync::Mutex::new(String::new()));
    let sink = stderr.clone();
    let mut err_reader = BufReader::new(child.stderr.take().unwrap());
    let stderr_done = std::thread::spawn(move || {
        let mut line = String::new();
        while err_reader.read_line(&mut line).unwrap_or(0) > 0 {
            sink.lock().unwrap().push_str(&line);
            line.clear();
        }
    });
    let mut launched = Launched {
        child,
        url: String::new(),
        printed: Vec::new(),
        stderr,
        stderr_done: Some(stderr_done),
    };
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(line) if line.trim_start().starts_with("http://") => {
                launched.url = line.trim().to_string();
                return launched;
            }
            Ok(line) => launched.printed.push(line),
            Err(err) => panic!(
                "no URL printed ({err}); stdout: {:?}; stderr: {}",
                launched.printed,
                launched.stderr.lock().unwrap()
            ),
        }
    }
}

/// Runs an offline launch of the current repository and waits for its printed auth URL.
fn launch_offline(repo: &Path, home: &Path) -> Launched {
    launch(
        repo,
        home,
        &[".", "--no-open", "--strategy", "none", "--port", "0"],
        Stdio::null(),
        Duration::from_secs(20),
    )
}

/// Splits `http://127.0.0.1:<port>/auth?token=<T>&next=/r/<id>` into (base, token, review path).
fn parse_launch_url(url: &str) -> (String, String, String) {
    let (base, rest) = url.split_once("/auth?token=").expect(url);
    let (token, next) = rest.split_once("&next=").expect(url);
    assert!(base.starts_with("http://127.0.0.1:"), "{url}");
    assert!(
        token.len() == 64
            && token
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "{url}"
    );
    let id = next.strip_prefix("/r/rv-").expect(url);
    assert!(
        id.len() == 16
            && id
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "{url}"
    );
    (base.to_string(), token.to_string(), next.to_string())
}

#[tokio::test]
async fn printed_url_carries_the_review_as_next_and_lands_on_it() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch_offline(&repo, tmp.path());
    let url = server.url.clone();
    let (_, _, review_path) = parse_launch_url(&url);

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let res = client.get(&url).send().await.unwrap();
    drop(server);

    assert_eq!(res.status(), reqwest::StatusCode::FOUND);
    assert_eq!(
        res.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some(review_path.as_str())
    );
}

#[test]
fn same_targets_give_the_same_review_url_across_runs() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());

    let url1 = launch_offline(&repo, tmp.path()).url.clone();
    let url2 = launch_offline(&repo, tmp.path()).url.clone();

    assert_eq!(parse_launch_url(&url1).2, parse_launch_url(&url2).2);
}

#[tokio::test]
async fn launched_review_starts_its_analysis_without_a_browser() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch_offline(&repo, tmp.path());
    let (base, _token, review_path) = parse_launch_url(&server.url);
    let cookie = exchange_launch_cookie(&server.url).await;
    let session_url = format!("{base}/api{review_path}/session");

    let client = reqwest::Client::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let session = loop {
        let res = client
            .get(&session_url)
            .header(reqwest::header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        assert_eq!(status, reqwest::StatusCode::OK, "{text}");
        let body: serde_json::Value =
            serde_json::from_str(&text).unwrap_or_else(|err| panic!("{err}: {text}"));
        if body["analysis_state"] == "complete" || std::time::Instant::now() > deadline {
            break body;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    };
    // Let any duplicate forwarder print too, then read the whole stderr.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !server.stderr.lock().unwrap().contains("Analysis complete") && Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let stderr = server.stop();

    assert_eq!(session["analysis_state"], "complete", "{session}");
    assert!(session["plan"].is_object(), "{session}");
    assert_eq!(
        stderr.matches("Analysis complete").count(),
        1,
        "each progress line is printed once: {stderr}"
    );
}

/// Splits `http://127.0.0.1:<port>/auth?token=<T>` (no `next`) into (base, token).
fn parse_start_url(url: &str) -> (String, String) {
    let (base, token) = url.split_once("/auth?token=").expect(url);
    assert!(base.starts_with("http://127.0.0.1:"), "{url}");
    assert!(
        token.len() == 64
            && token
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "{url}"
    );
    (base.to_string(), token.to_string())
}

const BARE: &[&str] = &["--no-open", "--port", "0"];

async fn exchange_launch_cookie(auth_url: &str) -> String {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let res = client.get(auth_url).send().await.unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::FOUND);
    res.headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .expect("session cookie")
        .to_string()
}

async fn get_json_with_cookie(url: &str, cookie: &str) -> serde_json::Value {
    let res = reqwest::Client::new()
        .get(url)
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await
        .unwrap();
    let status = res.status();
    let text = res.text().await.unwrap();
    assert_eq!(status, reqwest::StatusCode::OK, "{url}: {text}");
    serde_json::from_str(&text).unwrap_or_else(|err| panic!("{err}: {text}"))
}

#[tokio::test]
async fn bare_launch_outside_a_repo_prints_the_start_url() {
    let tmp = TempDir::new().unwrap();
    let plain = tmp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    let mut server = launch(
        &plain,
        tmp.path(),
        BARE,
        Stdio::null(),
        Duration::from_secs(20),
    );
    assert!(
        server
            .printed
            .iter()
            .any(|l| l.contains("choose what to review at:")),
        "{:?}",
        server.printed
    );
    let (base, _) = parse_start_url(&server.url);

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let auth = client.get(&server.url).send().await.unwrap();
    assert_eq!(auth.status(), reqwest::StatusCode::FOUND);
    assert_eq!(
        auth.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("/")
    );
    let cookie = auth
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .expect("session cookie")
        .to_string();
    let page = client
        .get(format!("{base}/"))
        .header(reqwest::header::COOKIE, cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), reqwest::StatusCode::OK);
    let content_type = page
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(content_type.contains("text/html"), "{content_type}");
    assert!(
        server.child.try_wait().unwrap().is_none(),
        "the start-screen server should keep running"
    );
}

#[test]
fn bare_launch_with_piped_stdin_does_not_wait() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    // The pipe stays open and unwritten for the life of the child.
    let server = launch(
        &repo,
        tmp.path(),
        BARE,
        Stdio::piped(),
        Duration::from_secs(10),
    );
    parse_start_url(&server.url);
}

#[tokio::test]
async fn bare_launch_inside_a_repo_remembers_and_preselects_it() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let sub = repo.join("crates/inner");
    fs::create_dir_all(&sub).unwrap();
    let toplevel = fs::canonicalize(&repo).unwrap().display().to_string();

    let server = launch(
        &sub,
        tmp.path(),
        BARE,
        Stdio::null(),
        Duration::from_secs(20),
    );
    let (base, _) = parse_start_url(&server.url);
    let cookie = exchange_launch_cookie(&server.url).await;

    let repos = get_json_with_cookie(&format!("{base}/api/repos"), &cookie).await;
    let paths: Vec<&str> = repos
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["path"].as_str())
        .collect();
    assert_eq!(paths, vec![toplevel.as_str()], "{repos}");
    let context = get_json_with_cookie(&format!("{base}/api/start/context"), &cookie).await;
    assert_eq!(context["cwd_repo"], toplevel.as_str(), "{context}");
}

#[tokio::test]
async fn bare_launch_prefills_flags() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch(
        &repo,
        tmp.path(),
        &[
            "--no-open",
            "--port",
            "0",
            "--strategy",
            "none",
            "--intent",
            "check auth",
        ],
        Stdio::null(),
        Duration::from_secs(20),
    );
    let (base, _) = parse_start_url(&server.url);
    let cookie = exchange_launch_cookie(&server.url).await;

    let context = get_json_with_cookie(&format!("{base}/api/start/context"), &cookie).await;
    assert_eq!(context["defaults"]["strategy"], "none", "{context}");
    assert_eq!(context["defaults"]["intent"], "check auth", "{context}");
    assert_eq!(context["flags_given"]["strategy"], true, "{context}");
    assert_eq!(context["flags_given"]["provider"], false, "{context}");
}

#[test]
fn yes_without_targets_reviews_the_current_repo_directly() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch(
        &repo,
        tmp.path(),
        &["--yes", "--strategy", "none", "--no-open", "--port", "0"],
        Stdio::null(),
        Duration::from_secs(20),
    );
    parse_launch_url(&server.url);
}

#[test]
fn dot_target_reviews_the_current_repo_directly() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch_offline(&repo, tmp.path());
    parse_launch_url(&server.url);
    drop(server);

    let clean = tmp.path().join("clean");
    init_git_repo(&clean);
    commit_file(&clean, "lib.rs", "pub fn a() {}\n", "init");
    let out = hunkweave_cmd(&clean, tmp.path())
        .args([".", "--strategy", "none", "--no-open", "--port", "0"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("No changes found for clean"), "{stderr}");
}

#[test]
fn explicit_launch_remembers_its_repositories() {
    let tmp = TempDir::new().unwrap();
    let repo = dirty_fixture(tmp.path());
    let server = launch_offline(&repo, tmp.path());
    let store = StateStore::open(&tmp.path().join("data/hunkweave/state.db")).unwrap();
    let remembered = store.list_remembered_repos().unwrap();
    drop(server);

    assert_eq!(
        remembered,
        vec![fs::canonicalize(&repo).unwrap().display().to_string()]
    );
}
