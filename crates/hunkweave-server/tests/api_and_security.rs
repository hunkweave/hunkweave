mod common;

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::response::IntoResponse as _;
use common::{
    DelayedMockProvider, HangingProvider, MockServerAiProvider, TestRepoFixture, git,
    raw_http_request, setup_fixture, wait_for_flag,
};
use hunkweave_ai::analyzer::{AnalysisProgress, StrategyKind};
use hunkweave_ai::provider::AiProvider;
use hunkweave_core::config::{Config, IgnoreMatcher};
use hunkweave_core::git::{DiffScope, RepoInput, collect_repo_diff};
use hunkweave_core::ledger::build_hunk_ledger;
use hunkweave_core::store::StateStore;
use hunkweave_core::types::{ExplainMode, ExplainPayload, ReviewPlan};
use hunkweave_server::routes::ApiError;
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};
use reqwest::redirect::Policy;
use serde_json::{Value, json};
use tempfile::TempDir;

#[tokio::test]
async fn test_auth_and_csrf_guards() {
    let sid = "sess-auth-test";
    let fx = setup_fixture();
    let provider: Arc<dyn AiProvider> = Arc::new(MockServerAiProvider::new(
        json!({
            "overview": "Mock plan",
            "chapters": [{
                "id": "ch-1",
                "order": 1,
                "title": "Greeting Update",
                "risk": "low",
                "kind": "feature",
                "summary": "Updates greet",
                "hunk_ids": [fx.handwritten_hunk_id.clone()]
            }]
        }),
        json!({ "format": "example", "markdown": "ok" }),
    ));

    let state = Arc::new(AppState::new(
        "sess-auth-test",
        fx.ledger.clone(),
        fx.repos.clone(),
        vec![("spec.md".to_string(), "# Spec".to_string())],
        None,
        fx.store.clone(),
        Some(provider),
        StrategyKind::DigestAi,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));

    let launch_token = state.launch_token.clone();
    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
    assert_eq!(
        addr.ip(),
        std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
    );

    // Seed a "changed" note on this review whose content_hash is not in the current ledger to test changed_notes.
    let stream_key = fx.ledger.repos[0].stream_key.clone();
    fx.store
        .create_note(
            sid,
            &stream_key,
            &hunkweave_core::types::ReviewNoteDraft {
                chapter_id: None,
                hunk_id: None,
                content_hash: Some("stale-hash-missing".to_string()),
                repo_id: Some("repo".to_string()),
                file_path: Some("src/lib.rs".to_string()),
                line_start: Some(1),
                line_end: Some(2),
                body: "Old note from prior commit".to_string(),
                severity: Some("info".to_string()),
            },
        )
        .expect("seed changed note");

    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("client");
    let base = format!("http://{addr}");

    // 1. GET /api/session without cookie or Bearer -> 401 Unauthorized.
    let res = client
        .get(format!("{base}/api/r/{sid}/session"))
        .send()
        .await
        .expect("unauth request");
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. GET /auth?token=<wrong> -> 401 Unauthorized.
    let res = client
        .get(format!("{base}/auth?token=wrong-token-value"))
        .send()
        .await
        .expect("wrong token");
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. GET /auth?token=<launch_token> -> 302 -> / with HttpOnly; SameSite=Strict; Path=/.
    let res = client
        .get(format!("{base}/auth?token={launch_token}"))
        .send()
        .await
        .expect("valid auth");
    assert_eq!(res.status(), reqwest::StatusCode::FOUND);
    assert_eq!(
        res.headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("/r/sess-auth-test")
    );
    let set_cookie = res
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie header")
        .to_string();
    assert!(
        set_cookie.starts_with(&format!("hunkweave_session_{}=", addr.port())),
        "{set_cookie}"
    );
    assert!(set_cookie.contains("HttpOnly"), "{set_cookie}");
    assert!(set_cookie.contains("SameSite=Strict"), "{set_cookie}");
    assert!(set_cookie.contains("Path=/"), "{set_cookie}");

    let cookie_pair = set_cookie.split(';').next().expect("cookie kv").to_string();

    // 4. Using cookie, GET /api/session -> 200 OK with ledger, reviewed_hashes, notes, changed_notes.
    let res = client
        .get(format!("{base}/api/r/{sid}/session"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .send()
        .await
        .expect("session with cookie");
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let session_json: Value = res.json().await.expect("session json");
    assert_eq!(session_json["session_id"], "sess-auth-test");
    assert_eq!(session_json["active_strategy"], "digest-ai");
    assert_eq!(session_json["active_provider"], "mock-provider");
    assert!(session_json["ledger"]["files"].as_array().is_some());
    assert!(session_json["reviewed_hashes"].is_array());
    assert!(session_json["notes"].is_array());
    assert_eq!(
        session_json["changed_notes"].as_array().map(Vec::len),
        Some(1)
    );

    // Also verify single-use /auth and separate Bearer api_token authentication.
    let reuse_auth = client
        .get(format!("{base}/auth?token={launch_token}"))
        .send()
        .await
        .expect("reused launch token");
    assert_eq!(reuse_auth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let api_as_launch = client
        .get(format!("{base}/auth?token={api_token}"))
        .send()
        .await
        .expect("api token at /auth");
    assert_eq!(api_as_launch.status(), reqwest::StatusCode::UNAUTHORIZED);

    let launch_as_bearer = client
        .get(format!("{base}/api/r/{sid}/session"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {launch_token}"),
        )
        .send()
        .await
        .expect("launch token as bearer");
    assert_eq!(launch_as_bearer.status(), reqwest::StatusCode::UNAUTHORIZED);

    for _ in 0..2 {
        let res = client
            .get(format!("{base}/api/r/{sid}/session"))
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {api_token}"),
            )
            .send()
            .await
            .expect("session with bearer");
        assert_eq!(res.status(), reqwest::StatusCode::OK);
    }

    // 5a. Forged Host: evil.attacker.com and mismatched loopback port -> 403 Forbidden.
    let forged_host_resp = raw_http_request(
        addr,
        "GET /api/session HTTP/1.1\r\nHost: evil.attacker.com\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        forged_host_resp.starts_with("HTTP/1.1 403 "),
        "expected 403 for forged Host, got:\n{forged_host_resp}"
    );

    let mismatched_port = addr.port().wrapping_add(1).max(1);
    let wrong_port_resp = raw_http_request(
        addr,
        &format!(
            "GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:{mismatched_port}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert!(
        wrong_port_resp.starts_with("HTTP/1.1 403 "),
        "expected 403 for wrong Host port, got:\n{wrong_port_resp}"
    );

    // Unknown /api/* route returns 404 JSON (not SPA index.html).
    let api_miss = client
        .get(format!("{base}/api/does-not-exist"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .send()
        .await
        .expect("api miss");
    assert_eq!(api_miss.status(), reqwest::StatusCode::NOT_FOUND);

    // 5b. POST /api/notes with Origin: https://evil.com -> 403 Forbidden.
    let res = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(reqwest::header::ORIGIN, "https://evil.com")
        .json(&json!({ "body": "csrf attempt" }))
        .send()
        .await
        .expect("forged origin");
    assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);

    // 5c. POST /api/notes with Origin: null (sandboxed iframe) -> 403 Forbidden.
    let res = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(reqwest::header::ORIGIN, "null")
        .json(&json!({ "body": "sandboxed iframe csrf" }))
        .send()
        .await
        .expect("null origin");
    assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);

    // 5d. POST /api/notes without Origin, with Referer: https://evil.com/x -> 403 Forbidden.
    let res = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(reqwest::header::REFERER, "https://evil.com/x")
        .json(&json!({ "body": "referer csrf" }))
        .send()
        .await
        .expect("forged referer");
    assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);

    // Embedded SPA asset serving & client-route fallback.
    // `/` is the start screen, served from the SPA shell.
    let root_res = client.get(format!("{base}/")).send().await.expect("root");
    assert_eq!(root_res.status(), reqwest::StatusCode::OK);
    assert!(
        root_res
            .text()
            .await
            .expect("root text")
            .contains("hunkweave")
    );
    let index_res = client
        .get(format!("{base}/r/{sid}"))
        .send()
        .await
        .expect("index");
    assert_eq!(index_res.status(), reqwest::StatusCode::OK);
    let index_html = index_res.text().await.expect("index text");
    assert!(index_html.contains("hunkweave"), "{index_html}");

    let spa_fallback = client
        .get(format!("{base}/chapters/ch-1"))
        .send()
        .await
        .expect("spa fallback");
    assert_eq!(spa_fallback.status(), reqwest::StatusCode::OK);
    let fallback_html = spa_fallback.text().await.expect("fallback text");
    assert!(fallback_html.contains("hunkweave"));

    handle.abort();
}

#[tokio::test]
async fn test_full_api_lifecycle() {
    let sid = "sess-lifecycle";
    let fx = setup_fixture();
    let mock_provider = Arc::new(MockServerAiProvider::new(
        json!({
            "overview": "Adds name parameter to greet.",
            "chapters": [{
                "id": "ch-greet",
                "order": 1,
                "title": "Greeting API",
                "risk": "low",
                "kind": "feature",
                "summary": "Updates greet signature",
                "hunk_ids": [fx.handwritten_hunk_id.clone()]
            }]
        }),
        json!({
            "format": "interactive_html",
            "markdown": "Worked example markdown",
            "html": "<div>Safe widget</div><script>alert('xss')</script><iframe src=\"https://evil.com\"></iframe>"
        }),
    ));
    let provider: Arc<dyn AiProvider> = mock_provider.clone();

    let state = Arc::new(AppState::new(
        "sess-lifecycle",
        fx.ledger.clone(),
        fx.repos.clone(),
        vec![("design.md".to_string(), "Requirement 1".to_string())],
        None,
        fx.store.clone(),
        Some(provider),
        StrategyKind::DigestAi,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));

    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    let auth_header = format!("Bearer {api_token}");
    hunkweave_server::spawn_analysis(state.launch_review().unwrap(), false);

    // 1. SSE analysis stream emits events and completes with ReviewPlan.
    let sse_resp = client
        .get(format!("{base}/api/r/{sid}/analysis/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("sse stream");
    assert_eq!(sse_resp.status(), reqwest::StatusCode::OK);
    let sse_body = sse_resp.text().await.expect("sse body");
    let mut events = Vec::new();
    for line in sse_body.lines() {
        if let Some(data) = line.strip_prefix("data:") {
            let parsed: AnalysisProgress =
                serde_json::from_str(data.trim()).expect("parse SSE AnalysisProgress JSON");
            events.push(parsed);
        }
    }
    assert!(
        events
            .iter()
            .any(|ev| matches!(ev, AnalysisProgress::Complete { .. })),
        "expected Complete event in SSE stream, got: {sse_body}"
    );
    let completed_plan: ReviewPlan = events
        .iter()
        .find_map(|ev| match ev {
            AnalysisProgress::Complete { plan, .. } => Some(plan.clone()),
            _ => None,
        })
        .expect("Complete plan");
    assert_eq!(completed_plan.chapters.len(), 3);
    let chapter_id = completed_plan
        .chapters
        .iter()
        .find(|c| c.id == "ch-greet")
        .expect("ch-greet chapter")
        .id
        .clone();

    // 2. PUT /api/hunks/{content_hash}/status + POST /api/chapters/{id}/reviewed.
    let res = client
        .put(format!(
            "{base}/api/r/{sid}/hunks/{}/status",
            fx.handwritten_hash
        ))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "reviewed": true }))
        .send()
        .await
        .expect("put hunk status");
    assert_eq!(res.status(), reqwest::StatusCode::OK);

    let sess: Value = client
        .get(format!("{base}/api/r/{sid}/session"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("get session")
        .json()
        .await
        .expect("session json");
    assert_eq!(
        sess["reviewed_hashes"],
        json!([fx.handwritten_hash.clone()])
    );

    let res = client
        .post(format!("{base}/api/r/{sid}/chapters/{chapter_id}/reviewed"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "reviewed": false }))
        .send()
        .await
        .expect("post chapter reviewed");
    assert_eq!(res.status(), reqwest::StatusCode::OK);

    let res = client
        .post(format!("{base}/api/r/{sid}/chapters/{chapter_id}/reviewed"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "reviewed": true }))
        .send()
        .await
        .expect("post chapter reviewed true");
    assert_eq!(res.status(), reqwest::StatusCode::OK);

    // 3. Notes CRUD: POST /api/notes, PATCH /api/notes/{id}, DELETE /api/notes/{id}, resolve-all.
    let created_note: Value = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({
            "chapter_id": chapter_id,
            "hunk_id": fx.handwritten_hunk_id,
            "content_hash": fx.handwritten_hash,
            "repo_id": "repo",
            "file_path": "src/lib.rs",
            "line_start": 1,
            "line_end": 3,
            "body": "Validate empty name input",
            "severity": "warn"
        }))
        .send()
        .await
        .expect("create note")
        .json()
        .await
        .expect("note json");
    let note_id = created_note["id"].as_str().expect("note id").to_string();

    let patched: Value = client
        .patch(format!("{base}/api/r/{sid}/notes/{note_id}"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "body": "Reject empty name input" }))
        .send()
        .await
        .expect("patch note")
        .json()
        .await
        .expect("patched json");
    assert_eq!(patched["body"], "Reject empty name input");

    // 4. POST /api/export/agent-prompt + POST /api/export/markdown.
    let prompt_resp: Value = client
        .post(format!("{base}/api/r/{sid}/export/agent-prompt"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "note_ids": [note_id] }))
        .send()
        .await
        .expect("export prompt")
        .json()
        .await
        .expect("prompt json");
    let prompt = prompt_resp["prompt"].as_str().expect("prompt string");
    assert!(prompt.contains("Reject empty name input"), "{prompt}");
    assert!(prompt.contains("design.md"), "{prompt}");

    let md_resp: Value = client
        .post(format!("{base}/api/r/{sid}/export/markdown"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("export markdown")
        .json()
        .await
        .expect("markdown json");
    let markdown = md_resp["markdown"].as_str().expect("markdown string");
    assert!(markdown.contains("Hunkweave Review Summary"), "{markdown}");

    // Delete note and verify resolve-all works.
    let del_res = client
        .delete(format!("{base}/api/r/{sid}/notes/{note_id}"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("delete note");
    assert!(del_res.status().is_success());

    let resolve_res = client
        .post(format!("{base}/api/r/{sid}/notes/resolve-all"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("resolve all");
    assert_eq!(resolve_res.status(), reqwest::StatusCode::OK);

    // 5. GET /api/file-context (line context + folded BulkData full_diff).
    let ctx_resp: Value = client
        .get(format!(
            "{base}/api/r/{sid}/file-context?repo_id=repo&path=src/lib.rs&side=head&start_line=1&end_line=3"
        ))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("file context")
        .json()
        .await
        .expect("ctx json");
    let lines = ctx_resp["lines"].as_array().expect("lines array");
    assert!(!lines.is_empty());
    assert!(
        lines[0].as_str().unwrap_or("").contains("pub fn greet"),
        "{ctx_resp}"
    );

    let bulk_resp: Value = client
        .get(format!(
            "{base}/api/r/{sid}/file-context?repo_id=repo&path={}&full_diff=true",
            fx.bulk_rel_path
        ))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("bulk full diff")
        .json()
        .await
        .expect("bulk json");
    let diff_lines = bulk_resp["diff_lines"]
        .as_array()
        .expect("diff_lines array");
    assert!(diff_lines.len() >= 40, "expected full folded diff lines");

    // 6. POST /api/explain invokes provider, sanitizes HTML, caches on 2nd call.
    let explain_req = json!({
        "repo_id": "repo",
        "file_path": "src/lib.rs",
        "content_hash": fx.handwritten_hash,
        "start_line": 1,
        "end_line": 3,
        "selected_text": "pub fn greet(name: &str) -> String",
        "mode": ExplainMode::InteractiveHtml
    });

    let first_explain: ExplainPayload = client
        .post(format!("{base}/api/r/{sid}/explain"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&explain_req)
        .send()
        .await
        .expect("explain 1")
        .json()
        .await
        .expect("explain 1 json");
    assert!(!first_explain.cached);
    let html = first_explain
        .sanitized_html
        .as_deref()
        .expect("sanitized_html");
    assert!(!html.contains("<iframe"), "{html}");
    assert!(html.contains("Content-Security-Policy"), "{html}");
    let widget_url = first_explain
        .widget_url
        .as_deref()
        .expect("widget_url populated");
    assert!(
        widget_url.starts_with(&format!("/api/r/{sid}/explain/widget/")),
        "{widget_url}"
    );
    assert_eq!(mock_provider.explain_call_count(), 1);

    // Widget endpoint enforces auth and serves sanitized HTML under EXPLAIN_WIDGET_CSP.
    let unauth_widget = client
        .get(format!("{base}{widget_url}"))
        .send()
        .await
        .expect("unauth widget");
    assert_eq!(unauth_widget.status(), reqwest::StatusCode::UNAUTHORIZED);

    let widget_resp = client
        .get(format!("{base}{widget_url}"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("widget get");
    assert_eq!(widget_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        widget_resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        widget_resp
            .headers()
            .get(reqwest::header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok()),
        Some(hunkweave_server::EXPLAIN_WIDGET_CSP)
    );
    assert_eq!(
        widget_resp
            .headers()
            .get(reqwest::header::X_FRAME_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("SAMEORIGIN")
    );
    assert_eq!(
        widget_resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let widget_body = widget_resp.text().await.expect("widget html");
    assert_eq!(widget_body, html);

    let missing_widget = client
        .get(format!("{base}/api/r/{sid}/explain/widget/does-not-exist"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("missing widget");
    assert_eq!(missing_widget.status(), reqwest::StatusCode::NOT_FOUND);

    let second_explain: ExplainPayload = client
        .post(format!("{base}/api/r/{sid}/explain"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&explain_req)
        .send()
        .await
        .expect("explain 2")
        .json()
        .await
        .expect("explain 2 json");
    assert!(second_explain.cached);
    assert_eq!(mock_provider.explain_call_count(), 1);

    // Sensitive file explain is refused with 403 Forbidden and never calls AI provider.
    let sensitive_explain = client
        .post(format!("{base}/api/r/{sid}/explain"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({
            "repo_id": "repo",
            "file_path": ".env",
            "start_line": 1,
            "end_line": 1,
            "selected_text": "SECRET=updated",
            "mode": ExplainMode::Example
        }))
        .send()
        .await
        .expect("sensitive explain");
    assert_eq!(sensitive_explain.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(mock_provider.explain_call_count(), 1);

    // Invalid runtime model ID on /explain is rejected with 400 Bad Request before invoking provider.
    let bad_model_explain = client
        .post(format!("{base}/api/r/{sid}/explain"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({
            "repo_id": "repo",
            "file_path": "src/lib.rs",
            "start_line": 1,
            "end_line": 2,
            "selected_text": "pub fn greet() {}",
            "mode": ExplainMode::Example,
            "model": "--evil-flag"
        }))
        .send()
        .await
        .expect("bad model explain");
    assert_eq!(bad_model_explain.status(), reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(mock_provider.explain_call_count(), 1);

    // POST /api/r/{sid}/explain/stream emits progress events and final ExplainPayload result.
    let stream_explain_resp = client
        .post(format!("{base}/api/r/{sid}/explain/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({
            "repo_id": "repo",
            "file_path": "src/lib.rs",
            "start_line": 1,
            "end_line": 2,
            "selected_text": "pub fn greet() {}",
            "mode": ExplainMode::InteractiveHtml,
            "refresh": true
        }))
        .send()
        .await
        .expect("explain stream");
    assert_eq!(stream_explain_resp.status(), reqwest::StatusCode::OK);
    let stream_body = stream_explain_resp
        .text()
        .await
        .expect("explain stream body");
    assert!(stream_body.contains("event: progress"), "{stream_body}");
    assert!(
        stream_body.contains("Thinking through selection"),
        "{stream_body}"
    );
    assert!(stream_body.contains("event: result"), "{stream_body}");
    assert!(stream_body.contains("widget_url"), "{stream_body}");
    assert_eq!(mock_provider.explain_call_count(), 2);

    // POST /api/r/{sid}/file-summary returns summary + caches, and refuses sensitive files.
    let summary_1: Value = client
        .post(format!("{base}/api/r/{sid}/file-summary"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "repo_id": "repo", "file_path": "src/lib.rs" }))
        .send()
        .await
        .expect("file summary 1")
        .json()
        .await
        .expect("file summary 1 json");
    assert_eq!(
        summary_1["summary"],
        "Mock context summary for changed file."
    );
    assert_eq!(summary_1["cached"], false);

    let summary_2: Value = client
        .post(format!("{base}/api/r/{sid}/file-summary"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "repo_id": "repo", "file_path": "src/lib.rs" }))
        .send()
        .await
        .expect("file summary 2")
        .json()
        .await
        .expect("file summary 2 json");
    assert_eq!(summary_2["cached"], true);

    let sensitive_summary = client
        .post(format!("{base}/api/r/{sid}/file-summary"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "repo_id": "repo", "file_path": ".env" }))
        .send()
        .await
        .expect("sensitive summary");
    assert_eq!(sensitive_summary.status(), reqwest::StatusCode::FORBIDDEN);

    // POST /api/r/{sid}/file-summary/stream emits progress, live deltas, result with usage, and caches.
    let summary_stream_resp = client
        .post(format!("{base}/api/r/{sid}/file-summary/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "repo_id": "repo", "file_path": "src/lib.rs", "refresh": true }))
        .send()
        .await
        .expect("file summary stream");
    assert_eq!(summary_stream_resp.status(), reqwest::StatusCode::OK);
    let summary_stream_body = summary_stream_resp
        .text()
        .await
        .expect("file summary stream body");
    assert!(
        summary_stream_body.contains("event: progress"),
        "{summary_stream_body}"
    );
    assert!(
        summary_stream_body.contains("event: delta"),
        "{summary_stream_body}"
    );
    assert!(
        summary_stream_body.contains("Streamed "),
        "{summary_stream_body}"
    );
    assert!(
        summary_stream_body.contains("event: result"),
        "{summary_stream_body}"
    );
    assert!(
        summary_stream_body.contains("\"input_tokens\":120"),
        "{summary_stream_body}"
    );

    // POST /api/r/{sid}/explain/chat/stream emits progress, live deltas, session_id, and token usage result.
    let chat_stream_resp = client
        .post(format!("{base}/api/r/{sid}/explain/chat/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({
            "repo_id": "repo",
            "file_path": "src/lib.rs",
            "start_line": 1,
            "end_line": 2,
            "selected_text": "pub fn greet() {}",
            "messages": [{ "role": "user", "content": "What does greet do?" }]
        }))
        .send()
        .await
        .expect("chat stream");
    assert_eq!(chat_stream_resp.status(), reqwest::StatusCode::OK);
    let chat_body = chat_stream_resp.text().await.expect("chat stream body");
    assert!(chat_body.contains("event: progress"), "{chat_body}");
    assert!(chat_body.contains("event: delta"), "{chat_body}");
    assert!(chat_body.contains("Streamed "), "{chat_body}");
    assert!(chat_body.contains("event: result"), "{chat_body}");
    assert!(
        chat_body.contains("\"session_id\":\"mock-cli-sess-1\""),
        "{chat_body}"
    );
    assert!(chat_body.contains("\"input_tokens\":120"), "{chat_body}");
    assert!(chat_body.contains("\"output_tokens\":45"), "{chat_body}");

    // 7. POST /api/analysis/rerun with strategy "none", followed by SSE replay.
    let rerun_resp: Value = client
        .post(format!("{base}/api/r/{sid}/analysis/rerun"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "strategy": "none", "refresh": true }))
        .send()
        .await
        .expect("rerun")
        .json()
        .await
        .expect("rerun json");
    assert_eq!(rerun_resp["strategy"], "none");
    assert_eq!(rerun_resp["plan"]["strategy"], "none");

    let replay_sse = client
        .get(format!("{base}/api/r/{sid}/analysis/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("replay sse");
    assert_eq!(replay_sse.status(), reqwest::StatusCode::OK);
    let replay_body = replay_sse.text().await.expect("replay sse body");
    assert!(
        replay_body.contains("\"strategy\":\"none\""),
        "{replay_body}"
    );

    handle.abort();
}

#[tokio::test]
async fn test_dev_web_url_origin_and_redirect() {
    let sid = "sess-dev-url";
    let fx = setup_fixture();
    let state = Arc::new(AppState::new(
        "sess-dev-url",
        fx.ledger,
        fx.repos,
        Vec::new(),
        None,
        fx.store,
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: Some("http://localhost:5173".to_string()),
        },
    ));

    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("client");

    // Static requests redirect to dev_web_url when configured.
    let root_resp = client
        .get(format!("{base}/chapters/ch-1"))
        .send()
        .await
        .expect("dev redirect");
    assert_eq!(root_resp.status(), reqwest::StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        root_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok()),
        Some("http://localhost:5173/chapters/ch-1")
    );

    // Configured dev_web_url origin is allowed for state-changing requests.
    let ok_origin = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {api_token}"),
        )
        .header(reqwest::header::ORIGIN, "http://localhost:5173")
        .json(&json!({ "body": "dev origin allowed" }))
        .send()
        .await
        .expect("dev origin post");
    assert_eq!(ok_origin.status(), reqwest::StatusCode::CREATED);

    // Unconfigured port on localhost is still rejected.
    let bad_origin = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {api_token}"),
        )
        .header(reqwest::header::ORIGIN, "http://localhost:9999")
        .json(&json!({ "body": "wrong local port" }))
        .send()
        .await
        .expect("bad origin post");
    assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

    handle.abort();
}

#[tokio::test]
async fn test_host_portless_and_cookie_csrf_enforcement() {
    let sid = "sess-csrf-strict";
    let fx = setup_fixture();
    let state = Arc::new(AppState::new(
        "sess-csrf-strict",
        fx.ledger,
        fx.repos,
        Vec::new(),
        None,
        fx.store,
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));

    let launch_token = state.launch_token.clone();
    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    assert_ne!(addr.port(), 80);
    let base = format!("http://{addr}");
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("client");

    // Authenticate to obtain cookie.
    let auth_resp = client
        .get(format!("{base}/auth?token={launch_token}"))
        .send()
        .await
        .expect("auth");
    assert_eq!(auth_resp.status(), reqwest::StatusCode::FOUND);
    let cookie_pair = auth_resp
        .headers()
        .get(reqwest::header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("set-cookie")
        .split(';')
        .next()
        .expect("cookie kv")
        .to_string();

    // 1. Portless Host: localhost or Host: 127.0.0.1 rejected when bound_port != 80.
    for portless_host in ["localhost", "127.0.0.1"] {
        let resp = raw_http_request(
            addr,
            &format!(
                "GET /api/session HTTP/1.1\r\nHost: {portless_host}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(
            resp.starts_with("HTTP/1.1 403 "),
            "expected 403 for portless Host '{portless_host}', got:\n{resp}"
        );
    }

    // 2. Multiple/conflicting Host headers rejected with 403.
    let multi_host = raw_http_request(
        addr,
        &format!(
            "GET /api/session HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nHost: evil.attacker.com\r\nConnection: close\r\n\r\n",
            addr.port()
        ),
    )
    .await;
    assert!(
        multi_host.starts_with("HTTP/1.1 403 "),
        "expected 403 for multiple Host headers, got:\n{multi_host}"
    );

    // 3. Cookie-authenticated POST without Origin or Referer -> 403 Forbidden.
    let no_origin_cookie = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .json(&json!({ "body": "cookie without origin" }))
        .send()
        .await
        .expect("cookie post without origin");
    assert_eq!(no_origin_cookie.status(), reqwest::StatusCode::FORBIDDEN);

    // 4. Cookie-authenticated POST WITH matching Origin -> 201 Created.
    let matching_origin_cookie = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(reqwest::header::COOKIE, &cookie_pair)
        .header(
            reqwest::header::ORIGIN,
            format!("http://127.0.0.1:{}", addr.port()),
        )
        .json(&json!({ "body": "cookie with matching origin" }))
        .send()
        .await
        .expect("cookie post with origin");
    assert_eq!(
        matching_origin_cookie.status(),
        reqwest::StatusCode::CREATED
    );

    // 5. Bearer-authenticated POST without Origin or Referer -> 201 Created.
    let bearer_no_origin = client
        .post(format!("{base}/api/r/{sid}/notes"))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {api_token}"),
        )
        .json(&json!({ "body": "bearer without origin" }))
        .send()
        .await
        .expect("bearer post without origin");
    assert_eq!(bearer_no_origin.status(), reqwest::StatusCode::CREATED);

    handle.abort();
}

#[tokio::test]
async fn test_rerun_sse_and_export_synchronization() {
    let sid = "sess-rerun-sync";
    let fx = setup_fixture();
    let provider: Arc<dyn AiProvider> = Arc::new(DelayedMockProvider {
        hunk_id: fx.handwritten_hunk_id.clone(),
        delay: std::time::Duration::from_millis(60),
    });

    // Seed an initial deterministic "none" plan on startup.
    let initial_input = hunkweave_ai::analyzer::AnalysisInput {
        ledger: fx.ledger.clone(),
        digests: hunkweave_core::ledger::build_ai_input_digests(&fx.ledger),
        commit_subjects: Vec::new(),
        spec_texts: Vec::new(),
        repos: fx.repos.clone(),
    };
    let (initial_plan, _, _) = hunkweave_ai::analyzer::deterministic_none_plan(&initial_input);

    let state = Arc::new(AppState::new(
        "sess-rerun-sync",
        fx.ledger,
        fx.repos,
        Vec::new(),
        Some(initial_plan),
        fx.store,
        Some(provider),
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));

    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    let auth_header = format!("Bearer {api_token}");

    // Trigger rerun with refresh: false while an old "none" plan was previously present.
    let rerun_resp: Value = client
        .post(format!("{base}/api/r/{sid}/analysis/rerun"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "strategy": "digest-ai", "refresh": false }))
        .send()
        .await
        .expect("rerun")
        .json()
        .await
        .expect("rerun json");
    assert_eq!(rerun_resp["status"], "running");

    // Immediately open SSE stream; must NOT receive stale "none" plan, must receive new "digest-ai" plan.
    let sse_resp = client
        .get(format!("{base}/api/r/{sid}/analysis/stream"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("sse");
    assert_eq!(sse_resp.status(), reqwest::StatusCode::OK);
    let sse_body = sse_resp.text().await.expect("sse body");

    let complete_plan = sse_body
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|raw| serde_json::from_str::<AnalysisProgress>(raw.trim()).ok())
        .find_map(|ev| match ev {
            AnalysisProgress::Complete { plan, .. } => Some(plan),
            _ => None,
        })
        .expect("Complete event from rerun SSE");
    assert_eq!(complete_plan.strategy, "digest-ai");
    assert_eq!(complete_plan.overview, "Rerun AI plan");

    // Immediately after Complete is received on SSE, POST /api/export/markdown MUST see the new plan (never 409 or stale).
    let md_resp = client
        .post(format!("{base}/api/r/{sid}/export/markdown"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("export markdown");
    assert_eq!(md_resp.status(), reqwest::StatusCode::OK);
    let md_json: Value = md_resp.json().await.expect("md json");
    let markdown = md_json["markdown"].as_str().expect("markdown str");
    assert!(markdown.contains("Rerun AI plan"), "{markdown}");
    assert!(markdown.contains("`digest-ai`"), "{markdown}");

    handle.abort();
}

#[tokio::test]
async fn test_file_context_overflow_empty_note_ids_and_three_dot_full_diff() {
    let sid = "sess-3dot";
    let dir = TempDir::new().expect("tempdir");
    let repo_root = dir.path().join("repo");
    fs::create_dir_all(&repo_root).expect("mkdir repo");

    git(&repo_root, &["init", "-b", "main"]);
    git(&repo_root, &["config", "user.name", "Test User"]);
    git(&repo_root, &["config", "user.email", "test@example.com"]);

    fs::write(repo_root.join("shared.txt"), "base\n").expect("write shared");
    git(&repo_root, &["add", "."]);
    git(&repo_root, &["commit", "-m", "base commit"]);

    // Create feature branch from base commit.
    git(&repo_root, &["checkout", "-b", "feature"]);
    let bulk_lines = (1..=30)
        .map(|i| format!("INSERT INTO feature_items VALUES ({i});"))
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(repo_root.join("bulk.sql"), format!("{bulk_lines}\n")).expect("write bulk.sql");
    git(&repo_root, &["add", "bulk.sql"]);
    git(&repo_root, &["commit", "-m", "feature bulk"]);

    // Advance main independently with main_only.txt (should NOT appear in merge-base(main, feature) diff).
    git(&repo_root, &["checkout", "main"]);
    fs::write(repo_root.join("main_only.txt"), "main change\n").expect("write main_only");
    git(&repo_root, &["add", "main_only.txt"]);
    git(&repo_root, &["commit", "-m", "main advances"]);

    // Switch back to feature and make a working-tree edit to shared.txt.
    git(&repo_root, &["checkout", "feature"]);
    fs::write(repo_root.join("shared.txt"), "base\nworking tree line\n").expect("modify shared");

    let repo_input = RepoInput {
        repo_id: "repo".to_string(),
        root: repo_root.clone(),
        scope: DiffScope::RangePlusWorkingTree("main...feature".to_string()),
        branch_hint: Some("feature".to_string()),
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    };
    let raw = collect_repo_diff(&repo_input).expect("collect 3-dot diff");
    let mut ignore = HashMap::new();
    ignore.insert(
        "repo".to_string(),
        IgnoreMatcher::from_repo_root(&repo_root).expect("ignore"),
    );
    let ledger = build_hunk_ledger(vec![raw], &ignore, 15, &[]).expect("ledger");

    let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("open store"));
    let stream_key = ledger.repos[0].stream_key.clone();
    store
        .create_note(
            "sess-3dot",
            &stream_key,
            &hunkweave_core::types::ReviewNoteDraft {
                chapter_id: None,
                hunk_id: None,
                content_hash: None,
                repo_id: Some("repo".to_string()),
                file_path: Some("shared.txt".to_string()),
                line_start: Some(1),
                line_end: Some(2),
                body: "Should not be exported when note_ids is empty".to_string(),
                severity: None,
            },
        )
        .expect("seed note");

    let state = Arc::new(AppState::new(
        "sess-3dot",
        ledger,
        vec![repo_input],
        Vec::new(),
        None,
        store,
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));

    let api_token = state.api_token.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    let auth_header = format!("Bearer {api_token}");

    // 1. Huge start_line near usize::MAX does not overflow/panic.
    let overflow_resp = client
        .get(format!(
            "{base}/api/r/{sid}/file-context?repo_id=repo&path=shared.txt&start_line={}",
            usize::MAX
        ))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("huge start_line");
    assert_eq!(overflow_resp.status(), reqwest::StatusCode::OK);
    let overflow_json: Value = overflow_resp.json().await.expect("overflow json");
    assert_eq!(overflow_json["lines"], json!([]));

    // 2. full_diff=true works on 3-dot RangePlusWorkingTree("main...feature").
    let bulk_resp = client
        .get(format!(
            "{base}/api/r/{sid}/file-context?repo_id=repo&path=bulk.sql&full_diff=true"
        ))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .send()
        .await
        .expect("3-dot bulk full diff");
    assert_eq!(bulk_resp.status(), reqwest::StatusCode::OK);
    let bulk_json: Value = bulk_resp.json().await.expect("bulk json");
    let diff_lines = bulk_json["diff_lines"].as_array().expect("diff_lines");
    assert!(
        diff_lines.len() >= 30,
        "expected full bulk.sql diff: {bulk_json}"
    );
    assert!(
        diff_lines
            .iter()
            .any(|l| l.as_str().unwrap_or("").contains("feature_items")),
        "{bulk_json}"
    );

    // 3. note_ids: [] exports 0 notes, while omitted note_ids exports all notes.
    let empty_export: Value = client
        .post(format!("{base}/api/r/{sid}/export/agent-prompt"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({ "note_ids": [] }))
        .send()
        .await
        .expect("empty note_ids export")
        .json()
        .await
        .expect("empty export json");
    let empty_prompt = empty_export["prompt"].as_str().expect("prompt");
    assert!(
        empty_prompt.contains("No unresolved review notes."),
        "{empty_prompt}"
    );

    let all_export: Value = client
        .post(format!("{base}/api/r/{sid}/export/agent-prompt"))
        .header(reqwest::header::AUTHORIZATION, &auth_header)
        .json(&json!({}))
        .send()
        .await
        .expect("all notes export")
        .json()
        .await
        .expect("all export json");
    let all_prompt = all_export["prompt"].as_str().expect("all prompt");
    assert!(
        all_prompt.contains("Should not be exported when note_ids is empty"),
        "{all_prompt}"
    );

    handle.abort();
}

#[tokio::test]
async fn test_file_context_base_side_uses_merge_base_on_three_dot_range() {
    let sid = "sess-base";
    let dir = TempDir::new().expect("tempdir");
    let repo_root = dir.path().join("repo");
    fs::create_dir_all(&repo_root).expect("mkdir repo");

    git(&repo_root, &["init", "-b", "main"]);
    git(&repo_root, &["config", "user.name", "Test User"]);
    git(&repo_root, &["config", "user.email", "test@example.com"]);

    fs::write(repo_root.join("shared.txt"), "merge-base version\n").expect("write shared");
    git(&repo_root, &["add", "."]);
    git(&repo_root, &["commit", "-m", "base commit"]);

    git(&repo_root, &["checkout", "-b", "feature"]);
    fs::write(repo_root.join("shared.txt"), "feature version\n").expect("feature edit");
    git(&repo_root, &["commit", "-am", "feature edit"]);

    // `main` moves forward after the branch point.
    git(&repo_root, &["checkout", "main"]);
    fs::write(repo_root.join("shared.txt"), "moved-forward main version\n").expect("main edit");
    git(&repo_root, &["commit", "-am", "main advances"]);
    git(&repo_root, &["checkout", "feature"]);

    let repo_input = RepoInput {
        repo_id: "repo".to_string(),
        root: repo_root.clone(),
        scope: DiffScope::Range("main...feature".to_string()),
        branch_hint: Some("feature".to_string()),
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    };
    let raw = collect_repo_diff(&repo_input).expect("collect 3-dot diff");
    let ledger = build_hunk_ledger(vec![raw], &HashMap::new(), 1500, &[]).expect("ledger");
    let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("open store"));
    let state = Arc::new(AppState::new(
        "sess-base",
        ledger,
        vec![repo_input],
        Vec::new(),
        None,
        store,
        None,
        StrategyKind::None,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ));
    let api_token = state.api_token.clone();
    let (addr, _handle) = bind_and_serve(state, 0).await.expect("bind");
    let client = reqwest::Client::new();

    let json: Value = client
        .get(format!(
            "http://{addr}/api/r/{sid}/file-context?repo_id=repo&path=shared.txt&side=base"
        ))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {api_token}"),
        )
        .send()
        .await
        .expect("base side request")
        .json()
        .await
        .expect("json");
    assert_eq!(json["lines"], json!(["merge-base version"]), "{json}");
}

fn fixture_state(
    fx: &TestRepoFixture,
    provider: Option<Arc<dyn AiProvider>>,
    strategy: StrategyKind,
) -> Arc<AppState> {
    Arc::new(AppState::new(
        "sess-hardening",
        fx.ledger.clone(),
        fx.repos.clone(),
        Vec::new(),
        None,
        fx.store.clone(),
        provider,
        strategy,
        Config::default(),
        ServerConfig {
            port: 0,
            dev_web_url: None,
        },
    ))
}

#[tokio::test]
async fn test_security_headers_port_scoped_cookie_and_asset_caching() {
    let sid = "sess-hardening";
    let fx = setup_fixture();
    let state = fixture_state(&fx, None, StrategyKind::None);
    let launch_token = state.launch_token.clone();
    let session_secret = state.session_cookie.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("client");
    let header_of = |res: &reqwest::Response, name: &str| {
        res.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };

    // Every response carries the security headers: SPA shell, 401 and /auth alike.
    let index = client
        .get(format!("{base}/r/{sid}"))
        .send()
        .await
        .expect("index");
    let unauth = client
        .get(format!("{base}/api/r/{sid}/session"))
        .send()
        .await
        .expect("unauth");
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);
    let auth = client
        .get(format!("{base}/auth?token={launch_token}"))
        .send()
        .await
        .expect("auth");
    assert_eq!(auth.status(), reqwest::StatusCode::FOUND);
    for res in [&index, &unauth, &auth] {
        assert_eq!(
            header_of(res, "content-security-policy").as_deref(),
            Some(hunkweave_server::CONTENT_SECURITY_POLICY)
        );
        assert_eq!(
            header_of(res, "x-content-type-options").as_deref(),
            Some("nosniff")
        );
        assert_eq!(
            header_of(res, "referrer-policy").as_deref(),
            Some("no-referrer")
        );
        assert_eq!(header_of(res, "x-frame-options").as_deref(), Some("DENY"));
    }
    assert!(
        !hunkweave_server::CONTENT_SECURITY_POLICY.contains("script-src 'self' 'unsafe-inline'")
    );
    assert!(
        hunkweave_server::CONTENT_SECURITY_POLICY.contains("script-src 'self' 'wasm-unsafe-eval'")
    );
    assert!(hunkweave_server::CONTENT_SECURITY_POLICY.contains("frame-src 'self'"));
    assert_eq!(
        header_of(&auth, "cache-control").as_deref(),
        Some("no-store")
    );
    assert_eq!(
        header_of(&index, "cache-control").as_deref(),
        Some("no-cache")
    );

    // Only the cookie named after this instance's port authenticates.
    let port = addr.port();
    for (cookie, expected) in [
        (
            format!("hunkweave_session_{port}={session_secret}"),
            reqwest::StatusCode::OK,
        ),
        (
            format!("hunkweave_session={session_secret}"),
            reqwest::StatusCode::UNAUTHORIZED,
        ),
        (
            format!(
                "hunkweave_session_{}={session_secret}",
                port.wrapping_add(1)
            ),
            reqwest::StatusCode::UNAUTHORIZED,
        ),
    ] {
        let res = client
            .get(format!("{base}/api/r/{sid}/session"))
            .header(reqwest::header::COOKIE, &cookie)
            .send()
            .await
            .expect("session");
        assert_eq!(res.status(), expected, "{cookie}");
    }

    // Missing assets are 404, never the SPA shell.
    for missing in [
        "/assets/missing-abc123.js",
        "/favicon-missing.ico",
        "/a/b.css",
    ] {
        let res = client
            .get(format!("{base}{missing}"))
            .send()
            .await
            .expect("missing asset");
        assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND, "{missing}");
    }
    let route = client
        .get(format!("{base}/chapters/ch-1"))
        .send()
        .await
        .expect("client route");
    assert_eq!(route.status(), reqwest::StatusCode::OK);
    assert_eq!(
        header_of(&route, "cache-control").as_deref(),
        Some("no-cache")
    );

    // A real fingerprinted asset (when the UI is built) is immutable.
    let assets_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/dist/assets");
    let first_asset = fs::read_dir(&assets_dir)
        .ok()
        .and_then(|mut entries| entries.find_map(|e| e.ok()))
        .and_then(|e| e.file_name().into_string().ok());
    if let Some(name) = first_asset {
        let res = client
            .get(format!("{base}/assets/{name}"))
            .send()
            .await
            .expect("asset");
        if res.status() == reqwest::StatusCode::OK {
            assert_eq!(
                header_of(&res, "cache-control").as_deref(),
                Some("public, max-age=31536000, immutable")
            );
        }
    }

    handle.abort();
}

#[tokio::test]
async fn test_rerun_validates_before_commit_and_aborts_superseded_analysis() {
    let sid = "sess-hardening";
    let fx = setup_fixture();

    // Provider "none": an AI strategy or a bad provider is a 400 that changes nothing.
    let state = fixture_state(&fx, None, StrategyKind::None);
    let token = format!("Bearer {}", state.api_token);
    let (addr, handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    for body in [
        json!({ "strategy": "digest-ai", "model": "model-x", "refresh": false }),
        json!({ "strategy": "digest-ai", "provider": "none", "refresh": false }),
        json!({ "strategy": "none", "provider": "bogus", "model": "model-x", "refresh": false }),
    ] {
        let res = client
            .post(format!("{base}/api/r/{sid}/analysis/rerun"))
            .header(reqwest::header::AUTHORIZATION, &token)
            .json(&body)
            .send()
            .await
            .expect("rerun");
        assert_eq!(res.status(), reqwest::StatusCode::BAD_REQUEST, "{body}");
    }
    let review = state.launch_review().unwrap();
    assert_eq!(*review.active_model_name.read().await, None);
    assert_eq!(*review.active_provider_name.read().await, "none");
    assert_eq!(*review.strategy.read().await, StrategyKind::None);
    assert_eq!(review.analysis_generation.load(Ordering::SeqCst), 0);
    handle.abort();

    // A running AI analysis is cancelled by the rerun that supersedes it.
    let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let provider: Arc<dyn AiProvider> = Arc::new(HangingProvider {
        started: started.clone(),
        dropped: dropped.clone(),
        panic_instead: false,
    });
    let state = fixture_state(&fx, Some(provider), StrategyKind::DigestAi);
    let token = format!("Bearer {}", state.api_token);
    let (addr, handle) = bind_and_serve(state.clone(), 0).await.expect("bind");
    let base = format!("http://{addr}");
    let review = state.launch_review().unwrap();
    hunkweave_server::spawn_analysis(review.clone(), true);
    assert!(wait_for_flag(&started).await, "analysis never started");
    assert!(!dropped.load(Ordering::SeqCst));

    let res = client
        .post(format!("{base}/api/r/{sid}/analysis/rerun"))
        .header(reqwest::header::AUTHORIZATION, &token)
        .json(&json!({ "strategy": "none", "refresh": true }))
        .send()
        .await
        .expect("rerun none");
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let body: Value = res.json().await.expect("rerun json");
    assert_eq!(body["status"], "complete");
    assert!(
        wait_for_flag(&dropped).await,
        "superseded analysis kept running"
    );
    assert!(!review.analysis_running.load(Ordering::SeqCst));
    assert_eq!(
        review
            .current_plan
            .read()
            .await
            .as_ref()
            .map(|p| p.strategy.clone()),
        Some("none".to_string())
    );
    handle.abort();
}

#[tokio::test]
async fn test_panicking_analysis_publishes_failed() {
    let fx = setup_fixture();
    let flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let provider: Arc<dyn AiProvider> = Arc::new(HangingProvider {
        started: flag.clone(),
        dropped: flag,
        panic_instead: true,
    });
    let state = fixture_state(&fx, Some(provider), StrategyKind::DigestAi);
    let review = state.launch_review().unwrap();
    let mut rx = review.sse_tx.subscribe();
    hunkweave_server::spawn_analysis(review.clone(), true);

    let failed = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match rx.recv().await {
                Ok(AnalysisProgress::Failed(msg)) => break msg,
                Ok(AnalysisProgress::Complete { .. }) => panic!("unexpected Complete"),
                Ok(_) => {}
                Err(err) => panic!("progress channel closed: {err}"),
            }
        }
    })
    .await
    .expect("Failed event after a panicking analysis");
    assert!(!failed.is_empty());
    assert!(matches!(
        &*review.last_progress.read().await,
        Some(AnalysisProgress::Failed(_))
    ));
    assert!(!review.analysis_running.load(Ordering::SeqCst));
}

#[tokio::test]
async fn test_note_update_and_delete_are_scoped_to_session_streams() {
    let sid = "sess-hardening";
    let fx = setup_fixture();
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
        .create_note(
            "sess-elsewhere",
            &fx.ledger.repos[0].stream_key,
            &draft("foreign"),
        )
        .expect("foreign note");
    let own = fx
        .store
        .create_note(sid, &fx.ledger.repos[0].stream_key, &draft("own"))
        .expect("own note");

    let state = fixture_state(&fx, None, StrategyKind::None);
    let token = format!("Bearer {}", state.api_token);
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let res = client
        .patch(format!("{base}/api/r/{sid}/notes/{}", foreign.id))
        .header(reqwest::header::AUTHORIZATION, &token)
        .json(&json!({ "body": "hijacked", "resolved": true }))
        .send()
        .await
        .expect("patch foreign");
    assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND);
    let res = client
        .delete(format!("{base}/api/r/{sid}/notes/{}", foreign.id))
        .header(reqwest::header::AUTHORIZATION, &token)
        .send()
        .await
        .expect("delete foreign");
    assert_eq!(res.status(), reqwest::StatusCode::NOT_FOUND);
    let untouched = fx
        .store
        .update_note(&foreign.id, None, None)
        .expect("foreign note still exists");
    assert_eq!(untouched.body, "foreign");
    assert!(!untouched.resolved);

    let res = client
        .patch(format!("{base}/api/r/{sid}/notes/{}", own.id))
        .header(reqwest::header::AUTHORIZATION, &token)
        .json(&json!({ "resolved": true }))
        .send()
        .await
        .expect("patch own");
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let res = client
        .delete(format!("{base}/api/r/{sid}/notes/{}", own.id))
        .header(reqwest::header::AUTHORIZATION, &token)
        .send()
        .await
        .expect("delete own");
    assert_eq!(res.status(), reqwest::StatusCode::OK);

    handle.abort();
}

#[tokio::test]
async fn test_expired_launch_token_is_rejected() {
    let dir = TempDir::new().expect("tempdir");
    let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("store"));
    let state = Arc::new(
        AppState::empty(store, Config::default(), ServerConfig::default())
            .with_launch_token_ttl(std::time::Duration::ZERO),
    );
    let launch_token = state.launch_token.clone();
    let (addr, handle) = bind_and_serve(state, 0).await.expect("bind");
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .expect("client");

    let res = client
        .get(format!("http://{addr}/auth?token={launch_token}"))
        .send()
        .await
        .expect("expired auth");
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);
    handle.abort();
}

#[tokio::test]
async fn test_internal_500_response_is_sanitized() {
    let resp = ApiError::internal("sensitive db path /tmp/secret").into_response();
    assert_eq!(resp.status(), axum::http::StatusCode::INTERNAL_SERVER_ERROR);
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 16)
        .await
        .expect("body");
    let body = String::from_utf8_lossy(&bytes);
    assert_eq!(body, r#"{"error":"internal server error"}"#);
    assert!(!body.contains("/tmp/secret"));
}
