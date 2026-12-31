use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use hunkweave_core::Config;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::cli_adapter::{CliKind, ProcessGroupGuard};
use crate::provider::find_executable_on_path;

/// Validates a model identifier supplied via config, CLI, or HTTP API.
/// Rejects empty values, leading `-` (CLI flag injection), whitespace, and control characters.
pub fn is_valid_model_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-' | '[' | ']'))
}

/// Returns true when `effort` is a recognized reasoning effort level (or `"auto"`/`"default"`).
pub fn is_valid_effort(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "low" | "medium" | "high" | "xhigh" | "auto" | "default"
    )
}

/// Normalizes an optional reasoning effort setting, dropping empty, `"auto"`, or `"default"`.
pub fn normalize_effort(raw: Option<&str>) -> Option<String> {
    let lower = raw?.trim().to_ascii_lowercase();
    match lower.as_str() {
        "low" | "medium" | "high" | "xhigh" => Some(lower),
        _ => None,
    }
}

/// Returns true when an `agy` model ID already encodes an effort level suffix
/// (e.g. `gemini-helium-medium`), where passing `--effort` triggers a CLI conflict.
pub fn model_has_effort_suffix(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    ["-low", "-medium", "-high", "-xhigh"]
        .iter()
        .any(|suffix| lower.ends_with(suffix))
}

const MODEL_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(10);

use crate::cli_adapter::SESSION_MARKER_ENV;

/// One selectable model reported or suggested by a CLI provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Live model discovery result and usage guidance for one CLI provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schemars", derive(schemars::JsonSchema))]
pub struct ProviderModels {
    pub provider: String,
    pub available: bool,
    pub supports_live_list: bool,
    pub models: Vec<ModelInfo>,
    pub hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Strip ANSI CSI / OSC escape sequences and take the final carriage-return segment per line.
fn sanitize_cli_lines(raw: &str) -> Vec<String> {
    let mut cleaned = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        cleaned.push(ch);
    }

    cleaned
        .lines()
        .map(|line| line.rsplit('\r').next().unwrap_or(line).trim().to_string())
        .filter(|line| !line.is_empty())
        .collect()
}

fn is_model_id_token(token: &str) -> bool {
    let Some(first) = token.chars().next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    if token.ends_with(':') || token.ends_with('.') || token.ends_with(',') {
        return false;
    }
    token
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-' | '[' | ']'))
}

fn is_header_or_status_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.starts_with("fetching ")
        || lower.starts_with("loading ")
        || lower.starts_with("available models")
        || lower.starts_with("no models")
        || lower.starts_with("error:")
        || lower.starts_with("usage:")
        || line.chars().all(|c| matches!(c, '-' | '=' | '_' | ' '))
        || (lower.starts_with("id ") && lower.contains("name"))
        || (lower.starts_with("model ")
            && (lower.contains("description") || lower.contains("name")))
}

/// Parses `agy models` (and tabular `<id>   <Label>`) CLI output into model options.
pub fn parse_agy_models_output(raw: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for line in sanitize_cli_lines(raw) {
        if is_header_or_status_line(&line) {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let Some(id) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !is_model_id_token(id) {
            continue;
        }
        let rest = parts.next().map(str::trim).unwrap_or("");
        // Require either a slug-like ID (`-`, `.`, `/`, `_`) or multi-space separation so plain prose is skipped.
        let looks_like_slug =
            id.contains('-') || id.contains('.') || id.contains('/') || id.contains('_');
        let tabular_gap = line
            .get(id.len()..)
            .is_some_and(|tail| tail.starts_with("  ") || tail.starts_with('\t'));
        if !looks_like_slug && !tabular_gap {
            continue;
        }

        if seen.insert(id.to_string()) {
            let label = if rest.is_empty() {
                id.to_string()
            } else {
                rest.to_string()
            };
            out.push(ModelInfo {
                id: id.to_string(),
                label,
                detail: None,
            });
        }
    }

    out
}

/// Extracts `--model` description text and any explicit alias/example tokens mentioned by `--help`.
pub fn parse_cli_help_models(raw: &str) -> (Vec<ModelInfo>, Option<String>) {
    let lines = sanitize_cli_lines(raw);
    let mut summary_parts = Vec::new();

    for (idx, line) in lines.iter().enumerate() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("--model") {
            summary_parts.push(line.clone());
            for next in lines.iter().skip(idx + 1).take(2) {
                if next.starts_with('-') {
                    break;
                }
                summary_parts.push(next.clone());
            }
            break;
        }
    }

    if summary_parts.is_empty() {
        return (Vec::new(), None);
    }

    let summary = summary_parts.join(" ");
    let mut seen = HashSet::new();
    let mut models = Vec::new();

    // Extract single-quoted or backticked aliases mentioned inside the CLI's own `--model` help text
    // (e.g. `'sonnet'` or `'opus'`), avoiding speculative hardcoded versions.
    for quote in ['\'', '`', '"'] {
        let mut rest = summary.as_str();
        while let Some(start) = rest.find(quote) {
            let after = &rest[start + quote.len_utf8()..];
            let Some(end) = after.find(quote) else {
                break;
            };
            let candidate = after[..end].trim();
            if is_model_id_token(candidate)
                && candidate.len() >= 3
                && !matches!(
                    candidate.to_ascii_lowercase().as_str(),
                    "model" | "text" | "json"
                )
                && seen.insert(candidate.to_string())
            {
                models.push(ModelInfo {
                    id: candidate.to_string(),
                    label: candidate.to_string(),
                    detail: Some("Alias/example from --help".to_string()),
                });
            }
            rest = &after[end + quote.len_utf8()..];
        }
    }

    (models, Some(summary))
}

fn configured_cli_bin(provider: CliKind, config: &Config) -> String {
    match provider {
        CliKind::Claude => config.claude_bin.clone(),
        CliKind::Codex => config.codex_bin.clone(),
        CliKind::Agy => config.agy_bin.clone(),
        CliKind::Copilot => config.copilot_bin.clone(),
    }
}

async fn run_cli_query(
    provider: CliKind,
    bin: &PathBuf,
    args: &[&str],
) -> Result<(i32, String, String), String> {
    let sandbox_dir = tempfile::TempDir::new().map_err(|err| {
        format!(
            "failed to create sandbox dir for `{}`: {err}",
            bin.display()
        )
    })?;
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(sandbox_dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    for key in SESSION_MARKER_ENV {
        cmd.env_remove(key);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to launch `{}`: {err}", bin.display()))?;
    let mut group = ProcessGroupGuard::new(child.id());
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();
    let (auth_tx, auth_rx) = tokio::sync::oneshot::channel::<()>();
    let auth_tx = std::sync::Arc::new(std::sync::Mutex::new(Some(auth_tx)));
    let auth_tx_out = std::sync::Arc::clone(&auth_tx);
    let auth_tx_err = std::sync::Arc::clone(&auth_tx);

    let io_fut = async move {
        let stdout_fut = async move {
            let mut lines_out = Vec::new();
            if let Some(stdout) = stdout_handle {
                let mut lines = BufReader::new(stdout).lines();
                while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
                    if crate::cli_adapter::detect_auth_required_line(line.trim())
                        && let Some(tx) = auth_tx_out.lock().ok().and_then(|mut g| g.take())
                    {
                        let _ = tx.send(());
                    }
                    lines_out.push(line);
                }
            }
            Ok::<Vec<String>, String>(lines_out)
        };
        let stderr_fut = async move {
            let mut lines_out = Vec::new();
            if let Some(stderr) = stderr_handle {
                let mut lines = BufReader::new(stderr).lines();
                while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
                    if crate::cli_adapter::detect_auth_required_line(line.trim())
                        && let Some(tx) = auth_tx_err.lock().ok().and_then(|mut g| g.take())
                    {
                        let _ = tx.send(());
                    }
                    lines_out.push(line);
                }
            }
            Ok::<Vec<String>, String>(lines_out)
        };
        let run_fut = async { tokio::join!(stdout_fut, stderr_fut, child.wait()) };
        let (stdout_res, stderr_res, status_res) = tokio::select! {
            res = run_fut => res,
            Ok(()) = auth_rx => {
                return Err(auth_required_message(provider));
            }
        };
        let status = status_res
            .map_err(|err| format!("failed while running `{}`: {err}", bin.display()))?;
        let stdout = stdout_res?.join("\n");
        let stderr = stderr_res?.join("\n");
        let code = status.code().unwrap_or(-1);
        Ok((code, stdout, stderr))
    };

    let result = match tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, io_fut).await {
        Ok(inner) => inner,
        Err(_) => {
            group.kill();
            return Err(format!(
                "timed out after {}s waiting for `{}`",
                MODEL_DISCOVERY_TIMEOUT.as_secs(),
                bin.display()
            ));
        }
    };
    if result.is_ok() {
        group.disarm();
    } else {
        group.kill();
    }
    result
}

