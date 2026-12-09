use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use hunkweave_core::config::Config;
use hunkweave_core::store::StateStore;
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};
use serde_json::{Value, json};
use tempfile::TempDir;

#[cfg(unix)]
fn write_fake_cli(dir: &TempDir, script: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.path().join("fake-hunkweave");
    fs::write(&path, script).expect("write script");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod script");
    path
}

async fn setup_server(dir: &TempDir, bin: Option<PathBuf>) -> (String, String, reqwest::Client) {
    let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("store"));
    let mut state = AppState::empty(store, Config::default(), ServerConfig::default());
    if let Some(path) = bin {
        state = state.with_upgrade_bin(path);
    }
    let state = Arc::new(state);
    let token = state.api_token.clone();
    let (addr, _handle) = bind_and_serve(state, 0).await.expect("bind");
    (
        format!("http://{addr}"),
        format!("Bearer {token}"),
        reqwest::Client::new(),
    )
}

#[tokio::test]
async fn cli_upgrade_routes_require_auth() {
    let dir = TempDir::new().expect("tempdir");
    let (base, _, client) = setup_server(&dir, None).await;

    for path in ["/api/cli/upgrade/check", "/api/cli/upgrade"] {
        let res = client
            .post(format!("{base}{path}"))
            .header("Origin", &base)
            .json(&json!({}))
            .send()
            .await
            .expect("send");
        assert_eq!(res.status(), 401, "expected 401 for {path}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn cli_upgrade_check_and_run_invoke_binary_and_surface_errors() {
    let dir = TempDir::new().expect("tempdir");
    let script_path = write_fake_cli(
        &dir,
        r#"#!/usr/bin/env sh
set -eu
args="$*"
case "$args" in
  "upgrade --check --prerelease --json")
    printf '%s\n' '{"current_version":"0.1.0","latest_version":"0.2.0-alpha.1","update_available":true,"upgraded":false,"supported":true,"binary_path":"/tmp/hw","message":"Update available: v0.1.0 -> v0.2.0-alpha.1"}'
    ;;
  "upgrade --json")
    printf '%s\n' '{"current_version":"0.1.0","latest_version":"0.1.1","update_available":false,"upgraded":true,"supported":true,"binary_path":"/tmp/hw","message":"Upgraded hunkweave from v0.1.0 to v0.1.1 (/tmp/hw)."}'
    ;;
  "upgrade --force --json")
    echo "network unavailable during download" >&2
    exit 1
    ;;
  *)
    echo "unexpected args: $args" >&2
    exit 2
    ;;
esac
"#,
    );

    let (base, auth, client) = setup_server(&dir, Some(script_path)).await;

    let check_res = client
        .post(format!("{base}/api/cli/upgrade/check"))
        .header("Origin", &base)
        .header("Authorization", &auth)
        .json(&json!({ "prerelease": true }))
        .send()
        .await
        .expect("check");
    assert_eq!(check_res.status(), 200);
    let check_body: Value = check_res.json().await.expect("check json");
    assert_eq!(check_body["update_available"], true);
    assert_eq!(check_body["latest_version"], "0.2.0-alpha.1");
    assert_eq!(check_body["upgraded"], false);

    let upgrade_res = client
        .post(format!("{base}/api/cli/upgrade"))
        .header("Origin", &base)
        .header("Authorization", &auth)
        .json(&json!({}))
        .send()
        .await
        .expect("upgrade");
    assert_eq!(upgrade_res.status(), 200);
    let upgrade_body: Value = upgrade_res.json().await.expect("upgrade json");
    assert_eq!(upgrade_body["upgraded"], true);
    assert_eq!(upgrade_body["latest_version"], "0.1.1");

    let err_res = client
        .post(format!("{base}/api/cli/upgrade"))
        .header("Origin", &base)
        .header("Authorization", &auth)
        .json(&json!({ "force": true }))
        .send()
        .await
        .expect("err upgrade");
    assert_eq!(err_res.status(), 502);
    let err_body: Value = err_res.json().await.expect("err json");
    assert_eq!(err_body["error"], "network unavailable during download");
}
