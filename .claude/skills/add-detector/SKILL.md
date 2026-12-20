---
name: add-detector
description: >-
  Procedure and checklist for adding or changing an Agent Gate detector (exact loop, budget overrun, cycle loop,
  stall, error cascade, context bloat, ping-pong, cost velocity, or a new one) in src/core/detectors, including its
  thresholds, its tests against legitimate polling, retries and long runs, and the plan updates. Use this whenever
  you touch detector logic, a detector's default threshold, verdict evidence, or how a detector is keyed, even for
  a one-line threshold change.
---

# Add or change a detector

A detector that stops healthy runs does more damage than a loop it misses: one wrongly killed run costs more trust than ten caught loops. So most of the work here is proving what the detector leaves alone.

## Read first

- `docs/plan.md`: the Detectors table, "What each input can feed", "Rules for every detector", and the Decisions rows on shipped thresholds and run identity.
- The detector's row in the Roadmap. If the detector belongs to a later phase, stop and say so.

## Contract

A detector:

- consumes normalised events for one key scope: run, session or agent;
- declares the event fields it needs;
- judges on the **pre-call** event when counts and hashes of the request are enough, so it can stop the call before it is spent;
- judges on the **post-call** event when it needs token or cost figures, which makes it one call late in proxy mode, and says so;
- emits `approaching` one step before `triggered`;
- attaches evidence: step ids, counts, hashes and token figures, never message content;
- marks its verdict degraded when a field it needs is missing or the run key is the prefix-hash fallback. Policy caps degraded verdicts at `warn`;
- starts in `observe`. Only budget overrun ships on by default.

## Steps

1. **Write the tests first.** Drive them from recorded fixtures (the `record-fixture` skill), or from event sequences built from recorded fixtures. Every detector needs:
   - a positive case that asserts the exact step at which `approaching` and then `triggered` fire;
   - polling that ends: the same call repeated, with a result that changes, then finishes;
   - a transient retry: the same call after a 429 or a timeout, which then succeeds;
   - a long honest run: many calls, each different, that finishes;
   - a degraded case: the needed field missing, so the verdict is marked degraded;
   - for cost or token detectors, the case where usage arrives only at the end of a stream.
2. **Implement** in `src/core/detectors/<name>.ts`. Keep it a pure function of its window state plus the event: no I/O, no clock reads except the event's timestamps, no globals.
3. **Thresholds** belong in policy configuration, per agent, never as constants inside the detector. A learned threshold is a sustained condition, never a single step over a percentile.
4. **Register** the detector with an `observe` default.
5. **Update the plan** if behaviour, signal, timing or support differs from the Detectors table or the support matrix. Add a line to the plan's change record.
6. **Review.** Run the `detector-reviewer` agent with the task and the files. Don't pass it your reasoning. Answer every finding.
7. **Gate.** Run `npm run e2e`: the example loops must still be stopped and the progress runs must still finish.

## Known traps

- **Polling.** The same call with the same "still pending" result is both an exact loop and a stall by the naive definition. Progress means the result changed.
- **Growth ratios.** "Five times the first call" fires on every healthy agent, because context always grows.
- **Single exceedance.** One step above the 95th percentile happens on 5% of healthy steps by construction.
- **Span ids.** Keying cross-agent patterns on a shared parent span fails, because long incidents span many traces. Key them on agent identity.
- **The request fingerprint.** Include model, system prompt and messages. Leave out fields that change on every call without meaning anything, such as a client request id.
