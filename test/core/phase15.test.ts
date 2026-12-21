import {describe, it, expect} from "vitest"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import * as anthropic from "../../src/proxy/dialects/anthropic-messages.ts"
import {createCore} from "../../src/core/core.ts"
import {defaultPolicy, parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {buildPriceIndex, slimPrices} from "../../src/core/prices.ts"
import {estimateTokens} from "../../src/core/lineage.ts"
import {unknownModelRule} from "../../src/cli/proxy.ts"
import {applyPatch, limitsPatch, parseDuration, readPatch} from "../../src/cli/limits.ts"
import type {PostCallEvent, PreCallEvent} from "../../src/core/events.ts"

const pre = (over: Partial<PreCallEvent> = {}): PreCallEvent=>({
    kind: "pre_call", ts: 1000, stepId: "s1", dialect: "openai-chat", runKey: "hdr:r1", runKeySource: "header", sessionKey: null, agent: "a1", agentSource: "header", model: "m", fingerprint: null, toolSteps: [], missing: [], ...over
})

const post = (event: PreCallEvent, over: Partial<PostCallEvent> = {}): PostCallEvent=>({
    kind: "post_call", ts: event.ts + 100, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: event.sessionKey, agent: event.agent, agentSource: event.agentSource, model: event.model, fingerprint: event.fingerprint, status: 200, ok: true, usage: {inputTokens: 100, outputTokens: 10}, durationMs: 100, ...over
})

const table = {
    "gpt-4o": {input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001, litellm_provider: "openai", mode: "chat"},
    "o1-pro": {input_cost_per_token: 0.00015, output_cost_per_token: 0.0006, litellm_provider: "openai", mode: "chat"},
    "wandb/odd": {input_cost_per_token: 0.135, output_cost_per_token: 0.54, litellm_provider: "wandb", mode: "chat"},
    "text-embedding-3-small": {input_cost_per_token: 0.00000002, output_cost_per_token: 0, litellm_provider: "openai", mode: "embedding"}
}

describe("price table", ()=>{
    it("keeps chat models only and takes the highest rate from first-party providers", ()=>{
        const slim = slimPrices(table)
        expect(Object.keys(slim).sort()).toEqual(["gpt-4o", "o1-pro", "wandb/odd"])
        const index = buildPriceIndex(slim)
        expect(index.highest).toEqual({input: 0.00015, output: 0.0006, cachedInput: null, cacheWriteInput: null})
    })

    it("prices an unknown model at the highest rate only when asked to", ()=>{
        const prices = buildPriceIndex(slimPrices(table))
        const event = pre({model: "mystery-model"})
        const highest = createCore({policy: defaultPolicy(), prices, unknownModels: "highest"})
        highest.check(event)
        expect(highest.report(post(event, {usage: {inputTokens: 1000, outputTokens: 100}}))).toEqual({costUsd: 0.15 + 0.06, priced: true, unmeasured: null, fallbackPrice: true})
        const zero = createCore({policy: defaultPolicy(), prices, unknownModels: "zero"})
        zero.check(event)
        expect(zero.report(post(event, {usage: {inputTokens: 1000, outputTokens: 100}}))).toEqual({costUsd: 0, priced: false, unmeasured: "no_price", fallbackPrice: false})
    })

    it("prices unknown models at zero by default when the upstream is on this machine", ()=>{
        expect(unknownModelRule(undefined, "http://127.0.0.1:11434")).toBe("zero")
        expect(unknownModelRule(undefined, "https://api.openai.com")).toBe("highest")
        expect(unknownModelRule("zero", "https://api.openai.com")).toBe("zero")
        expect(()=>unknownModelRule("cheap", "https://api.openai.com")).toThrow()
    })
})

describe("token estimate before the call", ()=>{
    it("counts text and skips inline images", ()=>{
        const image = `data:image/png;base64,${"A".repeat(200000)}`
        const withImage = estimateTokens({messages: [{role: "user", content: [{type: "text", text: "x".repeat(400)}, {type: "image_url", image_url: {url: image}}]}]})
        expect(withImage).toBeLessThan(200)
        expect(withImage).toBeGreaterThan(100)
    })

    it("is carried by both shapes along with the requested output", ()=>{
        const openai = openaiChat.toPreCall({body: Buffer.from(JSON.stringify({model: "m", max_completion_tokens: 900, messages: [{role: "user", content: "hello there"}]})), headers: {}, ts: 1, stepId: "s", config: defaultPolicy().identity})
        expect(openai.estimatedInputTokens).toBeGreaterThan(0)
        expect(openai.requestedOutputTokens).toBe(900)
        const claude = anthropic.toPreCall({body: Buffer.from(JSON.stringify({model: "m", max_tokens: 700, messages: [{role: "user", content: "hello there"}]})), headers: {}, ts: 1, stepId: "s", config: defaultPolicy().identity})
        expect(claude.requestedOutputTokens).toBe(700)
    })
})

describe("per-call limits", ()=>{
    it("warns, never stops, on a call whose estimated input is past max_input_tokens", ()=>{
        const core = createCore({policy: parsePolicy({caps: {call: {max_input_tokens: 1000}}})})
        expect(core.check(pre({estimatedInputTokens: 900})).action).toBe("allow")
        const decision = core.check(pre({stepId: "s2", ts: 2000, estimatedInputTokens: 1500}))
        expect(decision.action).toBe("warn")
        expect(decision.decisions[0]?.verdict.signal).toBe("call.input_tokens")
        expect(decision.decisions[0]?.verdict.missing).toContain("token_usage")
    })

    it("stops a call that asks for more output than max_output_tokens", ()=>{
        const core = createCore({policy: parsePolicy({caps: {call: {max_output_tokens: 4000}}})})
        expect(core.check(pre({requestedOutputTokens: 4000})).action).toBe("allow")
        expect(core.check(pre({stepId: "s2", ts: 2000, requestedOutputTokens: 32000})).refusal?.signal).toBe("call.output_tokens")
    })

    it("only warns on a guessed run key", ()=>{
        const core = createCore({policy: parsePolicy({caps: {call: {max_output_tokens: 4000}}})})
        const decision = core.check(pre({runKey: "prefix:abc", runKeySource: "prefix_hash", requestedOutputTokens: 32000}))
        expect(decision.action).toBe("warn")
    })

    it("cuts off a call past max_duration_s set for one agent", ()=>{
        const core = createCore({policy: parsePolicy({agents: {a1: {caps: {call: {max_duration_s: 60}}}}})})
        const event = pre()
        expect(core.callLimitMs(event)).toBe(60000)
        expect(core.callLimitMs(pre({agent: "other"}))).toBeNull()
        core.check(event)
        expect(core.overtime(event, event.ts + 30000).action).toBe("allow")
        const late = core.overtime(event, event.ts + 61000)
        expect(late.action).toBe("stop")
        expect(late.refusal?.signal).toBe("call.duration_s")
        expect(core.check(pre({stepId: "s2", ts: event.ts + 62000})).action).toBe("stop")
    })
})

describe("run token cap with calls in flight", ()=>{
    it("warns before the overshoot from calls in flight and stops once reported usage crosses the cap", ()=>{
        const core = createCore({policy: parsePolicy({caps: {run: {total_tokens: 10000}}})})
        const calls = Array.from({length: 5}, (_, index)=>pre({stepId: `p${index}`, ts: 1000 + index, estimatedInputTokens: 2000}))
        const decisions = calls.map((event)=>core.check(event))
        const fifth = decisions[4]?.decisions.find((item)=>item.verdict.signal === "run.total_tokens")
        expect(decisions[4]?.action).toBe("warn")
        expect(fifth?.verdict.level).toBe("triggered")
        expect(fifth?.verdict.missing).toContain("token_usage")
        expect(fifth?.verdict.evidence.in_flight_estimated_input_tokens).toBe(10000)
        for(const event of calls){
            core.report(post(event, {usage: {inputTokens: 2000, outputTokens: 100}, estimatedInputTokens: 2000}))
        }
        const next = core.check(pre({stepId: "p5", ts: 2000, estimatedInputTokens: 2000}))
        expect(next.action).toBe("stop")
        expect(next.refusal?.signal).toBe("run.total_tokens")
        expect(next.refusal?.degraded).toBe(false)
    })

    it("releases the reservation when a call reports and counts the estimate when no usage came back", ()=>{
        const core = createCore({policy: parsePolicy({caps: {run: {total_tokens: 10000}}})})
        const first = pre({estimatedInputTokens: 3000})
        core.check(first)
        core.report(post(first, {usage: null, estimatedInputTokens: 3000}))
        const second = pre({stepId: "s2", ts: 2000, estimatedInputTokens: 6000})
        const decision = core.check(second)
        expect(decision.action).toBe("warn")
        expect(decision.decisions[0]?.verdict.evidence.run_estimated_input_tokens).toBe(3000)
        expect(decision.decisions[0]?.verdict.evidence.in_flight_estimated_input_tokens).toBe(6000)
    })
})

describe("idle timeout", ()=>{
    it("starts a reused run id over after it has been quiet", ()=>{
        const core = createCore({policy: parsePolicy({caps: {run: {model_calls: 3, idle_timeout_s: 600}}})})
        for(let index = 0; index < 3; index++){
            core.check(pre({stepId: `a${index}`, ts: 1000 + index * 1000}))
        }
        expect(core.check(pre({stepId: "a3", ts: 5000})).action).toBe("stop")
        core.clear("r1")
        expect(core.check(pre({stepId: "b0", ts: 5000 + 601000})).action).toBe("allow")
    })
})

describe("tracer that starts a new trace on every call", ()=>{
    it("raises an identity hint after 20 single-call runs from one agent", ()=>{
        const core = createCore({policy: defaultPolicy()})
        const hints = []
        for(let index = 0; index < 25; index++){
            const decision = core.check(pre({stepId: `t${index}`, ts: 1000 + index, runKey: `trace:${index}`, runKeySource: "traceparent"}))
            if(decision.hint){
                hints.push(decision.hint)
            }
        }
        expect(hints).toEqual([{agent: "a1", singleCallRuns: 20, ts: 1019}])
    })

    it("stays quiet when traces carry several calls", ()=>{
        const core = createCore({policy: defaultPolicy()})
        let hinted = false
        for(let index = 0; index < 60; index++){
            hinted = hinted || Boolean(core.check(pre({stepId: `t${index}`, ts: 1000 + index, runKey: `trace:${Math.floor(index / 2)}`, runKeySource: "traceparent"})).hint)
        }
        expect(hinted).toBe(false)
    })
})

describe("changing limits without a restart", ()=>{
    it("applies a new policy to the next call", ()=>{
        const core = createCore({policy: defaultPolicy()})
        expect(core.check(pre({requestedOutputTokens: 5000})).action).toBe("allow")
        core.setPolicy(applyPatch(core.currentPolicy(), readPatch({caps: {call: {max_output_tokens: 1000}}})))
        expect(core.check(pre({stepId: "s2", ts: 2000, requestedOutputTokens: 5000})).action).toBe("stop")
    })

    it("patches one agent and removes an optional cap with null", ()=>{
        const base = parsePolicy({caps: {run: {input_tokens: 500}}})
        const next = applyPatch(base, {agent: "writer", caps: {run: {total_tokens: 900}}})
        expect(next.agents.writer?.caps?.run?.total_tokens).toBe(900)
        expect(next.caps.run.total_tokens).toBe(20000000)
        expect(applyPatch(base, {caps: {run: {input_tokens: null}}}).caps.run.input_tokens).toBeUndefined()
    })

    it("refuses bad patches and keeps the policy valid", ()=>{
        expect(()=>readPatch({identity: {}})).toThrow(/cannot be changed/)
        expect(()=>applyPatch(defaultPolicy(), {caps: {run: {total_tokens: -5}}})).toThrow()
        expect(()=>applyPatch(defaultPolicy(), {caps: {run: {total_token: 5}}})).toThrow()
        expect(()=>readPatch({agent: "x", shadow: true})).toThrow()
    })

    it("turns CLI flags into a patch", ()=>{
        expect(limitsPatch({totalTokens: "2,000,000", wallClock: "30m"})).toEqual({caps: {run: {total_tokens: 2000000, wall_clock_s: 1800}}})
        expect(limitsPatch({scope: "call", agent: "n8n", maxDuration: "5m"})).toEqual({agent: "n8n", caps: {call: {max_duration_s: 300}}})
        expect(limitsPatch({idleTimeout: "off"})).toEqual({caps: {run: {idle_timeout_s: null}}})
        expect(limitsPatch({shadow: "on"})).toEqual({shadow: true})
        expect(limitsPatch({loops: "stop"})).toEqual({actions: {exact_loop: {triggered: "stop"}}})
        expect(()=>limitsPatch({scope: "call", totalTokens: "5"})).toThrow(/does not apply/)
        expect(()=>limitsPatch({})).toThrow(/nothing to change/)
        expect(parseDuration("2h")).toBe(7200)
        expect(()=>parseDuration("soon")).toThrow()
    })
})

describe("lineage on Anthropic Messages", ()=>{
    it("links a tool loop with no label and no trace", ()=>{
        const core = createCore({policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}})})
        let stoppedAt: number | null = null
        for(let call = 0; call < 10 && stoppedAt === null; call++){
            const messages: unknown[] = [{role: "user", content: "Is order 42 shipped?"}]
            for(let step = 0; step < call; step++){
                messages.push({role: "assistant", content: [{type: "tool_use", id: `tu_${step}`, name: "check_order", input: {order_id: "42"}}]})
                messages.push({role: "user", content: [{type: "tool_result", tool_use_id: `tu_${step}`, content: "processing"}]})
            }
            const event = anthropic.toPreCall({body: Buffer.from(JSON.stringify({model: "m", max_tokens: 100, system: "You check orders.", messages})), headers: {}, ts: 1000 + call * 1000, stepId: `s${call}`, config: defaultPolicy().identity})
            const decision = core.check(event)
            if(decision.action === "stop"){
                stoppedAt = call + 1
                expect(decision.refusal?.runKey.startsWith("lin:")).toBe(true)
                expect(decision.refusal?.degraded).toBe(false)
            }
        }
        expect(stoppedAt).toBe(4)
    })
})

