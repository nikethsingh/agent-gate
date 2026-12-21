import type {EvidenceValue, PreCallEvent, Scope, Verdict} from "../events.ts"
import type {AgentPolicy} from "../policy.ts"
import type {RunState, WindowTotals} from "../state.ts"

export type BudgetInput = {
    event: PreCallEvent
    run: RunState
    session: WindowTotals | null
    agent: WindowTotals
    policy: AgentPolicy
    ratio: number
}

type Measure = {
    scope: Scope
    key: string
    signal: string
    value: number
    cap: number
    over: (value: number, cap: number)=>boolean
    unit: string
    windowS: number | null
    projected?: number
    parts?: {inputTokens: number, outputTokens: number}
}

type TokenCaps = {total_tokens?: number | undefined, input_tokens?: number | undefined, output_tokens?: number | undefined}

const tokenSignals = ["total_tokens", "input_tokens", "output_tokens"] as const

const countOver = (value: number, cap: number)=>value > cap
const amountOver = (value: number, cap: number)=>value >= cap

const show = (value: number, unit: string)=>{
    if(unit === "usd"){
        return `$${value.toFixed(2)}`
    }
    if(unit === "s"){
        return `${Math.round(value)}s`
    }
    if(unit === "tokens"){
        return Math.round(value).toLocaleString("en-US")
    }
    return String(value)
}

const label: Record<string, string> = {
    model_calls: "model calls",
    wall_clock_s: "wall-clock time",
    spend_usd: "spend",
    tool_calls: "tool calls",
    total_tokens: "tokens (cache reads not counted)",
    input_tokens: "input tokens (cache reads not counted)",
    output_tokens: "output tokens"
}

const describe = (measure: Measure, triggered: boolean)=>{
    const what = label[measure.signal] ?? measure.signal
    const where = measure.windowS === null ? `this ${measure.scope}` : `${measure.scope} ${measure.key} over the last ${Math.round(measure.windowS)}s`
    if(triggered){
        return `${what} for ${where} reached ${show(measure.value, measure.unit)}, past the cap of ${show(measure.cap, measure.unit)}`
    }
    return `${what} for ${where} at ${show(measure.value, measure.unit)} of a ${show(measure.cap, measure.unit)} cap`
}

export const weakRunKey = (event: PreCallEvent)=>event.runKeySource === "prefix_hash" || event.runKeySource === "user"

export const missingFor = (scope: Scope, event: PreCallEvent, agentNamed: boolean)=>{
    const missing: string[] = []
    if(scope === "run" && weakRunKey(event)){
        missing.push("run_key")
    }
    if(scope === "agent" && (event.agentSource === "unknown" || (event.agentSource === "system_prompt" && !agentNamed))){
        missing.push("agent_identity")
    }
    return missing
}

