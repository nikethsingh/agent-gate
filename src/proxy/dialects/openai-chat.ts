import {z} from "zod"
import {canonical, canonicalArguments, hash, looksEmpty, looksLikeError} from "../../core/hash.ts"
import {headerValue, resolveIdentity} from "../../core/identity.ts"
import type {PostCallEvent, PreCallEvent, ToolStep, Usage, Verdict} from "../../core/events.ts"
import {observeBody} from "../observe.ts"
import {assistantPrefixes, estimateTokens, requestedOutput} from "../../core/lineage.ts"
import {UnreadableRequest, type FinishInput, type NativeResponse, type ObserveInput, type Observer, type PreCallInput} from "../dialect.ts"
import {clearCommand} from "../../core/fixes.ts"

const toolCallSchema = z.object({
    id: z.string().optional(),
    function: z.object({
        name: z.string().optional(),
        arguments: z.unknown().optional()
    }).loose().optional()
}).loose()

const messageSchema = z.object({
    role: z.string(),
    content: z.unknown().optional(),
    tool_calls: z.array(toolCallSchema).nullish(),
    tool_call_id: z.string().optional()
}).loose()

const requestSchema = z.object({
    model: z.string().optional(),
    messages: z.array(messageSchema),
    user: z.string().nullish()
}).loose()

const transportFields = new Set(["stream", "stream_options", "user", "metadata"])

type Message = z.infer<typeof messageSchema>

export {UnreadableRequest}
export type {FinishInput, NativeResponse, ObserveInput, Observer, PreCallInput}

export const name = "openai-chat"

export const matches = (method: string, pathname: string)=>{
    return method === "POST" && pathname.replace(/\/+$/, "").endsWith("/chat/completions")
}

export const contentText = (content: unknown)=>{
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

const argumentsHash = (value: unknown)=>{
    if(value === undefined || value === null){
        return null
    }
    if(typeof value === "string"){
        return hash(canonicalArguments(value))
    }
    return hash(canonical(value))
}

export const turnStart = (messages: Message[])=>{
    let lastUser = -1
    messages.forEach((message, index)=>{
        if(message.role === "user" && messages[index - 1]?.role !== "tool"){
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
        if(message.role !== "assistant" || !message.tool_calls || message.tool_calls.length === 0){
            continue
        }
        const block: Message[] = []
        for(let next = index + 1; next < messages.length && (messages[next] as Message).role === "tool"; next++){
            block.push(messages[next] as Message)
        }
        const used = new Set<number>()
        message.tool_calls.forEach((call, position)=>{
            const found = call.id === undefined ? -1 : block.findIndex((tool, at)=>!used.has(at) && tool.tool_call_id === call.id)
            if(found >= 0){
                used.add(found)
            }
            const result = found >= 0 ? block[found] : undefined
            steps.push({
                id: call.id ?? `m${index}.${position}`,
                name: call.function?.name ?? "unknown",
                argsHash: argumentsHash(call.function?.arguments),
                resultHash: result ? hash(contentText(result.content)) : null,
                ...(result && looksLikeError(contentText(result.content)) ? {error: true} : {}),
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
    const system = request.messages.filter((message)=>message.role === "system" || message.role === "developer").map((message)=>contentText(message.content)).join("\n")
    const firstUser = request.messages.find((message)=>message.role === "user")
    const identity = resolveIdentity({
        headers: input.headers,
        user: request.user ?? null,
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
        lineage: assistantPrefixes(null, request.messages, turnStart(request.messages)),
        estimatedInputTokens: estimateTokens(raw),
        requestedOutputTokens: requestedOutput(raw, ["max_completion_tokens", "max_tokens"])
    }
}

export const readUsage = (data: unknown): Usage | null=>{
    if(data === null || typeof data !== "object"){
        return null
    }
    const usage = (data as {usage?: unknown}).usage
    if(usage === null || typeof usage !== "object"){
        return null
    }
    const input = (usage as {prompt_tokens?: unknown}).prompt_tokens
    const output = (usage as {completion_tokens?: unknown}).completion_tokens
    if(typeof input !== "number" || typeof output !== "number"){
        return null
    }
    const details = (usage as {prompt_tokens_details?: unknown}).prompt_tokens_details
    const cached = details !== null && typeof details === "object" ? (details as {cached_tokens?: unknown}).cached_tokens : undefined
    return typeof cached === "number" ? {inputTokens: input, outputTokens: output, cachedInputTokens: cached} : {inputTokens: input, outputTokens: output}
}

export const observe = (input: ObserveInput): Observer=>{
    let usage: Usage | null = null
    return observeBody(input, {
        event: (data)=>{
            const found = readUsage(data)
            if(found){
                usage = found
            }
        },
        whole: (data)=>{
            usage = readUsage(data)
        },
        usage: ()=>usage
    })
}

export const errorResponse = (status: number, message: string, type: string): NativeResponse=>{
    return {
        status,
        headers: {"content-type": "application/json"},
        body: Buffer.from(JSON.stringify({error: {message, type, param: null, code: null}}))
    }
}

export const refusal = (verdict: Verdict): NativeResponse=>{
    const target = verdict.scope === "run" ? `Run ${verdict.key}` : `${verdict.scope === "session" ? "Session" : "Agent"} ${verdict.key}`
    const message = `Agent Gate stopped this ${verdict.scope}: ${verdict.summary}. ${target} stays refused until an operator clears it or the deny expires. Detector ${verdict.detector} (${verdict.signal}), first bad step ${verdict.firstBadStep ?? "unknown"}. To unblock: ${clearCommand(verdict.scope, verdict.key)}`
    const body = {
        error: {
            message,
            type: "agent_gate_stop",
            param: null,
            code: "run_stopped",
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
