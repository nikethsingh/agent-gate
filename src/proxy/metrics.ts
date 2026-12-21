export type Labels = Record<string, string>

type Kind = "counter" | "gauge" | "histogram"

type Series = {
    labels: Labels
    value: number
    buckets?: number[]
    sum?: number
    count?: number
    created: number
}

type Family = {
    name: string
    help: string
    kind: Kind
    bounds?: number[]
    series: Map<string, Series>
}

export const tokenBuckets = [100, 1000, 4000, 16000, 64000, 256000, 1000000, 4000000]
export const secondBuckets = [0.05, 0.25, 1, 2.5, 5, 10, 30, 60, 120, 300]
export const decisionBuckets = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1]

const maxSeries = 2000
const maxValueLength = 120

const escape = (value: string)=>value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, "\\\"")

const keyOf = (labels: Labels)=>Object.keys(labels).sort().map((name)=>`${name}=${labels[name]}`).join("\u0000")

const render = (labels: Labels)=>{
    const names = Object.keys(labels).sort()
    if(names.length === 0){
        return ""
    }
    return `{${names.map((name)=>`${name}="${escape(labels[name] as string)}"`).join(",")}}`
}

const number = (value: number)=>{
    if(value === Infinity){
        return "+Inf"
    }
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e9) / 1e9)
}

export const openMetricsType = "application/openmetrics-text; version=1.0.0; charset=utf-8"
export const prometheusType = "text/plain; version=0.0.4; charset=utf-8"

export const createRegistry = (clock: ()=>number = Date.now)=>{
    const families = new Map<string, Family>()
    const startedAt = clock() / 1000
    let overflow = 0

    const family = (name: string, help: string, kind: Kind, bounds?: number[])=>{
        const existing = families.get(name)
        if(existing){
            return existing
        }
        const created: Family = {name, help, kind, bounds, series: new Map()}
        families.set(name, created)
        return created
    }

    const clean = (labels: Labels)=>{
        const out: Labels = {}
        for(const [name, value] of Object.entries(labels)){
            out[name] = value.slice(0, maxValueLength)
        }
        return out
    }

    const seriesFor = (item: Family, given: Labels)=>{
        let labels = clean(given)
        let key = keyOf(labels)
        let found = item.series.get(key)
        if(found){
            return found
        }
        if(item.series.size >= maxSeries){
            overflow++
            labels = Object.fromEntries(Object.keys(labels).map((name)=>[name, "other"]))
            key = keyOf(labels)
            found = item.series.get(key)
            if(found){
                return found
            }
        }
        const at = clock() / 1000
        const created: Series = item.kind === "histogram" ? {labels, value: 0, buckets: (item.bounds ?? []).map(()=>0), sum: 0, count: 0, created: at} : {labels, value: 0, created: at}
        item.series.set(key, created)
        return created
    }

    const counter = (name: string, help: string)=>{
        const item = family(name, help, "counter")
        return (labels: Labels = {}, by = 1)=>{
            if(!Number.isFinite(by) || by < 0){
                return
            }
            seriesFor(item, labels).value += by
        }
    }

    const histogram = (name: string, help: string, bounds: number[])=>{
        const item = family(name, help, "histogram", bounds)
        return (labels: Labels, value: number)=>{
            if(!Number.isFinite(value) || value < 0){
                return
            }
            const series = seriesFor(item, labels)
            const buckets = series.buckets as number[]
            bounds.forEach((bound, index)=>{
                if(value <= bound){
                    buckets[index] = (buckets[index] ?? 0) + 1
                }
            })
            series.sum = (series.sum ?? 0) + value
            series.count = (series.count ?? 0) + 1
        }
    }

    const gauge = (name: string, help: string)=>{
        const item = family(name, help, "gauge")
        return {
            reset: ()=>item.series.clear(),
            set: (labels: Labels, value: number)=>{
                if(Number.isFinite(value)){
                    seriesFor(item, labels).value = value
                }
            }
        }
    }

    const exposition = (openMetrics = false)=>{
        const lines: string[] = []
        const counterBase = (name: string)=>openMetrics ? name.replace(/_total$/, "") : name
        for(const item of families.values()){
            const familyName = item.kind === "counter" ? counterBase(item.name) : item.name
            lines.push(`# HELP ${familyName} ${item.help}`)
            lines.push(`# TYPE ${familyName} ${item.kind}`)
            for(const series of item.series.values()){
                if(item.kind === "gauge"){
                    lines.push(`${item.name}${render(series.labels)} ${number(series.value)}`)
                    continue
                }
                if(item.kind === "counter"){
                    lines.push(`${item.name}${render(series.labels)} ${number(series.value)}`)
                    if(openMetrics){
                        lines.push(`${familyName}_created${render(series.labels)} ${number(series.created)}`)
                    }
                    continue
                }
                const bounds = item.bounds ?? []
                bounds.forEach((bound, index)=>{
                    lines.push(`${item.name}_bucket${render({...series.labels, le: number(bound)})} ${number((series.buckets as number[])[index] as number)}`)
                })
                lines.push(`${item.name}_bucket${render({...series.labels, le: "+Inf"})} ${number(series.count ?? 0)}`)
                lines.push(`${item.name}_sum${render(series.labels)} ${number(series.sum ?? 0)}`)
                lines.push(`${item.name}_count${render(series.labels)} ${number(series.count ?? 0)}`)
                if(openMetrics){
                    lines.push(`${item.name}_created${render(series.labels)} ${number(series.created)}`)
                }
            }
        }
        const dropped = counterBase("agent_gate_metric_series_dropped_total")
        lines.push(`# HELP ${dropped} Updates folded into "other" because a metric already had 2000 label sets`)
        lines.push(`# TYPE ${dropped} counter`)
        lines.push(`agent_gate_metric_series_dropped_total ${overflow}`)
        if(openMetrics){
            lines.push(`${dropped}_created ${number(startedAt)}`)
            lines.push("# EOF")
        }
        return `${lines.join("\n")}\n`
    }

    const names = ()=>[...families.values()].map((item)=>({name: item.name, kind: item.kind}))

    const snapshot = ()=>[...families.values()].map((item)=>({
        name: item.name,
        help: item.help,
        kind: item.kind,
        bounds: item.bounds ?? [],
        series: [...item.series.values()].map((series)=>({labels: {...series.labels}, value: series.value, buckets: series.buckets ? [...series.buckets] : [], sum: series.sum ?? 0, count: series.count ?? 0, created: series.created}))
    }))

    return {counter, histogram, gauge, exposition, names, snapshot}
}

