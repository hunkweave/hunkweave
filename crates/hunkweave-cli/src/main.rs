use std::env;
use std::fmt;
use std::io::{self, IsTerminal, Read, Write};
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;

use clap::error::ErrorKind;
use clap::parser::ValueSource;
use clap::{Args, CommandFactory, FromArgMatches, Parser, Subcommand};
use hunkweave_ai::analyzer::{AnalysisInput, StrategyKind};
use hunkweave_ai::provider::{ProviderChoice, resolve_provider};
use hunkweave_cli::bench::run_benchmark;
use hunkweave_cli::pr::{
    CliPrMetadataFetcher, default_xdg_cache_base, discover_local_candidate_dirs, resolve_pr_targets,
};
use hunkweave_cli::targets::resolve_targets;
use hunkweave_cli::{
    AiConsent, describe_bind_error, format_preflight_banner, no_changes_message, resolve_ai_consent,
};
use hunkweave_core::collect::{ReviewData, collect_review_data};
use hunkweave_core::config::Config;
use hunkweave_core::discover::repo_toplevel;
use hunkweave_core::git::RepoInput;
use hunkweave_core::git::compute_working_tree_fingerprint;
use hunkweave_core::ledger::build_ai_input_digests;
use hunkweave_core::selection::{ReviewSelection, normalize_exclude_globs};
use hunkweave_core::store::StateStore;
use hunkweave_core::types::HunkLedger;
use hunkweave_server::review::Review;
use hunkweave_server::start::{FlagsGiven, StartDefaults, StartOptions};
use hunkweave_server::{AppState, ServerConfig, bind_and_serve};

#[derive(Debug, Parser)]
#[command(
    name = "hunkweave",
    version,
    about = "Story-driven local code review cockpit"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Repository targets, ranges (e.g. main..HEAD), or ./repo:range pairs
    #[arg(value_name = "TARGETS")]
    targets: Vec<String>,

    /// Review staged changes only
    #[arg(long)]
    staged: bool,

    /// Include working tree (unstaged + untracked) changes
    #[arg(long)]
    working_tree: bool,

    #[command(flatten)]
    review: SharedReviewArgs,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Review one or more GitHub PRs or GitLab MRs using local git objects
    Pr(PrArgs),
    /// Benchmark DigestAiAnalyzer vs AstHybridAnalyzer on the same diff ledger
    Bench(BenchArgs),
    /// Run the local HTTP/SSE server (for IDE extensions or headless automation)
    Serve(ServeArgs),
    /// Print the JSON Schema for IDE-client wire types (handshake, health, session, notes)
    Schema(SchemaArgs),
    /// Upgrade hunkweave to the latest GitHub Release
    Upgrade(UpgradeArgs),
}

#[derive(Debug, Args)]
struct UpgradeArgs {
    /// Install a specific release tag (e.g. v0.3.0)
    #[arg(long, value_name = "TAG")]
    version: Option<String>,

    /// Include prerelease tags when checking for the latest release
    #[arg(long)]
    prerelease: bool,

    /// Check for an available update without replacing the binary
    #[arg(long)]
    check: bool,

    /// Reinstall even if the resolved release matches the current version
    #[arg(long)]
    force: bool,

    /// Emit machine-readable JSON output on stdout
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct SchemaArgs {
    /// Write the schema to this file instead of stdout
    #[arg(long, value_name = "FILE")]
    out: Option<PathBuf>,
}

#[derive(Debug, Args)]
struct ServeArgs {
    /// Local HTTP bind port on 127.0.0.1 (0 = ephemeral)
    #[arg(long, value_name = "PORT", default_value_t = 0)]
    port: u16,

    /// Run without opening a browser or printing interactive banners
    #[arg(long)]
    headless: bool,

    /// Print connection handshake as a single JSON line on stdout
    #[arg(long)]
    json: bool,

    /// Exit automatically when stdin reaches EOF (for IDE extension host lifecycle)
    #[arg(long)]
    exit_on_stdin_eof: bool,
}

#[derive(Debug, Args, Clone)]
struct SharedReviewArgs {
    /// Optional design spec / PRD markdown files for spec traceability
    #[arg(long = "spec", value_name = "PATH")]
    specs: Vec<PathBuf>,

