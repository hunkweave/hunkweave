//! REST routes for viewing, overriding, and resetting built-in AI prompts.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use hunkweave_ai::prompts::{builtin_prompts, is_valid_prompt_id};
use hunkweave_core::config::Config;
use serde::{Deserialize, Serialize};

use crate::AppState;

use super::ApiError;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PromptItem {
    pub id: String,
    pub category: String,
    pub name: String,
    pub description: String,
    pub structured: bool,
    pub variables: Vec<String>,
    pub default_template: String,
    pub override_template: Option<String>,
    pub effective_template: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PromptsResponse {
    pub prompts: Vec<PromptItem>,
}

#[derive(Debug, Deserialize)]
pub struct UpdatePromptRequest {
    pub template: String,
}

fn build_prompts_response(state: &AppState) -> PromptsResponse {
    let overrides = state.prompt_overrides();
    let prompts = builtin_prompts()
        .iter()
        .map(|def| {
            let override_template = overrides
                .get(def.id)
                .filter(|v| !v.trim().is_empty())
                .cloned();
            let effective_template = override_template
                .clone()
                .unwrap_or_else(|| def.default_template.to_string());
            PromptItem {
                id: def.id.to_string(),
                category: def.category.to_string(),
                name: def.name.to_string(),
                description: def.description.to_string(),
                structured: def.structured,
                variables: def.variables.iter().map(|v| (*v).to_string()).collect(),
                default_template: def.default_template.to_string(),
                override_template,
                effective_template,
            }
        })
        .collect();
    PromptsResponse { prompts }
}

/// `GET /api/prompts` (and `/api/v1/prompts`) — lists all built-in prompts with active overrides.
pub async fn list_prompts(State(state): State<Arc<AppState>>) -> Json<PromptsResponse> {
    Json(build_prompts_response(&state))
}

async fn persist_prompt_overrides(
    state: &AppState,
    mutate: impl FnOnce(&mut std::collections::BTreeMap<String, String>),
) -> Result<PromptsResponse, ApiError> {
    let _write_guard = state.config_write_lock.lock().await;
    let mut next_map = state.prompt_overrides();
    mutate(&mut next_map);

    let cfg_path = state.config_path();
    let map_for_disk = next_map.clone();
    tokio::task::spawn_blocking(move || {
        Config::save_prompt_overrides(cfg_path.as_deref(), &map_for_disk)
    })
    .await
    .map_err(|err| ApiError::internal(format!("failed to save prompt overrides: {err}")))??;

    *state
        .prompt_overrides
        .write()
        .unwrap_or_else(|e| e.into_inner()) = next_map;
    Ok(build_prompts_response(state))
}

/// `PUT /api/prompts/{id}` (and `/api/v1/prompts/{id}`) — saves a custom override for one prompt.
pub async fn update_prompt(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<UpdatePromptRequest>,
) -> Result<Json<PromptsResponse>, ApiError> {
    if !is_valid_prompt_id(&id) {
        return Err(ApiError::not_found(format!("unknown prompt id '{id}'")));
    }

    let resp = persist_prompt_overrides(&state, |map| {
        let trimmed = req.template.trim();
        let is_default = hunkweave_ai::find_prompt(&id)
            .is_some_and(|def| trimmed == def.default_template.trim());
        if trimmed.is_empty() || is_default {
            map.remove(&id);
        } else {
            map.insert(id, req.template);
        }
    })
    .await?;
    Ok(Json(resp))
}

/// `DELETE /api/prompts/{id}` (and `/api/v1/prompts/{id}`) — resets one prompt back to default.
pub async fn reset_prompt(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<PromptsResponse>, ApiError> {
    if !is_valid_prompt_id(&id) {
        return Err(ApiError::not_found(format!("unknown prompt id '{id}'")));
    }

    let resp = persist_prompt_overrides(&state, |map| {
        map.remove(&id);
    })
    .await?;
    Ok(Json(resp))
}

/// `DELETE /api/prompts` (and `/api/v1/prompts`) — resets all prompt overrides back to defaults.
pub async fn reset_all_prompts(
    State(state): State<Arc<AppState>>,
) -> Result<Json<PromptsResponse>, ApiError> {
    let resp = persist_prompt_overrides(&state, |map| {
        map.clear();
    })
    .await?;
    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ServerConfig;
    use hunkweave_core::store::StateStore;

    #[tokio::test]
    async fn prompts_crud_persists_to_temp_config() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.toml");
        std::fs::write(&cfg_path, "default_strategy = \"digest-ai\"\n").expect("write config");

        let store = Arc::new(StateStore::open(&dir.path().join("state.db")).expect("store"));
        let state = Arc::new(
            AppState::empty(store, Config::default(), ServerConfig::default())
                .with_config_path(cfg_path.clone()),
        );

        let initial = list_prompts(State(state.clone())).await.0;
        assert_eq!(initial.prompts.len(), builtin_prompts().len());
        assert!(initial.prompts.iter().all(|p| p.override_template.is_none()));

        let updated = update_prompt(
            State(state.clone()),
            Path("explain.file_summary".to_string()),
            Json(UpdatePromptRequest {
                template: "Custom concise summary instructions.".to_string(),
            }),
        )
        .await
        .expect("update")
        .0;
        let summary = updated
            .prompts
            .iter()
            .find(|p| p.id == "explain.file_summary")
            .unwrap();
        assert_eq!(
            summary.override_template.as_deref(),
            Some("Custom concise summary instructions.")
        );

        let saved_cfg = Config::load_or_default(Some(&cfg_path)).expect("reload config");
        assert_eq!(saved_cfg.default_strategy, "digest-ai");
        assert_eq!(
            saved_cfg.prompts.get("explain.file_summary").map(String::as_str),
            Some("Custom concise summary instructions.")
        );

        let err = update_prompt(
            State(state.clone()),
            Path("does.not.exist".to_string()),
            Json(UpdatePromptRequest {
                template: "x".to_string(),
            }),
        )
        .await
        .expect_err("unknown id should fail");
        assert_eq!(err.status, axum::http::StatusCode::NOT_FOUND);

        let after_reset_one = reset_prompt(
            State(state.clone()),
            Path("explain.file_summary".to_string()),
        )
        .await
        .expect("reset one")
        .0;
        assert!(
            after_reset_one
                .prompts
                .iter()
                .all(|p| p.override_template.is_none())
        );

        let _ = update_prompt(
            State(state.clone()),
            Path("export.agent_fix_prompt".to_string()),
            Json(UpdatePromptRequest {
                template: "Fix these {{open_note_count}} issues.".to_string(),
            }),
        )
        .await
        .expect("update export");

        let after_reset_all = reset_all_prompts(State(state)).await.expect("reset all").0;
        assert!(
            after_reset_all
                .prompts
                .iter()
                .all(|p| p.override_template.is_none())
        );
        let reloaded = Config::load_or_default(Some(&cfg_path)).expect("reload after reset");
        assert!(reloaded.prompts.is_empty());
    }
}
