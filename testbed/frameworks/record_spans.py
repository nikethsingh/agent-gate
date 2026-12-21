import asyncio
import os
import sys

from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434/v1")
MODEL = os.environ.get("MODEL", "llama3.1:8b")
ENDPOINT = os.environ.get("SPAN_ENDPOINT", "http://127.0.0.1:4319/v1/traces")
TASK = "Has order A-1001 shipped yet? Keep calling check_order until it ships, then tell me."
SYSTEM = "You are an order assistant. You only learn an order's status by calling check_order."
RESULT = '{"status":"processing","next":"not shipped yet, call check_order again"}'


def provider(name):
    tracer_provider = TracerProvider(resource=Resource.create({"service.name": f"agent-gate-fixture-{name}"}))
    tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=ENDPOINT)))
    trace.set_tracer_provider(tracer_provider)
    return tracer_provider


def langgraph_agent():
    from langchain_core.tools import tool
    from langchain_openai import ChatOpenAI
    from langgraph.prebuilt import create_react_agent

    @tool
    def check_order(order_id: str) -> str:
        """Look up the shipping status of an order."""
        return RESULT

    model = ChatOpenAI(base_url=OLLAMA, api_key="ollama", model=MODEL, temperature=0, max_tokens=300, timeout=60).bind_tools([check_order], parallel_tool_calls=False)
    agent = create_react_agent(model, [check_order], prompt=SYSTEM + " Call check_order once per step.")
    try:
        agent.invoke({"messages": [("user", TASK)]}, {"recursion_limit": 12})
    except Exception as error:
        print("stopped=>", type(error).__name__)


def run_traceloop_langchain():
    tracer_provider = provider("langchain-traceloop")
    from opentelemetry.instrumentation.langchain import LangchainInstrumentor
    LangchainInstrumentor().instrument(tracer_provider=tracer_provider)
    langgraph_agent()
    tracer_provider.force_flush()


def run_openinference_langchain():
    tracer_provider = provider("langchain-openinference")
    from openinference.instrumentation.langchain import LangChainInstrumentor
    LangChainInstrumentor().instrument(tracer_provider=tracer_provider)
    langgraph_agent()
    tracer_provider.force_flush()


def run_openai_agents():
    tracer_provider = provider("openai-agents")
    from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor
    OpenAIAgentsInstrumentor().instrument(tracer_provider=tracer_provider, exclusive_processor=True)
    from agents import Agent, OpenAIChatCompletionsModel, Runner, function_tool
    from openai import AsyncOpenAI

    @function_tool
    def check_order(order_id: str) -> str:
        """Look up the shipping status of an order."""
        return RESULT

    client = AsyncOpenAI(base_url=OLLAMA, api_key="ollama")
    agent = Agent(name="order-assistant", instructions=SYSTEM, tools=[check_order], model=OpenAIChatCompletionsModel(model=MODEL, openai_client=client))

    async def main():
        try:
            await Runner.run(agent, TASK, max_turns=6)
        except Exception as error:
            print("stopped=>", type(error).__name__)

    asyncio.run(main())
    tracer_provider.force_flush()


def run_strands():
    tracer_provider = provider("strands")
    from strands import Agent, tool
    from strands.models.openai import OpenAIModel

    calls = {"n": 0}

    @tool
    def check_order(order_id: str) -> str:
        """Look up the shipping status of an order."""
        calls["n"] += 1
        if calls["n"] > 5:
            return '{"status":"shipped"}'
        return RESULT

    model = OpenAIModel(client_args={"base_url": OLLAMA, "api_key": "ollama"}, model_id=MODEL, params={"temperature": 0, "parallel_tool_calls": False, "max_tokens": 300})
    agent = Agent(model=model, tools=[check_order], system_prompt=SYSTEM + " Call check_order once per step.", callback_handler=None)
    try:
        agent(TASK)
    except Exception as error:
        print("stopped=>", type(error).__name__)
    tracer_provider.force_flush()


def run_pydantic_ai():
    tracer_provider = provider("pydantic-ai")
    from pydantic_ai import Agent
    from pydantic_ai.models.openai import OpenAIChatModel
    from pydantic_ai.providers.openai import OpenAIProvider
    from pydantic_ai.usage import UsageLimits

    Agent.instrument_all()
    model = OpenAIChatModel(MODEL, provider=OpenAIProvider(base_url=OLLAMA, api_key="ollama"))
    agent = Agent(model, system_prompt=SYSTEM)

    @agent.tool_plain
    def check_order(order_id: str) -> str:
        """Look up the shipping status of an order."""
        return RESULT

    try:
        agent.run_sync(TASK, usage_limits=UsageLimits(request_limit=6))
    except Exception as error:
        print("stopped=>", type(error).__name__)
    tracer_provider.force_flush()


RUNNERS = {
    "langchain-traceloop": run_traceloop_langchain,
    "langchain-openinference": run_openinference_langchain,
    "openai-agents": run_openai_agents,
    "strands": run_strands,
    "pydantic-ai": run_pydantic_ai,
}

if __name__ == "__main__":
    RUNNERS[sys.argv[1]]()
    print("done=>", sys.argv[1])
