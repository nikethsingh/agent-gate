# Agent Gate

An open-source, out-of-process safety layer for AI agents. Phase 1 is a thin proxy in front of the model API that stops a runaway run (a blown cap, a loop without progress) before its next model call, and explains every stop. TypeScript on Node, MIT.

**Status: Phase 1 built, version 0.1.0, public on GitHub (nikethsingh/agent-gate), not on npm. Phase 1.5 (real limits) started Dec 21: explicit run labels outrank `traceparent`, the exact loop warns by default (stop is a policy line), `--shadow` turns every stop into a warning, token caps, lower default run caps, and the regression suite in `test/core/scenarios.test.ts`, whose `it.fails` cases are the known gaps. Later the same day: unlabelled runs followed through the conversation (`lin:` keys), the repeated-request signal limited to consecutive copies from one agent, a bundled price table with `agent-gate prices`, per-call caps (`caps.call`), `idle_timeout_s`, and limits changed without a restart (`agent-gate limits`, `/agent-gate/limits`, policy reload). Phase 1.5 is done; the npm release waits until every phase is complete, at the maintainer's request. Phase 1.6 (Dec 21): `/agent-gate/metrics`, OTLP export (`src/telemetry`), the Grafana dashboard and alert rules in `observability/`, the limits page at `/agent-gate/ui`, `scripts/install-stack.sh` (Prometheus, Grafana, Collector, Loki, Tempo), `agent-gate demo`, `agent-gate export` and savings in `analyze`. Phases 2 and 3 (Dec 21): the pattern detectors, `bench` and the dataset scripts in `testbed/dataset/` (the dataset itself stays in git-ignored `bench-data/` until the maintainer publishes it), span mode (`src/spans`, `src/sidecar`, `agent-gate sidecar`), `doctor`, `baseline`, `fetch`, the notification router and channels, and the LiteLLM hook in `integrations/litellm`. Phase 4 (Dec 21): judge detectors in `src/judges` (off by default, content in memory only, warn only, off-box endpoints need `judges.allow_off_box`). Every roadmap phase is built; publishing the dataset and the post and the npm release wait for the maintainer.** The decision core, the proxy with two adapters (OpenAI chat completions and Anthropic Messages), client profiles, `/k/<name>` agent names, named providers, `inspect`, `analyze`, the notifiers, sample traces, LangGraph JS and OpenAI Agents SDK examples, the README quickstart and an npm build exist. `npm run e2e` passes (example agents on Ollama); `npm run e2e:claude` passed against the Anthropic API until the account ran out of credit. Not done: a full Claude Code session through the proxy, a stranger installing from the README, and publishing (the npm name `agent-watchdog` is taken; `agent-gate` was free on Dec 21).

## Source of truth

- `docs/plan.md` is the design. Its "Decisions and alternatives considered" table is the single home of every decision, and its Roadmap says what each phase delivers and what gate ends it. Read both before starting work.
- A change that contradicts a decision row is a design change, not an implementation detail. Stop, say so, and update the plan, with a line in its change record, before writing the code.
- `docs/review/` holds the review reports and the live test-bed findings. They explain why the plan says what it says. They are history, not instructions.

## Who reads your work

Claude writes the code here, and the maintainer has to be able to vouch for it without reading every line. So:

- End every change to the request path with a plain-English walkthrough: what a request now does, step by step, and what happens when Agent Gate itself fails.
- Explain backend and networking concepts from first principles when they come up, briefly.
- Say plainly what you did not test.

## Invariants

A change that breaks one of these is wrong, whatever else it fixes.

