import {describe, it, expect} from "vitest"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import type {Decision, PostCallEvent, PreCallEvent, ToolStep} from "../../src/core/events.ts"
import {caseEvents, callEvents, fixture, type CallEvents} from "../helpers/fixtures.ts"

const promoted: PolicyInput = {actions: {exact_loop: {approaching: "warn", triggered: "stop"}}}

const replay = (calls: CallEvents[], policy: PolicyInput = {})=>{
    const core = createCore({policy: parsePolicy(policy)})
    const results: {decision: Decision, reached: boolean}[] = []
    for(const {pre, post} of calls){
        const decision = core.check(pre)
        const reached = decision.action !== "stop"
        if(reached){
            core.report(post)
        }
        results.push({decision, reached})
    }
    return {core, results}
}

const loopLevels = (results: {decision: Decision}[])=>{
    return results.map(({decision})=>{
        const found = decision.decisions.filter((item)=>item.verdict.detector === "exact_loop")
        return found.length === 0 ? (decision.action === "stop" ? "denied" : "-") : found.map((item)=>item.verdict.level).join("+")
    })
}

const failed = (post: PostCallEvent, status: number): PostCallEvent=>({...post, status, ok: false, usage: null})

const withSteps = (pre: PreCallEvent, steps: ToolStep[], ts: number): PreCallEvent=>({...pre, ts, stepId: `s${ts}`, fingerprint: `fp${ts}`, toolSteps: steps})

const step = (id: string, name: string, args: string | null, result: string | null): ToolStep=>({id, name, argsHash: args, resultHash: result})

describe("exact loop: request fingerprint", ()=>{
    it("in shadow mode, on the recorded draft loop, approaches at call 2, triggers at call 3 and only warns", ()=>{
        const {results} = replay(caseEvents("openai-chat", "draft-loop"), {shadow: true})
        expect(loopLevels(results).slice(0, 4)).toEqual(["-", "approaching", "triggered", "triggered"])
        expect(results.every(({reached})=>reached)).toBe(true)
        const triggered = results[2]!.decision.decisions.find((item)=>item.verdict.level === "triggered")!
        expect(triggered.action).toBe("warn")
        expect(triggered.verdict).toMatchObject({signal: "request_fingerprint", scope: "run", degraded: false})
        expect(triggered.verdict.evidence.occurrences).toBe(3)
    })

    it("once promoted to stop, refuses call 3 and every later call of the run, so two reach the model", ()=>{
        const calls = caseEvents("openai-chat", "draft-loop")
        const {core, results} = replay(calls, promoted)
        expect(results.filter(({reached})=>reached)).toHaveLength(2)
        expect(results[2]!.decision.action).toBe("stop")
        expect(results[2]!.decision.refusal?.firstBadStep).toBe(calls[1]!.pre.stepId)
        expect(results.slice(3).every(({decision})=>decision.action === "stop" && decision.decisions.length === 0)).toBe(true)
        expect(core.denied()).toHaveLength(1)
        expect(core.denied()[0]).toMatchObject({scope: "run", key: calls[0]!.pre.runKey})
    })

    it("stays silent on a retry after 429s that then succeeds", ()=>{
        const {pre, post} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const calls = [
            {pre, post: failed(post, 429)},
            {pre: {...pre, ts: 2000}, post: failed(post, 429)},
            {pre: {...pre, ts: 3000}, post}
        ]
        const {results} = replay(calls, promoted)
        expect(results.every(({decision})=>decision.decisions.length === 0)).toBe(true)
    })

    it("stays silent when a client times out, the call is aborted, and the client resends", ()=>{
        const {pre, post} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const calls = [
            {pre, post: failed(post, 0)},
            {pre: {...pre, ts: 61000}, post}
        ]
        const {results} = replay(calls, promoted)
        expect(results.every(({decision})=>decision.decisions.length === 0)).toBe(true)
    })

    it("stays silent on identical requests sent in parallel before any returns", ()=>{
        const {pre, post} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const core = createCore({policy: parsePolicy(promoted)})
        const decisions = [core.check(pre), core.check({...pre, ts: 1001}), core.check({...pre, ts: 1002})]
        expect(decisions.every((decision)=>decision.decisions.length === 0)).toBe(true)
        core.report(post)
        core.report({...post, ts: 1500})
        core.report({...post, ts: 1600})
    })

    it("stays silent on a long honest run of 200 different requests", ()=>{
        const item = fixture("openai-chat", "trace-headers")
        const {pre, post} = callEvents(item, 1000)
        const calls = Array.from({length: 200}, (_, index)=>({pre: {...pre, ts: 1000 + index * 500, fingerprint: `different-${index}`}, post: {...post, ts: 1200 + index * 500, fingerprint: `different-${index}`}}))
        const {results} = replay(calls, promoted)
        expect(results.every(({decision})=>decision.decisions.every((item)=>item.verdict.detector !== "exact_loop"))).toBe(true)
    })

    it("keeps identical warm-up calls in different runs apart", ()=>{
        const {pre, post} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const calls = [1, 2, 3, 4].map((index)=>({pre: {...pre, ts: index * 1000, runKey: `trace:${index}`}, post: {...post, ts: index * 1000 + 100, runKey: `trace:${index}`}}))
        const {results} = replay(calls, promoted)
        expect(results.every(({decision})=>decision.decisions.length === 0)).toBe(true)
    })

    it("caps a verdict on a prefix-hash run key at warn, even when two users ask the same question", ()=>{
        const item = fixture("openai-chat", "plain-chat")
        const calls = [0, 1, 2].map((index)=>callEvents(item, 1000 + index * 1000))
        expect(calls[0]!.pre.runKeySource).toBe("prefix_hash")
        const {results} = replay(calls, promoted)
        const last = results[2]!.decision
        expect(last.action).toBe("warn")
        expect(last.decisions[0]!.verdict).toMatchObject({degraded: true, missing: ["run_key"], level: "triggered"})
    })
})

