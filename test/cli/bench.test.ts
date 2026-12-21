import {describe, it, expect} from "vitest"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import {bench, benchHtml, formatBench} from "../../src/cli/bench.ts"
import {defaultPolicy} from "../../src/core/policy.ts"

type Call = {name: string, args: string, result: string}

const recordOf = (id: string, calls: Call[])=>{
    const lines: string[] = []
    for(let index = 0; index <= calls.length; index++){
        const messages: Record<string, unknown>[] = [{role: "system", content: "Agent."}, {role: "user", content: "Task."}]
        calls.slice(0, index).forEach((call, at)=>{
            messages.push({role: "assistant", content: "", tool_calls: [{id: `c${at}`, type: "function", function: {name: call.name, arguments: call.args}}]})
            messages.push({role: "tool", tool_call_id: `c${at}`, content: call.result})
        })
        const ts = 1000 + index * 1000
        const pre = openaiChat.toPreCall({body: Buffer.from(JSON.stringify({model: "m", messages})), headers: {"x-agent-gate-run-id": id}, ts, stepId: `${id}-${index}`, config: defaultPolicy().identity})
        lines.push(JSON.stringify(pre))
        lines.push(JSON.stringify({kind: "post_call", ts: ts + 100, stepId: pre.stepId, runKey: pre.runKey, runKeySource: pre.runKeySource, sessionKey: null, agent: pre.agent, agentSource: pre.agentSource, model: "m", fingerprint: pre.fingerprint, status: 200, ok: true, usage: {inputTokens: 100 + index * 50, outputTokens: 20}, durationMs: 100}))
    }
    return lines.join("\n")
}

const same = (count: number)=>Array.from({length: count}, ()=>({name: "check_order", args: "{\"id\":\"1\"}", result: "processing"}))
const empty = (count: number)=>Array.from({length: count}, (_, index)=>({name: ["ls", "grep", "cat"][index % 3] as string, args: `{"q":${index}}`, result: "[]"}))
const polling = ()=>[0, 1, 2, 3, 4].map((index)=>({name: "job_status", args: "{\"id\":\"J\"}", result: `{"progress":${index * 25}}`}))

describe("bench", ()=>{
    const dataset = {
        meta: {name: "unit", version: "test", context_ceiling: 100000},
        runs: [
            {id: "loop-1", label: {label: "loop_exact", first_bad_call: 2, calls: 7}, text: recordOf("loop-1", same(6))},
            {id: "stall-1", label: {label: "stall", first_bad_call: 2, calls: 6}, text: recordOf("stall-1", empty(5))},
            {id: "poll-1", label: {label: "ok_polling", first_bad_call: null, calls: 6}, text: recordOf("poll-1", polling())}
        ]
    }

    it("scores each detector against its own class and counts honest false positives", ()=>{
        const report = bench(dataset)
        const exact = report.detectors.find((item)=>item.detector === "exact_loop")
        expect(exact).toMatchObject({positives: 1, caught: 1, false_positives: 0, precision: 1, recall: 1})
        expect(exact?.median_calls_to_detect).toBe(2)
        const stall = report.detectors.find((item)=>item.detector === "stall")
        expect(stall).toMatchObject({positives: 1, caught: 1, false_positives: 0})
        expect(report.any).toEqual({runaways: 2, caught: 2, honest_runs: 1, honest_flagged: 0})
        expect(report.per_run.find((run)=>run.id === "poll-1")?.fired).toEqual([])
    })

    it("prints a table and a self-contained HTML page", ()=>{
        const report = bench(dataset)
        expect(formatBench(report)).toContain("exact_loop")
        const html = benchHtml(report)
        expect(html.startsWith("<!DOCTYPE html>")).toBe(true)
        expect(html).not.toMatch(/<script|https?:\/\//)
    })
})
