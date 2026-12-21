import {describe, it, expect, afterEach} from "vitest"
import {request} from "undici"
import type {AddressInfo} from "node:net"
import {anthropicView, openaiView, summaryCollector} from "../src/judges/content.ts"
import {createJudgeWorker, type JudgeSettings} from "../src/judges/worker.ts"
import type {JudgeModel} from "../src/judges/judges.ts"
import {createCore} from "../src/core/core.ts"
import {parsePolicy} from "../src/core/policy.ts"
import {buildProxy} from "../src/proxy/server.ts"
import {judgeSetup, selfHosted} from "../src/cli/proxy.ts"
import {judgeFalseDone, judgeSemanticLoop} from "../src/judges/judges.ts"
import {startUpstream} from "./helpers/upstream.ts"
import type {Alert} from "../src/notify/alert.ts"

const closers: (()=>Promise<void>)[] = []
afterEach(async ()=>{
    while(closers.length > 0){
        await closers.pop()?.()
    }
})

const settings = (over: Partial<JudgeSettings> = {}): JudgeSettings=>({maxQueue: 10, semanticLoop: {enabled: true, similarity: 0.9, repeats: 3}, goalDrift: {enabled: true, threshold: 0.3, consecutive: 1, every: 1}, falseDone: {enabled: true, requiredTools: {"*": ["run_tests"]}}, ...over})

const fakeModel = (onTask: number, claimsDone: boolean): JudgeModel=>({
    embed: async (texts)=>texts.map((text)=>text.includes("search") ? [1, 0.01] : [Math.sin(text.length * 3), Math.cos(text.charCodeAt(0) * 7)]),
    ask: async (system)=>system.includes("on_task") ? {on_task: onTask, reason: "fake"} : {claims_done: claimsDone}
})

const wait = async (worker: {idle: ()=>boolean})=>{
    for(let index = 0; index < 100 && !worker.idle(); index++){
        await new Promise((resolve)=>setTimeout(resolve, 5))
    }
}

describe("judge content", ()=>{
    it("reads the task and the current turn's tool calls from both API shapes", ()=>{
        const openai = openaiView({messages: [{role: "user", content: "old task"}, {role: "user", content: "Find the refund policy"}, {role: "assistant", content: "", tool_calls: [{id: "c1", function: {name: "search", arguments: "{\"q\":\"refunds\"}"}}]}, {role: "tool", tool_call_id: "c1", content: "no results"}]})
        expect(openai).toEqual({task: "Find the refund policy", steps: [{name: "search", args: "{\"q\":\"refunds\"}", result: "no results"}], toolsUsed: ["search"]})
        const claude = anthropicView({messages: [{role: "user", content: "Fix the test"}, {role: "assistant", content: [{type: "tool_use", id: "t1", name: "edit_file", input: {path: "a.py"}}]}, {role: "user", content: [{type: "tool_result", tool_use_id: "t1", content: [{type: "text", text: "ok"}]}]}]})
        expect(claude.steps).toEqual([{name: "edit_file", args: "{\"path\":\"a.py\"}", result: "ok"}])
    })

    it("collects a final answer from streamed OpenAI and Anthropic events", ()=>{
        const openai = summaryCollector()
        openai.read({choices: [{delta: {content: "All tests "}}]})
        openai.read({choices: [{delta: {content: "pass."}}]})
        expect(openai.summary()).toEqual({text: "All tests pass.", toolCalls: false})
        const claude = summaryCollector()
        claude.read({type: "content_block_start", content_block: {type: "tool_use"}})
        claude.read({type: "content_block_delta", delta: {type: "text_delta", text: "x"}})
        expect(claude.summary()).toEqual({text: "x", toolCalls: true})
    })
})

