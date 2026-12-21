import {createCore} from "../core/core.ts"
import {suggestedFix} from "../core/fixes.ts"
import {agentPolicy, type Policy} from "../core/policy.ts"
import type {PriceIndex} from "../core/prices.ts"
import {detectorNames, type Action, type DetectorName, type EvidenceValue, type GateEvent} from "../core/events.ts"
import {readInputs, type InputSummary} from "./inputs.ts"

export type AnalyzeInput = {
    file: string
    text: string
}

export type AnalyzeOptions = {
    policy: Policy
    prices: PriceIndex
    sessionAttribute?: string
}

export type Finding = {
    detector: DetectorName
    level: string
    signal: string
    scope: string
    key: string
    action: Action
    degraded: boolean
    missing: string[]
    summary: string
    step: string
    first_bad_step: string | null
    at_call: number
    evidence: Record<string, EvidenceValue>
    suggested_fix: string
}

export type RunReport = {
    run: string
    agent: string
    session: string | null
    calls: number
    input_tokens: number
    output_tokens: number
    cost_usd: number
    unpriced_calls: number
    duration_s: number
    findings: Finding[]
    would_stop_at_call: number | null
    waste_calls: number
    waste_tokens: number
    waste_usd: number
    saved_calls: number
    saved_tokens: number
    saved_usd: number
}

export type Report = {
    inputs: InputSummary[]
    summary: {
        runs: number
        runs_with_findings: number
        model_calls: number
        input_tokens: number
        output_tokens: number
        cost_usd: number
        unpriced_calls: number
        verdicts: Record<DetectorName, {approaching: number, triggered: number}>
        waste_tokens: number
        waste_usd: number
        runs_stopped: number
        saved_calls: number
        saved_tokens: number
        saved_usd: number
    }
    runs: RunReport[]
    agents: {agent: string, id: string, runs: number, calls: number, input_tokens: number, output_tokens: number, cost_usd: number}[]
    notes: string[]
}

type Step = {
    id: string
    tokens: number
    cost: number
}

type RunAccumulator = RunReport & {
    agentId: string
    firstTs: number
    lastTs: number
    steps: Step[]
    seen: Set<string>
}

const round = (value: number, places = 6)=>Math.round(value * 10 ** places) / 10 ** places

const firstBadIndex = (run: RunAccumulator, finding: Finding)=>{
    const trigger = finding.at_call - 1
    if(finding.first_bad_step){
        for(let index = trigger; index >= 0; index--){
            if(run.steps[index]?.id === finding.first_bad_step){
                return index
            }
        }
    }
    return trigger
}

