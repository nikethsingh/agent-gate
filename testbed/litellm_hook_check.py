import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "integrations", "litellm"))

import litellm
from agent_gate import AgentGateHook


async def main():
    hook = AgentGateHook(url=os.environ["AGENT_GATE_URL"])
    litellm.callbacks = [hook]
    outcomes = []
    for attempt in range(5):
        data = {"model": "ollama_chat/llama3.1:8b", "messages": [{"role": "user", "content": "Reply with the single word OK."}], "max_tokens": 5, "proxy_server_request": {"headers": {"x-agent-gate-run-id": "litellm-hook-run", "authorization": "Bearer " + "should-not-" + "be-forwarded"}}}
        try:
            data = await hook.async_pre_call_hook(None, None, data, "acompletion")
        except Exception as error:
            outcomes.append({"attempt": attempt + 1, "stopped": True, "status": getattr(error, "status_code", None)})
            break
        call = {key: value for key, value in data.items() if key != "proxy_server_request"}
        response = await litellm.acompletion(api_base="http://127.0.0.1:11434", **call)
        outcomes.append({"attempt": attempt + 1, "stopped": False, "tokens": response.usage.total_tokens})
        await asyncio.sleep(0.5)
    await asyncio.sleep(1.5)
    print(json.dumps({"outcomes": outcomes, "failed_open": hook.failed_open}))


asyncio.run(main())
