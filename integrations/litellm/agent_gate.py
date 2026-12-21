import asyncio
import json
import logging
import os
import urllib.request

try:
    from fastapi import HTTPException
except ImportError:
    HTTPException = None

try:
    from litellm.integrations.custom_logger import CustomLogger
except ImportError:
    CustomLogger = object

log = logging.getLogger("agent_gate")

FORWARDED = ("traceparent", "baggage", "x-agent-gate-run-id", "x-agent-gate-session-id", "x-agent-gate-agent")
REQUEST_FIELDS = ("model", "messages", "tools", "user", "max_tokens", "max_completion_tokens", "temperature", "seed", "metadata")


class AgentGateStop(Exception):
    def __init__(self, message, verdict):
        super().__init__(message)
        self.status_code = 403
        self.verdict = verdict


class AgentGateHook(CustomLogger):
    def __init__(self, url=None, token=None, timeout=2.0):
        self.url = (url or os.environ.get("AGENT_GATE_URL", "http://127.0.0.1:8787")).rstrip("/")
        self.token = token or os.environ.get("AGENT_GATE_TOKEN")
        self.timeout = timeout
        self.failed_open = 0

    def _post(self, path, payload):
        headers = {"content-type": "application/json"}
        if self.token:
            headers["x-agent-gate-token"] = self.token
        request = urllib.request.Request(f"{self.url}{path}", data=json.dumps(payload, default=str).encode(), headers=headers, method="POST")
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            parsed = json.loads(response.read(1_000_000) or b"{}")
        return parsed if isinstance(parsed, dict) else {}

    def check(self, data):
        try:
            body = {key: data[key] for key in REQUEST_FIELDS if data.get(key) is not None}
            incoming = ((data.get("proxy_server_request") or {}).get("headers") or {})
            headers = {name: value for name, value in incoming.items() if isinstance(name, str) and name.lower() in FORWARDED and isinstance(value, str)}
            decision = self._post("/agent-gate/v1/check", {"request": body, "headers": headers})
        except Exception as error:
            self.failed_open += 1
            log.warning("agent gate unreachable, call goes ahead unjudged: %s", type(error).__name__)
            return None
        if decision.get("action") == "stop":
            message = decision.get("message", "Agent Gate stopped this run")
            if HTTPException is not None:
                raise HTTPException(status_code=403, detail={"error": message, "agent_gate": decision.get("agent_gate")})
            raise AgentGateStop(message, decision.get("agent_gate"))
        return decision.get("step_id")

    def report(self, step_id, ok, usage=None, status=200, duration_ms=None, model=None):
        if not step_id:
            return
        payload = {"step_id": step_id, "ok": ok, "status": status}
        if usage:
            payload["usage"] = usage
        if duration_ms is not None:
            payload["duration_ms"] = duration_ms
        if model:
            payload["model"] = model
        try:
            self._post("/agent-gate/v1/report", payload)
        except Exception as error:
            self.failed_open += 1
            log.warning("agent gate report failed: %s", type(error).__name__)

    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        if call_type not in ("completion", "acompletion", "text_completion"):
            return data
        step_id = await asyncio.to_thread(self.check, data)
        if step_id:
            if not isinstance(data.get("metadata"), dict):
                data["metadata"] = {}
            data["metadata"]["agent_gate_step"] = step_id
        return data

    @staticmethod
    def _step(kwargs):
        params = kwargs.get("litellm_params") or {}
        metadata = params.get("metadata") or kwargs.get("metadata") or {}
        return metadata.get("agent_gate_step") if isinstance(metadata, dict) else None

    @staticmethod
    def _usage(response_obj):
        usage = getattr(response_obj, "usage", None)
        if usage is None:
            return None
        details = getattr(usage, "prompt_tokens_details", None)
        cached = getattr(details, "cached_tokens", None) if details is not None else None
        result = {"input_tokens": getattr(usage, "prompt_tokens", 0) or 0, "output_tokens": getattr(usage, "completion_tokens", 0) or 0}
        if cached:
            result["cached_input_tokens"] = cached
        return result

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        try:
            duration = (end_time - start_time).total_seconds() * 1000 if start_time and end_time else None
            await asyncio.to_thread(self.report, self._step(kwargs), True, self._usage(response_obj), 200, duration, kwargs.get("model"))
        except Exception as error:
            log.warning("agent gate report failed: %s", type(error).__name__)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        try:
            exception = kwargs.get("exception")
            status = getattr(exception, "status_code", 0) or 0
            await asyncio.to_thread(self.report, self._step(kwargs), False, None, status)
        except Exception as error:
            log.warning("agent gate report failed: %s", type(error).__name__)


agent_gate_hook = AgentGateHook()