export const analyze = (inputs: AnalyzeInput[], options: AnalyzeOptions): Report=>{
    const parsed = readInputs(inputs, options.policy.identity, options.sessionAttribute)
    const ordered = parsed.events.map((event, order)=>({event, order})).sort((a, b)=>a.event.ts - b.event.ts || a.order - b.order).map((item)=>item.event)
    const core = createCore({policy: options.policy, prices: options.prices})
    const runs = new Map<string, RunAccumulator>()
    const runFor = (event: GateEvent)=>{
        const existing = runs.get(event.runKey)
        if(existing){
            return existing
        }
        const created: RunAccumulator = {
            run: event.runKey, agent: agentPolicy(options.policy, event.agent).name, agentId: event.agent, session: event.sessionKey,
            calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, unpriced_calls: 0, duration_s: 0, findings: [], would_stop_at_call: null,
            waste_calls: 0, waste_tokens: 0, waste_usd: 0, saved_calls: 0, saved_tokens: 0, saved_usd: 0, firstTs: event.ts, lastTs: event.ts, steps: [], seen: new Set()
        }
        runs.set(event.runKey, created)
        return created
    }
    for(const event of ordered){
        const run = runFor(event)
        run.firstTs = Math.min(run.firstTs, event.ts)
        run.lastTs = Math.max(run.lastTs, event.ts)
        if(event.kind === "post_call"){
            const result = core.report(event)
            const tokens = event.usage ? event.usage.inputTokens + event.usage.outputTokens : 0
            run.input_tokens += event.usage?.inputTokens ?? 0
            run.output_tokens += event.usage?.outputTokens ?? 0
            run.cost_usd += result.costUsd
            if(!result.priced){
                run.unpriced_calls++
            }
            for(let index = run.steps.length - 1; index >= 0; index--){
                const step = run.steps[index] as Step
                if(step.id === event.stepId){
                    step.tokens += tokens
                    step.cost += result.costUsd
                    break
                }
            }
            continue
        }
        run.calls++
        run.steps.push({id: event.stepId, tokens: 0, cost: 0})
        const decision = core.check(event)
        for(const item of decision.decisions){
            const {verdict} = item
            const key = [verdict.detector, verdict.signal, verdict.level, verdict.scope, verdict.key].join("|")
            if(run.seen.has(key)){
                continue
            }
            run.seen.add(key)
            run.findings.push({
                detector: verdict.detector, level: verdict.level, signal: verdict.signal, scope: verdict.scope, key: verdict.key, action: item.action,
                degraded: verdict.degraded, missing: verdict.missing, summary: verdict.summary, step: verdict.stepId, first_bad_step: verdict.firstBadStep,
                at_call: run.calls, evidence: verdict.evidence, suggested_fix: suggestedFix(verdict)
            })
        }
        if(decision.action === "stop" && run.would_stop_at_call === null){
            run.would_stop_at_call = run.calls
        }
    }
    const reports: RunReport[] = []
    for(const run of runs.values()){
        const triggered = run.findings.find((finding)=>finding.level === "triggered")
        if(triggered){
            const wasted = run.steps.slice(firstBadIndex(run, triggered))
            run.waste_calls = wasted.length
            run.waste_tokens = wasted.reduce((sum, step)=>sum + step.tokens, 0)
            run.waste_usd = round(wasted.reduce((sum, step)=>sum + step.cost, 0))
        }
        if(run.would_stop_at_call !== null){
            const saved = run.steps.slice(run.would_stop_at_call - 1)
            run.saved_calls = saved.length
            run.saved_tokens = saved.reduce((sum, step)=>sum + step.tokens, 0)
            run.saved_usd = round(saved.reduce((sum, step)=>sum + step.cost, 0))
        }
        const {agentId, firstTs, lastTs, steps, seen, ...report} = run
        reports.push({...report, cost_usd: round(report.cost_usd), duration_s: Math.round((lastTs - firstTs) / 1000)})
    }
    reports.sort((a, b)=>b.findings.length - a.findings.length || b.waste_tokens - a.waste_tokens || b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens))
    const verdicts = Object.fromEntries(detectorNames.map((name)=>[name, {approaching: 0, triggered: 0}])) as Report["summary"]["verdicts"]
    for(const run of reports){
        for(const finding of run.findings){
            verdicts[finding.detector][finding.level === "triggered" ? "triggered" : "approaching"]++
        }
    }
    const agents = new Map<string, Report["agents"][number]>()
    for(const run of runs.values()){
        const entry = agents.get(run.agentId) ?? {agent: run.agent, id: run.agentId, runs: 0, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0}
        entry.runs++
        entry.calls += run.calls
        entry.input_tokens += run.input_tokens
        entry.output_tokens += run.output_tokens
        entry.cost_usd = round(entry.cost_usd + run.cost_usd)
        agents.set(run.agentId, entry)
    }
    const sum = (pick: (run: RunReport)=>number)=>reports.reduce((total, run)=>total + pick(run), 0)
    return {
        inputs: parsed.files,
        summary: {
            runs: reports.length,
            runs_with_findings: reports.filter((run)=>run.findings.length > 0).length,
            model_calls: sum((run)=>run.calls),
            input_tokens: sum((run)=>run.input_tokens),
            output_tokens: sum((run)=>run.output_tokens),
            cost_usd: round(sum((run)=>run.cost_usd)),
            unpriced_calls: sum((run)=>run.unpriced_calls),
            verdicts,
            waste_tokens: sum((run)=>run.waste_tokens),
            waste_usd: round(sum((run)=>run.waste_usd)),
            runs_stopped: reports.filter((run)=>run.would_stop_at_call !== null).length,
            saved_calls: sum((run)=>run.saved_calls),
            saved_tokens: sum((run)=>run.saved_tokens),
            saved_usd: round(sum((run)=>run.saved_usd))
        },
        runs: reports,
        agents: [...agents.values()].sort((a, b)=>b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens)),
        notes: parsed.notes
    }
}