fn auth_required_message(provider: CliKind) -> String {
    format!(
        "{} requires authentication. Run `{}` in your terminal to sign in, then retry.",
        provider.as_str(),
        provider.login_command()
    )
}

fn trim_error_detail(stderr: &str, stdout: &str) -> String {
    let detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    let clean = sanitize_cli_lines(detail).join(" ");
    let mut truncated: String = clean.chars().take(240).collect();
    if clean.chars().count() > 240 {
        truncated.push_str("...");
    }
    if truncated.is_empty() {
        "CLI returned no output".to_string()
    } else {
        truncated
    }
}

fn push_unique_model(out: &mut Vec<ModelInfo>, seen: &mut HashSet<String>, item: ModelInfo) {
    if is_valid_model_id(&item.id) && seen.insert(item.id.clone()) {
        out.push(item);
    }
}

/// Parses Codex `model/list` JSON-RPC responses or `~/.codex/models_cache.json` payloads.
pub fn parse_codex_models_json(val: &serde_json::Value) -> Vec<ModelInfo> {
    let arr = val
        .get("result")
        .and_then(|r| r.get("data").or_else(|| r.get("models")))
        .or_else(|| val.get("data"))
        .or_else(|| val.get("models"))
        .and_then(|v| v.as_array());
    let Some(entries) = arr else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        if let Some(id_str) = entry.as_str() {
            let trimmed = id_str.trim();
            push_unique_model(
                &mut out,
                &mut seen,
                ModelInfo {
                    id: trimmed.to_string(),
                    label: trimmed.to_string(),
                    detail: None,
                },
            );
            continue;
        }
        let Some(obj) = entry.as_object() else {
            continue;
        };
        if let Some(vis) = obj.get("visibility").and_then(|v| v.as_str())
            && matches!(vis.to_ascii_lowercase().as_str(), "hide" | "none")
        {
            continue;
        }
        let Some(raw_id) = obj
            .get("id")
            .or_else(|| obj.get("slug"))
            .or_else(|| obj.get("model"))
            .and_then(|v| v.as_str())
        else {
            continue;
        };
        let id = raw_id.trim();
        let label = obj
            .get("displayName")
            .or_else(|| obj.get("display_name"))
            .or_else(|| obj.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let detail = obj
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        push_unique_model(
            &mut out,
            &mut seen,
            ModelInfo {
                id: id.to_string(),
                label,
                detail,
            },
        );
    }

    out
}

/// Extracts `model = "..."` settings from Codex `config.toml` (root and `[profiles.*]`).
pub fn parse_codex_config_models(raw_toml: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut current_section: Option<String> = None;

    for raw_line in raw_toml.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            current_section = Some(line[1..line.len() - 1].trim().to_string());
            continue;
        }
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != "model" {
            continue;
        }
        let val_trimmed = val.trim();
        let unquoted = val_trimmed
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| {
                val_trimmed
                    .strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
            })
            .unwrap_or(val_trimmed)
            .trim();
        if !is_valid_model_id(unquoted) {
            continue;
        }
        let detail = match current_section.as_deref() {
            Some(sec) => format!("Configured in Codex [{sec}]"),
            None => "Configured default in Codex config.toml".to_string(),
        };
        push_unique_model(
            &mut out,
            &mut seen,
            ModelInfo {
                id: unquoted.to_string(),
                label: unquoted.to_string(),
                detail: Some(detail),
            },
        );
    }

    out
}

/// Extracts `model` and `availableModels` entries from Claude Code JSON config files.
pub fn parse_claude_settings_models(raw_json: &str) -> Vec<ModelInfo> {
    parse_claude_config_models(raw_json, "Claude settings.json")
}

fn parse_claude_config_models(raw_json: &str, source_label: &str) -> Vec<ModelInfo> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw_json) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for key in ["model", "defaultModel"] {
        if let Some(model) = val.get(key).and_then(|v| v.as_str()).map(str::trim) {
            push_unique_model(
                &mut out,
                &mut seen,
                ModelInfo {
                    id: model.to_string(),
                    label: format!("{model} (configured default)"),
                    detail: Some(format!("Configured in {source_label}")),
                },
            );
        }
    }
    if let Some(avail) = val.get("availableModels").and_then(|v| v.as_array()) {
        for item in avail {
            if let Some(m) = item.as_str().map(str::trim) {
                push_unique_model(
                    &mut out,
                    &mut seen,
                    ModelInfo {
                        id: m.to_string(),
                        label: m.to_string(),
                        detail: Some(format!("Configured in {source_label}")),
                    },
                );
            }
        }
    }

    out
}

