import {describe, it, expect} from "vitest"
import {createCore} from "../../src/core/core.ts"
import {agentPolicy, defaultPolicy, parsePolicy, type PolicyInput} from "../../src/core/policy.ts"
import {withClientDefaults} from "../../src/cli/audiences.ts"
import {alertFromDecision} from "../../src/notify/alert.ts"
import type {PostCallEvent, PreCallEvent} from "../../src/core/events.ts"

const pre = (index: number, overrides: Partial<PreCallEvent> = {}): PreCallEvent=>({
    kind: "pre_call", ts: index * 1000, stepId: `s${index}`, dialect: "openai-chat", runKey: "hdr:run-1", runKeySource: "header", sessionKey: null,
    agent: "billing", agentSource: "header", model: "llama3.1:8b", fingerprint: `f${index}`, toolSteps: [], missing: [], ...overrides
})

const post = (event: PreCallEvent, usage: PostCallEvent["usage"]): PostCallEvent=>({
    kind: "post_call", ts: event.ts + 100, stepId: event.stepId, runKey: event.runKey, runKeySource: event.runKeySource, sessionKey: event.sessionKey,
    agent: event.agent, agentSource: event.agentSource, model: event.model, fingerprint: event.fingerprint, status: 200, ok: true, usage, durationMs: 100
})

const drive = (policy: PolicyInput, calls: {event: PreCallEvent, usage: PostCallEvent["usage"]}[], parsed = parsePolicy(policy))=>{
    const core = createCore({policy: parsed})
    return calls.map(({event, usage})=>{
        const decision = core.check(event)
        if(decision.action !== "stop"){
            core.report(post(event, usage))
        }
        return decision
    })
}

const signals = (decisions: ReturnType<typeof drive>)=>decisions.map((decision)=>decision.decisions.map((item)=>`${item.verdict.signal}:${item.verdict.level}:${item.action}`).join("+") || (decision.action === "stop" ? "denied" : "-"))

describe("token caps, cases that must not stop", ()=>{
    it("only warns on a run token cap when the run key is a guess", ()=>{
        const calls = [1, 2, 3].map((index)=>({event: pre(index, {runKey: "prefix:abc", runKeySource: "prefix_hash"}), usage: {inputTokens: 600, outputTokens: 0}}))
        expect(signals(drive({caps: {run: {total_tokens: 1000}}}, calls))).toEqual(["-", "run.total_tokens:approaching:warn", "run.total_tokens:triggered:warn"])
    })

    it("forgets a session's tokens once they leave the window", ()=>{
        const calls = [
            {event: pre(1, {runKey: "hdr:a", sessionKey: "s1"}), usage: {inputTokens: 900, outputTokens: 0}},
            {event: pre(2, {runKey: "hdr:b", sessionKey: "s1"}), usage: {inputTokens: 10, outputTokens: 0}},
            {event: pre(200, {runKey: "hdr:c", sessionKey: "s1"}), usage: {inputTokens: 10, outputTokens: 0}}
        ]
        const out = signals(drive({caps: {session: {window_s: 60, total_tokens: 1000}}}, calls))
        expect(out[1]).toBe("session.total_tokens:approaching:warn")
        expect(out[2]).toBe("-")
    })

    it("counts calls whose response carried no usage, so an alert can say the token count is short", ()=>{
        const calls = [1, 2, 3, 4].map((index)=>({event: pre(index), usage: index === 4 ? {inputTokens: 1, outputTokens: 0} : null}))
        const core = createCore({policy: parsePolicy({caps: {run: {total_tokens: 1}}})})
        for(const {event, usage} of calls){
            core.check(event)
            core.report(post(event, usage))
        }
        const decision = core.check(pre(5))
        expect(decision.refusal?.evidence).toMatchObject({run_calls_without_usage: 3, counted_input_tokens: 1})
    })

    it("keeps a Claude Code session running past 200 calls and 30 minutes under the shipped defaults", ()=>{
        const policy = withClientDefaults(defaultPolicy())
        const calls = Array.from({length: 400}, (_, index)=>({event: pre(index * 10, {runKey: "prof:session-1", runKeySource: "profile", agent: "claude-code", agentSource: "profile"}), usage: {inputTokens: 60000, outputTokens: 800, cachedInputTokens: 57000}}))
        const decisions = drive({}, calls, policy)
        expect(decisions.filter((decision)=>decision.action === "stop")).toEqual([])
    })

    it("keeps the Claude Code session caps when the policy only adds a tool to ignore", ()=>{
        const policy = withClientDefaults(parsePolicy({agents: {"claude-code": {exact_loop: {ignore_tools: ["TaskOutput"]}}}}))
        const rules = agentPolicy(policy, "claude-code")
        expect(rules.runCaps).toMatchObject({wall_clock_s: 86400, model_calls: 10000, total_tokens: 200000000})
        expect(rules.exactLoop.ignore_tools).toContain("TaskOutput")
    })
})

describe("shadow mode", ()=>{
    it("turns a budget stop into a warning and marks it as one that would have stopped", ()=>{
        const calls = [1, 2, 3].map((index)=>({event: pre(index), usage: {inputTokens: 600, outputTokens: 0}}))
        const decisions = drive({shadow: true, caps: {run: {total_tokens: 1000}}}, calls)
        const triggered = decisions[2]!.decisions.find((item)=>item.verdict.level === "triggered")!
        expect(decisions[2]!.action).toBe("warn")
        expect(triggered.shadowed).toBe(true)
        expect(alertFromDecision(triggered).summary).toMatch(/^Shadow mode, this would have stopped the run: /)
        const approaching = decisions[1]!.decisions[0]!
        expect(approaching.shadowed).toBe(false)
    })
})
