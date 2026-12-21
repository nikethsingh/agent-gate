import {describe, it, expect} from "vitest"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {baseline, baselineYaml} from "../../src/cli/baseline.ts"
import {buildPriceIndex} from "../../src/core/prices.ts"
import type {PreCallEvent, PostCallEvent} from "../../src/core/events.ts"

const pre = (over: Partial<PreCallEvent>): PreCallEvent=>({kind: "pre_call", ts: 1000, stepId: "s", dialect: "openai-chat", runKey: "hdr:r1", runKeySource: "header", sessionKey: null, agent: "writer", agentSource: "header", model: "m", fingerprint: null, toolSteps: [], missing: [], ...over})
const post = (event: PreCallEvent, tokens: number): PostCallEvent=>({kind: "post_call", ts: event.ts + 10, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: event.sessionKey, agent: event.agent, agentSource: event.agentSource, model: "m", fingerprint: null, status: 200, ok: true, usage: {inputTokens: tokens, outputTokens: 0}, durationMs: 10})

const levelOf = (decision: ReturnType<ReturnType<typeof createCore>["check"]>, detector: string)=>decision.decisions.filter((item)=>item.verdict.detector === detector).map((item)=>`${item.verdict.level}:${item.action}`).join("") || "-"

describe("cost velocity", ()=>{
    it("is off until a step budget is learned", ()=>{
        const core = createCore({policy: parsePolicy({})})
        const seen: string[] = []
        for(let index = 0; index < 6; index++){
            const event = pre({stepId: `s${index}`, ts: 1000 + index * 100})
            seen.push(levelOf(core.check(event), "cost_velocity"))
            core.report(post(event, 50000))
        }
        expect(seen.every((level)=>level === "-")).toBe(true)
    })

    it("warns only after several expensive steps in a row, one call late", ()=>{
        const core = createCore({policy: parsePolicy({agents: {writer: {cost_velocity: {tokens_per_step: 2000}}}})})
        const sizes = [500, 5000, 600, 5000, 5000, 5000, 5000]
        const seen: string[] = []
        sizes.forEach((tokens, index)=>{
            const event = pre({stepId: `s${index}`, ts: 1000 + index * 100})
            seen.push(levelOf(core.check(event), "cost_velocity"))
            core.report(post(event, tokens))
        })
        expect(seen).toEqual(["-", "-", "-", "-", "-", "approaching:observe", "triggered:warn"])
    })
})

describe("ping-pong", ()=>{
    const bounce = (policy: PolicyInput, count: number, session: string | null = "sess-1")=>{
        const core = createCore({policy: parsePolicy(policy)})
        return Array.from({length: count}, (_, index)=>levelOf(core.check(pre({stepId: `p${index}`, ts: 1000 + index * 1000, runKey: `hdr:r${index}`, sessionKey: session, agent: index % 2 === 0 ? "writer" : "reviewer"})), "ping_pong"))
    }

    it("is off by default, because agents taking turns is usually design, not a loop", ()=>{
        expect(bounce({}, 10).every((level)=>level === "-")).toBe(true)
    })

    it("approaches at five handoffs and triggers at six between the same two agents in one session when turned on", ()=>{
        const seen = bounce({ping_pong: {enabled: true, scope: "session"}}, 8)
        expect(seen.slice(0, 5)).toEqual(["-", "-", "-", "-", "-"])
        expect(seen[5]).toBe("approaching:observe")
        expect(seen[6]).toBe("triggered:warn")
    })

    it("leaves a pipeline of different agents alone", ()=>{
        const core = createCore({policy: parsePolicy({ping_pong: {enabled: true}})})
        const agents = ["planner", "researcher", "writer", "reviewer", "publisher", "planner", "researcher", "writer"]
        const seen = agents.map((agent, index)=>levelOf(core.check(pre({stepId: `q${index}`, ts: 1000 + index, sessionKey: "s2", agent})), "ping_pong"))
        expect(seen.every((level)=>level === "-")).toBe(true)
    })

    it("forgets handoffs older than the window", ()=>{
        const core = createCore({policy: parsePolicy({ping_pong: {enabled: true, scope: "session", window_s: 5}})})
        const seen = Array.from({length: 10}, (_, index)=>levelOf(core.check(pre({stepId: `w${index}`, ts: 1000 + index * 3000, sessionKey: "s3", agent: index % 2 === 0 ? "a" : "b"})), "ping_pong"))
        expect(seen.every((level)=>level === "-")).toBe(true)
    })

    it("can stop the shared session when promoted", ()=>{
        const seen = bounce({ping_pong: {enabled: true, scope: "session"}, actions: {ping_pong: {triggered: "stop"}}}, 7)
        expect(seen[6]).toBe("triggered:stop")
    })
})

