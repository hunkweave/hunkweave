use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::cli_adapter::{
    CliKind, ProcessGroupGuard, SESSION_MARKER_ENV, detect_auth_required_line,
    extract_valid_session_id, is_valid_session_id, value_as_message,
};
use crate::provider::{AiError, AiTextResponse, AiUsage, ProgressCallback, TextDeltaCallback};

const MAX_PERSISTENT_SESSIONS: usize = 4;
const IDLE_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_STDERR_CHARS: usize = 4000;

/// Keeps a warm `agy --input-format stream-json --output-format stream-json` process
/// alive between turns so follow-up Ask chat messages execute without relaunching the CLI.
pub struct PersistentAgySession {
    command_display: String,
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    stderr_tail: Arc<StdMutex<String>>,
    auth_error: Arc<StdMutex<Option<String>>>,
    auth_notify: Arc<tokio::sync::Notify>,
    _sandbox_dir: Option<tempfile::TempDir>,
    group: ProcessGroupGuard,
    model: Option<String>,
    conversation_id: Option<String>,
    turns_completed: u64,
    cumulative_input_tokens: u64,
    cumulative_output_tokens: u64,
    last_used: Instant,
    timeout: Duration,
    eof_reached: bool,
}

impl PersistentAgySession {
    async fn spawn(bin: &Path, model: Option<String>, timeout: Duration) -> Result<Self, AiError> {
        let mut args = vec![
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--disable-slash-commands".to_string(),
            "--settings".to_string(),
            r#"{"toolPermission":"strict"}"#.to_string(),
        ];
        if let Some(m) = model
            .as_deref()
            .filter(|m| crate::models::is_valid_model_id(m))
        {
            args.push("--model".to_string());
            args.push(m.to_string());
        }

        let sandbox_dir = tempfile::TempDir::new().ok();
        let mut cmd = Command::new(bin);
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
                    return Err(AiError::CliSpawn(format!("{}: {err}", bin.display())));
                }
            }
        };

        let pgid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AiError::CliSpawn("failed to pipe stdin to agy".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AiError::CliSpawn("failed to pipe stdout from agy".to_string()))?;
        let stderr = child.stderr.take();

        let stderr_tail = Arc::new(StdMutex::new(String::new()));
        let auth_error = Arc::new(StdMutex::new(None));
        let auth_notify = Arc::new(tokio::sync::Notify::new());
        if let Some(stderr) = stderr {
            let tail_buf = Arc::clone(&stderr_tail);
            let auth_buf = Arc::clone(&auth_error);
            let notify = Arc::clone(&auth_notify);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if detect_auth_required_line(trimmed) {
                        if let Ok(mut guard) = auth_buf.lock()
                            && guard.is_none()
                        {
                            *guard = Some(trimmed.to_string());
                        }
                        notify.notify_waiters();
                    }
                    if let Ok(mut guard) = tail_buf.lock() {
                        if !guard.is_empty() {
                            guard.push('\n');
                        }
                        guard.push_str(&line);
                        let excess = guard.chars().count().saturating_sub(MAX_STDERR_CHARS);
                        if excess > 0 {
                            let split = guard
                                .char_indices()
                                .nth(excess)
                                .map_or(guard.len(), |(idx, _)| idx);
                            guard.drain(..split);
                        }
                    }
                }
            });
        }

        Ok(Self {
            command_display: bin.display().to_string(),
            child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
            stderr_tail,
            auth_error,
            auth_notify,
            _sandbox_dir: sandbox_dir,
            group: ProcessGroupGuard::new(pgid),
            model,
            conversation_id: None,
            turns_completed: 0,
            cumulative_input_tokens: 0,
            cumulative_output_tokens: 0,
            last_used: Instant::now(),
            timeout: timeout.max(Duration::from_millis(1)),
            eof_reached: false,
        })
    }

    fn is_alive(&mut self) -> bool {
        !self.eof_reached && self.child.try_wait().ok().flatten().is_none()
    }

    fn stderr_snapshot(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|g| g.trim().to_string())
            .unwrap_or_default()
    }

    fn take_auth_error(&self) -> Option<AiError> {
        let detail = self.auth_error.lock().ok()?.clone()?;
        Some(AiError::AuthRequired {
            provider: CliKind::Agy.as_str().to_string(),
            login_command: CliKind::Agy.login_command().to_string(),
            detail,
        })
    }

    async fn send_turn(
        &mut self,
        payload: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        if let Some(err) = self.take_auth_error() {
            return Err(err);
        }
        let mut wire = serde_json::to_string(&serde_json::json!({
            "event": "user",
            "message": { "content": payload }
        }))
        .map_err(|err| {
            AiError::Other(format!("failed to encode agy stream-json payload: {err}"))
        })?;
        wire.push('\n');

        self.stdin
            .write_all(wire.as_bytes())
            .await
            .map_err(|err| AiError::CliFailed {
                command: self.command_display.clone(),
                status: None,
                stderr: format!("failed to write to persistent agy stdin: {err}"),
            })?;
        self.stdin.flush().await.map_err(|err| AiError::CliFailed {
            command: self.command_display.clone(),
            status: None,
            stderr: format!("failed to flush persistent agy stdin: {err}"),
        })?;

        let timeout = self.timeout;
        let read_turn = async {
            let mut delta_buf = String::new();
            let mut step_input_tokens: Option<u64> = None;
            let mut step_output_tokens: Option<u64> = None;
            let mut error_msg: Option<String> = None;
            let mut last_tool_msg = String::new();

            loop {
                if let Some(err) = self.take_auth_error() {
                    return Err(err);
                }
                let next_line = tokio::select! {
                    line = self.stdout.next_line() => line?,
                    _ = self.auth_notify.notified() => {
                        if let Some(err) = self.take_auth_error() {
                            return Err(err);
                        }
                        continue;
                    }
                };
                match next_line {
                    Some(raw_line) => {
                        let trimmed = raw_line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };
                        match obj.get("event").and_then(Value::as_str) {
                            Some("init") => {
                                if self.conversation_id.is_none() {
                                    self.conversation_id = extract_valid_session_id([
                                        obj.get("conversation_id"),
                                        obj.get("init").and_then(|i| i.get("conversation_id")),
                                        obj.get("session_id"),
                                        obj.get("init").and_then(|i| i.get("session_id")),
                                    ]);
                                }
                            }
                            Some("step_update") => {
                                let upd = obj.get("step_update").unwrap_or(&obj);
                                let step_type = upd.get("step_type").and_then(Value::as_str);
                                let state =
                                    upd.get("state").and_then(Value::as_str).unwrap_or("ACTIVE");

                                if step_type == Some("tool") {
                                    let tool_name = upd
                                        .get("tool_name")
                                        .and_then(Value::as_str)
                                        .unwrap_or("unknown");
                                    let msg = format!("agy tool: {tool_name} ({state})");
                                    if msg != last_tool_msg {
                                        last_tool_msg = msg.clone();
                                        if let Some(cb) = &on_progress {
                                            cb(msg);
                                        }
                                    }
                                } else if matches!(
                                    step_type,
                                    None | Some("agent_response") | Some("text")
                                ) {
                                    if let Some(delta) =
                                        upd.get("text_delta").and_then(Value::as_str)
                                        && !delta.is_empty()
                                    {
                                        delta_buf.push_str(delta);
                                        if let Some(cb) = &on_delta {
                                            cb(delta.to_string());
                                        }
                                    }
                                    if state == "DONE"
                                        && let Some(usage) = upd.get("usage")
                                    {
                                        if let Some(tok) =
                                            usage.get("input_tokens").and_then(Value::as_u64)
                                        {
                                            step_input_tokens = Some(tok);
                                        }
                                        if let Some(tok) =
                                            usage.get("output_tokens").and_then(Value::as_u64)
                                        {
                                            step_output_tokens = Some(tok);
                                        }
                                    }
                                }
                            }
                            Some("result") => {
                                let res = obj.get("result").unwrap_or(&obj);
                                if self.conversation_id.is_none() {
                                    self.conversation_id = extract_valid_session_id([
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
                                        command: self.command_display.clone(),
                                        status: Some(0),
                                        stderr: err_detail,
                                    });
                                }

                                let text = res
                                    .get("response")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                                    .unwrap_or(delta_buf);

                                let res_usage = res.get("usage");
                                let res_in = res_usage
                                    .and_then(|u| u.get("input_tokens"))
                                    .and_then(Value::as_u64);
                                let res_out = res_usage
                                    .and_then(|u| u.get("output_tokens"))
                                    .and_then(Value::as_u64);
                                let num_turns = res.get("num_turns").and_then(Value::as_u64);

                                let turn_in = step_input_tokens.or_else(|| {
                                    res_in.map(|total| {
                                        if self.turns_completed > 0
                                            && num_turns.is_some_and(|n| n > 1)
                                        {
                                            total.saturating_sub(self.cumulative_input_tokens)
                                        } else {
                                            total
                                        }
                                    })
                                });
                                let turn_out = step_output_tokens.or_else(|| {
                                    res_out.map(|total| {
                                        if self.turns_completed > 0
                                            && num_turns.is_some_and(|n| n > 1)
                                        {
                                            total.saturating_sub(self.cumulative_output_tokens)
                                        } else {
                                            total
                                        }
                                    })
                                });

                                if let Some(total) = res_in {
                                    self.cumulative_input_tokens = total;
                                } else if let Some(turn) = turn_in {
                                    self.cumulative_input_tokens =
                                        self.cumulative_input_tokens.saturating_add(turn);
                                }
                                if let Some(total) = res_out {
                                    self.cumulative_output_tokens = total;
                                } else if let Some(turn) = turn_out {
                                    self.cumulative_output_tokens =
                                        self.cumulative_output_tokens.saturating_add(turn);
                                }

                                self.turns_completed = self.turns_completed.saturating_add(1);
                                self.last_used = Instant::now();

                                return Ok(AiTextResponse {
                                    text,
                                    usage: AiUsage {
                                        input_tokens: turn_in,
                                        output_tokens: turn_out,
                                        prompt_bytes: payload.len(),
                                    },
                                    session_id: self.conversation_id.clone(),
                                });
                            }
                            Some("error") => {
                                error_msg = value_as_message(obj.get("error"))
                                    .or_else(|| value_as_message(obj.get("message")));
                            }
                            _ => {}
                        }
                    }
                    None => {
                        self.eof_reached = true;
                        if !delta_buf.trim().is_empty() {
                            self.turns_completed = self.turns_completed.saturating_add(1);
                            self.last_used = Instant::now();
                            return Ok(AiTextResponse {
                                text: delta_buf,
                                usage: AiUsage {
                                    input_tokens: step_input_tokens,
                                    output_tokens: step_output_tokens,
                                    prompt_bytes: payload.len(),
                                },
                                session_id: self.conversation_id.clone(),
                            });
                        }
                        if let Some(err) = self.take_auth_error() {
                            return Err(err);
                        }
                        let exit_status =
                            self.child.try_wait().ok().flatten().and_then(|s| s.code());
                        let stderr = error_msg.unwrap_or_else(|| {
                            let snap = self.stderr_snapshot();
                            if snap.is_empty() {
                                "persistent agy process closed stdout unexpectedly".to_string()
                            } else {
                                snap
                            }
                        });
                        if let Some(detail) = stderr
                            .lines()
                            .map(str::trim)
                            .find(|line| detect_auth_required_line(line))
                        {
                            return Err(AiError::AuthRequired {
                                provider: CliKind::Agy.as_str().to_string(),
                                login_command: CliKind::Agy.login_command().to_string(),
                                detail: detail.to_string(),
                            });
                        }
                        return Err(AiError::CliFailed {
                            command: self.command_display.clone(),
                            status: exit_status,
                            stderr,
                        });
                    }
                }
            }
        };

        tokio::time::timeout(timeout, read_turn)
            .await
            .map_err(|_| AiError::Timeout {
                operation: "persistent agy chat turn".to_string(),
                timeout_secs: timeout.as_secs().max(1),
            })?
    }
}

