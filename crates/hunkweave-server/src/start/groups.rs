use std::collections::HashSet;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use hunkweave_core::discover::{disambiguate_slug, sanitize_slug};
use hunkweave_core::store::GroupRow;
use serde::{Deserialize, Serialize};

use crate::AppState;
use crate::routes::ApiError;

use super::repos::canonical_repo;
use super::{INSPECT_TIMEOUT, StartOptions, blocking};

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct GroupItem {
    pub id: String,
    pub name: String,
    pub repo_paths: Vec<String>,
    pub last_options: Option<StartOptions>,
}

impl From<GroupRow> for GroupItem {
    fn from(row: GroupRow) -> Self {
        Self {
            repo_paths: serde_json::from_str(&row.repos_json).unwrap_or_default(),
            last_options: row
                .last_options_json
                .as_deref()
                .and_then(|json| serde_json::from_str(json).ok()),
            id: row.id,
            name: row.name,
        }
    }
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct GroupBody {
    pub name: String,
    pub repo_paths: Vec<String>,
}

fn group_paths(paths: &[String]) -> Result<String, ApiError> {
    let mut canonical: Vec<String> = Vec::new();
    for path in paths {
        let root = canonical_repo(path)?.display().to_string();
        if !canonical.contains(&root) {
            canonical.push(root);
        }
    }
    serde_json::to_string(&canonical).map_err(|err| ApiError::internal(err.to_string()))
}

fn group_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(ApiError::bad_request(
            "a group needs a name of 1-80 characters",
        ));
    }
    Ok(name.to_string())
}

fn group_slug(name: &str) -> String {
    if name.chars().any(|c| c.is_ascii_alphanumeric()) {
        sanitize_slug(name).to_lowercase()
    } else {
        "group".to_string()
    }
}

fn find_group(state: &AppState, id: &str) -> Result<GroupItem, ApiError> {
    state
        .store
        .list_groups()?
        .into_iter()
        .find(|g| g.id == id)
        .map(GroupItem::from)
        .ok_or_else(|| ApiError::not_found(format!("group not found: {id}")))
}

/// `GET /api/groups`
pub async fn list_groups(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<GroupItem>>, ApiError> {
    Ok(Json(
        state
            .store
            .list_groups()?
            .into_iter()
            .map(GroupItem::from)
            .collect(),
    ))
}

/// `POST /api/groups {name, repo_paths}`
pub async fn create_group(
    State(state): State<Arc<AppState>>,
    Json(body): Json<GroupBody>,
) -> Result<Json<GroupItem>, ApiError> {
    let name = group_name(&body.name)?;
    let repos_json = blocking(INSPECT_TIMEOUT, "checking the group", move || {
        group_paths(&body.repo_paths)
    })
    .await?;
    let mut used: HashSet<String> = state
        .store
        .list_groups()?
        .into_iter()
        .map(|g| g.id)
        .collect();
    let id = disambiguate_slug(&group_slug(&name), &mut used);
    state.store.create_group(&id, &name, &repos_json)?;
    Ok(Json(find_group(&state, &id)?))
}

/// `PUT /api/groups/{id} {name, repo_paths}`
pub async fn update_group(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(body): Json<GroupBody>,
) -> Result<Json<GroupItem>, ApiError> {
    let name = group_name(&body.name)?;
    let repos_json = blocking(INSPECT_TIMEOUT, "checking the group", move || {
        group_paths(&body.repo_paths)
    })
    .await?;
    if !state.store.update_group(&id, &name, &repos_json)? {
        return Err(ApiError::not_found(format!("group not found: {id}")));
    }
    Ok(Json(find_group(&state, &id)?))
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct DeleteGroupResponse {
    pub deleted: bool,
}

/// `DELETE /api/groups/{id}`
pub async fn delete_group(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Json<DeleteGroupResponse>, ApiError> {
    Ok(Json(DeleteGroupResponse {
        deleted: state.store.delete_group(&id)?,
    }))
}