/// Parses models returned by Claude Code's stream-json control protocol (`initialize` / `supported_models`).
pub fn parse_claude_control_models_json(val: &serde_json::Value) -> Vec<ModelInfo> {
    let arr = val
        .get("response")
        .and_then(|r| {
            r.get("response")
                .and_then(|inner| {
                    inner
                        .get("models")
                        .or_else(|| inner.get("supported_models"))
                        .or_else(|| inner.get("availableModels"))
                })
                .or_else(|| r.get("models"))
                .or_else(|| r.get("supported_models"))
                .or_else(|| r.get("availableModels"))
        })
        .or_else(|| val.get("models"))
        .or_else(|| val.get("supported_models"))
        .and_then(|v| v.as_array());

    let mut seen = HashSet::new();
    let mut out = Vec::new();

    if let Some(entries) = arr {
        for entry in entries {
            if let Some(id_str) = entry.as_str().map(str::trim) {
                push_unique_model(
                    &mut out,
                    &mut seen,
                    ModelInfo {
                        id: id_str.to_string(),
                        label: id_str.to_string(),
                        detail: None,
                    },
                );
                continue;
            }
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let Some(id) = obj
                .get("value")
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("model"))
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
            else {
                continue;
            };
            let label = obj
                .get("displayName")
                .or_else(|| obj.get("display_name"))
                .or_else(|| obj.get("label"))
                .or_else(|| obj.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let detail = obj
                .get("description")
                .or_else(|| obj.get("detail"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            push_unique_model(
                &mut out,
                &mut seen,
                ModelInfo {
                    id: id.to_string(),
                    label,
                    detail,
                },
            );
        }
        return out;
    }

    if val.get("type").and_then(|v| v.as_str()) == Some("system")
        && let Some(model) = val.get("model").and_then(|v| v.as_str()).map(str::trim)
    {
        push_unique_model(
            &mut out,
            &mut seen,
            ModelInfo {
                id: model.to_string(),
                label: model.to_string(),
                detail: Some("Reported by Claude session init".to_string()),
            },
        );
    }

    out
}

/// Parses selectable models returned by Copilot CLI's ACP `session/new` response.
pub fn parse_copilot_acp_models_json(val: &serde_json::Value) -> Vec<ModelInfo> {
    let arr = val
        .get("result")
        .and_then(|r| {
            r.get("models")
                .and_then(|m| {
                    m.get("availableModels")
                        .or_else(|| m.get("models"))
                        .or_else(|| m.as_array().map(|_| m))
                })
                .or_else(|| r.get("availableModels"))
        })
        .or_else(|| val.get("availableModels"))
        .or_else(|| val.get("models"))
        .and_then(|v| v.as_array());
    let Some(entries) = arr else {
        return Vec::new();
    };

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for entry in entries {
        if let Some(id_str) = entry.as_str().map(str::trim) {
            push_unique_model(
                &mut out,
                &mut seen,
                ModelInfo {
                    id: id_str.to_string(),
                    label: id_str.to_string(),
                    detail: None,
                },
            );
            continue;
        }
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(id) = obj
            .get("modelId")
            .or_else(|| obj.get("id"))
            .or_else(|| obj.get("model"))
            .and_then(|v| v.as_str())
            .map(str::trim)
        else {
            continue;
        };
        let label = obj
            .get("name")
            .or_else(|| obj.get("displayName"))
            .or_else(|| obj.get("display_name"))
            .or_else(|| obj.get("label"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let detail = obj
            .get("description")
            .or_else(|| obj.get("detail"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        push_unique_model(
            &mut out,
            &mut seen,
            ModelInfo {
                id: id.to_string(),
                label,
                detail,
            },
        );
    }

    out
}

fn home_subdir(env_override: Option<&str>, fallback_rel: &str) -> Option<PathBuf> {
    if let Some(key) = env_override
        && let Some(val) = std::env::var_os(key)
        && !val.is_empty()
    {
        return Some(PathBuf::from(val));
    }
    hunkweave_core::config::user_home_dir().map(|home| home.join(fallback_rel))
}

fn read_codex_models_cache() -> Vec<ModelInfo> {
    let Some(dir) = home_subdir(Some("CODEX_HOME"), ".codex") else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(dir.join("models_cache.json")) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    parse_codex_models_json(&val)
}

fn read_codex_config_models() -> Vec<ModelInfo> {
    let Some(dir) = home_subdir(Some("CODEX_HOME"), ".codex") else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(dir.join("config.toml")) else {
        return Vec::new();
    };
    parse_codex_config_models(&raw)
}

fn read_claude_configured_models() -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for (env_key, label_suffix) in [
        ("ANTHROPIC_MODEL", "active env"),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", "sonnet env override"),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", "opus env override"),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "haiku env override"),
    ] {
        if let Ok(raw) = std::env::var(env_key) {
            let trimmed = raw.trim();
            if is_valid_model_id(trimmed) {
                push_unique_model(
                    &mut out,
                    &mut seen,
                    ModelInfo {
                        id: trimmed.to_string(),
                        label: format!("{trimmed} ({label_suffix})"),
                        detail: Some(format!("From {env_key}")),
                    },
                );
            }
        }
    }

    if let Some(dir) = home_subdir(Some("CLAUDE_CONFIG_DIR"), ".claude") {
        for filename in ["settings.json", "settings.local.json"] {
            if let Ok(raw) = std::fs::read_to_string(dir.join(filename)) {
                for item in parse_claude_config_models(&raw, &format!("Claude {filename}")) {
                    push_unique_model(&mut out, &mut seen, item);
                }
            }
        }
    }

    if let Some(home) = hunkweave_core::config::user_home_dir()
        && let Ok(raw) = std::fs::read_to_string(home.join(".claude.json"))
    {
        for item in parse_claude_config_models(&raw, "~/.claude.json") {
            push_unique_model(&mut out, &mut seen, item);
        }
    }

    out
}

fn read_copilot_config_models() -> Vec<ModelInfo> {
    let Some(dir) = home_subdir(Some("COPILOT_HOME"), ".copilot") else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(dir.join("settings.json")) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(model) = val.get("model").and_then(|v| v.as_str()).map(str::trim) {
        push_unique_model(
            &mut out,
            &mut seen,
            ModelInfo {
                id: model.to_string(),
                label: format!("{model} (configured default)"),
                detail: Some("Configured in Copilot settings.json".to_string()),
            },
        );
    }
    if let Some(avail) = val.get("availableModels").and_then(|v| v.as_array()) {
        for item in avail {
            if let Some(m) = item.as_str().map(str::trim) {
                push_unique_model(
                    &mut out,
                    &mut seen,
                    ModelInfo {
                        id: m.to_string(),
                        label: m.to_string(),
                        detail: Some("Configured in Copilot settings.json".to_string()),
                    },
                );
            }
        }
    }
    out
}

fn spawn_stderr_drain(
    stderr: Option<tokio::process::ChildStderr>,
) -> (
    tokio::task::JoinHandle<Vec<String>>,
    tokio::sync::oneshot::Receiver<String>,
) {
    let (auth_tx, auth_rx) = tokio::sync::oneshot::channel::<String>();
    let handle = tokio::spawn(async move {
        let mut lines_out = Vec::new();
        let mut auth_tx = Some(auth_tx);
        if let Some(stderr) = stderr {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if crate::cli_adapter::detect_auth_required_line(trimmed)
                    && let Some(tx) = auth_tx.take()
                {
                    let _ = tx.send(trimmed.to_string());
                }
                if lines_out.len() < 64 {
                    lines_out.push(line);
                }
            }
        }
        lines_out
    });
    (handle, auth_rx)
}

async fn finish_stderr_detail(handle: tokio::task::JoinHandle<Vec<String>>) -> String {
    match tokio::time::timeout(Duration::from_millis(200), handle).await {
        Ok(Ok(lines)) => lines.join("\n"),
        _ => String::new(),
    }
}

fn json_error_mentions_auth(err: &serde_json::Value) -> bool {
    let text = err.to_string();
    crate::cli_adapter::detect_auth_required_line(&text)
}

/// Queries Codex's `app-server` JSON-RPC `model/list` endpoint with sequential handshake and pagination.
async fn query_codex_app_server_models(bin: &Path) -> Result<Vec<ModelInfo>, String> {
    let sandbox_dir = tempfile::TempDir::new().map_err(|err| {
        format!(
            "failed to create sandbox dir for `{}`: {err}",
            bin.display()
        )
    })?;
    let mut cmd = Command::new(bin);
    cmd.arg("app-server")
        .current_dir(sandbox_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    for key in SESSION_MARKER_ENV {
        cmd.env_remove(key);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to launch `{}` app-server: {err}", bin.display()))?;
    let mut group = ProcessGroupGuard::new(child.id());

    let Some(mut stdin) = child.stdin.take() else {
        return Err("codex app-server stdin unavailable".to_string());
    };
    let Some(stdout) = child.stdout.take() else {
        return Err("codex app-server stdout unavailable".to_string());
    };
    let (stderr_handle, mut auth_rx) = spawn_stderr_drain(child.stderr.take());

    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": {
                "name": "hunkweave",
                "version": env!("CARGO_PKG_VERSION"),
            }
        }
    })
    .to_string();
    let initialized_notif = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
    })
    .to_string();

    let mut reader = BufReader::new(stdout).lines();
    let result = tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, async {
        stdin
            .write_all(format!("{init_req}\n").as_bytes())
            .await
            .map_err(|e| format!("failed writing initialize to codex app-server: {e}"))?;
        let _ = stdin.flush().await;

        // Wait for initialize response (id: 1) before sending notifications/initialized and model/list.
        loop {
            tokio::select! {
                Ok(_line) = &mut auth_rx => {
                    return Err(auth_required_message(CliKind::Codex));
                }
                next = reader.next_line() => {
                    let Some(line) = next.map_err(|e| e.to_string())? else {
                        return Err("codex app-server closed before initialize response".to_string());
                    };
                    let trimmed = line.trim();
                    if crate::cli_adapter::detect_auth_required_line(trimmed) {
                        return Err(auth_required_message(CliKind::Codex));
                    }
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(|v| v.as_i64()) != Some(1) {
                        continue;
                    }
                    if let Some(err) = val.get("error") {
                        if json_error_mentions_auth(err) {
                            return Err(auth_required_message(CliKind::Codex));
                        }
                        return Err(format!("codex app-server initialize error: {err}"));
                    }
                    break;
                }
            }
        }

        stdin
            .write_all(format!("{initialized_notif}\n").as_bytes())
            .await
            .map_err(|e| format!("failed writing notifications/initialized to codex app-server: {e}"))?;
        let _ = stdin.flush().await;

        let mut merged = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor: Option<String> = None;

        for page in 0..5_i64 {
            let req_id = 2 + page;
            let mut params = serde_json::Map::new();
            params.insert("limit".to_string(), serde_json::json!(100));
            if let Some(ref cur) = cursor {
                params.insert("cursor".to_string(), serde_json::Value::String(cur.clone()));
            }
            let list_req = serde_json::json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "model/list",
                "params": params,
            })
            .to_string();
            stdin
                .write_all(format!("{list_req}\n").as_bytes())
                .await
                .map_err(|e| format!("failed writing model/list to codex app-server: {e}"))?;
            let _ = stdin.flush().await;

            let next_cursor = loop {
                tokio::select! {
                    Ok(_line) = &mut auth_rx => {
                        return Err(auth_required_message(CliKind::Codex));
                    }
                    next = reader.next_line() => {
                        let Some(line) = next.map_err(|e| e.to_string())? else {
                            return Err("codex app-server closed before returning model/list".to_string());
                        };
                        let trimmed = line.trim();
                        if crate::cli_adapter::detect_auth_required_line(trimmed) {
                            return Err(auth_required_message(CliKind::Codex));
                        }
                        if !trimmed.starts_with('{') {
                            continue;
                        }
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                            continue;
                        };
                        if val.get("id").and_then(|v| v.as_i64()) != Some(req_id) {
                            continue;
                        }
                        if let Some(err) = val.get("error") {
                            if json_error_mentions_auth(err) {
                                return Err(auth_required_message(CliKind::Codex));
                            }
                            return Err(format!("codex app-server model/list error: {err}"));
                        }
                        for item in parse_codex_models_json(&val) {
                            push_unique_model(&mut merged, &mut seen, item);
                        }
                        break val
                            .get("result")
                            .and_then(|r| r.get("nextCursor"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                    }
                }
            };

            match next_cursor {
                Some(cur) if Some(&cur) != cursor.as_ref() => cursor = Some(cur),
                _ => break,
            }
        }

        Ok(merged)
    })
    .await;

    drop(stdin);
    group.kill();
    let _ = child.kill().await;
    let stderr_text = finish_stderr_detail(stderr_handle).await;

    match result {
        Ok(Ok(models)) => Ok(models),
        Ok(Err(err)) => {
            if !err.contains("requires authentication") && !stderr_text.trim().is_empty() {
                if stderr_text
                    .lines()
                    .any(crate::cli_adapter::detect_auth_required_line)
                {
                    return Err(auth_required_message(CliKind::Codex));
                }
                Err(format!("{err} ({})", trim_error_detail(&stderr_text, "")))
            } else {
                Err(err)
            }
        }
        Err(_) => Err(format!(
            "timed out after {}s waiting for `codex app-server` model/list",
            MODEL_DISCOVERY_TIMEOUT.as_secs()
        )),
    }
}

