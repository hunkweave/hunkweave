use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::AppState;

use super::ApiError;

const CHECK_TIMEOUT: Duration = Duration::from_secs(25);
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Default, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct CliUpgradeRequest {
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct CliUpgradeResponse {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub upgraded: bool,
    pub supported: bool,
    pub binary_path: Option<String>,
    pub message: String,
}

async fn invoke_cli_upgrade(
    state: Arc<AppState>,
    req: CliUpgradeRequest,
    check_only: bool,
) -> Result<Json<CliUpgradeResponse>, ApiError> {
    let _guard = state.upgrade_lock.lock().await;
    let bin = state
        .upgrade_bin()
        .map_err(|err| ApiError::internal(format!("could not locate hunkweave binary: {err}")))?;

    let mut args = vec!["upgrade".to_string()];
    if check_only {
        args.push("--check".to_string());
    } else if req.force {
        args.push("--force".to_string());
    }
    if req.prerelease {
        args.push("--prerelease".to_string());
    }
    args.push("--json".to_string());

    let mut cmd = Command::new(&bin);
    cmd.args(&args).kill_on_drop(true);

    let limit = if check_only {
        CHECK_TIMEOUT
    } else {
        UPGRADE_TIMEOUT
    };
    let output = tokio::time::timeout(limit, cmd.output())
        .await
        .map_err(|_| {
            ApiError::gateway_timeout(if check_only {
                "checking for CLI updates timed out"
            } else {
                "CLI upgrade timed out"
            })
        })?
        .map_err(|err| ApiError::internal(format!("failed to spawn `hunkweave upgrade`: {err}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("`hunkweave upgrade` exited with {}", output.status)
        };
        return Err(ApiError::bad_gateway(detail));
    }

    let payload: CliUpgradeResponse = serde_json::from_slice(&output.stdout).map_err(|err| {
        ApiError::internal(format!("invalid JSON from `hunkweave upgrade`: {err}"))
    })?;
    Ok(Json(payload))
}

/// `POST /api/cli/upgrade/check` — checks whether a newer release of the running CLI binary exists.
pub async fn check_cli_upgrade(
    State(state): State<Arc<AppState>>,
    body: Option<Json<CliUpgradeRequest>>,
) -> Result<Json<CliUpgradeResponse>, ApiError> {
    let req = body.map(|Json(b)| b).unwrap_or_default();
    invoke_cli_upgrade(state, req, true).await
}

/// `POST /api/cli/upgrade` — downloads, verifies, and installs the latest CLI release binary.
pub async fn run_cli_upgrade(
    State(state): State<Arc<AppState>>,
    body: Option<Json<CliUpgradeRequest>>,
) -> Result<Json<CliUpgradeResponse>, ApiError> {
    let req = body.map(|Json(b)| b).unwrap_or_default();
    invoke_cli_upgrade(state, req, false).await
}
