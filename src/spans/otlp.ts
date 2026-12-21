import {canonical, hash, looksEmpty, looksLikeError} from "../core/hash.ts"
import type {GateEvent, PostCallEvent, PreCallEvent, ToolStep} from "../core/events.ts"

type Json = Record<string, unknown>

export type SpanEvent = {
    name: string
    attrs: Record<string, unknown>
}

export type Span = {
    traceId: string
    spanId: string
    parentSpanId: string
    name: string
    kind: number
    start: number
    end: number
    attrs: Record<string, unknown>
    events: SpanEvent[]
    statusCode: number
    service: string | null
}

export type Convention = "genai" | "openinference" | "traceloop" | "unknown"

const isObject = (value: unknown): value is Json=>value !== null && typeof value === "object" && !Array.isArray(value)

export const anyValue = (value: unknown): unknown=>{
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

export const attributeMap = (list: unknown)=>{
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

export const normaliseId = (value: unknown, bytes: number)=>{
    const text = String(value ?? "")
    if(new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(text) || text === ""){
        return text
    }
    if(/^[0-9A-Fa-f]+$/.test(text) && text.length <= bytes * 2){
        return text.toLowerCase().padStart(bytes * 2, "0")
    }
    const decoded = Buffer.from(text, "base64")
    return decoded.length === bytes ? decoded.toString("hex") : text
}

const kinds: Record<string, number> = {SPAN_KIND_UNSPECIFIED: 0, SPAN_KIND_INTERNAL: 1, SPAN_KIND_SERVER: 2, SPAN_KIND_CLIENT: 3, SPAN_KIND_PRODUCER: 4, SPAN_KIND_CONSUMER: 5}
const statusCodes: Record<string, number> = {STATUS_CODE_UNSET: 0, STATUS_CODE_OK: 1, STATUS_CODE_ERROR: 2}

const enumNumber = (value: unknown, names: Record<string, number>)=>{
    if(typeof value === "string" && value in names){
        return names[value] as number
    }
    const number = Number(value ?? 0)
    return Number.isFinite(number) ? number : 0
}

const resourceSpansOf = (document: Json): unknown[]=>{
    if(Array.isArray(document.resourceSpans)){
        return document.resourceSpans
    }
    if(Array.isArray(document.batches)){
        return document.batches
    }
    if(isObject(document.trace) && Array.isArray(document.trace.resourceSpans)){
        return document.trace.resourceSpans
    }
    if(isObject(document.result) && Array.isArray(document.result.resourceSpans)){
        return document.result.resourceSpans
    }
    return []
}

export const isSpanDocument = (document: unknown)=>isObject(document) && resourceSpansOf(document).length > 0

export const collectSpans = (documents: unknown[])=>{
    const spans: Span[] = []
    for(const document of documents){
        if(!isObject(document)){
            continue
        }
        for(const resourceSpan of resourceSpansOf(document)){
            if(!isObject(resourceSpan)){
                continue
            }
            const resource = attributeMap(isObject(resourceSpan.resource) ? resourceSpan.resource.attributes : [])
            const service = typeof resource["service.name"] === "string" ? resource["service.name"] : null
            const scopes = Array.isArray(resourceSpan.scopeSpans) ? resourceSpan.scopeSpans : Array.isArray(resourceSpan.instrumentationLibrarySpans) ? resourceSpan.instrumentationLibrarySpans : []
            for(const scopeSpan of scopes){
                for(const span of isObject(scopeSpan) && Array.isArray(scopeSpan.spans) ? scopeSpan.spans : []){
                    if(!isObject(span)){
                        continue
                    }
                    const events: SpanEvent[] = []
                    for(const event of Array.isArray(span.events) ? span.events : []){
                        if(isObject(event)){
                            events.push({name: String(event.name ?? ""), attrs: attributeMap(event.attributes)})
                        }
                    }
                    spans.push({
                        traceId: normaliseId(span.traceId, 16),
                        spanId: normaliseId(span.spanId, 8),
                        parentSpanId: normaliseId(span.parentSpanId, 8),
                        name: String(span.name ?? ""),
                        kind: enumNumber(span.kind, kinds),
                        start: nanosToMs(span.startTimeUnixNano),
                        end: nanosToMs(span.endTimeUnixNano),
                        attrs: attributeMap(span.attributes),
                        events,
                        statusCode: isObject(span.status) ? enumNumber(span.status.code, statusCodes) : 0,
                        service
                    })
                }
            }
        }
    }
    return spans
}

const chatOperations = new Set(["chat", "text_completion", "generate_content"])

export const conventionOf = (span: Span): Convention=>{
    if(typeof span.attrs["openinference.span.kind"] === "string"){
        return "openinference"
    }
    if(typeof span.attrs["traceloop.span.kind"] === "string" || typeof span.attrs["traceloop.entity.name"] === "string"){
        return "traceloop"
    }
    if(typeof span.attrs["gen_ai.operation.name"] === "string"){
        return "genai"
    }
    return "unknown"
}

export const isModelSpan = (span: Span)=>{
    const operation = span.attrs["gen_ai.operation.name"]
    if(typeof operation === "string" && chatOperations.has(operation)){
        return true
    }
    if(span.attrs["openinference.span.kind"] === "LLM"){
        return true
    }
    return span.name.startsWith("chat ") && conventionOf(span) !== "openinference"
}

export const isToolSpan = (span: Span)=>{
    return span.attrs["gen_ai.operation.name"] === "execute_tool" || span.attrs["openinference.span.kind"] === "TOOL" || span.attrs["traceloop.span.kind"] === "tool"
}

const stringOf = (...values: unknown[])=>{
    for(const value of values){
        if(typeof value === "string" && value !== ""){
            return value
        }
    }
    return null
}

const numberOf = (...values: unknown[])=>{
    for(const value of values){
        if(typeof value === "number" && Number.isFinite(value)){
            return value
        }
    }
    return null
}

const parse = (text: string): unknown=>{
    try{
        return JSON.parse(text)
    }catch(error){
        return undefined
    }
}

const wrapperMeta = new Set(["tags", "metadata", "run_id", "id", "lc", "name", "type", "tool_call_id", "additional_kwargs", "response_metadata", "artifact", "status_code"])

const onlyKeys = (value: Json, main: string[], extra: Set<string>)=>Object.keys(value).every((key)=>main.includes(key) || extra.has(key))

const messageKeys = new Set(["content", "type", "name", "id", "tool_call_id", "status", "additional_kwargs", "response_metadata", "artifact", "example"])

const messageContent = (message: Json, depth: number): unknown=>{
    const content = unwrap(message.content, depth + 1)
    return message.status === "error" ? `error\u0000${typeof content === "string" ? content : canonical(content)}` : content
}

const isMessageList = (value: unknown[])=>value.length > 0 && value.every((item)=>isObject(item) && (("type" in item && ("data" in item || "kwargs" in item)) || ("lc" in item && "kwargs" in item)))

const unwrap = (value: unknown, depth = 0): unknown=>{
    if(depth > 6){
        return value
    }
    if(typeof value === "string"){
        const parsed = value.trim().startsWith("{") || value.trim().startsWith("[") ? parse(value) : undefined
        return parsed === undefined ? value : unwrap(parsed, depth + 1)
    }
    if(Array.isArray(value) && value.length > 0 && value.every((part)=>isObject(part) && typeof part.text === "string" && onlyKeys(part, ["text"], new Set(["type"])))){
        return unwrap((value as {text: string}[]).map((part)=>part.text).join("\n"), depth + 1)
    }
    if(Array.isArray(value)){
        return isMessageList(value) ? unwrap(value[value.length - 1], depth + 1) : value
    }
    if(!isObject(value)){
        return value
    }
    if(typeof value.input_str === "string" && onlyKeys(value, ["input_str", "inputs", "kwargs"], wrapperMeta)){
        return value.input_str
    }
    if(isObject(value.inputs) && isObject(value.inputs.tool_call) && "args" in value.inputs.tool_call && onlyKeys(value, ["inputs"], wrapperMeta)){
        return unwrap(value.inputs.tool_call.args, depth + 1)
    }
    if(isObject(value.tool_call) && "args" in value.tool_call && onlyKeys(value, ["tool_call", "__type"], wrapperMeta)){
        return unwrap(value.tool_call.args, depth + 1)
    }
    if("output" in value && onlyKeys(value, ["output", "kwargs"], wrapperMeta)){
        return unwrap(value.output, depth + 1)
    }
    if("outputs" in value && onlyKeys(value, ["outputs"], wrapperMeta)){
        return unwrap(value.outputs, depth + 1)
    }
    if(Array.isArray(value.messages) && onlyKeys(value, ["messages"], wrapperMeta) && isMessageList(value.messages)){
        return unwrap(value.messages, depth + 1)
    }
    if(isObject(value.kwargs) && "content" in value.kwargs && onlyKeys(value, ["kwargs"], wrapperMeta) && onlyKeys(value.kwargs, [], messageKeys)){
        return messageContent(value.kwargs, depth)
    }
    if(isObject(value.data) && "content" in value.data && onlyKeys(value, ["data"], wrapperMeta) && onlyKeys(value.data, [], messageKeys)){
        return messageContent(value.data, depth)
    }
    if(value.type === "tool" && "content" in value && onlyKeys(value, ["content"], wrapperMeta)){
        return unwrap(value.content, depth + 1)
    }
    if(value.role !== undefined && "content" in value && onlyKeys(value, ["role", "content"], wrapperMeta)){
        return unwrap(value.content, depth + 1)
    }
    return value
}

export const contentKey = (value: unknown)=>{
    const unwrapped = unwrap(value)
    return typeof unwrapped === "string" ? unwrapped : canonical(unwrapped)
}

const eventValue = (span: Span, names: string[], keys: string[])=>{
    for(const event of span.events){
        if(names.includes(event.name)){
            for(const key of keys){
                if(event.attrs[key] !== undefined && event.attrs[key] !== null){
                    return event.attrs[key]
                }
            }
        }
    }
    return undefined
}

export type ToolCall = ToolStep & {traceId: string, end: number, agent?: string | null}

export const toolCallOf = (span: Span): ToolCall=>{
    const name = stringOf(span.attrs["gen_ai.tool.name"], span.attrs["tool.name"], span.attrs["traceloop.entity.name"]) ?? span.name.replace(/^execute_tool\s+/, "")
    const args = span.attrs["gen_ai.tool.call.arguments"] ?? span.attrs["input.value"] ?? span.attrs["traceloop.entity.input"] ?? eventValue(span, ["gen_ai.tool.message"], ["content", "arguments"])
    const result = span.attrs["gen_ai.tool.call.result"] ?? span.attrs["output.value"] ?? span.attrs["traceloop.entity.output"] ?? eventValue(span, ["gen_ai.choice"], ["message", "content"])
    const resultText = result === undefined ? null : contentKey(result)
    const status = span.attrs["gen_ai.tool.status"]
    const error = span.statusCode === 2 || status === "error" || typeof span.attrs["error.type"] === "string" || (resultText !== null && looksLikeError(resultText))
    return {
        id: stringOf(span.attrs["gen_ai.tool.call.id"], span.attrs["traceloop.association.properties.lc_tool_call_id"]) ?? span.spanId,
        name,
        argsHash: args === undefined ? null : hash(contentKey(args)),
        resultHash: resultText === null ? null : hash(`${error ? "error\u0000" : ""}${resultText}`),
        ...(error ? {error: true} : {}),
        ...(resultText !== null && looksEmpty(resultText) ? {empty: true} : {}),
        traceId: span.traceId,
        end: span.end
    }
}

export type SpanMapOptions = {
    sessionAttribute?: string
}

export type SpanMapping = {
    events: GateEvent[]
    spans: number
    modelSpans: number
    toolSpans: number
    conventions: Record<Convention, number>
    notes: string[]
}

const modelPath = /\/(chat\/completions|messages|responses)\/?$/

export const mapSpans = (spans: Span[], options: SpanMapOptions = {}): SpanMapping=>{
    const sessionAttribute = options.sessionAttribute ?? "session.id"
    const unique = new Map<string, Span>()
    for(const span of spans){
        unique.set(`${span.traceId}/${span.spanId}`, span)
    }
    const all = [...unique.values()].sort((a, b)=>a.start - b.start || a.end - b.end)
    const byId = new Map(all.map((span)=>[`${span.traceId}/${span.spanId}`, span]))
    const conventions: Record<Convention, number> = {genai: 0, openinference: 0, traceloop: 0, unknown: 0}
    const agentOf = (span: Span)=>{
        let current: Span | undefined = span
        for(let depth = 0; current && depth < 50; depth++){
            const name = current.attrs["gen_ai.agent.name"] ?? (current.attrs["openinference.span.kind"] === "AGENT" ? current.name : undefined)
            if(typeof name === "string" && name !== "" && name !== "agent"){
                return name
            }
            current = byId.get(`${current.traceId}/${current.parentSpanId}`)
        }
        const direct = span.attrs["gen_ai.agent.name"]
        return typeof direct === "string" && direct !== "" ? direct : span.service ?? "unknown"
    }
    const namedAgentOf = (span: Span)=>{
        let current: Span | undefined = span
        for(let depth = 0; current && depth < 50; depth++){
            const name = current.attrs["gen_ai.agent.name"] ?? (current.attrs["openinference.span.kind"] === "AGENT" ? current.name : undefined)
            if(typeof name === "string" && name !== "" && name !== "agent"){
                return name
            }
            current = byId.get(`${current.traceId}/${current.parentSpanId}`)
        }
        return null
    }
    const tools = new Map<string, ToolCall[]>()
    for(const span of all){
        conventions[conventionOf(span)]++
        if(isToolSpan(span)){
            const list = tools.get(span.traceId) ?? []
            list.push({...toolCallOf(span), agent: namedAgentOf(span)})
            tools.set(span.traceId, list)
        }
    }
    const events: GateEvent[] = []
    const notes: string[] = []
    const modelHttp = new Map<string, number>()
    const chats = new Map<string, number>()
    let modelSpans = 0
    for(const span of all){
        const path = span.attrs["url.path"] ?? span.attrs["url.full"] ?? span.attrs["http.target"] ?? span.attrs["http.url"]
        if(span.kind === 3 && typeof path === "string" && modelPath.test(path.split("?")[0] ?? "")){
            modelHttp.set(span.traceId, (modelHttp.get(span.traceId) ?? 0) + 1)
        }
        if(!isModelSpan(span)){
            continue
        }
        modelSpans++
        chats.set(span.traceId, (chats.get(span.traceId) ?? 0) + 1)
        const conversation = span.attrs["gen_ai.conversation.id"]
        const runKey = typeof conversation === "string" && conversation !== "" ? `conv:${conversation}` : `trace:${span.traceId}`
        const runKeySource = typeof conversation === "string" && conversation !== "" ? "conversation_id" as const : "trace_id" as const
        const session = span.attrs[sessionAttribute]
        const sessionKey = typeof session === "string" && session !== "" ? session : null
        const agent = agentOf(span)
        const model = stringOf(span.attrs["gen_ai.request.model"], span.attrs["gen_ai.response.model"], span.attrs["llm.model_name"])
        const content = stringOf(span.attrs["gen_ai.input.messages"], span.attrs["llm.input_messages"], span.attrs["input.value"], eventValue(span, ["gen_ai.content.prompt"], ["gen_ai.prompt"]), span.attrs["gen_ai.prompt"])
        const fingerprint = content === null ? null : hash(`${model ?? ""}\u0000${content}`)
        const steps = (tools.get(span.traceId) ?? []).filter((call)=>call.end <= span.start && (call.agent === null || call.agent === undefined || call.agent === agent)).map(({traceId, end, agent: owner, ...step})=>step)
        const missing: string[] = []
        if(content === null){
            missing.push("request_content")
        }
        if(steps.some((step)=>step.argsHash === null || step.resultHash === null)){
            missing.push("tool_content")
        }
        const input = numberOf(span.attrs["gen_ai.usage.input_tokens"], span.attrs["gen_ai.usage.prompt_tokens"], span.attrs["llm.token_count.prompt"])
        const output = numberOf(span.attrs["gen_ai.usage.output_tokens"], span.attrs["gen_ai.usage.completion_tokens"], span.attrs["llm.token_count.completion"])
        const cached = numberOf(span.attrs["gen_ai.usage.cache_read.input_tokens"], span.attrs["gen_ai.usage.cache_read_input_tokens"], span.attrs["llm.token_count.prompt_details.cache_read"])
        const ok = span.statusCode !== 2
        const status = numberOf(span.attrs["http.response.status_code"]) ?? (ok ? 200 : 0)
        const identity = {runKey, runKeySource, sessionKey, agent, agentSource: "span" as const}
        const pre: PreCallEvent = {kind: "pre_call", ts: span.start, stepId: span.spanId, dialect: `otlp-${conventionOf(span)}`, ...identity, model, fingerprint, toolSteps: steps, missing}
        const post: PostCallEvent = {kind: "post_call", ts: span.end, stepId: span.spanId, ...identity, model, fingerprint, status, ok, usage: input !== null && output !== null ? {inputTokens: input, outputTokens: output, ...(cached !== null ? {cachedInputTokens: cached} : {})} : null, durationMs: Math.max(0, span.end - span.start)}
        events.push(pre, post)
    }
    for(const [traceId, count] of modelHttp){
        const seen = chats.get(traceId) ?? 0
        if(count > seen){
            notes.push(`trace ${traceId}: ${count} HTTP calls to a model API path but only ${seen} model span(s). Spans alone cannot judge the other ${count - seen} model call(s); the proxy sees them`)
        }
    }
    const toolSpans = [...tools.values()].reduce((sum, list)=>sum + list.length, 0)
    if(toolSpans > 0 && [...tools.values()].flat().every((call)=>call.argsHash === null || call.resultHash === null)){
        notes.push("tool spans carry no arguments or results: turn on the instrumentation's content capture, or loop and stall verdicts stay degraded (warn only)")
    }
    return {events, spans: all.length, modelSpans, toolSpans, conventions, notes}
}
