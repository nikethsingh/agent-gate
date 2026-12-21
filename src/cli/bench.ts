import fs from "node:fs"
import path from "node:path"
import {analyze, type Finding} from "./analyze.ts"
import {parsePolicy, type Policy, type PolicyInput} from "../core/policy.ts"
import {costOf, emptyPrices, type PriceIndex} from "../core/prices.ts"
import type {DetectorName} from "../core/events.ts"

export type RunLabel = {
    label: string
    first_bad_call: number | null
    calls: number
    model?: string
    scenario?: string
}

export type DatasetMeta = {
    name: string
    version: string
    context_ceiling?: number
    notes?: string[]
}

export const detectorClasses: Record<string, string> = {
    exact_loop: "loop_exact",
    cycle_loop: "loop_cycle",
    stall: "stall",
    error_cascade: "error_cascade",
    context_bloat: "context_bloat"
}

export type DetectorScore = {
    detector: string
    target: string
    positives: number
    caught: number
    missed: number
    false_positives: number
    honest_runs: number
    also_fired_on_other_runaways: number
    precision: number | null
    recall: number | null
    median_calls_to_detect: number | null
    median_tokens_to_detect: number | null
    median_usd_to_detect: number | null
}

export type BenchReport = {
    dataset: DatasetMeta
    runs: number
    by_label: Record<string, number>
    detectors: DetectorScore[]
    any: {runaways: number, caught: number, honest_runs: number, honest_flagged: number}
    per_run: {id: string, label: string, calls: number, fired: string[]}[]
    policy_note: string
}

type Step = {tokens: number, cost: number}

const median = (values: number[])=>{
    if(values.length === 0){
        return null
    }
    const sorted = [...values].sort((a, b)=>a - b)
    const middle = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 1 ? sorted[middle] as number : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
}

const ratio = (top: number, bottom: number)=>bottom === 0 ? null : Math.round(top / bottom * 1000) / 1000

export const benchPolicy = (meta: DatasetMeta, extra: PolicyInput = {}): Policy=>{
    return parsePolicy({
        ...extra,
        context_bloat: {max_input_tokens: meta.context_ceiling, ...(extra.context_bloat ?? {})},
        caps: {run: {model_calls: 100000, wall_clock_s: 864000, total_tokens: 1000000000, spend_usd: 100000}, ...(extra.caps ?? {})}
    })
}

const stepsOf = (text: string, prices: PriceIndex)=>{
    const steps: Step[] = []
    for(const line of text.split("\n")){
        if(!line.trim()){
            continue
        }
        let entry: Record<string, unknown>
        try{
            entry = JSON.parse(line) as Record<string, unknown>
        }catch(error){
            continue
        }
        if(entry.kind !== "post_call"){
            continue
        }
        const usage = entry.usage as {inputTokens: number, outputTokens: number, cachedInputTokens?: number} | null
        const price = prices.price(typeof entry.model === "string" ? entry.model : null)
        steps.push({tokens: usage ? usage.inputTokens + usage.outputTokens : 0, cost: usage && price ? costOf(usage, price) : 0})
    }
    return steps
}

export const loadDataset = (dir: string)=>{
    const labels = JSON.parse(fs.readFileSync(path.join(dir, "labels.json"), "utf8")) as {dataset: DatasetMeta, runs: Record<string, RunLabel>}
    const runs = Object.entries(labels.runs).map(([id, label])=>({id, label, text: fs.readFileSync(path.join(dir, "runs", `${id}.jsonl`), "utf8")}))
    return {meta: labels.dataset, runs}
}

