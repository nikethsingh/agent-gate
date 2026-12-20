import {describe, it, expect} from "vitest"
import fs from "node:fs"
import path from "node:path"
import {analyze, formatReport} from "../../src/cli/analyze.ts"
import {parseInput} from "../../src/cli/inputs.ts"
import {defaultPolicy, parsePolicy} from "../../src/core/policy.ts"
import {buildPriceIndex, emptyPrices} from "../../src/core/prices.ts"
import {fixturesRoot} from "../helpers/fixtures.ts"

const read = (relative: string)=>({file: relative, text: fs.readFileSync(path.join(fixturesRoot, relative), "utf8")})
const otlpFiles = fs.readdirSync(path.join(fixturesRoot, "otlp-json/draft-loop-and-chat")).filter((entry)=>entry !== "meta.json").sort().map((dir)=>read(`otlp-json/draft-loop-and-chat/${dir}/request.json`))
const recorderLog = read("recorder-log/draft-loop-and-chat/recordings.jsonl")
const gateEvents = read("gate-events/draft-loop-run/events.jsonl")

describe("analyze inputs", ()=>{
    it("reads the recorder log: 30 model calls, the embeddings left out", ()=>{
        const parsed = parseInput(recorderLog.text, defaultPolicy().identity)
        expect(parsed.format).toBe("recorder-log")
        expect(parsed.events.filter((event)=>event.kind === "pre_call")).toHaveLength(30)
    })

    it("reads the recorded OTLP JSON: four gen_ai chat spans with tokens and a session", ()=>{
        const parsed = otlpFiles.map((input)=>parseInput(input.text, defaultPolicy().identity))
        expect(parsed.every((item)=>item.format === "otlp-json")).toBe(true)
        const events = parsed.flatMap((item)=>item.events)
        const pre = events.filter((event)=>event.kind === "pre_call")
        expect(pre).toHaveLength(4)
        expect(pre[0]).toMatchObject({runKey: "trace:f5380d954a5573a7a6dd375efa4b57bd", runKeySource: "trace_id", model: "llama3.2:3b", sessionKey: "session_public01"})
        expect(pre[0]!.fingerprint).toBeNull()
        expect(events.find((event)=>event.kind === "post_call")).toMatchObject({usage: {inputTokens: 51, outputTokens: 22}, ok: true})
    })

    it("reads the proxy's own event log from a stopped run", ()=>{
        const parsed = parseInput(gateEvents.text, defaultPolicy().identity)
        expect(parsed.format).toBe("gate-events")
        expect(parsed.events.length).toBeGreaterThan(0)
        expect(parsed.skipped).toBe(0)
    })

    it("says so when a file holds nothing it understands", ()=>{
        expect(parseInput("{\"hello\": 1}", defaultPolicy().identity)).toMatchObject({format: "unknown", events: []})
    })
})

describe("analyze report", ()=>{
    it("finds both recorded runs of the draft loop, triggered at call 3, and leaves the chat turns alone", ()=>{
        const report = analyze([recorderLog], {policy: defaultPolicy(), prices: emptyPrices})
        expect(report.summary.runs).toBe(6)
        expect(report.summary.model_calls).toBe(30)
        const flagged = report.runs.filter((run)=>run.findings.length > 0)
        expect(flagged.map((run)=>run.run).sort()).toEqual(["trace:35758fcf8a0bd89353bed39a79348c62", "trace:47d530ae9e67c0cafa2d2c1a5042ae17"])
        for(const run of flagged){
            const levels = run.findings.map((finding)=>`${finding.detector}:${finding.level}@${finding.at_call}`)
            expect(levels).toEqual(["exact_loop:approaching@2", "exact_loop:triggered@3"])
            expect(run.findings[1]).toMatchObject({action: "observe", signal: "request_fingerprint"})
            expect(run.waste_tokens).toBeGreaterThan(0)
            expect(run.calls).toBe(13)
        }
        expect(report.summary.verdicts.exact_loop).toEqual({approaching: 2, triggered: 2})
        expect(report.summary.verdicts.budget_overrun).toEqual({approaching: 0, triggered: 0})
    })

    it("prices waste from the first bad step on with a LiteLLM table", ()=>{
        const prices = buildPriceIndex({"llama3.2:3b": {input_cost_per_token: 0.000001, output_cost_per_token: 0.000002}})
        const report = analyze([recorderLog], {policy: defaultPolicy(), prices})
        const run = report.runs.find((item)=>item.run === "trace:47d530ae9e67c0cafa2d2c1a5042ae17")!
        const posts = parseInput(recorderLog.text, defaultPolicy().identity).events.filter((event)=>event.kind === "post_call" && event.runKey === run.run)
        const expected = posts.slice(1).reduce((sum, event)=>sum + (event.kind === "post_call" && event.usage ? event.usage.inputTokens * 0.000001 + event.usage.outputTokens * 0.000002 : 0), 0)
        expect(run.waste_calls).toBe(12)
        expect(run.waste_usd).toBeCloseTo(expected, 9)
        expect(report.summary.waste_usd).toBeGreaterThan(0)
    })

    it("shows what a promoted policy would have done", ()=>{
        const report = analyze([recorderLog], {policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}}), prices: emptyPrices})
        const run = report.runs.find((item)=>item.run === "trace:47d530ae9e67c0cafa2d2c1a5042ae17")!
        expect(run.findings[1]!.action).toBe("stop")
        expect(run.would_stop_at_call).toBe(3)
    })

    it("finds the loop in the proxy's own event log, where call 3 was refused", ()=>{
        const report = analyze([gateEvents], {policy: defaultPolicy(), prices: emptyPrices})
        const flagged = report.runs.filter((run)=>run.findings.some((finding)=>finding.level === "triggered"))
        expect(flagged).toHaveLength(1)
        expect(flagged[0]!.calls).toBe(3)
    })

    it("finds nothing to judge in the draft spans for the loop, and says why", ()=>{
        const report = analyze(otlpFiles, {policy: defaultPolicy(), prices: emptyPrices})
        expect(report.runs.every((run)=>run.findings.length === 0)).toBe(true)
        expect(report.notes.some((note)=>note.includes("35758fcf8a0bd89353bed39a79348c62") && note.includes("13 HTTP calls"))).toBe(true)
    })

    it("prints a terminal report and JSON with no message content", ()=>{
        const report = analyze([recorderLog, ...otlpFiles], {policy: defaultPolicy(), prices: emptyPrices})
        const text = formatReport(report)
        expect(text).toContain("Agent Gate analysis")
        expect(text).toContain("exact_loop triggered at call 3")
        expect(text).toContain("Suggested fix")
        const json = JSON.stringify(report)
        expect(json).not.toContain("parcel arrived damaged")
        expect(text).not.toContain("parcel arrived damaged")
    })
})