    /// Exclude changed files matching these .gitignore-style glob patterns before analysis
    #[arg(long = "exclude", value_name = "GLOB")]
    exclude: Vec<String>,

    /// Freeform reviewer intent text appended to spec context
    #[arg(long, value_name = "TEXT")]
    intent: Option<String>,

    /// Analysis strategy (digest-ai | ast-hybrid | none)
    #[arg(long, value_name = "STRATEGY")]
    strategy: Option<String>,

    /// AI provider (auto | claude | codex | agy | copilot)
    #[arg(long, value_name = "PROVIDER")]
    provider: Option<String>,

    /// Model override for the selected AI provider
    #[arg(long, value_name = "MODEL")]
    model: Option<String>,

    /// Named review session override
    #[arg(long, value_name = "NAME")]
    session: Option<String>,

    /// Local HTTP bind port on 127.0.0.1 (0 = ephemeral)
    #[arg(long, value_name = "PORT", default_value_t = 0)]
    port: u16,

    /// Do not automatically open the browser
    #[arg(long)]
    no_open: bool,

    /// Force fresh AI analysis bypassing SQLite analysis_cache
    #[arg(long)]
    refresh: bool,

    /// Skip the interactive pre-flight confirmation prompt
    #[arg(long, short = 'y')]
    yes: bool,
}

#[derive(Debug, Args)]
struct PrArgs {
    /// One or more PR/MR URLs or PR numbers in the current repo
    #[arg(required = true, value_name = "URL_OR_NUM")]
    pr_targets: Vec<String>,

    /// Do not inject PR title/description as synthetic spec context
    #[arg(long)]
    no_pr_context: bool,

    #[command(flatten)]
    review: SharedReviewArgs,
}

#[derive(Debug, Args)]
struct BenchArgs {
    /// Repository targets, ranges, or ./repo:range pairs
    #[arg(value_name = "TARGETS")]
    targets: Vec<String>,

    /// Optional design spec / PRD markdown files
    #[arg(long = "spec", value_name = "PATH")]
    specs: Vec<PathBuf>,

    /// Exclude changed files matching these .gitignore-style glob patterns before analysis
    #[arg(long = "exclude", value_name = "GLOB")]
    exclude: Vec<String>,

    /// Freeform reviewer intent text
    #[arg(long, value_name = "TEXT")]
    intent: Option<String>,

    /// AI provider (auto | claude | codex | agy | copilot)
    #[arg(long, value_name = "PROVIDER")]
    provider: Option<String>,

    /// Model override for the selected AI provider
    #[arg(long, value_name = "MODEL")]
    model: Option<String>,

    /// Optional output directory for bench-report.json and bench-report.md
    #[arg(long, value_name = "DIR")]
    out: Option<PathBuf>,

