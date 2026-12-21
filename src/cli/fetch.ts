import {request} from "undici"
import {readLimited} from "../net/read.ts"
import {anyValue} from "../spans/otlp.ts"

export type FetchSource = "tempo" | "jaeger" | "phoenix"

export type FetchOptions = {
    from: FetchSource
    url: string
    since: number
    until: number
    limit: number
    service?: string
    project?: string
    headers?: Record<string, string>
    get?: (url: string, headers: Record<string, string>)=>Promise<{status: number, body: unknown}>
}

const defaultGet = async (url: string, headers: Record<string, string>)=>{
    const res = await request(url, {method: "GET", headers: {accept: "application/json", ...headers}, headersTimeout: 30000, bodyTimeout: 60000})
    const text = await readLimited(res.body, 64 * 1024 * 1024)
    let body: unknown = null
    try{
        body = JSON.parse(text)
    }catch(error){
        body = null
    }
    return {status: res.statusCode, body}
}

const fail = (source: string, status: number, what: string)=>new Error(`${source} answered HTTP ${status} for ${what}`)

const tempo = async (options: FetchOptions, get: NonNullable<FetchOptions["get"]>)=>{
    const base = options.url.replace(/\/+$/, "")
    const query = new URLSearchParams({start: String(Math.floor(options.since / 1000)), end: String(Math.ceil(options.until / 1000)), limit: String(options.limit)})
    if(options.service){
        query.set("tags", `service.name=${options.service}`)
    }
    const search = await get(`${base}/api/search?${query}`, options.headers ?? {})
    if(search.status !== 200){
        throw fail("Tempo", search.status, "the trace search")
    }
    const ids = ((search.body as {traces?: {traceID: string}[]})?.traces ?? []).map((trace)=>trace.traceID)
    const documents: unknown[] = []
    for(const id of ids){
        const trace = await get(`${base}/api/traces/${encodeURIComponent(id)}`, options.headers ?? {})
        if(trace.status === 200 && trace.body){
            documents.push(trace.body)
        }
    }
    return documents
}

const jaeger = async (options: FetchOptions, get: NonNullable<FetchOptions["get"]>)=>{
    const base = options.url.replace(/\/+$/, "")
    if(!options.service){
        throw new Error("Jaeger needs --service: its search is per service")
    }
    const query = new URLSearchParams({"query.service_name": options.service, "query.start_time_min": new Date(options.since).toISOString(), "query.start_time_max": new Date(options.until).toISOString(), "query.search_depth": String(options.limit)})
    const found = await get(`${base}/api/v3/traces?${query}`, options.headers ?? {})
    if(found.status !== 200){
        throw fail("Jaeger", found.status, "the trace search")
    }
    return [found.body]
}

type PhoenixSpan = {
    name?: string
    context?: {trace_id?: string, span_id?: string}
    parent_id?: string | null
    span_kind?: string
    start_time?: string
    end_time?: string
    status_code?: string
    attributes?: Record<string, unknown>
    events?: {name?: string, attributes?: Record<string, unknown>}[]
}

const flatten = (value: unknown, prefix: string, out: Record<string, unknown>)=>{
    if(value !== null && typeof value === "object" && !Array.isArray(value)){
        for(const [key, item] of Object.entries(value as Record<string, unknown>)){
            flatten(item, prefix ? `${prefix}.${key}` : key, out)
        }
        return out
    }
    out[prefix] = value
    return out
}

const otlpValue = (value: unknown)=>{
    if(typeof value === "number"){
        return Number.isInteger(value) ? {intValue: value} : {doubleValue: value}
    }
    if(typeof value === "boolean"){
        return {boolValue: value}
    }
    return {stringValue: typeof value === "string" ? value : JSON.stringify(value)}
}

export const phoenixToOtlp = (spans: PhoenixSpan[])=>{
    const nanos = (text: string | undefined)=>text ? `${BigInt(Date.parse(text)) * 1000000n}` : "0"
    return {resourceSpans: [{resource: {attributes: [{key: "service.name", value: {stringValue: "phoenix"}}]}, scopeSpans: [{scope: {name: "phoenix"}, spans: spans.map((span)=>({
        traceId: span.context?.trace_id ?? "",
        spanId: span.context?.span_id ?? "",
        parentSpanId: span.parent_id ?? "",
        name: span.name ?? "",
        kind: 1,
        startTimeUnixNano: nanos(span.start_time),
        endTimeUnixNano: nanos(span.end_time),
        attributes: Object.entries(flatten(span.attributes ?? {}, "", {})).map(([key, value])=>({key, value: otlpValue(value)})),
        events: (span.events ?? []).map((event)=>({name: event.name ?? "", attributes: Object.entries(flatten(event.attributes ?? {}, "", {})).map(([key, value])=>({key, value: otlpValue(value)}))})),
        status: {code: span.status_code === "ERROR" ? 2 : span.status_code === "OK" ? 1 : 0}
    }))}]}]}
}

const phoenix = async (options: FetchOptions, get: NonNullable<FetchOptions["get"]>)=>{
    const base = options.url.replace(/\/+$/, "")
    const project = options.project ?? "default"
    const spans: PhoenixSpan[] = []
    let cursor: string | null = null
    do{
        const query = new URLSearchParams({start_time: new Date(options.since).toISOString(), end_time: new Date(options.until).toISOString(), limit: String(Math.min(1000, options.limit * 50))})
        if(cursor){
            query.set("cursor", cursor)
        }
        const page = await get(`${base}/v1/projects/${encodeURIComponent(project)}/spans?${query}`, options.headers ?? {})
        if(page.status !== 200){
            throw fail("Phoenix", page.status, "the span list")
        }
        const body = page.body as {data?: PhoenixSpan[], next_cursor?: string | null}
        spans.push(...(body.data ?? []))
        cursor = body.next_cursor ?? null
    }while(cursor && spans.length < options.limit * 200)
    return [phoenixToOtlp(spans)]
}

export const fetchTraces = async (options: FetchOptions)=>{
    const get = options.get ?? defaultGet
    if(options.from === "tempo"){
        return tempo(options, get)
    }
    if(options.from === "jaeger"){
        return jaeger(options, get)
    }
    return phoenix(options, get)
}

export {anyValue}