export const judgeBudget = (input: BudgetInput): Verdict[]=>{
    const {event, run, session, agent, policy, ratio} = input
    const durationS = Math.max(0, (event.ts - run.firstTs) / 1000)
    const toolCalls = Math.max(run.toolCalls, event.toolSteps?.length ?? 0)
    const measures: Measure[] = [
        {scope: "run", key: event.runKey, signal: "model_calls", value: run.modelCalls + 1, cap: policy.runCaps.model_calls, over: countOver, unit: "calls", windowS: null},
        {scope: "run", key: event.runKey, signal: "wall_clock_s", value: durationS, cap: policy.runCaps.wall_clock_s, over: amountOver, unit: "s", windowS: null},
        {scope: "run", key: event.runKey, signal: "spend_usd", value: run.spendUsd, cap: policy.runCaps.spend_usd, over: amountOver, unit: "usd", windowS: null},
        {scope: "run", key: event.runKey, signal: "tool_calls", value: toolCalls, cap: policy.runCaps.tool_calls, over: countOver, unit: "calls", windowS: null},
        {scope: "agent", key: event.agent, signal: "spend_usd", value: agent.spend, cap: policy.agentCaps.spend_usd, over: amountOver, unit: "usd", windowS: policy.agentCaps.window_s}
    ]
    const tokenMeasures = (scope: Scope, key: string, caps: TokenCaps, used: {inputTokens: number, outputTokens: number}, windowS: number | null, last: {inputTokens: number, outputTokens: number} | null)=>{
        const values = {total_tokens: used.inputTokens + used.outputTokens, input_tokens: used.inputTokens, output_tokens: used.outputTokens}
        const next = last ? {total_tokens: last.inputTokens + last.outputTokens, input_tokens: last.inputTokens, output_tokens: last.outputTokens} : null
        for(const signal of tokenSignals){
            const cap = caps[signal]
            if(cap !== undefined){
                const measure: Measure = {scope, key, signal, value: values[signal], cap, over: amountOver, unit: "tokens", windowS, parts: {inputTokens: used.inputTokens, outputTokens: used.outputTokens}}
                if(next){
                    measure.projected = values[signal] + next[signal]
                }
                measures.push(measure)
            }
        }
    }
    tokenMeasures("run", event.runKey, policy.runCaps, {inputTokens: Math.max(0, run.inputTokens - run.cachedInputTokens), outputTokens: run.outputTokens}, null, {inputTokens: run.lastInputTokens, outputTokens: run.lastOutputTokens})
    tokenMeasures("agent", event.agent, policy.agentCaps, agent, policy.agentCaps.window_s, null)
    if(policy.agentCaps.model_calls !== undefined){
        measures.push({scope: "agent", key: event.agent, signal: "model_calls", value: agent.calls + 1, cap: policy.agentCaps.model_calls, over: countOver, unit: "calls", windowS: policy.agentCaps.window_s})
    }
    if(session && event.sessionKey){
        measures.push({scope: "session", key: event.sessionKey, signal: "model_calls", value: session.calls + 1, cap: policy.sessionCaps.model_calls, over: countOver, unit: "calls", windowS: policy.sessionCaps.window_s})
        measures.push({scope: "session", key: event.sessionKey, signal: "spend_usd", value: session.spend, cap: policy.sessionCaps.spend_usd, over: amountOver, unit: "usd", windowS: policy.sessionCaps.window_s})
        tokenMeasures("session", event.sessionKey, policy.sessionCaps, session, policy.sessionCaps.window_s, null)
    }
    const verdicts: Verdict[] = []
    for(const measure of measures){
        const triggered = measure.over(measure.value, measure.cap)
        const approaching = !triggered && measure.value > 0 && (measure.value >= measure.cap * ratio || (measure.projected !== undefined && measure.projected >= measure.cap))
        if(!triggered && !approaching){
            continue
        }
        const missing = missingFor(measure.scope, event, policy.named)
        const degraded = missing.length > 0
        const evidence: Record<string, EvidenceValue> = {
            signal: measure.signal,
            value: Math.round(measure.value * 10000) / 10000,
            cap: measure.cap,
            run_model_calls: run.modelCalls + 1,
            run_spend_usd: Math.round(run.spendUsd * 10000) / 10000,
            run_unpriced_calls: run.unpricedCalls,
            run_tool_calls: toolCalls,
            run_duration_s: Math.round(durationS),
            run_input_tokens: run.inputTokens,
            run_cached_input_tokens: run.cachedInputTokens,
            run_calls_without_usage: run.callsWithoutUsage,
            run_output_tokens: run.outputTokens
        }
        if(measure.windowS !== null){
            evidence.window_s = measure.windowS
        }
        if(measure.parts){
            evidence.counted_input_tokens = measure.parts.inputTokens
            evidence.counted_output_tokens = measure.parts.outputTokens
        }
        verdicts.push({
            detector: "budget_overrun",
            level: triggered ? "triggered" : "approaching",
            signal: `${measure.scope}.${measure.signal}`,
            scope: measure.scope,
            key: measure.key,
            runKey: event.runKey,
            sessionKey: event.sessionKey,
            agent: event.agent,
            stepId: event.stepId,
            firstBadStep: triggered ? event.stepId : null,
            ts: event.ts,
            degraded,
            missing,
            summary: describe(measure, triggered),
            evidence
        })
    }
    return verdicts
}
