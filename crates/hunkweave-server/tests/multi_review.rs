mod common;

use std::fs;
use std::net::SocketAddr;
use std::path::Path;
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use common::{BlockingProvider, MockServerAiProvider, git, setup_fixture, wait_for_flag};
use hunkweave_ai::analyzer::{AnalysisProgress, StrategyKind};
use hunkweave_ai::provider::AiProvider;
use hunkweave_core::config::Config;
use hunkweave_core::git::{DiffScope, RepoInput};
use hunkweave_core::types::HunkLedger;
use hunkweave_server::collect::collect_review_data;
use hunkweave_server::review::{Review, ReviewRegistry};
use hunkweave_server::selection::ReviewSelection;
use hunkweave_server::{AppState, ServerConfig, bind_and_serve, spawn_analysis};
use reqwest::redirect::Policy;
use serde_json::{Value, json};

fn empty_state(fx: &common::TestRepoFixture) -> Arc<AppState> {
    Arc::new(AppState::empty(
        fx.store.clone(),
        Config::default(),
        ServerConfig::default(),
    ))
}

fn selection(root: &Path, scope: DiffScope, strategy: StrategyKind) -> ReviewSelection {
    ReviewSelection {
        repos: vec![RepoInput {
            repo_id: "repo".to_string(),
            root: root.to_path_buf(),
            scope,
            branch_hint: Some("feat/server-test".to_string()),
            pr_url: None,
            is_readonly_cache: false,
            exclude_untracked: false,
        }],
        strategy: strategy.to_string(),
        ..ReviewSelection::default()
    }
}

fn worktree() -> DiffScope {
    DiffScope::WorkingTree { staged_only: false }
}

fn build_review(
    state: &AppState,
    selection: ReviewSelection,
    provider: Option<Arc<dyn AiProvider>>,
) -> Review {
    let data = collect_review_data(&selection, &state.base_config).expect("collect");
    let strategy = StrategyKind::from_str(&selection.strategy).expect("strategy");
    Review::new(
        selection.review_id(),
        selection.title(),
        selection,
        data,
        state.store.clone(),
        provider.map(|p| state.pooled(p)),
        strategy,
        state.base_config.clone(),
    )
}

async fn open(
    state: &AppState,
    selection: ReviewSelection,
    provider: Option<Arc<dyn AiProvider>>,
) -> Arc<Review> {
    let review = build_review(state, selection, provider);
    state.open_review(review).await.expect("open review")
}

struct Api {
    base: String,
    token: String,
    client: reqwest::Client,
}

impl Api {
    async fn serve(state: &Arc<AppState>) -> (Self, SocketAddr) {
        let (addr, _handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
        let api = Self {
            base: format!("http://{addr}"),
            token: format!("Bearer {}", state.api_token),
            client: reqwest::Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("client"),
        };
        (api, addr)
    }

    async fn get(&self, path: &str) -> reqwest::Response {
        self.client
            .get(format!("{}{path}", self.base))
            .header(reqwest::header::AUTHORIZATION, &self.token)
            .send()
            .await
            .expect("GET")
    }

    async fn post(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .post(format!("{}{path}", self.base))
            .header(reqwest::header::AUTHORIZATION, &self.token)
            .json(&body)
            .send()
            .await
            .expect("POST")
    }

    async fn put(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .put(format!("{}{path}", self.base))
            .header(reqwest::header::AUTHORIZATION, &self.token)
            .json(&body)
            .send()
            .await
            .expect("PUT")
    }

    async fn patch(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .patch(format!("{}{path}", self.base))
            .header(reqwest::header::AUTHORIZATION, &self.token)
            .json(&body)
            .send()
            .await
            .expect("PATCH")
    }

    async fn delete(&self, path: &str) -> reqwest::Response {
        self.client
            .delete(format!("{}{path}", self.base))
            .header(reqwest::header::AUTHORIZATION, &self.token)
            .send()
            .await
            .expect("DELETE")
    }

    async fn session(&self, id: &str) -> Value {
        let res = self.get(&format!("/api/r/{id}/session")).await;
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        res.json().await.expect("session json")
    }
}

/// Reads SSE events until a terminal one arrives or `limit` passes.
async fn read_events(mut res: reqwest::Response, limit: Duration) -> Vec<AnalysisProgress> {
    let mut events = Vec::new();
    let mut buffer = String::new();
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let chunk = match tokio::time::timeout_at(deadline, res.chunk()).await {
            Ok(Ok(Some(chunk))) => chunk,
            _ => return events,
        };
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(end) = buffer.find('\n') {
            let line: String = buffer.drain(..=end).collect();
            if let Some(data) = line.trim().strip_prefix("data:") {
                let ev: AnalysisProgress = serde_json::from_str(data.trim()).expect("event json");
                let terminal = matches!(
                    ev,
                    AnalysisProgress::Complete { .. } | AnalysisProgress::Failed(_)
                );
                events.push(ev);
                if terminal {
                    return events;
                }
            }
        }
    }
}

