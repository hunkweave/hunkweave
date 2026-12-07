use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use async_trait::async_trait;
use hunkweave_core::collect::refresh_pull_requests;
use hunkweave_core::git::DiffScope;
use hunkweave_core::pr::{
    CliPrMetadataFetcher, OpenPr, PrMetadata, PrMetadataFetcher, PrRef, gh_command,
    metadata_from_gh_json, metadata_from_glab_json, parse_gh_pr_list, parse_glab_mr_list,
    parse_pr_ref, pr_cache_repo_path, resolve_pr, resolve_pr_targets,
};
use hunkweave_core::selection::ReviewSelection;
use hunkweave_core::types::CoreError;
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

fn init_git_repo(dir: &Path, default_branch: &str) {
    git(dir, &["init", "-b", default_branch]);
    git(dir, &["config", "user.name", "Hunkweave Test"]);
    git(dir, &["config", "user.email", "test@hunkweave.local"]);
}

fn commit_file(repo: &Path, rel_path: &str, contents: &str, msg: &str) -> String {
    let full = repo.join(rel_path);
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&full, contents).unwrap();
    git(repo, &["add", rel_path]);
    git(repo, &["commit", "-m", msg]);
    git(repo, &["rev-parse", "HEAD"])
}

fn setup_remote_with_pr_commits(base_dir: &Path, name: &str) -> (PathBuf, PathBuf, String, String) {
    let bare_remote = base_dir.join(format!("{name}-remote.git"));
    fs::create_dir_all(&bare_remote).unwrap();
    git(&bare_remote, &["init", "--bare", "-b", "main"]);

    let seed_work = base_dir.join(format!("{name}-seed"));
    fs::create_dir_all(&seed_work).unwrap();
    init_git_repo(&seed_work, "main");
    let base_sha = commit_file(
        &seed_work,
        "src/lib.rs",
        "pub fn base() -> i32 { 1 }\n",
        "base",
    );
    git(
        &seed_work,
        &["remote", "add", "origin", bare_remote.to_str().unwrap()],
    );
    git(&seed_work, &["push", "-u", "origin", "main"]);

    git(&seed_work, &["checkout", "-b", "feat/pr"]);
    let head_sha = commit_file(
        &seed_work,
        "src/lib.rs",
        "pub fn base() -> i32 { 1 }\npub fn added() -> i32 { 2 }\n",
        "feat: pr change",
    );
    git(&seed_work, &["push", "origin", "HEAD:refs/pull/42/head"]);
    git(&seed_work, &["push", "origin", "feat/pr"]);

    (bare_remote, seed_work, base_sha, head_sha)
}

fn meta(owner: &str, number: u64, clone_url: String, base_sha: &str, head_sha: &str) -> PrMetadata {
    PrMetadata {
        host: "github.com".to_string(),
        owner: owner.to_string(),
        repo: "app".to_string(),
        number,
        url: format!("https://github.com/{owner}/app/pull/{number}"),
        clone_url,
        title: format!("Title of {owner} #{number}"),
        author: "octo".to_string(),
        body: "Body text".to_string(),
        base_ref_name: "main".to_string(),
        head_ref_name: "feat/pr".to_string(),
        base_sha: base_sha.to_string(),
        head_sha: head_sha.to_string(),
    }
}

struct FakeHost {
    entries: HashMap<String, PrMetadata>,
    open: Vec<OpenPr>,
}

#[async_trait]
impl PrMetadataFetcher for FakeHost {
    async fn fetch_pr_metadata(
        &self,
        pr_ref: &PrRef,
        _cwd: &Path,
    ) -> Result<PrMetadata, CoreError> {
        let key = match pr_ref {
            PrRef::Number(n) => n.to_string(),
            PrRef::Url { url, .. } => url.clone(),
        };
        self.entries
            .get(&key)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("no fake PR for {key}")))
    }

    async fn list_open(&self, _repo_root: &Path) -> Result<Vec<OpenPr>, CoreError> {
        Ok(self.open.clone())
    }
}

fn host_with(metas: Vec<PrMetadata>) -> FakeHost {
    FakeHost {
        entries: metas.into_iter().map(|m| (m.url.clone(), m)).collect(),
        open: Vec::new(),
    }
}