/// Queries Claude Code's stream-json control protocol for live supported models.
async fn query_claude_live_models(bin: &Path) -> Result<Vec<ModelInfo>, String> {
    let sandbox_dir = tempfile::TempDir::new().map_err(|err| {
        format!(
            "failed to create sandbox dir for `{}`: {err}",
            bin.display()
        )
    })?;
    let mut cmd = Command::new(bin);
    cmd.args([
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
    ])
    .current_dir(sandbox_dir.path())
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    for key in SESSION_MARKER_ENV {
        cmd.env_remove(key);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to launch `{}` stream-json probe: {err}", bin.display()))?;
    let mut group = ProcessGroupGuard::new(child.id());

    let Some(mut stdin) = child.stdin.take() else {
        return Err("claude stream-json stdin unavailable".to_string());
    };
    let Some(stdout) = child.stdout.take() else {
        return Err("claude stream-json stdout unavailable".to_string());
    };
    let (stderr_handle, mut auth_rx) = spawn_stderr_drain(child.stderr.take());

    let init_req = serde_json::json!({
        "type": "control_request",
        "request_id": "hw-init",
        "request": { "subtype": "initialize" }
    })
    .to_string();
    let models_req = serde_json::json!({
        "type": "control_request",
        "request_id": "hw-models",
        "request": { "subtype": "supported_models" }
    })
    .to_string();

    let mut reader = BufReader::new(stdout).lines();
    let result = tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, async {
        stdin
            .write_all(format!("{init_req}\n").as_bytes())
            .await
            .map_err(|e| format!("failed writing initialize control request to claude: {e}"))?;
        let _ = stdin.flush().await;

        let mut merged = Vec::new();
        let mut seen = HashSet::new();
        let mut requested_models = false;
        let mut last_err: Option<String> = None;

        loop {
            tokio::select! {
                Ok(_line) = &mut auth_rx => {
                    return Err(auth_required_message(CliKind::Claude));
                }
                next = reader.next_line() => {
                    let Some(line) = next.map_err(|e| e.to_string())? else {
                        break;
                    };
                    let trimmed = line.trim();
                    if crate::cli_adapter::detect_auth_required_line(trimmed) {
                        return Err(auth_required_message(CliKind::Claude));
                    }
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    let parsed = parse_claude_control_models_json(&val);
                    for item in parsed {
                        push_unique_model(&mut merged, &mut seen, item);
                    }
                    if val.get("type").and_then(|v| v.as_str()) == Some("control_response") {
                        let req_id = val
                            .get("response")
                            .and_then(|r| r.get("request_id"))
                            .or_else(|| val.get("request_id"))
                            .and_then(|v| v.as_str());
                        let subtype = val
                            .get("response")
                            .and_then(|r| r.get("subtype"))
                            .and_then(|v| v.as_str());
                        if subtype == Some("error") {
                            let err_val = val
                                .get("response")
                                .and_then(|r| r.get("error"))
                                .unwrap_or(&val);
                            if json_error_mentions_auth(err_val) {
                                return Err(auth_required_message(CliKind::Claude));
                            }
                            last_err = Some(trim_error_detail(&err_val.to_string(), ""));
                        }
                        if req_id == Some("hw-init") {
                            if !merged.is_empty() && val.get("response").and_then(|r| r.get("response").or(Some(r))).is_some() {
                                break;
                            }
                            if !requested_models {
                                requested_models = true;
                                stdin
                                    .write_all(format!("{models_req}\n").as_bytes())
                                    .await
                                    .map_err(|e| format!("failed writing supported_models request to claude: {e}"))?;
                                let _ = stdin.flush().await;
                                continue;
                            }
                        }
                        if req_id == Some("hw-models") {
                            break;
                        }
                    }
                }
            }
        }

        if !merged.is_empty() {
            Ok(merged)
        } else {
            Err(last_err.unwrap_or_else(|| {
                "claude control protocol did not return a live model list".to_string()
            }))
        }
    })
    .await;

    drop(stdin);
    group.kill();
    let _ = child.kill().await;
    let stderr_text = finish_stderr_detail(stderr_handle).await;

    match result {
        Ok(Ok(models)) => Ok(models),
        Ok(Err(err)) => {
            if !err.contains("requires authentication") && !stderr_text.trim().is_empty() {
                if stderr_text
                    .lines()
                    .any(crate::cli_adapter::detect_auth_required_line)
                {
                    return Err(auth_required_message(CliKind::Claude));
                }
                Err(format!("{err} ({})", trim_error_detail(&stderr_text, "")))
            } else {
                Err(err)
            }
        }
        Err(_) => Err(format!(
            "timed out after {}s waiting for `claude` live model discovery",
            MODEL_DISCOVERY_TIMEOUT.as_secs()
        )),
    }
}

