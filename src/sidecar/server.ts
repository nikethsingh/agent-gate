import Fastify, {type FastifyReply, type FastifyRequest} from "fastify"
import {createHash, timingSafeEqual} from "node:crypto"
import {collectSpans, isModelSpan, mapSpans, type Span} from "../spans/otlp.ts"
import {alertFromDecision, type Alert} from "../notify/alert.ts"
import {headerValue} from "../core/identity.ts"
import {decode} from "../proxy/decode.ts"
import type {Core} from "../core/core.ts"
import type {Decision, PolicyDecision, PostCallEvent, PreCallEvent, Verdict} from "../core/events.ts"

export type CancelTarget = {
    url: string
    token?: string
    timeoutMs?: number
}

export type CancelPayload = {
    stop_id: string
    run_key: string
    trace_id: string | null
    agent: string
    session_key: string | null
    detector: string
    signal: string
    level: string
    reason: string
    first_bad_step: string | null
    evidence: Verdict["evidence"]
    ts: string
}

export type SidecarOptions = {
    core: Core
    notify?: (alert: Alert)=>void
    record?: (entry: Record<string, unknown>)=>void
    log?: (label: string, data: Record<string, unknown>)=>void
    cancel?: (agent: string)=>CancelTarget | null
    send?: (target: CancelTarget, payload: CancelPayload)=>Promise<number>
    token?: string
    bodyLimit?: number
    maxTraces?: number
    maxSpansPerTrace?: number
    traceTtlMs?: number
    now?: ()=>number
}

export type SidecarStats = {
    batches: number
    spans: number
    modelSpans: number
    judged: number
    warned: number
    stopped: number
    cancelsSent: number
    cancelsFailed: number
    rejected: number
    failOpen: number
}

type TraceState = {
    spans: Map<string, Span>
    judged: Set<string>
    lastSeen: number
}

const sameSecret = (given: string | undefined, expected: string)=>{
    if(given === undefined){
        return false
    }
    return timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest())
}

export const defaultCancelSend = async (target: CancelTarget, payload: CancelPayload)=>{
    const res = await fetch(target.url, {
        method: "POST",
        headers: {"content-type": "application/json", "x-agent-gate-stop-id": payload.stop_id, ...(target.token ? {authorization: `Bearer ${target.token}`} : {})},
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(target.timeoutMs ?? 5000)
    })
    await res.arrayBuffer().catch(()=>undefined)
    return res.status
}

export const cancelPayload = (decision: PolicyDecision): CancelPayload=>{
    const {verdict} = decision
    const traceId = verdict.runKey.startsWith("trace:") ? verdict.runKey.slice(6) : null
    return {
        stop_id: createHash("sha256").update(`${verdict.scope}|${verdict.key}|${verdict.detector}|${verdict.signal}|${verdict.stepId}`).digest("hex").slice(0, 24),
        run_key: verdict.runKey,
        trace_id: traceId,
        agent: decision.agentName,
        session_key: verdict.sessionKey,
        detector: verdict.detector,
        signal: verdict.signal,
        level: verdict.level,
        reason: verdict.summary,
        first_bad_step: verdict.firstBadStep,
        evidence: verdict.evidence,
        ts: new Date(verdict.ts).toISOString()
    }
}