#[tokio::test]
async fn resolve_pr_prefers_the_matching_local_checkout() {
    let tmp = TempDir::new().unwrap();
    let (bare, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "app");
    let checkout = tmp.path().join("checkout");
    git(
        tmp.path(),
        &["clone", bare.to_str().unwrap(), checkout.to_str().unwrap()],
    );
    let m = meta(
        "acme",
        7,
        bare.to_string_lossy().to_string(),
        &base_sha,
        &head_sha,
    );
    let url = m.url.clone();
    let host = host_with(vec![m]);
    let cache = tmp.path().join("cache");

    let resolved = resolve_pr(
        &url,
        &host,
        std::slice::from_ref(&checkout),
        &cache,
        tmp.path(),
    )
    .await
    .unwrap();

    assert_eq!(
        fs::canonicalize(&resolved.repo.root).unwrap(),
        fs::canonicalize(&checkout).unwrap()
    );
    assert!(!resolved.repo.is_readonly_cache);
    assert_eq!(
        resolved.repo.scope,
        DiffScope::CommitRefs {
            base_sha: "refs/hunkweave/pr/7/base".to_string(),
            head_sha: "refs/hunkweave/pr/7/head".to_string(),
        }
    );
    assert_eq!(resolved.repo.pr_url.as_deref(), Some(url.as_str()));
    assert_eq!(resolved.spec.0, "PR #7 (acme/app)");
    assert_eq!(resolved.spec.1.lines().next(), Some("# Title of acme #7"));
    assert_eq!(resolved.meta.author, "octo");
    assert!(!cache.exists(), "a matching checkout must not clone");
}

#[tokio::test]
async fn resolve_pr_without_a_checkout_uses_the_cache_clone() {
    let tmp = TempDir::new().unwrap();
    let (bare, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "app");
    let m = meta(
        "acme",
        7,
        format!("file://{}", bare.display()),
        &base_sha,
        &head_sha,
    );
    let url = m.url.clone();
    let host = host_with(vec![m]);
    let cache = tmp.path().join("cache");

    let resolved = resolve_pr(&url, &host, &[], &cache, tmp.path())
        .await
        .unwrap();

    let expected = pr_cache_repo_path(&cache, "github.com", "acme", "app");
    assert_eq!(resolved.repo.root, expected);
    assert!(resolved.repo.is_readonly_cache);
    assert_eq!(
        git(&expected, &["rev-parse", "refs/hunkweave/pr/7/head"]),
        head_sha
    );
}

#[tokio::test]
async fn unsafe_metadata_is_refused_before_cloning() {
    let tmp = TempDir::new().unwrap();
    let (bare, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "app");
    let mut m = meta(
        "acme",
        7,
        format!("file://{}", bare.display()),
        &base_sha,
        &head_sha,
    );
    m.head_ref_name = "--upload-pack=touch pwned".to_string();
    let url = m.url.clone();
    let host = host_with(vec![m]);
    let cache = tmp.path().join("cache");

    let err = resolve_pr(&url, &host, &[], &cache, tmp.path())
        .await
        .unwrap_err();

    assert!(err.to_string().contains("unsafe head branch"), "{err}");
    assert!(
        !cache.exists(),
        "nothing may be cloned for refused metadata"
    );
}

#[tokio::test]
async fn resolve_pr_targets_still_aggregates_several_prs() {
    let tmp = TempDir::new().unwrap();
    let (bare_a, _sa, base_a, head_a) = setup_remote_with_pr_commits(tmp.path(), "a");
    let (bare_b, _sb, base_b, head_b) = setup_remote_with_pr_commits(tmp.path(), "b");
    let ma = meta(
        "acme",
        1,
        format!("file://{}", bare_a.display()),
        &base_a,
        &head_a,
    );
    let mb = meta(
        "other",
        2,
        format!("file://{}", bare_b.display()),
        &base_b,
        &head_b,
    );
    let urls = vec![ma.url.clone(), mb.url.clone()];
    let host = host_with(vec![ma, mb]);
    let cache = tmp.path().join("cache");

    let bundle = resolve_pr_targets(&urls, &host, &[], &cache, true)
        .await
        .unwrap();

    let ids: Vec<&str> = bundle.repos.iter().map(|r| r.repo_id.as_str()).collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1]);
    assert_eq!(ids[0], "app");
    assert_eq!(bundle.repos[1].pr_url.as_deref(), Some(urls[1].as_str()));
    let names: Vec<&str> = bundle.spec_texts.iter().map(|s| s.0.as_str()).collect();
    assert_eq!(names, vec!["PR #1 (acme/app)", "PR #2 (other/app)"]);
}