impl Drop for PersistentAgySession {
    fn drop(&mut self) {
        self.group.kill();
    }
}

/// Bounded pool of warm persistent `agy` CLI processes keyed by `session_id`.
#[derive(Default)]
pub struct AgySessionPool {
    sessions: Mutex<HashMap<String, PersistentAgySession>>,
    next_fallback_id: AtomicU64,
}

impl AgySessionPool {
    pub fn new() -> Self {
        Self::default()
    }

    fn reap_expired_locked(sessions: &mut HashMap<String, PersistentAgySession>) {
        let now = Instant::now();
        sessions.retain(|_, s| now.duration_since(s.last_used) < IDLE_TTL);
    }

    fn evict_oldest_if_full_locked(sessions: &mut HashMap<String, PersistentAgySession>) {
        while sessions.len() >= MAX_PERSISTENT_SESSIONS {
            if let Some(oldest_key) = sessions
                .iter()
                .min_by_key(|(_, s)| s.last_used)
                .map(|(k, _)| k.clone())
            {
                sessions.remove(&oldest_key);
            } else {
                break;
            }
        }
    }

    async fn store_session(&self, session_id: String, session: PersistentAgySession) {
        let mut guard = self.sessions.lock().await;
        Self::reap_expired_locked(&mut guard);
        Self::evict_oldest_if_full_locked(&mut guard);
        guard.insert(session_id, session);
    }

