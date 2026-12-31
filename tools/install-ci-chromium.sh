#!/usr/bin/env bash
set -euo pipefail

if [[ "$1" == deps ]]; then
  root=()
  if [[ "$(id -u)" != 0 ]]; then
    if ! sudo -n true 2>/dev/null; then
      exit 0
    fi
    root=(sudo -n --)
  fi
  if [[ "$2" == github-hosted ]]; then
    "${root[@]}" timeout --kill-after=5s 10s find /etc/apt/sources.list.d -type f \
      -exec grep -q packages.microsoft.com {} \; -print -delete
  fi
  exec "${root[@]}" python3 tools/install-ci-chromium-deps.py 75 "$(command -v node)"
fi

scratch=$(mktemp -d "$RUNNER_TEMP/chromium-install.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch"
if [[ "$1" == retry ]]; then
  export PLAYWRIGHT_BROWSERS_PATH
  PLAYWRIGHT_BROWSERS_PATH=$(mktemp -d "$RUNNER_TEMP/chromium-retry.XXXXXX")
fi
timeout --signal=KILL 65s node node_modules/playwright/cli.js install chromium
if [[ "$1" == retry ]]; then
  printf 'PLAYWRIGHT_BROWSERS_PATH=%s\n' "$PLAYWRIGHT_BROWSERS_PATH" >> "$GITHUB_ENV"
fi
