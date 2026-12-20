# Contributing

Thank you for helping. Read [CLAUDE.md](CLAUDE.md) first: its invariants apply to every change, whoever writes it.

## Ground rules

- **Recorded traffic is the spec.** Never type a provider's wire format from memory. Record real traffic as fixtures (see `.claude/skills/record-fixture`) and test against what was recorded. Every fixture folder needs an `expect.json`; `npm run fixtures:expect` writes one for new folders, and you should check each value against the recorded bytes before you commit it.
- **Fail open.** An Agent Gate fault must never refuse a call.
- **Passthrough is exact.** An allowed request and response reach the other side byte for byte.
- **New detectors start in `observe`,** with their known false alarms written down in the pull request.
- **Design changes are discussed first.** Open an issue before a change to how runs are identified, judged or stopped.

## Adding an API shape

1. Record the cases listed in `.claude/skills/record-fixture` under `fixtures/<shape>/`.
2. Write `src/proxy/dialects/<shape>.ts` implementing the `Dialect` contract in `src/proxy/dialect.ts`.
3. Add it to the list in `src/proxy/dialects/index.ts`. The server needs no change.
4. Run `npm run fixtures:expect`, check the values, and add tests for what the shared fixture test does not cover.

## Before you open a pull request

```bash
npm run typecheck
npm test
npm run check:secrets
```

Say what you did not test. For changes to the request path, describe step by step what a request now does and what happens when Agent Gate itself fails.

## Code style

No comments, double quotes, 4-space indent, and no spaces in `if(x){`, `()=>{` or `{port: 3001}`. The full list is in CLAUDE.md.
