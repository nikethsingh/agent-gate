import YAML from "yaml"
import {readInputs, type InputFile} from "./inputs.ts"
import {analyze} from "./analyze.ts"
import {costOf, type PriceIndex} from "../core/prices.ts"
import type {Policy} from "../core/policy.ts"
import type {PostCallEvent} from "../core/events.ts"

export type BaselineOptions = {
    policy: Policy
    prices: PriceIndex
    percentile?: number
    headroom?: number
    minRuns?: number
    since?: number
}

export type AgentBaseline = {
    agent: string
    runs: number
    excluded: number
    caps: {model_calls: number, wall_clock_s: number, total_tokens: number}
    cost_velocity: {usd_per_step?: number, tokens_per_step?: number, sustained: number}
}

const quantile = (values: number[], q: number)=>{
    if(values.length === 0){
        return 0
    }
    const sorted = [...values].sort((a, b)=>a - b)
    const position = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
    return sorted[position] as number
}

const roundUp = (value: number)=>{
    if(value <= 10){
        return Math.ceil(value)
    }
    const magnitude = 10 ** Math.floor(Math.log10(value))
    return Math.ceil(value / (magnitude / 10)) * (magnitude / 10)
}

export const baseline = (inputs: InputFile[], options: BaselineOptions)=>{
    const percentile = options.percentile ?? 0.95
    const headroom = options.headroom ?? 1.5
    const minRuns = options.minRuns ?? 20
    if(!(percentile > 0 && percentile < 1)){
        throw new Error("--percentile must be between 0 and 1, such as 0.95")
    }
    if(!(headroom >= 1)){
        throw new Error("--headroom must be 1 or more")
    }
    if(!Number.isInteger(minRuns) || minRuns < 2){
        throw new Error("--min-runs must be a whole number of at least 2")
    }
    const report = analyze(inputs, {policy: options.policy, prices: options.prices})
    const {events} = readInputs(inputs, options.policy.identity)
    const flagged = new Set(report.runs.filter((run)=>run.findings.some((finding)=>finding.level === "triggered")).map((run)=>run.run))
    const stepsByAgent = new Map<string, {usd: number[], tokens: number[]}>()
    for(const event of events){
        if(event.kind !== "post_call" || !event.ok || !event.usage || flagged.has(event.runKey) || (options.since !== undefined && event.ts < options.since)){
            continue
        }
        const post = event as PostCallEvent
        const usage = post.usage as NonNullable<PostCallEvent["usage"]>
        const price = options.prices.price(post.model)
        const counted = usage.inputTokens - Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0) + usage.outputTokens
        const entry = stepsByAgent.get(post.agent) ?? {usd: [], tokens: []}
        entry.tokens.push(counted)
        if(price){
            entry.usd.push(costOf(usage, price))
        }
        stepsByAgent.set(post.agent, entry)
    }
    const byAgent = new Map<string, typeof report.runs>()
    for(const run of report.runs){
        byAgent.set(run.agent, [...(byAgent.get(run.agent) ?? []), run])
    }
    const agents: AgentBaseline[] = []
    const skipped: {agent: string, runs: number, why: string}[] = []
    for(const [agent, runs] of byAgent){
        const clean = runs.filter((run)=>!flagged.has(run.run))
        if(clean.length < minRuns){
            skipped.push({agent, runs: clean.length, why: `only ${clean.length} clean runs; at least ${minRuns} are needed to learn from`})
            continue
        }
        const steps = stepsByAgent.get(agent) ?? {usd: [], tokens: []}
        const usdStep = steps.usd.length >= minRuns ? quantile(steps.usd, percentile) : undefined
        agents.push({
            agent,
            runs: clean.length,
            excluded: runs.length - clean.length,
            caps: {
                model_calls: roundUp(quantile(clean.map((run)=>run.calls), percentile) * headroom),
                wall_clock_s: roundUp(Math.max(60, quantile(clean.map((run)=>run.duration_s), percentile) * headroom)),
                total_tokens: roundUp(Math.max(1000, quantile(clean.map((run)=>run.input_tokens + run.output_tokens), percentile) * headroom))
            },
            cost_velocity: {...(usdStep !== undefined && usdStep > 0 ? {usd_per_step: Math.round(usdStep * headroom * 1e6) / 1e6} : {}), ...(steps.tokens.length >= minRuns ? {tokens_per_step: roundUp(Math.max(100, quantile(steps.tokens, percentile) * headroom))} : {}), sustained: 3}
        })
    }
    return {agents, skipped, percentile, headroom, flagged: flagged.size}
}

export const baselineYaml = (result: ReturnType<typeof baseline>)=>{
    const agents: Record<string, unknown> = {}
    for(const item of result.agents){
        agents[item.agent] = {caps: {run: item.caps}, cost_velocity: item.cost_velocity}
    }
    const header = [
        "# Proposed by agent-gate baseline. Review before you use it: these values come from your own recent traffic.",
        `# Each value is the ${Math.round(result.percentile * 100)}th percentile of clean runs (or steps) times ${result.headroom}, rounded up.`,
        `# ${result.flagged} run(s) with a triggered verdict were left out, so a loop cannot teach a looser cap.`,
        ...result.agents.map((item)=>`# ${item.agent}: learned from ${item.runs} clean runs, ${item.excluded} excluded`),
        ...result.skipped.map((item)=>`# ${item.agent}: skipped, ${item.why}`),
        "# cost_velocity warns when this many steps in a row each cost more than the learned step cost."
    ]
    return `${header.join("\n")}\n${YAML.stringify({agents})}`
}