    /// Skip the interactive pre-flight confirmation prompt
    #[arg(long, short = 'y')]
    yes: bool,
}

/// Parses the command line, rejecting root-level flags placed before a subcommand:
/// each subcommand has its own flags, so those would be dropped silently.
fn parse_cli<I, T>(argv: I) -> Result<Cli, clap::Error>
where
    I: IntoIterator<Item = T>,
    T: Into<std::ffi::OsString> + Clone,
{
    let mut cmd = Cli::command();
    let matches = cmd.clone().try_get_matches_from(argv)?;
    if let Some((subcommand, _)) = matches.subcommand() {
        let misplaced: Vec<String> = cmd
            .get_arguments()
            .filter(|arg| !arg.is_positional())
            .filter(|arg| {
                matches.value_source(arg.get_id().as_str()) == Some(ValueSource::CommandLine)
            })
            .filter_map(|arg| arg.get_long().map(|long| format!("--{long}")))
            .collect();
        if !misplaced.is_empty() {
            return Err(cmd.error(
                ErrorKind::ArgumentConflict,
                format!(
                    "{} cannot be used before the `{subcommand}` subcommand; put it after, e.g. `hunkweave {subcommand} ... {}`",
                    misplaced.join(", "),
                    misplaced[0]
                ),
            ));
        }
    }
    Cli::from_arg_matches(&matches)
}

/// Exit code when the requested targets contain no changes.
const EXIT_NO_CHANGES: i32 = 2;

/// The targets resolved fine but there is nothing to review.
#[derive(Debug)]
struct NoChanges(String);

impl fmt::Display for NoChanges {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NoChanges {}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        if let Some(no_changes) = err.downcast_ref::<NoChanges>() {
            eprintln!("{no_changes}");
            std::process::exit(EXIT_NO_CHANGES);
        }
        eprintln!("Error: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let cli = parse_cli(env::args_os()).unwrap_or_else(|err| err.exit());
    let mut config = Config::load_or_default(None)?;
    let cwd = env::current_dir()?;

    match cli.command {
        Some(Commands::Bench(args)) => {
            let repos = resolve_targets(&args.targets, &cwd, false, false)?;
            let inputs = build_session_inputs(
                &repos,
                &args.specs,
                args.intent.as_deref(),
                Vec::new(),
                &args.exclude,
                &config,
            )?;
            if inputs.ledger.files.is_empty() {
                return Err(Box::new(NoChanges(no_changes_message(&repos))));
            }

            let provider_str = args.provider.as_deref().unwrap_or(&config.default_provider);
            let provider_choice = ProviderChoice::from_str(provider_str)?;
            let effective_model = args.model.clone().or_else(|| config.default_model.clone());
            if let Some(ref model_id) = effective_model
                && !hunkweave_ai::is_valid_model_id(model_id)
            {
                return Err(format!("invalid model identifier '{model_id}'").into());
            }
            let provider =
                resolve_provider(provider_choice, effective_model.as_deref(), &config).await?;

            match ai_preflight_consent(
                args.yes,
                &inputs.ledger,
                provider.name(),
                effective_model.as_deref(),
            )? {
                AiConsent::Granted => {}
                AiConsent::Declined => {
                    return Err("benchmark cancelled: it needs an AI provider".into());
                }
                AiConsent::NonInteractive => {
                    return Err(
                        "stdin is not a terminal, so nothing was sent to the AI provider — pass --yes to run the benchmark non-interactively"
                            .into(),
                    );
                }
            }

            let input = AnalysisInput {
                digests: build_ai_input_digests(&inputs.ledger),
                ledger: inputs.ledger,
                commit_subjects: inputs.commit_subjects,
                spec_texts: inputs.spec_texts,
                repos,
            };

            let report = run_benchmark(&input, provider.as_ref(), args.out.as_deref()).await?;
            print!("{}", report.markdown_table);
            if let Some(out_dir) = &args.out {
                println!(
                    "Wrote benchmark reports to {} and {}",
                    out_dir.join("bench-report.json").display(),
                    out_dir.join("bench-report.md").display()
                );
            }
            Ok(())
        }
        Some(Commands::Pr(args)) => {
            let candidates = discover_local_candidate_dirs(&cwd);
            let cache_base = default_xdg_cache_base()?;
            let fetcher = CliPrMetadataFetcher::default();
            let resolved = resolve_pr_targets(
                &args.pr_targets,
                &fetcher,
                &candidates,
                &cache_base,
                !args.no_pr_context,
            )
            .await?;
            launch_review_server(
                resolved.repos,
                resolved.spec_texts,
                &args.review,
                &mut config,
            )
            .await
        }
        Some(Commands::Schema(args)) => {
            let text = hunkweave_server::schema::api_schema_pretty();
            match args.out {
                Some(path) => std::fs::write(path, text)?,
                None => print!("{text}"),
            }
            Ok(())
        }
        Some(Commands::Upgrade(args)) => {
            hunkweave_cli::upgrade::run_upgrade(&hunkweave_cli::upgrade::UpgradeOptions {
                version: args.version,
                prerelease: args.prerelease,
                check_only: args.check,
                force: args.force,
                json: args.json,
            })
        }
        Some(Commands::Serve(args)) => run_serve_command(&args, &config).await,
        None if is_bare_launch(&cli) => launch_start_screen(&cli.review, &config, &cwd).await,
        None => {
            let repos = resolve_targets(&cli.targets, &cwd, cli.staged, cli.working_tree)?;
            launch_review_server(repos, Vec::new(), &cli.review, &mut config).await
        }
    }
}

/// No target, no scope flag and no `--yes`: let the reviewer choose in the browser.
fn is_bare_launch(cli: &Cli) -> bool {
    cli.targets.is_empty() && !cli.staged && !cli.working_tree && !cli.review.yes
}

async fn run_serve_command(
    args: &ServeArgs,
    config: &Config,
) -> Result<(), Box<dyn std::error::Error>> {
    let store = Arc::new(StateStore::open_default()?);
    let state = Arc::new(AppState::empty(
        store,
        config.clone(),
        ServerConfig {
            port: args.port,
            dev_web_url: None,
        },
    ));
    state.log_progress_to_stderr();

    let (local_addr, server_handle) = bind_and_serve(state.clone(), args.port)
        .await
        .map_err(|err| describe_bind_error(&err, args.port))?;
    let base_url = format!("http://127.0.0.1:{}", local_addr.port());

    if args.json {
        let payload = hunkweave_core::types::HeadlessHandshake {
            api_version: 1,
            server_version: env!("CARGO_PKG_VERSION").to_string(),
            port: local_addr.port(),
            base_url: base_url.clone(),
            token: state.api_token.clone(),
            pid: std::process::id(),
        };
        println!("{}", serde_json::to_string(&payload)?);
        io::stdout().flush()?;
    } else if !args.headless {
        let url = format!("{base_url}/auth?token={}", state.launch_token);
        println!("hunkweave server listening at:\n  {url}");
        println!("Press Ctrl-C to stop.");
    } else {
        eprintln!("hunkweave headless server listening at {base_url}");
    }

    let stdin_eof = if args.exit_on_stdin_eof {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            let mut stdin = io::stdin().lock();
            while let Ok(n) = stdin.read(&mut buf) {
                if n == 0 {
                    break;
                }
            }
            let _ = tx.send(());
        });
        Some(rx)
    } else {
        None
    };

