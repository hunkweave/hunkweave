//! Self-upgrade support for prebuilt `hunkweave` GitHub Release binaries.

use std::error::Error;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

const REPO: &str = "hunkweave/hunkweave";
const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Options controlling `hunkweave upgrade`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpgradeOptions {
    /// Explicit release tag (e.g. `v0.1.0-alpha.2` or `0.1.0-alpha.2`).
    pub version: Option<String>,
    /// Allow prerelease tags when resolving the latest release.
    pub prerelease: bool,
    /// Only check whether a newer release is available without modifying the binary.
    pub check_only: bool,
    /// Reinstall even if the resolved tag matches the running version.
    pub force: bool,
    /// Emit machine-readable JSON output on stdout.
    pub json: bool,
}

/// Structured outcome returned by `execute_upgrade` (and serialized for `--json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpgradeResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub upgraded: bool,
    pub supported: bool,
    pub binary_path: Option<String>,
    pub message: String,
}

/// Minimal subset of GitHub Releases API fields needed for version resolution.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
}

/// Normalizes an optional leading `v` and rejects unsafe or invalid release tags.
pub fn normalize_and_validate_tag(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(format!("invalid release tag: {raw}"));
    }
    let normalized = if trimmed.starts_with('v') {
        trimmed.to_string()
    } else {
        format!("v{trimmed}")
    };
    let rest = normalized.strip_prefix('v').unwrap_or("");
    if rest.is_empty()
        || !rest.as_bytes()[0].is_ascii_alphanumeric()
        || normalized.contains("..")
        || normalized.contains('/')
        || normalized.contains('\\')
        || !normalized
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    {
        return Err(format!("invalid release tag: {raw}"));
    }
    Ok(normalized)
}

/// Selects the target release tag from a newest-first list of GitHub releases.
pub fn select_release_tag(releases: &[GitHubRelease], include_prerelease: bool) -> Option<String> {
    if !include_prerelease
        && let Some(stable) = releases
            .iter()
            .find(|rel| !rel.draft && !rel.prerelease && !rel.tag_name.trim().is_empty())
    {
        return Some(stable.tag_name.trim().to_string());
    }
    releases
        .iter()
        .find(|rel| !rel.draft && !rel.tag_name.trim().is_empty())
        .map(|rel| rel.tag_name.trim().to_string())
}

/// Extracts and validates the 64-character lowercase hex SHA-256 digest from checksum output.
pub fn parse_sha256_digest(contents: &str) -> Result<String, String> {
    let token = contents
        .split_whitespace()
        .next()
        .ok_or_else(|| "SHA-256 checksum output is empty".to_string())?;
    if token.len() != 64 || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("invalid SHA-256 digest format: {token}"));
    }
    Ok(token.to_ascii_lowercase())
}

/// Builds the release archive name, tarball URL, and `.sha256` URL matching `release.yml`.
pub fn release_asset_urls(tag: &str, target: &str) -> (String, String, String) {
    let asset = format!("hunkweave-{tag}-{target}.tar.gz");
    let base = format!("https://github.com/{REPO}/releases/download/{tag}/{asset}");
    let sha256 = format!("{base}.sha256");
    (asset, base, sha256)
}

/// Returns the release target triple published in GitHub Releases for this platform.
pub fn current_release_target() -> Result<&'static str, String> {
    if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Ok("x86_64-unknown-linux-musl")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Ok("aarch64-unknown-linux-musl")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Ok("x86_64-apple-darwin")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok("aarch64-apple-darwin")
    } else if cfg!(target_os = "windows") {
        Err("`hunkweave upgrade` is not supported on Windows; re-run `irm https://raw.githubusercontent.com/hunkweave/hunkweave/main/scripts/install.ps1 | iex` or download the latest .zip from GitHub Releases".to_string())
    } else {
        Err(format!(
            "unsupported platform for self-upgrade; download binaries manually from https://github.com/{REPO}/releases"
        ))
    }
}

/// Returns `true` when `candidate` is strictly newer than `current` using SemVer ordering.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    let curr_clean = current.trim().trim_start_matches('v');
    let cand_clean = candidate.trim().trim_start_matches('v');
    match (parse_semver(curr_clean), parse_semver(cand_clean)) {
        (Some((curr_core, curr_pre)), Some((cand_core, cand_pre))) => {
            if cand_core != curr_core {
                return cand_core > curr_core;
            }
            match (curr_pre, cand_pre) {
                (None, None) => false,
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (Some(a), Some(b)) => compare_prerelease(&b, &a) == std::cmp::Ordering::Greater,
            }
        }
        _ => cand_clean != curr_clean,
    }
}

