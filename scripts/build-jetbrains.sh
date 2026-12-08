#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JB_DIR="$REPO_ROOT/editors/jetbrains"

echo "[1/2] Building web cockpit bundle..."
pnpm --dir "$REPO_ROOT/web" build

has_java_21() {
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    "$JAVA_HOME/bin/java" -version 2>&1 | grep -qE '"21(\.|")'
    return $?
  fi
  if command -v java >/dev/null 2>&1; then
    java -version 2>&1 | grep -qE '"21(\.|")'
    return $?
  fi
  return 1
}

echo "[2/2] Building JetBrains plugin ZIP..."
if command -v gradle >/dev/null 2>&1 && has_java_21; then
  (cd "$JB_DIR" && gradle buildPlugin "$@")
elif command -v docker >/dev/null 2>&1; then
  mkdir -p "$HOME/.gradle"
  docker run --rm \
    -u "$(id -u):$(id -g)" \
    -e GRADLE_USER_HOME=/home/gradle/.gradle \
    -v "$REPO_ROOT":/repo \
    -v "$HOME/.gradle":/home/gradle/.gradle \
    -w /repo/editors/jetbrains \
    gradle:8.12-jdk21 \
    gradle buildPlugin "$@"
else
  echo "Error: Neither local Gradle + JDK 21 nor Docker is available." >&2
  echo "Install JDK 21 + Gradle, or install Docker to use gradle:8.12-jdk21." >&2
  exit 1
fi

ZIP_PATH="$(ls -t "$JB_DIR"/build/distributions/hunkweave-jetbrains-*.zip 2>/dev/null | head -n 1 || true)"
if [ -n "$ZIP_PATH" ]; then
  echo ""
  echo "Built JetBrains plugin ZIP:"
  echo "  $ZIP_PATH"
  echo "Install in WebStorm/IntelliJ via: Settings -> Plugins -> Gear icon -> Install Plugin from Disk..."
fi
