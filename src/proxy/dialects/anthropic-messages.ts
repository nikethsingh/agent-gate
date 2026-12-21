import {z} from "zod"
import {canonical, hash, looksEmpty, looksLikeError} from "../../core/hash.ts"
import {resolveIdentity} from "../../core/identity.ts"
import {clearCommand} from "../../core/fixes.ts"
import type {PreCallEvent, ToolStep, Usage, Verdict} from "../../core/events.ts"
import {observeBody} from "../observe.ts"
import {assistantPrefixes, estimateTokens, requestedOutput} from "../../core/lineage.ts"
import {UnreadableRequest, type NativeResponse, type ObserveInput, type Observer, type PreCallInput} from "../dialect.ts"

const blockSchema = z.object({
    type: z.string().optional(),
    text: z.unknown().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    input: z.unknown().optional(),
    tool_use_id: z.string().optional(),
    content: z.unknown().optional(),
    is_error: z.boolean().optional()
}).loose()

const messageSchema = z.object({
    role: z.string(),
    content: z.unknown().optional()
}).loose()

const requestSchema = z.object({
    model: z.string().optional(),
    system: z.unknown().optional(),
    messages: z.array(messageSchema),
    metadata: z.object({user_id: z.string().nullish()}).loose().nullish()
}).loose()

const transportFields = new Set(["stream", "metadata"])

type Message = z.infer<typeof messageSchema>
type Block = z.infer<typeof blockSchema>

export const name = "anthropic-messages"

export const matches = (method: string, pathname: string)=>{
    return method === "POST" && /(^|\/)v1\/messages$/.test(pathname.replace(/\/+$/, ""))
}

const blocksOf = (content: unknown): Block[]=>{
    if(!Array.isArray(content)){
        return []
    }
    const out: Block[] = []
    for(const part of content){
        const parsed = blockSchema.safeParse(part)
        if(parsed.success){
            out.push(parsed.data)
        }
    }
    return out
}

export const contentText = (content: unknown): string=>{
    if(typeof content === "string"){
        return content
    }
    if(Array.isArray(content)){
        return content.map((part)=>{
            if(part !== null && typeof part === "object" && typeof (part as {text?: unknown}).text === "string"){
                return (part as {text: string}).text
            }
            return canonical(part)
        }).join("\n")
    }
    if(content === null || content === undefined){
        return ""
    }
    return canonical(content)
}

const hasToolResult = (message: Message)=>{
    return message.role === "user" && blocksOf(message.content).some((block)=>block.type === "tool_result")
}

export const turnStart = (messages: Message[])=>{
    let lastUser = -1
    messages.forEach((message, index)=>{
        if(message.role === "user" && !hasToolResult(message)){
            lastUser = index
        }
    })
    return lastUser
}

export const toolSteps = (messages: Message[]): ToolStep[]=>{
    const lastUser = turnStart(messages)
    const steps: ToolStep[] = []
    for(let index = lastUser + 1; index < messages.length; index++){
        const message = messages[index] as Message
        if(message.role !== "assistant"){
            continue
        }
        const uses = blocksOf(message.content).filter((block)=>block.type === "tool_use")
        if(uses.length === 0){
            continue
        }
        const next = messages[index + 1]
        const results = next && next.role === "user" ? blocksOf(next.content).filter((block)=>block.type === "tool_result") : []
        const used = new Set<number>()
        uses.forEach((use, position)=>{
            const found = use.id === undefined ? -1 : results.findIndex((result, at)=>!used.has(at) && result.tool_use_id === use.id)
            if(found >= 0){
                used.add(found)
            }
            const result = found >= 0 ? results[found] : undefined
            steps.push({
                id: use.id ?? `m${index}.${position}`,
                name: use.name ?? "unknown",
                argsHash: use.input === undefined || use.input === null ? null : hash(canonical(use.input)),
                resultHash: result ? hash(`${result.is_error ? "error\u0000" : ""}${contentText(result.content)}`) : null,
                ...(result && (result.is_error === true || looksLikeError(contentText(result.content))) ? {error: true} : {}),
                ...(result && looksEmpty(contentText(result.content)) ? {empty: true} : {})
            })
        })
    }
    return steps
}

export const fingerprintOf = (raw: Record<string, unknown>)=>{
    const meaningful: Record<string, unknown> = {}
    for(const [key, value] of Object.entries(raw)){
        if(!transportFields.has(key)){
            meaningful[key] = value
        }
    }
    return hash(canonical(meaningful))
}

const readBody = (body: Buffer)=>{
    let raw: unknown
    try{
        raw = JSON.parse(body.toString("utf8"))
    }catch(error){
        throw new UnreadableRequest("the body is not JSON")
    }
    if(raw === null || typeof raw !== "object" || !Array.isArray((raw as {messages?: unknown}).messages)){
        throw new UnreadableRequest("the body has no messages array")
    }
    return raw as Record<string, unknown>
}