fn ledger_of(session: &Value) -> HunkLedger {
    serde_json::from_value(session["ledger"].clone()).expect("ledger")
}

fn ledger_has_line(session: &Value, needle: &str) -> bool {
    ledger_of(session)
        .files
        .iter()
        .flat_map(|f| f.hunks.iter())
        .any(|h| h.lines.iter().any(|l| l.contains(needle)))
}

fn counting_provider() -> Arc<MockServerAiProvider> {
    Arc::new(MockServerAiProvider::new(
        json!({"overview": "Mock plan", "chapters": []}),
        json!({"format": "example", "markdown": "ok"}),
    ))
}

fn append_fn(root: &Path, name: &str) {
    let path = root.join("src/lib.rs");
    let mut text = fs::read_to_string(&path).expect("read lib.rs");
    text.push_str(&format!("\npub fn {name}() {{}}\n"));
    fs::write(path, text).expect("write lib.rs");
}

#[tokio::test]
async fn stream_is_passive_and_never_starts_an_analysis() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = counting_provider();
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    let res = api
        .get(&format!("/api/r/{}/analysis/stream", review.id))
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let events = read_events(res, Duration::from_millis(300)).await;
    assert!(events.is_empty(), "{events:?}");
    assert_eq!(provider.call_count(), 0);
    assert_eq!(api.session(&review.id).await["analysis_state"], "idle");
}

