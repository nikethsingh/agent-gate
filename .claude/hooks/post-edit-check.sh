#!/bin/bash
input=$(cat)
root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
file=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_response.filePath // empty')
[ -z "$file" ] && exit 0
case "$file" in
    "$root"/*) ;;
    *) exit 0 ;;
esac
case "$file" in
    */node_modules/*) exit 0 ;;
    *.mjs|*.js)
        out=$(node --check "$file" 2>&1)
        rc=$?
        if [ $rc -ne 0 ]; then
            echo "Syntax error in $file:" >&2
            echo "$out" >&2
            exit 2
        fi
        exit 0 ;;
    *.ts|*.mts) ;;
    *) exit 0 ;;
esac
cd "$root" || exit 0
[ -d node_modules ] || exit 0
out=$(npx --no-install tsc --noEmit -p . 2>&1)
rc=$?
if [ $rc -ne 0 ]; then
    echo "Type check failed after editing $file:" >&2
    echo "$out" | head -40 >&2
    exit 2
fi
case "$file" in
    *.test.ts) out=$(npx --no-install vitest run "$file" 2>&1); rc=$? ;;
    *) out=$(npx --no-install vitest related "$file" --run --passWithNoTests 2>&1); rc=$? ;;
esac
if [ $rc -ne 0 ]; then
    echo "Tests failed after editing $file:" >&2
    echo "$out" | tail -40 >&2
    exit 2
fi
exit 0