    fn allocate_fallback_id(&self) -> String {
        let n = self.next_fallback_id.fetch_add(1, Ordering::Relaxed) + 1;
        format!("agy-live-{n}")
    }

    /// Attempts to run a follow-up turn on an already-running `agy` process matching `session_id`
    /// and `expected_model`. Returns `None` if no warm process exists for that key.
    pub async fn try_send_existing(
        &self,
        session_id: &str,
        expected_model: Option<&str>,
        payload: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Option<Result<AiTextResponse, AiError>> {
        let mut session = {
            let mut guard = self.sessions.lock().await;
            Self::reap_expired_locked(&mut guard);
            let matching_model = guard
                .get(session_id)
                .is_some_and(|s| s.model.as_deref() == expected_model);
            if !matching_model {
                // Model changed or session missing; drop stale warm process if model differed.
                guard.remove(session_id);
                return None;
            }
            guard.remove(session_id)?
        };

        let res = session.send_turn(payload, on_progress, on_delta).await;
        match res {
            Ok(mut resp) => {
                let effective_id = resp
                    .session_id
                    .as_deref()
                    .filter(|id| is_valid_session_id(id))
                    .map(str::to_string)
                    .unwrap_or_else(|| session_id.to_string());
                session.conversation_id = Some(effective_id.clone());
                resp.session_id = Some(effective_id.clone());
                if session.is_alive() {
                    self.store_session(effective_id, session).await;
                } else {
                    drop(session);
                }
                Some(Ok(resp))
            }
            Err(err) => {
                // Drop failed/desynced process rather than returning it to the pool.
                drop(session);
                Some(Err(err))
            }
        }
    }

    /// Spawns a new persistent `agy` process, runs Turn 1 with `payload`, and keeps it warm for follow-ups.
    pub async fn start_new(
        &self,
        bin: &Path,
        model: Option<String>,
        timeout: Duration,
        payload: &str,
        on_progress: Option<ProgressCallback>,
        on_delta: Option<TextDeltaCallback>,
    ) -> Result<AiTextResponse, AiError> {
        let mut session = PersistentAgySession::spawn(bin, model, timeout).await?;
        let mut resp = session.send_turn(payload, on_progress, on_delta).await?;
        let sid = resp
            .session_id
            .as_deref()
            .filter(|id| is_valid_session_id(id))
            .map(str::to_string)
            .unwrap_or_else(|| self.allocate_fallback_id());
        session.conversation_id = Some(sid.clone());
        resp.session_id = Some(sid.clone());
        if session.is_alive() {
            self.store_session(sid, session).await;
        } else {
            drop(session);
        }
        Ok(resp)
    }

    /// Terminates and removes one warm session by ID.
    pub async fn close_session(&self, session_id: &str) -> bool {
        let mut guard = self.sessions.lock().await;
        guard.remove(session_id).is_some()
    }

    /// Terminates and removes all warm sessions in the pool.
    pub async fn close_all(&self) {
        let mut guard = self.sessions.lock().await;
        guard.clear();
    }
}
