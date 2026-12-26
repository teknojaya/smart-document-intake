#!/usr/bin/env bash
# Generates local portal secrets into .env (mode 600) if they are missing or empty.
# Values are NEVER printed. Read the portal password yourself with:
#   grep '^PORTAL_PASSWORD=' .env
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo ".env not found"; exit 1; }
chmod 600 .env
set_if_empty() {
  local name="$1" value="$2"
  if grep -qE "^${name}=.+" .env; then echo "${name}: already set (kept)"; return; fi
  # remove an empty "NAME=" line, then append the generated value
  grep -vE "^${name}=\s*$" .env > .env.tmp || true
  printf '%s=%s\n' "$name" "$value" >> .env.tmp
  mv .env.tmp .env && chmod 600 .env
  echo "${name}: generated"
}
set_if_empty PORTAL_USER reviewer
set_if_empty PORTAL_PASSWORD "$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16)"
set_if_empty SESSION_SECRET "$(openssl rand -hex 32)"
set_if_empty PROMPT_DELIMITER_KEY "$(openssl rand -hex 32)"