#[tokio::test]
async fn rerun_starts_the_analysis_and_the_stream_then_delivers_complete() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = counting_provider();
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    let res = api
        .post(
            &format!("/api/r/{}/analysis/rerun", review.id),
            json!({"strategy": "digest-ai"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let res = api
        .get(&format!("/api/r/{}/analysis/stream", review.id))
        .await;
    let events = read_events(res, Duration::from_secs(10)).await;
    assert!(
        matches!(events.last(), Some(AnalysisProgress::Complete { .. })),
        "{events:?}"
    );
    assert!(provider.call_count() > 0);
    assert_eq!(api.session(&review.id).await["analysis_state"], "complete");
}

#[tokio::test]
async fn two_reviews_are_isolated_but_share_reviewed_marks() {
    let fx = setup_fixture();
    git(&fx.repo_root, &["add", "src/lib.rs"]);
    let state = empty_state(&fx);
    let a = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let b = open(
        &state,
        selection(
            &fx.repo_root,
            DiffScope::WorkingTree { staged_only: true },
            StrategyKind::DigestAi,
        ),
        Some(counting_provider()),
    )
    .await;
    assert_ne!(a.id, b.id);
    let (api, _) = Api::serve(&state).await;

    let b_stream = api.get(&format!("/api/r/{}/analysis/stream", b.id)).await;
    let res = api
        .post(
            &format!("/api/r/{}/analysis/rerun", a.id),
            json!({"strategy": "none"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert!(api.session(&a.id).await["plan"].is_object());
    assert!(
        read_events(b_stream, Duration::from_millis(300))
            .await
            .is_empty()
    );
    assert!(api.session(&b.id).await["plan"].is_null());

    let b_session = api.session(&b.id).await;
    let shared = ledger_of(&b_session)
        .files
        .iter()
        .find(|f| f.rel_path == "src/lib.rs")
        .expect("lib.rs in B")
        .hunks[0]
        .content_hash
        .0
        .clone();
    assert!(
        ledger_of(&api.session(&a.id).await)
            .files
            .iter()
            .any(|f| f.hunks.iter().any(|h| h.content_hash.0 == shared))
    );
    assert_eq!(b_session["reviewed_hashes"], json!([]));
    let res = api
        .put(
            &format!("/api/r/{}/hunks/{shared}/status", a.id),
            json!({"reviewed": true}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    // Reviewed marks are strictly isolated per review session and can be reset per session.
    assert_eq!(api.session(&a.id).await["reviewed_hashes"], json!([shared]));
    assert_eq!(api.session(&b.id).await["reviewed_hashes"], json!([]));

    let reset = api
        .post(&format!("/api/r/{}/reviewed/reset", a.id), json!({}))
        .await;
    assert_eq!(reset.status(), reqwest::StatusCode::OK);
    let reset_json: serde_json::Value = reset.json().await.expect("reset json");
    assert_eq!(reset_json["cleared_count"], json!(1));
    assert_eq!(api.session(&a.id).await["reviewed_hashes"], json!([]));
}

#[tokio::test]
async fn refresh_cancels_running_analysis_and_bumps_revision() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = BlockingProvider::new();
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    let res = api
        .post(
            &format!("/api/r/{}/analysis/rerun", review.id),
            json!({"strategy": "digest-ai"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert!(
        wait_for_flag(&provider.started).await,
        "analysis never started"
    );

    append_fn(&fx.repo_root, "refreshed_marker");
    let before = review.revision.load(Ordering::SeqCst);
    let res = api
        .post(&format!("/api/r/{}/refresh", review.id), json!({}))
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let revision = res.json::<Value>().await.expect("json")["revision"]
        .as_u64()
        .expect("revision");
    assert!(revision > before, "{revision} <= {before}");
    assert_eq!(review.revision.load(Ordering::SeqCst), revision);
    let calls_at_refresh = provider.call_count();
    assert!(
        wait_for_flag(&provider.dropped).await,
        "analysis not cancelled"
    );

    provider.release();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let session = api.session(&review.id).await;
    assert!(ledger_has_line(&session, "refreshed_marker"));
    assert!(session["plan"].is_null());
    assert_eq!(session["analysis_state"], "idle");
    assert_eq!(provider.call_count(), calls_at_refresh);
}

#[tokio::test]
async fn refresh_with_strategy_none_recomputes_the_offline_plan() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    fs::write(fx.repo_root.join("src/new.rs"), "pub fn fresh() {}\n").expect("write new.rs");
    let res = api
        .post(&format!("/api/r/{}/refresh", review.id), json!({}))
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);

    let session = api.session(&review.id).await;
    let new_hunk = ledger_of(&session)
        .files
        .iter()
        .find(|f| f.rel_path == "src/new.rs")
        .expect("new.rs in ledger")
        .hunks[0]
        .id
        .0
        .clone();
    let chapters = session["plan"]["chapters"]
        .as_array()
        .expect("plan chapters");
    assert!(
        chapters.iter().any(|c| c["hunk_ids"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == new_hunk.as_str()))),
        "{session}"
    );
}

#[tokio::test]
async fn revision_endpoint_reports_the_current_revision() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let (api, _) = Api::serve(&state).await;
    let path = format!("/api/r/{}/revision", review.id);

    let before: Value = api.get(&path).await.json().await.expect("json");
    assert_eq!(
        before,
        json!({"revision": review.revision.load(Ordering::SeqCst)})
    );
    let res = api
        .post(&format!("/api/r/{}/refresh", review.id), json!({}))
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let refreshed: Value = res.json().await.expect("json");
    let after: Value = api.get(&path).await.json().await.expect("json");
    assert_eq!(after, refreshed);
    assert!(after["revision"].as_u64() > before["revision"].as_u64());
}

#[tokio::test]
async fn a_rebuilt_review_never_reuses_a_revision() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let (api, _) = Api::serve(&state).await;
    let res = api
        .post(&format!("/api/r/{}/refresh", review.id), json!({}))
        .await;
    let before = res.json::<Value>().await.expect("json")["revision"]
        .as_u64()
        .expect("revision");
    assert!(state.reviews.close(&review.id));

    let rebuilt = api.session(&review.id).await["revision"]
        .as_u64()
        .expect("revision");
    assert!(rebuilt > before, "{rebuilt} <= {before}");
}

#[tokio::test]
async fn closing_a_review_ends_its_analysis_stream() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = BlockingProvider::new();
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    let (api, _) = Api::serve(&state).await;
    spawn_analysis(review.clone(), false);
    assert!(
        wait_for_flag(&provider.started).await,
        "analysis never started"
    );
    let mut stream = api
        .get(&format!("/api/r/{}/analysis/stream", review.id))
        .await;
    assert_eq!(stream.status(), reqwest::StatusCode::OK);

    let res = api.delete(&format!("/api/r/{}", review.id)).await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let ended = tokio::time::timeout(Duration::from_secs(3), async {
        while let Ok(Some(_)) = stream.chunk().await {}
    })
    .await;
    assert!(ended.is_ok(), "stream still open after close");
}

#[tokio::test]
async fn evicted_review_is_rebuilt_on_visit() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let mut ids = Vec::new();
    for i in 0..6 {
        let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::None);
        sel.session_name = Some(format!("s{i}"));
        ids.push(open(&state, sel, None).await.id.clone());
    }
    let listed = |state: &AppState| {
        state
            .reviews
            .list()
            .iter()
            .map(|r| r.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(listed(&state).len(), 5);
    assert!(!listed(&state).contains(&ids[0]));
    let (api, _) = Api::serve(&state).await;

    let session = api.session(&ids[0]).await;
    assert_eq!(session["review_id"], ids[0].as_str());
    assert!(ledger_has_line(&session, "hello, {name}"));
    assert!(listed(&state).contains(&ids[0]));
}

#[tokio::test]
async fn rebuilt_review_with_changed_diff_makes_no_provider_call() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = counting_provider();
    let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::DigestAi);
    sel.provider = Some("mock-provider".to_string());
    let review = open(&state, sel, Some(provider.clone())).await;
    spawn_analysis(review.clone(), false)
        .await
        .expect("analysis");
    let calls = provider.call_count();
    assert!(calls > 0);
    assert!(state.reviews.close(&review.id));

    append_fn(&fx.repo_root, "changed_after_close");
    let (api, _) = Api::serve(&state).await;
    let session = api.session(&review.id).await;
    assert!(session["plan"].is_null(), "{session}");
    assert_eq!(session["analysis_state"], "idle");
    assert_eq!(provider.call_count(), calls);
}

#[tokio::test]
async fn rebuild_reports_missing_repository_and_spec_by_path() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let spec = fx.dir.path().join("spec.md");
    fs::write(&spec, "# Spec\n").expect("write spec");
    let mut with_spec = selection(&fx.repo_root, worktree(), StrategyKind::None);
    with_spec.spec_paths = vec![spec.clone()];
    let spec_review = open(&state, with_spec, None).await;
    let repo_review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    assert!(state.reviews.close(&spec_review.id));
    assert!(state.reviews.close(&repo_review.id));
    let (api, _) = Api::serve(&state).await;

    fs::remove_file(&spec).expect("remove spec");
    let res = api.get(&format!("/api/r/{}/session", spec_review.id)).await;
    assert_eq!(res.status(), reqwest::StatusCode::GONE);
    let error = res.json::<Value>().await.expect("json")["error"]
        .as_str()
        .expect("error")
        .to_string();
    assert!(error.contains("spec file not found"), "{error}");
    assert!(error.contains(&spec.display().to_string()), "{error}");

    fs::remove_dir_all(&fx.repo_root).expect("remove repo");
    let res = api.get(&format!("/api/r/{}/session", repo_review.id)).await;
    assert_eq!(res.status(), reqwest::StatusCode::GONE);
    let error = res.json::<Value>().await.expect("json")["error"]
        .as_str()
        .expect("error")
        .to_string();
    assert!(
        error.contains(&fx.repo_root.display().to_string()),
        "{error}"
    );
}