/// Queries Copilot CLI's ACP server (`copilot --acp`) via `initialize` + `session/new`.
async fn query_copilot_acp_models(bin: &Path) -> Result<Vec<ModelInfo>, String> {
    let sandbox_dir = tempfile::TempDir::new().map_err(|err| {
        format!(
            "failed to create sandbox dir for `{}`: {err}",
            bin.display()
        )
    })?;
    let mut cmd = Command::new(bin);
    cmd.arg("--acp")
        .current_dir(sandbox_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    for key in SESSION_MARKER_ENV {
        cmd.env_remove(key);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to launch `{}` --acp: {err}", bin.display()))?;
    let mut group = ProcessGroupGuard::new(child.id());

    let Some(mut stdin) = child.stdin.take() else {
        return Err("copilot --acp stdin unavailable".to_string());
    };
    let Some(stdout) = child.stdout.take() else {
        return Err("copilot --acp stdout unavailable".to_string());
    };
    let (stderr_handle, mut auth_rx) = spawn_stderr_drain(child.stderr.take());

    let init_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": {
                "name": "hunkweave",
                "version": env!("CARGO_PKG_VERSION"),
            }
        }
    })
    .to_string();
    let session_req = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": {
            "cwd": sandbox_dir.path().to_string_lossy(),
            "mcpServers": [],
        }
    })
    .to_string();

    let mut reader = BufReader::new(stdout).lines();
    let result = tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, async {
        stdin
            .write_all(format!("{init_req}\n").as_bytes())
            .await
            .map_err(|e| format!("failed writing initialize to copilot --acp: {e}"))?;
        let _ = stdin.flush().await;

        loop {
            tokio::select! {
                Ok(_line) = &mut auth_rx => {
                    return Err(auth_required_message(CliKind::Copilot));
                }
                next = reader.next_line() => {
                    let Some(line) = next.map_err(|e| e.to_string())? else {
                        return Err("copilot --acp closed before initialize response".to_string());
                    };
                    let trimmed = line.trim();
                    if crate::cli_adapter::detect_auth_required_line(trimmed) {
                        return Err(auth_required_message(CliKind::Copilot));
                    }
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(|v| v.as_i64()) != Some(1) {
                        continue;
                    }
                    if let Some(err) = val.get("error") {
                        if json_error_mentions_auth(err) {
                            return Err(auth_required_message(CliKind::Copilot));
                        }
                        return Err(format!("copilot --acp initialize error: {err}"));
                    }
                    break;
                }
            }
        }

        stdin
            .write_all(format!("{session_req}\n").as_bytes())
            .await
            .map_err(|e| format!("failed writing session/new to copilot --acp: {e}"))?;
        let _ = stdin.flush().await;

        loop {
            tokio::select! {
                Ok(_line) = &mut auth_rx => {
                    return Err(auth_required_message(CliKind::Copilot));
                }
                next = reader.next_line() => {
                    let Some(line) = next.map_err(|e| e.to_string())? else {
                        return Err("copilot --acp closed before returning session/new".to_string());
                    };
                    let trimmed = line.trim();
                    if crate::cli_adapter::detect_auth_required_line(trimmed) {
                        return Err(auth_required_message(CliKind::Copilot));
                    }
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    if val.get("id").and_then(|v| v.as_i64()) != Some(2) {
                        continue;
                    }
                    if let Some(err) = val.get("error") {
                        if json_error_mentions_auth(err) {
                            return Err(auth_required_message(CliKind::Copilot));
                        }
                        return Err(format!("copilot --acp session/new error: {err}"));
                    }
                    let models = parse_copilot_acp_models_json(&val);
                    if models.is_empty() {
                        return Err("copilot --acp session/new returned no selectable models".to_string());
                    }
                    return Ok(models);
                }
            }
        }
    })
    .await;

    drop(stdin);
    group.kill();
    let _ = child.kill().await;
    let stderr_text = finish_stderr_detail(stderr_handle).await;

    match result {
        Ok(Ok(models)) => Ok(models),
        Ok(Err(err)) => {
            if !err.contains("requires authentication") && !stderr_text.trim().is_empty() {
                if stderr_text
                    .lines()
                    .any(crate::cli_adapter::detect_auth_required_line)
                {
                    return Err(auth_required_message(CliKind::Copilot));
                }
                Err(format!("{err} ({})", trim_error_detail(&stderr_text, "")))
            } else {
                Err(err)
            }
        }
        Err(_) => Err(format!(
            "timed out after {}s waiting for `copilot --acp` model list",
            MODEL_DISCOVERY_TIMEOUT.as_secs()
        )),
    }
}

