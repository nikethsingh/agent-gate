#!/bin/bash
input=$(cat)
root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
file=$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty')
case "$file" in
    */node_modules/*) exit 0 ;;
esac
text=$(printf '%s' "$input" | jq -r '[.tool_input.content, .tool_input.new_string, (.tool_input.edits // [] | .[].new_string)] | map(select(. != null)) | join("\n")')
[ -z "$text" ] && exit 0
hits=$(printf '%s' "$text" | node "$root/scripts/check-secrets.mjs" --stdin)
rc=$?
if [ $rc -ne 0 ]; then
    echo "Refused: the content for $file contains a credential-shaped string. Keys and tokens must never be written into this repository. Use a placeholder such as sk-REDACTED, or read the value from an environment variable at run time." >&2
    echo "$hits" >&2
    exit 2
fi
exit 0
