import {missingFor} from "./budget.ts"
import type {PreCallEvent, Verdict} from "../events.ts"
import type {AgentPolicy} from "../policy.ts"
import type {RunState} from "../state.ts"

export type Handoffs = {
    agents: string[]
    times: number[]
}

export const overStepBudget = (policy: AgentPolicy, usd: number, tokens: number)=>{
    const {usd_per_step: usdPerStep, tokens_per_step: tokensPerStep} = policy.patterns.costVelocity
    return (usdPerStep !== undefined && usd > usdPerStep) || (tokensPerStep !== undefined && tokens > tokensPerStep)
}

export const judgeCostVelocity = (input: {event: PreCallEvent, run: RunState, policy: AgentPolicy}): Verdict | null=>{
    const {event, run, policy} = input
    const {usd_per_step: usdPerStep, tokens_per_step: tokensPerStep, sustained} = policy.patterns.costVelocity
    if(usdPerStep === undefined && tokensPerStep === undefined){
        return null
    }
    if(run.overBudgetSteps < sustained - 1){
        return null
    }
    const triggered = run.overBudgetSteps >= sustained
    const missing = missingFor("run", event, false)
    if(run.overBudgetGuessed){
        missing.push("token_usage_or_price")
    }
    const limit = usdPerStep !== undefined ? `$${usdPerStep.toFixed(4)} a step` : `${(tokensPerStep as number).toLocaleString("en-US")} tokens a step`
    return {
        detector: "cost_velocity",
        level: triggered ? "triggered" : "approaching",
        signal: "step_cost",
        scope: "run",
        key: event.runKey,
        runKey: event.runKey,
        sessionKey: event.sessionKey,
        agent: event.agent,
        stepId: event.stepId,
        firstBadStep: null,
        ts: event.ts,
        degraded: missing.length > 0,
        missing,
        summary: `the last ${run.overBudgetSteps} steps each cost more than this agent's learned ${limit}`,
        evidence: {steps_over: run.overBudgetSteps, sustained, usd_per_step: usdPerStep ?? null, tokens_per_step: tokensPerStep ?? null, last_step_usd: Math.round(run.lastStepUsd * 1e6) / 1e6, last_step_tokens: run.lastStepTokens, judged_on: "previous responses' usage, one call late"}
    }
}

export const recordHandoff = (handoffs: Handoffs, agent: string, ts: number, windowMs: number)=>{
    while(handoffs.times.length > 0 && (handoffs.times[0] as number) < ts - windowMs){
        handoffs.times.shift()
        handoffs.agents.shift()
    }
    if(handoffs.agents[handoffs.agents.length - 1] !== agent){
        handoffs.agents.push(agent)
        handoffs.times.push(ts)
        if(handoffs.agents.length > 64){
            handoffs.agents.shift()
            handoffs.times.shift()
        }
    }
}

export const judgePingPong = (input: {event: PreCallEvent, handoffs: Handoffs, policy: AgentPolicy}): Verdict | null=>{
    const {event, handoffs, policy} = input
    if(!policy.patterns.pingPong.enabled){
        return null
    }
    const {exchanges} = policy.patterns.pingPong
    const agents = handoffs.agents
    const last = agents[agents.length - 1]
    const other = agents[agents.length - 2]
    if(last === undefined || other === undefined || last === other){
        return null
    }
    let alternating = 1
    for(let index = agents.length - 2; index >= 0; index--){
        const expected = (agents.length - 1 - index) % 2 === 1 ? other : last
        if(agents[index] !== expected){
            break
        }
        alternating++
    }
    const count = alternating - 1
    if(count < exchanges - 1){
        return null
    }
    const scope = policy.patterns.pingPong.scope === "session" && event.sessionKey ? "session" as const : "run" as const
    const key = scope === "session" ? event.sessionKey as string : event.runKey
    const missing: string[] = event.agentSource === "unknown" || ((event.agentSource === "system_prompt" || event.agentSource === "span") && !policy.named) ? ["agent_identity"] : []
    if(scope === "run"){
        missing.push(...missingFor("run", event, false))
    }
    const pair = [last, other].sort()
    return {
        detector: "ping_pong",
        level: count >= exchanges ? "triggered" : "approaching",
        signal: "handoffs",
        scope,
        key,
        runKey: event.runKey,
        sessionKey: event.sessionKey,
        agent: event.agent,
        stepId: event.stepId,
        firstBadStep: null,
        ts: event.ts,
        degraded: missing.length > 0,
        missing,
        summary: `agents ${pair[0]} and ${pair[1]} handed the work back and forth ${count} times in a row`,
        evidence: {agents: pair, exchanges: count, threshold: exchanges, window_s: policy.patterns.pingPong.window_s}
    }
}
