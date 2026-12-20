# Sample traces

Recorded traffic to try `agent-gate analyze` on with no data of your own. The event logs hold hashes, counts and token figures only, no message bodies.

| File | What it is | What `analyze` finds |
| --- | --- | --- |
| `claude-tool-loop.jsonl` | A tool agent on Claude Haiku 5.5 that keeps calling `check_order_status` and keeps getting `pending`. Recorded through the proxy by `npm run e2e:claude` | An exact loop at call 4; the proxy refused that call |
| `draft-loop-stopped.jsonl` | A draft step that sends the same request again and again, on Ollama, recorded through the proxy with `samples/policy.yaml` (four chat turns, then the loop) | The repeated request, refused at call 3 |
| `draft-loop-unstopped.jsonl` | The same draft loop with no Agent Gate, from the test bed recorder's log: two runs of 13 identical calls, four chat turns and an embeddings call | Both loops at call 3, and 12 wasted calls in each |
| `ok-polling.jsonl` | A Claude agent polling a build job whose progress changes until it is done | Nothing: calls that bring back new results are progress |
| `ok-retry.jsonl` | The Anthropic SDK retrying the same request after two server errors, then succeeding. Made by `testbed/sample-ok-retry.mjs` against a stub that fails twice | Nothing: a retry after a failure is not a repeat |
| `policy.yaml` | A policy that promotes the loop detector from `observe` to `stop` | |

```bash
agent-gate analyze samples/claude-tool-loop.jsonl
agent-gate analyze samples/draft-loop-unstopped.jsonl --json
```

`test/samples.test.ts` checks these findings, so the samples stay true as the detectors change.