#[tokio::test]
async fn unknown_review_id_is_404() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let (api, _) = Api::serve(&state).await;
    let res = api.get("/api/r/rv-doesnotexist/session").await;
    assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn close_review_cancels_analysis_and_removes_it() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = BlockingProvider::new();
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    let (api, _) = Api::serve(&state).await;
    spawn_analysis(review.clone(), false);
    assert!(
        wait_for_flag(&provider.started).await,
        "analysis never started"
    );

    let res = api.delete(&format!("/api/r/{}", review.id)).await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert_eq!(
        res.json::<Value>().await.expect("json"),
        json!({"closed": true})
    );
    assert!(
        wait_for_flag(&provider.dropped).await,
        "analysis not cancelled"
    );
    assert!(state.reviews.list().is_empty());

    let res = api.delete(&format!("/api/r/{}", review.id)).await;
    assert_eq!(
        res.json::<Value>().await.expect("json"),
        json!({"closed": false})
    );
}

#[tokio::test]
async fn list_reviews_returns_open_reviews() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let a = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let b = open(
        &state,
        selection(
            &fx.repo_root,
            DiffScope::WorkingTree { staged_only: true },
            StrategyKind::None,
        ),
        None,
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    let mut items: Vec<Value> = api.get("/api/reviews").await.json().await.expect("json");
    items.sort_by_key(|item| item["id"].as_str().unwrap_or_default().to_string());
    let mut expected = vec![
        json!({"id": a.id, "title": "repo uncommitted", "revision": a.revision.load(Ordering::SeqCst), "analysis_state": "idle"}),
        json!({"id": b.id, "title": "repo staged", "revision": b.revision.load(Ordering::SeqCst), "analysis_state": "idle"}),
    ];
    expected.sort_by_key(|item| item["id"].as_str().unwrap_or_default().to_string());
    assert_eq!(items, expected);
}

