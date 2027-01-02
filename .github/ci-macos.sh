#!/usr/bin/env bash
set -euo pipefail

# Match ci.yml's macos-latest push checks, without release or publish steps.
# Run `bash .github/ci-macos.sh` on a disposable Mac with a trusted checkout,
# Xcode command line tools, rustup, Node from .node-version and Homebrew (if
# rg or fd is missing). The provider handles checkout, caching and queue timing.
cd "$(dirname "$0")/.."
if [[ $(uname -s) != Darwin ]]; then
  echo "These checks require macOS." >&2
  exit 1
fi
if [[ $(node -p 'process.versions.node.split(".")[0]') != "$(<.node-version)" ]]; then
  echo "Install Node $(<.node-version) before running these checks." >&2
  exit 1
fi

export CI=true PI_PRIME_DIFFERENTIAL_FULL=0
echo "Commit: $(git rev-parse HEAD), macOS $(sw_vers -productVersion), $(uname -m)"
node --version
npm --version
SECONDS=0
trap 'echo "macOS checks: ${SECONDS}s (exit $?)"' EXIT

step() {
  local name=$1 start=$SECONDS status=0
  shift
  echo "==> $name"
  "$@" || status=$?
  echo "$name: $((SECONDS - start))s (exit $status)"
  return "$status"
}

manifest=src/terminal/native/Cargo.toml
step toolchain rustup toolchain install --no-self-update
step format cargo fmt --manifest-path "$manifest" -- --check
step rust-tests cargo test --locked --manifest-path "$manifest"
PI_PRIME_SKIP_NATIVE_INSTALL=1 step dependencies npm ci --legacy-peer-deps
step typecheck npm run check

if ! command -v rg >/dev/null || ! command -v fd >/dev/null; then
  step shell-tools brew install ripgrep fd
fi
rg --version
fd --version

# Like ci.yml, still run differential checks if the suite or packing fails.
status=0
step suite npm test || status=$?
if [[ $status == 0 ]]; then
  step pack npm run pack:extension || status=$?
fi
step differential npm run test:differential || status=$?
exit "$status"
