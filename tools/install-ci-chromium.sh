#!/usr/bin/env bash
set -euo pipefail

attempt=$1
runner=$2
scratch=$(mktemp -d "$RUNNER_TEMP/chromium-install.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch"
apt_pending="$RUNNER_TEMP/chromium-apt-pending"

sudo_path=
if [[ "$(id -u)" == 0 ]] || sudo -n true 2>/dev/null; then
  root=()
  if [[ "$(id -u)" != 0 ]]; then
    sudo_path=$(command -v sudo)
    root=("$sudo_path" -n --)
  fi
  if [[ "$runner" == github-hosted ]]; then
    "${root[@]}" timeout --kill-after=5s 15s find /etc/apt/sources.list.d -type f \
      -exec grep -q packages.microsoft.com {} \; -print -delete
  fi
  if [[ "$attempt" == retry && -f "$apt_pending" ]]; then
    if ! "${root[@]}" timeout --kill-after=5s 25s dpkg --configure --pending; then
      "${root[@]}" timeout --kill-after=5s 25s apt-get install -y --fix-broken
    fi
  fi
  touch "$apt_pending"
  if [[ -n "$sudo_path" ]]; then
    export CI_CHROMIUM_SUDO="$sudo_path"
    mkdir "$scratch/bin"
    cat > "$scratch/bin/sudo" <<'SH'
#!/bin/bash
if [[ "${1:-}" == -- ]]; then shift; fi
exec "$CI_CHROMIUM_SUDO" -n -- timeout --kill-after=5s 105s "$@"
SH
    chmod +x "$scratch/bin/sudo"
    PATH="$scratch/bin:$PATH" corepack pnpm exec playwright install-deps chromium
  else
    timeout --kill-after=5s 105s corepack pnpm exec playwright install-deps chromium
  fi
  rm -- "$apt_pending"
fi

if [[ "$attempt" == retry ]]; then
  export PLAYWRIGHT_BROWSERS_PATH
  PLAYWRIGHT_BROWSERS_PATH=$(mktemp -d "$RUNNER_TEMP/chromium-retry.XXXXXX")
fi
corepack pnpm exec playwright install chromium
if [[ "$attempt" == retry ]]; then
  printf 'PLAYWRIGHT_BROWSERS_PATH=%s\n' "$PLAYWRIGHT_BROWSERS_PATH" >> "$GITHUB_ENV"
fi
