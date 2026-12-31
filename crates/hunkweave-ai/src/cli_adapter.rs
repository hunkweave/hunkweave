use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::agy_session::AgySessionPool;
use crate::provider::{
    AiError, AiJsonResponse, AiProvider, AiTextResponse, AiUsage, NO_TOOLS_RULE, ProgressCallback,
    ProviderKind, TextDeltaCallback, UNTRUSTED_DATA_RULE, build_json_prompts,
    find_executable_on_path, parse_or_repair_json,
};

const DEFAULT_CLI_TIMEOUT_SECS: u64 = 300;
const MAX_FAILURE_STDERR_CHARS: usize = 4000;
const MAX_FAILURE_STDOUT_CHARS: usize = 2000;

/// Session markers of a parent coding-agent session; auth variables are deliberately not listed.
pub(crate) const SESSION_MARKER_ENV: &[&str] = &[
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

/// Kills the child's whole process group unless disarmed.
pub(crate) struct ProcessGroupGuard {
    pub(crate) pgid: Option<u32>,
}

impl ProcessGroupGuard {
    pub(crate) fn new(pgid: Option<u32>) -> Self {
        Self { pgid }
    }

    pub(crate) fn kill(&mut self) {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take()
            && let Ok(pgid) = i32::try_from(pgid)
            && pgid > 1
        {
            // SAFETY: plain syscall; the group leader is still unreaped, so the id is ours.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
        self.pgid = None;
    }

    pub(crate) fn disarm(&mut self) {
        self.pgid = None;
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

fn tail_chars(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let tail: String = text.chars().skip(total - max_chars).collect();
    format!("[... {} chars omitted] {tail}", total - max_chars)
}

fn failure_detail(stdout: &str, stderr: &str) -> String {
    let stderr = stderr.trim();
    let stdout = stdout.trim();
    let mut out = tail_chars(stderr, MAX_FAILURE_STDERR_CHARS);
    if !stdout.is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str("stdout: ");
        out.push_str(&tail_chars(stdout, MAX_FAILURE_STDOUT_CHARS));
    }
    if out.is_empty() {
        out.push_str("<no output>");
    }
    out
}

/// Validates a provider CLI conversation/session identifier passed to `--resume`.
/// Rejects empty values, leading `-` (CLI flag injection), whitespace, and control characters.
pub fn is_valid_session_id(raw: &str) -> bool {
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
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// Supported local coding CLI backends invoked via stdin passthrough.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CliKind {
    Claude,
    Codex,
    Agy,
    Copilot,
}

impl CliKind {
    /// Returns the provider name identifier.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Agy => "agy",
            Self::Copilot => "copilot",
        }
    }

    /// Returns the terminal command a user should run to authenticate this CLI.
    pub(crate) fn login_command(self) -> &'static str {
        match self {
            Self::Agy => "agy",
            Self::Claude => "claude login",
            Self::Codex => "codex login",
            Self::Copilot => "gh auth login",
        }
    }
}

/// Detects interactive authentication/login prompts emitted by supported AI CLIs.
pub(crate) fn detect_auth_required_line(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const PATTERNS: &[&str] = &[
        "authentication required",
        "please visit the url to log in",
        "not logged in",
        "please log in",
        "please sign in",
        "login required",
        "run claude login",
        "claude login",
        "run codex login",
        "codex login",
        "gh auth login",
    ];
    PATTERNS.iter().any(|pattern| lower.contains(pattern))
}

/// `AiProvider` implementation piping prompts via stdin to local coding CLIs.
#[derive(Clone)]
pub struct CliPassthroughProvider {
    cli_kind: CliKind,
    bin: PathBuf,
    model: Option<String>,
    effort: Option<String>,
    timeout: Duration,
    session_pool: Option<Arc<AgySessionPool>>,
}

impl std::fmt::Debug for CliPassthroughProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CliPassthroughProvider")
            .field("cli_kind", &self.cli_kind)
            .field("bin", &self.bin)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("timeout", &self.timeout)
            .field("has_session_pool", &self.session_pool.is_some())
            .finish()
    }
}

impl CliPassthroughProvider {
    /// Creates a new CLI passthrough provider using the default 300-second execution timeout.
    pub fn new(cli_kind: CliKind, bin: impl Into<PathBuf>) -> Self {
        Self {
            cli_kind,
            bin: bin.into(),
            model: None,
            effort: None,
            timeout: Duration::from_secs(DEFAULT_CLI_TIMEOUT_SECS),
            session_pool: None,
        }
    }

    /// Attaches an optional persistent session pool (used by `CliKind::Agy` multi-turn Ask chats).
    pub fn with_session_pool(mut self, pool: Arc<AgySessionPool>) -> Self {
        self.session_pool = Some(pool);
        self
    }

    /// Sets an optional model flag passed to the underlying CLI (ignoring invalid model identifiers).
    pub fn with_model(mut self, model: Option<String>) -> Self {
        self.model = model
            .map(|m| m.trim().to_string())
            .filter(|m| crate::models::is_valid_model_id(m));
        self
    }

    /// Sets an optional reasoning effort level (`low`, `medium`, `high`, `xhigh`).
    pub fn with_effort(mut self, effort: Option<String>) -> Self {
        self.effort = crate::models::normalize_effort(effort.as_deref());
        self
    }