/// Discovers selectable models and CLI flag hints dynamically from the installed provider CLI.
pub async fn discover_provider_models(provider: CliKind, config: &Config) -> ProviderModels {
    let provider_name = provider.as_str().to_string();
    let bin_name = configured_cli_bin(provider, config);
    let Some(bin_path) = find_executable_on_path(&bin_name) else {
        return ProviderModels {
            provider: provider_name.clone(),
            available: false,
            supports_live_list: false,
            models: Vec::new(),
            hint: format!(
                "`{bin_name}` is not installed or not on PATH. Leave blank for default or install `{provider_name}`."
            ),
            source: None,
            error: Some(format!("binary `{bin_name}` not found on PATH")),
        };
    };

    match provider {
        CliKind::Agy => match run_cli_query(provider, &bin_path, &["models"]).await {
            Ok((0, stdout, _stderr)) => {
                let models = parse_agy_models_output(&stdout);
                let hint = if models.is_empty() {
                    "No models were returned by `agy models`. Leave blank for CLI default or type a model ID manually.".to_string()
                } else {
                    format!(
                        "Loaded {} model(s) live from `agy models`. Leave blank for CLI default or type any model ID.",
                        models.len()
                    )
                };
                ProviderModels {
                    provider: provider_name,
                    available: true,
                    supports_live_list: true,
                    models,
                    hint,
                    source: Some("agy models".to_string()),
                    error: None,
                }
            }
            Ok((code, stdout, stderr)) => {
                let auth_detected = stderr
                    .lines()
                    .chain(stdout.lines())
                    .any(crate::cli_adapter::detect_auth_required_line);
                let error = if auth_detected {
                    auth_required_message(provider)
                } else {
                    let msg = trim_error_detail(&stderr, &stdout);
                    format!("`agy models` exited with status {code}: {msg}")
                };
                ProviderModels {
                    provider: provider_name,
                    available: true,
                    supports_live_list: true,
                    models: Vec::new(),
                    hint: "Could not load `agy models`; leave blank for CLI default or enter a model ID manually.".to_string(),
                    source: Some("agy models".to_string()),
                    error: Some(error),
                }
            }
            Err(err) => ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: true,
                models: Vec::new(),
                hint: "Could not query `agy models`; leave blank for CLI default or enter a model ID manually.".to_string(),
                source: Some("agy models".to_string()),
                error: Some(err),
            },
        },
        CliKind::Codex => {
            let mut merged = Vec::new();
            let mut seen = HashSet::new();
            let config_models = read_codex_config_models();

            let live_err = match query_codex_app_server_models(&bin_path).await {
                Ok(live) if !live.is_empty() => {
                    for item in live.into_iter().chain(config_models) {
                        push_unique_model(&mut merged, &mut seen, item);
                    }
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        hint: format!(
                            "Loaded {} model(s) live from `codex app-server`. Leave blank for CLI default or type any model ID.",
                            merged.len()
                        ),
                        models: merged,
                        source: Some("codex app-server (model/list)".to_string()),
                        error: None,
                    };
                }
                Ok(_) => Some("codex app-server returned no selectable models".to_string()),
                Err(err) if err.contains("requires authentication") => {
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        models: Vec::new(),
                        hint: "Codex requires sign-in to list models. Leave blank for CLI default or enter a model ID manually after signing in.".to_string(),
                        source: Some("codex app-server (model/list)".to_string()),
                        error: Some(err),
                    };
                }
                Err(err) => Some(err),
            };

            let cached = read_codex_models_cache();
            if !cached.is_empty() {
                for item in cached.into_iter().chain(config_models) {
                    push_unique_model(&mut merged, &mut seen, item);
                }
                return ProviderModels {
                    provider: provider_name,
                    available: true,
                    supports_live_list: true,
                    hint: format!(
                        "Loaded {} model(s) from `~/.codex/models_cache.json`. Leave blank for CLI default or type any model ID.",
                        merged.len()
                    ),
                    models: merged,
                    source: Some("~/.codex/models_cache.json".to_string()),
                    error: live_err,
                };
            }

            match run_cli_query(provider, &bin_path, &["models"]).await {
                Ok((0, stdout, _)) => {
                    let cli_models = parse_agy_models_output(&stdout);
                    if !cli_models.is_empty() {
                        for item in cli_models.into_iter().chain(config_models) {
                            push_unique_model(&mut merged, &mut seen, item);
                        }
                        return ProviderModels {
                            provider: provider_name,
                            available: true,
                            supports_live_list: true,
                            hint: format!(
                                "Loaded {} model(s) live from `codex models`. Leave blank for CLI default or type any model ID.",
                                merged.len()
                            ),
                            models: merged,
                            source: Some("codex models".to_string()),
                            error: None,
                        };
                    }
                }
                Err(err) if err.contains("requires authentication") => {
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        models: Vec::new(),
                        hint: "Codex requires sign-in to list models.".to_string(),
                        source: Some("codex models".to_string()),
                        error: Some(err),
                    };
                }
                _ => {}
            }

            let help_probe = run_cli_query(provider, &bin_path, &["exec", "--help"]).await;
            let (help_models, help_line) = match help_probe {
                Ok((_, stdout, stderr)) => {
                    let combined = format!("{stdout}\n{stderr}");
                    parse_cli_help_models(&combined)
                }
                Err(_) => (Vec::new(), None),
            };
            for item in config_models.into_iter().chain(help_models) {
                push_unique_model(&mut merged, &mut seen, item);
            }
            let hint = match help_line {
                Some(line) if !merged.is_empty() => format!(
                    "Loaded {} configured model(s). Leave blank for CLI default or type any model ID. CLI help: {line}",
                    merged.len()
                ),
                Some(line) => format!(
                    "Could not query live Codex models; leave blank for CLI default or type a model ID. CLI help: {line}"
                ),
                None if !merged.is_empty() => format!(
                    "Loaded {} configured model(s) from `~/.codex/config.toml`. Leave blank for CLI default or type any model ID.",
                    merged.len()
                ),
                None => "Could not query live Codex models; leave blank for your CLI/profile default or type a Codex/OpenAI model ID.".to_string(),
            };
            ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: false,
                models: merged,
                hint,
                source: Some("codex config + --help".to_string()),
                error: live_err,
            }
        }
        CliKind::Claude => {
            let mut merged = Vec::new();
            let mut seen = HashSet::new();
            let config_models = read_claude_configured_models();

            let live_err = match query_claude_live_models(&bin_path).await {
                Ok(live) if !live.is_empty() => {
                    for item in live.into_iter().chain(config_models) {
                        push_unique_model(&mut merged, &mut seen, item);
                    }
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        hint: format!(
                            "Loaded {} model(s) live from `claude` control protocol. Leave blank for CLI default or type any model ID.",
                            merged.len()
                        ),
                        models: merged,
                        source: Some("claude stream-json (control protocol)".to_string()),
                        error: None,
                    };
                }
                Ok(_) => Some("claude control protocol returned no selectable models".to_string()),
                Err(err) if err.contains("requires authentication") => {
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        models: Vec::new(),
                        hint: "Claude requires sign-in to list models. Leave blank for CLI default or enter a model ID manually after signing in.".to_string(),
                        source: Some("claude stream-json (control protocol)".to_string()),
                        error: Some(err),
                    };
                }
                Err(err) => Some(err),
            };

            for item in config_models {
                push_unique_model(&mut merged, &mut seen, item);
            }

            let help_probe = run_cli_query(provider, &bin_path, &["--help"]).await;
            let (help_models, help_line) = match help_probe {
                Ok((_, stdout, stderr)) => {
                    let combined = format!("{stdout}\n{stderr}");
                    parse_cli_help_models(&combined)
                }
                Err(_) => (Vec::new(), None),
            };
            for item in help_models {
                push_unique_model(&mut merged, &mut seen, item);
            }

            let hint = match help_line {
                Some(line) if !merged.is_empty() => format!(
                    "Loaded {} model(s) from local Claude config and CLI help. Leave blank for CLI default or type any model ID. CLI help: {line}",
                    merged.len()
                ),
                Some(line) => format!(
                    "Could not query live Claude models; leave blank for CLI default or enter a model ID manually. CLI help: {line}"
                ),
                None if !merged.is_empty() => format!(
                    "Loaded {} model(s) from local Claude config. Leave blank for CLI default or type any model ID.",
                    merged.len()
                ),
                None => "Could not query live Claude models; leave blank for CLI default or enter a model ID manually.".to_string(),
            };
            ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: false,
                models: merged,
                hint,
                source: Some("claude config + --help".to_string()),
                error: live_err,
            }
        }
        CliKind::Copilot => {
            let mut merged = Vec::new();
            let mut seen = HashSet::new();
            let config_models = read_copilot_config_models();

            let live_err = match query_copilot_acp_models(&bin_path).await {
                Ok(live) if !live.is_empty() => {
                    for item in live.into_iter().chain(config_models) {
                        push_unique_model(&mut merged, &mut seen, item);
                    }
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        hint: format!(
                            "Loaded {} model(s) live from `copilot --acp`. Leave blank for CLI default or type any model ID.",
                            merged.len()
                        ),
                        models: merged,
                        source: Some("copilot --acp (session/new)".to_string()),
                        error: None,
                    };
                }
                Ok(_) => Some("copilot --acp returned no selectable models".to_string()),
                Err(err) if err.contains("requires authentication") => {
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        models: Vec::new(),
                        hint: "Copilot requires sign-in to list models. Leave blank for CLI default or enter a model ID manually after signing in.".to_string(),
                        source: Some("copilot --acp".to_string()),
                        error: Some(err),
                    };
                }
                Err(err) => Some(err),
            };

            for item in config_models {
                push_unique_model(&mut merged, &mut seen, item);
            }

            let help_probe = run_cli_query(provider, &bin_path, &["--help"]).await;
            let (help_models, help_line) = match help_probe {
                Ok((_, stdout, stderr)) => {
                    let combined = format!("{stdout}\n{stderr}");
                    parse_cli_help_models(&combined)
                }
                Err(_) => (Vec::new(), None),
            };
            for item in help_models {
                push_unique_model(&mut merged, &mut seen, item);
            }
            let hint = match help_line {
                Some(line) if !merged.is_empty() => format!(
                    "Loaded {} model(s) from local Copilot config and CLI help. Leave blank for CLI default or type any model ID. CLI help: {line}",
                    merged.len()
                ),
                Some(line) => format!(
                    "Could not query live Copilot models; leave blank for CLI default or enter a model ID manually. CLI help: {line}"
                ),
                None if !merged.is_empty() => format!(
                    "Loaded {} model(s) from local Copilot config. Leave blank for CLI default or type any model ID.",
                    merged.len()
                ),
                None => "Could not query live Copilot models; leave blank for CLI default or enter a model ID manually.".to_string(),
            };
            ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: false,
                models: merged,
                hint,
                source: Some("copilot config + --help".to_string()),
                error: live_err,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_agy_models_strips_ansi_and_spinner_lines() {
        let raw = concat!(
            "\r\x1b[2K⠋ Fetching available models...\r\x1b[2K\n",
            "MODEL                            NAME\n",
            "---\n",
            "gemini-4-neon-high               Gemini 4 Neon (High)\n",
            "claude-sonnet-next               Claude Sonnet Next\n",
            "gpt_5_codex                      GPT-5 Codex\n",
            "not a model sentence without tabular spacing\n",
        );

        let models = parse_agy_models_output(raw);
        assert_eq!(
            models,
            vec![
                ModelInfo {
                    id: "gemini-4-neon-high".to_string(),
                    label: "Gemini 4 Neon (High)".to_string(),
                    detail: None,
                },
                ModelInfo {
                    id: "claude-sonnet-next".to_string(),
                    label: "Claude Sonnet Next".to_string(),
                    detail: None,
                },
                ModelInfo {
                    id: "gpt_5_codex".to_string(),
                    label: "GPT-5 Codex".to_string(),
                    detail: None,
                },
            ]
        );
    }

    #[test]
    fn parse_cli_help_extracts_model_flag_line_and_aliases() {
        let help = "\
Options:
  -m, --model <model>    Model for the current session. Provide an alias for the
                         latest model (e.g. 'sonnet' or 'opus') or a full model ID
  -p, --print            Print response and exit
";
        let (models, summary) = parse_cli_help_models(help);
        assert!(summary.as_deref().unwrap_or("").contains("--model <model>"));
        assert_eq!(
            models.into_iter().map(|m| m.id).collect::<Vec<_>>(),
            vec!["sonnet".to_string(), "opus".to_string()]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discover_provider_models_queries_agy_and_claude_scripts() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let agy_bin = dir.path().join("fake-agy");
        std::fs::write(
            &agy_bin,
            "#!/bin/sh\nif [ \"$1\" = \"models\" ]; then\n  printf 'alpha-model  Alpha Model\\nbeta-model   Beta Model\\n'\nfi\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&agy_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&agy_bin, perms).unwrap();

        let claude_bin = dir.path().join("fake-claude");
        std::fs::write(
            &claude_bin,
            "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then\n  cat <<'EOF'\n  --model <model>  Alias such as 'alpha-alias' or 'beta-alias'\nEOF\n  exit 0\nfi\nif [ \"$1\" = \"--print\" ]; then\n  while IFS= read -r line; do\n    case \"$line\" in\n      *'hw-init'*) printf '{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"hw-init\",\"response\":{\"models\":[{\"value\":\"claude-live-1\",\"displayName\":\"Claude Live 1\",\"description\":\"Live model\"}]}}}\\n'; exit 0 ;;\n    esac\n  done\nfi\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&claude_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&claude_bin, perms).unwrap();

        let copilot_bin = dir.path().join("fake-copilot");
        std::fs::write(
            &copilot_bin,
            "#!/bin/sh\nif [ \"$1\" = \"--acp\" ]; then\n  while IFS= read -r line; do\n    case \"$line\" in\n      *'\"id\":1'*) printf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\\n' ;;\n      *'\"id\":2'*) printf '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"models\":{\"availableModels\":[{\"modelId\":\"copilot-live-1\",\"name\":\"Copilot Live 1\"}]}}}\\n'; exit 0 ;;\n    esac\n  done\nfi\n",
        )
        .unwrap();
        let mut copilot_perms = std::fs::metadata(&copilot_bin).unwrap().permissions();
        copilot_perms.set_mode(0o755);
        std::fs::set_permissions(&copilot_bin, copilot_perms).unwrap();

        let cfg = Config {
            agy_bin: agy_bin.to_string_lossy().to_string(),
            claude_bin: claude_bin.to_string_lossy().to_string(),
            copilot_bin: copilot_bin.to_string_lossy().to_string(),
            codex_bin: "/nonexistent-codex-bin-for-test".to_string(),
            ..Config::default()
        };

        let agy = discover_provider_models(CliKind::Agy, &cfg).await;
        assert!(agy.available);
        assert!(agy.supports_live_list);
        assert_eq!(agy.models.len(), 2);
        assert_eq!(agy.models[0].id, "alpha-model");

        let claude = discover_provider_models(CliKind::Claude, &cfg).await;
        assert!(claude.available);
        assert!(claude.supports_live_list);
        assert_eq!(
            claude.source.as_deref(),
            Some("claude stream-json (control protocol)")
        );
        assert!(claude.models.iter().any(|m| m.id == "claude-live-1"));
        assert!(!claude.models.iter().any(|m| m.id == "opusplan"));

        let copilot = discover_provider_models(CliKind::Copilot, &cfg).await;
        assert!(copilot.available);
        assert!(copilot.supports_live_list);
        assert_eq!(
            copilot.source.as_deref(),
            Some("copilot --acp (session/new)")
        );
        assert!(copilot.models.iter().any(|m| m.id == "copilot-live-1"));

        let codex_bin = dir.path().join("fake-codex");
        std::fs::write(
            &codex_bin,
            "#!/bin/sh\nif [ \"$1\" = \"app-server\" ]; then\n  saw_init=0\n  saw_notif=0\n  while IFS= read -r line; do\n    case \"$line\" in\n      *'\"id\":1'*) saw_init=1; printf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\\n' ;;\n      *'notifications/initialized'*) saw_notif=1 ;;\n      *'\"id\":2'*) if [ \"$saw_init\" != \"1\" ] || [ \"$saw_notif\" != \"1\" ]; then echo 'bad handshake order' >&2; exit 2; fi; printf '{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"data\":[{\"id\":\"gpt-page-1\",\"displayName\":\"GPT Page 1\",\"visibility\":\"list\"},{\"id\":\"hidden-exp\",\"visibility\":\"hide\"}],\"nextCursor\":\"p2\"}}\\n' ;;\n      *'\"id\":3'*) printf '{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"data\":[{\"id\":\"gpt-page-2\",\"displayName\":\"GPT Page 2\",\"visibility\":\"list\"}]}}\\n'; exit 0 ;;\n    esac\n  done\nfi\n",
        )
        .unwrap();
        let mut codex_perms = std::fs::metadata(&codex_bin).unwrap().permissions();
        codex_perms.set_mode(0o755);
        std::fs::set_permissions(&codex_bin, codex_perms).unwrap();

        let codex_cfg = Config {
            codex_bin: codex_bin.to_string_lossy().to_string(),
            ..Config::default()
        };
        let codex = discover_provider_models(CliKind::Codex, &codex_cfg).await;
        assert!(codex.available);
        assert!(codex.supports_live_list);
        assert_eq!(
            codex.source.as_deref(),
            Some("codex app-server (model/list)")
        );
        assert!(codex.models.iter().any(|m| m.id == "gpt-page-1"));
        assert!(codex.models.iter().any(|m| m.id == "gpt-page-2"));
        assert!(!codex.models.iter().any(|m| m.id == "hidden-exp"));

        let missing = discover_provider_models(CliKind::Codex, &cfg).await;
        assert!(!missing.available);
        assert!(missing.error.is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discover_provider_models_reports_errors_without_static_claude_aliases() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let claude_empty = dir.path().join("claude-empty");
        std::fs::write(
            &claude_empty,
            "#!/bin/sh\necho 'protocol unsupported' >&2\nexit 1\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&claude_empty).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&claude_empty, perms).unwrap();

        let copilot_auth = dir.path().join("copilot-auth");
        std::fs::write(
            &copilot_auth,
            "#!/bin/sh\nif [ \"$1\" = \"--acp\" ]; then\n  while IFS= read -r line; do\n    case \"$line\" in\n      *'\"id\":1'*) printf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\\n' ;;\n      *'\"id\":2'*) printf '{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"Authentication required\"}}\\n'; exit 0 ;;\n    esac\n  done\nfi\n",
        )
        .unwrap();
        let mut cp_perms = std::fs::metadata(&copilot_auth).unwrap().permissions();
        cp_perms.set_mode(0o755);
        std::fs::set_permissions(&copilot_auth, cp_perms).unwrap();

        let cfg = Config {
            claude_bin: claude_empty.to_string_lossy().to_string(),
            copilot_bin: copilot_auth.to_string_lossy().to_string(),
            ..Config::default()
        };

        let claude = discover_provider_models(CliKind::Claude, &cfg).await;
        assert!(!claude.supports_live_list);
        assert!(claude.error.as_deref().unwrap_or("").contains("protocol unsupported"));
        assert!(!claude.models.iter().any(|m| m.detail.as_deref() == Some("Claude Code alias")));

        let copilot = discover_provider_models(CliKind::Copilot, &cfg).await;
        assert!(copilot.supports_live_list);
        assert!(copilot.models.is_empty());
        assert!(
            copilot
                .error
                .as_deref()
                .unwrap_or("")
                .contains("requires authentication")
        );
    }

    #[test]
    fn parses_claude_control_and_copilot_acp_models() {
        let claude_resp = serde_json::json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "hw-models",
                "response": {
                    "models": [
                        { "value": "claude-dynamic-a", "displayName": "Claude Dynamic A", "description": "Fast" },
                        { "id": "claude-dynamic-b", "label": "Claude Dynamic B" }
                    ]
                }
            }
        });
        let claude_models = parse_claude_control_models_json(&claude_resp);
        assert_eq!(claude_models.len(), 2);
        assert_eq!(claude_models[0].id, "claude-dynamic-a");
        assert_eq!(claude_models[1].id, "claude-dynamic-b");

        let copilot_resp = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "models": {
                    "availableModels": [
                        { "modelId": "copilot-dyn-1", "name": "Copilot Dyn 1", "description": "Primary" }
                    ]
                }
            }
        });
        let copilot_models = parse_copilot_acp_models_json(&copilot_resp);
        assert_eq!(copilot_models.len(), 1);
        assert_eq!(copilot_models[0].id, "copilot-dyn-1");
        assert_eq!(copilot_models[0].label, "Copilot Dyn 1");
    }

    #[test]
    fn parses_codex_json_config_and_claude_settings() {
        let app_resp = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "data": [
                    { "id": "gpt-5.3-codex", "displayName": "GPT-5.3 Codex", "description": "Default coding model", "visibility": "list" },
                    { "id": "hidden-model", "visibility": "hide" }
                ]
            }
        });
        let parsed = parse_codex_models_json(&app_resp);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "gpt-5.3-codex");
        assert_eq!(parsed[0].label, "GPT-5.3 Codex");

        let cache_resp = serde_json::json!({
            "models": [
                { "slug": "o4-mini", "display_name": "o4-mini", "visibility": "list" },
                { "slug": "internal", "visibility": "none" }
            ]
        });
        assert_eq!(
            parse_codex_models_json(&cache_resp)
                .into_iter()
                .map(|m| m.id)
                .collect::<Vec<_>>(),
            vec!["o4-mini"]
        );

        let toml_cfg = r#"