#[tokio::test]
async fn fake_host_open_list_and_default_list_open() {
    struct MetaOnly;
    #[async_trait]
    impl PrMetadataFetcher for MetaOnly {
        async fn fetch_pr_metadata(&self, _: &PrRef, _: &Path) -> Result<PrMetadata, CoreError> {
            Err(CoreError::Other("unused".into()))
        }
    }
    let err = MetaOnly.list_open(Path::new(".")).await.unwrap_err();
    assert!(
        err.to_string()
            .contains("listing open pull requests is not supported"),
        "{err}"
    );

    let pr = OpenPr {
        number: 3,
        title: "t".into(),
        author: "a".into(),
        url: "https://github.com/acme/app/pull/3".into(),
        head_ref: "feat".into(),
    };
    let host = FakeHost {
        entries: HashMap::new(),
        open: vec![pr.clone()],
    };
    assert_eq!(host.list_open(Path::new(".")).await.unwrap(), vec![pr]);
}

#[test]
fn gh_pr_list_json_is_parsed() {
    let json = br#"[
        {"number": 12, "title": "Add login", "author": {"login": "octo"},
         "url": "https://github.com/acme/app/pull/12", "headRefName": "feat/login"},
        {"number": 13, "title": "Ghost PR", "author": null,
         "url": "https://github.com/acme/app/pull/13", "headRefName": "fix/x"}
    ]"#;
    let prs = parse_gh_pr_list(json).unwrap();
    assert_eq!(
        prs,
        vec![
            OpenPr {
                number: 12,
                title: "Add login".into(),
                author: "octo".into(),
                url: "https://github.com/acme/app/pull/12".into(),
                head_ref: "feat/login".into(),
            },
            OpenPr {
                number: 13,
                title: "Ghost PR".into(),
                author: String::new(),
                url: "https://github.com/acme/app/pull/13".into(),
                head_ref: "fix/x".into(),
            },
        ]
    );
}

#[test]
fn glab_mr_list_json_is_parsed() {
    let json = br#"[
        {"iid": 5, "id": 99001, "title": "Speed up build",
         "author": {"username": "gitlab-user", "name": "GitLab User"},
         "web_url": "https://gitlab.com/acme/web/-/merge_requests/5",
         "source_branch": "perf/build", "target_branch": "main"}
    ]"#;
    let prs = parse_glab_mr_list(json).unwrap();
    assert_eq!(
        prs,
        vec![OpenPr {
            number: 5,
            title: "Speed up build".into(),
            author: "gitlab-user".into(),
            url: "https://gitlab.com/acme/web/-/merge_requests/5".into(),
            head_ref: "perf/build".into(),
        }]
    );
}

#[test]
fn missing_cli_is_reported_by_name() {
    let tmp = TempDir::new().unwrap();
    let err = gh_command("gh-definitely-missing", tmp.path(), &["pr", "list"]).unwrap_err();
    assert_eq!(err.to_string(), "gh-definitely-missing is not installed");

    let out = gh_command("git", tmp.path(), &["--version"]).unwrap();
    assert!(String::from_utf8_lossy(&out).starts_with("git version"));
}

#[test]
fn author_is_read_from_gh_and_glab_json() {
    let sha_a = "a".repeat(40);
    let sha_b = "b".repeat(40);
    let gh = format!(
        r#"{{"number": 7, "url": "https://github.com/acme/app/pull/7", "title": "T",
            "body": "B", "author": {{"login": "octo"}}, "baseRefName": "main",
            "headRefName": "feat", "baseRefOid": "{sha_a}", "headRefOid": "{sha_b}"}}"#
    );
    let m = metadata_from_gh_json(gh.as_bytes()).unwrap();
    assert_eq!(m.author, "octo");
    assert_eq!((m.owner.as_str(), m.repo.as_str()), ("acme", "app"));
    assert_eq!(m.head_sha, sha_b);

    let glab = format!(
        r#"{{"iid": 5, "web_url": "https://gitlab.com/acme/web/-/merge_requests/5",
            "title": "T", "description": "D", "author": {{"username": "gitlab-user"}},
            "target_branch": "main", "source_branch": "feat",
            "diff_refs": {{"base_sha": "{sha_a}", "head_sha": "{sha_b}"}}}}"#
    );
    let m = metadata_from_glab_json(glab.as_bytes()).unwrap();
    assert_eq!(m.author, "gitlab-user");
    assert_eq!(m.number, 5);
    assert_eq!(m.base_sha, sha_a);
}

