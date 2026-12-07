//! CLI entrypoint, target/PR resolution, and benchmark runner for `hunkweave`.

pub mod bench;
pub mod pr;
pub mod targets;
pub mod upgrade;

use std::io::{self, BufRead, ErrorKind, Write};

use hunkweave_core::git::{DiffScope, RepoInput};
use hunkweave_core::types::{HunkLedger, NoiseClass};
use hunkweave_server::ServerError;

/// Prints `banner` and reads a confirmation line from `reader`.
///
/// EOF (`0` bytes read) returns `Ok(false)` so non-interactive closed stdin never
/// defaults to sending code to an AI provider. An explicit Enter (`"\n"`) or `y`/`yes`
/// returns `Ok(true)`.
pub fn confirm_from_reader<R: BufRead>(mut reader: R, banner: &str) -> io::Result<bool> {
    print!("{banner} ");
    io::stdout().flush()?;
    let mut line = String::new();
    let bytes_read = reader.read_line(&mut line)?;
    if bytes_read == 0 {
        return Ok(false);
    }
    let trimmed = line.trim().to_ascii_lowercase();
    Ok(trimmed.is_empty() || trimmed == "y" || trimmed == "yes")
}

/// Prints `banner` and reads a confirmation line from standard input.
pub fn confirm_continue(banner: &str) -> io::Result<bool> {
    confirm_from_reader(io::stdin().lock(), banner)
}

/// Outcome of the pre-flight privacy check before anything is sent to an AI provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiConsent {
    Granted,
    Declined,
    /// stdin is not a terminal and `--yes` was not passed: nobody could have agreed.
    NonInteractive,
}

/// Decides AI consent: `--yes` grants, a non-terminal stdin never does, otherwise ask.
pub fn resolve_ai_consent<R: BufRead>(
    yes: bool,
    stdin_is_terminal: bool,
    reader: R,
    banner: &str,
) -> io::Result<AiConsent> {
    if yes {
        return Ok(AiConsent::Granted);
    }
    if !stdin_is_terminal {
        return Ok(AiConsent::NonInteractive);
    }
    Ok(if confirm_from_reader(reader, banner)? {
        AiConsent::Granted
    } else {
        AiConsent::Declined
    })
}

/// One-line description of the reviewed targets, e.g. `api (main...HEAD), web (working tree)`.
pub fn describe_targets(repos: &[RepoInput]) -> String {
    repos
        .iter()
        .map(|repo| {
            let scope = match &repo.scope {
                DiffScope::WorkingTree { staged_only: true } => "staged changes".to_string(),
                DiffScope::WorkingTree { staged_only: false } => "working tree".to_string(),
                DiffScope::Unstaged => "unstaged changes".to_string(),
                DiffScope::Range(range) => range.clone(),
                DiffScope::RangePlusWorkingTree(range) => format!("{range} + working tree"),
                DiffScope::CommitRefs { base_sha, head_sha } => format!("{base_sha}..{head_sha}"),
            };
            format!("{} ({scope})", repo.repo_id)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Message shown instead of an empty review when the targets contain no changes.
pub fn no_changes_message(repos: &[RepoInput]) -> String {
    format!(
        "No changes found for {}\nHint: commit or edit something, or pass a range such as `main..HEAD`.",
        describe_targets(repos)
    )
}

/// Readable message for a failed bind on `port`.
pub fn describe_bind_error(err: &ServerError, port: u16) -> String {
    match err {
        ServerError::Io(io_err) if io_err.kind() == ErrorKind::AddrInUse => {
            format!("port {port} is already in use — pass --port 0 or another port")
        }
        other => other.to_string(),
    }
}

/// Formats the pre-flight privacy and size confirmation banner shown prior to AI analysis.
pub fn format_preflight_banner(
    ledger: &HunkLedger,
    provider_name: &str,
    model: Option<&str>,
) -> String {
    let mut handwritten_files = 0usize;
    let mut handwritten_lines = 0usize;
    let mut excluded_noise_files = 0usize;
    let mut sensitive_files = 0usize;

    for file in &ledger.files {
        if file.is_sensitive {
            sensitive_files += 1;
        } else if file.noise == NoiseClass::HandWritten {
            handwritten_files += 1;
            handwritten_lines = handwritten_lines
                .saturating_add(file.added_lines)
                .saturating_add(file.removed_lines);
        } else {
            excluded_noise_files += 1;
        }
    }

    let model_label = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");

    format!(
        "Ready to analyze {handwritten_files} hand-written files (~{handwritten_lines} lines; {excluded_noise_files} generated/bulk + {sensitive_files} sensitive files excluded) via {provider_name}/{model_label}.\nThe diff is sent to the provider together with any spec files, commit subjects and PR descriptions.\nContinue? [Y/n]"
    )
}