# comment
model = "gpt-5.3-codex"
[profiles.fast]
model = 'o4-mini'
"#;
        assert_eq!(
            parse_codex_config_models(toml_cfg)
                .into_iter()
                .map(|m| m.id)
                .collect::<Vec<_>>(),
            vec!["gpt-5.3-codex", "o4-mini"]
        );

        let claude_json =
            r#"{"model":"claude-sonnet-4-5","availableModels":["claude-opus-4-5","sonnet"]}"#;
        assert_eq!(
            parse_claude_settings_models(claude_json)
                .into_iter()
                .map(|m| m.id)
                .collect::<Vec<_>>(),
            vec!["claude-sonnet-4-5", "claude-opus-4-5", "sonnet"]
        );
    }

    #[test]
    fn is_valid_model_id_rejects_flags_whitespace_and_control_chars() {
        assert!(is_valid_model_id("sonnet"));
        assert!(is_valid_model_id("alias[1m]"));
        assert!(is_valid_model_id("variant[2m]"));
        assert!(is_valid_model_id("gpt-5.3-codex"));
        assert!(is_valid_model_id("anthropic/claude-3.7:latest"));

        assert!(!is_valid_model_id(""));
        assert!(!is_valid_model_id("--dangerously-skip-permissions"));
        assert!(!is_valid_model_id("-m"));
        assert!(!is_valid_model_id("[1m]"));
        assert!(!is_valid_model_id("sonnet --verbose"));
        assert!(!is_valid_model_id("sonnet\necho"));
        assert!(!is_valid_model_id(&"a".repeat(129)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discover_provider_models_fails_fast_on_auth_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let agy_bin = dir.path().join("agy");
        std::fs::write(
            &agy_bin,
            "#!/bin/sh\necho 'Authentication required. Please visit the URL to log in:' >&2\nsleep 60\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&agy_bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&agy_bin, perms).unwrap();
        }
        let cfg = Config {
            agy_bin: agy_bin.to_string_lossy().to_string(),
            ..Config::default()
        };

        let started = std::time::Instant::now();
        let resp = discover_provider_models(CliKind::Agy, &cfg).await;
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "expected fast fail, took {:?}",
            started.elapsed()
        );
        let err = resp.error.expect("expected auth error");
        assert!(err.contains("requires authentication"), "got: {err}");
        assert!(err.contains("`agy`"), "got: {err}");
    }
}
