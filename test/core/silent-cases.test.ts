import {describe, it, expect} from "vitest"
import fs from "node:fs"
import path from "node:path"
import * as openaiChat from "../../src/proxy/dialects/openai-chat.ts"
import {createCore} from "../../src/core/core.ts"
import {agentPolicy, defaultPolicy, parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {buildPriceIndex} from "../../src/core/prices.ts"
import type {PostCallEvent, PreCallEvent} from "../../src/core/events.ts"
import {fixture, fixtureCase, fixturesRoot} from "../helpers/fixtures.ts"

const promoted: PolicyInput = {actions: {exact_loop: {approaching: "warn", triggered: "stop"}}}
const litellm = buildPriceIndex(JSON.parse(fs.readFileSync(path.join(fixturesRoot, "litellm-prices/subset-edited/model_prices_and_context_window.json"), "utf8")))
const traceparent = (id: string)=>`00-${id.padStart(32, "0")}-00f067aa0ba902b7-01`

const preFrom = (body: Record<string, unknown>, headers: Record<string, string>, ts: number)=>{
    return openaiChat.toPreCall({body: Buffer.from(JSON.stringify(body)), headers, ts, stepId: `s${ts}`, config: defaultPolicy().identity})
}

const postFor = (pre: PreCallEvent, overrides: Partial<PostCallEvent> = {}): PostCallEvent=>({
    kind: "post_call", ts: pre.ts + 100, stepId: pre.stepId, runKey: pre.runKey, runKeySource: pre.runKeySource, sessionKey: pre.sessionKey,
    agent: pre.agent, agentSource: pre.agentSource, model: pre.model, fingerprint: pre.fingerprint, status: 200, ok: true, usage: {inputTokens: 100, outputTokens: 10}, durationMs: 100, ...overrides
})

const recordedLoop = fixtureCase("openai-chat", "tool-loop")
const loopHistory = recordedLoop[recordedLoop.length - 1]!.body as {model: string, messages: Record<string, unknown>[], tools: unknown[]}
const finalAnswer = JSON.parse(recordedLoop[recordedLoop.length - 1]!.response.toString("utf8")).choices[0].message

const toolTurn = (calls: {name: string, args: string, result: string, id?: string}[], extra: Record<string, unknown>[] = [])=>{
    const messages: Record<string, unknown>[] = [{role: "system", content: "You are a build assistant."}, ...extra, {role: "user", content: "Is J-42 done?"}]
    calls.forEach((call, index)=>{
        const id = call.id ?? `call_${index}`
        messages.push({role: "assistant", content: "", tool_calls: [{id, type: "function", function: {name: call.name, arguments: call.args}}]})
        messages.push({role: "tool", tool_call_id: id, content: call.result})
    })
    return {model: "llama3.1:8b", messages}
}

const levelsOver = (bodies: Record<string, unknown>[], policy: PolicyInput = promoted, headers = {traceparent: traceparent("a1")})=>{
    const core = createCore({policy: parsePolicy(policy)})
    return bodies.map((body, index)=>{
        const pre = preFrom(body, headers, 1000 + index * 1000)
        const decision = core.check(pre)
        core.report(postFor(pre))
        return decision.decisions.filter((item)=>item.verdict.detector === "exact_loop" || item.verdict.detector === "budget_overrun").map((item)=>`${item.verdict.signal}:${item.verdict.level}:${item.action}`).join("+") || "-"
    })
}

describe("exact loop leaves these alone", ()=>{
    it("a follow-up turn after the recorded tool loop, under a new run", ()=>{
        const body = {...loopHistory, messages: [...loopHistory.messages, finalAnswer, {role: "user", content: "What are your opening hours?"}]}
        expect(levelsOver([body], promoted, {traceparent: traceparent("b2")})).toEqual(["-"])
    })

    it("three user turns that each make one check returning pending", ()=>{
        const turns = [1, 2, 3].map((count)=>{
            const extra: Record<string, unknown>[] = []
            for(let index = 1; index < count; index++){
                extra.push({role: "user", content: "Is J-42 done?"}, {role: "assistant", content: "", tool_calls: [{id: `old_${index}`, type: "function", function: {name: "check_job", arguments: "{\"job_id\":\"J-42\"}"}}]}, {role: "tool", tool_call_id: `old_${index}`, content: "pending"}, {role: "assistant", content: "Still pending."})
            }
            return toolTurn([{name: "check_job", args: "{\"job_id\":\"J-42\"}", result: "pending"}], extra)
        })
        expect(levelsOver(turns)).toEqual(["-", "-", "-"])
    })

    it("waiting between checks whose progress changes", ()=>{
        const calls: {name: string, args: string, result: string}[] = []
        for(let index = 0; index < 10; index++){
            calls.push({name: "wait", args: "{\"seconds\":30}", result: "ok"})
            calls.push({name: "check_job", args: "{\"job_id\":\"J-42\"}", result: `{"progress":${index * 10}}`})
        }
        const bodies = calls.map((_, index)=>toolTurn(calls.slice(0, index + 1)))
        expect(levelsOver(bodies).every((level)=>level === "-")).toBe(true)
    })

    it("a constant list_tables between different queries", ()=>{
        const calls: {name: string, args: string, result: string}[] = []
        for(let index = 0; index < 8; index++){
            calls.push({name: "list_tables", args: "{}", result: "[\"orders\",\"customers\"]"})
            calls.push({name: "run_sql", args: `{"q":"select ${index}"}`, result: `[${index}]`})
        }
        const bodies = calls.map((_, index)=>toolTurn(calls.slice(0, index + 1)))
        expect(levelsOver(bodies).every((level)=>level === "-")).toBe(true)
    })

    it("polling with changing progress when the client reuses the same tool-call id every turn", ()=>{
        const calls = [0, 1, 2, 3].map((index)=>({name: "check_job", args: "{\"job_id\":\"J-42\"}", result: `{"progress":${index * 25}}`, id: "call_0"}))
        const bodies = calls.map((_, index)=>toolTurn(calls.slice(0, index + 1)))
        expect(levelsOver(bodies)).toEqual(["-", "-", "-", "-"])
    })

    it("200 different tool calls in one turn", ()=>{
        const calls = Array.from({length: 200}, (_, index)=>({name: index % 2 === 0 ? "read_file" : "edit_file", args: `{"path":"src/f${index}.ts"}`, result: `contents ${index}`}))
        expect(levelsOver([toolTurn(calls)])).toEqual(["-"])
    })

    it("best-of-n sampling with a different seed on each request", ()=>{
        const base = fixture("openai-chat", "trace-headers").body
        const bodies = [1, 2, 3, 4, 5].map((seed)=>({...base, temperature: 1, seed}))
        expect(levelsOver(bodies)).toEqual(["-", "-", "-", "-", "-"])
    })

    it("a scroll tool whose reply never changes, once it is listed in ignore_tools", ()=>{
        const calls = Array.from({length: 6}, ()=>({name: "scroll_down", args: "{}", result: "Scrolled down one page"}))
        const bodies = calls.map((_, index)=>toolTurn(calls.slice(0, index + 1)))
        expect(levelsOver(bodies).slice(0, 3)).toEqual(["-", "tool_consecutive:approaching:warn", "tool_consecutive:triggered:stop"])
        expect(levelsOver(bodies, {...promoted, exact_loop: {ignore_tools: ["scroll_down"]}}).every((level)=>level === "-")).toBe(true)
    })
})

describe("exact loop still catches these", ()=>{
    it("a loop where the client sends a screenshot as a user message after each tool result", ()=>{
        const messages: Record<string, unknown>[] = [{role: "system", content: "You are a browser agent."}, {role: "user", content: "Find the refund page."}]
        const bodies: Record<string, unknown>[] = []
        for(let index = 0; index < 4; index++){
            messages.push({role: "assistant", content: "", tool_calls: [{id: `c${index}`, type: "function", function: {name: "click", arguments: "{\"selector\":\"#next\"}"}}]})
            messages.push({role: "tool", tool_call_id: `c${index}`, content: "clicked"})
            messages.push({role: "user", content: [{type: "text", text: "screenshot"}]})
            bodies.push({model: "gpt-4o", messages: [...messages]})
        }
        expect(levelsOver(bodies)).toEqual(["-", "tool_consecutive:approaching:warn", "tool_consecutive:triggered:stop", "-"])
    })

    it("a cycle whose only changing call is a counter that returns the same answer", ()=>{
        const calls: {name: string, args: string, result: string}[] = []
        for(let index = 0; index < 8; index++){
            calls.push({name: "lookup_order", args: "{\"id\":\"A\"}", result: "[]"})
            calls.push({name: "search_kb", args: "{\"q\":\"A\"}", result: "none"})
            calls.push({name: "log_attempt", args: `{"n":${index}}`, result: "ok"})
        }
        const bodies = calls.map((_, index)=>toolTurn(calls.slice(0, index + 1)))
        expect(levelsOver(bodies)).toContain("tool_window:approaching:warn")
        expect(levelsOver(bodies, {...promoted, exact_loop: {tool_window_repeats: 4}})).toContain("tool_window:triggered:stop")
    })

    it("treats tool calls without ids as having no comparable result", ()=>{
        const body = toolTurn([1, 2, 3].map(()=>({name: "lookup", args: "{}", result: "[]"})))
        for(const message of body.messages){
            delete (message as {tool_call_id?: string}).tool_call_id
            for(const call of (message as {tool_calls?: {id?: string}[]}).tool_calls ?? []){
                delete call.id
            }
        }
        const pre = preFrom(body, {traceparent: traceparent("f6")}, 1)
        expect(pre.toolSteps?.every((step)=>step.resultHash === null)).toBe(true)
        expect(createCore({policy: parsePolicy(promoted)}).check(pre).action).toBe("warn")
    })

    it("adds an agent's ignore_tools to the global list", ()=>{
        const policy = parsePolicy({exact_loop: {ignore_tools: ["wait"]}, agents: {"sp:x": {exact_loop: {ignore_tools: ["scroll_down"]}}}})
        expect(agentPolicy(policy, "sp:x").exactLoop.ignore_tools).toEqual(["wait", "scroll_down"])
    })

    it("a cycle of two calls whose results never change", ()=>{
        const calls: {name: string, args: string, result: string}[] = []
        for(let index = 0; index < 5; index++){
            calls.push({name: "search", args: "{\"q\":\"refund\"}", result: "[]"})
            calls.push({name: "open", args: "{\"id\":\"doc1\"}", result: "not found"})
        }
        const levels = levelsOver(calls.map((_, index)=>toolTurn(calls.slice(0, index + 1))))
        expect(levels.slice(0, 7)).toEqual(["-", "-", "-", "-", "-", "-", "tool_window:approaching:warn"])
        expect(levels[8]).toBe("tool_window:triggered:stop")
    })

    it("marks absent tool arguments as missing", ()=>{
        const body = toolTurn([1, 2, 3].map((index)=>({name: "lookup", args: "", result: "[]", id: `c${index}`})))
        for(const message of body.messages){
            const calls = (message as {tool_calls?: {function: Record<string, unknown>}[]}).tool_calls
            for(const call of calls ?? []){
                delete call.function.arguments
            }
        }
        const pre = preFrom(body, {traceparent: traceparent("c3")}, 1)
        expect(pre.toolSteps?.every((step)=>step.argsHash === null)).toBe(true)
        const decision = createCore({policy: parsePolicy(promoted)}).check(pre)
        expect(decision.action).toBe("warn")
        expect(decision.decisions[0]!.verdict.missing).toContain("tool_arguments")
    })

    it("refuses thresholds that leave no room for an approaching verdict", ()=>{
        expect(()=>parsePolicy({exact_loop: {request_repeats: 2}})).toThrow()
        expect(()=>parsePolicy({exact_loop: {tool_consecutive: 2}})).toThrow()
    })
})

describe("weak identity never stops", ()=>{
    it("a health check keyed on a constant user field reaches the wall-clock cap but only warns", ()=>{
        const base = fixture("openai-chat", "plain-chat").body
        const core = createCore({policy: parsePolicy({})})
        let last = null
        for(let ts = 0; ts <= 14_430_000; ts += 30_000){
            const pre = preFrom({...base, user: "health-check"}, {}, ts)
            last = core.check(pre)
            core.report(postFor(pre))
        }
        expect(last!.action).toBe("warn")
        const verdict = last!.decisions.find((item)=>item.verdict.signal === "run.wall_clock_s")!.verdict
        expect(verdict).toMatchObject({level: "triggered", degraded: true, missing: ["run_key"]})
    })

    it("clients with no agent identity share an agent bucket that only warns, so a new client is never refused", ()=>{
        const base = fixture("openai-chat", "plain-chat").body
        const noSystem = {...base, model: "gpt-4o", messages: (base.messages as {role: string}[]).filter((message)=>message.role !== "system")}
        const core = createCore({policy: parsePolicy({caps: {agent: {spend_usd: 1}}}), prices: litellm})
        const actions: string[] = []
        for(let index = 0; index < 12; index++){
            const pre = preFrom(noSystem, {traceparent: traceparent(`d${index}`)}, index * 1000)
            expect(pre.agent).toBe("unknown")
            actions.push(core.check(pre).action)
            core.report(postFor(pre, {model: "gpt-4o", usage: {inputTokens: 40000, outputTokens: 0}}))
        }
        expect(actions).not.toContain("stop")
        expect(actions).toContain("warn")
        expect(core.denied()).toEqual([])
    })
})

describe("caps that need no run identity", ()=>{
    it("a header-named agent without a run id is still stopped by its agent cap", ()=>{
        const base = fixture("openai-chat", "plain-chat").body
        const core = createCore({policy: parsePolicy({caps: {agent: {spend_usd: 1}}}), prices: litellm})
        const actions: string[] = []
        for(let index = 0; index < 6; index++){
            const pre = preFrom({...base, model: "gpt-4o", messages: [...(base.messages as unknown[]), {role: "user", content: `question ${index}`}]}, {"x-agent-gate-agent": "reviewer"}, index * 1000)
            expect(pre.runKeySource).toBe("prefix_hash")
            actions.push(core.check(pre).action)
            core.report(postFor(pre, {model: "gpt-4o", usage: {inputTokens: 100000, outputTokens: 0}}))
        }
        expect(actions).toContain("stop")
    })

    it("a session that keeps retrying without a run id is still stopped by its session cap", ()=>{
        const base = fixture("openai-chat", "plain-chat").body
        const core = createCore({policy: parsePolicy({caps: {session: {model_calls: 3}}})})
        const actions = [0, 1, 2, 3].map((index)=>{
            const pre = preFrom(base, {baggage: "session.id=s-9"}, index * 1000)
            const decision = core.check(pre)
            core.report(postFor(pre, {fingerprint: `different-${index}`}))
            return decision.action
        })
        expect(actions[3]).toBe("stop")
    })
})

describe("denies by scope", ()=>{
    const named = (extra: PolicyInput = {}): PolicyInput=>({caps: {agent: {spend_usd: 0.1}}, agents: {"sp:named": {name: "bot"}}, deny_ttl_s: 60, ...extra})
    const spend = (core: ReturnType<typeof createCore>, runKey: string, ts: number)=>{
        const pre: PreCallEvent = {kind: "pre_call", ts, stepId: `s${ts}`, dialect: "openai-chat", runKey, runKeySource: "traceparent", sessionKey: null, agent: "sp:named", agentSource: "system_prompt", model: "gpt-4o", fingerprint: `f${ts}`, toolSteps: [], missing: []}
        const decision = core.check(pre)
        if(decision.action !== "stop"){
            core.report(postFor(pre, {model: "gpt-4o", usage: {inputTokens: 40000, outputTokens: 0}}))
        }
        return decision.action
    }

    it("an agent deny expires on schedule even while the agent keeps retrying", ()=>{
        const core = createCore({policy: parsePolicy(named({caps: {agent: {spend_usd: 0.1, window_s: 30}}})), prices: litellm})
        expect([spend(core, "trace:1", 0), spend(core, "trace:2", 1000)]).toEqual(["allow", "stop"])
        expect(spend(core, "trace:3", 30_000)).toBe("stop")
        expect(spend(core, "trace:4", 59_000)).toBe("stop")
        expect(spend(core, "trace:5", 62_000)).toBe("allow")
    })

    it("an exempt run keeps running when another run of its agent trips the agent cap", ()=>{
        const core = createCore({policy: parsePolicy(named({exempt: [{run: "batch-7", detectors: ["budget_overrun"]}]})), prices: litellm})
        expect(spend(core, "trace:1", 0)).toBe("allow")
        expect(spend(core, "trace:2", 1000)).toBe("stop")
        expect(spend(core, "hdr:batch-7", 2000)).toBe("observe")
        expect(spend(core, "trace:3", 3000)).toBe("stop")
    })
})

describe("spend", ()=>{
    it("a long cached coding run on claude-sonnet-4-5 is never stopped, stays under the token cap and is priced at the cache rate", ()=>{
        const core = createCore({policy: parsePolicy({agents: {"sp:coder": {name: "coder"}}}), prices: litellm})
        let expected = 0
        const actions: string[] = []
        for(let index = 0; index < 200; index++){
            const context = 10_000 + Math.round(index * 70_000 / 199)
            const cached = Math.round(context * 0.9)
            const pre: PreCallEvent = {kind: "pre_call", ts: index * 9000, stepId: `s${index}`, dialect: "openai-chat", runKey: "trace:coding", runKeySource: "traceparent", sessionKey: "sess", agent: "sp:coder", agentSource: "system_prompt", model: "claude-sonnet-4-5", fingerprint: `f${index}`, toolSteps: [], missing: []}
            const decision = core.check(pre)
            actions.push(...decision.decisions.filter((item)=>item.action === "stop" || item.verdict.signal.includes("tokens")).map((item)=>item.verdict.signal))
            core.report(postFor(pre, {usage: {inputTokens: context, outputTokens: 500, cachedInputTokens: cached}}))
            expected += (context - cached) * 3e-6 + cached * 3e-7 + 500 * 1.5e-5
        }
        expect(actions).toEqual([])
        expect(core.runSnapshot("trace:coding", 200 * 9000)?.spendUsd).toBeCloseTo(expected, 6)
        expect(expected).toBeLessThan(10)
    })

    it("does not count failed calls as unpriced", ()=>{
        const core = createCore({policy: parsePolicy({})})
        const pre = preFrom(fixture("openai-chat", "trace-headers").body, {traceparent: traceparent("e5")}, 1)
        core.check(pre)
        expect(core.report(postFor(pre, {status: 429, ok: false, usage: null})).unmeasured).toBeNull()
        expect(core.runSnapshot(pre.runKey, 2)?.unpricedCalls).toBe(0)
    })
})