#[test]
fn hostile_pr_urls_are_rejected_by_the_parser() {
    for bad in [
        "https://evil.test/../x/pull/1",
        "https://github.com/./app/pull/1",
        "https://github.com/-acme/app/pull/1",
        "https://github.com/ac me/app/pull/1",
        "https://github.com/acme/a;b/pull/1",
        "https://user@evil.test/acme/app/pull/1",
        "https://github.com:pw@evil.test/acme/app/pull/1",
        "https://github.com:80x/acme/app/pull/1",
        "https://github.com:/acme/app/pull/1",
        "https://github.com/acme/.git/pull/1",
        "https://github.com/acme/..git/pull/1",
        "https://github.com/acme/...git/pull/1",
        "https://gitlab.com/acme/.git/-/merge_requests/1",
        "https://gitlab.com/-/acme/web/merge_requests/1",
        "https://gitlab.com/acme/-/web/-/merge_requests/1",
        "https://github.com/acme/app/pull/1/-",
    ] {
        assert!(parse_pr_ref(bad).is_err(), "{bad} must be rejected");
    }

    match parse_pr_ref("https://github.com/acme/api/pull/42").unwrap() {
        PrRef::Url {
            owner,
            repo,
            number,
            is_gitlab,
            ..
        } => assert_eq!(
            (owner.as_str(), repo.as_str(), number, is_gitlab),
            ("acme", "api", 42, false)
        ),
        other => panic!("unexpected {other:?}"),
    }
    match parse_pr_ref("https://github.com:443/acme/api.git/pull/42/files").unwrap() {
        PrRef::Url { host, url, .. } => assert_eq!(
            (host.as_str(), url.as_str()),
            ("github.com", "https://github.com/acme/api/pull/42")
        ),
        other => panic!("unexpected {other:?}"),
    }
    // A non-default port names another server, so it stays in the URL and the clone URL.
    let port_url = "https://gitlab.example:8443/team/app/-/merge_requests/7";
    match parse_pr_ref(&format!("{port_url}/diffs")).unwrap() {
        PrRef::Url { host, url, .. } => assert_eq!(
            (host.as_str(), url.as_str()),
            ("gitlab.example:8443", port_url)
        ),
        other => panic!("unexpected {other:?}"),
    }
    let glab = serde_json::json!({
        "iid": 7,
        "web_url": port_url,
        "diff_refs": {"base_sha": "a".repeat(40), "head_sha": "b".repeat(40)},
    });
    let meta = metadata_from_glab_json(glab.to_string().as_bytes()).unwrap();
    assert_eq!(meta.url, port_url);
    assert_eq!(meta.clone_url, "https://gitlab.example:8443/team/app.git");
    match parse_pr_ref("https://gitlab.com/acme/web/-/merge_requests/7").unwrap() {
        PrRef::Url {
            owner,
            repo,
            number,
            is_gitlab,
            ..
        } => assert_eq!(
            (owner.as_str(), repo.as_str(), number, is_gitlab),
            ("acme", "web", 7, true)
        ),
        other => panic!("unexpected {other:?}"),
    }
}

fn pr_meta(
    owner: &str,
    repo: &str,
    number: u64,
    clone_url: String,
    base: &str,
    head: &str,
) -> PrMetadata {
    PrMetadata {
        host: "github.com".to_string(),
        owner: owner.to_string(),
        repo: repo.to_string(),
        number,
        url: format!("https://github.com/{owner}/{repo}/pull/{number}"),
        clone_url,
        title: format!("{repo} v1"),
        author: "octo".to_string(),
        body: format!("{repo} body"),
        base_ref_name: "main".to_string(),
        head_ref_name: "feat/pr".to_string(),
        base_sha: base.to_string(),
        head_sha: head.to_string(),
    }
}

