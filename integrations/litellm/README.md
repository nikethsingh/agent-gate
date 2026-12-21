# Agent Gate hook for LiteLLM

Already running the LiteLLM proxy? Do not put a second proxy in front of it. Run Agent Gate beside it and let LiteLLM ask it before each call:

1. Start Agent Gate (any upstream; with the hook it only judges, LiteLLM forwards):

   ```bash
   agent-gate proxy --upstream openai --port 8787 --policy policy.yaml
   ```

2. Copy `agent_gate.py` next to your LiteLLM `config.yaml` and register it:

   ```yaml
   litellm_settings:
     callbacks: agent_gate.agent_gate_hook
   ```

3. Set `AGENT_GATE_URL` (default `http://127.0.0.1:8787`) and, if the Agent Gate port is reachable by others, `AGENT_GATE_TOKEN` in LiteLLM's environment.

Before each call the hook sends the request body and the `traceparent`, `baggage` and `x-agent-gate-*` headers (never authorization headers) to `POST /agent-gate/v1/check`. A stop becomes HTTP 403 with the verdict, which LiteLLM returns to the client. After the call it reports token usage to `POST /agent-gate/v1/report`. If Agent Gate cannot be reached, the call goes ahead unjudged and `failed_open` is counted: the hook never blocks a call because Agent Gate is down.

Tested with the LiteLLM Python package (the hook's methods and LiteLLM's own callback flow) against a real Agent Gate. Not yet tested inside a running LiteLLM proxy server.
