# Examples

Two small agents that run through Agent Gate against a local model:

| File | Framework |
| --- | --- |
| `langgraph-loop.mjs` | LangGraph JS (`StateGraph` with a model node and a `ToolNode`), model via `ChatOpenAI` |
| `openai-agents-loop.mjs` | OpenAI Agents SDK for JS (`@openai/agents`), switched to chat completions |

Both give the agent one tool, `check_order_status`, and tell it to keep checking until the order has shipped. Each takes a mode:

- `loop`: the tool always returns `{"status":"pending"}`. The agent calls it again and again with the same arguments and gets the same answer. Agent Gate sees the third identical tool step and refuses the next model call with HTTP 403.
- `ok`: the tool reports progress (25%, 50%, 75%, then shipped). Every result is new, so Agent Gate lets the run finish.

Each run sends a fresh `x-agent-gate-run-id` header on every model call, so Agent Gate knows which calls belong to one run.

Nothing here needs a paid API. The examples talk to Ollama through Agent Gate.

## Setup

You need Node 22 or later and [Ollama](https://ollama.com) with a model that can call tools:

```bash
ollama pull llama3.1:8b
```

Install the example dependencies (they live in `examples/`, separate from Agent Gate's own):

```bash
npm install --prefix examples
```

## Run

1. Start Ollama (the desktop app, or `ollama serve`). It listens on `http://127.0.0.1:11434`.

2. From the repository root, start Agent Gate in front of it:

    ```bash
    node src/cli/main.ts proxy --upstream http://127.0.0.1:11434 --port 8787 --policy samples/policy.yaml
    ```

3. In another terminal, run an example in each mode:

    ```bash
    cd examples
    node langgraph-loop.mjs loop
    node langgraph-loop.mjs ok
    node openai-agents-loop.mjs loop
    node openai-agents-loop.mjs ok
    ```

Environment variables:

| Variable | Default | What it does |
| --- | --- | --- |
| `AGENT_GATE_BASE_URL` | `http://127.0.0.1:8787/v1` | Where the agent sends model calls |
| `MODEL` | `llama3.1:8b` | The Ollama model to use |

Each script prints the run id, then either the answer or the error, then a summary:

- `modelCalls`: model calls the agent attempted, including a refused one
- `modelReplies`: calls that got an answer
- `toolCalls`: times the tool ran
- `stopped`: whether Agent Gate refused the run

A refused run exits with code 0, because that is the expected outcome in `loop` mode. Any other error exits with 1.

## How each example is wired

LangGraph: `ChatOpenAI` takes `configuration: {baseURL, defaultHeaders: {"x-agent-gate-run-id": runId}}`, `maxRetries: 0`, `maxTokens: 256` and a 120 s timeout, and the graph runs with `recursionLimit: 25`, which would otherwise be the only brake.

OpenAI Agents SDK: it uses the Responses API by default, which Agent Gate does not understand, so the script calls `setOpenAIAPI("chat_completions")` and `setDefaultOpenAIClient(new OpenAI({baseURL, apiKey, defaultHeaders}))`. It also calls `setTracingDisabled(true)`, because the SDK otherwise exports traces to OpenAI. The agent has `modelSettings: {temperature: 0, maxTokens: 256}`, the client a 120 s timeout, and the run `maxTurns: 25`.

The 403 reaches both frameworks as the OpenAI SDK's `PermissionDeniedError`. The response carries `x-should-retry: false`, so the SDK does not retry it.

## Observed output

Recorded on 2026-12-21 with `llama3.1:8b` on Ollama, Agent Gate on port 8791 (`AGENT_GATE_BASE_URL=http://127.0.0.1:8791/v1`). Run ids differ on every run.

`node langgraph-loop.mjs loop`

```
run=> {
  mode: 'loop',
  model: 'llama3.1:8b',
  baseURL: 'http://127.0.0.1:8791/v1',
  runId: 'langgraph-loop-ecec572b-e7b3-4aa6-8bfc-b945643aef0d'
}
error=> {
  type: 'PermissionDeniedError',
  status: 403,
  message: '403 Agent Gate stopped this run: check_order_status called 3 times in a row in this turn with the same arguments and the same result. Run hdr:langgraph-loop-ecec572b-e7b3-4aa6-8bfc-b945643aef0d stays refused until an operator clears it or the deny expires. Detector exact_loop (tool_consecutive), first bad step call_5vr6u9m3. To unblock: agent-gate clear run:hdr:langgraph-loop-ecec572b-e7b3'
}
result=> { modelCalls: 4, modelReplies: 3, toolCalls: 3, stopped: true }
```

`node langgraph-loop.mjs ok`

```
answer=> Order A-1001 has shipped.
result=> { modelCalls: 5, modelReplies: 5, toolCalls: 4, stopped: false }
```

`node openai-agents-loop.mjs loop`

```
run=> {
  mode: 'loop',
  model: 'llama3.1:8b',
  baseURL: 'http://127.0.0.1:8791/v1',
  runId: 'agents-loop-180e38bd-8e0e-429d-8a0c-b909c3c5f51c'
}
error=> {
  type: 'PermissionDeniedError',
  status: 403,
  message: '403 Agent Gate stopped this run: check_order_status called 3 times in a row in this turn with the same arguments and the same result. Run hdr:agents-loop-180e38bd-8e0e-429d-8a0c-b909c3c5f51c stays refused until an operator clears it or the deny expires. Detector exact_loop (tool_consecutive), first bad step call_zjnse8tq. To unblock: agent-gate clear run:hdr:agents-loop-180e38bd-8e0e-429d-'
}
result=> { modelCalls: 4, modelReplies: 3, toolCalls: 3, stopped: true }
```

`node openai-agents-loop.mjs ok`

```
answer=> Order A-1001 has shipped.
result=> { modelCalls: 5, modelReplies: 5, toolCalls: 4, stopped: false }
```

In both loop runs the fourth model call never reached Ollama. Without Agent Gate, LangGraph would have kept going until `recursionLimit` and the Agents SDK until `maxTurns`.

## If a small model misbehaves

Small local models sometimes write a tool call as plain text instead of calling the tool, which ends the run early with a strange answer. The prompt tells the model not to write any text until the order has shipped, which fixed this for `llama3.1:8b`. If your model still does it, try another tool-capable model with `MODEL=...`.

Before `maxTokens` was set, one Agents SDK run in about ten hung on its first model call until Node's 300 s header timeout (`APIConnectionTimeoutError`), most likely the model generating without end. With `maxTokens: 256` and a 120 s client timeout, twelve runs in a row (three per mode per example) passed in 2 to 4 seconds each.
