# Claude Code

## What to set

Start the proxy in front of Anthropic, then point Claude Code at it:

```bash
agent-gate proxy --upstream anthropic --port 8787 --policy samples/policy.yaml
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 claude
```

Claude Code must use an API key (`ANTHROPIC_API_KEY`). Read Anthropic's terms before routing a subscription login through any proxy.

## How runs are labelled

Claude Code sends an `x-claude-code-session-id` header on every call. The shipped `claude-code` client profile uses it as the run and the session, and names the agent `claude-code`. One Claude Code session is one run. The profile ships session-sized limits for the `claude-code` agent: 24 hours, 10,000 calls and $100 per session. Set your own under `agents: claude-code:` in the policy file; yours replace the profile's. A stopped session stays refused while Claude Code keeps calling; unblock it with `agent-gate clear <session id>`.

## What is covered

Exact loops (the same request again, or the same tool call with the same result three times in one turn), and budget caps per session and for all Claude Code sessions together.

## What is not covered

Loops that change a little each time, and compaction loops. A stop ends the session's next call with an error; Claude Code shows it and stops.

## How it was tested

One Claude Code 2.1.141 request was recorded (`fixtures/anthropic-messages/claude-code-edited`, prompt text and ids replaced), and a test checks that the profile labels it. A full session through the proxy has not been run yet, so the status is `untried`.
