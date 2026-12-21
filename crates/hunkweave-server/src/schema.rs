//! JSON Schema (draft 2020-12) for the wire types IDE plugins consume.
//!
//! Generated with `hunkweave schema`; the committed copy lives at
//! `schemas/hunkweave-api.schema.json`. Feed it to `json-schema-to-typescript`,
//! `quicktype`, or `datamodel-code-generator` to produce client types.

use hunkweave_ai::ProviderModels;
use hunkweave_core::pr::OpenPr;
use hunkweave_core::types::{
    AnalyzeOptions, HeadlessHandshake, HealthResponse, ReviewNote, ReviewNoteDraft, SessionState,
};
use schemars::JsonSchema;
use schemars::generate::{SchemaGenerator, SchemaSettings};
use serde_json::{Value, json};

use crate::routes::{CliUpgradeRequest, CliUpgradeResponse, RefreshRequest, WatchResponse};
use crate::start::{
    ContextDraftRequest, ContextDraftResponse, DeleteGroupResponse, DeleteRecentReviewResponse,
    ForgetResponse, ForkContextPreview, ForkContextRequest, GroupBody, GroupItem, PathBody, PrBody,
    PrPreview, PreviewFileDiffRequest, PreviewFileDiffResponse, PreviewRequest,
    ProviderModelsQuery, RecentReviewItem, RecentReviewsQuery, RenameRecentReviewRequest,
    RenameRecentReviewResponse, RepoDetail, RepoScopeBody, RepoSummary, StartContext, StartPreview,
    StartRequest, StartResponse, VerificationVersionRequest,
};

fn entry<T: JsonSchema>(
    generator: &mut SchemaGenerator,
    entries: &mut Vec<(String, Value)>,
    name: &str,
) {
    entries.push((name.to_string(), generator.subschema_for::<T>().to_value()));
}

/// Builds the combined schema document with one `$defs` entry per wire type.
pub fn api_schema() -> Value {
    let mut generator = SchemaSettings::draft2020_12().into_generator();
    let mut entries = Vec::new();
    let g = &mut generator;
    let e = &mut entries;

    // Headless protocol + review session.
    entry::<HeadlessHandshake>(g, e, "HeadlessHandshake");
    entry::<HealthResponse>(g, e, "HealthResponse");
    entry::<SessionState>(g, e, "SessionState");
    entry::<AnalyzeOptions>(g, e, "AnalyzeOptions");
    entry::<RefreshRequest>(g, e, "RefreshRequest");
    entry::<WatchResponse>(g, e, "WatchResponse");
    entry::<CliUpgradeRequest>(g, e, "CliUpgradeRequest");
    entry::<CliUpgradeResponse>(g, e, "CliUpgradeResponse");
    entry::<ReviewNote>(g, e, "ReviewNote");
    entry::<ReviewNoteDraft>(g, e, "ReviewNoteDraft");

    // Start flow: `GET /api/start/context`, repos, previews, PRs, groups, recent.
    entry::<StartContext>(g, e, "StartContext");
    entry::<ContextDraftRequest>(g, e, "ContextDraftRequest");
    entry::<ContextDraftResponse>(g, e, "ContextDraftResponse");
    entry::<ProviderModels>(g, e, "ProviderModels");
    entry::<ProviderModelsQuery>(g, e, "ProviderModelsQuery");
    entry::<PathBody>(g, e, "PathBody");
    entry::<RepoSummary>(g, e, "RepoSummary");
    entry::<RepoDetail>(g, e, "RepoDetail");
    entry::<RepoScopeBody>(g, e, "RepoScopeBody");
    entry::<ForgetResponse>(g, e, "ForgetResponse");
    entry::<PreviewRequest>(g, e, "PreviewRequest");
    entry::<StartPreview>(g, e, "StartPreview");
    entry::<PreviewFileDiffRequest>(g, e, "PreviewFileDiffRequest");
    entry::<PreviewFileDiffResponse>(g, e, "PreviewFileDiffResponse");
    entry::<StartRequest>(g, e, "StartRequest");
    entry::<StartResponse>(g, e, "StartResponse");
    entry::<ForkContextRequest>(g, e, "ForkContextRequest");
    entry::<ForkContextPreview>(g, e, "ForkContextPreview");
    entry::<VerificationVersionRequest>(g, e, "VerificationVersionRequest");
    entry::<PrBody>(g, e, "PrBody");
    entry::<PrPreview>(g, e, "PrPreview");
    entry::<OpenPr>(g, e, "OpenPr");
    entry::<GroupBody>(g, e, "GroupBody");
    entry::<GroupItem>(g, e, "GroupItem");
    entry::<DeleteGroupResponse>(g, e, "DeleteGroupResponse");
    entry::<RecentReviewItem>(g, e, "RecentReviewItem");
    entry::<RecentReviewsQuery>(g, e, "RecentReviewsQuery");
    entry::<RenameRecentReviewRequest>(g, e, "RenameRecentReviewRequest");
    entry::<RenameRecentReviewResponse>(g, e, "RenameRecentReviewResponse");
    entry::<DeleteRecentReviewResponse>(g, e, "DeleteRecentReviewResponse");

    let mut defs = generator.take_definitions(true);
    for (name, schema) in entries {
        // Entries are `$ref`s to collected definitions or inline schemas.
        defs.entry(name).or_insert(schema);
    }
    // `serde_json::Map` is a BTreeMap here, so output order is deterministic.
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "hunkweave API",
        "description": "Wire types for hunkweave IDE clients (api_version 1).",
        "$defs": defs,
    })
}

/// Pretty-printed schema with a trailing newline.
pub fn api_schema_pretty() -> String {
    let mut text = serde_json::to_string_pretty(&api_schema()).expect("schema serializes");
    text.push('\n');
    text
}