describe("guessed data never stops", ()=>{
    it("marks cost velocity degraded when the expensive steps were only estimated", ()=>{
        const core = createCore({policy: parsePolicy({cost_velocity: {tokens_per_step: 500}, actions: {cost_velocity: {triggered: "stop"}}})})
        const seen: string[] = []
        for(let index = 0; index < 5; index++){
            const event = pre({stepId: `e${index}`, ts: 1000 + index * 100})
            seen.push(levelOf(core.check(event), "cost_velocity"))
            core.report({...post(event, 0), usage: null, estimatedInputTokens: 2000})
        }
        expect(seen).toContain("triggered:warn")
        expect(seen).not.toContain("triggered:stop")
    })

    it("marks ping-pong degraded between agents known only by their system prompt", ()=>{
        const core = createCore({policy: parsePolicy({ping_pong: {enabled: true}, actions: {ping_pong: {triggered: "stop"}}})})
        const seen = Array.from({length: 8}, (_, index)=>levelOf(core.check(pre({stepId: `g${index}`, ts: 1000 + index, agent: index % 2 === 0 ? "sp:aaa" : "sp:bbb", agentSource: "system_prompt"})), "ping_pong"))
        expect(seen).toContain("triggered:warn")
        expect(seen).not.toContain("triggered:stop")
    })
})

describe("baseline", ()=>{
    const recordFor = (agent: string, runs: number, calls: number, loopRuns = 0)=>{
        const lines: string[] = []
        for(let run = 0; run < runs; run++){
            for(let call = 0; call < calls + (run < loopRuns ? 20 : 0); call++){
                const ts = run * 100000 + call * 1000
                const runKey = `hdr:${agent}-${run}`
                const looping = run < loopRuns
                const toolSteps = looping ? Array.from({length: call}, (_, index)=>({id: `t${index}`, name: "check", argsHash: "a", resultHash: "r"})) : []
                lines.push(JSON.stringify({kind: "pre_call", ts, stepId: `${runKey}-${call}`, dialect: "openai-chat", runKey, runKeySource: "header", sessionKey: null, agent, agentSource: "header", model: "gpt-test", fingerprint: null, toolSteps, missing: []}))
                lines.push(JSON.stringify({kind: "post_call", ts: ts + 500, stepId: `${runKey}-${call}`, runKey, runKeySource: "header", sessionKey: null, agent, agentSource: "header", model: "gpt-test", fingerprint: null, status: 200, ok: true, usage: {inputTokens: 1000 + call * 100, outputTokens: 50}, durationMs: 500}))
            }
        }
        return lines.join("\n")
    }

    it("learns caps from clean runs, leaves out flagged ones and skips agents with too few runs", ()=>{
        const result = baseline([{file: "a.jsonl", text: recordFor("support", 25, 6, 3)}, {file: "b.jsonl", text: recordFor("rare", 4, 3)}], {policy: parsePolicy({}), prices: buildPriceIndex({"gpt-test": {input_cost_per_token: 0.000001, output_cost_per_token: 0.000002}})})
        const support = result.agents.find((item)=>item.agent === "support")
        expect(support?.runs).toBe(22)
        expect(support?.excluded).toBe(3)
        expect(support?.caps.model_calls).toBe(9)
        expect(support?.cost_velocity.usd_per_step).toBeGreaterThan(0)
        expect(result.skipped.map((item)=>item.agent)).toEqual(["rare"])
        const yaml = baselineYaml(result)
        expect(yaml).toContain("# rare: skipped")
        expect(yaml).toContain("support:")
    })
})
