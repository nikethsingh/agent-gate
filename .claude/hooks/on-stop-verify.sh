#!/bin/bash
input=$(cat)
active=$(printf '%s' "$input" | jq -r '.stop_hook_active // false')
[ "$active" = "true" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$root" || exit 0
[ -d node_modules ] || exit 0
nl=$'\n'
problems=""
out=$(node scripts/check-secrets.mjs . 2>&1)
[ $? -ne 0 ] && problems="${problems}${nl}${nl}Credential-shaped strings:${nl}${out}"
out=$(npx --no-install tsc --noEmit -p . 2>&1)
[ $? -ne 0 ] && problems="${problems}${nl}${nl}Type check failed:${nl}$(printf '%s' "$out" | head -30)"
out=$(npx --no-install vitest run 2>&1)
[ $? -ne 0 ] && problems="${problems}${nl}${nl}Tests failed:${nl}$(printf '%s' "$out" | tail -30)"
if [ -n "$problems" ]; then
    printf '%s\n' "Before finishing this turn, fix these, or say why they are expected:${problems}" >&2
    exit 2
fi
exit 0
