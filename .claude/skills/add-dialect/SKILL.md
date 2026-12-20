---
name: add-dialect
description: >-
  Procedure and checklist for teaching the Agent Gate proxy a provider API (OpenAI chat completions, Anthropic
  Messages, Azure OpenAI, Amazon Bedrock, Vertex AI, Gemini native, Cohere, or any other) or changing how an existing
  one is parsed, streamed or refused. Use this whenever the task mentions supporting a new model provider, a new
  endpoint path, streaming handling, usage parsing, or the error the proxy returns when it stops a run.
---

# Add or change a provider dialect

A dialect adapter is what lets the proxy read one provider's traffic. It is read-only except for one thing, the refusal, and it sits on the live request path of other people's agents. Mistakes here break their agents or leak their keys, so the bar is recorded fixtures, exact passthrough and a reviewer pass.

## Answer these from recorded traffic, not from memory

Record first with the `record-fixture` skill. Then answer each question by pointing at a fixture file:

1. Where do the messages and the model's tool calls sit in the request?
2. Where do tool results sit?
3. Where does token usage arrive, in a plain response and at the end of a stream?
4. What does the provider's error look like? The proxy imitates it when it refuses a call.
5. Which headers carry authentication? These are forwarded and never logged.
6. Where can run identity come from: `traceparent`, a user or metadata field, or a header?
7. How is the stream framed: event names, chunk boundaries, and the end marker?

## The adapter

An adapter is three pure mappings:

- request body to pre-call event;
- response, or stream, to post-call event;
- verdict to the native refusal response.

Rules for the adapter:

- **Passthrough is exact.** Forward stream chunks to the client as they arrive, and parse a copy. Never buffer a whole stream before forwarding it. Never re-serialise an allowed body.
- **Refusals must not be retried.** Check the client SDK's retry rules against a recorded error: many SDKs retry 408, 409, 429 and 5xx responses, and some honour an `x-should-retry` header. Choose a status and headers the SDK will not retry, then confirm it with the gate. The gate's call count shows whether the client retried.
- **Fail open.** If parsing fails, forward the call unjudged and count it. A parse failure is never a reason to refuse.
- **Identity order.** `traceparent` trace id, then a client header, then the provider's user field, then the prefix hash as a degraded fallback.

## Steps

1. Record the fixture cases the `record-fixture` skill lists for this dialect.
2. Write tests that map every fixture to the expected events, plus a refusal test that the provider's own SDK parses as a non-retryable error.
3. Implement the adapter in `src/proxy/dialects/<dialect>.ts`.
4. Update the plan's "What stops the run" matrix and the Decisions row on Phase 1 dialects, with a change-record line.
5. Run the `request-path-reviewer` agent with the task and the files, and answer every finding.
6. Run `npm run e2e` if this dialect carries OpenAI chat traffic, and `npm run e2e:claude` for Anthropic. Otherwise say plainly that it was tested only against fixtures.
