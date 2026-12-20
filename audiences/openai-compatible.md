# OpenAI SDK, LangChain and other OpenAI chat clients

## What to set

```bash
agent-gate proxy --upstream ollama --port 8787 --policy samples/policy.yaml
```

Set the client's base URL to `http://127.0.0.1:8787/v1`. Use `--upstream openai` or any compatible address for a hosted provider.

## How runs are labelled

`traceparent` if the client has OpenTelemetry HTTP tracing, else `x-agent-gate-run-id: <id>` per run. A tool with only a base URL setting can put its name in the address: `http://127.0.0.1:8787/k/<name>/v1`.

## What is covered

Exact loops and budget caps on `/v1/chat/completions`, streamed or not. Streams report token usage only when the client asks for `stream_options.include_usage`.

## What is not covered

The Responses API (`/v1/responses`) passes through unjudged.

## How it was tested

Recorded Ollama traffic in `fixtures/openai-chat`, and `npm run e2e`, where a LangGraph JS agent and an OpenAI Agents SDK agent are stopped with 3 calls reaching the model. Hosted OpenAI has not been recorded.