export const buildSidecar = (options: SidecarOptions)=>{
    const now = options.now ?? Date.now
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const send = options.send ?? defaultCancelSend
    const maxTraces = options.maxTraces ?? 2000
    const maxSpans = options.maxSpansPerTrace ?? 1000
    const maxTotalSpans = 200_000
    let totalSpans = 0
    const ttl = options.traceTtlMs ?? 1800_000
    const traces = new Map<string, TraceState>()
    const stats: SidecarStats = {batches: 0, spans: 0, modelSpans: 0, judged: 0, warned: 0, stopped: 0, cancelsSent: 0, cancelsFailed: 0, rejected: 0, failOpen: 0}
    const cancelled = new Set<string>()

    const safely = (label: string, work: ()=>void)=>{
        try{
            work()
        }catch(error){
            log(`${label} error=>`, {error: error instanceof Error ? error.name : "error"})
        }
    }

    const escalate = (decision: PolicyDecision, detail: string)=>{
        const alert = alertFromDecision(decision)
        safely("notify", ()=>options.notify?.({...alert, severity: "critical", summary: `Could not cancel the run through the cancel endpoint (${detail}). It is still running. ${alert.summary}`, detector: alert.detector, links: alert.links}))
    }

    const cancel = async (decision: PolicyDecision)=>{
        const payload = cancelPayload(decision)
        if(cancelled.has(payload.stop_id)){
            return
        }
        cancelled.add(payload.stop_id)
        if(cancelled.size > 10000){
            cancelled.delete(cancelled.values().next().value as string)
        }
        const target = options.cancel?.(decision.agentName) ?? null
        if(!target){
            log("stop without a cancel endpoint=>", {run: payload.run_key, note: "span mode can only warn this harness; set --cancel-url to stop runs"})
            return
        }
        try{
            const status = await send(target, payload)
            if(status >= 200 && status < 300){
                stats.cancelsSent++
                log("cancel sent=>", {run: payload.run_key, status})
                safely("record", ()=>options.record?.({type: "cancel", ts: now(), run: payload.run_key, stop_id: payload.stop_id, status}))
                return
            }
            stats.cancelsFailed++
            log("cancel refused=>", {run: payload.run_key, status})
            escalate(decision, `HTTP ${status}`)
        }catch(error){
            stats.cancelsFailed++
            log("cancel failed=>", {run: payload.run_key, error: error instanceof Error ? error.name : "error"})
            escalate(decision, error instanceof Error ? error.name : "error")
        }
    }

    const act = (decision: Decision)=>{
        for(const item of decision.decisions){
            const {verdict} = item
            if(!item.notify){
                continue
            }
            const entry = {detector: verdict.detector, level: verdict.level, signal: verdict.signal, action: item.action, ...(item.shadowed ? {would_stop: true} : {}), scope: verdict.scope, key: verdict.key, run: verdict.runKey, agent: item.agentName, degraded: verdict.degraded, summary: verdict.summary, mode: "span"}
            log("verdict=>", entry)
            safely("record", ()=>options.record?.({type: "verdict", ts: verdict.ts, ...entry, step: verdict.stepId, first_bad_step: verdict.firstBadStep, evidence: verdict.evidence}))
            if(item.action === "warn"){
                stats.warned++
                safely("notify", ()=>options.notify?.(alertFromDecision(item)))
            }
            if(item.action === "stop"){
                stats.stopped++
                safely("notify", ()=>options.notify?.(alertFromDecision(item)))
                void cancel(item)
            }
        }
    }

    const drop = (traceId: string)=>{
        const state = traces.get(traceId)
        if(state){
            totalSpans -= state.spans.size
            traces.delete(traceId)
        }
    }

    const sweep = (at: number)=>{
        for(const [traceId, state] of traces){
            if(state.lastSeen + ttl < at){
                drop(traceId)
            }
        }
        while(traces.size > maxTraces || (totalSpans > maxTotalSpans && traces.size > 1)){
            drop(traces.keys().next().value as string)
        }
    }

    const ingest = (documents: unknown[])=>{
        const at = now()
        const spans = collectSpans(documents)
        stats.batches++
        stats.spans += spans.length
        const touched = new Set<string>()
        for(const span of spans){
            if(!span.traceId){
                continue
            }
            const state = traces.get(span.traceId) ?? {spans: new Map<string, Span>(), judged: new Set<string>(), lastSeen: at}
            state.lastSeen = at
            if(!state.spans.has(span.spanId)){
                totalSpans++
            }
            state.spans.set(span.spanId, span)
            while(state.spans.size > maxSpans){
                const oldest = state.spans.keys().next().value as string
                state.spans.delete(oldest)
                totalSpans--
            }
            while(state.judged.size > maxSpans * 2){
                state.judged.delete(state.judged.values().next().value as string)
            }
            traces.delete(span.traceId)
            traces.set(span.traceId, state)
            touched.add(span.traceId)
        }
        for(const traceId of touched){
            const state = traces.get(traceId)
            if(!state){
                continue
            }
            const fresh = [...state.spans.values()].filter((span)=>isModelSpan(span) && !state.judged.has(span.spanId))
            if(fresh.length === 0){
                continue
            }
            const mapped = mapSpans([...state.spans.values()])
            const events = mapped.events
            for(let index = 0; index < events.length; index += 2){
                const pre = events[index] as PreCallEvent
                const post = events[index + 1] as PostCallEvent
                if(state.judged.has(pre.stepId)){
                    continue
                }
                state.judged.add(pre.stepId)
                stats.modelSpans++
                try{
                    const decision = options.core.check(pre)
                    stats.judged++
                    safely("act", ()=>act(decision))
                    const judged = decision.event ?? pre
                    options.core.report({...post, runKey: judged.runKey, runKeySource: judged.runKeySource})
                }catch(error){
                    stats.failOpen++
                    log("judge error=>", {error: error instanceof Error ? error.name : "error"})
                }
            }
        }
        sweep(at)
    }

    const app = Fastify({logger: false, bodyLimit: options.bodyLimit ?? 8 * 1024 * 1024})
    app.removeAllContentTypeParsers()
    app.addContentTypeParser("*", {parseAs: "buffer"}, (req, body, done)=>{
        done(null, body)
    })

    const authorised = (req: FastifyRequest, reply: FastifyReply)=>{
        if(!options.token){
            return true
        }
        const bearer = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")
        if(sameSecret(headerValue(req.headers, "x-agent-gate-token") ?? (bearer || undefined), options.token)){
            return true
        }
        reply.code(401)
        return false
    }

    const receive = (signal: string)=>async (req: FastifyRequest, reply: FastifyReply)=>{
        if(!authorised(req, reply)){
            return {code: 16, message: "missing or wrong caller token"}
        }
        const type = String(req.headers["content-type"] ?? "").toLowerCase()
        if(type.includes("protobuf")){
            stats.rejected++
            reply.code(415)
            return {code: 3, message: "Agent Gate reads OTLP/HTTP JSON. Set the exporter's protocol to http/json, or route through an OpenTelemetry Collector with an otlphttp exporter using encoding: json"}
        }
        if(signal !== "traces"){
            return {partialSuccess: {}}
        }
        let parsed: unknown
        try{
            const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("{}")
            const encoding = String(req.headers["content-encoding"] ?? "").trim().toLowerCase()
            const body = encoding === "" || encoding === "identity" ? raw : decode(raw, encoding, 32 * 1024 * 1024)
            if(!body){
                stats.rejected++
                reply.code(415)
                return {code: 3, message: `content-encoding ${encoding} is not supported; use gzip or none`}
            }
            parsed = JSON.parse(body.toString("utf8"))
        }catch(error){
            stats.rejected++
            reply.code(400)
            return {code: 3, message: "the body is not JSON"}
        }
        try{
            ingest([parsed])
        }catch(error){
            stats.failOpen++
            log("ingest error=>", {error: error instanceof Error ? error.name : "error"})
        }
        return {partialSuccess: {}}
    }

    app.post("/v1/traces", receive("traces"))
    app.post("/v1/logs", receive("logs"))
    app.post("/v1/metrics", receive("metrics"))
    app.get("/agent-gate/health", async ()=>({status: "ok", mode: "span", ...stats, traces: traces.size, spans_held: totalSpans, state: options.core.stats()}))

    return {app, stats, ingest}
}
