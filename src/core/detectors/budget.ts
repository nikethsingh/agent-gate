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
    counted?: number
    priceGuessed?: boolean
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

export type CallInput = {
    event: PreCallEvent
    run: RunState
    policy: AgentPolicy
}

const callVerdict = (event: PreCallEvent, signal: string, summary: string, evidence: Record<string, EvidenceValue>, ts: number, estimated = false): Verdict=>{
    const missing = missingFor("run", event, false)
    if(estimated){
        missing.push("token_usage")
    }
    return {
        detector: "budget_overrun",
        level: "triggered",
        signal,
        scope: "run",
        key: event.runKey,
        runKey: event.runKey,
        sessionKey: event.sessionKey,
        agent: event.agent,
        stepId: event.stepId,
        firstBadStep: event.stepId,
        ts,
        degraded: missing.length > 0,
        missing,
        summary,
        evidence
    }
}

export const judgeCall = (input: CallInput): Verdict[]=>{
    const {event, policy} = input
    const verdicts: Verdict[] = []
    const maxInput = policy.callCaps.max_input_tokens
    const estimate = event.estimatedInputTokens
    if(maxInput !== undefined && estimate !== undefined && estimate > maxInput){
        verdicts.push(callVerdict(event, "call.input_tokens", `this call's input is about ${show(estimate, "tokens")} tokens (estimated from its text before sending), past the per-call limit of ${show(maxInput, "tokens")}`, {signal: "input_tokens", value: estimate, cap: maxInput, estimated: true}, event.ts, true))
    }
    const maxOutput = policy.callCaps.max_output_tokens
    const requested = event.requestedOutputTokens
    if(maxOutput !== undefined && requested !== undefined && requested !== null && requested > maxOutput){
        verdicts.push(callVerdict(event, "call.output_tokens", `this call asks for up to ${show(requested, "tokens")} output tokens, past the per-call limit of ${show(maxOutput, "tokens")}`, {signal: "output_tokens", value: requested, cap: maxOutput}, event.ts))
    }
    return verdicts
}

export const judgeCallDuration = (input: {event: PreCallEvent, policy: AgentPolicy, ts: number}): Verdict | null=>{
    const {event, policy, ts} = input
    const limit = policy.callCaps.max_duration_s
    const elapsedS = Math.max(0, (ts - event.ts) / 1000)
    if(limit === undefined || elapsedS < limit){
        return null
    }
    return callVerdict(event, "call.duration_s", `this call has run for ${Math.round(elapsedS)}s, past the per-call limit of ${Math.round(limit)}s, so it was cut off`, {signal: "duration_s", value: Math.round(elapsedS), cap: limit, model: event.model}, ts)
}

export const lineageGuess = (event: PreCallEvent)=>event.runKeySource === "lineage"

export const weakRunKey = (event: PreCallEvent)=>event.runKeySource === "prefix_hash" || event.runKeySource === "user" || lineageGuess(event)

export const missingFor = (scope: Scope, event: PreCallEvent, agentNamed: boolean)=>{
    const missing: string[] = []
    if(scope === "run" && weakRunKey(event)){
        missing.push("run_key")
    }
    if(scope === "agent" && (event.agentSource === "unknown" || ((event.agentSource === "system_prompt" || event.agentSource === "span") && !agentNamed))){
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
        {scope: "run", key: event.runKey, signal: "spend_usd", value: run.spendUsd, cap: policy.runCaps.spend_usd, over: amountOver, unit: "usd", windowS: null, priceGuessed: run.fallbackPricedCalls > 0},
        {scope: "run", key: event.runKey, signal: "tool_calls", value: toolCalls, cap: policy.runCaps.tool_calls, over: countOver, unit: "calls", windowS: null},
        {scope: "agent", key: event.agent, signal: "spend_usd", value: agent.spend, cap: policy.agentCaps.spend_usd, over: amountOver, unit: "usd", windowS: policy.agentCaps.window_s, priceGuessed: agent.fallbackCalls > 0}
    ]
    const tokenMeasures = (scope: Scope, key: string, caps: TokenCaps, used: {inputTokens: number, outputTokens: number}, windowS: number | null, last: {inputTokens: number, outputTokens: number} | null, estimatedInput = 0)=>{
        const values = {total_tokens: used.inputTokens + used.outputTokens, input_tokens: used.inputTokens, output_tokens: used.outputTokens}
        const counted = {total_tokens: values.total_tokens - estimatedInput, input_tokens: values.input_tokens - estimatedInput, output_tokens: values.output_tokens}
        const next = last ? {total_tokens: last.inputTokens + last.outputTokens, input_tokens: last.inputTokens, output_tokens: last.outputTokens} : null
        for(const signal of tokenSignals){
            const cap = caps[signal]
            if(cap !== undefined){
                const measure: Measure = {scope, key, signal, value: values[signal], cap, over: amountOver, unit: "tokens", windowS, parts: {inputTokens: used.inputTokens, outputTokens: used.outputTokens}}
                if(next){
                    measure.projected = values[signal] + next[signal]
                }
                if(estimatedInput > 0){
                    measure.counted = counted[signal]
                }
                measures.push(measure)
            }
        }
    }
    const inFlight = run.reservedInputTokens + (event.estimatedInputTokens ?? 0)
    tokenMeasures("run", event.runKey, policy.runCaps, {inputTokens: Math.max(0, run.inputTokens - run.cachedInputTokens) + run.estimatedInputTokens + inFlight, outputTokens: run.outputTokens}, null, {inputTokens: run.lastInputTokens, outputTokens: run.lastOutputTokens}, run.estimatedInputTokens + inFlight)
    tokenMeasures("agent", event.agent, policy.agentCaps, agent, policy.agentCaps.window_s, null)
    if(policy.agentCaps.model_calls !== undefined){
        measures.push({scope: "agent", key: event.agent, signal: "model_calls", value: agent.calls + 1, cap: policy.agentCaps.model_calls, over: countOver, unit: "calls", windowS: policy.agentCaps.window_s})
    }
    if(session && event.sessionKey){
        measures.push({scope: "session", key: event.sessionKey, signal: "model_calls", value: session.calls + 1, cap: policy.sessionCaps.model_calls, over: countOver, unit: "calls", windowS: policy.sessionCaps.window_s})
        measures.push({scope: "session", key: event.sessionKey, signal: "spend_usd", value: session.spend, cap: policy.sessionCaps.spend_usd, over: amountOver, unit: "usd", windowS: policy.sessionCaps.window_s, priceGuessed: session.fallbackCalls > 0})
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
        if(triggered && measure.counted !== undefined && !measure.over(measure.counted, measure.cap)){
            missing.push("token_usage")
        }
        if(measure.priceGuessed){
            missing.push("model_price")
        }
        const degraded = missing.length > 0
        const evidence: Record<string, EvidenceValue> = {
            signal: measure.signal,
            value: Math.round(measure.value * 10000) / 10000,
            cap: measure.cap,
            run_model_calls: run.modelCalls + 1,
            run_spend_usd: Math.round(run.spendUsd * 10000) / 10000,
            run_unpriced_calls: run.unpricedCalls,
            run_calls_priced_at_highest_rate: run.fallbackPricedCalls,
            run_tool_calls: toolCalls,
            run_duration_s: Math.round(durationS),
            run_input_tokens: run.inputTokens,
            run_cached_input_tokens: run.cachedInputTokens,
            run_calls_without_usage: run.callsWithoutUsage,
            run_output_tokens: run.outputTokens,
            run_estimated_input_tokens: run.estimatedInputTokens,
            in_flight_estimated_input_tokens: inFlight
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
