#!/usr/bin/env bash
# Starts the whole local stack. Every service listens on 127.0.0.1 only.
#   ./scripts/start.sh            start what is not running yet
#   ./scripts/start.sh --rebuild  also rebuild the web portal first
# Logs: .runtime/<name>.log   PIDs: .runtime/<name>.pid
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
RT="$ROOT/.runtime"
mkdir -p "$RT"
export NEXT_TELEMETRY_DISABLED=1

listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
wait_http() { # name url seconds
  for _ in $(seq 1 "$3"); do curl -fs -o /dev/null "$2" && { echo "  $1 ready"; return 0; }; sleep 1; done
  echo "  $1 NOT ready after $3 s (see $RT/$1.log)"; return 1
}
start_bg() { # name dir command...
  local name=$1 dir=$2; shift 2
  ( cd "$dir" && exec nohup "$@" </dev/null >>"$RT/$name.log" 2>&1 ) &
  echo $! >"$RT/$name.pid"
  echo "  $name started (pid $(cat "$RT/$name.pid"))"
}

echo "1/6 PostgreSQL + Redis (Docker, project 'sdi')"
docker compose up -d >/dev/null && echo "  containers up"
for _ in $(seq 1 30); do docker exec sdi-postgres pg_isready -U sdi >/dev/null 2>&1 && break; sleep 1; done

echo "2/6 Ollama on 127.0.0.1:11534"
if listening 11534; then echo "  already running"; else
  OLLAMA_HOST=127.0.0.1:11534 OLLAMA_FLASH_ATTENTION=1 OLLAMA_KEEP_ALIVE=30m start_bg ollama "$ROOT" ollama serve
  wait_http ollama http://127.0.0.1:11534/api/version 30
fi

echo "3/6 PaddleOCR sidecar on 127.0.0.1:8868"
if listening 8868; then echo "  already running"; else
  start_bg ocr "$ROOT/services/ocr" .venv/bin/python -I ocr_server.py
  wait_http ocr http://127.0.0.1:8868/health 120
fi

echo "4/6 API on 127.0.0.1:4100"
if listening 4100; then echo "  already running"; else
  start_bg api "$ROOT/apps/api" node --import tsx src/server.ts
  for _ in $(seq 1 30); do listening 4100 && break; sleep 1; done; listening 4100 && echo "  api ready" || echo "  api NOT ready (see $RT/api.log)"
fi

echo "5/6 Worker (Gmail polling every 30 s + document processing + recovery)"
if [ -f "$RT/worker.pid" ] && kill -0 "$(cat "$RT/worker.pid")" 2>/dev/null; then echo "  already running"; else
  start_bg worker "$ROOT/apps/api" node --import tsx src/worker.ts
fi

echo "6/6 Review portal on 127.0.0.1:3100"
if listening 3100; then echo "  already running"; else
  if [ "${1:-}" = "--rebuild" ] || [ ! -d apps/web/.next ]; then (cd apps/web && pnpm build >"$RT/web-build.log" 2>&1) && echo "  built"; fi
  start_bg web "$ROOT/apps/web" ./node_modules/.bin/next start -H 127.0.0.1 -p 3100
  wait_http web http://127.0.0.1:3100/login 60
fi

echo "+   Preventing idle system sleep while the stack runs (caffeinate -i; closing the lid still sleeps)"
if [ -f "$RT/caffeinate.pid" ] && kill -0 "$(cat "$RT/caffeinate.pid")" 2>/dev/null; then echo "  already active"; else
  start_bg caffeinate "$ROOT" caffeinate -i
fi

echo
echo "Portal:  http://127.0.0.1:3100   (user: reviewer; password: grep '^PORTAL_PASSWORD=' .env)"
echo "Stop:    ./scripts/stop.sh        (add --all to also stop OCR, Ollama and the containers)"