    /// Overrides the per-call subprocess execution timeout.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout.max(Duration::from_millis(1));
        self
    }

    fn build_args(
        &self,
        effort_override: Option<&str>,
        resume_session_id: Option<&str>,
    ) -> Vec<String> {
        let mut args = match self.cli_kind {
            // No tools, MCP servers, skills, settings files (hooks) or saved session.
            // Use `stream-json --verbose --include-partial-messages` so token deltas and
            // thinking updates stream live instead of blocking until the full turn completes.
            CliKind::Claude => [
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--tools",
                "",
                "--strict-mcp-config",
                "--disable-slash-commands",
                "--no-session-persistence",
                "--setting-sources",
                "",
            ]
            .map(str::to_string)
            .to_vec(),
            // Runs in a non-git temp dir; user config is kept for auth and model.
            CliKind::Codex => [
                "exec",
                "--skip-git-repo-check",
                "-s",
                "read-only",
                "--ephemeral",
                "-c",
                "features.hooks=false",
                "-",
            ]
            .map(str::to_string)
            .to_vec(),
            CliKind::Agy => vec![
                "--input-format".to_string(),
                "stream-json".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--disable-slash-commands".to_string(),
                "--settings".to_string(),
                r#"{"toolPermission":"strict"}"#.to_string(),
            ],
            // Copilot CLI treats piped stdin as a non-interactive prompt. An unmatched tool
            // name disables all tools; an empty --available-tools value enables the defaults.
            CliKind::Copilot => [
                "--silent",
                "--available-tools=__none__",
                "--disable-builtin-mcps",
                "--no-custom-instructions",
                "--no-ask-user",
            ]
            .map(str::to_string)
            .to_vec(),
        };

        if let Some(model) = &self.model {
            match self.cli_kind {
                CliKind::Claude | CliKind::Agy | CliKind::Copilot => {
                    args.push("--model".to_string());
                    args.push(model.clone());
                }
                CliKind::Codex => {
                    args.insert(1, "--model".to_string());
                    args.insert(2, model.clone());
                }
            }
        }
        let effective_effort =
            crate::models::normalize_effort(effort_override.or(self.effort.as_deref()));
        let model_has_effort = self
            .model
            .as_deref()
            .is_some_and(crate::models::model_has_effort_suffix);
        if let Some(effort) = effective_effort.as_deref() {
            match self.cli_kind {
                CliKind::Agy => {
                    // Never pass --effort alongside an effort-suffixed agy model ID (e.g. gemini-helium-medium).
                    if !model_has_effort {
                        args.push("--effort".to_string());
                        args.push(effort.to_string());
                    }
                }
                CliKind::Claude => {
                    let mapped = if effort == "xhigh" { "high" } else { effort };
                    args.push("--effort".to_string());
                    args.push(mapped.to_string());
                }
                CliKind::Codex => {
                    let mapped = if effort == "xhigh" { "high" } else { effort };
                    let dash_idx = args.len().saturating_sub(1);
                    args.insert(dash_idx, "-c".to_string());
                    args.insert(dash_idx + 1, format!("model_reasoning_effort={mapped}"));
                }
                CliKind::Copilot => {}
            }
        }
        if let Some(session_id) = resume_session_id
            && self.cli_kind == CliKind::Agy
            && is_valid_session_id(session_id)
        {
            args.push("--resume".to_string());
            args.push(session_id.trim().to_string());
        }

        args
    }

    async fn run_prompt(
        &self,
        system: &str,
        user: &str,
        effort_override: Option<&str>,
        resume_session_id: Option<&str>,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        let payload = if system.trim().is_empty() {
            format!("{user}\n")
        } else {
            format!("{system}\n\n{user}\n")
        };
        let prompt_bytes = payload.len();
        let stdin_wire = if self.cli_kind == CliKind::Agy {
            let mut line = serde_json::to_string(&serde_json::json!({
                "event": "user",
                "message": { "content": payload }
            }))
            .map_err(|err| {
                AiError::Other(format!("failed to encode agy stream-json payload: {err}"))
            })?;
            line.push('\n');
            line
        } else {
            payload
        };

        let stdin_bytes = stdin_wire.len();
        let args = self.build_args(effort_override, resume_session_id);
        let sandbox_dir = tempfile::TempDir::new().ok();
        let mut cmd = Command::new(&self.bin);
        if let Some(dir) = &sandbox_dir {
            cmd.current_dir(dir.path());
        } else {
            cmd.current_dir(std::env::temp_dir());
        }
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for key in SESSION_MARKER_ENV {
            cmd.env_remove(key);
        }
        #[cfg(unix)]
        cmd.process_group(0);

        let cli_name = self.cli_kind.as_str();
        let last_activity = Arc::new(Mutex::new((
            Instant::now(),
            "starting subprocess".to_string(),
        )));
        emit_progress(
            &on_progress,
            &last_activity,
            format!(
                "Launching {cli_name} ({:.1} KB prompt)…",
                stdin_bytes as f64 / 1024.0
            ),
        );

        // ETXTBSY is transient (binary being written or updated); retry briefly.
        let mut attempts = 0;
        let mut child = loop {
            match cmd.spawn() {
                Ok(child) => break child,
                Err(err)
                    if err.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 10 =>
                {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(err) => {
                    return Err(AiError::CliSpawn(format!("{}: {err}", self.bin.display())));
                }
            }
        };

        let child_pid = child.id();
        let stdin_handle = child.stdin.take();
        let stdout_handle = child.stdout.take();
        let stderr_handle = child.stderr.take();
        let bin_display = self.bin.display().to_string();
        let cli_kind = self.cli_kind;
        let progress_stdout = on_progress.clone();
        let activity_stdout = Arc::clone(&last_activity);
        let delta_stdout = on_delta;
        let progress_stderr = on_progress.clone();
        let activity_stderr = Arc::clone(&last_activity);
        let progress_hb = on_progress.clone();
        let activity_hb = Arc::clone(&last_activity);
        let started_at = Instant::now();

        let (auth_tx, auth_rx) = tokio::sync::oneshot::channel::<String>();
        let auth_tx = Arc::new(std::sync::Mutex::new(Some(auth_tx)));
        let auth_tx_stdout = Arc::clone(&auth_tx);
        let auth_tx_stderr = Arc::clone(&auth_tx);

        let io_fut = async move {
            let write_fut = async move {
                if let Some(mut stdin) = stdin_handle {
                    if let Err(err) = stdin.write_all(stdin_wire.as_bytes()).await
                        && err.kind() != std::io::ErrorKind::BrokenPipe
                    {
                        return Err(AiError::Io(err));
                    }
                    if let Err(err) = stdin.shutdown().await
                        && err.kind() != std::io::ErrorKind::BrokenPipe
                    {
                        return Err(AiError::Io(err));
                    }
                }
                Ok::<(), AiError>(())
            };

            let stdout_fut = async move {
                let mut collected = Vec::new();
                if let Some(stdout) = stdout_handle {
                    let mut lines = BufReader::new(stdout).lines();
                    let mut streamed_chars = 0usize;
                    let mut last_reported_chars = 0usize;
                    let mut last_delta_emit = Instant::now()
                        .checked_sub(Duration::from_secs(10))
                        .unwrap_or_else(Instant::now);
                    let mut last_step_msg = String::new();
                    let mut stdout_bytes = 0usize;
                    let mut last_raw_bytes = 0usize;
                    let mut last_raw_emit = last_delta_emit;

                    while let Some(line) = lines.next_line().await? {
                        if cli_kind == CliKind::Agy {
                            if let Ok(obj) = serde_json::from_str::<Value>(line.trim()) {
                                match obj.get("event").and_then(Value::as_str) {
                                    Some("init") => {
                                        let model_note = obj
                                            .get("init")
                                            .and_then(|i| i.get("model"))
                                            .or_else(|| obj.get("model"))
                                            .and_then(Value::as_str)
                                            .map(|m| format!(" (model={m})"))
                                            .unwrap_or_default();
                                        let msg = format!("agy session initialized{model_note}");
                                        last_step_msg = msg.clone();
                                        emit_progress(&progress_stdout, &activity_stdout, msg);
                                    }
                                    Some("step_update") => {
                                        let upd = obj.get("step_update").unwrap_or(&obj);
                                        let step_type =
                                            upd.get("step_type").and_then(Value::as_str);
                                        let state = upd
                                            .get("state")
                                            .and_then(Value::as_str)
                                            .unwrap_or("ACTIVE");
                                        let step_index = upd
                                            .get("step_index")
                                            .and_then(Value::as_u64)
                                            .unwrap_or(0);

                                        if step_type == Some("tool") {
                                            let tool_name = upd
                                                .get("tool_name")
                                                .and_then(Value::as_str)
                                                .unwrap_or("unknown");
                                            let msg = format!("agy tool: {tool_name} ({state})");
                                            if msg != last_step_msg {
                                                last_step_msg = msg.clone();
                                                emit_progress(
                                                    &progress_stdout,
                                                    &activity_stdout,
                                                    msg,
                                                );
                                            }
                                        } else if matches!(
                                            step_type,
                                            Some("agent_response") | Some("text")
                                        ) {
                                            let delta_text =
                                                upd.get("text_delta").and_then(Value::as_str);
                                            if let (Some(cb), Some(delta)) =
                                                (&delta_stdout, delta_text)
                                                && !delta.is_empty()
                                            {
                                                cb(delta.to_string());
                                            }
                                            let delta_len = delta_text.map_or(0, str::len);
                                            streamed_chars =
                                                streamed_chars.saturating_add(delta_len);
                                            let first_chunk =
                                                delta_len > 0 && last_reported_chars == 0;
                                            let enough_chars = streamed_chars
                                                .saturating_sub(last_reported_chars)
                                                >= 400;
                                            let enough_time = last_delta_emit.elapsed()
                                                >= Duration::from_millis(1500);
                                            if streamed_chars > 0
                                                && (first_chunk
                                                    || enough_chars
                                                    || enough_time
                                                    || state == "DONE")
                                            {
                                                last_reported_chars = streamed_chars;
                                                last_delta_emit = Instant::now();
                                                let msg = format!(
                                                    "agy streaming response ({streamed_chars} chars)…"
                                                );
                                                last_step_msg = msg.clone();
                                                emit_progress(
                                                    &progress_stdout,
                                                    &activity_stdout,
                                                    msg,
                                                );
                                            }
                                        } else if let Some(st) = step_type {
                                            let msg =
                                                format!("agy step {step_index}: {st} ({state})");
                                            if msg != last_step_msg {
                                                last_step_msg = msg.clone();
                                                emit_progress(
                                                    &progress_stdout,
                                                    &activity_stdout,
                                                    msg,
                                                );
                                            }
                                        }
                                    }
                                    Some("result") => {
                                        let res = obj.get("result").unwrap_or(&obj);
                                        let status = res
                                            .get("status")
                                            .and_then(Value::as_str)
                                            .unwrap_or("UNKNOWN");
                                        let usage = res.get("usage");
                                        let in_tok = usage
                                            .and_then(|u| u.get("input_tokens"))
                                            .and_then(Value::as_u64)
                                            .map(|v| v.to_string())
                                            .unwrap_or_else(|| "?".to_string());
                                        let out_tok = usage
                                            .and_then(|u| u.get("output_tokens"))
                                            .and_then(Value::as_u64)
                                            .map(|v| v.to_string())
                                            .unwrap_or_else(|| "?".to_string());
                                        emit_progress(
                                            &progress_stdout,
                                            &activity_stdout,
                                            format!(
                                                "agy finished (status={status}, tokens={in_tok}/{out_tok})"
                                            ),
                                        );
                                    }
                                    _ => {}
                                }
                            }
                        } else if cli_kind == CliKind::Claude {
                            let parsed_ev =
                                serde_json::from_str::<Value>(line.trim()).ok().filter(|obj| {
                                    matches!(
                                        obj.get("type").and_then(Value::as_str),
                                        Some(
                                            "system"
                                                | "stream_event"
                                                | "assistant"
                                                | "result"
                                                | "error"
                                        )
                                    )
                                });
                            if let Some(obj) = parsed_ev {
                                match obj.get("type").and_then(Value::as_str) {
                                    Some("system") => {
                                        if obj.get("subtype").and_then(Value::as_str)
                                            == Some("init")
                                        {
                                            let model_note = obj
                                                .get("model")
                                                .and_then(Value::as_str)
                                                .map(|m| format!(" (model={m})"))
                                                .unwrap_or_default();
                                            let msg =
                                                format!("claude session initialized{model_note}");
                                            last_step_msg = msg.clone();
                                            emit_progress(
                                                &progress_stdout,
                                                &activity_stdout,
                                                msg,
                                            );
                                        }
                                    }
                                    Some("stream_event") => {
                                        let ev = obj.get("event").unwrap_or(&obj);
                                        match ev.get("type").and_then(Value::as_str) {
                                            Some("message_start") => {
                                                let msg = "claude generating response…".to_string();
                                                if msg != last_step_msg {
                                                    last_step_msg = msg.clone();
                                                    emit_progress(
                                                        &progress_stdout,
                                                        &activity_stdout,
                                                        msg,
                                                    );
                                                }
                                            }
                                            Some("content_block_delta") => {
                                                let delta = ev.get("delta").unwrap_or(ev);
                                                match delta.get("type").and_then(Value::as_str) {
                                                    Some("text_delta") => {
                                                        let delta_text = delta
                                                            .get("text")
                                                            .and_then(Value::as_str);
                                                        if let (Some(cb), Some(text)) =
                                                            (&delta_stdout, delta_text)
                                                            && !text.is_empty()
                                                        {
                                                            cb(text.to_string());
                                                        }
                                                        let delta_len =
                                                            delta_text.map_or(0, str::len);
                                                        streamed_chars = streamed_chars
                                                            .saturating_add(delta_len);
                                                        let first_chunk = delta_len > 0
                                                            && last_reported_chars == 0;
                                                        let enough_chars = streamed_chars
                                                            .saturating_sub(last_reported_chars)
                                                            >= 400;
                                                        let enough_time = last_delta_emit.elapsed()
                                                            >= Duration::from_millis(1500);
                                                        if streamed_chars > 0
                                                            && (first_chunk
                                                                || enough_chars
                                                                || enough_time)
                                                        {
                                                            last_reported_chars = streamed_chars;
                                                            last_delta_emit = Instant::now();
                                                            let msg = format!(
                                                                "claude streaming response ({streamed_chars} chars)…"
                                                            );
                                                            last_step_msg = msg.clone();
                                                            emit_progress(
                                                                &progress_stdout,
                                                                &activity_stdout,
                                                                msg,
                                                            );
                                                        }
                                                    }
                                                    Some("thinking_delta")
                                                        if last_delta_emit.elapsed()
                                                            >= Duration::from_millis(1500) =>
                                                    {
                                                        last_delta_emit = Instant::now();
                                                        let msg = "claude thinking…".to_string();
                                                        last_step_msg = msg.clone();
                                                        emit_progress(
                                                            &progress_stdout,
                                                            &activity_stdout,
                                                            msg,
                                                        );
                                                    }
                                                    _ => {}
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                    Some("assistant") => {
                                        if streamed_chars == 0
                                            && last_delta_emit.elapsed()
                                                >= Duration::from_millis(1500)
                                        {
                                            last_delta_emit = Instant::now();
                                            let msg = "claude receiving response…".to_string();
                                            last_step_msg = msg.clone();
                                            emit_progress(
                                                &progress_stdout,
                                                &activity_stdout,
                                                msg,
                                            );
                                        }
                                    }
                                    Some("result") => {
                                        let is_err = obj
                                            .get("is_error")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false)
                                            || obj
                                                .get("subtype")
                                                .and_then(Value::as_str)
                                                .is_some_and(|s| s.starts_with("error"));
                                        if is_err
                                            && let Some(msg) = value_as_message(obj.get("result"))
                                                .or_else(|| value_as_message(obj.get("error")))
                                            && detect_auth_required_line(&msg)
                                            && let Some(tx) = auth_tx_stdout
                                                .lock()
                                                .ok()
                                                .and_then(|mut g| g.take())
                                        {
                                            let _ = tx.send(msg);
                                        }
                                        let usage = obj.get("usage");
                                        let in_tok = usage
                                            .and_then(|u| u.get("input_tokens"))
                                            .and_then(Value::as_u64)
                                            .map(|v| v.to_string())
                                            .unwrap_or_else(|| "?".to_string());
                                        let out_tok = usage
                                            .and_then(|u| u.get("output_tokens"))
                                            .and_then(Value::as_u64)
                                            .map(|v| v.to_string())
                                            .unwrap_or_else(|| "?".to_string());
                                        emit_progress(
                                            &progress_stdout,
                                            &activity_stdout,
                                            format!(
                                                "claude finished (tokens={in_tok}/{out_tok})"
                                            ),
                                        );
                                    }
                                    Some("error") => {
                                        if let Some(msg) = value_as_message(obj.get("error"))
                                            .or_else(|| value_as_message(obj.get("message")))
                                            && detect_auth_required_line(&msg)
                                            && let Some(tx) = auth_tx_stdout
                                                .lock()
                                                .ok()
                                                .and_then(|mut g| g.take())
                                        {
                                            let _ = tx.send(msg);
                                        }
                                    }
                                    _ => {}
                                }
                            } else {
                                if let Some(cb) = &delta_stdout {
                                    cb(format!("{line}\n"));
                                }
                                stdout_bytes = stdout_bytes.saturating_add(line.len() + 1);
                                if stdout_bytes.saturating_sub(last_raw_bytes) >= 512
                                    || last_raw_emit.elapsed() >= Duration::from_secs(1)
                                {
                                    last_raw_bytes = stdout_bytes;
                                    last_raw_emit = Instant::now();
                                    emit_progress(
                                        &progress_stdout,
                                        &activity_stdout,
                                        format!(
                                            "{cli_name} receiving output ({stdout_bytes} bytes)…"
                                        ),
                                    );
                                }
                            }
                        } else {
                            if let Some(cb) = &delta_stdout {
                                cb(format!("{line}\n"));
                            }
                            stdout_bytes = stdout_bytes.saturating_add(line.len() + 1);
                            if stdout_bytes.saturating_sub(last_raw_bytes) >= 512
                                || last_raw_emit.elapsed() >= Duration::from_secs(1)
                            {
                                last_raw_bytes = stdout_bytes;
                                last_raw_emit = Instant::now();
                                emit_progress(
                                    &progress_stdout,
                                    &activity_stdout,
                                    format!("{cli_name} receiving output ({stdout_bytes} bytes)…"),
                                );
                            }
                        }
                        collected.push(line);
                    }
                }
                Ok::<Vec<String>, AiError>(collected)
            };

            let stderr_fut = async move {
                let mut collected = Vec::new();
                if let Some(stderr) = stderr_handle {
                    let mut lines = BufReader::new(stderr).lines();
                    let mut last_emit = Instant::now()
                        .checked_sub(Duration::from_secs(10))
                        .unwrap_or_else(Instant::now);
                    while let Some(line) = lines.next_line().await? {
                        let trimmed = line.trim();
                        if detect_auth_required_line(trimmed)
                            && let Some(tx) = auth_tx_stderr.lock().ok().and_then(|mut g| g.take())
                        {
                            let _ = tx.send(trimmed.to_string());
                        }
                        if !trimmed.is_empty() && last_emit.elapsed() >= Duration::from_millis(400)
                        {
                            last_emit = Instant::now();
                            let clipped: String = trimmed.chars().take(160).collect();
                            emit_progress(
                                &progress_stderr,
                                &activity_stderr,
                                format!("{cli_name}: {clipped}"),
                            );
                        }
                        collected.push(line);
                    }
                }
                Ok::<Vec<String>, AiError>(collected)
            };

            let run_fut = async {
                let wait_fut = child.wait();
                tokio::join!(write_fut, stdout_fut, stderr_fut, wait_fut)
            };

            let heartbeat_fut = async move {
                let mut interval = tokio::time::interval(Duration::from_secs(5));
                interval.tick().await;
                loop {
                    interval.tick().await;
                    let idle = activity_hb
                        .lock()
                        .map(|g| g.0.elapsed() >= Duration::from_secs(4))
                        .unwrap_or(false);
                    if idle && let Some(cb) = &progress_hb {
                        cb(format!(
                            "Waiting for {cli_name}… ({}s elapsed)",
                            started_at.elapsed().as_secs()
                        ));
                    }
                }
            };

            let (write_res, stdout_res, stderr_res, status_res) = tokio::select! {
                res = run_fut => res,
                Ok(detail) = auth_rx => {
                    return Err(AiError::AuthRequired {
                        provider: cli_name.to_string(),
                        login_command: cli_kind.login_command().to_string(),
                        detail,
                    });
                }
                _ = heartbeat_fut => unreachable!("heartbeat loop never terminates"),
            };

            let status = status_res?;
            let stdout_lines = stdout_res?;
            let stderr_lines = stderr_res?;
            let stdout = stdout_lines.join("\n");
            let stderr = stderr_lines.join("\n").trim().to_string();

            if !status.success() {
                if let Some(detail) = stderr
                    .lines()
                    .chain(stdout.lines())
                    .map(str::trim)
                    .find(|line| detect_auth_required_line(line))
                {
                    return Err(AiError::AuthRequired {
                        provider: cli_name.to_string(),
                        login_command: cli_kind.login_command().to_string(),
                        detail: detail.to_string(),
                    });
                }
                return Err(AiError::CliFailed {
                    command: bin_display,
                    status: status.code(),
                    stderr: failure_detail(&stdout, &stderr),
                });
            }
            write_res?;
            Ok((stdout, stderr))
        };

        tokio::pin!(io_fut);
        // Declared after the future so a cancelled call kills the group before the child is reaped.
        let mut group = ProcessGroupGuard { pgid: child_pid };
        let timeout_res = tokio::time::timeout(self.timeout, &mut io_fut).await;
        match &timeout_res {
            Ok(Err(AiError::AuthRequired { .. })) => group.kill(),
            Ok(_) => group.disarm(),
            Err(_) => group.kill(),
        }
        drop(sandbox_dir);

        let (stdout, stderr) = timeout_res.map_err(|_| {
            let last_msg = last_activity
                .lock()
                .map(|g| g.1.clone())
                .unwrap_or_else(|_| "unknown".to_string());
            AiError::Timeout {
                operation: format!(
                    "cli '{}' (last activity: {last_msg})",
                    self.cli_kind.as_str()
                ),
                timeout_secs: self.timeout.as_secs().max(1),
            }
        })??;

        if self.cli_kind == CliKind::Agy {
            let parsed = parse_agy_stream_json_output(
                &stdout,
                &stderr,
                stdin_bytes,
                &self.bin.display().to_string(),
            )?;
            let session_id = parsed.session_id.or_else(|| {
                resume_session_id
                    .map(str::trim)
                    .filter(|id| is_valid_session_id(id))
                    .map(str::to_string)
            });
            return Ok(AiTextResponse {
                text: parsed.text,
                usage: AiUsage {
                    input_tokens: parsed.input_tokens,
                    output_tokens: parsed.output_tokens,
                    prompt_bytes,
                },
                session_id,
            });
        }

        if self.cli_kind == CliKind::Claude
            && let Some(parsed) = parse_claude_stream_json_output(
                &stdout,
                &self.bin.display().to_string(),
            )?
        {
            return Ok(AiTextResponse {
                text: parsed.text,
                usage: AiUsage {
                    input_tokens: parsed.input_tokens,
                    output_tokens: parsed.output_tokens,
                    prompt_bytes,
                },
                session_id: parsed.session_id,
            });
        }

        Ok(AiTextResponse {
            text: stdout,
            usage: AiUsage {
                input_tokens: None,
                output_tokens: None,
                prompt_bytes,
            },
            session_id: None,
        })
    }
}

fn emit_progress(
    cb: &Option<ProgressCallback>,
    last_activity: &Mutex<(Instant, String)>,
    msg: String,
) {
    if let Ok(mut guard) = last_activity.lock() {
        *guard = (Instant::now(), msg.clone());
    }
    if let Some(f) = cb {
        f(msg);
    }
}

pub(crate) fn value_as_message(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
        return None;
    }
    if v.is_null() {
        return None;
    }
    Some(v.to_string())
}

pub(crate) fn extract_valid_session_id<'a>(
    values: impl IntoIterator<Item = Option<&'a Value>>,
) -> Option<String> {
    for val in values.into_iter().flatten() {
        if let Some(raw) = val.as_str() {
            let trimmed = raw.trim();
            if is_valid_session_id(trimmed) {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

struct AgyParsedOutput {
    text: String,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    session_id: Option<String>,
}

fn parse_claude_stream_json_output(
    stdout: &str,
    command: &str,
) -> Result<Option<AgyParsedOutput>, AiError> {
    let mut saw_claude_event = false;
    let mut result_response: Option<String> = None;
    let mut delta_buf = String::new();
    let mut assistant_text = String::new();
    let mut input_tokens: Option<u64> = None;
    let mut output_tokens: Option<u64> = None;
    let mut session_id: Option<String> = None;
    let mut error_msg: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(event_type) = obj.get("type").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(
            event_type,
            "system" | "stream_event" | "assistant" | "result" | "error"
        ) {
            continue;
        }
        saw_claude_event = true;

        match event_type {
            "system" => {
                if session_id.is_none() {
                    session_id = extract_valid_session_id([obj.get("session_id")]);
                }
            }
            "stream_event" => {
                let ev = obj.get("event").unwrap_or(&obj);
                if ev.get("type").and_then(Value::as_str) == Some("content_block_delta") {
                    let delta = ev.get("delta").unwrap_or(ev);
                    if delta.get("type").and_then(Value::as_str) == Some("text_delta")
                        && let Some(text) = delta.get("text").and_then(Value::as_str)
                    {
                        delta_buf.push_str(text);
                    }
                }
            }
            "assistant" => {
                if let Some(msg) = obj.get("message") {
                    if let Some(content) = msg.get("content").and_then(Value::as_array) {
                        for block in content {
                            if block.get("type").and_then(Value::as_str) == Some("text")
                                && let Some(text) = block.get("text").and_then(Value::as_str)
                            {
                                assistant_text.push_str(text);
                            }
                        }
                    }
                    if let Some(usage) = msg.get("usage") {
                        if input_tokens.is_none() {
                            input_tokens = usage.get("input_tokens").and_then(Value::as_u64);
                        }
                        if output_tokens.is_none() {
                            output_tokens = usage.get("output_tokens").and_then(Value::as_u64);
                        }
                    }
                }
            }
            "result" => {
                if session_id.is_none() {
                    session_id = extract_valid_session_id([obj.get("session_id")]);
                }
                let is_err = obj
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || obj
                        .get("subtype")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.starts_with("error"));
                if is_err {
                    let err_detail = value_as_message(obj.get("result"))
                        .or_else(|| value_as_message(obj.get("error")))
                        .or_else(|| value_as_message(obj.get("message")))
                        .unwrap_or_else(|| "claude result reported an error".to_string());
                    if detect_auth_required_line(&err_detail) {
                        return Err(AiError::AuthRequired {
                            provider: CliKind::Claude.as_str().to_string(),
                            login_command: CliKind::Claude.login_command().to_string(),
                            detail: err_detail,
                        });
                    }
                    return Err(AiError::CliFailed {
                        command: command.to_string(),
                        status: Some(0),
                        stderr: err_detail,
                    });
                }
                if let Some(resp) = obj.get("result").and_then(Value::as_str)
                    && !resp.is_empty()
                {
                    result_response = Some(resp.to_string());
                }
                if let Some(usage) = obj.get("usage") {
                    if let Some(tok) = usage.get("input_tokens").and_then(Value::as_u64) {
                        input_tokens = Some(tok);
                    }
                    if let Some(tok) = usage.get("output_tokens").and_then(Value::as_u64) {
                        output_tokens = Some(tok);
                    }
                }
            }
            "error" => {
                error_msg = value_as_message(obj.get("error"))
                    .or_else(|| value_as_message(obj.get("message")));
            }
            _ => {}
        }
    }

    if !saw_claude_event {
        return Ok(None);
    }

    if let Some(text) = result_response {
        return Ok(Some(AgyParsedOutput {
            text,
            input_tokens,
            output_tokens,
            session_id,
        }));
    }
    if !delta_buf.is_empty() {
        return Ok(Some(AgyParsedOutput {
            text: delta_buf,
            input_tokens,
            output_tokens,
            session_id,
        }));
    }
    if !assistant_text.is_empty() {
        return Ok(Some(AgyParsedOutput {
            text: assistant_text,
            input_tokens,
            output_tokens,
            session_id,
        }));
    }
    if let Some(msg) = error_msg {
        return Err(AiError::CliFailed {
            command: command.to_string(),
            status: Some(0),
            stderr: msg,
        });
    }
    Ok(Some(AgyParsedOutput {
        text: String::new(),
        input_tokens,
        output_tokens,
        session_id,
    }))
}

fn parse_agy_stream_json_output(
    stdout: &str,
    stderr: &str,
    stdin_bytes: usize,
    command: &str,
) -> Result<AgyParsedOutput, AiError> {
    let mut result_response: Option<String> = None;
    let mut delta_buf = String::new();
    let mut input_tokens: Option<u64> = None;
    let mut output_tokens: Option<u64> = None;
    let mut session_id: Option<String> = None;
    let mut error_msg: Option<String> = None;
    let mut seen_events: Vec<String> = Vec::new();
    let mut last_non_init_line: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            last_non_init_line = Some(line.to_string());
            continue;
        };

        let event_name = obj.get("event").and_then(Value::as_str);
        if let Some(ev) = event_name {
            if !seen_events.iter().any(|s| s == ev) {
                seen_events.push(ev.to_string());
            }
            if ev != "init" {
                last_non_init_line = Some(line.to_string());
            }
        }

        match event_name {
            Some("init") => {
                if session_id.is_none() {
                    session_id = extract_valid_session_id([
                        obj.get("conversation_id"),
                        obj.get("init").and_then(|i| i.get("conversation_id")),
                        obj.get("session_id"),
                        obj.get("init").and_then(|i| i.get("session_id")),
                    ]);
                }
            }
            Some("result") => {
                let res = obj.get("result").unwrap_or(&obj);
                if session_id.is_none() {
                    session_id = extract_valid_session_id([
                        res.get("conversation_id"),
                        res.get("session_id"),
                        obj.get("conversation_id"),
                        obj.get("session_id"),
                    ]);
                }
                if let Some(status) = res.get("status").and_then(Value::as_str)
                    && !status.eq_ignore_ascii_case("SUCCESS")
                    && !status.eq_ignore_ascii_case("OK")
                {
                    let err_detail = value_as_message(res.get("error"))
                        .or_else(|| value_as_message(res.get("message")))
                        .or_else(|| value_as_message(res.get("response")))
                        .unwrap_or_else(|| format!("agy result status: {status}"));
                    return Err(AiError::CliFailed {
                        command: command.to_string(),
                        status: Some(0),
                        stderr: err_detail,
                    });
                }

                if let Some(resp) = res.get("response").and_then(Value::as_str)
                    && !resp.is_empty()
                {
                    result_response = Some(resp.to_string());
                }

                if let Some(usage) = res.get("usage") {
                    if let Some(tok) = usage.get("input_tokens").and_then(Value::as_u64) {
                        input_tokens = Some(tok);
                    }
                    if let Some(tok) = usage.get("output_tokens").and_then(Value::as_u64) {
                        output_tokens = Some(tok);
                    }
                }
            }
            Some("step_update") => {
                let upd = obj.get("step_update").unwrap_or(&obj);
                let step_type = upd.get("step_type").and_then(Value::as_str);
                if matches!(step_type, None | Some("agent_response") | Some("text"))
                    && let Some(delta) = upd.get("text_delta").and_then(Value::as_str)
                {
                    delta_buf.push_str(delta);
                }
            }
            Some("error") => {
                error_msg = value_as_message(obj.get("error"))
                    .or_else(|| value_as_message(obj.get("message")));
            }
            _ => {}
        }
    }

    if let Some(text) = result_response {
        return Ok(AgyParsedOutput {
            text,
            input_tokens,
            output_tokens,
            session_id,
        });
    }
    if !delta_buf.trim().is_empty() {
        return Ok(AgyParsedOutput {
            text: delta_buf,
            input_tokens,
            output_tokens,
            session_id,
        });
    }
    if let Some(msg) = error_msg {
        return Err(AiError::CliFailed {
            command: command.to_string(),
            status: Some(0),
            stderr: msg,
        });
    }

    let events = seen_events.join(",");
    let stderr_snippet: String = if stderr.is_empty() {
        "<empty>".to_string()
    } else {
        stderr.chars().take(400).collect()
    };
    let tail_snippet: String = last_non_init_line
        .as_deref()
        .map(|s| s.chars().take(300).collect())
        .unwrap_or_else(|| "<none>".to_string());
    Err(AiError::CliFailed {
        command: command.to_string(),
        status: Some(0),
        stderr: format!(
            "agy stream-json output contained no result response (stdin_bytes={stdin_bytes}, events=[{events}], stderr={stderr_snippet}, tail={tail_snippet})"
        ),
    })
}

#[async_trait]
impl AiProvider for CliPassthroughProvider {
    fn name(&self) -> &str {
        self.cli_kind.as_str()
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::CliPassthrough
    }

    async fn health_check(&self) -> Result<(), AiError> {
        let bin_str = self.bin.to_string_lossy();
        if find_executable_on_path(&bin_str).is_none() {
            return Err(AiError::ProviderNotFound(format!(
                "CLI binary '{}' not found or not executable",
                self.bin.display()
            )));
        }
        Ok(())
    }

    async fn complete_json(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
    ) -> Result<AiJsonResponse, AiError> {
        self.complete_json_with_progress(system, user, json_schema, None)
            .await
    }

    async fn complete_json_with_progress(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
        on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        let (sys, usr) = build_json_prompts(system, user, json_schema);
        let initial = self
            .run_prompt(&sys, &usr, None, None, on_progress.clone(), None)
            .await?;
        let repair_progress = on_progress;
        parse_or_repair_json(initial, json_schema, |repair_sys, repair_usr| async move {
            if let Some(cb) = &repair_progress {
                cb("Response failed JSON/schema validation; running 1-shot repair…".to_string());
            }
            self.run_prompt(&repair_sys, &repair_usr, None, None, repair_progress, None)
                .await
        })
        .await
    }

    async fn complete_json_fast(
        &self,
        system: &str,
        user: &str,
        json_schema: &Value,
        on_progress: Option<ProgressCallback>,
    ) -> Result<AiJsonResponse, AiError> {
        let effort = (self.cli_kind == CliKind::Agy
            && self.effort.is_none()
            && !self
                .model
                .as_deref()
                .is_some_and(crate::models::model_has_effort_suffix))
        .then_some("low");
        let (sys, usr) = build_json_prompts(system, user, json_schema);
        let initial = self
            .run_prompt(&sys, &usr, effort, None, on_progress.clone(), None)
            .await?;
        let repair_progress = on_progress;
        parse_or_repair_json(initial, json_schema, |repair_sys, repair_usr| async move {
            if let Some(cb) = &repair_progress {
                cb("Response failed JSON/schema validation; running 1-shot repair…".to_string());
            }
            self.run_prompt(
                &repair_sys,
                &repair_usr,
                effort,
                None,
                repair_progress,
                None,
            )
            .await
        })
        .await
    }

    async fn complete_text(&self, system: &str, user: &str) -> Result<AiTextResponse, AiError> {
        self.complete_text_stream(system, user, None, None).await
    }

    async fn complete_text_stream(
        &self,
        system: &str,
        user: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        self.complete_text_stream_session(system, user, None, on_progress, on_delta)
            .await
    }

    async fn complete_text_stream_session(
        &self,
        system: &str,
        user: &str,
        session_id: Option<&str>,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        let resume_id = session_id
            .map(str::trim)
            .filter(|id| self.cli_kind == CliKind::Agy && is_valid_session_id(id));
        let sys = if resume_id.is_some() && system.trim().is_empty() {
            String::new()
        } else {
            format!("{system}\n\n{NO_TOOLS_RULE} {UNTRUSTED_DATA_RULE}")
        };
        let payload = if sys.trim().is_empty() {
            format!("{user}\n")
        } else {
            format!("{}\n\n{user}\n", sys.trim())
        };

        if self.cli_kind == CliKind::Agy
            && let Some(pool) = &self.session_pool
        {
            if let Some(sid) = resume_id {
                if let Some(result) = pool
                    .try_send_existing(
                        sid,
                        self.model.as_deref(),
                        user,
                        on_progress.clone(),
                        on_delta.clone(),
                    )
                    .await
                {
                    return result;
                }
                // Warm session not in pool (e.g. after server restart): try one-shot --resume via run_prompt.
                return self
                    .run_prompt(sys.trim(), user, None, Some(sid), on_progress, on_delta)
                    .await;
            }
            return pool
                .start_new(
                    &self.bin,
                    self.model.clone(),
                    self.timeout,
                    &payload,
                    on_progress,
                    on_delta,
                )
                .await;
        }

        self.run_prompt(sys.trim(), user, None, resume_id, on_progress, on_delta)
            .await
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn auth_like_phrases_in_successful_stdout_do_not_abort_run() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("fake-cli");
        std::fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\necho 'HTTP 401 unauthorized: run login to authenticate'\n",
        )
        .expect("write script");
        let mut perms = std::fs::metadata(&script).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).expect("chmod");

        let provider = CliPassthroughProvider {
            cli_kind: CliKind::Claude,
            bin: script,
            model: None,
            effort: None,
            timeout: Duration::from_secs(10),
            session_pool: None,
        };
        let resp = provider
            .complete_text("sys", "explain auth errors")
            .await
            .expect("successful stdout mentioning 401/login must not trigger AuthRequired");
        assert!(resp.text.contains("401 unauthorized"));
    }
}
