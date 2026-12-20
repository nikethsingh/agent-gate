# Security

Agent Gate sits on the request path of other people's agents. It sees API keys and prompts in flight, so these rules hold for every release. They are invariants 3, 4 and 8 in [CLAUDE.md](CLAUDE.md), and a change that breaks one is a bug.

## What the proxy does with your data

- **Keys.** `authorization`, `x-api-key` and similar headers are forwarded to the upstream in flight only. They are never logged, written to disk, kept after the request, or placed in alerts, event logs or fixtures.
- **Bodies.** Requests and responses are read to judge them and passed through unchanged. At rest Agent Gate keeps hashes, counts and token figures, never message bodies.
- **Network.** Nothing is sent anywhere except the upstream you name and the alert webhooks you configure. There is no telemetry.
- **Exposure.** The proxy listens on 127.0.0.1 by default. If you listen on another address, set `AGENT_GATE_TOKEN` so only your own clients can send calls through it; the proxy warns at start-up if you do not. Keep `AGENT_GATE_ADMIN_TOKEN` secret: it can clear stops.

## Names are labels, not access control

Run ids, agent names (`x-agent-gate-agent`, `/k/<name>`) and client-profile headers are chosen by the client. Any client that can reach the proxy can claim any name: it can borrow another agent's exemption or higher limits, or spend down another agent's budget and get that agent stopped. The only gate is `AGENT_GATE_TOKEN`. Run one proxy per trust boundary, and do not use exemptions as a security control.

## Secrets in this repository

Real keys go in `.env.local`, which is git-ignored. `.env` is committed as a template with empty values. `npm run check:secrets` scans the tree for credential-shaped strings and skips only `.env.local` files, and that scan covers the recorded fixtures and samples.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this repository ("Report a vulnerability" under the Security tab). Include the version, how to reproduce it, and what an attacker gains. The maintainer will reply as soon as they can.
