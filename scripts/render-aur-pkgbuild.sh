#!/usr/bin/env bash
# Prints an AUR PKGBUILD (or .SRCINFO with --srcinfo) for `hunkweave-bin`
# using the Linux musl .sha256 files in a dist directory.
#
# Usage:
#   scripts/render-aur-pkgbuild.sh v0.1.0 dist > PKGBUILD
#   scripts/render-aur-pkgbuild.sh v0.1.0 dist --srcinfo > .SRCINFO
set -euo pipefail

tag="${1:?usage: $0 <tag> <dist-dir> [--srcinfo]}"
dist="${2:?usage: $0 <tag> <dist-dir> [--srcinfo]}"
mode="${3:-pkgbuild}"

pkgver="${tag#v}"
if [[ "$pkgver" == *-* ]]; then
  echo "AUR pkgver cannot contain hyphens (got '$pkgver'); skip pre-releases" >&2
  exit 1
fi

repo="https://github.com/hunkweave/hunkweave"
pkgdesc="Story-driven multi-repo local code review CLI and web cockpit"

sha() {
  local file="$dist/hunkweave-${tag}-$1.tar.gz.sha256"
  [ -f "$file" ] || { echo "missing $file" >&2; exit 1; }
  cut -d' ' -f1 "$file"
}

url() { echo "${repo}/releases/download/${tag}/hunkweave-${tag}-$1.tar.gz"; }

url_x86_64="$(url x86_64-unknown-linux-musl)"
sha_x86_64="$(sha x86_64-unknown-linux-musl)"
url_aarch64="$(url aarch64-unknown-linux-musl)"
sha_aarch64="$(sha aarch64-unknown-linux-musl)"

if [ "$mode" = "--srcinfo" ]; then
  cat <<EOF
pkgbase = hunkweave-bin
	pkgdesc = ${pkgdesc}
	pkgver = ${pkgver}
	pkgrel = 1
	url = ${repo}
	arch = x86_64
	arch = aarch64
	license = MIT
	license = Apache-2.0
	provides = hunkweave
	conflicts = hunkweave
	source_x86_64 = ${url_x86_64}
	sha256sums_x86_64 = ${sha_x86_64}
	source_aarch64 = ${url_aarch64}
	sha256sums_aarch64 = ${sha_aarch64}

pkgname = hunkweave-bin
EOF
  exit 0
fi

cat <<EOF
# Maintainer: hunkweave maintainers <https://github.com/hunkweave/hunkweave>
pkgname=hunkweave-bin
pkgver=${pkgver}
pkgrel=1
pkgdesc="${pkgdesc}"
arch=('x86_64' 'aarch64')
url="${repo}"
license=('MIT' 'Apache-2.0')
provides=('hunkweave')
conflicts=('hunkweave')
source_x86_64=("${url_x86_64}")
source_aarch64=("${url_aarch64}")
sha256sums_x86_64=('${sha_x86_64}')
sha256sums_aarch64=('${sha_aarch64}')

package() {
  cd "\${srcdir}/hunkweave-v\${pkgver}-\${CARCH}-unknown-linux-musl"
  install -Dm755 hunkweave "\${pkgdir}/usr/bin/hunkweave"
  install -Dm644 LICENSE-MIT "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE-MIT"
  install -Dm644 LICENSE-APACHE "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE-APACHE"
  install -Dm644 README.md "\${pkgdir}/usr/share/doc/\${pkgname}/README.md"
}
EOF