fn launched_state(fx: &common::TestRepoFixture, id: &str) -> Arc<AppState> {
    Arc::new(AppState::new(
        id,
        fx.ledger.clone(),
        fx.repos.clone(),
        Vec::new(),
        None,
        fx.store.clone(),
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig::default(),
    ))
}

async fn auth_location(api: &Api, token: &str, next: Option<&str>) -> String {
    let mut query = vec![("token", token)];
    if let Some(next) = next {
        query.push(("next", next));
    }
    let url = reqwest::Url::parse_with_params(&format!("{}/auth", api.base), &query).expect("url");
    let res = api.client.get(url).send().await.expect("auth");
    assert_eq!(res.status(), reqwest::StatusCode::FOUND);
    res.headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .expect("location")
        .to_string()
}

#[tokio::test]
async fn auth_next_is_restricted_to_local_review_routes() {
    let fx = setup_fixture();
    let cases = [
        (Some("/r/rv-abc"), "/r/rv-abc"),
        (Some("//evil.example"), "/r/rv-launch"),
        (Some("https://evil.example"), "/r/rv-launch"),
        (Some("/r/../api/reviews"), "/r/rv-launch"),
        (Some("/r/a b"), "/r/rv-launch"),
        (None, "/r/rv-launch"),
    ];
    for (next, expected) in cases {
        let state = launched_state(&fx, "rv-launch");
        let token = state.launch_token.clone();
        let (api, _) = Api::serve(&state).await;
        assert_eq!(
            auth_location(&api, &token, next).await,
            expected,
            "{next:?}"
        );
    }

    for next in [Some("//evil.example"), None] {
        let empty = empty_state(&fx);
        let token = empty.launch_token.clone();
        let (api, _) = Api::serve(&empty).await;
        assert_eq!(auth_location(&api, &token, next).await, "/", "{next:?}");
    }
}

