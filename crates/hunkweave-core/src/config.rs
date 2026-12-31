use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::{Deserialize, Serialize};

use crate::types::CoreError;

const DEFAULT_STRATEGY: &str = "digest-ai";
const DEFAULT_PROVIDER: &str = "auto";
const DEFAULT_CLAUDE_BIN: &str = "claude";
const DEFAULT_CODEX_BIN: &str = "codex";
const DEFAULT_AGY_BIN: &str = "agy";
const DEFAULT_COPILOT_BIN: &str = "copilot";
const DEFAULT_EDITOR_URI_TEMPLATE: &str = "vscode://file/{abs_path}:{line}";
const DEFAULT_CLI_TIMEOUT_SECS: u64 = 300;
const DEFAULT_BULK_LINE_THRESHOLD: usize = 1500;

const ALLOWED_EDITOR_URI_SCHEMES: &[&str] = &[
    "vscode:",
    "vscode-insiders:",
    "cursor:",
    "zed:",
    "windsurf:",
    "idea:",
    "jetbrains:",
    "pycharm:",
    "webstorm:",
    "goland:",
    "clion:",
    "rustrover:",
    "subl:",
    "atom:",
    "emacs:",
    "vim:",
    "mvim:",
    "nvim:",
    "txmt:",
    "nova:",
    "fleet:",
    "antigravity:",
];

/// Returns `true` when `template` uses an allowlisted editor URI scheme and contains no control characters.
pub fn is_safe_editor_uri_template(template: &str) -> bool {
    let trimmed = template.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    ALLOWED_EDITOR_URI_SCHEMES
        .iter()
        .any(|scheme| lower.starts_with(scheme))
}

/// User configuration loaded from `$XDG_CONFIG_HOME/hunkweave/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub default_strategy: String,
    pub default_provider: String,
    pub default_model: Option<String>,
    pub default_effort: Option<String>,
    pub claude_bin: String,
    pub codex_bin: String,
    pub agy_bin: String,
    pub copilot_bin: String,
    pub editor_uri_template: String,
    pub cli_timeout_secs: u64,
    pub bulk_line_threshold: usize,
    pub custom_sensitive_globs: Vec<String>,
    /// Optional per-prompt instruction overrides keyed by built-in prompt ID.
    pub prompts: BTreeMap<String, String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            default_strategy: DEFAULT_STRATEGY.to_string(),
            default_provider: DEFAULT_PROVIDER.to_string(),
            default_model: None,
            default_effort: None,
            claude_bin: DEFAULT_CLAUDE_BIN.to_string(),
            codex_bin: DEFAULT_CODEX_BIN.to_string(),
            agy_bin: DEFAULT_AGY_BIN.to_string(),
            copilot_bin: DEFAULT_COPILOT_BIN.to_string(),
            editor_uri_template: DEFAULT_EDITOR_URI_TEMPLATE.to_string(),
            cli_timeout_secs: DEFAULT_CLI_TIMEOUT_SECS,
            bulk_line_threshold: DEFAULT_BULK_LINE_THRESHOLD,
            custom_sensitive_globs: Vec::new(),
            prompts: BTreeMap::new(),
        }
    }
}

impl Config {
    /// Parses a TOML configuration string, filling omitted fields with defaults.
    pub fn from_toml_str(raw: &str) -> Result<Self, CoreError> {
        let cfg: Self = toml::from_str(raw)?;
        if !is_safe_editor_uri_template(&cfg.editor_uri_template) {
            return Err(CoreError::InvalidConfig(
                "editor_uri_template must use an allowlisted editor URI scheme (e.g. vscode://, cursor://, zed://, idea://)".to_string(),
            ));
        }
        Ok(cfg)
    }

    /// Returns `$XDG_CONFIG_HOME/hunkweave/config.toml` or `~/.config/hunkweave/config.toml`.
    pub fn default_config_path() -> Option<PathBuf> {
        xdg_or_home_dir("XDG_CONFIG_HOME", ".config")
            .map(|dir| dir.join("hunkweave").join("config.toml"))
    }

    /// Returns `$XDG_DATA_HOME/hunkweave` or `~/.local/share/hunkweave`.
    pub fn default_data_dir() -> Option<PathBuf> {
        xdg_or_home_dir("XDG_DATA_HOME", ".local/share").map(|dir| dir.join("hunkweave"))
    }

    /// Returns `$XDG_CACHE_HOME/hunkweave` or `~/.cache/hunkweave`.
    pub fn default_cache_dir() -> Option<PathBuf> {
        xdg_or_home_dir("XDG_CACHE_HOME", ".cache").map(|dir| dir.join("hunkweave"))
    }

    /// Loads configuration from `path_override`, or from XDG discovery, falling back to `Config::default()`.
    pub fn load_or_default(path_override: Option<&Path>) -> Result<Self, CoreError> {
        if let Some(path) = path_override {
            let contents = fs::read_to_string(path)?;
            return Self::from_toml_str(&contents);
        }

        if let Some(default_path) = Self::default_config_path()
            && default_path.exists()
        {
            let contents = fs::read_to_string(&default_path)?;
            return Self::from_toml_str(&contents);
        }

        Ok(Self::default())
    }

