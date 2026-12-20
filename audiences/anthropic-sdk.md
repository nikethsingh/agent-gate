# Anthropic SDK and Claude Agent SDK

## What to set

```bash
agent-gate proxy --upstream anthropic --port 8787 --policy samples/policy.yaml
```

Set the client's base URL to `http://127.0.0.1:8787` (no `/v1`). The API key stays in the client.

## How runs are labelled

Send `x-agent-gate-run-id: <id>` (a new id per run) as a default header, or let OpenTelemetry HTTP tracing send `traceparent`. `metadata.user_id` alone only warns.

## What is covered

Exact loops and budget caps. The stop is HTTP 403 with `x-should-retry: false`; the SDK raises `PermissionDeniedError` and does not retry.

## What is not covered

Batches, token counting and other endpoints pass through unjudged.

## How it was tested

15 recorded Anthropic API calls in `fixtures/anthropic-messages`, and `npm run e2e:claude`: a looping tool agent on Claude Haiku 5.5 was refused after 3 calls, and a polling agent ran to its answer.
