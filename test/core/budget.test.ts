import {describe, it, expect} from "vitest"
import fs from "node:fs"
import path from "node:path"
import {createCore} from "../../src/core/core.ts"
import {parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {buildPriceIndex} from "../../src/core/prices.ts"
import type {PostCallEvent, PreCallEvent} from "../../src/core/events.ts"
import {callEvents, fixture, fixturesRoot} from "../helpers/fixtures.ts"

const litellm = JSON.parse(fs.readFileSync(path.join(fixturesRoot, "litellm-prices/subset-edited/model_prices_and_context_window.json"), "utf8"))

const base = callEvents(fixture("openai-chat", "trace-headers"), 0)

const call = (index: number, overrides: Partial<PreCallEvent> = {}, ts = index * 1000)=>{
    const pre: PreCallEvent = {...base.pre, ts, stepId: `s${index}`, fingerprint: `fp${index}`, ...overrides}
    const post: PostCallEvent = {...base.post, ts: ts + 100, stepId: pre.stepId, fingerprint: pre.fingerprint, runKey: pre.runKey, sessionKey: pre.sessionKey, agent: pre.agent}
    return {pre, post}
}

const run = (policy: PolicyInput, calls: {pre: PreCallEvent, post: PostCallEvent}[], prices?: unknown)=>{
    const core = createCore({policy: parsePolicy(policy), prices: prices ? buildPriceIndex(prices) : undefined})
    const out = calls.map(({pre, post})=>{
        const decision = core.check(pre)
        if(decision.action !== "stop"){
            core.report(post)
        }
        return decision
    })
    return {core, out}
}

const budgetLevels = (decisions: ReturnType<typeof run>["out"])=>{
    return decisions.map((decision)=>{
        const found = decision.decisions.filter((item)=>item.verdict.detector === "budget_overrun")
        if(found.length === 0){
            return decision.action === "stop" ? "denied" : "-"
        }
        return found.map((item)=>`${item.verdict.signal}:${item.verdict.level}:${item.action}`).join("+")
    })
}

describe("budget overrun: per run", ()=>{
    it("approaches at 80% of the model-call cap and stops the call past it", ()=>{
        const {out} = run({caps: {run: {model_calls: 5}}}, [1, 2, 3, 4, 5, 6, 7].map((index)=>call(index)))
        expect(budgetLevels(out)).toEqual(["-", "-", "-", "run.model_calls:approaching:warn", "run.model_calls:approaching:warn", "run.model_calls:triggered:stop", "denied"])
        expect(out[5]!.refusal).toMatchObject({detector: "budget_overrun", scope: "run", key: base.pre.runKey})
        expect(out[3]!.decisions[0]!.notify).toBe(true)
        expect(out[4]!.decisions[0]!.notify).toBe(false)
    })

    it("stops a run that has gone on longer than its wall-clock cap", ()=>{
        const {out} = run({caps: {run: {wall_clock_s: 60}}}, [call(1, {}, 0), call(2, {}, 50_000), call(3, {}, 61_000)])
        expect(budgetLevels(out)).toEqual(["-", "run.wall_clock_s:approaching:warn", "run.wall_clock_s:triggered:stop"])
    })

    it("prices recorded usage from a LiteLLM table and stops one call late, after the spend lands", ()=>{
        const calls = [1, 2, 3, 4].map((index)=>call(index, {model: "gpt-4o"}))
        for(const item of calls){
            item.post = {...item.post, model: "gpt-4o", usage: {inputTokens: 10000, outputTokens: 1000}}
        }
        const {out, core} = run({caps: {run: {spend_usd: 0.1}}}, calls, litellm)
        expect(budgetLevels(out)).toEqual(["-", "-", "-", "run.spend_usd:triggered:stop"])
        expect(core.runSnapshot(base.pre.runKey, 4000)?.spendUsd).toBeCloseTo(0.105, 6)
    })

    it("counts a stream's usage only when the stream sends it", ()=>{
        const core = createCore({policy: parsePolicy({}), prices: buildPriceIndex({"llama3.2:3b": {input_cost_per_token: 0.001, output_cost_per_token: 0.002}})})
        const withUsage = callEvents(fixture("openai-chat", "plain-chat-streamed-usage"), 0, fixture("openai-chat", "trace-headers").meta.headers)
        const without = callEvents(fixture("openai-chat", "plain-chat-streamed"), 1000, fixture("openai-chat", "trace-headers").meta.headers)
        core.check(withUsage.pre)
        expect(core.report(withUsage.post)).toEqual({costUsd: 0.035 + 0.006, priced: true, unmeasured: null, fallbackPrice: false})
        core.check(without.pre)
        expect(core.report(without.post)).toEqual({costUsd: 0, priced: false, unmeasured: "no_usage", fallbackPrice: false})
        expect(core.runSnapshot(withUsage.pre.runKey, 2000)).toMatchObject({modelCalls: 2, inputTokens: 35, outputTokens: 3, unpricedCalls: 1})
    })

    it("caps a run-scoped verdict on a prefix-hash key at warn", ()=>{
        const {out} = run({caps: {run: {model_calls: 2}}}, [1, 2, 3].map((index)=>call(index, {runKey: "prefix:abc", runKeySource: "prefix_hash"})))
        expect(out[2]!.action).toBe("warn")
        expect(out[2]!.decisions[0]!.verdict).toMatchObject({level: "triggered", degraded: true, missing: ["run_key"]})
    })

    it("uses per-agent caps from policy", ()=>{
        const agent = base.pre.agent
        const {out} = run({agents: {[agent]: {name: "fixture_bot", caps: {run: {model_calls: 2}}}}}, [1, 2, 3].map((index)=>call(index)))
        expect(out[2]!.action).toBe("stop")
    })

    it("counts tool calls in the history against the run's tool-call cap", ()=>{
        const steps = Array.from({length: 11}, (_, index)=>({id: `t${index}`, name: `tool${index}`, argsHash: `a${index}`, resultHash: `r${index}`}))
        const {out} = run({caps: {run: {tool_calls: 10}}}, [call(1, {toolSteps: steps})])
        expect(budgetLevels(out)).toEqual(["run.tool_calls:triggered:stop"])
    })
})

describe("budget overrun: per session and per agent", ()=>{
    it("stops a session that keeps retrying across runs, and refuses its other runs", ()=>{
        const calls = [1, 2, 3, 4, 5].map((index)=>call(index, {runKey: `trace:turn${index}`}))
        const {out, core} = run({caps: {session: {model_calls: 3, window_s: 60}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "-", "session.model_calls:approaching:warn", "session.model_calls:triggered:stop", "denied"])
        expect(core.denied()[0]).toMatchObject({scope: "session", key: "session_fixture01"})
    })

    it("forgets session calls that fall out of the rolling window", ()=>{
        const calls = [call(1, {runKey: "trace:a"}, 0), call(2, {runKey: "trace:b"}, 1000), call(3, {runKey: "trace:c"}, 2000), call(4, {runKey: "trace:d"}, 200_000)]
        const {out} = run({caps: {session: {model_calls: 3, window_s: 60}}}, calls)
        expect(out[3]!.action).toBe("allow")
    })

    it("stops a named agent whose spend across many runs passes its rolling cap", ()=>{
        const calls = [1, 2, 3].map((index)=>call(index, {runKey: `trace:run${index}`, sessionKey: null, model: "gpt-4o"}))
        for(const item of calls){
            item.post = {...item.post, model: "gpt-4o", sessionKey: null, usage: {inputTokens: 20000, outputTokens: 0}}
        }
        const {out} = run({caps: {agent: {spend_usd: 0.1}}, agents: {[base.pre.agent]: {name: "fixture_bot"}}}, calls, litellm)
        expect(budgetLevels(out)).toEqual(["-", "-", "agent.spend_usd:triggered:stop"])
        expect(out[2]!.refusal).toMatchObject({scope: "agent", key: base.pre.agent})
    })
})

describe("price table", ()=>{
    it("reads LiteLLM's format and matches provider-prefixed and tagged model names", ()=>{
        const prices = buildPriceIndex(litellm)
        expect(prices.price("gpt-4o")).toEqual({input: 2.5e-6, output: 1e-5, cachedInput: 1.25e-6, cacheWriteInput: null})
        expect(prices.price("openai/gpt-4o")).toEqual({input: 2.5e-6, output: 1e-5, cachedInput: 1.25e-6, cacheWriteInput: null})
        expect(prices.price("llama3.1:8b")).toEqual({input: 0, output: 0, cachedInput: null, cacheWriteInput: null})
        expect(prices.price("no-such-model")).toBeNull()
        expect(prices.price("sample_spec")).toBeNull()
        expect(prices.price(null)).toBeNull()
    })
})

const withUsage = (index: number, usage: PostCallEvent["usage"], overrides: Partial<PreCallEvent> = {})=>{
    const item = call(index, overrides)
    return {pre: item.pre, post: {...item.post, usage}}
}

describe("budget overrun: token caps", ()=>{
    it("stops a run once its tokens reach the cap, with no price table", ()=>{
        const calls = [1, 2, 3, 4].map((index)=>withUsage(index, {inputTokens: 400, outputTokens: 100}))
        const {out} = run({caps: {run: {total_tokens: 1200}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "-", "run.total_tokens:approaching:warn", "run.total_tokens:triggered:stop"])
        expect(out[3]!.refusal).toMatchObject({detector: "budget_overrun", signal: "run.total_tokens", scope: "run"})
        expect(out[3]!.refusal!.summary).toContain("1,200")
    })

    it("does not count cache reads against the token cap", ()=>{
        const calls = [1, 2, 3, 4, 5].map((index)=>withUsage(index, {inputTokens: 10000, outputTokens: 100, cachedInputTokens: 9900}))
        const {out} = run({caps: {run: {total_tokens: 1000}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "-", "-", "-", "run.total_tokens:approaching:warn"])
    })

    it("caps input and output tokens separately when asked", ()=>{
        const calls = [1, 2, 3].map((index)=>withUsage(index, {inputTokens: 10, outputTokens: 600}))
        const {out} = run({caps: {run: {output_tokens: 1000}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "run.output_tokens:approaching:warn", "run.output_tokens:triggered:stop"])
    })

    it("counts a session's tokens across runs in its window", ()=>{
        const calls = [1, 2, 3].map((index)=>withUsage(index, {inputTokens: 500, outputTokens: 0}, {runKey: `hdr:run-${index}`, runKeySource: "header", sessionKey: "sess-1"}))
        const {out} = run({caps: {session: {total_tokens: 1000}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "-", "session.total_tokens:triggered:stop"])
    })

    it("stops a named agent at its token cap and only warns about an unnamed one", ()=>{
        const named = [1, 2, 3].map((index)=>withUsage(index, {inputTokens: 500, outputTokens: 0}, {runKey: `hdr:n-${index}`, runKeySource: "header", agent: "billing", agentSource: "header"}))
        expect(budgetLevels(run({caps: {agent: {total_tokens: 1000}}}, named).out)).toEqual(["-", "-", "agent.total_tokens:triggered:stop"])
        const unnamed = [1, 2, 3].map((index)=>withUsage(index, {inputTokens: 500, outputTokens: 0}, {runKey: `hdr:u-${index}`, runKeySource: "header", agent: "sp:abc", agentSource: "system_prompt"}))
        expect(budgetLevels(run({caps: {agent: {total_tokens: 1000}}}, unnamed).out)).toEqual(["-", "-", "agent.total_tokens:triggered:warn"])
    })

    it("lets an agent override raise its run token cap", ()=>{
        const calls = [1, 2, 3].map((index)=>withUsage(index, {inputTokens: 900, outputTokens: 100}, {agent: "coder", agentSource: "header"}))
        const {out} = run({caps: {run: {total_tokens: 1500}}, agents: {coder: {caps: {run: {total_tokens: 100000}}}}}, calls)
        expect(budgetLevels(out)).toEqual(["-", "-", "-"])
    })
})
