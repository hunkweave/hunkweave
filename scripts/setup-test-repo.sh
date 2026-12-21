#!/usr/bin/env bash
set -euo pipefail

FORCE=0
TARGET=""
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help)
      echo "Usage: $0 [--force] [target-dir]"
      echo "Creates a disposable git repo at target-dir (default: /tmp/hunkweave-test-repo)."
      exit 0
      ;;
    *)
      if [[ -n "$TARGET" ]]; then
        echo "Error: unexpected extra argument: $arg" >&2
        exit 1
      fi
      TARGET="$arg"
      ;;
  esac
done

TARGET="${TARGET:-/tmp/hunkweave-test-repo}"

if [[ "$TARGET" == "/" || "$TARGET" == "$HOME" || -z "$TARGET" ]]; then
  echo "Error: refusing to reset unsafe path: '$TARGET'" >&2
  exit 1
fi

if [[ -e "$TARGET" && "$TARGET" != /tmp/* && "$FORCE" -ne 1 ]]; then
  if [[ -d "$TARGET" && -n "$(ls -A "$TARGET")" ]]; then
    echo "Error: '$TARGET' is non-empty and outside /tmp. Pass --force to replace it." >&2
    exit 1
  fi
fi

rm -rf "$TARGET"
mkdir -p "$TARGET/src"

cat > "$TARGET/README.md" <<'EOF'
# Hunkweave Test Repo

Disposable repository for local pre-release testing.
EOF

cat > "$TARGET/notes.md" <<'EOF'
# Review Notes

- Verify auth token expiration handling.
- Check divide-by-zero handling in math helpers.
EOF

cat > "$TARGET/src/auth.ts" <<'EOF'
export interface Session {
  userId: string;
  expiresAt: number;
}

export function isSessionValid(session: Session, nowMs: number): boolean {
  return session.expiresAt > nowMs;
}
EOF

cat > "$TARGET/src/math.ts" <<'EOF'
export function add(a: number, b: number): number {
  return a + b;
}

export function divide(a: number, b: number): number {
  if (b === 0) {
    throw new Error("division by zero");
  }
  return a / b;
}
EOF

git -C "$TARGET" init -b main >/dev/null
git -C "$TARGET" config user.name "Hunkweave Test"
git -C "$TARGET" config user.email "test@hunkweave.local"
git -C "$TARGET" add README.md notes.md src/auth.ts src/math.ts
git -C "$TARGET" commit -m "Initial commit" >/dev/null

# Staged change (for testing Review Staged Changes)
cat > "$TARGET/src/auth.ts" <<'EOF'
export interface Session {
  userId: string;
  expiresAt: number;
}

export function isSessionValid(session: Session, nowMs: number): boolean {
  return session.userId.length > 0 && session.expiresAt > nowMs;
}

export function secondsRemaining(session: Session, nowMs: number): number {
  return Math.max(0, Math.floor((session.expiresAt - nowMs) / 1000));
}
EOF
git -C "$TARGET" add src/auth.ts

# Unstaged change (for testing working-tree review, notes, hover/definition, fix verification)
cat > "$TARGET/src/math.ts" <<'EOF'
export function add(a: number, b: number): number {
  return a + b;
}

export function average(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const total = values.reduce((sum, n) => add(sum, n), 0);
  return divide(total, values.length);
}

export function divide(a: number, b: number): number {
  if (b === 0) {
    throw new Error("division by zero");
  }
  return a / b;
}
EOF

# Untracked sensitive file (for testing sensitive-file rejection)
cat > "$TARGET/.env" <<'EOF'
API_SECRET=test-only-do-not-commit
EOF

echo "Created disposable test repo at: $TARGET"
echo ""
echo "Status:"
git -C "$TARGET" status --short
echo ""
echo "Contents prepared:"
echo "  - Staged:    src/auth.ts   (use for 'Review Staged Changes')"
echo "  - Unstaged:  src/math.ts   (use for Working Tree review, notes, hover/definition, verification)"
echo "  - Sensitive: .env          (use to confirm sensitive-file rejection)"
echo "  - Committed: README.md, notes.md"
echo ""
echo "Quick start:"
echo "  XDG_DATA_HOME=/tmp/hunkweave-test-data ./target/release/hunkweave $TARGET"
