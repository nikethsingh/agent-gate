import {randomBytes} from "node:crypto"
import type {Registry} from "../proxy/metrics.ts"

export type AnyValue = {stringValue: string} | {intValue: number} | {doubleValue: number} | {boolValue: boolean} | {arrayValue: {values: AnyValue[]}}

export type KeyValue = {key: string, value: AnyValue}

export type OtlpSpan = {
    traceId: string
    spanId: string
    parentSpanId?: string
    name: string
    kind: number
    startTimeUnixNano: string
    endTimeUnixNano: string
    attributes: KeyValue[]
    status: {code?: number, message?: string}
}

export type OtlpLog = {
    timeUnixNano: string
    observedTimeUnixNano: string
    severityNumber: number
    severityText: string
    eventName: string
    body: AnyValue
    attributes: KeyValue[]
    traceId?: string
    spanId?: string
}

export type OtlpConfig = {
    endpoint: string
    headers?: Record<string, string>
    serviceName?: string
    resource?: Record<string, string>
    maxQueue?: number
    flushMs?: number
    metricsMs?: number
    registry?: Registry
    prepare?: ()=>void
    traces?: boolean
    logs?: boolean
    send?: (url: string, body: string, headers: Record<string, string>)=>Promise<number>
    now?: ()=>number
    log?: (label: string, data: Record<string, unknown>)=>void
}

export const severity = {info: 9, warn: 13, error: 17} as const

const scope = {name: "agent-gate", version: "0.1.0"}

export const nanos = (ms: number)=>`${BigInt(Math.round(ms * 1000)) * 1000n}`

export const value = (item: unknown): AnyValue=>{
    if(typeof item === "number"){
        return Number.isInteger(item) ? {intValue: item} : {doubleValue: item}
    }
    if(typeof item === "boolean"){
        return {boolValue: item}
    }
    if(Array.isArray(item)){
        return {arrayValue: {values: item.map((entry)=>value(entry))}}
    }
    return {stringValue: typeof item === "string" ? item : JSON.stringify(item) ?? ""}
}

export const attributes = (record: Record<string, unknown>): KeyValue[]=>{
    return Object.entries(record).filter(([, item])=>item !== undefined && item !== null).map(([key, item])=>({key, value: value(item)}))
}

export const newSpanId = ()=>randomBytes(8).toString("hex")
export const newTraceId = ()=>randomBytes(16).toString("hex")

export const parseHeaders = (text: string | undefined)=>{
    const out: Record<string, string> = {}
    for(const pair of (text ?? "").split(",")){
        const at = pair.indexOf("=")
        if(at <= 0){
            continue
        }
        const decode = (text: string)=>{
            try{
                return decodeURIComponent(text)
            }catch(error){
                return text
            }
        }
        const key = decode(pair.slice(0, at).trim())
        const item = decode(pair.slice(at + 1).trim())
        if(key){
            out[key] = item
        }
    }
    return out
}

const otelName = (name: string)=>{
    const known: Record<string, string> = {
        gen_ai_client_token_usage: "gen_ai.client.token.usage",
        gen_ai_client_operation_duration_seconds: "gen_ai.client.operation.duration"
    }
    if(known[name]){
        return known[name] as string
    }
    return name.replace(/_total$/, "").replace(/_seconds$/, "").replace(/^agent_gate_/, "agent_gate.")
}

const otelUnit = (name: string)=>{
    if(name === "gen_ai_client_token_usage"){
        return "{token}"
    }
    if(name.endsWith("_seconds")){
        return "s"
    }
    if(name.includes("_usd")){
        return "USD"
    }
    return "1"
}

const otelLabel = (label: string)=>{
    const known: Record<string, string> = {
        gen_ai_agent_name: "gen_ai.agent.name",
        gen_ai_request_model: "gen_ai.request.model",
        gen_ai_provider_name: "gen_ai.provider.name",
        gen_ai_token_type: "gen_ai.token.type",
        error_type: "error.type"
    }
    return known[label] ?? `agent_gate.${label}`
}

export const metricsPayload = (registry: Registry, resource: KeyValue[], now: number, startMs: number)=>{
    const time = nanos(now)
    const metrics = registry.snapshot().filter((family)=>family.series.length > 0).map((family)=>{
        const base = {name: otelName(family.name), description: family.help, unit: otelUnit(family.name)}
        const points = family.series.map((series)=>({attributes: Object.entries(series.labels).map(([key, item])=>({key: otelLabel(key), value: {stringValue: item}})), startTimeUnixNano: nanos(Math.min(series.created * 1000, now)), timeUnixNano: time, series}))
        if(family.kind === "gauge"){
            return {...base, gauge: {dataPoints: points.map(({attributes: labels, timeUnixNano, series})=>({attributes: labels, timeUnixNano, asDouble: series.value}))}}
        }
        if(family.kind === "counter"){
            return {...base, sum: {aggregationTemporality: 2, isMonotonic: true, dataPoints: points.map(({attributes: labels, startTimeUnixNano, timeUnixNano, series})=>({attributes: labels, startTimeUnixNano, timeUnixNano, asDouble: series.value}))}}
        }
        return {...base, histogram: {aggregationTemporality: 2, dataPoints: points.map(({attributes: labels, startTimeUnixNano, timeUnixNano, series})=>{
            const cumulative = series.buckets
            const counts = cumulative.map((item, index)=>item - (index > 0 ? cumulative[index - 1] as number : 0))
            counts.push(series.count - (cumulative[cumulative.length - 1] ?? 0))
            return {attributes: labels, startTimeUnixNano, timeUnixNano, count: `${series.count}`, sum: series.sum, bucketCounts: counts.map((item)=>`${item}`), explicitBounds: family.bounds}
        })}}
    })
    return {resourceMetrics: [{resource: {attributes: resource}, scopeMetrics: [{scope, metrics}]}], startMs}
}

