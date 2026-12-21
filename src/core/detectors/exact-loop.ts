import {lineageGuess, weakRunKey} from "./budget.ts"
import type {PreCallEvent, ToolStep, Verdict} from "../events.ts"
import type {ExactLoopThresholds} from "../policy.ts"
import type {RunState} from "../state.ts"

export type ExactLoopInput = {
    event: PreCallEvent
    run: RunState
    thresholds: ExactLoopThresholds
}

const base = (event: PreCallEvent)=>{
    return {
        detector: "exact_loop" as const,
        scope: "run" as const,
        key: event.runKey,
        runKey: event.runKey,
        sessionKey: event.sessionKey,
        agent: event.agent,
        stepId: event.stepId,
        ts: event.ts
    }
}

export const judgeRequestRepeat = (input: ExactLoopInput): Verdict | null=>{
    const {event, run, thresholds} = input
    if(!event.fingerprint){
        return null
    }
    const streak = run.streaks.get(event.agent)
    const prior = streak && streak.fingerprint === event.fingerprint ? streak : undefined
    const occurrences = (prior?.okCount ?? 0) + 1
    const triggered = occurrences >= thresholds.request_repeats
    const approaching = !triggered && occurrences === thresholds.request_repeats - 1
    if(!triggered && !approaching){
        return null
    }
    const degraded = weakRunKey(event)
    const priorSteps = prior?.stepIds ?? []
    return {
        ...base(event),
        level: triggered ? "triggered" : "approaching",
        signal: "request_fingerprint",
        firstBadStep: priorSteps[1] ?? event.stepId,
        degraded,
        missing: degraded ? ["run_key"] : [],
        summary: `the same request was sent ${occurrences} times in a row by this agent in this run after earlier copies succeeded, with nothing changed`,
        evidence: {
            fingerprint: event.fingerprint,
            occurrences,
            threshold: thresholds.request_repeats,
            prior_steps: priorSteps.slice(0, 5),
            model: event.model
        }
    }
}

const stepKey = (step: ToolStep)=>`${step.name}|${step.argsHash ?? "?"}|${step.resultHash ?? "?"}`

const lacking = (steps: ToolStep[])=>{
    const missing: string[] = []
    if(steps.some((step)=>step.argsHash === null)){
        missing.push("tool_arguments")
    }
    if(steps.some((step)=>step.resultHash === null)){
        missing.push("tool_results")
    }
    return missing
}

export const judgeToolRepeat = (input: ExactLoopInput): Verdict | null=>{
    const {event, thresholds} = input
    const ignored = new Set(thresholds.ignore_tools)
    const steps = (event.toolSteps ?? []).filter((step)=>!ignored.has(step.name))
    if(steps.length < 2){
        return null
    }
    const last = steps[steps.length - 1] as ToolStep
    const key = stepKey(last)
    let consecutive = 0
    for(let index = steps.length - 1; index >= 0; index--){
        if(stepKey(steps[index] as ToolStep) !== key){
            break
        }
        consecutive++
    }
    const seen = new Set<string>()
    const fresh = steps.map((step)=>{
        const result = `${step.name}|${step.resultHash ?? "?"}`
        const isNew = step.resultHash !== null && !seen.has(result)
        seen.add(result)
        return isNew
    })
    const start = Math.max(0, steps.length - thresholds.tool_window)
    const window = steps.slice(start)
    const positions = window.map((step, offset)=>stepKey(step) === key ? start + offset : -1).filter((position)=>position >= 0)
    const firstRepeat = positions[1] ?? steps.length
    const progress = fresh.slice(firstRepeat + 1).some(Boolean)
    const matches = positions.map((position)=>steps[position] as ToolStep)
    const windowCount = matches.length
    const consecutiveHit = consecutive >= thresholds.tool_consecutive
    const windowHit = !progress && windowCount >= thresholds.tool_window_repeats
    const consecutiveNear = consecutive === thresholds.tool_consecutive - 1
    const windowNear = !progress && windowCount === thresholds.tool_window_repeats - 1
    if(!consecutiveHit && !windowHit && !consecutiveNear && !windowNear){
        return null
    }
    const triggered = consecutiveHit || windowHit
    const signal = consecutiveHit || (!windowHit && consecutiveNear) ? "tool_consecutive" : "tool_window"
    const compared = signal === "tool_consecutive" ? steps.slice(steps.length - consecutive) : matches
    const missing = lacking(compared)
    if(weakRunKey(event) && !lineageGuess(event)){
        missing.push("run_key")
    }
    const what = missing.includes("tool_arguments") || missing.includes("tool_results") ? "with arguments or results that could not be compared" : "with the same arguments and the same result"
    const summary = signal === "tool_consecutive" ? `${last.name} called ${consecutive} times in a row in this turn ${what}` : `${last.name} called ${windowCount} times in the last ${window.length} tool calls of this turn ${what}, with no other call making progress`
    return {
        ...base(event),
        level: triggered ? "triggered" : "approaching",
        signal,
        firstBadStep: compared[1]?.id ?? compared[0]?.id ?? null,
        degraded: missing.length > 0,
        missing,
        summary,
        evidence: {
            tool: last.name,
            args_hash: last.argsHash,
            result_hash: last.resultHash,
            consecutive,
            window_count: windowCount,
            window_size: window.length,
            threshold_consecutive: thresholds.tool_consecutive,
            threshold_window: thresholds.tool_window_repeats,
            tool_steps: compared.slice(0, 10).map((step)=>step.id)
        }
    }
}

export const judgeExactLoop = (input: ExactLoopInput): Verdict[]=>{
    return [judgeRequestRepeat(input), judgeToolRepeat(input)].filter((verdict): verdict is Verdict=>verdict !== null)
}