#[tokio::test]
async fn root_serves_the_start_screen() {
    let fx = setup_fixture();
    let state = launched_state(&fx, "rv-launch");
    let (api, _) = Api::serve(&state).await;

    let res = api
        .client
        .get(format!("{}/", api.base))
        .send()
        .await
        .expect("root");
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert!(res.headers().get(reqwest::header::LOCATION).is_none());
    let index = res.text().await.expect("html");
    assert!(index.contains("hunkweave"), "{index}");
    let res = api
        .client
        .get(format!("{}/r/rv-launch", api.base))
        .send()
        .await
        .expect("review page");
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert_eq!(res.text().await.expect("html"), index);

    // The handshake without `next` still lands on the launched review.
    let res = api
        .client
        .get(format!("{}/auth?token={}", api.base, state.launch_token))
        .send()
        .await
        .expect("auth");
    assert_eq!(res.status(), reqwest::StatusCode::FOUND);
    assert_eq!(
        res.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("/r/rv-launch")
    );
}

#[tokio::test]
async fn old_single_review_routes_are_gone() {
    let fx = setup_fixture();
    let state = launched_state(&fx, "rv-launch");
    let (api, _) = Api::serve(&state).await;
    let res = api.get("/api/session").await;
    assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND);
    let body: Value = res.json().await.expect("json body");
    assert_eq!(body["error"], "API endpoint not found");
}

#[tokio::test]
async fn opening_an_open_selection_refreshes_it_in_place() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = BlockingProvider::new();
    let sel = selection(&fx.repo_root, worktree(), StrategyKind::DigestAi);
    let first = open(&state, sel.clone(), Some(provider.clone())).await;
    spawn_analysis(first.clone(), false);
    assert!(
        wait_for_flag(&provider.started).await,
        "analysis never started"
    );

    append_fn(&fx.repo_root, "reopened_marker");
    let before = first.revision.load(Ordering::SeqCst);
    let again = open(&state, sel, Some(provider.clone())).await;
    assert!(Arc::ptr_eq(&first, &again));
    assert!(again.revision.load(Ordering::SeqCst) > before);
    assert!(
        again
            .data()
            .ledger
            .files
            .iter()
            .flat_map(|f| f.hunks.iter())
            .any(|h| h.lines.iter().any(|l| l.contains("reopened_marker")))
    );
    assert!(
        wait_for_flag(&provider.dropped).await,
        "analysis not cancelled"
    );
}