    tokio::pin!(server_handle);
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            if !args.json {
                eprintln!("\nShutting down hunkweave server...");
            }
            server_handle.abort();
        }
        _ = async {
            match stdin_eof {
                Some(rx) => { let _ = rx.await; }
                None => std::future::pending::<()>().await,
            }
        } => {
            if !args.json {
                eprintln!("stdin closed; shutting down hunkweave server...");
            }
            server_handle.abort();
        }
        res = &mut server_handle => {
            if let Ok(Err(err)) = res {
                return Err(Box::new(err));
            }
        }
    }
    Ok(())
}

async fn launch_start_screen(
    review: &SharedReviewArgs,
    config: &Config,
    cwd: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let store = Arc::new(StateStore::open_default()?);
    let cwd_repo = repo_toplevel(cwd).ok();
    if let Some(root) = &cwd_repo
        && let Err(err) = store.remember_repo(&root.display().to_string())
    {
        eprintln!("Warning: could not remember {}: {err}", root.display());
    }

    let state = Arc::new(AppState::empty(
        store,
        config.clone(),
        ServerConfig {
            port: review.port,
            dev_web_url: None,
        },
    ));
    state.set_start_defaults(StartDefaults {
        cwd_repo,
        options: StartOptions {
            spec_paths: review
                .specs
                .iter()
                .map(|p| {
                    std::fs::canonicalize(p)
                        .unwrap_or_else(|_| p.clone())
                        .display()
                        .to_string()
                })
                .collect(),
            intent: review.intent.clone(),
            strategy: review
                .strategy
                .clone()
                .unwrap_or_else(|| config.default_strategy.clone()),
            provider: Some(
                review
                    .provider
                    .clone()
                    .unwrap_or_else(|| config.default_provider.clone()),
            ),
            model: review
                .model
                .clone()
                .or_else(|| config.default_model.clone()),
            effort: config.default_effort.clone(),
            exclude_globs: normalize_exclude_globs(&review.exclude),
        },
        flags_given: FlagsGiven {
            strategy: review.strategy.is_some(),
            provider: review.provider.is_some(),
            model: review.model.is_some(),
        },
    });
    state.log_progress_to_stderr();

    let (local_addr, server_handle) = bind_and_serve(state.clone(), review.port)
        .await
        .map_err(|err| describe_bind_error(&err, review.port))?;
    let url = format!(
        "http://127.0.0.1:{}/auth?token={}",
        local_addr.port(),
        state.launch_token
    );
    println!("hunkweave is running — choose what to review at:\n  {url}");
    println!("Press Ctrl-C to stop.");
    if !review.no_open
        && let Err(err) = open::that_detached(&url)
    {
        eprintln!("Warning: could not open browser automatically: {err}");
    }

    tokio::pin!(server_handle);
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            println!("\nShutting down hunkweave server...");
            server_handle.abort();
        }
        res = &mut server_handle => {
            if let Ok(Err(err)) = res {
                return Err(Box::new(err));
            }
        }
    }
    Ok(())
}