const n = (value: number)=>value.toLocaleString("en-US")
const usd = (value: number)=>`$${value.toFixed(2)}`

export const formatReport = (report: Report)=>{
    const lines: string[] = []
    const {summary} = report
    lines.push("Agent Gate analysis")
    for(const input of report.inputs){
        lines.push(`  ${input.file}: ${input.format}, ${n(input.records)} records, ${n(input.events)} events${input.skipped > 0 ? `, ${n(input.skipped)} skipped` : ""}`)
    }
    lines.push("")
    lines.push(`  ${n(summary.runs)} runs, ${n(summary.model_calls)} model calls, ${n(summary.input_tokens)} tokens in, ${n(summary.output_tokens)} out, ${usd(summary.cost_usd)}${summary.unpriced_calls > 0 ? ` (${n(summary.unpriced_calls)} calls unpriced)` : ""}`)
    const verdictText = (Object.entries(summary.verdicts) as [string, {approaching: number, triggered: number}][]).map(([detector, counts])=>counts.approaching + counts.triggered === 0 ? `${detector} none` : `${detector} ${counts.triggered} triggered, ${counts.approaching} approaching`).join("; ")
    lines.push(`  verdicts: ${verdictText}`)
    lines.push(`  observed waste: ${n(summary.waste_tokens)} tokens from the first bad step on (${usd(summary.waste_usd)})`)
    if(summary.runs_stopped > 0){
        lines.push(`  savings with this policy enforced: ${n(summary.runs_stopped)} run(s) stopped, ${n(summary.saved_calls)} calls, ${n(summary.saved_tokens)} tokens and ${usd(summary.saved_usd)} not spent`)
    }else{
        lines.push("  savings with this policy enforced: none, it would not have stopped any run in these records")
    }
    const flagged = report.runs.filter((run)=>run.findings.length > 0)
    if(flagged.length > 0){
        lines.push("")
        lines.push("Runs with findings")
        for(const run of flagged){
            lines.push(`  ${run.run}  agent ${run.agent}${run.session ? `, session ${run.session}` : ""}`)
            lines.push(`    ${n(run.calls)} calls, ${n(run.input_tokens)} in / ${n(run.output_tokens)} out, ${usd(run.cost_usd)}, ${run.duration_s}s`)
            for(const finding of run.findings){
                lines.push(`    ${finding.detector} ${finding.level} at call ${finding.at_call} (${finding.signal}${finding.degraded ? `, degraded: missing ${finding.missing.join(", ")}` : ""}): ${finding.summary}`)
                lines.push(`      policy action: ${finding.action}; step ${finding.step}${finding.first_bad_step ? `; first bad step ${finding.first_bad_step}` : ""}`)
                if(finding.level === "triggered"){
                    lines.push(`      Suggested fix: ${finding.suggested_fix}`)
                }
            }
            if(run.would_stop_at_call !== null){
                lines.push(`    this policy would have stopped the run at call ${run.would_stop_at_call}, saving ${n(run.saved_calls)} calls, ${n(run.saved_tokens)} tokens, ${usd(run.saved_usd)}`)
            }
            if(run.waste_calls > 0){
                lines.push(`    waste: ${n(run.waste_calls)} calls, ${n(run.waste_tokens)} tokens, ${usd(run.waste_usd)} from the first bad step on`)
            }
        }
    }
    const clean = report.runs.length - flagged.length
    if(clean > 0){
        lines.push("")
        lines.push(`  ${n(clean)} runs with no findings`)
    }
    if(report.agents.length > 0){
        lines.push("")
        lines.push("Agents")
        for(const agent of report.agents.slice(0, 10)){
            lines.push(`  ${agent.agent.padEnd(28)} ${String(agent.runs).padStart(5)} runs ${n(agent.calls).padStart(7)} calls ${n(agent.input_tokens + agent.output_tokens).padStart(10)} tokens ${usd(agent.cost_usd).padStart(9)}`)
        }
    }
    if(report.notes.length > 0){
        lines.push("")
        lines.push("Notes")
        for(const note of report.notes){
            lines.push(`  ${note}`)
        }
    }
    return lines.join("\n")
}