const defaultSend = async (url: string, body: string, headers: Record<string, string>)=>{
    const res = await fetch(url, {method: "POST", headers: {"content-type": "application/json", ...headers}, body, signal: AbortSignal.timeout(10000)})
    await res.arrayBuffer().catch(()=>undefined)
    return res.status
}

export const createOtlpExporter = (config: OtlpConfig)=>{
    const endpoint = config.endpoint.replace(/\/+$/, "")
    const headers = config.headers ?? {}
    const maxQueue = config.maxQueue ?? 2048
    const now = config.now ?? Date.now
    const send = config.send ?? defaultSend
    const log = config.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const startMs = now()
    const resource = attributes({"service.name": config.serviceName ?? "agent-gate", "service.version": "0.1.0", "telemetry.sdk.name": "agent-gate", "telemetry.sdk.language": "nodejs", ...config.resource})
    const spans: OtlpSpan[] = []
    const logs: OtlpLog[] = []
    const stats = {spansSent: 0, logsSent: 0, metricsSent: 0, dropped: 0, failures: 0}
    let busy = false
    let lastFailureLog = -Infinity

    const failed = (signal: string, detail: string)=>{
        stats.failures++
        const at = now()
        if(at - lastFailureLog > 60000){
            lastFailureLog = at
            log("otlp export failed=>", {signal, detail, note: "telemetry is dropped while the collector is unreachable; model calls are not affected"})
        }
    }

    const post = async (path: string, payload: unknown, signal: string)=>{
        try{
            const status = await send(`${endpoint}${path}`, JSON.stringify(payload), headers)
            if(status < 200 || status >= 300){
                failed(signal, `HTTP ${status}`)
                return false
            }
            return true
        }catch(error){
            failed(signal, error instanceof Error ? error.name : "error")
            return false
        }
    }

    const enqueue = <T>(queue: T[], item: T)=>{
        if(queue.length >= maxQueue){
            queue.shift()
            stats.dropped++
        }
        queue.push(item)
    }

    const flush = async ()=>{
        if(busy){
            return
        }
        busy = true
        try{
            if(spans.length > 0){
                const batch = spans.splice(0, 512)
                if(await post("/v1/traces", {resourceSpans: [{resource: {attributes: resource}, scopeSpans: [{scope, spans: batch}]}]}, "traces")){
                    stats.spansSent += batch.length
                }else{
                    stats.dropped += batch.length
                }
            }
            if(logs.length > 0){
                const batch = logs.splice(0, 512)
                if(await post("/v1/logs", {resourceLogs: [{resource: {attributes: resource}, scopeLogs: [{scope, logRecords: batch}]}]}, "logs")){
                    stats.logsSent += batch.length
                }else{
                    stats.dropped += batch.length
                }
            }
        }finally{
            busy = false
        }
    }

    const pushMetrics = async ()=>{
        if(!config.registry){
            return
        }
        try{
            config.prepare?.()
            const {resourceMetrics} = metricsPayload(config.registry, resource, now(), startMs)
            if(await post("/v1/metrics", {resourceMetrics}, "metrics")){
                stats.metricsSent++
            }
        }catch(error){
            failed("metrics", error instanceof Error ? error.name : "error")
        }
    }

    const flushTimer = setInterval(()=>{
        flush().catch((error: unknown)=>failed("flush", error instanceof Error ? error.name : "error"))
    }, config.flushMs ?? 2000)
    flushTimer.unref()
    const metricsTimer = config.registry ? setInterval(()=>void pushMetrics(), config.metricsMs ?? 15000) : null
    metricsTimer?.unref()

    return {
        span: (item: OtlpSpan)=>{
            if(config.traces !== false){
                enqueue(spans, item)
            }
        },
        event: (item: OtlpLog)=>{
            if(config.logs !== false){
                enqueue(logs, item)
            }
        },
        flush,
        pushMetrics,
        stats,
        close: async ()=>{
            clearInterval(flushTimer)
            if(metricsTimer){
                clearInterval(metricsTimer)
            }
            await flush()
            await pushMetrics()
        }
    }
}

export type OtlpExporter = ReturnType<typeof createOtlpExporter>
