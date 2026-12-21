import {createHash} from "node:crypto"
import {request} from "undici"
import {readLimited} from "../net/read.ts"

export type ImportOptions = {
    url: string
    since: number
    limit: number
    project?: string
    auth: Record<string, string>
    call?: (method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown)=>Promise<{status: number, body: unknown}>
}

const defaultCall = async (method: "GET" | "POST", url: string, headers: Record<string, string>, body?: unknown)=>{
    const res = await request(url, {method, headers: {accept: "application/json", ...(body === undefined ? {} : {"content-type": "application/json"}), ...headers}, body: body === undefined ? undefined : JSON.stringify(body), headersTimeout: 30000, bodyTimeout: 60000})
    const text = await readLimited(res.body, 64 * 1024 * 1024)
    let parsed: unknown = null
    try{
        parsed = JSON.parse(text)
    }catch(error){
        parsed = null
    }
    return {status: res.statusCode, body: parsed}
}

const hex = (value: string, length: number)=>{
    const plain = value.replace(/-/g, "").toLowerCase()
    return /^[0-9a-f]+$/.test(plain) && plain.length >= length ? plain.slice(0, length) : createHash("sha256").update(value).digest("hex").slice(0, length)
}

const nanos = (value: unknown)=>{
    const ms = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : NaN
    return Number.isFinite(ms) ? `${BigInt(Math.round(ms)) * 1000000n}` : "0"
}

const attr = (key: string, value: unknown)=>{
    if(value === undefined || value === null){
        return []
    }
    if(typeof value === "number"){
        return [{key, value: Number.isInteger(value) ? {intValue: value} : {doubleValue: value}}]
    }
    return [{key, value: {stringValue: typeof value === "string" ? value : JSON.stringify(value)}}]
}

type SpanDraft = {
    traceId: string
    spanId: string
    parentSpanId: string
    name: string
    start: unknown
    end: unknown
    attributes: {key: string, value: Record<string, unknown>}[]
    error: boolean
}

const document = (service: string, spans: SpanDraft[])=>({resourceSpans: [{resource: {attributes: [{key: "service.name", value: {stringValue: service}}]}, scopeSpans: [{scope: {name: `agent-gate-import-${service}`}, spans: spans.map((span)=>({traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId, name: span.name, kind: 1, startTimeUnixNano: nanos(span.start), endTimeUnixNano: nanos(span.end ?? span.start), attributes: span.attributes, status: span.error ? {code: 2} : {}}))}]}]})

type LangfuseObservation = {
    id: string
    traceId: string
    type?: string
    name?: string
    startTime?: string
    endTime?: string
    parentObservationId?: string | null
    model?: string | null
    input?: unknown
    output?: unknown
    level?: string
    usage?: {input?: number, output?: number, promptTokens?: number, completionTokens?: number} | null
    usageDetails?: {input?: number, output?: number} | null
    metadata?: Record<string, unknown> | null
}

export const langfuseToOtlp = (observations: LangfuseObservation[], traceNames: Record<string, string> = {})=>{
    const spans: SpanDraft[] = []
    for(const item of observations){
        const traceId = hex(item.traceId, 32)
        const base = {traceId, spanId: hex(item.id, 16), parentSpanId: item.parentObservationId ? hex(item.parentObservationId, 16) : "", start: item.startTime, end: item.endTime, error: item.level === "ERROR"}
        const agent = traceNames[item.traceId]
        if(item.type === "GENERATION"){
            const input = item.usageDetails?.input ?? item.usage?.input ?? item.usage?.promptTokens
            const output = item.usageDetails?.output ?? item.usage?.output ?? item.usage?.completionTokens
            spans.push({...base, name: `chat ${item.model ?? ""}`.trim(), attributes: [...attr("gen_ai.operation.name", "chat"), ...attr("gen_ai.request.model", item.model), ...attr("gen_ai.usage.input_tokens", input), ...attr("gen_ai.usage.output_tokens", output), ...attr("gen_ai.input.messages", item.input), ...attr("gen_ai.agent.name", agent), ...attr("gen_ai.conversation.id", item.traceId)]})
        }else if(item.type === "TOOL" || (item.type === "SPAN" && (item.metadata?.tool === true || /tool/i.test(item.name ?? "")))){
            spans.push({...base, name: `execute_tool ${item.name ?? "tool"}`, attributes: [...attr("gen_ai.operation.name", "execute_tool"), ...attr("gen_ai.tool.name", item.name ?? "tool"), ...attr("gen_ai.tool.call.arguments", item.input), ...attr("gen_ai.tool.call.result", item.output), ...attr("gen_ai.conversation.id", item.traceId)]})
        }
    }
    return document("langfuse", spans)
}