    /// Persists the `[prompts]` override map into `config.toml`, preserving all other keys.
    pub fn save_prompt_overrides(
        path_override: Option<&Path>,
        prompts: &BTreeMap<String, String>,
    ) -> Result<PathBuf, CoreError> {
        let path = match path_override {
            Some(p) => p.to_path_buf(),
            None => Self::default_config_path().ok_or_else(|| {
                CoreError::InvalidConfig("cannot resolve config.toml path: HOME is not set".into())
            })?,
        };

        let mut table: toml::Table = if path.exists() {
            let raw = fs::read_to_string(&path)?;
            toml::from_str(&raw)?
        } else {
            toml::Table::new()
        };

        let non_empty: toml::Table = prompts
            .iter()
            .filter(|(_, v)| !v.trim().is_empty())
            .map(|(k, v)| (k.clone(), toml::Value::String(v.clone())))
            .collect();

        if non_empty.is_empty() {
            table.remove("prompts");
        } else {
            table.insert("prompts".to_string(), toml::Value::Table(non_empty));
        }

        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }

        let rendered = toml::to_string_pretty(&table).map_err(|err| {
            CoreError::InvalidConfig(format!("failed to serialize config.toml: {err}"))
        })?;
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        std::io::Write::write_all(&mut tmp, rendered.as_bytes())?;
        std::io::Write::flush(&mut tmp)?;
        tmp.persist(&path).map_err(|err| CoreError::Io(err.error))?;
        Ok(path)
    }
}

/// Returns the current user's home directory across Unix (`HOME`) and Windows (`USERPROFILE` / `HOMEDRIVE`+`HOMEPATH`).
pub fn user_home_dir() -> Option<PathBuf> {
    if let Some(home) = env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(profile) = env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(profile));
    }
    if let (Some(drive), Some(path)) = (
        env::var_os("HOMEDRIVE").filter(|v| !v.is_empty()),
        env::var_os("HOMEPATH").filter(|v| !v.is_empty()),
    ) {
        let mut combined = drive;
        combined.push(path);
        return Some(PathBuf::from(combined));
    }
    None
}

/// Resolves an XDG base directory, falling back to Windows AppData env vars and then `home/<suffix>`.
pub fn xdg_or_home_dir(env_key: &str, home_fallback_suffix: &str) -> Option<PathBuf> {
    if let Some(val) = env::var_os(env_key)
        && !val.is_empty()
    {
        return Some(PathBuf::from(val));
    }
    #[cfg(windows)]
    {
        let win_key = match env_key {
            "XDG_CONFIG_HOME" => Some("APPDATA"),
            "XDG_DATA_HOME" | "XDG_CACHE_HOME" => Some("LOCALAPPDATA"),
            _ => None,
        };
        if let Some(key) = win_key
            && let Some(val) = env::var_os(key).filter(|v| !v.is_empty())
        {
            return Some(PathBuf::from(val));
        }
    }
    user_home_dir().map(|home| home.join(home_fallback_suffix))
}

/// Per-repository `.hunkweaveignore` matcher using `.gitignore` glob semantics.
#[derive(Debug, Clone)]
pub struct IgnoreMatcher {
    root: PathBuf,
    gitignore: Gitignore,
}

impl IgnoreMatcher {
    /// Loads `<root>/.hunkweaveignore` if present; returns an empty matcher if absent.
    pub fn from_repo_root(root: &Path) -> Result<Self, CoreError> {
        let mut builder = GitignoreBuilder::new(root);
        let ignore_file = root.join(".hunkweaveignore");
        if ignore_file.exists()
            && let Some(err) = builder.add(&ignore_file)
        {
            return Err(CoreError::Ignore(err));
        }
        let gitignore = builder.build()?;
        Ok(Self {
            root: root.to_path_buf(),
            gitignore,
        })
    }

    /// Builds a matcher from an explicit list of `.gitignore`-style patterns.
    pub fn from_patterns(root: &Path, patterns: &[String]) -> Result<Self, CoreError> {
        let mut builder = GitignoreBuilder::new(root);
        for raw in patterns {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            builder.add_line(None, trimmed)?;
        }
        let gitignore = builder.build()?;
        Ok(Self {
            root: root.to_path_buf(),
            gitignore,
        })
    }

    /// Returns `true` if `rel_path` matches a `.hunkweaveignore` rule.
    pub fn is_ignored(&self, rel_path: &Path) -> bool {
        let normalized = normalize_rel_path(rel_path);
        if normalized.as_os_str().is_empty() {
            return false;
        }
        let full_path = self.root.join(&normalized);
        self.gitignore
            .matched_path_or_any_parents(&full_path, false)
            .is_ignore()
    }
}

fn normalize_rel_path(rel_path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in rel_path.components() {
        match component {
            Component::CurDir | Component::RootDir | Component::Prefix(_) => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_prompt_overrides_preserves_other_keys_and_clears() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");
        fs::write(&path, "default_strategy = \"ast-hybrid\"\ncli_timeout_secs = 120\n")
            .expect("write initial");

        let mut prompts = BTreeMap::new();
        prompts.insert("explain.file_summary".to_string(), "Custom summary.".to_string());
        Config::save_prompt_overrides(Some(&path), &prompts).expect("save overrides");

        let loaded = Config::load_or_default(Some(&path)).expect("reload");
        assert_eq!(loaded.default_strategy, "ast-hybrid");
        assert_eq!(loaded.cli_timeout_secs, 120);
        assert_eq!(
            loaded.prompts.get("explain.file_summary").map(String::as_str),
            Some("Custom summary.")
        );

        Config::save_prompt_overrides(Some(&path), &BTreeMap::new()).expect("clear overrides");
        let cleared = Config::load_or_default(Some(&path)).expect("reload cleared");
        assert!(cleared.prompts.is_empty());
        assert_eq!(cleared.default_strategy, "ast-hybrid");
    }
}
