# n8n

## What to set

1. Start the proxy where n8n can reach it: `agent-gate proxy --upstream openai --host 0.0.0.0 --port 8787`, with `AGENT_GATE_TOKEN` set.
2. In the n8n OpenAI credential, set Base URL to `http://<proxy-host>:8787/v1` and add the custom headers `x-agent-gate-agent: <client name>` and `x-agent-gate-token: <token>`. If you cannot add a header, use the base URL `http://<proxy-host>:8787/k/<client name>/v1`.
3. Give each client its own limits in the policy:

```yaml
agents:
  client-a:
    caps:
      agent: {window_s: 3600, model_calls: 200, spend_usd: 5}
```

## How runs are labelled

n8n sends no run id, so each client is limited as a whole. Loops inside one workflow execution warn but do not stop.

## What is covered

Per-client call and spend limits, which stop that client and nobody else.

## What is not covered

Loop stops inside one execution. A cloud-hosted n8n needs the proxy at a public address.

## How it was tested

The per-client limit was tested with the `x-agent-gate-agent` header and with `/k/<name>` against a stand-in server. It has not been tried inside n8n.
