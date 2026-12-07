use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::Command;

use hunkweave_ast::{AstGraph, extract_ast_graph};
use hunkweave_core::config::IgnoreMatcher;
use hunkweave_core::git::{DiffScope, RepoInput, collect_repo_diff};
use hunkweave_core::ledger::build_hunk_ledger;
use hunkweave_core::types::HunkLedger;
use tempfile::TempDir;

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test User")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test User")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git command should spawn");
    assert!(
        output.status.success(),
        "git {:?} failed: stdout={}, stderr={}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn init_repo(root: &Path) {
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.name", "Test User"]);
    git(root, &["config", "user.email", "test@example.com"]);
}

fn make_input(repo_id: &str, root: &Path, scope: DiffScope) -> RepoInput {
    RepoInput {
        repo_id: repo_id.to_string(),
        root: root.to_path_buf(),
        scope,
        branch_hint: None,
        pr_url: None,
        is_readonly_cache: false,
        exclude_untracked: false,
    }
}

fn build_ledger(input: &RepoInput) -> HunkLedger {
    let raw = collect_repo_diff(input).expect("collect_repo_diff");
    let ignore = HashMap::<String, IgnoreMatcher>::new();
    build_hunk_ledger(vec![raw], &ignore, 1500, &[]).expect("build_hunk_ledger")
}

fn find_hunk_id_for_file(ledger: &HunkLedger, rel_path: &str) -> String {
    ledger
        .files
        .iter()
        .find(|f| f.rel_path == rel_path)
        .unwrap_or_else(|| panic!("missing file {rel_path} in ledger"))
        .hunks
        .first()
        .unwrap_or_else(|| panic!("missing hunk for {rel_path}"))
        .id
        .0
        .clone()
}

#[test]
fn extracts_rust_symbols_and_crate_imports() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::create_dir_all(root.join("src/domain")).expect("mkdir domain");
    fs::create_dir_all(root.join("src/application")).expect("mkdir application");
    fs::write(
        root.join("src/lib.rs"),
        "pub mod domain;\npub mod application;\n",
    )
    .expect("lib.rs");
    fs::write(root.join("src/domain/mod.rs"), "pub mod grader;\n").expect("domain/mod.rs");
    fs::write(root.join("src/application/mod.rs"), "pub mod service;\n").expect("app/mod.rs");
    fs::write(
        root.join("src/domain/grader.rs"),
        "pub fn existing_helper() -> usize {\n    1\n}\n",
    )
    .expect("grader.rs");
    fs::write(
        root.join("src/application/service.rs"),
        "pub fn boot() -> usize {\n    0\n}\n",
    )
    .expect("service.rs");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);

    // Modify both files on a feature commit
    fs::write(
        root.join("src/domain/grader.rs"),
        "pub fn existing_helper() -> usize {\n    1\n}\n\npub fn grade_ayah(input: &str) -> usize {\n    input.len()\n}\n",
    )
    .expect("update grader.rs");
    fs::write(
        root.join("src/application/service.rs"),
        "use crate::domain::grader::grade_ayah;\n\npub fn run_grading(text: &str) -> usize {\n    grade_ayah(text)\n}\n",
    )
    .expect("update service.rs");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "feat: add ayah grader"]);

    let input = make_input(
        "backend",
        root,
        DiffScope::Range("HEAD~1..HEAD".to_string()),
    );
    let ledger = build_ledger(&input);
    let graph: AstGraph = extract_ast_graph(&ledger, &[input]);

    let grader_hunk = find_hunk_id_for_file(&ledger, "src/domain/grader.rs");
    let grader_info = graph
        .hunk_symbols
        .get(&grader_hunk)
        .expect("grader hunk should have symbol info");
    assert!(
        grader_info
            .enclosing_symbols
            .iter()
            .any(|s| s.contains("fn grade_ayah")),
        "expected 'fn grade_ayah' in enclosing_symbols, got {:?}",
        grader_info.enclosing_symbols
    );
    assert!(
        grader_info
            .symbol_changes
            .iter()
            .any(|s| s.contains("fn grade_ayah")),
        "expected 'fn grade_ayah' in symbol_changes, got {:?}",
        grader_info.symbol_changes
    );

    assert!(
        graph.static_edges.iter().any(|e| {
            e.repo_id == "backend"
                && e.from_path == "src/application/service.rs"
                && e.to_path == "src/domain/grader.rs"
        }),
        "expected static edge service.rs -> grader.rs, got {:?}",
        graph.static_edges
    );

    assert!(
        graph.static_clusters.iter().any(|cluster| {
            cluster.contains(&"src/application/service.rs".to_string())
                && cluster.contains(&"src/domain/grader.rs".to_string())
        }),
        "expected service.rs and grader.rs in same cluster, got {:?}",
        graph.static_clusters
    );
}