export const importLangfuse = async (options: ImportOptions)=>{
    const call = options.call ?? defaultCall
    const base = options.url.replace(/\/+$/, "")
    const traces = await call("GET", `${base}/api/public/traces?${new URLSearchParams({fromTimestamp: new Date(options.since).toISOString(), limit: String(Math.min(100, options.limit))})}`, options.auth)
    if(traces.status !== 200){
        throw new Error(`Langfuse answered HTTP ${traces.status} for the trace list`)
    }
    const list = ((traces.body as {data?: {id: string, name?: string}[]})?.data ?? []).slice(0, options.limit)
    const names = Object.fromEntries(list.filter((trace)=>trace.name).map((trace)=>[trace.id, trace.name as string]))
    const observations: LangfuseObservation[] = []
    for(const trace of list){
        let page = 1
        for(;;){
            const res = await call("GET", `${base}/api/public/observations?${new URLSearchParams({traceId: trace.id, limit: "100", page: String(page)})}`, options.auth)
            if(res.status !== 200){
                throw new Error(`Langfuse answered HTTP ${res.status} for observations of trace ${trace.id}`)
            }
            const body = res.body as {data?: LangfuseObservation[], meta?: {totalPages?: number}}
            observations.push(...(body.data ?? []))
            if(!body.meta?.totalPages || page >= body.meta.totalPages || page >= 20){
                break
            }
            page++
        }
    }
    return [langfuseToOtlp(observations, names)]
}

type LangsmithRun = {
    id: string
    trace_id?: string
    parent_run_id?: string | null
    name?: string
    run_type?: string
    start_time?: string
    end_time?: string | null
    inputs?: unknown
    outputs?: unknown
    error?: string | null
    prompt_tokens?: number | null
    completion_tokens?: number | null
    extra?: {invocation_params?: {model?: string, model_name?: string}, metadata?: Record<string, unknown>} | null
}

const utc = (value: string | undefined | null)=>value && !/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? `${value}Z` : value ?? undefined

export const langsmithToOtlp = (runs: LangsmithRun[])=>{
    const spans: SpanDraft[] = []
    for(const run of runs){
        const traceId = hex(run.trace_id ?? run.id, 32)
        const base = {traceId, spanId: hex(run.id, 16), parentSpanId: run.parent_run_id ? hex(run.parent_run_id, 16) : "", start: utc(run.start_time), end: utc(run.end_time), error: Boolean(run.error)}
        if(run.run_type === "llm"){
            const model = run.extra?.invocation_params?.model ?? run.extra?.invocation_params?.model_name
            spans.push({...base, name: `chat ${model ?? ""}`.trim(), attributes: [...attr("gen_ai.operation.name", "chat"), ...attr("gen_ai.request.model", model), ...attr("gen_ai.usage.input_tokens", run.prompt_tokens ?? undefined), ...attr("gen_ai.usage.output_tokens", run.completion_tokens ?? undefined), ...attr("gen_ai.input.messages", run.inputs)]})
        }else if(run.run_type === "tool"){
            spans.push({...base, name: `execute_tool ${run.name ?? "tool"}`, attributes: [...attr("gen_ai.operation.name", "execute_tool"), ...attr("gen_ai.tool.name", run.name ?? "tool"), ...attr("gen_ai.tool.call.arguments", run.inputs), ...attr("gen_ai.tool.call.result", run.error ? `error: ${run.error}` : run.outputs)]})
        }else if(run.parent_run_id === null || run.parent_run_id === undefined){
            spans.push({...base, name: run.name ?? "run", attributes: [...attr("gen_ai.agent.name", run.name)]})
        }
    }
    return document("langsmith", spans)
}

export const importLangsmith = async (options: ImportOptions)=>{
    const call = options.call ?? defaultCall
    const base = options.url.replace(/\/+$/, "")
    let session: string | undefined
    if(options.project){
        const found = await call("GET", `${base}/api/v1/sessions?${new URLSearchParams({name: options.project})}`, options.auth)
        if(found.status !== 200){
            throw new Error(`LangSmith answered HTTP ${found.status} for project ${options.project}`)
        }
        session = (found.body as {id: string}[])?.[0]?.id
        if(!session){
            throw new Error(`LangSmith has no project named ${options.project}`)
        }
    }
    const runs: LangsmithRun[] = []
    let cursor: string | undefined
    for(let page = 0; page < 50; page++){
        const res = await call("POST", `${base}/api/v1/runs/query`, options.auth, {...(session ? {session: [session]} : {}), start_time: new Date(options.since).toISOString(), limit: 100, ...(cursor ? {cursor} : {})})
        if(res.status !== 200){
            throw new Error(`LangSmith answered HTTP ${res.status} for the run query`)
        }
        const body = res.body as {runs?: LangsmithRun[], cursors?: {next?: string | null}}
        runs.push(...(body.runs ?? []))
        cursor = body.cursors?.next ?? undefined
        if(!cursor || runs.length >= options.limit * 100){
            break
        }
    }
    return [langsmithToOtlp(runs)]
}