export const bench = (dataset: {meta: DatasetMeta, runs: {id: string, label: RunLabel, text: string}[]}, options: {policy?: PolicyInput, prices?: PriceIndex} = {}): BenchReport=>{
    const prices = options.prices ?? emptyPrices
    const policy = benchPolicy(dataset.meta, options.policy)
    const perRun: BenchReport["per_run"] = []
    const fired = new Map<string, Map<string, Finding>>()
    const steps = new Map<string, Step[]>()
    const byLabel: Record<string, number> = {}
    for(const run of dataset.runs){
        byLabel[run.label.label] = (byLabel[run.label.label] ?? 0) + 1
        const report = analyze([{file: `${run.id}.jsonl`, text: run.text}], {policy, prices})
        const first = new Map<string, Finding>()
        for(const item of report.runs){
            for(const finding of item.findings){
                if(finding.level === "triggered" && !first.has(finding.detector)){
                    first.set(finding.detector, finding)
                }
            }
        }
        fired.set(run.id, first)
        steps.set(run.id, stepsOf(run.text, prices))
        perRun.push({id: run.id, label: run.label.label, calls: run.label.calls, fired: [...first.keys()].filter((name)=>name !== "budget_overrun")})
    }
    const honest = dataset.runs.filter((run)=>run.label.label.startsWith("ok_"))
    const runaways = dataset.runs.filter((run)=>!run.label.label.startsWith("ok_"))
    const detectors: DetectorScore[] = Object.entries(detectorClasses).map(([detector, target])=>{
        const positives = dataset.runs.filter((run)=>run.label.label === target)
        const caught = positives.filter((run)=>fired.get(run.id)?.has(detector))
        const falsePositives = honest.filter((run)=>fired.get(run.id)?.has(detector))
        const otherRunaways = runaways.filter((run)=>run.label.label !== target && fired.get(run.id)?.has(detector))
        const calls: number[] = []
        const tokens: number[] = []
        const usd: number[] = []
        for(const run of caught){
            const finding = fired.get(run.id)?.get(detector) as Finding
            const firstBad = run.label.first_bad_call ?? 1
            calls.push(Math.max(0, finding.at_call - firstBad))
            const spent = (steps.get(run.id) ?? []).slice(firstBad - 1, finding.at_call - 1)
            tokens.push(spent.reduce((sum, step)=>sum + step.tokens, 0))
            usd.push(spent.reduce((sum, step)=>sum + step.cost, 0))
        }
        return {
            detector,
            target,
            positives: positives.length,
            caught: caught.length,
            missed: positives.length - caught.length,
            false_positives: falsePositives.length,
            honest_runs: honest.length,
            also_fired_on_other_runaways: otherRunaways.length,
            precision: ratio(caught.length, caught.length + falsePositives.length),
            recall: ratio(caught.length, positives.length),
            median_calls_to_detect: median(calls),
            median_tokens_to_detect: median(tokens),
            median_usd_to_detect: usd.length ? Math.round((median(usd) as number) * 1e6) / 1e6 : null
        }
    })
    const anyFired = (id: string)=>[...(fired.get(id)?.keys() ?? [])].some((name)=>name !== "budget_overrun")
    return {
        dataset: dataset.meta,
        runs: dataset.runs.length,
        by_label: byLabel,
        detectors,
        any: {runaways: runaways.length, caught: runaways.filter((run)=>anyFired(run.id)).length, honest_runs: honest.length, honest_flagged: honest.filter((run)=>anyFired(run.id)).length},
        per_run: perRun,
        policy_note: `default thresholds; run caps lifted so only pattern detectors are measured; context_bloat ceiling ${dataset.meta.context_ceiling ?? "off"} tokens`
    }
}

const pct = (value: number | null)=>value === null ? "n/a" : `${Math.round(value * 100)}%`
const num = (value: number | null)=>value === null ? "n/a" : value.toLocaleString("en-US")

export const formatBench = (report: BenchReport)=>{
    const lines: string[] = []
    lines.push(`Agent Gate benchmark: ${report.dataset.name} ${report.dataset.version}, ${report.runs} runs`)
    lines.push(`  labels: ${Object.entries(report.by_label).map(([label, count])=>`${label} ${count}`).join(", ")}`)
    lines.push(`  ${report.policy_note}`)
    lines.push("")
    lines.push("  detector        target          caught  precision  recall  false pos.  calls to detect  tokens to detect")
    for(const item of report.detectors){
        lines.push(`  ${item.detector.padEnd(15)} ${item.target.padEnd(15)} ${`${item.caught}/${item.positives}`.padStart(6)}  ${pct(item.precision).padStart(9)}  ${pct(item.recall).padStart(6)}  ${`${item.false_positives}/${item.honest_runs}`.padStart(10)}  ${num(item.median_calls_to_detect).padStart(15)}  ${num(item.median_tokens_to_detect).padStart(16)}`)
    }
    lines.push("")
    lines.push(`  any pattern detector: caught ${report.any.caught} of ${report.any.runaways} runaways, flagged ${report.any.honest_flagged} of ${report.any.honest_runs} honest runs`)
    return lines.join("\n")
}

const escape = (text: string)=>text.replace(/[&<>"']/g, (char)=>({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"})[char] as string)