#[test]
fn extracts_typescript_and_tsx_symbols_and_imports() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::create_dir_all(root.join("src/lib")).expect("mkdir lib");
    fs::create_dir_all(root.join("src/components")).expect("mkdir components");
    fs::write(root.join("README.md"), "# Initial\n").expect("readme");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "init"]);

    // Working tree additions (untracked / modified)
    fs::write(
        root.join("src/lib/lcs.ts"),
        "export function computeLcs(a: string[], b: string[]): number {\n  return Math.min(a.length, b.length);\n}\n",
    )
    .expect("lcs.ts");
    fs::write(
        root.join("src/lib/wrapper.ts"),
        "import { computeLcs } from './lcs';\n\nexport const runWrapper = () => computeLcs([], []);\n",
    )
    .expect("wrapper.ts");
    fs::write(
        root.join("src/components/Runner.tsx"),
        "import { computeLcs } from '@/lib/lcs';\n\nexport function Runner() {\n  const score = computeLcs(['a'], ['a']);\n  return <div>{score}</div>;\n}\n",
    )
    .expect("Runner.tsx");

    let input = make_input("web", root, DiffScope::WorkingTree { staged_only: false });
    let ledger = build_ledger(&input);
    let graph = extract_ast_graph(&ledger, &[input]);

    let lcs_hunk = find_hunk_id_for_file(&ledger, "src/lib/lcs.ts");
    let lcs_info = graph
        .hunk_symbols
        .get(&lcs_hunk)
        .expect("lcs hunk should have symbol info");
    assert!(
        lcs_info
            .enclosing_symbols
            .iter()
            .any(|s| s.contains("computeLcs")),
        "expected computeLcs in enclosing_symbols, got {:?}",
        lcs_info.enclosing_symbols
    );

    let runner_hunk = find_hunk_id_for_file(&ledger, "src/components/Runner.tsx");
    let runner_info = graph
        .hunk_symbols
        .get(&runner_hunk)
        .expect("Runner.tsx hunk should have symbol info");
    assert!(
        runner_info
            .enclosing_symbols
            .iter()
            .any(|s| s.contains("Runner")),
        "expected Runner in enclosing_symbols, got {:?}",
        runner_info.enclosing_symbols
    );

    assert!(
        graph.static_edges.iter().any(|e| {
            e.repo_id == "web"
                && e.from_path == "src/components/Runner.tsx"
                && e.to_path == "src/lib/lcs.ts"
        }),
        "expected Runner.tsx -> lcs.ts edge via @/lib/lcs, got {:?}",
        graph.static_edges
    );
    assert!(
        graph.static_edges.iter().any(|e| {
            e.repo_id == "web"
                && e.from_path == "src/lib/wrapper.ts"
                && e.to_path == "src/lib/lcs.ts"
        }),
        "expected wrapper.ts -> lcs.ts edge via ./lcs, got {:?}",
        graph.static_edges
    );
}

#[test]
fn unsupported_files_land_in_unsupported_files_without_error() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::write(root.join("README.md"), "# App\n").expect("readme");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "init"]);

    fs::create_dir_all(root.join("migrations")).expect("mkdir migrations");
    fs::write(
        root.join("migrations/001.sql"),
        "CREATE TABLE sessions (id TEXT PRIMARY KEY);\n",
    )
    .expect("001.sql");
    fs::write(root.join("README.md"), "# App\n\nUpdated docs.\n").expect("update readme");

    let input = make_input("app", root, DiffScope::WorkingTree { staged_only: false });
    let ledger = build_ledger(&input);
    let graph = extract_ast_graph(&ledger, &[input]);

    assert!(
        graph
            .unsupported_files
            .contains(&"migrations/001.sql".to_string()),
        "expected migrations/001.sql in unsupported_files, got {:?}",
        graph.unsupported_files
    );
    assert!(
        graph.unsupported_files.contains(&"README.md".to_string()),
        "expected README.md in unsupported_files, got {:?}",
        graph.unsupported_files
    );
}

