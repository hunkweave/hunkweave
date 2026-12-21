#![cfg(feature = "schemars")]

use hunkweave_core::types::HeadlessHandshake;
use hunkweave_server::schema::{api_schema, api_schema_pretty};

#[test]
fn committed_schema_is_up_to_date() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../schemas/hunkweave-api.schema.json"
    );
    let committed =
        std::fs::read_to_string(path).expect("schemas/hunkweave-api.schema.json exists");
    assert_eq!(
        committed,
        api_schema_pretty(),
        "schema drifted; regenerate with `cargo run -p hunkweave-cli -- schema --out schemas/hunkweave-api.schema.json`"
    );
}

#[test]
fn schema_covers_ide_entry_points() {
    let schema = api_schema();
    let defs = schema["$defs"].as_object().expect("$defs object");
    for name in [
        "HeadlessHandshake",
        "HealthResponse",
        "SessionState",
        "AnalyzeOptions",
        "RefreshRequest",
        "WatchResponse",
        "CliUpgradeRequest",
        "CliUpgradeResponse",
        "ReviewNote",
        "ReviewNoteDraft",
        "StartContext",
        "StartRequest",
        "ForkContextRequest",
        "ForkContextPreview",
        "VerificationVersionRequest",
        "PreviewRequest",
        "StartPreview",
        "RepoDetail",
        "ProviderModels",
        "GroupItem",
        "RecentReviewItem",
        "RenameRecentReviewRequest",
        "RenameRecentReviewResponse",
        "DeleteRecentReviewResponse",
        "OpenPr",
    ] {
        assert!(defs.contains_key(name), "missing {name}");
    }
}

#[test]
fn handshake_round_trips_json_line() {
    let line = r#"{"api_version":1,"server_version":"0.1.0","port":1234,"base_url":"http://127.0.0.1:1234","token":"t","pid":7}"#;
    let parsed: HeadlessHandshake = serde_json::from_str(line).unwrap();
    assert_eq!(serde_json::to_string(&parsed).unwrap(), line);
}
