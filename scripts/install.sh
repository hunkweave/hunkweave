#!/usr/bin/env sh
set -eu

REPO="hunkweave/hunkweave"
INSTALL_DIR="${HUNKWEAVE_INSTALL_DIR:-$HOME/.local/bin}"
REQUESTED_VERSION="${HUNKWEAVE_VERSION:-}"
PRERELEASE="${HUNKWEAVE_PRERELEASE:-0}"

usage() {
  cat <<'EOF'
Install or upgrade hunkweave from GitHub Releases.

Usage:
  install.sh [--version <tag>] [--prerelease] [--dir <path>]

Options:
  --version <tag>   Install a specific release tag (e.g. v0.1.0-alpha.2)
  --prerelease      Include prerelease tags (such as alpha/beta) when resolving latest
  --dir <path>      Installation directory (default: ~/.local/bin)
  -h, --help        Show this help message

Environment variables:
  HUNKWEAVE_VERSION       Same as --version
  HUNKWEAVE_PRERELEASE    Set to 1 for prerelease mode
  HUNKWEAVE_INSTALL_DIR   Same as --dir
EOF
}

log() {
  printf '%s\n' "$*" >&2
}

fail() {
  log "Error: $*"
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || fail "--version requires a value"
      REQUESTED_VERSION="$2"
      shift 2
      ;;
    --version=*)
      REQUESTED_VERSION="${1#*=}"
      shift
      ;;
    --prerelease)
      PRERELEASE="1"
      shift
      ;;
    --dir)
      [ "$#" -ge 2 ] || fail "--dir requires a path"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --dir=*)
      INSTALL_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1 (try --help)"
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"

detect_target() {
  os=$(uname -s)
  arch=$(uname -m)

  case "$os" in
    Linux)
      case "$arch" in
        x86_64|amd64)
          printf '%s\n' "x86_64-unknown-linux-musl"
          ;;
        aarch64|arm64)
          printf '%s\n' "aarch64-unknown-linux-musl"
          ;;
        *)
          fail "unsupported Linux architecture '$arch'. Check https://github.com/${REPO}/releases"
          ;;
      esac
      ;;
    Darwin)
      case "$arch" in
        x86_64)
          printf '%s\n' "x86_64-apple-darwin"
          ;;
        arm64|aarch64)
          printf '%s\n' "aarch64-apple-darwin"
          ;;
        *)
          fail "unsupported macOS architecture '$arch'. Check https://github.com/${REPO}/releases"
          ;;
      esac
      ;;
    *)
      fail "unsupported OS '$os'. Download binaries manually from https://github.com/${REPO}/releases"
      ;;
  esac
}

validate_tag() {
  tag="$1"
  case "$tag" in
    v*) ;;
    *) tag="v${tag}" ;;
  esac
  case "$tag" in
    ""|*..*|*/*|*\\*)
      fail "invalid release version: $1"
      ;;
  esac
  # Allow only [A-Za-z0-9._-]
  cleaned=$(printf '%s' "$tag" | tr -cd 'A-Za-z0-9._-')
  [ "$cleaned" = "$tag" ] || fail "invalid characters in release version: $1"
  printf '%s\n' "$tag"
}

fetch_first_non_draft_tag() {
  releases_json=$(curl -fsSL \
    -H "Accept: application/vnd.github+json" \
    -H "User-Agent: hunkweave-installer" \
    "https://api.github.com/repos/${REPO}/releases")
  # Flatten JSON onto single-line release records without requiring jq/python.
  printf '%s' "$releases_json" \
    | tr '\r\n' ' ' \
    | sed 's/"tag_name"[[:space:]]*:[[:space:]]*"/\nTAG:/g' \
    | awk '
      /^TAG:/ {
        tag = $0
        sub(/^TAG:/, "", tag)
        sub(/".*/, "", tag)
        # Check whether draft appears as true before the next release field cluster
        if (tag != "" && $0 !~ /"draft"[[:space:]]*:[[:space:]]*true/) {
          print tag
          exit
        }
      }
    '
}

resolve_tag() {
  if [ -n "$REQUESTED_VERSION" ]; then
    validate_tag "$REQUESTED_VERSION"
    return
  fi

  if [ "$PRERELEASE" = "1" ]; then
    tag=$(fetch_first_non_draft_tag)
    [ -n "$tag" ] || fail "could not resolve any release from https://github.com/${REPO}/releases"
    printf '%s\n' "$tag"
    return
  fi

  if latest_json=$(curl -fsSL \
    -H "Accept: application/vnd.github+json" \
    -H "User-Agent: hunkweave-installer" \
    "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null); then
    tag=$(printf '%s' "$latest_json" \
      | tr '\r\n' ' ' \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    if [ -n "$tag" ]; then
      printf '%s\n' "$tag"
      return
    fi
  fi

  log "No stable GitHub release found yet; falling back to latest prerelease."
  tag=$(fetch_first_non_draft_tag)
  [ -n "$tag" ] || fail "could not resolve any release from https://github.com/${REPO}/releases"
  printf '%s\n' "$tag"
}

verify_sha256() {
  dir="$1"
  checksum_file="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum -c "$checksum_file" >/dev/null)
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$dir" && shasum -a 256 -c "$checksum_file" >/dev/null)
  else
    fail "neither sha256sum nor shasum is installed for checksum verification"
  fi
}

TARGET=$(detect_target)
TAG=$(resolve_tag)
ASSET="hunkweave-${TAG}-${TARGET}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

TMP_DIR=$(mktemp -d)
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

log "Installing hunkweave ${TAG} (${TARGET})..."
curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
curl -fsSL "${BASE_URL}/${ASSET}.sha256" -o "${TMP_DIR}/${ASSET}.sha256"

verify_sha256 "$TMP_DIR" "${ASSET}.sha256"
tar -xzf "${TMP_DIR}/${ASSET}" -C "$TMP_DIR"

EXTRACTED_BIN="${TMP_DIR}/hunkweave-${TAG}-${TARGET}/hunkweave"
[ -f "$EXTRACTED_BIN" ] || fail "expected binary missing in archive: ${EXTRACTED_BIN}"

mkdir -p "$INSTALL_DIR"
STAGING_BIN="${INSTALL_DIR}/.hunkweave.tmp.$$"
cp "$EXTRACTED_BIN" "$STAGING_BIN"
chmod 755 "$STAGING_BIN"
mv -f "$STAGING_BIN" "${INSTALL_DIR}/hunkweave"

log "Installed $("${INSTALL_DIR}/hunkweave" --version) to ${INSTALL_DIR}/hunkweave"

case ":${PATH}:" in
  *:"${INSTALL_DIR}":*) ;;
  *)
    log "Note: ${INSTALL_DIR} is not in your PATH. Add it with:"
    log "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