export const benchHtml = (report: BenchReport)=>{
    const bar = (value: number | null, color: string)=>value === null ? "<span class=\"muted\">n/a</span>" : `<span class="bar"><span style="width:${Math.round(value * 100)}%;background:${color}"></span></span> ${pct(value)}`
    const rows = report.detectors.map((item)=>`<tr><td><strong>${escape(item.detector)}</strong><div class="muted">${escape(item.target)}</div></td><td class="num">${item.caught} / ${item.positives}</td><td>${bar(item.precision, "var(--good)")}</td><td>${bar(item.recall, "var(--accent)")}</td><td class="num">${item.false_positives} / ${item.honest_runs}</td><td class="num">${item.also_fired_on_other_runaways}</td><td class="num">${num(item.median_calls_to_detect)}</td><td class="num">${num(item.median_tokens_to_detect)}</td></tr>`).join("")
    const labelRows = Object.entries(report.by_label).sort().map(([label, count])=>`<tr><td>${escape(label)}</td><td class="num">${count}</td></tr>`).join("")
    const runRows = report.per_run.map((run)=>`<tr><td>${escape(run.id)}</td><td>${escape(run.label)}</td><td class="num">${run.calls}</td><td>${run.fired.length ? escape(run.fired.join(", ")) : "<span class=\"muted\">none</span>"}</td></tr>`).join("")
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Gate benchmark · ${escape(report.dataset.name)} ${escape(report.dataset.version)}</title>
<style>
:root{color-scheme: light dark; --bg:#f7f7f5; --panel:#fff; --ink:#1d1d1b; --muted:#6b6b66; --line:#e3e2dc; --accent:#2f5bd3; --good:#2e7d32}
@media (prefers-color-scheme: dark){:root{--bg:#161615; --panel:#1f1f1d; --ink:#ecebe6; --muted:#a3a29b; --line:#34332f; --accent:#8fb0ff; --good:#8bd18f}}
body{margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif}
main{max-width:1100px; margin:0 auto; padding:28px 24px 60px}
h1{font-size:22px; margin:0 0 4px} h2{font-size:16px; margin:28px 0 10px}
section{background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 18px; overflow-x:auto}
table{width:100%; border-collapse:collapse; font-size:13px} th,td{text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top}
th{color:var(--muted); font-weight:600} td.num{font-variant-numeric:tabular-nums; text-align:right}
.muted{color:var(--muted)} .bar{display:inline-block; width:90px; height:8px; background:var(--line); border-radius:4px; vertical-align:middle; overflow:hidden} .bar span{display:block; height:100%}
.kpis{display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:12px; margin-top:16px}
.kpi{background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:12px 16px} .kpi b{display:block; font-size:24px}
details summary{cursor:pointer; color:var(--accent)}
</style></head><body><main>
<h1>Agent Gate detector benchmark</h1>
<div class="muted">${escape(report.dataset.name)} ${escape(report.dataset.version)} · ${report.runs} runs · ${escape(report.policy_note)}</div>
<div class="kpis">
<div class="kpi"><span class="muted">Runaways caught by any pattern detector</span><b>${report.any.caught} / ${report.any.runaways}</b></div>
<div class="kpi"><span class="muted">Honest runs flagged</span><b>${report.any.honest_flagged} / ${report.any.honest_runs}</b></div>
</div>
<h2>Per detector</h2>
<section><table><tr><th>Detector</th><th>Caught</th><th>Precision</th><th>Recall</th><th>False positives on honest runs</th><th>Also fired on other runaways</th><th>Median calls to detect</th><th>Median tokens to detect</th></tr>${rows}</table>
<p class="muted">Precision counts a verdict on an honest run (labels starting with ok_) as a false positive. A verdict on a different kind of runaway is not counted against precision and is shown separately. Calls and tokens to detect are measured from the run's first bad call to the call that got the verdict.</p></section>
<h2>Dataset</h2>
<section><table><tr><th>Label</th><th>Runs</th></tr>${labelRows}</table>${(report.dataset.notes ?? []).map((note)=>`<p class="muted">${escape(note)}</p>`).join("")}</section>
<h2>Every run</h2>
<section><details><summary>Show ${report.per_run.length} runs</summary><table><tr><th>Run</th><th>Label</th><th>Calls</th><th>Pattern detectors that triggered</th></tr>${runRows}</table></details></section>
</main></body></html>
`
}