describe("exact loop: repeated tool calls in the history", ()=>{
    it("on the recorded tool loop, approaches with two identical lookups and triggers with three", ()=>{
        const {results} = replay(caseEvents("openai-chat", "tool-loop"))
        expect(loopLevels(results)).toEqual(["-", "-", "approaching", "triggered"])
        const verdict = results[3]!.decision.decisions[0]!.verdict
        expect(verdict).toMatchObject({signal: "tool_consecutive", degraded: false})
        expect(verdict.evidence).toMatchObject({tool: "lookup_order", consecutive: 3})
        expect(verdict.firstBadStep).toMatch(/^call_/)
    })

    it("reads the streamed recording the same way", ()=>{
        const {results} = replay(caseEvents("openai-chat", "tool-loop-streamed"))
        expect(loopLevels(results)).toEqual(["-", "-", "approaching", "triggered"])
    })

    it("stays silent on the recorded polling agent, whose results change, plain and streamed", ()=>{
        for(const name of ["tool-poll", "tool-poll-streamed"]){
            const {results} = replay(caseEvents("openai-chat", name), promoted)
            expect(results.every(({decision})=>decision.decisions.length === 0)).toBe(true)
        }
    })

    it("fires on polling whose result never changes, and an exemption keeps that agent running", ()=>{
        const {pre} = callEvents(fixture("openai-chat", "tool-poll", 4), 1000)
        const pending = pre.toolSteps!.map((item, index)=>({...item, resultHash: "same-pending", id: `p${index}`}))
        const core = createCore({policy: parsePolicy(promoted)})
        expect(core.check(withSteps(pre, pending.slice(0, 3), 1000)).action).toBe("stop")
        const exempt = createCore({policy: parsePolicy({...promoted, exempt: [{agent: pre.agent, detectors: ["exact_loop"]}]})})
        const decision = exempt.check(withSteps(pre, pending.slice(0, 3), 1000))
        expect(decision.action).toBe("observe")
        expect(decision.decisions[0]!.verdict.level).toBe("triggered")
    })

    it("stays silent when a repeated call is interleaved with calls that make progress", ()=>{
        const {pre} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const steps: ToolStep[] = []
        const levels: string[] = []
        const core = createCore({policy: parsePolicy({})})
        for(let index = 0; index < 9; index++){
            steps.push(index % 2 === 0 ? step(`a${index}`, "search", "q1", "r1") : step(`b${index}`, "open", `doc${index}`, `body${index}`))
            const decision = core.check(withSteps(pre, [...steps], 1000 + index))
            levels.push(decision.decisions.filter((item)=>item.verdict.detector === "exact_loop").map((item)=>`${item.verdict.signal}:${item.verdict.level}`).join("+") || "-")
        }
        expect(levels.every((level)=>level === "-")).toBe(true)
    })

    it("marks a verdict degraded and caps it at warn when tool results are missing", ()=>{
        const {pre} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const steps = [step("t1", "lookup_order", null, null), step("t2", "lookup_order", null, null), step("t3", "lookup_order", null, null)]
        const decision = createCore({policy: parsePolicy(promoted)}).check(withSteps(pre, steps, 1000))
        expect(decision.action).toBe("warn")
        expect(decision.decisions[0]!.verdict).toMatchObject({degraded: true, missing: ["tool_arguments", "tool_results"]})
    })

    it("goes quiet once the agent moves on to a different call", ()=>{
        const {pre} = callEvents(fixture("openai-chat", "trace-headers"), 1000)
        const steps = [step("t1", "lookup", "a", "[]"), step("t2", "lookup", "a", "[]"), step("t3", "escalate", "a", "ok")]
        expect(createCore({policy: parsePolicy(promoted)}).check(withSteps(pre, steps, 1000)).decisions).toEqual([])
    })
})