export type Registry = ReturnType<typeof createRegistry>

export type GateMetrics = ReturnType<typeof createGateMetrics>

export const createGateMetrics = (provider: string)=>{
    const registry = createRegistry()
    const base = (agent: string, model: string | null)=>({gen_ai_agent_name: agent, gen_ai_request_model: model ?? "unknown", gen_ai_provider_name: provider})
    const calls = registry.counter("agent_gate_calls_total", "Model calls seen by Agent Gate, by decision: allowed, warned, refused, unjudged (passed through or failed open)")
    const tokens = registry.histogram("gen_ai_client_token_usage", "Tokens per model call as reported by the provider (OpenTelemetry GenAI), by gen_ai_token_type: input, output, cached_input", tokenBuckets)
    const duration = registry.histogram("gen_ai_client_operation_duration_seconds", "Model call duration seen by the proxy (OpenTelemetry GenAI)", secondBuckets)
    const spend = registry.counter("agent_gate_spend_usd_total", "Spend priced from the price table, in US dollars")
    const unpriced = registry.counter("agent_gate_unpriced_calls_total", "Successful calls that spend caps could not count, by reason: no_usage, no_price")
    const verdicts = registry.counter("agent_gate_verdicts_total", "Verdicts by detector, signal, level and action")
    const loops = registry.counter("agent_gate_loops_detected_total", "Loops detected by the exact-loop detector, by signal, level and action")
    const decisions = registry.histogram("agent_gate_decision_duration_seconds", "Time Agent Gate spent judging one call", decisionBuckets)
    const failOpen = registry.counter("agent_gate_fail_open_total", "Calls forwarded unjudged because of Agent Gate's own error, by stage")
    const upstreamErrors = registry.counter("agent_gate_upstream_errors_total", "Calls the upstream model API could not complete")
    const cutOff = registry.counter("agent_gate_calls_cut_off_total", "Calls cut off by the per-call time limit")
    const limitValue = registry.gauge("agent_gate_limit_value", "Configured limits by scope, limit name and agent (default = the policy's global value)")
    const usageRatio = registry.gauge("agent_gate_limit_usage_ratio", "Highest use of a limit among live runs or windows, as a share of the limit (1 = at the limit)")
    const runsActive = registry.gauge("agent_gate_runs_active", "Runs Agent Gate is tracking, by agent")
    const runsDenied = registry.gauge("agent_gate_runs_denied", "Keys currently refused, by scope")
    const runSeconds = registry.gauge("agent_gate_run_max_duration_seconds", "Longest live run per agent, in seconds since its first call")
    const lastStop = registry.gauge("agent_gate_last_stop_timestamp_seconds", "Unix time in seconds (UTC) of the most recent stop, by detector")
    const judgeJobs = registry.gauge("agent_gate_judge_jobs", "Judge jobs since start, by outcome: judged, dropped (queue full) or failed (endpoint error or timeout)")
    const started = registry.gauge("agent_gate_start_time_seconds", "Unix time in seconds (UTC) when this proxy started")
    started.set({}, Date.now() / 1000)

    return {
        registry,
        base,
        calls,
        tokens,
        duration,
        spend,
        unpriced,
        verdicts,
        loops,
        decisions,
        failOpen,
        upstreamErrors,
        cutOff,
        limitValue,
        usageRatio,
        runsActive,
        runsDenied,
        runSeconds,
        judgeJobs,
        lastStop
    }
}