#[test]
fn handles_commit_refs_impl_mod_js_and_skips_sensitive_or_generated() {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path();
    init_repo(root);

    fs::create_dir_all(root.join("src/core")).expect("mkdir core");
    fs::create_dir_all(root.join("web")).expect("mkdir web");
    fs::write(
        root.join(".gitattributes"),
        "*.gen.rs linguist-generated=true\n",
    )
    .expect("gitattr");
    fs::write(root.join("src/lib.rs"), "pub mod core;\n").expect("lib.rs");
    fs::write(root.join("src/core/mod.rs"), "pub mod engine;\n").expect("core/mod.rs");
    fs::write(
        root.join("src/core/engine.rs"),
        "pub struct Engine;\n\nimpl Engine {\n    pub fn run(&self) -> usize {\n        1\n    }\n}\n\npub fn legacy_fn() -> usize {\n    9\n}\n",
    )
    .expect("engine.rs");
    fs::write(
        root.join("web/helper.js"),
        "export function formatScore(n) {\n  return String(n);\n}\n",
    )
    .expect("helper.js");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    let base_sha = git(root, &["rev-parse", "HEAD"]);

    // Modify engine.rs (modify impl Engine::run, remove legacy_fn), add core/util.rs & core/mod.rs edge,
    // add web/app.jsx importing ./helper, plus sensitive .env and generated foo.gen.rs.
    fs::write(
        root.join("src/core/mod.rs"),
        "pub mod engine;\npub mod util;\n",
    )
    .expect("update core/mod.rs");
    fs::write(
        root.join("src/core/util.rs"),
        "use super::engine::Engine;\n\npub fn check(e: &Engine) -> usize {\n    e.run()\n}\n",
    )
    .expect("util.rs");
    fs::write(
        root.join("src/core/engine.rs"),
        "pub struct Engine;\n\nimpl Engine {\n    pub fn run(&self) -> usize {\n        42\n    }\n}\n",
    )
    .expect("update engine.rs");
    fs::write(
        root.join("web/app.jsx"),
        "import { formatScore } from './helper';\n\nexport class Widget {\n  render() {\n    return <span>{formatScore(10)}</span>;\n  }\n}\n",
    )
    .expect("app.jsx");
    fs::write(root.join(".env"), "API_KEY=supersecret\n").expect(".env");
    fs::write(root.join("foo.gen.rs"), "// generated\npub fn gen() {}\n").expect("gen.rs");
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "feat: commit refs changes"]);
    let head_sha = git(root, &["rev-parse", "HEAD"]);

    // Overwrite worktree AFTER head_sha to verify CommitRefs reads from git objects, not disk!
    fs::write(root.join("src/core/engine.rs"), "// dirty worktree\n").expect("dirty worktree");

    let input = make_input("mono", root, DiffScope::CommitRefs { base_sha, head_sha });
    let ledger = build_ledger(&input);
    let graph = extract_ast_graph(&ledger, &[input]);

    let engine_hunks: Vec<_> = ledger
        .files
        .iter()
        .find(|f| f.rel_path == "src/core/engine.rs")
        .expect("engine.rs in ledger")
        .hunks
        .iter()
        .map(|h| &graph.hunk_symbols[&h.id.0])
        .collect();
    assert!(
        engine_hunks.iter().any(|info| {
            info.enclosing_symbols.iter().any(|s| s == "impl Engine")
                && info.enclosing_symbols.iter().any(|s| s == "fn run")
                && info.symbol_changes.iter().any(|s| s == "modified fn run")
        }),
        "expected modified impl Engine / fn run in CommitRefs, got {:?}",
        engine_hunks
    );
    assert!(
        engine_hunks.iter().any(|info| info
            .symbol_changes
            .iter()
            .any(|s| s == "removed fn legacy_fn")),
        "expected removed fn legacy_fn, got {:?}",
        engine_hunks
    );

    assert!(
        graph
            .static_edges
            .iter()
            .any(|e| { e.from_path == "src/core/mod.rs" && e.to_path == "src/core/util.rs" }),
        "expected mod.rs -> util.rs edge, got {:?}",
        graph.static_edges
    );
    assert!(
        graph
            .static_edges
            .iter()
            .any(|e| { e.from_path == "src/core/util.rs" && e.to_path == "src/core/engine.rs" }),
        "expected util.rs -> engine.rs super:: edge, got {:?}",
        graph.static_edges
    );
    assert!(
        graph
            .static_edges
            .iter()
            .any(|e| { e.from_path == "web/app.jsx" && e.to_path == "web/helper.js" }),
        "expected web/app.jsx -> web/helper.js edge, got {:?}",
        graph.static_edges
    );

    assert!(
        !graph.unsupported_files.contains(&".env".to_string())
            && !graph.unsupported_files.contains(&"foo.gen.rs".to_string()),
        "sensitive/generated files must not appear in unsupported_files: {:?}",
        graph.unsupported_files
    );

    // Two disconnected components: Rust cluster and JS cluster
    assert!(
        graph.static_clusters.len() >= 2,
        "expected separate clusters for Rust and JS subgraphs, got {:?}",
        graph.static_clusters
    );
}