async fn launch_review_server(
    repos: Vec<RepoInput>,
    extra_specs: Vec<(String, String)>,
    review: &SharedReviewArgs,
    config: &mut Config,
) -> Result<(), Box<dyn std::error::Error>> {
    let extra_specs_for_selection = extra_specs.clone();
    let SessionInputs {
        ledger,
        commit_subjects,
        spec_texts,
    } = build_session_inputs(
        &repos,
        &review.specs,
        review.intent.as_deref(),
        extra_specs,
        &review.exclude,
        config,
    )?;
    if ledger.files.is_empty() {
        return Err(Box::new(NoChanges(no_changes_message(&repos))));
    }

    let strategy_str = review
        .strategy
        .as_deref()
        .unwrap_or(&config.default_strategy);
    let mut strategy = StrategyKind::from_str(strategy_str)?;
    // Decided before the provider is even resolved: nobody is there to agree.
    if strategy != StrategyKind::None && !review.yes && !io::stdin().is_terminal() {
        eprintln!(
            "stdin is not a terminal and --yes was not passed: nothing is sent to an AI provider. Continuing with --strategy none (offline grouping)."
        );
        strategy = StrategyKind::None;
    }

    let effective_model = review
        .model
        .clone()
        .or_else(|| config.default_model.clone());
    if let Some(ref model_id) = effective_model
        && !hunkweave_ai::is_valid_model_id(model_id)
    {
        return Err(format!("invalid model identifier '{model_id}'").into());
    }
    if effective_model.is_some() {
        config.default_model = effective_model.clone();
    }

    let agy_chat_sessions = Arc::new(hunkweave_ai::AgySessionPool::new());
    let mut provider = if strategy == StrategyKind::None {
        None
    } else {
        let provider_str = review
            .provider
            .as_deref()
            .unwrap_or(&config.default_provider);
        let provider_choice = ProviderChoice::from_str(provider_str)?;
        let resolved = hunkweave_ai::resolve_provider_with_session_pool(
            provider_choice,
            effective_model.as_deref(),
            config,
            Some(Arc::clone(&agy_chat_sessions)),
        )
        .await?;
        Some(resolved)
    };

    if strategy != StrategyKind::None {
        let provider_name = provider.as_ref().map(|p| p.name()).unwrap_or("none");
        let consent = ai_preflight_consent(
            review.yes,
            &ledger,
            provider_name,
            effective_model.as_deref(),
        )?;
        if consent != AiConsent::Granted {
            println!(
                "Nothing is sent to an AI provider. Continuing with --strategy none (offline grouping)."
            );
            strategy = StrategyKind::None;
            provider = None;
        }
    }

    let selection = ReviewSelection {
        repos: repos.clone(),
        spec_paths: review
            .specs
            .iter()
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))
            .collect(),
        intent: review.intent.clone(),
        extra_specs: extra_specs_for_selection,
        context_items: Vec::new(),
        session_name: review.session.clone(),
        strategy: strategy.to_string(),
        provider: provider.as_ref().map(|p| p.name().to_string()),
        model: effective_model.clone(),
        effort: config.default_effort.clone(),
        exclude_globs: normalize_exclude_globs(&review.exclude),
        ignore_whitespace: false,
        verification_parent_id: None,
    };
    let review_id = selection.review_id();
    let store = Arc::new(StateStore::open_default()?);
    for repo in &repos {
        if let Err(err) = store.remember_repo(&repo.root.display().to_string()) {
            eprintln!("Warning: could not remember {}: {err}", repo.root.display());
        }
    }

    let state = Arc::new(
        AppState::empty(
            store.clone(),
            config.clone(),
            ServerConfig {
                port: review.port,
                dev_web_url: None,
            },
        )
        .with_agy_chat_sessions(agy_chat_sessions),
    );
    let opened = state
        .open_review(Review::new(
            review_id.clone(),
            selection.title(),
            selection,
            ReviewData {
                ledger,
                repos: repos.clone(),
                spec_texts,
                commit_subjects,
                wt_fingerprint: compute_working_tree_fingerprint(&repos),
            },
            store,
            provider.map(|p| state.pooled(p)),
            strategy,
            config.clone(),
        ))
        .await?;
    state.set_launch_review(&review_id);
    state.log_progress_to_stderr();

    let (local_addr, server_handle) = bind_and_serve(state.clone(), review.port)
        .await
        .map_err(|err| describe_bind_error(&err, review.port))?;
    // Consent for this launch was settled above; this is the only automatic start.
    let _analysis_handle = state.start_analysis(opened.clone(), review.refresh)?;

    let auth_url = format!(
        "http://127.0.0.1:{}/auth?token={}&next=/r/{}",
        local_addr.port(),
        state.launch_token,
        review_id
    );
    println!("hunkweave review cockpit running at:\n  {auth_url}");
    println!("Press Ctrl-C to stop.");

    if !review.no_open
        && let Err(err) = open::that_detached(&auth_url)
    {
        eprintln!("Warning: could not open browser automatically: {err}");
    }

    tokio::pin!(server_handle);
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            println!("\nShutting down hunkweave server...");
            server_handle.abort();
        }
        res = &mut server_handle => {
            if let Ok(Err(err)) = res {
                return Err(Box::new(err));
            }
        }
    }

    Ok(())
}

