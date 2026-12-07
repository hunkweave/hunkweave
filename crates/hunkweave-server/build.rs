use std::fs;
use std::path::{Path, PathBuf};

/// Emits `cargo:rerun-if-changed` for `dir` and every file/subdirectory beneath it.
fn emit_rerun_hints(dir: &Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            emit_rerun_hints(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

const STUB_INDEX_HTML: &str = r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>hunkweave</title>
  </head>
  <body>
    <h1>hunkweave: the web UI was not built</h1>
    <p>Run <code>pnpm --dir web install &amp;&amp; pnpm --dir web build</code>, then rebuild hunkweave.</p>
  </body>
</html>
"#;

fn main() {
    println!("cargo:rerun-if-env-changed=CARGO_FEATURE_EMBED_UI");
    if std::env::var_os("CARGO_FEATURE_EMBED_UI").is_none() {
        return;
    }

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default());
    let dist_dir = manifest_dir.join("../../web/dist");
    let index_html = dist_dir.join("index.html");

    if !index_html.exists() {
        // Keep a fresh clone buildable; the real UI replaces this stub.
        fs::create_dir_all(&dist_dir).expect("create web/dist");
        fs::write(&index_html, STUB_INDEX_HTML).expect("write stub web/dist/index.html");
        println!(
            "cargo:warning=web UI not built: wrote a stub {} — run `pnpm --dir web install && pnpm --dir web build`",
            index_html.display()
        );
    }

    emit_rerun_hints(&dist_dir);
}
