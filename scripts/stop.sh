#!/usr/bin/env bash
# Stops what scripts/start.sh started, using its PID files only (never other projects).
#   ./scripts/stop.sh        stop portal, API and worker (OCR/Ollama/containers keep running: they are slow to start)
#   ./scripts/stop.sh --all  also stop OCR sidecar, Ollama (if started by start.sh) and the sdi containers
set -uo pipefail
cd "$(dirname "$0")/.."
RT=.runtime
stop() {
  local f="$RT/$1.pid"
  [ -f "$f" ] || { echo "  $1: not started by start.sh"; return; }
  local pid; pid=$(cat "$f")
  if kill -0 "$pid" 2>/dev/null; then
    # pnpm exec spawns the real process as a child: stop the children, then the parent.
    pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 1 25); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && { pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; }
    echo "  $1 stopped"
  else echo "  $1: not running"; fi
  rm -f "$f"
}
for s in web api worker caffeinate; do stop "$s"; done
if [ "${1:-}" = "--all" ]; then
  stop ocr; stop ollama
  docker compose stop >/dev/null && echo "  containers stopped (data kept in volumes)"
fi