struct SessionInputs {
    ledger: HunkLedger,
    commit_subjects: Vec<String>,
    spec_texts: Vec<(String, String)>,
}

fn build_session_inputs(
    repos: &[RepoInput],
    spec_paths: &[PathBuf],
    intent: Option<&str>,
    extra_specs: Vec<(String, String)>,
    exclude_globs: &[String],
    config: &Config,
) -> Result<SessionInputs, Box<dyn std::error::Error>> {
    let selection = ReviewSelection {
        repos: repos.to_vec(),
        spec_paths: spec_paths.to_vec(),
        intent: intent.map(str::to_string),
        extra_specs,
        exclude_globs: normalize_exclude_globs(exclude_globs),
        ..ReviewSelection::default()
    };
    let data = collect_review_data(&selection, config)?;
    Ok(SessionInputs {
        ledger: data.ledger,
        commit_subjects: data.commit_subjects,
        spec_texts: data.spec_texts,
    })
}

fn ai_preflight_consent(
    yes: bool,
    ledger: &HunkLedger,
    provider_name: &str,
    model: Option<&str>,
) -> io::Result<AiConsent> {
    let banner = format_preflight_banner(ledger, provider_name, model);
    let stdin = io::stdin();
    let is_terminal = stdin.is_terminal();
    resolve_ai_consent(yes, is_terminal, stdin.lock(), &banner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_launch_without_target_scope_or_yes_is_bare() {
        let bare = |argv: &[&str]| is_bare_launch(&parse_cli(argv).unwrap());
        assert!(bare(&["hunkweave"]));
        assert!(bare(&["hunkweave", "--strategy", "none", "--intent", "x"]));
        assert!(!bare(&["hunkweave", "."]));
        assert!(!bare(&["hunkweave", "--yes"]));
        assert!(!bare(&["hunkweave", "--staged"]));
        assert!(!bare(&["hunkweave", "--working-tree"]));
    }

    #[test]
    fn cli_parses_root_pr_and_bench_subcommands() {
        let root = Cli::try_parse_from([
            "hunkweave",
            "main..HEAD",
            "./web:HEAD~2..HEAD",
            "--spec",
            "spec.md",
            "--intent",
            "Verify auth",
            "--strategy",
            "ast-hybrid",
            "--provider",
            "claude",
            "--model",
            "sonnet",
            "--session",
            "my-review",
            "--port",
            "8484",
            "--no-open",
            "--refresh",
            "--yes",
        ])
        .unwrap();
        assert!(root.command.is_none());
        assert_eq!(root.targets, vec!["main..HEAD", "./web:HEAD~2..HEAD"]);
        assert_eq!(root.review.specs, vec![PathBuf::from("spec.md")]);
        assert_eq!(root.review.intent.as_deref(), Some("Verify auth"));
        assert_eq!(root.review.strategy.as_deref(), Some("ast-hybrid"));
        assert_eq!(root.review.provider.as_deref(), Some("claude"));
        assert_eq!(root.review.model.as_deref(), Some("sonnet"));
        assert_eq!(root.review.session.as_deref(), Some("my-review"));
        assert_eq!(root.review.port, 8484);
        assert!(root.review.no_open);
        assert!(root.review.refresh);
        assert!(root.review.yes);

        let pr = Cli::try_parse_from([
            "hunkweave",
            "pr",
            "https://github.com/acme/api/pull/42",
            "43",
            "--no-pr-context",
            "--spec",
            "prd.md",
            "--yes",
        ])
        .unwrap();
        match pr.command {
            Some(Commands::Pr(args)) => {
                assert_eq!(
                    args.pr_targets,
                    vec!["https://github.com/acme/api/pull/42", "43"]
                );
                assert!(args.no_pr_context);
                assert!(args.review.yes);
            }
            other => panic!("expected Pr command, got {other:?}"),
        }

        let bench = Cli::try_parse_from([
            "hunkweave",
            "bench",
            "main..HEAD",
            "--spec",
            "spec.md",
            "--intent",
            "bench run",
            "--provider",
            "agy",
            "--model",
            "gpt-4o",
            "--out",
            "/tmp/bench-out",
            "--yes",
        ])
        .unwrap();
        match bench.command {
            Some(Commands::Bench(args)) => {
                assert_eq!(args.targets, vec!["main..HEAD"]);
                assert_eq!(args.specs, vec![PathBuf::from("spec.md")]);
                assert_eq!(args.intent.as_deref(), Some("bench run"));
                assert_eq!(args.provider.as_deref(), Some("agy"));
                assert_eq!(args.model.as_deref(), Some("gpt-4o"));
                assert_eq!(args.out, Some(PathBuf::from("/tmp/bench-out")));
                assert!(args.yes);
            }
            other => panic!("expected Bench command, got {other:?}"),
        }

        let bench_short = Cli::try_parse_from(["hunkweave", "bench", "main..HEAD", "-y"]).unwrap();
        match bench_short.command {
            Some(Commands::Bench(args)) => assert!(args.yes),
            other => panic!("expected Bench command, got {other:?}"),
        }

        // Root flags before a subcommand would be dropped silently, so they are an error.
        for argv in [
            vec!["hunkweave", "--port", "8080", "pr", "42"],
            vec!["hunkweave", "--no-open", "pr", "42"],
            vec!["hunkweave", "--yes", "bench", "main..HEAD"],
            vec!["hunkweave", "--staged", "pr", "42"],
        ] {
            let err = parse_cli(argv.clone()).unwrap_err();
            assert_eq!(err.kind(), ErrorKind::ArgumentConflict, "{argv:?}: {err}");
            assert!(err.to_string().contains(argv[1]), "{err}");
        }
        let pr_port = parse_cli(["hunkweave", "pr", "42", "--port", "8080"]).unwrap();
        assert!(parse_cli(["hunkweave", "main..HEAD", "--port", "8080"]).is_ok());
        match pr_port.command {
            Some(Commands::Pr(args)) => assert_eq!(args.review.port, 8080),
            other => panic!("expected Pr command, got {other:?}"),
        }

        let bench_help = Cli::try_parse_from(["hunkweave", "bench", "--help"]).unwrap_err();
        assert_eq!(bench_help.kind(), ErrorKind::DisplayHelp);
        assert!(bench_help.to_string().contains("--yes"));

        let serve = Cli::try_parse_from([
            "hunkweave",
            "serve",
            "--headless",
            "--json",
            "--exit-on-stdin-eof",
            "--port",
            "4321",
        ])
        .unwrap();
        match serve.command {
            Some(Commands::Serve(args)) => {
                assert!(args.headless);
                assert!(args.json);
                assert!(args.exit_on_stdin_eof);
                assert_eq!(args.port, 4321);
            }
            other => panic!("expected Serve command, got {other:?}"),
        }
    }
}
