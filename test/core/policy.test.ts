import {describe, it, expect} from "vitest"
import {createCore} from "../../src/core/core.ts"
import {actionFor, defaultPolicy, parsePolicy} from "../../src/core/policy.ts"
import type {PostCallEvent, PreCallEvent, Verdict} from "../../src/core/events.ts"
import {callEvents, fixture} from "../helpers/fixtures.ts"

const base = callEvents(fixture("openai-chat", "trace-headers"), 0)

const repeat = (ts: number, overrides: Partial<PreCallEvent> = {})=>{
    const pre: PreCallEvent = {...base.pre, ts, stepId: `s${ts}`, ...overrides}
    const post: PostCallEvent = {...base.post, ts: ts + 10, stepId: pre.stepId, runKey: pre.runKey, fingerprint: pre.fingerprint}
    return {pre, post}
}

const verdict = (overrides: Partial<Verdict> = {}): Verdict=>({
    detector: "exact_loop", level: "triggered", signal: "request_fingerprint", scope: "run", key: "trace:1", runKey: "trace:1", sessionKey: null, agent: "sp:a", stepId: "s", firstBadStep: null, ts: 0, degraded: false, missing: [], summary: "x", evidence: {}, ...overrides
})

const loopUntilStop = (core: ReturnType<typeof createCore>, start: number, runKey = base.pre.runKey)=>{
    for(let index = 0; index < 3; index++){
        const {pre, post} = repeat(start + index * 1000, {runKey})
        const decision = core.check(pre)
        if(decision.action === "stop"){
            return decision
        }
        core.report(post)
    }
    throw new Error("loop was not stopped")
}

describe("policy", ()=>{
    it("ships caps stopping, the exact loop warning, and shadow mode off", ()=>{
        const policy = defaultPolicy()
        expect(policy.actions.budget_overrun).toEqual({approaching: "warn", triggered: "stop"})
        expect(policy.actions.exact_loop).toEqual({approaching: "observe", triggered: "warn"})
        expect(policy.shadow).toBe(false)
        expect(policy.caps.run).toEqual({model_calls: 200, wall_clock_s: 1800, spend_usd: 50, tool_calls: 5000, total_tokens: 20000000})
        expect(policy.caps.session).toEqual({window_s: 3600, model_calls: 3000, spend_usd: 100})
        expect(policy.caps.agent).toEqual({window_s: 86400, spend_usd: 500})
        expect(policy.exact_loop).toEqual({request_repeats: 3, tool_consecutive: 3, tool_window: 10, tool_window_repeats: 5, ignore_tools: []})
    })

    it("rejects unknown keys and unknown actions", ()=>{
        expect(()=>parsePolicy({actions: {exact_loop: {triggered: "nudge"}}})).toThrow()
        expect(()=>parsePolicy({caps: {run: {modelCalls: 5}}})).toThrow()
        expect(()=>parsePolicy({exempt: [{detectors: ["exact_loop"]}]})).toThrow()
    })

    it("promotes a detector for one named agent only", ()=>{
        const policy = parsePolicy({agents: {"sp:a": {name: "drafter", actions: {exact_loop: {triggered: "stop"}}}}})
        expect(actionFor(policy, verdict())).toBe("stop")
        expect(actionFor(policy, verdict({agent: "sp:b"}))).toBe("warn")
    })

    it("turns every stop into a warning in shadow mode, and leaves observe alone", ()=>{
        const policy = parsePolicy({shadow: true, agents: {"sp:a": {actions: {exact_loop: {approaching: "observe"}}}}})
        expect(actionFor(policy, verdict())).toBe("warn")
        expect(actionFor(policy, verdict({detector: "budget_overrun"}))).toBe("warn")
        expect(actionFor(policy, verdict({level: "approaching"}))).toBe("observe")
    })

    it("caps degraded verdicts at warn whatever the policy says", ()=>{
        const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}})
        expect(actionFor(policy, verdict({degraded: true}))).toBe("warn")
    })

    it("applies exemptions by agent name, by run key and by detector", ()=>{
        const policy = parsePolicy({actions: {exact_loop: {triggered: "stop"}}, agents: {"sp:a": {name: "poller"}}, exempt: [{agent: "poller", detectors: ["exact_loop"]}, {run: "trace:batch"}]})
        expect(actionFor(policy, verdict())).toBe("observe")
        expect(actionFor(policy, verdict({agent: "sp:b", runKey: "trace:batch", detector: "budget_overrun"}))).toBe("observe")
        expect(actionFor(policy, verdict({agent: "sp:b"}))).toBe("stop")
    })
})