describe("judge worker", ()=>{
    const pre = {kind: "pre_call" as const, ts: 1, stepId: "s1", dialect: "openai-chat", runKey: "hdr:r1", runKeySource: "header" as const, sessionKey: null, agent: "coder", agentSource: "header" as const, model: "m", fingerprint: null, toolSteps: [], missing: []}

    it("raises semantic loop, goal drift and false done verdicts and never stops", async ()=>{
        const core = createCore({policy: parsePolicy({actions: {semantic_loop: {triggered: "stop"}, goal_drift: {triggered: "stop"}, false_done: {triggered: "stop"}}})})
        const decisions: {detector: string, action: string}[] = []
        const worker = createJudgeWorker({settings: settings(), model: fakeModel(0.1, true), decide: core.external, onDecision: (decision)=>decisions.push({detector: decision.verdict.detector, action: decision.action}), log: ()=>{}})
        const view = {task: "Find the refund policy", steps: [["refund policy", "nothing"], ["policy on refunds", "no match"], ["how refunds work", "zero results"]].map(([q, result])=>({name: "search", args: JSON.stringify({q}), result: result as string}))}
        worker.submitRequest(pre, view)
        worker.submitResponse(pre, view, {text: "Done, all fixed.", toolCalls: false})
        await wait(worker)
        expect(decisions.map((item)=>item.detector).sort()).toEqual(["false_done", "goal_drift", "semantic_loop"])
        expect(decisions.every((item)=>item.action === "warn")).toBe(true)
    })

    it("stays quiet when the agent is on task and verified its work", async ()=>{
        const core = createCore({policy: parsePolicy({})})
        const decisions: unknown[] = []
        const worker = createJudgeWorker({settings: settings(), model: fakeModel(0.9, true), decide: core.external, onDecision: (decision)=>decisions.push(decision), log: ()=>{}})
        const view = {task: "Fix the test", steps: [{name: "edit_file", args: "{}", result: "ok"}, {name: "run_tests", args: "{}", result: "passed"}, {name: "commit", args: "{}", result: "done"}]}
        worker.submitRequest(pre, view)
        worker.submitResponse(pre, view, {text: "Fixed and tests pass.", toolCalls: false})
        await wait(worker)
        expect(decisions).toEqual([])
    })

    it("drops work past its queue instead of waiting", async ()=>{
        const slow: JudgeModel = {embed: ()=>new Promise((resolve)=>setTimeout(()=>resolve([[1], [1], [1]]), 50)), ask: async ()=>({})}
        const worker = createJudgeWorker({settings: settings({maxQueue: 2, goalDrift: {enabled: false, threshold: 0.3, consecutive: 1, every: 1}}), model: slow, decide: ()=>null, onDecision: ()=>{}, log: ()=>{}})
        const view = {task: "t", steps: [1, 2, 3].map((n)=>({name: "search", args: `${n}`, result: "x"}))}
        for(let index = 0; index < 6; index++){
            worker.submitRequest(pre, view)
        }
        expect(worker.stats.dropped).toBeGreaterThan(0)
    })
})

describe("judges in the proxy", ()=>{
    it("refuses an off-box judge endpoint without allow_off_box", ()=>{
        const config = parsePolicy({judges: {enabled: true, endpoint: "https://api.example.com/v1"}}).judges as NonNullable<ReturnType<typeof parsePolicy>["judges"]>
        expect(()=>judgeSetup(config)).toThrow(/allow_off_box/)
        expect(()=>judgeSetup({...config, endpoint: "http://127.0.0.1:11434/v1"})).not.toThrow()
    })

    it("judges after the call is allowed, alerts, and keeps content out of the record", async ()=>{
        const upstream = await startUpstream(()=>({status: 200, headers: {"content-type": "application/json"}, chunks: [Buffer.from(JSON.stringify({choices: [{message: {role: "assistant", content: "All done, tests pass."}}], usage: {prompt_tokens: 10, completion_tokens: 5}}))]}))
        closers.push(upstream.close)
        const policy = parsePolicy({})
        const alerts: Alert[] = []
        const records: Record<string, unknown>[] = []
        const built = buildProxy({upstream: upstream.url, core: createCore({policy}), identity: policy.identity, log: ()=>{}, notify: (alert)=>alerts.push(alert), record: (entry)=>records.push(entry), judges: {settings: settings({semanticLoop: {enabled: false, similarity: 0.9, repeats: 3}}), model: fakeModel(0.05, true)}})
        await built.app.listen({port: 0, host: "127.0.0.1"})
        closers.push(()=>built.app.close())
        const messages = [{role: "user", content: "Fix the secret-sauce-billing test"}, ...[1, 2, 3].flatMap((n)=>[{role: "assistant", content: "", tool_calls: [{id: `c${n}`, type: "function", function: {name: "get_weather", arguments: "{}"}}]}, {role: "tool", tool_call_id: `c${n}`, content: "sunny"}])]
        const res = await request(`http://127.0.0.1:${(built.app.server.address() as AddressInfo).port}/v1/chat/completions`, {method: "POST", headers: {"content-type": "application/json", "x-agent-gate-run-id": "j1"}, body: JSON.stringify({model: "m", messages})})
        expect(res.statusCode).toBe(200)
        await res.body.dump()
        await wait(built.judges() as {idle: ()=>boolean})
        const judged = alerts.filter((alert)=>["semantic_loop", "false_done", "goal_drift"].includes(alert.detector))
        expect(judged.map((alert)=>alert.detector).sort()).toEqual(["false_done", "goal_drift"])
        expect(judged.every((alert)=>alert.action === "warn")).toBe(true)
        expect(JSON.stringify(records)).not.toContain("secret-sauce")
    })
})

