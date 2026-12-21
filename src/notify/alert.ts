import {clearCommand, suggestedFix} from "../core/fixes.ts"
import type {Action, EvidenceValue, PolicyDecision} from "../core/events.ts"

export type Severity = "info" | "warning" | "critical"

export type Alert = {
    id?: string | undefined
    signal?: string
    severity: Severity
    detector: string
    level: string
    action: Action
    agent: string
    run_id: string
    session_id: string | null
    scope: string
    key: string
    summary: string
    cost_usd: number
    duration_s: number
    degraded: boolean
    missing: string[]
    evidence: Record<string, EvidenceValue>
    suggested_fix: string
    clear_command: string | null
    links: Record<string, string>
    ts: string
}

export const severityFor = (action: Action): Severity=>{
    if(action === "stop"){
        return "critical"
    }
    if(action === "warn"){
        return "warning"
    }
    return "info"
}

export const alertFromDecision = (decision: PolicyDecision): Alert=>{
    const {verdict, action, run} = decision
    return {
        severity: severityFor(action),
        detector: verdict.detector,
        level: verdict.level,
        signal: verdict.signal,
        action,
        agent: decision.agentName,
        run_id: verdict.runKey,
        session_id: verdict.sessionKey,
        scope: verdict.scope,
        key: verdict.key,
        summary: decision.shadowed ? `Shadow mode, this would have stopped the ${verdict.scope}: ${verdict.summary}` : verdict.summary,
        cost_usd: Math.round(run.spendUsd * 10000) / 10000,
        duration_s: Math.round(run.durationS),
        degraded: verdict.degraded,
        missing: verdict.missing,
        evidence: {...verdict.evidence, signal: verdict.signal, step: verdict.stepId, first_bad_step: verdict.firstBadStep, model_calls: run.modelCalls, tokens_in: run.inputTokens, tokens_out: run.outputTokens},
        suggested_fix: suggestedFix(verdict),
        clear_command: action === "stop" ? clearCommand(verdict.scope, verdict.key) : null,
        links: {},
        ts: new Date(verdict.ts).toISOString()
    }
}

export type SlowInput = {
    ms: number
    bytes: number
    total: number
    budgetMs: number
    ts: number
}

export const slowAlert = (input: SlowInput): Alert=>{
    return {
        severity: "warning",
        detector: "agent_gate_slow_decision",
        level: "triggered",
        action: "observe",
        agent: "agent-gate",
        run_id: "",
        session_id: null,
        scope: "agent-gate",
        key: "judge",
        summary: `Agent Gate took ${input.ms}ms to judge one call of ${input.bytes} bytes, over its ${input.budgetMs}ms budget (${input.total} slow since start). While it judges, other calls through this proxy wait.`,
        cost_usd: 0,
        duration_s: 0,
        degraded: false,
        missing: [],
        evidence: {ms: input.ms, bytes: input.bytes, total: input.total, budget_ms: input.budgetMs},
        suggested_fix: "Check the proxy's CPU and the size of the requests it judges. Lower --body-limit if very large requests are not expected",
        clear_command: null,
        links: {},
        ts: new Date(input.ts).toISOString()
    }
}

export type FailOpenInput = {
    stage: string
    recent: number
    total: number
    ts: number
}

export const failOpenAlert = (input: FailOpenInput): Alert=>{
    return {
        severity: input.recent >= 10 ? "critical" : "warning",
        detector: "agent_gate_fail_open",
        level: "triggered",
        action: "observe",
        agent: "agent-gate",
        run_id: "",
        session_id: null,
        scope: "agent-gate",
        key: input.stage,
        summary: `Agent Gate forwarded ${input.recent} call(s) unjudged in the last 5 minutes after its own ${input.stage} error (${input.total} since start). Those calls were not checked.`,
        cost_usd: 0,
        duration_s: 0,
        degraded: false,
        missing: [],
        evidence: {stage: input.stage, recent_5m: input.recent, total: input.total},
        suggested_fix: "Check Agent Gate's log for the error name. Calls keep flowing while this lasts, unjudged",
        clear_command: null,
        links: {},
        ts: new Date(input.ts).toISOString()
    }
}

export type IdentityInput = {
    agent: string
    singleCallRuns: number
    summary: string
    ts: number
}

export const identityAlert = (input: IdentityInput): Alert=>{
    return {
        severity: "warning",
        detector: "agent_gate_identity",
        level: "triggered",
        action: "warn",
        agent: input.agent,
        run_id: "",
        session_id: null,
        scope: "agent",
        key: input.agent,
        summary: input.summary,
        cost_usd: 0,
        duration_s: 0,
        degraded: false,
        missing: [],
        evidence: {single_call_runs: input.singleCallRuns},
        suggested_fix: "Label each task with x-agent-gate-run-id, or a baggage entry agent_gate.run_id, so Agent Gate can count a run's calls together",
        clear_command: null,
        links: {},
        ts: new Date(input.ts).toISOString()
    }
}
