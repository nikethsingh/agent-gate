import {describe, it, expect} from "vitest"
import fs from "node:fs"
import {runDemo} from "../../src/cli/demo.ts"
import {parseSince, recordToOtlp} from "../../src/cli/export.ts"
import {analyze} from "../../src/cli/analyze.ts"
import {parsePolicy} from "../../src/core/policy.ts"
import {emptyPrices} from "../../src/core/prices.ts"

describe("demo", ()=>{
    it("stops the stuck agent and lets the healthy one finish", async ()=>{
        const lines: string[] = []
        const result = await runDemo({port: "0", host: "127.0.0.1", once: true, print: (line)=>lines.push(line)})
        expect(result.stuck.stopped).toBe(true)
        expect(result.stuck.calls).toBe(4)
        expect(result.healthy.stopped).toBe(false)
        expect(result.healthy.calls).toBe(5)
        expect(lines.join("\n")).toContain("refused by Agent Gate (HTTP 403)")
    })
})

describe("export", ()=>{
    const log = [
        {kind: "pre_call", ts: 1000, stepId: "s1", runKey: "hdr:r1"},
        {kind: "post_call", ts: 1500, stepId: "00f067aa0ba902b7", runKey: "trace:4bf92f3577b34da6a3ce929d0e0e4736", runKeySource: "traceparent", sessionKey: null, agent: "a", agentSource: "header", model: "m", fingerprint: null, status: 200, ok: true, usage: {inputTokens: 10, outputTokens: 2}, durationMs: 400},
        {kind: "post_call", ts: 2500, stepId: "step-2", runKey: "hdr:r1", runKeySource: "header", sessionKey: null, agent: "a", agentSource: "header", model: "m", fingerprint: null, status: 0, ok: false, usage: null, durationMs: 100},
        {type: "verdict", ts: 2600, detector: "exact_loop", level: "triggered", signal: "tool_consecutive", action: "stop", scope: "run", key: "hdr:r1", run: "hdr:r1", agent: "a", degraded: false, summary: "loop"},
        {type: "verdict", ts: 2601, detector: "budget_overrun", level: "approaching", signal: "run.model_calls", action: "observe", scope: "run", key: "hdr:r1", run: "hdr:r1", agent: "a", degraded: false, summary: "quiet"},
        {type: "audit", ts: 2700, action: "clear", key: "r1", cleared: ["run:hdr:r1"]}
    ].map((entry)=>JSON.stringify(entry)).join("\n") + "\nnot json\n"

    it("turns calls into spans and warnings, stops and clears into events", ()=>{
        const batch = recordToOtlp(log)
        expect(batch.spans.length).toBe(2)
        expect(batch.spans[0]?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736")
        expect(batch.spans[0]?.spanId).toBe("00f067aa0ba902b7")
        expect(batch.spans[0]?.startTimeUnixNano).toBe("1100000000")
        expect(batch.spans[1]?.status).toEqual({code: 2, message: "aborted"})
        expect(batch.spans[1]?.traceId).toMatch(/^[0-9a-f]{32}$/)
        expect(batch.logs.map((item)=>item.eventName)).toEqual(["agent_gate.run.stopped", "agent_gate.run.cleared"])
        expect(batch.skipped).toBe(1)
    })

    it("keeps only records since a time", ()=>{
        expect(recordToOtlp(log, {since: 2550}).spans.length).toBe(0)
        expect(parseSince("2h", 10_000_000)).toBe(10_000_000 - 7_200_000)
        expect(parseSince("2026-12-21T10:00:00Z")).toBe(Date.parse("2026-12-21T10:00:00Z"))
        expect(()=>parseSince("yesterday")).toThrow()
    })
})

describe("shadow-mode savings", ()=>{
    it("reports what enforcing a policy would have saved on a recorded run", ()=>{
        const text = fs.readFileSync("samples/draft-loop-unstopped.jsonl", "utf8")
        const report = analyze([{file: "draft-loop-unstopped.jsonl", text}], {policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}}), prices: emptyPrices})
        expect(report.summary.runs_stopped).toBeGreaterThan(0)
        expect(report.summary.saved_calls).toBeGreaterThan(0)
        expect(report.summary.saved_tokens).toBeGreaterThan(0)
        const run = report.runs.find((item)=>item.would_stop_at_call !== null)
        expect(run?.saved_calls).toBe((run?.calls ?? 0) - (run?.would_stop_at_call ?? 0) + 1)
    })
})