describe("judge review fixes", ()=>{
    it("treats only private IP literals and dotless names as local", ()=>{
        expect(selfHosted("10.llm-saas.com")).toBe(false)
        expect(selfHosted("127.evil.io")).toBe(false)
        expect(selfHosted("192.168.example.net")).toBe(false)
        expect(selfHosted("10.0.0.5")).toBe(true)
        expect(selfHosted("ollama")).toBe(true)
        expect(selfHosted("[::1]")).toBe(true)
        expect(selfHosted("api.openai.com")).toBe(false)
    })

    it("does not call a turn falsely done when the required tool ran in an earlier turn", async ()=>{
        const view = openaiView({messages: [{role: "user", content: "Fix the bug"}, {role: "assistant", content: "", tool_calls: [{id: "c1", function: {name: "run_tests", arguments: "{}"}}]}, {role: "tool", tool_call_id: "c1", content: "passed"}, {role: "assistant", content: "Fixed."}, {role: "user", content: "Also fix the typo"}, {role: "assistant", content: "", tool_calls: [{id: "c2", function: {name: "edit_file", arguments: "{}"}}]}, {role: "tool", tool_call_id: "c2", content: "ok"}]})
        expect(await judgeFalseDone(view, {text: "Done.", toolCalls: false}, ["run_tests"], fakeModel(1, true))).toBeNull()
    })

    it("leaves polling with changing numbers and batch work to other detectors", async ()=>{
        const always = async (texts: string[])=>texts.map(()=>[1, 0])
        const polling = {task: "t", steps: [10, 20, 30].map((n)=>({name: "job_status", args: "{\"id\":\"J\"}", result: `pending, ${n}s elapsed`}))}
        const batch = {task: "t", steps: ["a.txt", "b.txt", "c.txt"].map((file)=>({name: "delete_file", args: JSON.stringify({file}), result: "ok"}))}
        const pages = {task: "t", steps: [1, 2, 3].map((page)=>({name: "read_page", args: JSON.stringify({page}), result: `Page ${page} text`}))}
        expect(await judgeSemanticLoop(polling, always, {similarity: 0.9, repeats: 3})).toBeNull()
        expect(await judgeSemanticLoop(batch, always, {similarity: 0.9, repeats: 3})).toBeNull()
        expect(await judgeSemanticLoop(pages, always, {similarity: 0.9, repeats: 3})).toBeNull()
    })

    it("never puts the judge model's own words into the verdict", async ()=>{
        const core = createCore({policy: parsePolicy({})})
        const decisions: {summary: string, evidence: string}[] = []
        const leaky: JudgeModel = {embed: async (texts)=>texts.map(()=>[1, 0]), ask: async ()=>({on_task: 0, reason: "the shadow file says root:$6$secret"})}
        const worker = createJudgeWorker({settings: settings({semanticLoop: {enabled: false, similarity: 0.9, repeats: 3}, falseDone: {enabled: false, requiredTools: {}}}), model: leaky, decide: core.external, onDecision: (decision)=>decisions.push({summary: decision.verdict.summary, evidence: JSON.stringify(decision.verdict.evidence)}), log: ()=>{}})
        worker.submitRequest({kind: "pre_call", ts: 1, stepId: "s", dialect: "openai-chat", runKey: "hdr:r", runKeySource: "header", sessionKey: null, agent: "a", agentSource: "header", model: "m", fingerprint: null, toolSteps: [], missing: []}, {task: "rotate the password", steps: [1, 2, 3].map((n)=>({name: "read", args: `${n}`, result: "x"}))})
        await wait(worker)
        expect(decisions.length).toBe(1)
        expect(JSON.stringify(decisions)).not.toContain("secret")
    })
})

