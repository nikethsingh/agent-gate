#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ $# -eq 0 ]; then
    cat <<'TEXT'
Sends Agent Gate's --record log to an OpenTelemetry collector or any OTLP/HTTP backend.
For cron or CI, for example every hour:

  OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 scripts/export-logs.sh --since 65m /var/log/agent-gate/events.jsonl

Options are those of agent-gate export: --endpoint, --since, --dry-run.
TEXT
    exit 1
fi

if [ -f "$here/src/cli/main.ts" ]; then
    exec node "$here/src/cli/main.ts" export "$@"
fi
if [ -f "$here/dist/cli/main.js" ]; then
    exec node "$here/dist/cli/main.js" export "$@"
fi
exec agent-gate export "$@"
