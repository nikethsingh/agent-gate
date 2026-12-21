# Agent Gate

![status: preview](https://img.shields.io/badge/status-preview-orange) ![work in progress](https://img.shields.io/badge/stage-work%20in%20progress-yellow) ![license: MIT](https://img.shields.io/badge/license-MIT-blue)

> **Preview, work in progress.** Agent Gate works and is tested, but it is early: version 0.1.0, one maintainer, and the configuration format, header names and alert format may still change before 1.0. Try it on development and staging traffic first. Issues and feedback are very welcome.

**Agent Gate stops a runaway AI agent before its next model call, and tells you why.** It is a small proxy that sits between your agent and the model API. You point your agent's base URL at it; it checks every call, and when a run loops or blows a limit, it refuses the next call so the money is never spent. Your agent's logic does not change: you set a base URL and label each run.

## The problem

An AI agent that is stuck does not crash. Every model call succeeds, every tool returns 200, the process stays healthy and the dashboard stays green. The agent just never finishes. It calls the same tool with the same arguments and gets the same answer, or two agents hand the same task back and forth, or a "verifier" step keeps sending work back for another try.

Nothing in that picture is an error, so nothing stops it. You find out later: from the invoice, from a morning bill check, or from a user asking why nothing happened.

## Why it is bigger than it looks

- **The cost compounds.** Each step resends the whole growing conversation to the model, so step 40 of a loop costs far more than step 4. A loop that runs overnight is not 10x a normal run; it can be 1,000x.
- **It is easy to miss.** Loops come from ordinary control flow: retries, revisions, polling, agents asking each other for clarification. The model cannot see that it is repeating itself, and every framework treats a retry as legitimate.
- **Alerts do not stop anything.** A budget alert at 2 a.m. does not prevent the next call. Monthly spend dashboards show the damage after it is done.
- **Every agent needs its own guard today.** Framework limits such as `max_turns` or `recursion_limit` only work if every developer remembers to set them, in every agent, in every framework. A team running agents in several frameworks has no single place to say "no run may loop, and no run may spend more than $50".
- **It happens for real.** One write-up describes an agent that ran up a [$6,531.30 AWS bill](https://lantian.pub/en/article/fun/ai-agent-bankrupted-their-operator-scan-dn42lantian.lantian/) while repeatedly scanning a hobby network, with no spending limit in place.

## How Agent Gate solves it

```
  your agent  --->  Agent Gate (proxy)  --->  model API (OpenAI, Anthropic, Ollama, ...)
                         |
                         |  for every call:
                         |   1. which run is this? (trace header, run id header, or a client profile)
                         |   2. check the limits and the loop detectors
                         |   3. allowed  -> forward the call unchanged, stream the reply back
                         |      stopped  -> refuse with a clear error, alert you, explain why
```

- **It sits outside the agent.** One proxy guards every agent that sends calls through it, whatever framework or language it is written in.
- **It stops before the spend.** A refused call never reaches the model, so a stopped run costs nothing more.
- **It catches loops, not just budgets.** The same request sent again after it was already answered, or the same tool called with the same arguments and the same result three times in a row, is a loop. Polling that brings back new results each time is progress, and is left alone.
- **It enforces caps.** Calls, time, spend and tool calls per run; calls and spend per session; spend per agent per day.
- **Every stop explains itself.** The refusal is a normal error in your provider's own format (HTTP 403, `x-should-retry: false`, so SDKs do not retry it) and carries the evidence: which detector fired, at which step, and the command to unblock it. Alerts can go to Slack or any webhook.
- **It is safe to put in the path.** It never stores prompts or API keys (your key passes straight through), it forwards allowed calls byte for byte, and if Agent Gate itself fails it lets your calls through rather than blocking them.

## How you can use it

You need Node 22 or later. The steps use [Ollama](https://ollama.com) so you can try everything for free; for OpenAI or Anthropic, change `--upstream`.

### 1. Install

Agent Gate is not on npm yet. From a clone of this repository:

```bash
npm install
npm run build
npm link
```

`npm link` puts the `agent-gate` command on your path.

### 2. Start Agent Gate

By default Agent Gate stops runs that pass a cap (200 model calls, 30 minutes, 20,000,000 tokens or $50 per run) and warns about loops. The sample policy also stops loops. Add `--shadow` to only watch: every stop becomes a warning. First give Agent Gate an admin token, so you can unblock runs later; it is read when the proxy starts:

```bash
echo "AGENT_GATE_ADMIN_TOKEN=pick-any-long-random-string" >> .env.local
```

Then, in its own terminal:

```bash
agent-gate proxy --upstream ollama --port 8787 --policy samples/policy.yaml
```

`--upstream` takes a provider name (`ollama`, `anthropic`, `openai`, `xai`, from [audiences/providers.yaml](audiences/providers.yaml)) or any address. It prints `agent-gate listening=>` and waits. Stop it with Ctrl+C.

### 3. Point your agent at it, and label each run

Two changes in your client: the base URL, and a run id that is new for every run (a run is one task, from the first model call to the last). Without a run label, Agent Gate still watches and warns, but it never stops a run it had to guess.

| Your client | Base URL |
| --- | --- |
| OpenAI SDK, LangChain, LangGraph, OpenAI Agents SDK, n8n and other OpenAI-compatible clients | `http://127.0.0.1:8787/v1` |
| Anthropic SDK, Claude Agent SDK | `http://127.0.0.1:8787` |
| Claude Code (API key) | `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`; runs are labelled automatically |

**Python, OpenAI SDK:**

```python
import uuid
from openai import OpenAI, PermissionDeniedError

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="ollama",  # your real key for OpenAI; it passes through and is never stored
    default_headers={"x-agent-gate-run-id": f"order-check-{uuid.uuid4()}"},
)

try:
    client.chat.completions.create(model="llama3.2:3b", messages=[{"role": "user", "content": "Reply with OK."}])
except PermissionDeniedError as stop:
    print("stopped by Agent Gate:", stop.body["agent_gate"]["clear_command"])
```

**Python, Anthropic SDK:**

```python
import uuid
import anthropic

client = anthropic.Anthropic(
    base_url="http://127.0.0.1:8787",
    api_key="ollama",  # your real key for Anthropic
    default_headers={"x-agent-gate-run-id": f"order-check-{uuid.uuid4()}"},
)

try:
    client.messages.create(model="llama3.2:3b", max_tokens=10, messages=[{"role": "user", "content": "Reply with OK."}])
except anthropic.PermissionDeniedError as stop:
    print("stopped by Agent Gate:", stop.body["error"]["agent_gate"]["clear_command"])
```

**JavaScript, OpenAI SDK:**

```js
import OpenAI from "openai"
import {randomUUID} from "node:crypto"

const client = new OpenAI({
    baseURL: "http://127.0.0.1:8787/v1",
    apiKey: "ollama",
    defaultHeaders: {"x-agent-gate-run-id": `order-check-${randomUUID()}`}
})

try{
    await client.chat.completions.create({model: "llama3.2:3b", messages: [{role: "user", content: "Reply with OK."}]})
}catch(error){
    if(error instanceof OpenAI.PermissionDeniedError){
        console.log("stopped by Agent Gate:", error.error.agent_gate.clear_command)
    }
}
```

LangGraph and the OpenAI Agents SDK take the same base URL and header; see [examples/](examples/) for complete, runnable agents.

Other ways to label a run, in the order Agent Gate looks for them:

| Label | How | Run key you will see |
| --- | --- | --- |
| Run header | `x-agent-gate-run-id: <id>` | `hdr:…` |
| Baggage entry | `baggage: agent_gate.run_id=<id>` | `bag:…` |
| Client profile | A tool's own header, such as Claude Code's session id | `prof:…` |
| Conversation | Nothing to send. Within one user turn, a call that carries an earlier call's reply is joined to that call's run | `lin:…`, or the earlier call's trace key |
| Trace header | `traceparent`. Clients with OpenTelemetry HTTP tracing send it already | `trace:…` |

A label you set on purpose wins over everything else. Without one, Agent Gate follows the conversation: each call resends the history, so a call that includes an earlier call's reply belongs to the same run. That joins the calls of a tool loop even when the tracer starts a new trace on every call, and a tool loop found this way can be stopped. Everything else on a run found this way (caps, a repeated request) is only warned about, because two unrelated conversations can look the same, for example when responses are replayed from a cache. A new user message starts a new run, so a long chat is not one endless run. A call with no label and no earlier reply to follow (the first call of a task, or the same request sent again) is grouped by its trace or by a guess, and a guess is only ever warned about. When one agent's last 20 calls each started a new run, Agent Gate logs and alerts once, because that usually means its tracer starts a new trace per call.

**If your tool can only change its base URL** (some no-code tools), name it instead: put the name in the address, `http://127.0.0.1:8787/k/<name>/v1`, or send `x-agent-gate-agent: <name>`. Give that name its own limits in the policy file; they stop that client and nobody else.

### 4. See it stop a loop

Send the same request three times in one run. Replace `llama3.2:3b` with a model you have pulled.

```bash
for i in 1 2 3; do curl -s -o /dev/null -w "call $i: HTTP %{http_code}\n" http://127.0.0.1:8787/v1/chat/completions -H "content-type: application/json" -H "x-agent-gate-run-id: demo-run-1" -d '{"model":"llama3.2:3b","messages":[{"role":"user","content":"Reply with OK."}]}'; done
```

```
call 1: HTTP 200
call 2: HTTP 200
call 3: HTTP 403
```

The third call never reaches the model. Its message says why and how to unblock:

```
Agent Gate stopped this run: the same request was sent 3 times in a row by this agent in this run after earlier
copies succeeded, with nothing changed. ... To unblock: agent-gate clear run:hdr:demo-run-1
```

### 5. Unblock a run

From the same folder (so it reads the admin token from `.env.local`):

```bash
agent-gate clear demo-run-1
```

```
cleared=> run:hdr:demo-run-1
```

Clearing lifts the stop but keeps the run's history, so the identical request is refused again at once: it has already been answered twice. A changed request, or a new run id, goes through. Agent Gate keeps its state in memory, so restarting it also clears every stop.

### 6. Look at past traffic

`analyze` runs the same detectors over recorded traffic, with no proxy, and says what a policy would have done:

```bash
agent-gate analyze samples/claude-tool-loop.jsonl --policy samples/policy.yaml
```

Start the proxy with `--record events.jsonl` to record your own (hashes, counts and token figures, never message bodies). It also reads OpenTelemetry OTLP JSON span exports. [samples/](samples/) has five recorded traces to try.

### 7. Find out how a new tool behaves

Stop the proxy from step 2 first: `inspect` listens on the same port.

```bash
agent-gate inspect --upstream ollama --name my-tool
```

Point the tool at it, use it once, then press Ctrl+C. It prints which API shape matched, which labels fired, the header names the tool sends (never their values), whether token usage arrived, and, if the tool sends its own run header, a draft client profile for your policy file.

### Try it in one minute

```bash
agent-gate demo
```

A fake model, a stuck agent and a healthy one run through a real Agent Gate proxy: the stuck agent is refused after 3 calls, the healthy one finishes. No keys, no network. The proxy stays up afterwards so the dashboard below can read it; `--once` exits instead.

### 8. Watch it on a dashboard

With the proxy from step 2 running and Docker installed:

```bash
scripts/install-stack.sh
```

This starts Prometheus, Grafana, an OpenTelemetry Collector, Loki and Tempo in Docker, all on `127.0.0.1` only, with the Agent Gate dashboard and alert rules already loaded. Start the proxy with `--otlp-endpoint http://127.0.0.1:4318` to also get every warning and stop in a log panel (Loki) and every model call as a trace (Tempo). `--no-traces` skips Tempo; `--metrics-only` runs only Prometheus and Grafana. Open http://127.0.0.1:3000/d/agent-gate/agent-gate; viewing needs no login. The dashboard shows calls allowed, warned and refused, the runs closest to each limit, tokens per minute and per call, run and call durations, loops and stops (also as red markers on every graph), spend, and Agent Gate's own faults. Times are UTC.

Alert rules fire in Grafana when a run is stopped, a run or agent passes 80% of a limit, Agent Gate fails open or stops reporting, or calls go unpriced; point Grafana's contact points at Slack, email or a webhook to receive them. `--status` reports each part and whether Prometheus can reach the proxy, `--down` stops it and keeps the data, and `--reset` deletes the data. Running it again is safe. The data, the generated Prometheus config and the Grafana admin password live in `~/.agent-gate/stack`, readable only by you, and the containers run as your user. Grafana's usage reporting, update checks, news feed, plugin downloads, Gravatar images and external snapshots, and Loki's and Tempo's usage reports, are switched off, so the stack makes no calls out. On Linux the containers cannot reach a proxy bound to `127.0.0.1`: start the proxy with `--host 0.0.0.0` and `AGENT_GATE_TOKEN` set, or pass `--target` with an address the containers can reach.

Already running Grafana? `agent-gate dashboard print > agent-gate.json` and import it, pointed at a Prometheus that scrapes `/agent-gate/metrics`. Prometheus should scrape with OpenMetrics and `--enable-feature=created-timestamp-zero-ingestion`, as the bundled stack does, so counts that start between two scrapes are not lost.

To change limits, clear a stopped run, or see the latest warnings and stops with their times, open the limits page the proxy serves at http://127.0.0.1:8787/agent-gate/ui and enter the admin token. It answers only on the machine the proxy runs on, and only under `localhost` or `127.0.0.1`. The dashboard links to it.

## Add it to an existing project

Your agent's logic does not change. Agent Gate runs as its own small process next to your app, and your app sends its model calls through it.

```mermaid
flowchart LR
    A["Your app<br/>(base URL + run id)"] -->|model call| G{"Agent Gate<br/>checks the run"}
    G -->|"within limits:<br/>forwarded unchanged"| M["Model API<br/>OpenAI / Anthropic / Ollama"]
    M -->|reply, streamed back| A
    G -->|"loop or limit hit:<br/>HTTP 403, never sent"| S["Your app catches the error<br/>and ends the run"]
    G -.->|alert| N["Slack or webhook"]
```

What happens to every call:

```mermaid
flowchart TD
    C[Call arrives] --> R{"Which run?<br/>traceparent, baggage,<br/>x-agent-gate-run-id, client profile"}
    R --> D{"Limits and loop<br/>detectors"}
    D -->|ok| F[Forward to the model, record tokens and cost]
    D -->|approaching a limit| W[Forward, and send a warning]
    D -->|limit hit or loop| X["Refuse: 403 in the provider's error format,<br/>run stays blocked until cleared"]
    D -->|Agent Gate itself failed| F
```

The run's key is a guess when no label arrived, and then Agent Gate only warns, never stops.

### Four changes, in this order

**1. Run Agent Gate next to your app,** with your real provider:

```bash
agent-gate proxy --upstream openai --port 8787 --policy policy.yaml --record events.jsonl
```

Your API key stays in your app. It passes through Agent Gate in flight and is never stored.

**2. Make the base URL a setting,** so you can switch Agent Gate on and off without touching code:

```js
import OpenAI from "openai"
import {randomUUID} from "node:crypto"

const createClient = (task)=>{
    return new OpenAI({
        baseURL: process.env.AGENT_GATE_URL || "https://api.openai.com/v1",
        apiKey: process.env.OPENAI_API_KEY,
        defaultHeaders: {"x-agent-gate-run-id": `${task}-${randomUUID()}`}
    })
}
```

With `AGENT_GATE_URL=http://127.0.0.1:8787/v1` in your environment, calls go through Agent Gate; remove it and they go straight to OpenAI. Create one client per task, so each task gets its own run id. LangChain and LangGraph take the same `baseURL` and `defaultHeaders` on the model object.

**3. Handle the stop.** A stop is an ordinary 403 that SDKs do not retry. Catch it where you run the task and end the task cleanly:

```js
try{
    const reply = await client.chat.completions.create({model: "gpt-4o-mini", messages})
}catch(error){
    if(error instanceof OpenAI.PermissionDeniedError && error.error?.agent_gate){
        console.log("run stopped=>", error.error.message)
        return
    }
    throw error
}
```

`error.error.agent_gate` holds the evidence: which detector fired, at which step, and `clear_command`, the command that unblocks the run.

**4. Watch first, then stop.** Start in shadow mode, where every stop becomes a warning:

```bash
agent-gate proxy --upstream openai --port 8787 --record events.jsonl --shadow
```

Let real traffic run for a few days, then check what would have been stopped:

```bash
agent-gate analyze events.jsonl
```

When the result looks right, turn loop stopping on in `policy.yaml` and restart without `--shadow`:

```yaml
actions:
  exact_loop: {triggered: stop}
```

If one of your agents polls on purpose (the same check, the same "pending" answer), list that tool under `exact_loop.ignore_tools` first; otherwise the poll looks exactly like a loop.

### Before you rely on it

- **One instance, memory only.** Counters and stops live in the process. A restart forgets them, and several copies do not share counts, so run one per environment.
- **It stops the next call, not the one in progress.** A single very long call finishes; the call after it is refused.
- **If Agent Gate breaks, your calls still go through.** It fails open on its own errors, raises an alert and counts the event. It does not fail open when it is down: if the process is not running, your app cannot reach the model through it, so run it the way you run your app (a service, a container, a process manager).
- **Without a run id, it never stops.** It falls back to guessing runs and only warns.

## Who it works with

Generated from [audiences/index.yaml](audiences/index.yaml) by `npm run audiences`. `tried` means run end to end with recorded traffic; `untried` means set up from documentation or a single recording.

<!-- audiences:start -->
| Client | Provider | Run label | Status | Guide |
| --- | --- | --- | --- | --- |
| OpenAI SDK, LangChain and other OpenAI chat clients | ollama | traceparent, x-agent-gate-run-id or baggage | tried | [guide](audiences/openai-compatible.md) |
| Anthropic SDK, Claude Agent SDK | anthropic | traceparent, x-agent-gate-run-id or baggage | tried | [guide](audiences/anthropic-sdk.md) |
| Claude Code on an API key | anthropic | x-claude-code-session-id, through the claude-code profile | untried | [guide](audiences/claude-code.md) |
| LangGraph JS (examples/langgraph-loop.mjs) | ollama | x-agent-gate-run-id | tried | [guide](examples/README.md) |
| OpenAI Agents SDK for JS, on chat completions (examples/openai-agents-loop.mjs) | ollama | x-agent-gate-run-id | tried | [guide](examples/README.md) |
| n8n OpenAI credential | openai | none | untried | [guide](audiences/n8n.md) |
| any OpenAI chat client | xai | traceparent, x-agent-gate-run-id or baggage | untried | [guide](audiences/grok.md) |
| Cursor | none | none | not possible | its model calls go through Cursor's own servers, so a local proxy never sees them |
<!-- audiences:end -->

## Configuration

### Policy file

Every key is optional. These are the defaults:

```yaml
caps:
  approaching_ratio: 0.8
  run:     {model_calls: 200, wall_clock_s: 1800, spend_usd: 50, tool_calls: 5000, total_tokens: 20000000}
  call:    {}
  session: {window_s: 3600, model_calls: 3000, spend_usd: 100}
  agent:   {window_s: 86400, spend_usd: 500}
exact_loop:
  request_repeats: 3
  tool_consecutive: 3
  ignore_tools: []
actions:
  budget_overrun: {approaching: warn, triggered: stop}
  exact_loop:     {approaching: observe, triggered: warn}
shadow: false
agents:
  my-n8n-client:
    caps:
      agent: {window_s: 3600, model_calls: 200}
  long-research-agent:
    caps:
      run: {model_calls: 1000, wall_clock_s: 7200, total_tokens: 10000000, idle_timeout_s: 600}
      call: {max_input_tokens: 150000, max_output_tokens: 16000, max_duration_s: 300}
```

Limits that are off unless you set them:

| Limit | Where | What it does |
| --- | --- | --- |
| `idle_timeout_s` | `caps.run` | A run that has been quiet this long starts over when its id is used again. Quiet means no call started or finished, so a loop that sleeps longer than this escapes the run caps |
| `max_input_tokens` | `caps.call` | Warns about a call whose input is larger. Counted before the call from the request's text (about four characters a token, inline images left out), so it is an estimate and only ever warns; it undercounts Chinese, Japanese and Hindi text |
| `max_output_tokens` | `caps.call` | Refuses a call that asks for more output (`max_tokens` or `max_completion_tokens`) |
| `max_duration_s` | `caps.call` | Cuts off a call that runs longer. If no reply has started, the client gets the usual refusal; if a streamed reply has started, the connection is closed and the client sees a cut-off stream. This is the one case where Agent Gate changes a reply in flight, which is why it is off by default |

The run token cap also counts calls still in flight, from their estimated input, and calls whose response reported no usage, from theirs. When only those estimates push a run past the cap you get a warning before the overshoot; the stop comes once reported usage crosses it.

Token caps (`total_tokens`, `input_tokens`, `output_tokens`) can be set per run, per session window and per agent window. They count the provider's reported usage and need no price table. Input read from the provider's cache is not counted, because it is billed at a fraction of the price; a long coding run that resends its context on every call would otherwise hit the cap early. Token caps can only count calls whose response reports usage: an OpenAI-style stream reports it only when the client sends `stream_options: {"include_usage": true}`. Agent Gate never adds that option to your request. When a response reports no usage, its estimated input is counted instead (which can only warn), the proxy logs once per model, and alerts include `run_calls_without_usage`. The Claude Code profile raises the run caps to a session's size (24 hours, 10,000 calls, 200,000,000 tokens).

### Client profiles and providers

The policy file can add tools and providers next to the shipped ones in [audiences/](audiences/):

```yaml
clients:
  my-tool:
    labels:
      - {gives: run, from: header, name: x-my-tool-run-id}
      - {gives: agent, from: value, value: my-tool}
providers:
  groq:
    url: https://api.groq.com/openai
    shapes: [openai-chat]
```

A profile applies only to calls that carry one of its headers. The run header and a baggage run id win over a profile; a profile wins over `traceparent`.

### Changing limits while it runs

Edit the policy file and save it: the proxy reloads it within a second, and keeps the old policy if the new one is not valid (`kill -HUP <pid>` also reloads). Or change a limit from the command line, with the admin token set:

```bash
agent-gate limits show
agent-gate limits set --total-tokens 2000000 --wall-clock 30m
agent-gate limits set --scope call --agent my-n8n-client --max-duration 5m
agent-gate limits set --loops stop
agent-gate limits set --idle-timeout off
```

`limits set` lasts until the proxy stops, and a file reload keeps it; put lasting changes in the policy file. Run labels, client profiles and providers need a restart. The same changes go through `GET` and `PUT /agent-gate/limits`, and every change is written to the `--record` log.

### Spend caps

Spend caps need prices, and a price table ships with Agent Gate (a trimmed copy of LiteLLM's, see [prices/](prices/)). `agent-gate prices update` downloads the current one into `~/.agent-gate/prices.json`, which is then used instead; `--prices <file>` picks any other. `agent-gate prices show <model>` says what a model costs. Cached input is priced at the cache-read rate and Anthropic cache writes at the cache-write rate.

A model missing from the table is priced at the most expensive rate of the major providers (OpenAI, Anthropic, Google, xAI, Mistral, DeepSeek), so a spend cap is never silently off; the proxy logs it once per model, and a cap crossed with such a guessed price only warns. When the upstream runs on your own machine or network (localhost, a private address, or a name with no dots such as a Docker service), missing models count as $0 instead. `--unknown-models highest` or `zero` overrides that.

### Environment

The CLI reads `.env` and then `.env.local` from the folder it runs in. `.env` is committed and holds no secrets; `.env.local` is git-ignored and is where real values go. A variable already set in your shell wins over both.

| Variable | What it does |
| --- | --- |
| `AGENT_GATE_TOKEN` | When set, every call through the proxy must carry `x-agent-gate-token`. Set it whenever the proxy listens beyond your own machine |
| `AGENT_GATE_ADMIN_TOKEN` | Turns on `/agent-gate/denied`, `/agent-gate/clear`, `/agent-gate/limits` and `/agent-gate/events`, is what `agent-gate clear` and `agent-gate limits` send, and is what you type into the limits page |
| `AGENT_GATE_HOME` | Where `agent-gate prices update` keeps the price table and `scripts/install-stack.sh` keeps the Grafana admin password. Default `~/.agent-gate` |
| `AGENT_GATE_GRAFANA_PORT`, `AGENT_GATE_PROMETHEUS_PORT`, `AGENT_GATE_TARGET` | Ports for the monitoring stack (3000, 9090) and where Prometheus finds the proxy (`host.docker.internal:8787`) |
| `AGENT_GATE_SLACK_WEBHOOK_URL` | Slack incoming webhook for warnings and stops |
| `AGENT_GATE_WEBHOOK_URL` | Generic webhook that receives each alert as JSON |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Used only by the test bed and fixture recorder in this repository. The proxy never needs them |

### OpenTelemetry

`--otlp-endpoint <url>`, or `--otlp` to use `OTEL_EXPORTER_OTLP_ENDPOINT`, sends OTLP/HTTP JSON to any collector or backend. An `OTEL_EXPORTER_OTLP_ENDPOINT` already set in your shell does nothing by itself, so Agent Gate never starts sending because of a setting meant for something else. It sends one client span per model call (`chat <model>`, a child of the caller's `traceparent`, with the GenAI token attributes and the run key), one log event per warning, stop, clear, limit change, cut-off and fail-open (`agent_gate.loop.detected`, `agent_gate.limit.approaching`, `agent_gate.limit.exceeded`, `agent_gate.run.stopped`, `agent_gate.run.cleared`, `agent_gate.limits.changed`, `agent_gate.call.cut_off`, `agent_gate.fail_open`), and, with `--otlp-metrics`, the metrics every 15 seconds. Spans carry the run key, agent name and token counts; a run key taken from the provider's user field is hashed first. `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` work as usual, and `OTEL_TRACES_EXPORTER=none` or `OTEL_LOGS_EXPORTER=none` turns one signal off. Export runs in the background with a bounded queue: if the collector is down, records are dropped and counted, and no model call waits for it. Nothing is sent unless you set an endpoint.

`agent-gate export events.jsonl --endpoint http://127.0.0.1:4318` sends an existing `--record` log the same way, for backfills or setups without a live collector; `--since 6h` limits it, `--dry-run` only counts. `scripts/export-logs.sh` wraps it for cron.

### What a stricter policy would have saved

Record in shadow mode, then replay the log under the policy you are considering:

```bash
agent-gate proxy --upstream openai --record events.jsonl --shadow
agent-gate analyze events.jsonl --policy stricter.yaml
```

The report says which runs the policy would have stopped and at which call, and the calls, tokens and dollars that came after that point.

### Health and metrics

`GET /agent-gate/health` returns how many calls were judged, passed through, refused and forwarded unjudged after Agent Gate's own faults.

`GET /agent-gate/metrics` serves Prometheus metrics, with token and duration metrics under the OpenTelemetry GenAI names (`gen_ai_client_token_usage`, `gen_ai_client_operation_duration_seconds`) and Agent Gate's own under `agent_gate_*`: calls by decision, verdicts, loops, spend, limits, how close live runs are to them, and faults. Labels are agent, model, provider, detector and limit names; run ids, prompts and keys never appear. When `AGENT_GATE_TOKEN` is set it asks for that token too (`x-agent-gate-token` or `Authorization: Bearer`), and `scripts/install-stack.sh` passes it to Prometheus if it is set when the script runs. Every line in the `--record` log carries the time as RFC 3339 UTC (`time`) next to the millisecond `ts`.

## More detectors

Besides the caps and the exact loop, these detectors run on every call. Each warns by default; promote one to `stop` per agent once its warnings look right on your traffic (`actions: {stall: {triggered: stop}}`).

| Detector | Catches | Default | Measured on |
| --- | --- | --- | --- |
| `cycle_loop` | A sequence of tools repeating with the same arguments and no new result, such as search, summarise, search, summarise | 3 rounds of a 2 to 4 step sequence; silent while any call asks for something new or brings back something new | The benchmark below |
| `stall` | Different calls that keep coming back empty (`[]`, "no results", a JSON object whose lists are all empty) | 3 in a row; short acknowledgements such as "ok" or "done" never count | The benchmark below |
| `error_cascade` | The same tool failing the same way again and again with repeated arguments, and the model API failing on every retry | 4 failures of one tool in a row with no success in between; 10 failed model calls in a row | The benchmark below |
| `context_bloat` | A context that keeps growing past a ceiling you set | Off until you set `context_bloat.max_input_tokens`; judged on the previous response, so one call late | The benchmark below |
| `cost_velocity` | Steps that suddenly cost far more than this agent's usual steps | Off until `agent-gate baseline` (or you) sets a step budget; 3 expensive steps in a row | Unit tests |
| `ping_pong` | Two agents handing the same work back and forth | Off unless `ping_pong.enabled: true`, because agents taking turns (a supervisor and a worker, parallel sub-agents) is usually the design; then 6 handoffs in a row between one pair within 10 minutes, in one run (`scope: session` to look across a session) | Unit tests |

A tool result counts as a failure when Anthropic marks it `is_error`, when it is JSON with a non-empty `error` field or `"ok": false`, or when its text starts like an error ("Error:", "ValueError: …", "Traceback (most recent call last)"). A verdict built on an estimate or a guess (estimated tokens, a fallback price, a missing tool result, an agent known only by its system prompt) only ever warns, whatever the policy says.

## Judges: loops that change their words, false "done", drifting off task

Three detectors read the content of a call, so they are off until you turn them on:

```yaml
judges:
  enabled: true
  endpoint: http://127.0.0.1:11434/v1   # any OpenAI-compatible API; Ollama by default
  model: llama3.1:8b
  embedding_model: nomic-embed-text
  goal_drift: {enabled: true}
  false_done: {enabled: true, required_tools: {coder: [run_tests], "*": []}}
```

| Judge | Catches | How |
| --- | --- | --- |
| `semantic_loop` | The same search or action in different words, with nothing new coming back | Embeds the last three tool calls with their results; all three at least 0.85 similar. Left alone: the same tool where only a number changes (pages, offsets, polling counters), and different inputs that all get the same reply (batch work) |
| `goal_drift` | Work that has nothing to do with the task | Asks the judge model to score the last steps against the user's request, every third call; below 0.3 twice in a row |
| `false_done` | "All done, tests pass" from an agent that never ran the tests | When the final answer comes with no tool calls and a tool you list in `required_tools` was never called anywhere in the conversation, asks the judge model whether the answer claims success |

Judges run in a bounded queue after a call has been allowed, so they never slow a call down: even reading the request for them happens in the queue. The content they read is held in memory only while it is judged, and neither it nor anything the judge model writes back goes into the record, the logs, alerts or telemetry; a verdict says only which judge fired and its score. A judge is a model, so its verdicts only ever warn, whatever the policy says. An endpoint off your machine and private network (a private IP address, `localhost`, a name with no dots, or `.local`/`.internal`) is refused unless you also set `judges.allow_off_box: true`, because judges read prompts and tool results. `agent_gate_judge_jobs` counts jobs judged, dropped when the queue is full, and failed. Measured on a private synthetic split of 70 cases (`testbed/judges/split.mjs`, llama3.1:8b and nomic-embed-text): all three judges caught every case with no false alarms at the defaults. Before the iteration rules above, the semantic loop at 0.8 flagged 5 of 15 honest sequences, all an agent reading consecutive pages. The split is small and synthetic, written by the same people who wrote the judges, and the rules were tuned on it, so treat these numbers as a sanity check, not a promise.

## Watching agents through their traces (span mode)

Some agents cannot be pointed at a proxy (a hosted model behind a private gateway, Bedrock, Vertex). If they emit OpenTelemetry spans, Agent Gate can judge those instead:

```bash
agent-gate sidecar --port 4320 --policy policy.yaml --cancel-url http://my-harness/cancel
```

Send it a copy of your spans as OTLP/HTTP JSON. With an OpenTelemetry Collector, add a second exporter:

```yaml
exporters:
  otlphttp/agent-gate:
    endpoint: http://127.0.0.1:4320
    encoding: json
```

It reads the OpenTelemetry GenAI conventions, OpenInference and Traceloop (OpenLLMetry), and was tested on recorded spans from LangChain/LangGraph (both instrumentations), the OpenAI Agents SDK, Strands and Pydantic AI. Spans arrive after each call ends, so span mode is a step or two behind the proxy, and it can only stop a run if your harness has a cancel endpoint: on a stop it POSTs `{run_key, trace_id, agent, detector, signal, reason, evidence, stop_id}` to `--cancel-url` (with `AGENT_GATE_CANCEL_TOKEN` as a bearer token, and `cancel.agents` in the policy for per-agent endpoints), and if that fails it raises a critical alert instead of retrying forever. Without a cancel endpoint span mode only warns. Loop and stall checks need the instrumentation's content capture on; without it they warn only.

`agent-gate proxy --spans-port 4320` runs both in one process with one state, so a run stopped from its spans is also refused at the proxy. `agent-gate doctor spans.json` tells you which detectors your spans can feed and what to turn on for the rest, and `agent-gate fetch --from tempo|jaeger|phoenix|langfuse|langsmith --url … --since 24h --out spans.jsonl` pulls existing traces into a file for `analyze`, `doctor`, `baseline` or `bench`.

## Alerts and channels

Without a `notify` block, alerts go to `AGENT_GATE_SLACK_WEBHOOK_URL` and `AGENT_GATE_WEBHOOK_URL`. With one, you choose channels, routing and noise control. Secrets are named by environment variable, never written in the policy:

```yaml
notify:
  channels:
    - {name: oncall, type: slack, url_env: SLACK_WEBHOOK_URL, min_severity: warning}
    - {name: phone, type: telegram, token_env: TELEGRAM_BOT_TOKEN, chat_id: "123456", min_severity: critical, interactive: true,
       quiet_hours: {start: "22:00", end: "07:00", tz: "Asia/Kolkata", allow: critical}}
    - {name: team-mail, type: email, from: gate@example.com, to: [ops@example.com],
       smtp: {host: smtp.example.com, port: 587, user_env: SMTP_USER, password_env: SMTP_PASSWORD}}
  group: {window_s: 60, min_alerts: 3}
  digest: {channels: [team-mail], at: "09:00", tz: "Asia/Kolkata"}
  escalate: {after_s: 900, order: [oncall, phone]}
```

Channel types: `slack` (incoming webhook), `slack_app` (bot token, with Clear and Acknowledge buttons over Socket Mode when `interactive: true` and `app_token_env` is set), `webhook`, `discord`, `teams` (workflow webhook, Adaptive Card), `telegram` (with buttons when `interactive: true`, obeyed only from `chat_id`), `email` (SMTP; it refuses to send a password without STARTTLS), `resend`, `whatsapp` (Meta Cloud API, needs an approved template) and `sms` (Twilio). Ten runs stopped by the same loop within the group window become one alert and one follow-up, not ten. The digest is one message a day: stops and warnings by detector and the top three fixes. A critical alert that nobody acknowledges within `after_s` goes to the next channel in `escalate.order`; acknowledge it with its button, `agent-gate ack <id>` or `POST /agent-gate/ack`. The Clear button works only for people listed in the channel's `allowed_users` (Slack user ids, Telegram user ids) and only for a stop Agent Gate actually alerted about; anyone in the chat can acknowledge.

## Learn limits from your own traffic

```bash
agent-gate baseline events.jsonl --policy policy.yaml > proposed.yaml
```

For each agent with at least 20 clean runs it proposes run caps (calls, time, tokens) at the 95th percentile times 1.5, and a `cost_velocity` step budget. Runs with a triggered verdict are left out, so a loop cannot teach a looser cap, and the file says what each value was learned from. Review it before you use it.

## Inside a LiteLLM gateway

Already behind the LiteLLM proxy? Run Agent Gate beside it and register the hook in [integrations/litellm/](integrations/litellm/): LiteLLM asks `POST /agent-gate/v1/check` before each call and reports usage to `/agent-gate/v1/report` after it. A stop becomes HTTP 403; if Agent Gate is down, calls go ahead.

## Benchmark

`agent-gate bench <dataset>` replays labelled runs and prints, per detector, precision, recall, calls and tokens from the first bad step to the verdict, and false positives on honest runs; `--html report.html` writes a one-page report. `testbed/dataset/collect.mjs` records a dataset from real tool-calling agents on local models through the proxy in shadow mode, and `testbed/dataset/build.mjs` labels it and re-keys every hash with a secret key. On the first local dataset (89 runs on llama3.1:8b and llama3.2:3b): the exact loop caught 5 of 5 runaways two calls after the first bad step, and also fired on 10 runs where the agent retried a failing tool four times and then gave up on its own one call later; context bloat caught 1 of 6, because it judges one call late and five runs crossed the ceiling on their last call; the models gave up rather than looping on the cycle and stall scenarios, so those two detectors were measured only for false positives (none). The dataset is not published yet.

## What it does not do yet

- **No OpenAI Responses API.** Calls to `/v1/responses` pass through unjudged. Point the OpenAI Agents SDK at chat completions (see [examples/](examples/)).
- **Some runs need a label to be stopped.** Tool loops are followed through the conversation and can be stopped without a label, but the caps of an unlabelled run, and the same request sent again and again with no label, are only warned about. With loop stopping on, the same request sent three times in a row by one agent is stopped, and so is a poll that gets the same answer three times; list polling tools in `ignore_tools`. Duplicate inputs spread through a batch are not stopped.
- **Exact repeats only.** Loops where something small changes every time (a timestamp in the prompt, a counter, a growing list) are not caught by the loop detectors yet; the budget caps still apply.
- **One process, state in memory.** A restart forgets counters, stops and limits changed with `agent-gate limits`. Proxy and span mode share state only inside one process (`--spans-port`). Run one per team or environment.
- **Span mode reads OTLP/HTTP JSON only.** Protobuf is refused with a hint; put an OpenTelemetry Collector with `encoding: json` in between.
- **One provider per proxy.** Agent Gate is not a gateway; run one per provider.
- **Not a security boundary.** Run ids and agent names are chosen by the client. See [SECURITY.md](SECURITY.md).

## Status and roadmap

**Preview, work in progress.** Built and tested now: the proxy for OpenAI chat completions and Anthropic Messages, call, time, token and spend caps (per run, per call, per session and per agent), runs followed through the conversation when they have no label, exact-loop detection (warns by default; one policy line turns stopping on), `--shadow` to watch before stopping anything, a bundled price table, limits changed without a restart, `analyze`, `inspect`, Slack and webhook alerts.

Also built: Prometheus metrics, OpenTelemetry export of traces, events and metrics, a Grafana dashboard with Loki and Tempo and alert rules, a limits page in the proxy, a one-command monitoring stack, `agent-gate demo`, `agent-gate export` and a savings report; cycle, stall, error-cascade, context-bloat, cost-velocity and ping-pong detectors with a benchmark (`bench`); span mode with a cancel contract, `doctor`, `baseline` and `fetch` from Tempo, Jaeger, Phoenix, Langfuse and LangSmith; alert channels for Slack (with buttons), Discord, Teams, Telegram (with buttons), email, WhatsApp and SMS with routing, quiet hours, grouping, a digest and escalation; and a LiteLLM hook. Also built: judge detectors (semantic loop, goal drift, false done) on a local or opt-in model. Next: near-repeat loop detection without a model (timestamps and counters in tool results), the OpenAI Responses API, publishing the benchmark dataset, and the npm release.

## What has been tested

| What | How |
| --- | --- |
| OpenAI chat completions | Recorded Ollama traffic; `npm run e2e`: a LangGraph JS agent and an OpenAI Agents SDK agent stopped after 3 calls, and both finish when their tool reports progress |
| Anthropic Messages | Recorded Anthropic API traffic (plain, streamed, gzipped, tool loops, errors, trace headers); a live tool agent on Claude Haiku 5.5 stopped after 3 calls while a polling agent ran to its answer; the Anthropic SDK reads a stop as final |
| Python and JavaScript snippets above | Run against Ollama through the proxy |
| Install | A fresh clone taken through this README by someone who had not seen the project: 19 seconds from `npm install` to the first refused loop, with packages already cached |
| Load | 500 concurrent streamed calls, twice: all byte-exact, no fail-open, about 5 to 25 ms added at the median |
| Span mode | `npm run gate:spans`: a Pydantic AI worker on Ollama, its spans through an OpenTelemetry Collector to the sidecar, stopped through its own `/cancel` endpoint; recorded loops from LangGraph, Strands, Pydantic AI and the OpenAI Agents SDK stopped in tests |
| LiteLLM hook | `npm run gate:litellm`: real `litellm.acompletion` calls on Ollama, the third identical one refused with 403 |
| Monitoring stack | Run on macOS: dashboard, Loki events, Tempo traces and alert rules checked against live traffic |
| Judges | A private synthetic split of 70 cases on llama3.1:8b and nomic-embed-text through Ollama (all caught, no false alarms at the defaults, after tuning on that split); a live run through the proxy raised false done as a warning with nothing written to the record |

Not tested yet: hosted OpenAI traffic, real Slack, Telegram, Teams, Discord, email, WhatsApp and SMS delivery (each channel is tested against a local fake), the Langfuse, LangSmith, Jaeger and Phoenix readers against the real services, a LiteLLM proxy server, a full Claude Code session, the monitoring stack on Linux, and n8n itself.

## How this repository is built

The code is written by Claude Code, under rules anyone can read: [CLAUDE.md](CLAUDE.md) (the invariants no change may break, the workflow and the code style), [.claude/skills/](.claude/skills/) and [.claude/agents/](.claude/agents/). Every change to the request path is checked by a fresh-context reviewer, and the end-to-end checks run real looping agents through the proxy.

## Development

```bash
npm install
npm run typecheck
npm test
npm run check:secrets
npm run build
npm run e2e           # example agents on local Ollama; needs npm install --prefix examples
npm run e2e:claude    # needs ANTHROPIC_API_KEY in .env.local; about ten small Haiku calls
npm run load          # concurrent streams against a local stub
npm run audiences     # regenerate the table above from audiences/index.yaml
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Licence

MIT
