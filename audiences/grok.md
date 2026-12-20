# Grok (xAI)

## What to set

```bash
agent-gate proxy --upstream xai --port 8787 --policy samples/policy.yaml
```

Point an OpenAI chat client at `http://127.0.0.1:8787/v1` with the xAI key in place of the OpenAI key.

## How runs are labelled

As for any OpenAI chat client: `traceparent` or `x-agent-gate-run-id`.

## What is covered

Chat completions, as for other OpenAI-compatible providers.

## What is not covered

xAI's Responses API examples pass through unjudged.

## How it was tested

Not tried. The address comes from xAI's documentation.
