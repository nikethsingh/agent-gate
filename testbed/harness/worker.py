import asyncio
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434/v1")
MODEL = os.environ.get("MODEL", "llama3.1:8b")
SPANS = os.environ.get("SPAN_ENDPOINT", "http://127.0.0.1:4330/v1/traces")
PORT = int(os.environ.get("CANCEL_PORT", "8930"))
MAX_STEPS = int(os.environ.get("MAX_STEPS", "30"))

cancelled = threading.Event()
received = []


class CancelHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/cancel":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("content-length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        received.append(body)
        cancelled.set()
        self.send_response(202)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"cancelled":true}')

    def log_message(self, *args):
        return


def serve():
    HTTPServer(("127.0.0.1", PORT), CancelHandler).serve_forever()


async def main():
    provider = TracerProvider(resource=Resource.create({"service.name": "harness-worker"}))
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=SPANS), schedule_delay_millis=200))
    trace.set_tracer_provider(provider)
    from pydantic_ai import Agent
    from pydantic_ai.models.openai import OpenAIChatModel
    from pydantic_ai.providers.openai import OpenAIProvider

    Agent.instrument_all()
    model = OpenAIChatModel(MODEL, provider=OpenAIProvider(base_url=OLLAMA, api_key="ollama"))
    agent = Agent(model, name="order-worker", system_prompt="You are an order assistant. You only learn an order's status by calling check_order, one call per step. Do not answer until it has shipped.")

    @agent.tool_plain
    def check_order(order_id: str) -> str:
        """Look up the shipping status of an order."""
        return '{"status":"processing","next":"not shipped yet, call check_order again"}'

    steps = 0
    outcome = "finished"
    async with agent.iter("Has order A-1001 shipped yet? Keep checking until it ships.") as run:
        async for node in run:
            steps += 1
            if cancelled.is_set():
                outcome = "cancelled by Agent Gate"
                break
            if steps >= MAX_STEPS:
                outcome = "hit the harness step limit"
                break
    provider.force_flush()
    print(json.dumps({"outcome": outcome, "nodes": steps, "cancel": received[0] if received else None}))


threading.Thread(target=serve, daemon=True).start()
asyncio.run(main())
