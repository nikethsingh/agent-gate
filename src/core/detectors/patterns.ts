import {missingFor} from "./budget.ts"
import type {DetectorName, PreCallEvent, ToolStep, Verdict} from "../events.ts"
import type {AgentPolicy} from "../policy.ts"
import type {RunState} from "../state.ts"

export type PatternInput = {
    event: PreCallEvent
    run: RunState
    policy: AgentPolicy
    ratio: number
}

type Draft = {
    detector: DetectorName
    signal: string
    triggered: boolean
    missing: string[]
    summary: string
    firstBadStep: string | null
    evidence: Verdict["evidence"]
}

const verdictOf = (event: PreCallEvent, draft: Draft): Verdict=>{
    const missing = [...draft.missing, ...missingFor("run", event, false)]
    return {
        detector: draft.detector,
        level: draft.triggered ? "triggered" : "approaching",
        signal: draft.signal,
        scope: "run",
        key: event.runKey,
        runKey: event.runKey,
        sessionKey: event.sessionKey,
        agent: event.agent,
        stepId: event.stepId,
        firstBadStep: draft.firstBadStep,
        ts: event.ts,
        degraded: missing.length > 0,
        missing,
        summary: draft.summary,
        evidence: draft.evidence
    }
}

const turnSteps = (event: PreCallEvent, ignore: string[])=>{
    const ignored = new Set(ignore)
    return (event.toolSteps ?? []).filter((step)=>!ignored.has(step.name))
}

const resultsMissing = (steps: ToolStep[])=>steps.some((step)=>step.resultHash === null) ? ["tool_results"] : []

export const judgeCycleLoop = (input: PatternInput): Verdict | null=>{
    const {event, policy} = input
    const {repeats, max_length: maxLength} = policy.patterns.cycleLoop
    const steps = turnSteps(event, policy.exactLoop.ignore_tools)
    let best: {length: number, count: number} | null = null
    for(let length = 2; length <= maxLength; length++){
        if(steps.length < length * (repeats - 1)){
            continue
        }
        const tail = steps.slice(steps.length - length)
        const names = tail.map((step)=>step.name)
        if(new Set(names).size < 2){
            continue
        }
        let count = 1
        for(let start = steps.length - length * 2; start >= 0; start -= length){
            const block = steps.slice(start, start + length).map((step)=>step.name)
            if(block.join("\u0000") !== names.join("\u0000")){
                break
            }
            count++
        }
        if(count >= repeats - 1 && (!best || count > best.count)){
            best = {length, count}
        }
    }
    if(!best){
        return null
    }
    const span = steps.slice(steps.length - best.length * best.count)
    const last = span.slice(span.length - best.length)
    const before = steps.slice(0, steps.length - best.length)
    const earlierResults = new Set(before.map((step)=>`${step.name}|${step.resultHash ?? "?"}`))
    const earlierArgs = new Set(before.map((step)=>`${step.name}|${step.argsHash ?? "?"}`))
    const fresh = last.some((step)=>(step.resultHash !== null && !earlierResults.has(`${step.name}|${step.resultHash}`)) || (step.argsHash !== null && !earlierArgs.has(`${step.name}|${step.argsHash}`)))
    if(fresh){
        return null
    }
    const triggered = best.count >= repeats
    const pattern = last.map((step)=>step.name).join(" → ")
    return verdictOf(event, {
        detector: "cycle_loop",
        signal: "tool_cycle",
        triggered,
        missing: [...resultsMissing(last), ...(last.some((step)=>step.argsHash === null) ? ["tool_arguments"] : [])],
        summary: `the tool sequence ${pattern} repeated ${best.count} times in a row in this turn with the same arguments and no new result`,
        firstBadStep: span[best.length]?.id ?? null,
        evidence: {pattern: last.map((step)=>step.name), length: best.length, repeats: best.count, threshold: repeats, tool_steps: span.slice(0, 12).map((step)=>step.id)}
    })
}