describe("deny, clear and expiry", ()=>{
    const promoted = {actions: {exact_loop: {triggered: "stop" as const}}, deny_ttl_s: 60}

    it("keeps a stopped run denied while it keeps retrying, then lets it through after the deny expires", ()=>{
        const core = createCore({policy: parsePolicy(promoted)})
        loopUntilStop(core, 0)
        expect(core.check(repeat(50_000).pre).action).toBe("stop")
        expect(core.check(repeat(100_000).pre).action).toBe("stop")
        expect(core.check(repeat(161_000, {fingerprint: "changed"}).pre).action).toBe("allow")
        expect(core.check(repeat(162_000).pre).action).toBe("stop")
    })

    it("lets an operator clear a deny by run key, with or without its scope", ()=>{
        const core = createCore({policy: parsePolicy(promoted)})
        loopUntilStop(core, 0)
        expect(core.clear(base.pre.runKey)).toEqual([`run:${base.pre.runKey}`])
        expect(core.denied()).toEqual([])
        loopUntilStop(core, 10_000, "trace:other")
        expect(core.clear("run:trace:other")).toEqual(["run:trace:other"])
        expect(core.clear("trace:never")).toEqual([])
    })

    it("lets an operator clear a deny by the plain run id the client sent", ()=>{
        const core = createCore({policy: parsePolicy(promoted)})
        loopUntilStop(core, 0, "hdr:demo-run-1")
        expect(core.clear("demo-run-1")).toEqual(["run:hdr:demo-run-1"])
        expect(core.denied()).toEqual([])
        expect(core.clear("demo-run-1")).toEqual([])
    })

    it("does not count a refused call as a model call", ()=>{
        const core = createCore({policy: parsePolicy(promoted)})
        loopUntilStop(core, 0)
        expect(core.runSnapshot(base.pre.runKey, 5000)?.modelCalls).toBe(2)
    })
})

describe("deduplication", ()=>{
    it("notifies a verdict once per cooldown window", ()=>{
        const core = createCore({policy: parsePolicy({cooldown_s: 60, caps: {run: {model_calls: 10}}})})
        const notes: boolean[] = []
        for(let index = 0; index < 10; index++){
            const {pre, post} = repeat(index * 1000, {fingerprint: `f${index}`})
            const decision = core.check(pre)
            core.report(post)
            for(const item of decision.decisions){
                notes.push(item.notify)
            }
        }
        expect(notes).toEqual([true, false, false])
        const later = core.check(repeat(120_000, {fingerprint: "late"}).pre)
        expect(later.decisions.map((item)=>item.notify)).toEqual([true])
    })
})

describe("state bounds", ()=>{
    it("keeps at most max_runs runs and max_fingerprints_per_run fingerprints", ()=>{
        const core = createCore({policy: parsePolicy({limits: {max_runs: 50, max_fingerprints_per_run: 4}})})
        for(let index = 0; index < 200; index++){
            const {pre, post} = repeat(index, {runKey: `trace:${index}`})
            core.check(pre)
            core.report(post)
        }
        expect(core.stats().runs).toBe(50)
        for(let index = 0; index < 10; index++){
            const {pre, post} = repeat(1000 + index, {runKey: "trace:many", fingerprint: `f${index}`})
            core.check(pre)
            core.report(post)
        }
        const first = repeat(2000, {runKey: "trace:many", fingerprint: "f0"})
        core.check(first.pre)
        core.report(first.post)
        expect(core.check(repeat(3000, {runKey: "trace:many", fingerprint: "f0"}).pre).decisions.map((item)=>item.verdict.level)).toEqual(["approaching"])
    })

    it("forgets idle runs after run_ttl_s", ()=>{
        const core = createCore({policy: parsePolicy({run_ttl_s: 10})})
        core.check(repeat(0).pre)
        core.report(repeat(0).post)
        core.check(repeat(30_000, {runKey: "trace:later"}).pre)
        expect(core.runSnapshot(base.pre.runKey, 30_000)).toBeNull()
    })
})
