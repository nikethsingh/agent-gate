---
name: record-fixture
description: >-
  Record real model-API traffic (requests, streamed and non-streamed responses, errors) as test fixtures under
  fixtures/. Use this before writing or changing a dialect adapter, a parser, a detector that reads request
  bodies, or any test that needs a realistic request or response, and whenever you are about to type a provider's
  wire format, SSE event names, error shape or usage fields from memory. Recorded bytes are the spec here.
---

# Record fixtures from real traffic

Wire formats drift, and a format typed from memory is a guess that the tests will then confirm. So every adapter and every body-reading detector is tested against bytes a real server sent.

## Layout

```
fixtures/<dialect>/<case>/<seq>-<kind>/
    request.json     the request body, pretty-printed
    response.txt     the raw response bytes, SSE framing included
    meta.json        method, path, status, stream flag, timing, request headers with authorization removed
```

`<dialect>` is the API shape, such as `openai-chat` or `anthropic-messages`. `<case>` says what the recording shows, such as `streamed-tool-call` or `bad-model-404`.

## Record

1. Start a recorder in front of the real upstream, with `RECORD_DIR` set to the case folder. Use a port other than the test bed's 11500 so the two don't mix:

   ```bash
   RECORD_DIR=fixtures/openai-chat/streamed-tool-call node testbed/recorder.mjs 11501 http://127.0.0.1:11434
   ```

   For a hosted API, the upstream is its HTTPS origin, for example `https://api.anthropic.com`.
2. Drive the traffic, either with `curl` against `http://localhost:11501`, with `testbed/tool-agent.mjs`, or with an example agent pointed at it. `testbed/otlp/record-public.mjs` records the draft-loop set (chat, recorder log, OTLP spans, proxy events) in one go.
3. Stop the recorder and read every file it wrote.

## What each dialect needs

Record each of these before an adapter for that dialect is called done:

| Case | Why |
| --- | --- |
| Plain chat, not streamed | The baseline shape of request and response |
| Plain chat, streamed | Chunk framing, and where token usage arrives in a stream |
| Tool call round trip, streamed and not | Where tool calls and tool results sit in the message history |
| An error from the provider, such as an unknown model | The native error shape the proxy has to imitate when it refuses a call |
| A request carrying `traceparent` and `baggage` | Proves the headers survive, and gives the identity tests real input |

## Rules

- **Paid APIs cost money and need the maintainer's key.** The maintainer exports the key in their own terminal and approves the recording. Refer to it only as an environment variable, such as `-H "x-api-key: $ANTHROPIC_API_KEY"`. Never print it, echo it or write it anywhere. The recorder strips authorization headers from `meta.json`, and the hooks refuse credential-shaped strings, but don't rely on either.
- **Record test data only.** Write the prompts yourself. Never record a real person's prompts, or traffic from a private project: the repository is public.
- **Don't hand-edit response bytes.** If a test needs a variant, record it. If that is impossible, put the edited copy in a folder whose name ends in `-edited` and say in `meta.json` what was changed.
- After recording, run `npm run check:secrets` and add the test that uses the fixture in the same change.
