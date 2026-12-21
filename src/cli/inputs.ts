import {collectSpans, isModelSpan, isSpanDocument, mapSpans} from "../spans/otlp.ts"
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

const otlpEvents = (documents: unknown[], sessionAttribute: string)=>{
    const mapped = mapSpans(collectSpans(documents), {sessionAttribute})
    return {events: mapped.events, spans: mapped.spans, notes: mapped.notes}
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
        if(objects.some(isSpanDocument)){
            const spans = collectSpans(objects)
            otlp.push(...objects)
            files.push({file: input.file, format: "otlp-json", records: spans.length, events: spans.filter(isModelSpan).length * 2, skipped: documents.length - objects.length})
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
    if(objects.some(isSpanDocument)){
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
