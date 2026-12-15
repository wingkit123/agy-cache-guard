#!/usr/bin/env sh
set -eu

REPO_URL="${CACHE_GUARD_REPO:-https://github.com/wingkit123/agy-cache-guard.git}"
TARGET_DIR="${HOME}/.gemini/config/plugins/cache-guard"
SELECTED_MODE="${CACHE_GUARD_MODE:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      SELECTED_MODE="${2:-}"
      shift 2
      ;;
    --mode=*)
      SELECTED_MODE="${1#*=}"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 20 is required." >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found v$NODE_MAJOR)." >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi

mkdir -p "$(dirname "$TARGET_DIR")"

if [ -d "$TARGET_DIR/.git" ]; then
  echo "Updating existing cache-guard installation..."
  git -C "$TARGET_DIR" pull --ff-only
elif [ -e "$TARGET_DIR" ]; then
  echo "Error: $TARGET_DIR already exists and is not a git repository." >&2
  exit 1
else
  echo "Cloning cache-guard into $TARGET_DIR..."
  git clone --depth 1 "$REPO_URL" "$TARGET_DIR"
fi

cd "$TARGET_DIR"
if [ -z "$SELECTED_MODE" ] && [ -t 0 ]; then
  echo ""
  echo "Select efficiency mode:"
  echo "  1) balanced (default) - gentle thresholds for general use"
  echo "  2) ultra              - tighter thresholds for max cache & token efficiency"
  printf "Choice [1/2] (Enter for balanced): "
  IFS= read -r CHOICE || CHOICE=""
  case "$CHOICE" in
    2|ultra|ULTRA) SELECTED_MODE="ultra" ;;
    1|balanced|BALANCED) SELECTED_MODE="balanced" ;;
  esac
fi

if [ "$SELECTED_MODE" = "balanced" ] || [ "$SELECTED_MODE" = "ultra" ]; then
  node "$TARGET_DIR/scripts/mode.mjs" "$SELECTED_MODE"
fi

node tests/guard.test.mjs

echo "cache-guard installed successfully. Open a new Antigravity session to activate hooks."
echo "Switch mode anytime: node \"$TARGET_DIR/scripts/mode.mjs\" ultra|balanced"