#[tokio::test]
async fn rerun_choices_survive_a_rebuild() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let (api, _) = Api::serve(&state).await;

    let res = api
        .post(
            &format!("/api/r/{}/analysis/rerun", review.id),
            json!({"strategy": "none", "model": "m2"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert!(state.reviews.close(&review.id));
    api.session(&review.id).await;

    let saved: ReviewSelection = serde_json::from_str(
        &state
            .store
            .load_review_selection(&review.id)
            .expect("load")
            .expect("saved selection"),
    )
    .expect("selection json");
    assert_eq!(saved.model.as_deref(), Some("m2"));
    let rebuilt = state.reviews.get(&review.id).expect("rebuilt");
    assert_eq!(
        rebuilt.active_model_name.read().await.as_deref(),
        Some("m2")
    );
}

fn last_opened(db: &Path, id: &str) -> i64 {
    let conn = rusqlite::Connection::open(db).expect("open db");
    conn.query_row(
        "SELECT last_opened_at FROM review_sessions WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .expect("last_opened_at")
}

#[tokio::test]
async fn rebuild_updates_last_opened() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    assert!(state.reviews.close(&review.id));
    rusqlite::Connection::open(&fx.db_path)
        .expect("open db")
        .execute(
            "UPDATE review_sessions SET last_opened_at = 0 WHERE id = ?1",
            [&review.id],
        )
        .expect("age row");
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let (api, _) = Api::serve(&state).await;
    api.session(&review.id).await;
    assert!(last_opened(&fx.db_path, &review.id) >= before);
}

#[tokio::test]
async fn note_update_is_scoped_without_writing() {
    let fx = setup_fixture();
    let conn = rusqlite::Connection::open(&fx.db_path).expect("open db");
    conn.execute_batch(
        "CREATE TABLE note_writes (id TEXT);
         CREATE TRIGGER record_note_writes AFTER UPDATE ON review_notes
         BEGIN INSERT INTO note_writes VALUES (NEW.id); END;",
    )
    .expect("install trigger");
    let writes = || -> i64 {
        conn.query_row("SELECT COUNT(*) FROM note_writes", [], |row| row.get(0))
            .expect("count writes")
    };
    let draft = |body: &str| hunkweave_core::types::ReviewNoteDraft {
        chapter_id: None,
        hunk_id: None,
        content_hash: None,
        repo_id: None,
        file_path: None,
        line_start: None,
        line_end: None,
        body: body.to_string(),
        severity: None,
    };
    let foreign = fx
        .store
        .create_note("elsewhere", &fx.ledger.repos[0].stream_key, &draft("foreign"))
        .expect("foreign note");
    let state = empty_state(&fx);
    let review = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::None),
        None,
    )
    .await;
    let own = fx
        .store
        .create_note(&review.id, &fx.ledger.repos[0].stream_key, &draft("own"))
        .expect("own note");
    let (api, _) = Api::serve(&state).await;

    let res = api
        .patch(
            &format!("/api/r/{}/notes/{}", review.id, foreign.id),
            json!({"body": "hijacked"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(writes(), 0);
    let stored = fx.store.get_note(&foreign.id).expect("get").expect("note");
    assert_eq!(stored.body, "foreign");

    let res = api
        .patch(
            &format!("/api/r/{}/notes/{}", review.id, own.id),
            json!({"body": "edited"}),
        )
        .await;
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    assert_eq!(writes(), 1);
}

#[tokio::test]
async fn marking_running_keeps_a_looked_up_review_from_eviction() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let registry = ReviewRegistry::new(1);
    let make = |name: &str| {
        let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::None);
        sel.session_name = Some(name.to_string());
        build_review(&state, sel, None)
    };
    let ids = |r: &ReviewRegistry| r.list().iter().map(|x| x.id.clone()).collect::<Vec<_>>();

    // Not marked: the looked-up review is evicted by the next insert.
    let a = registry.insert(make("a"));
    registry.insert(make("b"));
    assert!(!ids(&registry).contains(&a.id));

    // Marked under the registry lock: the next insert cannot evict it.
    let c = registry.insert(make("c"));
    let looked_up = registry.get(&c.id).expect("c");
    assert!(registry.mark_running(&looked_up));
    registry.insert(make("d"));
    assert!(ids(&registry).contains(&c.id));

    // Evicted between lookup and start: marking holds it again.
    let e_reg = ReviewRegistry::new(1);
    let e = e_reg.insert(make("e"));
    e_reg.insert(make("f"));
    assert!(e_reg.mark_running(&e));
    assert!(ids(&e_reg).contains(&e.id));

    // A different review under the same id is never displaced.
    let g_reg = ReviewRegistry::new(2);
    let stale = g_reg.insert(make("g"));
    g_reg.insert(make("g"));
    assert!(!g_reg.mark_running(&stale));
    assert!(!stale.analysis_running.load(Ordering::SeqCst));
}

#[tokio::test]
async fn reopening_with_changed_options_applies_them_and_saves_them() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let sel = selection(&fx.repo_root, worktree(), StrategyKind::None);
    let first = open(&state, sel.clone(), None).await;
    assert_eq!(*first.strategy.read().await, StrategyKind::None);

    let mut changed = sel.clone();
    changed.strategy = StrategyKind::DigestAi.to_string();
    changed.provider = Some("mock-provider".to_string());
    changed.model = Some("m3".to_string());
    let data = collect_review_data(&changed, &state.base_config).expect("collect");
    let mut config = state.base_config.clone();
    config.default_model = Some("m3".to_string());
    let provider: Arc<dyn AiProvider> = counting_provider();
    let again = state
        .open_review(Review::new(
            changed.review_id(),
            changed.title(),
            changed.clone(),
            data,
            state.store.clone(),
            Some(state.pooled(provider)),
            StrategyKind::DigestAi,
            config,
        ))
        .await
        .expect("reopen");

    assert!(Arc::ptr_eq(&first, &again));
    assert_eq!(*again.strategy.read().await, StrategyKind::DigestAi);
    assert_eq!(again.active_model_name.read().await.as_deref(), Some("m3"));
    assert_eq!(*again.active_provider_name.read().await, "mock-provider");
    assert!(again.provider.read().await.is_some());
    assert_eq!(again.selection(), changed);
    let saved: ReviewSelection = serde_json::from_str(
        &state
            .store
            .load_review_selection(&again.id)
            .expect("load")
            .expect("saved"),
    )
    .expect("selection json");
    assert_eq!(saved, changed);
}