export const judgeStall = (input: PatternInput): Verdict | null=>{
    const {event, policy} = input
    const needed = policy.patterns.stall.results
    const steps = turnSteps(event, policy.exactLoop.ignore_tools)
    const last = steps[steps.length - 1]
    if(!last || last.resultHash === null || last.empty !== true){
        return null
    }
    let same = 0
    for(let index = steps.length - 1; index >= 0; index--){
        const step = steps[index] as ToolStep
        if(step.resultHash !== last.resultHash || step.empty !== true){
            break
        }
        same++
    }
    if(same < needed - 1){
        return null
    }
    const run = steps.slice(steps.length - same)
    const calls = new Set(run.map((step)=>`${step.name}|${step.argsHash ?? "?"}`))
    if(calls.size < 2){
        return null
    }
    return verdictOf(event, {
        detector: "stall",
        signal: "same_result",
        triggered: same >= needed,
        missing: run.some((step)=>step.argsHash === null) ? ["tool_arguments"] : [],
        summary: `${same} different tool calls in a row brought back the same empty result, so the agent is not getting anywhere`,
        firstBadStep: run[1]?.id ?? null,
        evidence: {same_results: same, threshold: needed, distinct_calls: calls.size, result_hash: last.resultHash, tools: [...new Set(run.map((step)=>step.name))], tool_steps: run.slice(0, 12).map((step)=>step.id)}
    })
}

export const judgeErrorCascade = (input: PatternInput): Verdict[]=>{
    const {event, run, policy} = input
    const {tool_errors: toolErrors, upstream_errors: upstreamErrors} = policy.patterns.errorCascade
    const verdicts: Verdict[] = []
    const steps = turnSteps(event, policy.exactLoop.ignore_tools)
    const lastStep = steps[steps.length - 1]
    if(lastStep && lastStep.error === true){
        const failures: ToolStep[] = []
        for(let index = steps.length - 1; index >= 0; index--){
            const step = steps[index] as ToolStep
            if(step.name !== lastStep.name){
                continue
            }
            if(step.error !== true || step.resultHash !== lastStep.resultHash){
                break
            }
            failures.push(step)
            if(failures.length >= 64){
                break
            }
        }
        failures.reverse()
        const distinctArgs = new Set(failures.map((step)=>step.argsHash ?? "?")).size
        if(failures.length >= toolErrors - 1 && distinctArgs < failures.length){
            const tool = lastStep.name
            verdicts.push(verdictOf(event, {
                detector: "error_cascade",
                signal: "tool_error",
                triggered: failures.length >= toolErrors,
                missing: lastStep.resultHash === null ? ["tool_results"] : [],
                summary: `${tool} failed the same way ${failures.length} times in a row in this turn and the agent keeps retrying it`,
                firstBadStep: failures[1]?.id ?? null,
                evidence: {tool, failures: failures.length, threshold: toolErrors, distinct_arguments: distinctArgs, result_hash: lastStep.resultHash, tool_steps: failures.slice(0, 12).map((step)=>step.id)}
            }))
        }
    }
    if(run.failureStreak >= upstreamErrors - 1){
        verdicts.push(verdictOf(event, {
            detector: "error_cascade",
            signal: "upstream_error",
            triggered: run.failureStreak >= upstreamErrors,
            missing: [],
            summary: `the model API failed the last ${run.failureStreak} calls of this run in a row (last: ${run.failureStatus === 0 ? "no response" : `HTTP ${run.failureStatus}`})`,
            firstBadStep: null,
            evidence: {status: run.failureStatus, failures: run.failureStreak, threshold: upstreamErrors}
        }))
    }
    return verdicts
}

export const judgeContextBloat = (input: PatternInput): Verdict | null=>{
    const {event, run, policy, ratio} = input
    const ceiling = policy.patterns.contextBloat.max_input_tokens
    if(ceiling === undefined || run.modelCalls === 0){
        return null
    }
    const value = run.lastContextTokens
    const triggered = value >= ceiling
    if(!triggered && value < ceiling * ratio){
        return null
    }
    const missing = run.lastCallHadUsage ? [] : ["token_usage"]
    return verdictOf(event, {
        detector: "context_bloat",
        signal: "input_tokens",
        triggered,
        missing,
        summary: `the last call sent ${value.toLocaleString("en-US")} input tokens (cache reads included), ${triggered ? "past" : "close to"} the ceiling of ${ceiling.toLocaleString("en-US")}; the context is not being trimmed`,
        firstBadStep: null,
        evidence: {input_tokens: value, ceiling, judged_on: "previous response's usage, one call late"}
    })
}

export const judgePatterns = (input: PatternInput): Verdict[]=>{
    return [judgeCycleLoop(input), judgeStall(input), ...judgeErrorCascade(input), judgeContextBloat(input)].filter((verdict): verdict is Verdict=>verdict !== null)
}
