use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use hunkweave_core::Config;
use serde::{Deserialize, Serialize};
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
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
}

const MODEL_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(10);

const SESSION_MARKER_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_ARTIFACT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_PID",
    "AI_AGENT",
];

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
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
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
    }
}

async fn run_cli_query(bin: &PathBuf, args: &[&str]) -> Result<(i32, String, String), String> {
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

    let child = cmd
        .spawn()
        .map_err(|err| format!("failed to launch `{}`: {err}", bin.display()))?;
    let mut group = ProcessGroupGuard::new(child.id());

    let output = tokio::time::timeout(MODEL_DISCOVERY_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            format!(
                "timed out after {}s waiting for `{}`",
                MODEL_DISCOVERY_TIMEOUT.as_secs(),
                bin.display()
            )
        })?
        .map_err(|err| format!("failed while running `{}`: {err}", bin.display()))?;
    group.disarm();

    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    Ok((code, stdout, stderr))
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
        CliKind::Agy => match run_cli_query(&bin_path, &["models"]).await {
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
                let msg = trim_error_detail(&stderr, &stdout);
                ProviderModels {
                    provider: provider_name,
                    available: true,
                    supports_live_list: true,
                    models: Vec::new(),
                    hint: "Could not load `agy models`; leave blank for CLI default or enter a model ID manually.".to_string(),
                    source: Some("agy models".to_string()),
                    error: Some(format!("`agy models` exited with status {code}: {msg}")),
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
            if let Ok((0, stdout, _)) = run_cli_query(&bin_path, &["models"]).await {
                let models = parse_agy_models_output(&stdout);
                if !models.is_empty() {
                    return ProviderModels {
                        provider: provider_name,
                        available: true,
                        supports_live_list: true,
                        hint: format!(
                            "Loaded {} model(s) live from `codex models`. Leave blank for CLI default or type any model ID.",
                            models.len()
                        ),
                        models,
                        source: Some("codex models".to_string()),
                        error: None,
                    };
                }
            }

            let help_probe = run_cli_query(&bin_path, &["exec", "--help"]).await;
            let (help_models, help_line) = match help_probe {
                Ok((_, stdout, stderr)) => {
                    let combined = format!("{stdout}\n{stderr}");
                    parse_cli_help_models(&combined)
                }
                Err(_) => (Vec::new(), None),
            };
            let hint = match help_line {
                Some(line) => format!(
                    "`codex` does not expose a live model list subcommand. Leave blank for CLI default or type a model ID. CLI help: {line}"
                ),
                None => "`codex` does not expose a live model list subcommand. Leave blank for your CLI/profile default or type a Codex/OpenAI model ID.".to_string(),
            };
            ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: false,
                models: help_models,
                hint,
                source: Some("codex exec --help".to_string()),
                error: None,
            }
        }
        CliKind::Claude => {
            let help_probe = run_cli_query(&bin_path, &["--help"]).await;
            let (help_models, help_line) = match help_probe {
                Ok((_, stdout, stderr)) => {
                    let combined = format!("{stdout}\n{stderr}");
                    parse_cli_help_models(&combined)
                }
                Err(_) => (Vec::new(), None),
            };
            let hint = match help_line {
                Some(line) => format!(
                    "`claude` does not expose a live model list subcommand. Leave blank for CLI default or type an alias/model ID. CLI help: {line}"
                ),
                None => "`claude` does not expose a live model list subcommand. Leave blank for CLI default or type an alias (e.g. `sonnet`, `opus`, `haiku`) or full model ID.".to_string(),
            };
            ProviderModels {
                provider: provider_name,
                available: true,
                supports_live_list: false,
                models: help_models,
                hint,
                source: Some("claude --help".to_string()),
                error: None,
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
            "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then\n  cat <<'EOF'\n  --model <model>  Alias such as 'sonnet' or 'haiku'\nEOF\nfi\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&claude_bin).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&claude_bin, perms).unwrap();

        let cfg = Config {
            agy_bin: agy_bin.to_string_lossy().to_string(),
            claude_bin: claude_bin.to_string_lossy().to_string(),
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
        assert!(!claude.supports_live_list);
        assert_eq!(
            claude
                .models
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["sonnet", "haiku"]
        );

        let missing = discover_provider_models(CliKind::Codex, &cfg).await;
        assert!(!missing.available);
        assert!(missing.error.is_some());
    }

    #[test]
    fn is_valid_model_id_rejects_flags_whitespace_and_control_chars() {
        assert!(is_valid_model_id("sonnet"));
        assert!(is_valid_model_id("gpt-5.3-codex"));
        assert!(is_valid_model_id("anthropic/claude-3.7:latest"));

        assert!(!is_valid_model_id(""));
        assert!(!is_valid_model_id("--dangerously-skip-permissions"));
        assert!(!is_valid_model_id("-m"));
        assert!(!is_valid_model_id("sonnet --verbose"));
        assert!(!is_valid_model_id("sonnet\necho"));
        assert!(!is_valid_model_id(&"a".repeat(129)));
    }
}