fn parse_semver(ver: &str) -> Option<((u64, u64, u64), Option<String>)> {
    let without_build = ver.split('+').next()?.trim();
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.to_string())),
        Some((c, _)) => (c, None),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(((major, minor, patch), pre))
}

fn compare_prerelease(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let l_parts: Vec<&str> = left.split('.').collect();
    let r_parts: Vec<&str> = right.split('.').collect();
    for (l, r) in l_parts.iter().zip(r_parts.iter()) {
        let ord = match (l.parse::<u64>(), r.parse::<u64>()) {
            (Ok(ln), Ok(rn)) => ln.cmp(&rn),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => l.cmp(r),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    l_parts.len().cmp(&r_parts.len())
}

/// Executes `hunkweave upgrade` according to `opts`, returning the structured result.
pub fn execute_upgrade(opts: &UpgradeOptions) -> Result<UpgradeResult, Box<dyn Error>> {
    let binary_path = std::env::current_exe()
        .ok()
        .and_then(|p| fs::canonicalize(&p).ok().or(Some(p)))
        .map(|p| p.display().to_string());
    let include_prerelease = opts.prerelease || CURRENT_VERSION.contains('-');
    let current_tag = format!("v{CURRENT_VERSION}");

    let target_tag = match &opts.version {
        Some(raw) => normalize_and_validate_tag(raw)?,
        None => normalize_and_validate_tag(&resolve_latest_release_tag(include_prerelease)?)?,
    };
    let latest_version = target_tag.trim_start_matches('v').to_string();
    let update_available = match &opts.version {
        Some(_) => target_tag != current_tag,
        None => is_newer_version(CURRENT_VERSION, &target_tag),
    };

    let target = match current_release_target() {
        Ok(target) => target,
        Err(unsupported_msg) => {
            if opts.check_only {
                return Ok(UpgradeResult {
                    current_version: CURRENT_VERSION.to_string(),
                    latest_version,
                    update_available,
                    upgraded: false,
                    supported: false,
                    binary_path,
                    message: unsupported_msg,
                });
            }
            return Err(unsupported_msg.into());
        }
    };

    if opts.check_only {
        let message = if update_available {
            format!("Update available: {current_tag} -> {target_tag}")
        } else {
            format!("hunkweave is up to date ({current_tag}).")
        };
        return Ok(UpgradeResult {
            current_version: CURRENT_VERSION.to_string(),
            latest_version,
            update_available,
            upgraded: false,
            supported: true,
            binary_path,
            message,
        });
    }

    if !update_available && !opts.force {
        return Ok(UpgradeResult {
            current_version: CURRENT_VERSION.to_string(),
            latest_version,
            update_available: false,
            upgraded: false,
            supported: true,
            binary_path,
            message: format!("hunkweave is already up to date ({current_tag})."),
        });
    }

    let (asset_name, tarball_url, sha_url) = release_asset_urls(&target_tag, target);
    let tmp = tempfile::Builder::new()
        .prefix("hunkweave-upgrade-")
        .tempdir()?;
    let tarball_path = tmp.path().join(&asset_name);
    let sha_path = tmp.path().join(format!("{asset_name}.sha256"));

    if opts.json {
        eprintln!("Downloading hunkweave {target_tag} ({target})...");
    } else {
        println!("Downloading hunkweave {target_tag} ({target})...");
    }
    download_to_file(&tarball_url, &tarball_path)?;
    download_to_file(&sha_url, &sha_path)?;

    let expected_raw = fs::read_to_string(&sha_path)?;
    let expected_digest = parse_sha256_digest(&expected_raw)?;
    let actual_digest = compute_file_sha256(&tarball_path)?;
    if expected_digest != actual_digest {
        return Err(format!(
            "SHA-256 checksum mismatch for {asset_name}: expected {expected_digest}, got {actual_digest}"
        )
        .into());
    }

    extract_tar_gz(&tarball_path, tmp.path())?;
    let extracted_bin = tmp
        .path()
        .join(format!("hunkweave-{target_tag}-{target}"))
        .join("hunkweave");
    let link_meta = fs::symlink_metadata(&extracted_bin).map_err(|_| {
        format!(
            "extracted archive did not contain expected binary at {}",
            extracted_bin.display()
        )
    })?;
    if !link_meta.file_type().is_file() {
        return Err(format!(
            "extracted archive entry is not a regular file: {}",
            extracted_bin.display()
        )
        .into());
    }
    let canon_root = fs::canonicalize(tmp.path())?;
    let canon_bin = fs::canonicalize(&extracted_bin)?;
    if !canon_bin.starts_with(&canon_root) {
        return Err("extracted archive binary escapes temporary directory".into());
    }

    let current_exe = fs::canonicalize(std::env::current_exe()?)?;
    replace_executable_atomically(&extracted_bin, &current_exe)?;

    let exe_display = current_exe.display().to_string();
    Ok(UpgradeResult {
        current_version: CURRENT_VERSION.to_string(),
        latest_version,
        update_available: false,
        upgraded: true,
        supported: true,
        binary_path: Some(exe_display.clone()),
        message: format!("Upgraded hunkweave from {current_tag} to {target_tag} ({exe_display})."),
    })
}

/// Executes `hunkweave upgrade` and prints human-readable or `--json` output to stdout.
pub fn run_upgrade(opts: &UpgradeOptions) -> Result<(), Box<dyn Error>> {
    let result = execute_upgrade(opts)?;
    if opts.json {
        println!("{}", serde_json::to_string(&result)?);
    } else {
        println!("{}", result.message);
    }
    Ok(())
}

fn resolve_latest_release_tag(include_prerelease: bool) -> Result<String, Box<dyn Error>> {
    let url = format!("https://api.github.com/repos/{REPO}/releases?per_page=20");
    let output = Command::new("curl")
        .args([
            "-fsSL",
            "--proto",
            "=https",
            "--tlsv1.2",
            "--connect-timeout",
            "10",
            "--max-time",
            "120",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "User-Agent: hunkweave-cli",
            &url,
        ])
        .output()
        .map_err(|err| format!("failed to run curl to check GitHub Releases: {err}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "failed to query GitHub Releases ({}): {}",
            output.status,
            stderr.trim()
        )
        .into());
    }

    let releases: Vec<GitHubRelease> = serde_json::from_slice(&output.stdout)?;
    select_release_tag(&releases, include_prerelease).ok_or_else(|| {
        format!("no published release found at https://github.com/{REPO}/releases").into()
    })
}

fn download_to_file(url: &str, dest: &Path) -> Result<(), Box<dyn Error>> {
    let output = Command::new("curl")
        .args([
            "-fsSL",
            "--proto",
            "=https",
            "--tlsv1.2",
            "--connect-timeout",
            "10",
            "--max-time",
            "120",
            "-H",
            "User-Agent: hunkweave-cli",
            "-o",
            &dest.to_string_lossy(),
            url,
        ])
        .output()
        .map_err(|err| format!("failed to execute curl: {err}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("failed to download {url}: {}", stderr.trim()).into());
    }
    Ok(())
}

fn compute_file_sha256(path: &Path) -> Result<String, Box<dyn Error>> {
    if let Ok(output) = Command::new("sha256sum").arg(path).output()
        && output.status.success()
    {
        return Ok(parse_sha256_digest(&String::from_utf8_lossy(
            &output.stdout,
        ))?);
    }

    if let Ok(output) = Command::new("shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        && output.status.success()
    {
        return Ok(parse_sha256_digest(&String::from_utf8_lossy(
            &output.stdout,
        ))?);
    }

    Err("neither `sha256sum` nor `shasum` is available to verify the downloaded binary".into())
}

fn extract_tar_gz(archive: &Path, dest_dir: &Path) -> Result<(), Box<dyn Error>> {
    let output = Command::new("tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(dest_dir)
        .output()
        .map_err(|err| format!("failed to execute tar: {err}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("failed to extract {}: {}", archive.display(), stderr.trim()).into());
    }
    Ok(())
}

fn replace_executable_atomically(new_bin: &Path, dest_exe: &Path) -> Result<(), Box<dyn Error>> {
    let parent = dest_exe.parent().ok_or_else(|| {
        format!(
            "cannot determine parent directory of {}",
            dest_exe.display()
        )
    })?;

    let write_res = (|| -> Result<(), std::io::Error> {
        let bytes = fs::read(new_bin)?;
        let mut staged = tempfile::Builder::new()
            .prefix(".hunkweave.upgrade.")
            .tempfile_in(parent)?;
        staged.write_all(&bytes)?;
        staged.as_file().sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(staged.path(), fs::Permissions::from_mode(0o755))?;
        }
        staged.persist(dest_exe).map_err(|err| err.error)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        if err.kind() == std::io::ErrorKind::PermissionDenied {
            return Err(format!(
                "permission denied updating {} — re-run with `sudo hunkweave upgrade` or reinstall with scripts/install.sh",
                dest_exe.display()
            )
            .into());
        }
        return Err(err.into());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_tag_adds_prefix_and_rejects_unsafe_inputs() {
        assert_eq!(
            normalize_and_validate_tag("0.1.0-alpha.2").unwrap(),
            "v0.1.0-alpha.2"
        );
        assert_eq!(normalize_and_validate_tag(" v1.2.3 ").unwrap(), "v1.2.3");

        assert!(normalize_and_validate_tag("").is_err());
        assert!(normalize_and_validate_tag("   ").is_err());
        assert!(normalize_and_validate_tag("../v1.0.0").is_err());
        assert!(normalize_and_validate_tag("v1.0/../../etc").is_err());
        assert!(normalize_and_validate_tag("v1.0\\bad").is_err());
        assert!(normalize_and_validate_tag("v1.0;rm -rf").is_err());
    }

    #[test]
    fn select_release_prefers_stable_unless_prerelease_enabled_or_only_prereleases_exist() {
        let releases = vec![
            GitHubRelease {
                tag_name: "v0.2.0-draft".to_string(),
                draft: true,
                prerelease: false,
            },
            GitHubRelease {
                tag_name: "v0.2.0-alpha.1".to_string(),
                draft: false,
                prerelease: true,
            },
            GitHubRelease {
                tag_name: "v0.1.0".to_string(),
                draft: false,
                prerelease: false,
            },
        ];

        assert_eq!(
            select_release_tag(&releases, false).as_deref(),
            Some("v0.1.0")
        );
        assert_eq!(
            select_release_tag(&releases, true).as_deref(),
            Some("v0.2.0-alpha.1")
        );

        let only_alpha = vec![GitHubRelease {
            tag_name: "v0.1.0-alpha.2".to_string(),
            draft: false,
            prerelease: true,
        }];
        assert_eq!(
            select_release_tag(&only_alpha, false).as_deref(),
            Some("v0.1.0-alpha.2")
        );
    }

    #[test]
    fn parse_sha256_validates_and_normalizes_hex_digest() {
        let sample =
            "A3F1B2C4D5E6F708192A3B4C5D6E7F8091A2B3C4D5E6F708192A3B4C5D6E7F80  hunkweave.tar.gz\n";
        assert_eq!(
            parse_sha256_digest(sample).unwrap(),
            "a3f1b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f80"
        );
        assert!(parse_sha256_digest("").is_err());
        assert!(parse_sha256_digest("not-a-digest").is_err());
        assert!(parse_sha256_digest(&"z".repeat(64)).is_err());
    }

    #[test]
    fn release_asset_urls_match_workflow_naming() {
        let (asset, tar_url, sha_url) =
            release_asset_urls("v0.1.0-alpha.2", "x86_64-unknown-linux-musl");
        assert_eq!(
            asset,
            "hunkweave-v0.1.0-alpha.2-x86_64-unknown-linux-musl.tar.gz"
        );
        assert_eq!(
            tar_url,
            "https://github.com/hunkweave/hunkweave/releases/download/v0.1.0-alpha.2/hunkweave-v0.1.0-alpha.2-x86_64-unknown-linux-musl.tar.gz"
        );
        assert_eq!(
            sha_url,
            "https://github.com/hunkweave/hunkweave/releases/download/v0.1.0-alpha.2/hunkweave-v0.1.0-alpha.2-x86_64-unknown-linux-musl.tar.gz.sha256"
        );
    }

    #[test]
    fn semver_comparison_detects_upgrades_across_alpha_and_stable() {
        assert!(is_newer_version("0.1.0-alpha.6", "v0.1.0"));
        assert!(is_newer_version("0.1.0-alpha.6", "v0.1.0-alpha.7"));
        assert!(is_newer_version("0.1.0-alpha.9", "v0.1.0-alpha.10"));
        assert!(is_newer_version("0.1.0", "v0.1.1"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(!is_newer_version("0.1.0", "v0.1.0-alpha.6"));
        assert!(!is_newer_version("0.2.0", "v0.1.5"));
    }

    #[test]
    fn upgrade_result_round_trips_json() {
        let res = UpgradeResult {
            current_version: "0.1.0".to_string(),
            latest_version: "0.1.1".to_string(),
            update_available: true,
            upgraded: false,
            supported: true,
            binary_path: Some("/usr/local/bin/hunkweave".to_string()),
            message: "Update available: v0.1.0 -> v0.1.1".to_string(),
        };
        let raw = serde_json::to_string(&res).expect("serialize");
        let back: UpgradeResult = serde_json::from_str(&raw).expect("deserialize");
        assert_eq!(back, res);
    }

    #[test]
    fn normalize_and_validate_tag_rejects_traversal_and_flags() {
        assert!(normalize_and_validate_tag("v0.2.0").is_ok());
        assert!(normalize_and_validate_tag("../evil").is_err());
        assert!(normalize_and_validate_tag("-o").is_err());
        assert!(normalize_and_validate_tag("v0.2.0/../../x").is_err());
    }
}
