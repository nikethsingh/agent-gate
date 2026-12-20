import {hash} from "../core/hash.ts"
import {resolveIdentity, type HeaderBag} from "../core/identity.ts"
import {eventSchema, type PostCallEvent, type PreCallEvent, type ToolStep, type GateEvent} from "../core/events.ts"
import type {IdentityConfig} from "../core/policy.ts"

export type InputFormat = "otlp-json" | "recorder-log" | "gate-events" | "unknown"

export type ParsedInput = {
    format: InputFormat
    events: GateEvent[]
    records: number
    skipped: number
    notes: string[]
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json=>value !== null && typeof value === "object" && !Array.isArray(value)

const parseDocuments = (text: string): unknown[]=>{
    const trimmed = text.trim()
    if(trimmed === ""){
        return []
    }
    try{
        const whole = JSON.parse(trimmed)
        return Array.isArray(whole) ? whole : [whole]
    }catch(error){
        return trimmed.split("\n").filter((line)=>line.trim() !== "").map((line)=>{
            try{
                return JSON.parse(line)
            }catch(lineError){
                return null
            }
        })
    }
}

const recorderEvents = (line: Json, config: IdentityConfig): GateEvent[]=>{
    if(line.kind !== "chat"){
        return []
    }
    const ts = Date.parse(String(line.ts))
    const headers = (isObject(line.headers) ? line.headers : {}) as HeaderBag
    const identity = resolveIdentity({headers, user: typeof line.user === "string" ? line.user : null, systemPrompt: null, firstUser: null, config})
    const runKey = identity.runKeySource === "prefix_hash" ? `prefix:${String(line.prefixHash)}` : identity.runKey
    const agent = identity.agentSource === "unknown" && typeof line.systemHash === "string" ? `sp:${line.systemHash}` : identity.agent
    const agentSource = identity.agentSource === "unknown" && typeof line.systemHash === "string" ? "system_prompt" : identity.agentSource
    const calls = Array.isArray(line.toolCallsInHistory) ? line.toolCallsInHistory.map(String) : []
    const results = Array.isArray(line.toolResultsInHistory) ? line.toolResultsInHistory.map(String) : []
    const history: ToolStep[] = calls.map((call, index)=>{
        const at = call.lastIndexOf("#")
        return {id: `history-${index}`, name: at > 0 ? call.slice(0, at) : call, argsHash: at > 0 ? call.slice(at + 1) : null, resultHash: results[index] ?? null}
    })
    const roles = typeof line.roles === "string" ? line.roles.split(",") : []
    const lastUser = roles.lastIndexOf("user")
    const turnResults = roles.slice(lastUser + 1).filter((role)=>role === "tool").length
    const toolSteps = roles.length === 0 ? history : history.slice(history.length - turnResults)
    const stepId = identity.spanId ?? `rec-${String(line.id)}`
    const model = typeof line.model === "string" ? line.model : null
    const fingerprint = typeof line.requestHash === "string" ? line.requestHash : null
    const pre: PreCallEvent = {kind: "pre_call", ts, stepId, dialect: "recorder-log", runKey, runKeySource: identity.runKeySource, sessionKey: identity.sessionKey, agent, agentSource, model, fingerprint, toolSteps, missing: []}
    const resp = isObject(line.resp) ? line.resp : {}
    const usage = isObject(resp.usage) && typeof resp.usage.prompt_tokens === "number" && typeof resp.usage.completion_tokens === "number" ? {inputTokens: resp.usage.prompt_tokens, outputTokens: resp.usage.completion_tokens} : null
    const status = typeof line.status === "number" ? line.status : 0
    const ms = typeof line.ms === "number" ? line.ms : 0
    const post: PostCallEvent = {kind: "post_call", ts: ts + ms, stepId, runKey, runKeySource: identity.runKeySource, sessionKey: identity.sessionKey, agent, agentSource, model, fingerprint, status, ok: status >= 200 && status < 300 && line.error === undefined, usage, durationMs: ms}
    return [pre, post]
}

const anyValue = (value: unknown): unknown=>{
    if(!isObject(value)){
        return null
    }
    if("stringValue" in value){
        return value.stringValue
    }
    if("intValue" in value){
        return Number(value.intValue)
    }
    if("doubleValue" in value){
        return Number(value.doubleValue)
    }
    if("boolValue" in value){
        return value.boolValue
    }
    if(isObject(value.arrayValue) && Array.isArray(value.arrayValue.values)){
        return value.arrayValue.values.map(anyValue)
    }
    return null
}

const attributes = (list: unknown)=>{
    const out: Record<string, unknown> = {}
    if(Array.isArray(list)){
        for(const item of list){
            if(isObject(item) && typeof item.key === "string"){
                out[item.key] = anyValue(item.value)
            }
        }
    }
    return out
}

const nanosToMs = (value: unknown)=>{
    try{
        return Number(BigInt(String(value)) / 1000000n)
    }catch(error){
        return 0
    }
}

type Span = {
    traceId: string
    spanId: string
    parentSpanId: string
    name: string
    kind: number
    start: number
    end: number
    attrs: Record<string, unknown>
    eventAttrs: Record<string, unknown>
    statusCode: number
    service: string | null
}

const collectSpans = (documents: unknown[])=>{
    const spans: Span[] = []
    for(const document of documents){
        if(!isObject(document) || !Array.isArray(document.resourceSpans)){
            continue
        }
        for(const resourceSpan of document.resourceSpans){
            if(!isObject(resourceSpan)){
                continue
            }
            const resource = attributes(isObject(resourceSpan.resource) ? resourceSpan.resource.attributes : [])
            const service = typeof resource["service.name"] === "string" ? resource["service.name"] : null
            for(const scopeSpan of Array.isArray(resourceSpan.scopeSpans) ? resourceSpan.scopeSpans : []){
                for(const span of isObject(scopeSpan) && Array.isArray(scopeSpan.spans) ? scopeSpan.spans : []){
                    if(!isObject(span)){
                        continue
                    }
                    const eventAttrs: Record<string, unknown> = {}
                    for(const event of Array.isArray(span.events) ? span.events : []){
                        if(isObject(event)){
                            Object.assign(eventAttrs, attributes(event.attributes))
                        }
                    }
                    spans.push({
                        traceId: String(span.traceId ?? ""),
                        spanId: String(span.spanId ?? ""),
                        parentSpanId: String(span.parentSpanId ?? ""),
                        name: String(span.name ?? ""),
                        kind: Number(span.kind ?? 0),
                        start: nanosToMs(span.startTimeUnixNano),
                        end: nanosToMs(span.endTimeUnixNano),
                        attrs: attributes(span.attributes),
                        eventAttrs,
                        statusCode: isObject(span.status) ? Number(span.status.code ?? 0) : 0,
                        service
                    })
                }
            }
        }
    }
    return spans
}

const chatOperations = new Set(["chat", "text_completion", "generate_content"])
const modelPath = /\/(chat\/completions|messages)\/?$/

const isChatSpan = (span: Span)=>{
    const operation = span.attrs["gen_ai.operation.name"]
    return (typeof operation === "string" && chatOperations.has(operation)) || span.name.startsWith("chat ")
}

const numberOf = (...values: unknown[])=>{
    for(const value of values){
        if(typeof value === "number" && Number.isFinite(value)){
            return value
        }
    }
    return null
}

const otlpEvents = (documents: unknown[], sessionAttribute: string)=>{
    const unique = new Map<string, Span>()
    for(const span of collectSpans(documents)){
        unique.set(`${span.traceId}/${span.spanId}`, span)
    }
    const spans = [...unique.values()]
    const byId = new Map(spans.map((span)=>[`${span.traceId}/${span.spanId}`, span]))
    const agentOf = (span: Span)=>{
        let current: Span | undefined = span
        for(let depth = 0; current && depth < 50; depth++){
            const name = current.attrs["gen_ai.agent.name"]
            if(typeof name === "string" && name !== ""){
                return name
            }
            current = byId.get(`${current.traceId}/${current.parentSpanId}`)
        }
        return span.service ?? "unknown"
    }
    const events: GateEvent[] = []
    const modelHttp = new Map<string, number>()
    const chats = new Map<string, number>()
    for(const span of spans){
        const path = span.attrs["url.path"] ?? span.attrs["url.full"] ?? span.attrs["http.target"] ?? span.attrs["http.url"]
        if(span.kind === 3 && typeof path === "string" && modelPath.test(path.split("?")[0] ?? "")){
            modelHttp.set(span.traceId, (modelHttp.get(span.traceId) ?? 0) + 1)
        }
        if(!isChatSpan(span)){
            continue
        }
        chats.set(span.traceId, (chats.get(span.traceId) ?? 0) + 1)
        const conversation = span.attrs["gen_ai.conversation.id"]
        const runKey = typeof conversation === "string" && conversation !== "" ? `conv:${conversation}` : `trace:${span.traceId}`
        const runKeySource = typeof conversation === "string" && conversation !== "" ? "conversation_id" as const : "trace_id" as const
        const session = span.attrs[sessionAttribute]
        const sessionKey = typeof session === "string" && session !== "" ? session : null
        const agent = agentOf(span)
        const model = [span.attrs["gen_ai.request.model"], span.attrs["gen_ai.response.model"]].find((value): value is string=>typeof value === "string") ?? null
        const content = [span.attrs["gen_ai.input.messages"], span.eventAttrs["gen_ai.input.messages"], span.eventAttrs["gen_ai.prompt"], span.attrs["gen_ai.prompt"]].find((value): value is string=>typeof value === "string")
        const fingerprint = content === undefined ? null : hash(`${model ?? ""}\u0000${content}`)
        const missing = content === undefined ? ["request_content", "tool_calls"] : ["tool_calls"]
        const input = numberOf(span.attrs["gen_ai.usage.input_tokens"], span.attrs["gen_ai.usage.prompt_tokens"])
        const output = numberOf(span.attrs["gen_ai.usage.output_tokens"], span.attrs["gen_ai.usage.completion_tokens"])
        const ok = span.statusCode !== 2
        const status = numberOf(span.attrs["http.response.status_code"]) ?? (ok ? 200 : 0)
        const identity = {runKey, runKeySource, sessionKey, agent, agentSource: "span" as const}
        events.push({kind: "pre_call", ts: span.start, stepId: span.spanId, dialect: "otlp", ...identity, model, fingerprint, toolSteps: null, missing})
        events.push({kind: "post_call", ts: span.end, stepId: span.spanId, ...identity, model, fingerprint, status, ok, usage: input !== null && output !== null ? {inputTokens: input, outputTokens: output} : null, durationMs: Math.max(0, span.end - span.start)})
    }
    const notes: string[] = []
    for(const [traceId, count] of modelHttp){
        const seen = chats.get(traceId) ?? 0
        if(count > seen){
            notes.push(`trace ${traceId}: ${count} HTTP calls to a model API path but only ${seen} gen_ai chat span(s). Spans alone cannot judge the other ${count - seen} model call(s); the proxy sees them`)
        }
    }
    return {events, spans: spans.length, notes}
}

export type InputFile = {
    file: string
    text: string
}

export type InputSummary = {
    file: string
    format: InputFormat
    records: number
    events: number
    skipped: number
}

export const readInputs = (inputs: InputFile[], config: IdentityConfig, sessionAttribute = "session.id")=>{
    const files: InputSummary[] = []
    const events: GateEvent[] = []
    const notes: string[] = []
    const otlp: Json[] = []
    for(const input of inputs){
        const documents = parseDocuments(input.text)
        const objects = documents.filter(isObject)
        if(objects.some((item)=>Array.isArray(item.resourceSpans))){
            const spans = collectSpans(objects)
            otlp.push(...objects)
            files.push({file: input.file, format: "otlp-json", records: spans.length, events: spans.filter(isChatSpan).length * 2, skipped: documents.length - objects.length})
            continue
        }
        const parsed = parseInput(input.text, config, sessionAttribute)
        events.push(...parsed.events)
        notes.push(...parsed.notes.map((note)=>`${input.file}: ${note}`))
        files.push({file: input.file, format: parsed.format, records: parsed.records, events: parsed.events.length, skipped: parsed.skipped})
    }
    if(otlp.length > 0){
        const mapped = otlpEvents(otlp, sessionAttribute)
        events.push(...mapped.events)
        notes.push(...mapped.notes)
    }
    return {files, events, notes}
}

export const parseInput = (text: string, config: IdentityConfig, sessionAttribute = "session.id"): ParsedInput=>{
    const documents = parseDocuments(text)
    const objects = documents.filter(isObject)
    const skipped = documents.length - objects.length
    if(objects.some((item)=>Array.isArray(item.resourceSpans))){
        const {events, spans, notes} = otlpEvents(objects, sessionAttribute)
        return {format: "otlp-json", events, records: spans, skipped, notes}
    }
    if(objects.some((item)=>item.kind === "pre_call" || item.kind === "post_call")){
        const events: GateEvent[] = []
        let invalid = 0
        for(const item of objects){
            if(item.kind !== "pre_call" && item.kind !== "post_call"){
                continue
            }
            const parsed = eventSchema.safeParse(item)
            if(parsed.success){
                events.push(parsed.data)
            }else{
                invalid++
            }
        }
        return {format: "gate-events", events, records: objects.length, skipped: skipped + invalid, notes: []}
    }
    if(objects.some((item)=>typeof item.kind === "string" && typeof item.path === "string" && isObject(item.headers))){
        const events = objects.flatMap((item)=>recorderEvents(item, config))
        return {format: "recorder-log", events, records: objects.length, skipped, notes: []}
    }
    return {format: "unknown", events: [], records: objects.length, skipped, notes: ["no OTLP JSON, recorder log or agent-gate events found"]}
}