#[tokio::test]
async fn refresh_keeps_specs_of_prs_sharing_a_number_and_follows_a_rename() {
    let tmp = TempDir::new().unwrap();
    let (api_remote, _, api_base, api_head) = setup_remote_with_pr_commits(tmp.path(), "api");
    let (web_remote, _, web_base, web_head) = setup_remote_with_pr_commits(tmp.path(), "web");
    let file_url = |p: &Path| format!("file://{}", p.display());
    let api = pr_meta(
        "acme",
        "api",
        7,
        file_url(&api_remote),
        &api_base,
        &api_head,
    );
    let web = pr_meta(
        "acme",
        "web",
        7,
        file_url(&web_remote),
        &web_base,
        &web_head,
    );
    let (api_url, web_url) = (api.url.clone(), web.url.clone());
    let cache = tmp.path().join("cache");
    let bundle = resolve_pr_targets(
        &[api_url.clone(), web_url.clone()],
        &host_with(vec![api.clone(), web.clone()]),
        &[],
        &cache,
        true,
    )
    .await
    .unwrap();
    let selection = ReviewSelection {
        repos: bundle.repos,
        extra_specs: bundle.spec_texts,
        strategy: "none".to_string(),
        ..ReviewSelection::default()
    };

    let mut api2 = api.clone();
    api2.title = "api v2".to_string();
    let mut web2 = web.clone();
    web2.title = "web v2".to_string();
    let host = host_with(vec![api2, web2]);
    let fresh = tokio::task::spawn_blocking({
        let selection = selection.clone();
        let cache = cache.clone();
        move || refresh_pull_requests(&selection, &host, &cache).unwrap()
    })
    .await
    .unwrap();
    let titles: Vec<(&str, Option<&str>)> = fresh
        .extra_specs
        .iter()
        .map(|(name, body)| (name.as_str(), body.lines().next()))
        .collect();
    assert_eq!(
        titles,
        [
            ("PR #7 (acme/api)", Some("# api v2")),
            ("PR #7 (acme/web)", Some("# web v2")),
        ]
    );

    // The web repository was renamed: its old spec is replaced, the api spec is untouched.
    let mut renamed = web.clone();
    renamed.owner = "acme-renamed".to_string();
    renamed.url = "https://github.com/acme-renamed/web/pull/7".to_string();
    renamed.title = "web renamed".to_string();
    let mut entries: HashMap<String, PrMetadata> = HashMap::new();
    entries.insert(api_url, api.clone());
    entries.insert(web_url, renamed);
    let host = FakeHost {
        entries,
        open: Vec::new(),
    };
    let renamed_specs = tokio::task::spawn_blocking(move || {
        refresh_pull_requests(&fresh, &host, &cache)
            .unwrap()
            .extra_specs
    })
    .await
    .unwrap();
    let names: Vec<&str> = renamed_specs.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["PR #7 (acme/api)", "PR #7 (acme-renamed/web)"]);
    assert_eq!(renamed_specs[0].1.lines().next(), Some("# api v1"));
}

#[tokio::test]
async fn checkout_matching_compares_the_port() {
    let tmp = TempDir::new().unwrap();
    let (bare, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "app");
    let checkout = tmp.path().join("checkout");
    git(
        tmp.path(),
        &["clone", bare.to_str().unwrap(), checkout.to_str().unwrap()],
    );
    let mut m = meta(
        "acme",
        7,
        format!("file://{}", bare.display()),
        &base_sha,
        &head_sha,
    );
    m.host = "github.com:8443".to_string();
    m.url = "https://github.com:8443/acme/app/pull/7".to_string();
    let url = m.url.clone();
    let host = host_with(vec![m]);
    let cache = tmp.path().join("cache");
    let candidates = std::slice::from_ref(&checkout);

    // A default-port remote is another server than the PR's :8443.
    git(
        &checkout,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/acme/app.git",
        ],
    );
    let resolved = resolve_pr(&url, &host, candidates, &cache, tmp.path())
        .await
        .unwrap();
    assert!(resolved.repo.is_readonly_cache, "{:?}", resolved.repo.root);

    git(
        &checkout,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com:8443/acme/app.git",
        ],
    );
    let resolved = resolve_pr(&url, &host, candidates, &cache, tmp.path())
        .await
        .unwrap();
    assert!(!resolved.repo.is_readonly_cache, "{:?}", resolved.repo.root);
}