#[tokio::test]
async fn start_analysis_holds_an_evicted_review_and_its_result_is_visible() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = counting_provider();
    let looked_up = open(
        &state,
        selection(&fx.repo_root, worktree(), StrategyKind::DigestAi),
        Some(provider.clone()),
    )
    .await;
    for i in 0..5 {
        let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::None);
        sel.session_name = Some(format!("evict{i}"));
        open(&state, sel, None).await;
    }
    assert!(
        state.reviews.get(&looked_up.id).is_none(),
        "should be evicted"
    );

    state
        .start_analysis(looked_up.clone(), false)
        .expect("start")
        .await
        .expect("analysis task");
    let held = state.reviews.get(&looked_up.id).expect("still registered");
    assert!(Arc::ptr_eq(&held, &looked_up));
    assert!(provider.call_count() > 0);

    let (api, _) = Api::serve(&state).await;
    let session = api.session(&looked_up.id).await;
    assert_eq!(session["analysis_state"], "complete");
    assert_eq!(session["plan"]["overview"], "Mock plan");
}

#[tokio::test]
async fn registry_shrinks_back_to_its_limit_after_analyses_finish() {
    let fx = setup_fixture();
    let state = empty_state(&fx);
    let provider = BlockingProvider::new();
    let mut handles = Vec::new();
    for i in 0..5 {
        let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::DigestAi);
        sel.session_name = Some(format!("busy{i}"));
        let review = open(&state, sel, Some(provider.clone())).await;
        handles.push(state.start_analysis(review, false).expect("start"));
    }
    for i in 0..2 {
        let mut sel = selection(&fx.repo_root, worktree(), StrategyKind::None);
        sel.session_name = Some(format!("idle{i}"));
        open(&state, sel, None).await;
    }
    assert_eq!(state.reviews.list().len(), 6);

    provider.release();
    for handle in handles {
        handle.await.expect("analysis task");
    }
    assert_eq!(state.reviews.list().len(), 5);
}