export const toPreCall = (input: PreCallInput): PreCallEvent=>{
    const raw = readBody(input.body)
    const parsed = requestSchema.safeParse(raw)
    if(!parsed.success){
        throw new UnreadableRequest("the body does not match the request shape")
    }
    const request = parsed.data
    const system = contentText(request.system)
    const firstUser = request.messages.find((message)=>message.role === "user")
    const identity = resolveIdentity({
        headers: input.headers,
        user: request.metadata?.user_id ?? null,
        systemPrompt: system || null,
        firstUser: firstUser ? contentText(firstUser.content) : null,
        config: input.config,
        pathAgent: input.pathAgent ?? null
    }, input.rules)
    return {
        kind: "pre_call",
        ts: input.ts,
        stepId: identity.spanId ?? input.stepId,
        dialect: name,
        runKey: identity.runKey,
        runKeySource: identity.runKeySource,
        sessionKey: identity.sessionKey,
        agent: identity.agent,
        agentSource: identity.agentSource,
        model: request.model ?? null,
        fingerprint: fingerprintOf(raw),
        toolSteps: toolSteps(request.messages),
        missing: [],
        lineage: assistantPrefixes(request.system ?? null, request.messages, turnStart(request.messages)),
        estimatedInputTokens: estimateTokens(raw),
        requestedOutputTokens: requestedOutput(raw, ["max_tokens"])
    }
}

type Counts = {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
}

const countsOf = (usage: unknown): Counts=>{
    if(usage === null || typeof usage !== "object"){
        return {}
    }
    const read = (key: string)=>{
        const value = (usage as Record<string, unknown>)[key]
        return typeof value === "number" ? value : undefined
    }
    const counts: Counts = {}
    const input = read("input_tokens")
    const output = read("output_tokens")
    const cacheRead = read("cache_read_input_tokens")
    const cacheWrite = read("cache_creation_input_tokens")
    if(input !== undefined){
        counts.input = input
    }
    if(output !== undefined){
        counts.output = output
    }
    if(cacheRead !== undefined){
        counts.cacheRead = cacheRead
    }
    if(cacheWrite !== undefined){
        counts.cacheWrite = cacheWrite
    }
    return counts
}

export const toUsage = (counts: Counts): Usage | null=>{
    if(counts.input === undefined || counts.output === undefined){
        return null
    }
    const cached = counts.cacheRead ?? 0
    const written = counts.cacheWrite ?? 0
    const usage: Usage = {inputTokens: counts.input + cached + written, outputTokens: counts.output, cachedInputTokens: cached}
    if(written > 0){
        usage.cacheWriteInputTokens = written
    }
    return usage
}

export const readUsage = (data: unknown): Usage | null=>{
    if(data === null || typeof data !== "object"){
        return null
    }
    return toUsage(countsOf((data as {usage?: unknown}).usage))
}

export const observe = (input: ObserveInput): Observer=>{
    let counts: Counts = {}
    let whole: Usage | null = null
    return observeBody(input, {
        event: (data)=>{
            if(data === null || typeof data !== "object"){
                return
            }
            const type = (data as {type?: unknown}).type
            if(type === "message_start"){
                counts = {...counts, ...countsOf((data as {message?: {usage?: unknown}}).message?.usage)}
            }
            if(type === "message_delta"){
                counts = {...counts, ...countsOf((data as {usage?: unknown}).usage)}
            }
        },
        whole: (data)=>{
            whole = readUsage(data)
        },
        usage: ()=>whole ?? toUsage(counts)
    })
}

export const errorResponse = (status: number, message: string, type: string): NativeResponse=>{
    return {
        status,
        headers: {"content-type": "application/json"},
        body: Buffer.from(JSON.stringify({type: "error", error: {type, message}}))
    }
}

export const refusal = (verdict: Verdict): NativeResponse=>{
    const target = verdict.scope === "run" ? `Run ${verdict.key}` : `${verdict.scope === "session" ? "Session" : "Agent"} ${verdict.key}`
    const message = `Agent Gate stopped this ${verdict.scope}: ${verdict.summary}. ${target} stays refused until an operator clears it or the deny expires. Detector ${verdict.detector} (${verdict.signal}), first bad step ${verdict.firstBadStep ?? "unknown"}. To unblock: ${clearCommand(verdict.scope, verdict.key)}`
    const body = {
        type: "error",
        error: {
            type: "agent_gate_stop",
            message,
            agent_gate: {
                detector: verdict.detector,
                level: verdict.level,
                signal: verdict.signal,
                scope: verdict.scope,
                key: verdict.key,
                run_key: verdict.runKey,
                session_key: verdict.sessionKey,
                agent: verdict.agent,
                step_id: verdict.stepId,
                first_bad_step: verdict.firstBadStep,
                degraded: verdict.degraded,
                evidence: verdict.evidence,
                clear_command: clearCommand(verdict.scope, verdict.key)
            }
        }
    }
    return {
        status: 403,
        headers: {"content-type": "application/json", "x-should-retry": "false"},
        body: Buffer.from(JSON.stringify(body))
    }
}