#[test]
fn concurrent_first_clones_of_one_repository_both_succeed() {
    let tmp = TempDir::new().unwrap();
    let (bare, _seed, base_sha, head_sha) = setup_remote_with_pr_commits(tmp.path(), "app");
    let clone_url = format!("file://{}", bare.display());
    let metas: Vec<PrMetadata> = (1..=2)
        .map(|n| meta("acme", n, clone_url.clone(), &base_sha, &head_sha))
        .collect();
    let urls: Vec<String> = metas.iter().map(|m| m.url.clone()).collect();
    let host = std::sync::Arc::new(host_with(metas));

    for round in 0..5 {
        let cache = tmp.path().join(format!("cache-{round}"));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(urls.len()));
        let workers: Vec<_> = urls
            .iter()
            .cloned()
            .map(|url| {
                let (host, cache, barrier) = (host.clone(), cache.clone(), barrier.clone());
                let cwd = tmp.path().to_path_buf();
                std::thread::spawn(move || {
                    barrier.wait();
                    futures::executor::block_on(resolve_pr(&url, host.as_ref(), &[], &cache, &cwd))
                })
            })
            .collect();
        for worker in workers {
            let resolved = worker.join().unwrap();
            assert!(resolved.is_ok(), "round {round}: {:?}", resolved.err());
        }
    }
}

thread_local! {
    static CLI_CALLS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Stands in for gh/glab: glab is logged in to `git.corp.test` only.
fn fake_cli(program: &str, _cwd: &Path, args: &[&str]) -> Result<Vec<u8>, CoreError> {
    CLI_CALLS.with(|c| c.borrow_mut().push(format!("{program} {}", args.join(" "))));
    match (program, args) {
        ("glab", ["auth", "status", "--hostname", host]) if *host == "git.corp.test" => {
            Ok(Vec::new())
        }
        ("glab", ["auth", ..]) => Err(CoreError::Other("glab: not logged in".into())),
        ("glab", ["mr", "view", ..]) => Ok(format!(
            r#"{{"iid": 5, "web_url": "https://git.corp.test/acme/web/-/merge_requests/5",
                "target_branch": "main", "source_branch": "feat",
                "diff_refs": {{"base_sha": "{}", "head_sha": "{}"}}}}"#,
            "a".repeat(40),
            "b".repeat(40)
        )
        .into_bytes()),
        (_, [_, "list", ..]) => Ok(b"[]".to_vec()),
        _ => Err(CoreError::Other(format!("unexpected {program} {args:?}"))),
    }
}

fn repo_with_origin(dir: &Path, url: &str) -> PathBuf {
    let root = dir.join(url.replace(['/', ':', '@'], "_"));
    fs::create_dir_all(&root).unwrap();
    init_git_repo(&root, "main");
    git(&root, &["remote", "add", "origin", url]);
    root
}

/// The programs `fake_cli` saw, without auth probes.
fn take_cli_programs() -> Vec<String> {
    CLI_CALLS.with(|c| {
        c.borrow_mut()
            .drain(..)
            .filter(|call| !call.contains(" auth "))
            .map(|call| call.split(' ').next().unwrap_or("").to_string())
            .collect()
    })
}

#[tokio::test]
async fn the_pr_cli_is_chosen_by_the_remote_host() {
    let tmp = TempDir::new().unwrap();
    let fetcher = CliPrMetadataFetcher::with_runner(fake_cli);
    for (origin, want) in [
        ("https://github.com/acme/app.git", "gh"),
        ("git@gitlab.example.com:acme/app.git", "glab"),
        ("https://git.corp.test/acme/app.git", "glab"),
        ("git@other.corp.test:acme/app.git", "gh"),
    ] {
        let root = repo_with_origin(tmp.path(), origin);
        fetcher.list_open(&root).await.unwrap();
        assert_eq!(take_cli_programs(), [want], "{origin}");
    }

    // `hunkweave pr <number>` follows the same rule.
    let root = repo_with_origin(tmp.path(), "ssh://git@git.corp.test/acme/web.git");
    let meta = fetcher
        .fetch_pr_metadata(&PrRef::Number(5), &root)
        .await
        .unwrap();
    assert_eq!(meta.host, "git.corp.test");
    assert_eq!(take_cli_programs(), ["glab"]);
}