1. **Fail open on our own fault.** If the decision core, its state or a detector throws, the proxy forwards the call unjudged, raises an alert and counts the event. It never refuses a call because of its own failure. Judging is synchronous and cannot be cut short, so it is kept bounded (body limit, capped state), and a decision slower than 50 ms is counted and alerted.
2. **Degraded verdicts never stop.** A verdict whose detector lacked a field (including a token count that is only an estimate, or spend priced at the fallback rate for a model missing from the price table), or a run-scoped verdict whose run key is a guess (the prefix hash, the provider's user field, or a key found by following the conversation), is capped at `warn`. The one exception, decided Dec 21, is a tool loop on a conversation-linked key: its evidence is all inside the one request, so the key decides only which later calls are refused. An agent-scoped cap stops only an agent named by a header, the address (`/k/<name>`), baggage, a client profile or the policy file.
3. **Keys never persist.** Provider API keys and authorization headers are forwarded in flight only. They are never logged, never written to disk, never kept after the request, and never placed in fixtures, alerts or exported spans.
4. **Bodies stay out of storage.** At rest Agent Gate keeps hashes, counts and token figures, not message bodies. Content capture is opt-in.
5. **Passthrough is exact.** An allowed request and its response, streamed chunks included, reach the other side unchanged and in order. The proxy reads bodies. It writes one only when it refuses a call. The one change to a request is removing a `/k/<name>` prefix from its path. The one exception, decided Dec 21 and off by default, is the per-call time limit `caps.call.max_duration_s`: past it the upstream call is aborted, and a streamed reply that has started is cut off.
6. **A stop is terminal.** A refusal is an error in the provider's native error format that the client will not retry, carrying the verdict. The run key stays denied until an operator clears it or the window expires.
7. **Trace headers pass through.** `traceparent` and `baggage` are forwarded unchanged. They are how runs and sessions are identified.
8. **Nothing phones home.** No component sends telemetry, prompts or tool content off the box without an explicit opt-in.

## Out of scope unless the plan changes

`nudge` and a graceful "stop and summarise" reply (decided Dec 21: a stop stays a terminal error), `pause`, an in-process framework hook, Redis or any shared store, a Collector processor, multi-tenancy, usage telemetry, and a second detector implementation in another language. If a task seems to need one of these, raise it instead of building it.

## Layout

Folders under `src/` are planned. Create them as Phase 1 needs them.

| Path | What lives there |
| --- | --- |
| `src/core` | Event schema, detectors, policy: the decision core. No network or disk I/O |
| `src/proxy` | The thin proxy, the `Dialect` contract and the adapters listed in `dialects/index.ts` |
| `src/cli` | The `proxy`, `inspect`, `analyze`, `clear`, `limits` and `prices` commands, and loading of `audiences/`, prices and `.env` files |
| `prices/` | The bundled, trimmed LiteLLM price table and its licence notice; `scripts/bundle-prices.ts` rebuilds it |
| `audiences/` | Data: client profiles, providers, the audience index and one guide per audience |
| `examples/` | Example agents (LangGraph JS, OpenAI Agents SDK) with their own `package.json` |
| `src/notify` | Slack incoming webhook and generic webhook |
| `src/telemetry` | The OTLP/HTTP JSON exporter: spans, log events and metrics, off unless an endpoint is set |
| `src/spans` | Reading OpenTelemetry spans (GenAI, OpenInference, Traceloop) into the decision core's events; shared by `analyze` and span mode |
| `src/sidecar` | Span mode: the OTLP/HTTP JSON receiver and the cancel contract |
| `src/judges` | Judge detectors: the content view, the model client, semantic loop, goal drift, false done and the background worker |
| `integrations/` | Integrations that run inside other tools, such as the LiteLLM hook |
| `test/` | Unit tests, driven by recorded fixtures |
| `fixtures/` | Recorded real request and response pairs, by dialect, each with an `expect.json` checked by `test/fixtures.test.ts` |
| `samples/` | Sample traces and a policy for `analyze` and the quickstart |
| `testbed/` | The gates (`e2e`, `gate:spans`, `gate:litellm`), the recorders, fixture drivers, the dataset scripts, the framework span recorder (`testbed/frameworks`, with a git-ignored virtualenv) and the load test |
| `observability/` | The Grafana dashboard (generated by `scripts/build-dashboard.ts`, never edited by hand) and the Docker stack that `scripts/install-stack.sh` runs |
| `scripts/` | Repository tooling: the secret scanner, the price and dashboard builders, the monitoring stack installer |
| `docs/` | `plan.md` and `review/`. Local only: git-ignored at the maintainer's request, so committed files must not link into it |

The maintainer's private test bed (their own multi-agent app, its recordings and its gate) lives outside this repository. Never commit traffic, names or config from it, and never record from it into `fixtures/`.

## Commands

```bash
npm run typecheck
npm test
npm run check:secrets
npm run build
npm run e2e
npm run e2e:claude
```

`npm run e2e` needs Ollama with `llama3.1:8b` and `npm install --prefix examples`. `npm run e2e:claude` and `npm run record:anthropic` read `ANTHROPIC_API_KEY` from `.env.local`, which is git-ignored; never put a key in `.env` or anywhere else that is committed.

## How work is done here

- **Tests first, from recorded fixtures.** Never write a provider's wire format from memory. Record real traffic with the `record-fixture` skill and test against what was recorded.
- **A phase is done when its gate passes,** not when the code looks finished. The gate runs real traffic and is the one judge here that is not Claude.
- **Skills** cover the jobs that repeat: `record-fixture`, `add-detector`, `add-dialect`, `add-audience`.
- **Reviewers.** After any change under `src/proxy` or `src/core`, run the `request-path-reviewer` agent. After adding or changing a detector, run the `detector-reviewer` agent. Give them the task and the files or diff, not your reasoning, so their review is not anchored on yours. Also run `/code-review` on the change. Fix each finding or answer it in your summary.
- **Design review.** Before a phase starts, run `/egm:egm-review` on `docs/plan.md`.
- **Hooks** in `.claude/settings.json`: a write containing a credential-shaped string is refused; an edited `.ts` file is type-checked and its related tests run; at the end of a turn the type check, the full test suite and the secret scan run, and a failure must be fixed before finishing. Prefer the Edit and Write tools for source files so the per-edit hook runs.
- **Dependencies** need a reason in the plan's implementation section. Phase 1 libraries: `fastify`, `zod`, `undici`, `commander`, `yaml`, `vitest`; for tests only, `openai` and `@anthropic-ai/sdk`.

## Code style

Write code the way the maintainer writes it, so they can read it as their own:

- no comments
- double quotes and 4-space indent
- no spaces in `if(x){`, `for(...){`, `try{ }catch(error){`, `()=>{` and `import {a, b} from "x"`, or inside object braces such as `{port: 3001}`
- Fastify handlers as `async (req, reply)=>{`, and errors as `reply.code(502); return {...}`
- a `start()` function instead of top-level await: `const start = async ()=>{ try{ ... }catch(error){ ...; process.exit(1) } }; start();`
- `catch(error)` naming, and logs such as `console.log("data=>", data)`

TypeScript strict mode, ESM, Node 22 or later.

## Git

Do not commit or push unless the maintainer asks.
