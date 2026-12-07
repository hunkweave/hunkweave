#!/usr/bin/env bash
# Prints the Homebrew formula for a release tag using the .sha256 files in a dist directory.
# Usage: scripts/render-homebrew-formula.sh v0.1.0 dist > Formula/hunkweave.rb
set -euo pipefail

tag="${1:?usage: $0 <tag> <dist-dir>}"
dist="${2:?usage: $0 <tag> <dist-dir>}"
version="${tag#v}"
repo="https://github.com/hunkweave/hunkweave"

sha() {
  local file="$dist/hunkweave-${tag}-$1.tar.gz.sha256"
  [ -f "$file" ] || { echo "missing $file" >&2; exit 1; }
  cut -d' ' -f1 "$file"
}

url() { echo "${repo}/releases/download/${tag}/hunkweave-${tag}-$1.tar.gz"; }

cat <<EOF
class Hunkweave < Formula
  desc "Story-driven local code review CLI and web cockpit"
  homepage "${repo}"
  version "${version}"
  license any_of: ["MIT", "Apache-2.0"]

  on_macos do
    if Hardware::CPU.arm?
      url "$(url aarch64-apple-darwin)"
      sha256 "$(sha aarch64-apple-darwin)"
    else
      url "$(url x86_64-apple-darwin)"
      sha256 "$(sha x86_64-apple-darwin)"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "$(url aarch64-unknown-linux-gnu)"
      sha256 "$(sha aarch64-unknown-linux-gnu)"
    else
      url "$(url x86_64-unknown-linux-gnu)"
      sha256 "$(sha x86_64-unknown-linux-gnu)"
    end
  end

  def install
    bin.install "hunkweave"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/hunkweave --version")
  end
end
EOF