const chatPre = (messages: unknown[], headers: Record<string, string>, ts: number, stepId: string)=>openaiChat.toPreCall({body: Buffer.from(JSON.stringify({model: "m", messages})), headers, ts, stepId, config: defaultPolicy().identity})

const finish = (core: ReturnType<typeof createCore>, event: PreCallEvent)=>{
    const decision = core.check(event)
    const judged = decision.event ?? event
    if(decision.action !== "stop"){
        core.report(post(judged, {ts: judged.ts + 10, estimatedInputTokens: judged.estimatedInputTokens}))
    }
    return {decision, judged}
}

describe("review findings, Dec 21 fourth pass", ()=>{
    it("a stateless classifier with an assistant prefill is never stopped on the default policy", ()=>{
        const core = createCore({policy: defaultPolicy()})
        const asks = ["hi", "hello", "pricing?"]
        for(let index = 0; index < 300; index++){
            const event = chatPre([{role: "system", content: "Classify the message as JSON."}, {role: "user", content: asks[index % 3]}, {role: "assistant", content: "{"}], {}, 1000 + index * 10000, `c${index}`)
            expect(finish(core, event).decision.action).not.toBe("stop")
        }
    })

    it("the same prefill call repeated three times in a row only warns, even with loop stopping on", ()=>{
        const core = createCore({policy: parsePolicy({actions: {exact_loop: {triggered: "stop"}}})})
        const actions = Array.from({length: 4}, (_, index)=>finish(core, chatPre([{role: "user", content: "hi"}, {role: "assistant", content: "{"}], {}, 1000 + index * 1000, `c${index}`)).decision.action)
        expect(actions).not.toContain("stop")
        expect(actions).toContain("warn")
    })

    it("a second trace with the same conversation is not pulled into the first trace's deny", ()=>{
        const core = createCore({policy: parsePolicy({caps: {run: {model_calls: 3}}})})
        const conversation = (calls: number)=>{
            const messages: unknown[] = [{role: "user", content: "Check order 42"}]
            for(let step = 0; step < calls; step++){
                messages.push({role: "assistant", content: "", tool_calls: [{id: `call_${step}`, type: "function", function: {name: "check", arguments: "{}"}}]})
                messages.push({role: "tool", tool_call_id: `call_${step}`, content: `step ${step}`})
            }
            return messages
        }
        const traceA = {traceparent: `00-${"a".repeat(32)}-00f067aa0ba902b7-01`}
        const traceB = {traceparent: `00-${"b".repeat(32)}-00f067aa0ba902b7-01`}
        let stopped = false
        for(let call = 0; call < 5 && !stopped; call++){
            stopped = finish(core, chatPre(conversation(call), traceA, 1000 + call * 100, `a${call}`)).decision.action === "stop"
        }
        expect(stopped).toBe(true)
        const first = finish(core, chatPre(conversation(0), traceB, 5000, "b0"))
        const second = finish(core, chatPre(conversation(1), traceB, 5100, "b1"))
        expect(first.decision.action).not.toBe("stop")
        expect(second.decision.action).not.toBe("stop")
        expect(second.judged.runKey).toBe(`trace:${"b".repeat(32)}`)
    })

    it("an unlabelled call is not joined to a labelled run", ()=>{
        const core = createCore({policy: defaultPolicy()})
        const base: unknown[] = [{role: "user", content: "Check order 42"}, {role: "assistant", content: "", tool_calls: [{id: "call_0", type: "function", function: {name: "check", arguments: "{}"}}]}, {role: "tool", tool_call_id: "call_0", content: "ok"}]
        finish(core, chatPre(base, {"x-agent-gate-run-id": "labelled"}, 1000, "l0"))
        const next = [...base, {role: "assistant", content: "", tool_calls: [{id: "call_1", type: "function", function: {name: "check", arguments: "{}"}}]}, {role: "tool", tool_call_id: "call_1", content: "ok"}]
        expect(finish(core, chatPre(next, {}, 2000, "u0")).judged.runKey.startsWith("hdr:")).toBe(false)
    })

    it("does not follow a link whose run has expired", ()=>{
        const core = createCore({policy: parsePolicy({run_ttl_s: 60})})
        const step = (calls: number)=>{
            const messages: unknown[] = [{role: "user", content: "Check order 42"}]
            for(let index = 0; index < calls; index++){
                messages.push({role: "assistant", content: "", tool_calls: [{id: `call_${index}`, type: "function", function: {name: "check", arguments: "{}"}}]})
                messages.push({role: "tool", tool_call_id: `call_${index}`, content: "ok"})
            }
            return messages
        }
        finish(core, chatPre(step(1), {}, 1000, "e0"))
        expect(finish(core, chatPre(step(2), {}, 2000, "e1")).judged.runKeySource).toBe("lineage")
        expect(finish(core, chatPre(step(2), {}, 2000 + 3600000, "e2")).judged.runKeySource).not.toBe("lineage")
    })

    it("spend priced at the highest rate for an unknown model only warns", ()=>{
        const prices = buildPriceIndex(slimPrices(table))
        const core = createCore({policy: parsePolicy({caps: {run: {spend_usd: 1}}}), prices, unknownModels: "highest"})
        const first = pre({model: "mystery"})
        core.check(first)
        core.report(post(first, {usage: {inputTokens: 10000, outputTokens: 1000}}))
        const decision = core.check(pre({model: "mystery", stepId: "s2", ts: 2000}))
        expect(decision.action).toBe("warn")
        expect(decision.decisions[0]?.verdict.missing).toContain("model_price")
    })

    it("a stream that never reports usage is warned about, not stopped, on its estimates", ()=>{
        const core = createCore({policy: parsePolicy({caps: {run: {total_tokens: 100000}}})})
        const actions: string[] = []
        for(let index = 0; index < 40; index++){
            const event = pre({stepId: `n${index}`, ts: 1000 + index * 100, estimatedInputTokens: 20000 + index * 2000})
            const decision = core.check(event)
            actions.push(decision.action)
            core.report(post(event, {usage: null, estimatedInputTokens: event.estimatedInputTokens}))
        }
        expect(actions).not.toContain("stop")
        expect(actions).toContain("warn")
    })

    it("ignores prototype keys in a limits patch", ()=>{
        const next = applyPatch(defaultPolicy(), JSON.parse("{\"caps\": {\"__proto__\": {\"polluted\": 1}, \"run\": {\"model_calls\": 5}}}"))
        expect(next.caps.run.model_calls).toBe(5)
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })

    it("treats addresses on a private network as self-hosted when pricing unknown models", ()=>{
        expect(unknownModelRule(undefined, "http://ollama:11434")).toBe("zero")
        expect(unknownModelRule(undefined, "http://192.168.1.20:8000")).toBe("zero")
        expect(unknownModelRule(undefined, "https://my-vllm.example.com")).toBe("highest")
    })
})
