import Fastify, {type FastifyReply, type FastifyRequest} from "fastify"
import {Agent, request, type Dispatcher} from "undici"
import {once} from "node:events"
import {createHash, randomBytes, timingSafeEqual} from "node:crypto"
import type {IncomingHttpHeaders, OutgoingHttpHeaders} from "node:http"
import {dialects as defaultDialects, dialectFor} from "./dialects/index.ts"
import {UnreadableRequest, type Dialect, type FinishInput, type Observer} from "./dialect.ts"
import {headerValue, parseTraceparent} from "../core/identity.ts"
import {attributes, nanos, newSpanId, newTraceId, severity, type OtlpExporter} from "../telemetry/otlp.ts"
import {alertFromDecision, failOpenAlert, identityAlert, slowAlert, type Alert} from "../notify/alert.ts"
import type {Core} from "../core/core.ts"
import type {Decision, PostCallEvent, PreCallEvent} from "../core/events.ts"
import type {IdentityConfig} from "../core/policy.ts"
import type {LabelRules} from "../core/identity.ts"
import {agentPolicy} from "../core/policy.ts"
import {createGateMetrics, openMetricsType, prometheusType, type GateMetrics} from "./metrics.ts"
import {limitsPage} from "./ui.ts"
import {summaryCollector} from "../judges/content.ts"
import {createJudgeWorker, type JudgeSettings} from "../judges/worker.ts"
import type {JudgeModel} from "../judges/judges.ts"

export type ProxyOptions = {
    upstream: string
    core: Core
    identity: IdentityConfig
    notify?: (alert: Alert)=>void
    record?: (entry: Record<string, unknown>)=>void
    log?: (label: string, data: Record<string, unknown>)=>void
    token?: string
    adminToken?: string
    bodyLimit?: number
    slowMs?: number
    now?: ()=>number
    dispatcher?: Dispatcher
    dialects?: Dialect[]
    rules?: LabelRules
    inspect?: (entry: InspectEntry)=>void
    limits?: LimitsControl
    metrics?: GateMetrics
    provider?: string
    otlp?: OtlpExporter
    ack?: (id: string)=>boolean
    judges?: {settings: JudgeSettings, model: JudgeModel}
}

export type LimitsControl = {
    show: ()=>Record<string, unknown>
    set: (patch: unknown)=>{ok: true, limits: Record<string, unknown>} | {ok: false, error: string}
}

export type InspectEntry = {
    method: string
    path: string
    dialect: string | null
    headerNames: string[]
    headerHashes: Record<string, string>
    pre: PreCallEvent | null
    post: PostCallEvent | null
}

const agentPrefix = /^\/k\/([A-Za-z0-9._-]{1,64})(?=\/|\?|$)(.*)$/s
const secretHeader = /(authorization|api-key|apikey|token|cookie|secret|password|session-key)/i

export const splitAgentPrefix = (rawUrl: string)=>{
    const match = agentPrefix.exec(rawUrl)
    if(!match || /^\.+$/.test(match[1] as string)){
        return {agent: null, url: rawUrl}
    }
    const rest = match[2] ?? ""
    return {agent: match[1] as string, url: rest.startsWith("/") ? rest : `/${rest}`}
}

export const safeHeaderHashes = (headers: IncomingHttpHeaders)=>{
    const out: Record<string, string> = {}
    for(const [name, value] of Object.entries(headers)){
        if(value === undefined || secretHeader.test(name)){
            continue
        }
        out[name] = createHash("sha256").update(String(value)).digest("hex").slice(0, 16)
    }
    return out
}

export type ProxyStats = {
    judged: number
    passthrough: number
    unreadable: number
    refused: number
    failOpen: number
    slowDecisions: number
    upstreamErrors: number
    cutOff: number
}

const hopByHop = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"])
const requestOnly = new Set(["host", "content-length", "expect", "x-agent-gate-token", "x-agent-gate-admin-token"])

const filterHeaders = (headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>, drop: Set<string>)=>{
    const listed = new Set(String(headers.connection ?? "").split(",").map((item)=>item.trim().toLowerCase()).filter((item)=>item !== ""))
    const out: Record<string, string | string[]> = {}
    for(const [key, value] of Object.entries(headers)){
        const lower = key.toLowerCase()
        if(value === undefined || hopByHop.has(lower) || listed.has(lower) || drop.has(lower)){
            continue
        }
        out[lower] = value
    }
    return out
}

const sameSecret = (given: string | undefined, expected: string)=>{
    if(given === undefined){
        return false
    }
    const a = createHash("sha256").update(given).digest()
    const b = createHash("sha256").update(expected).digest()
    return timingSafeEqual(a, b)
}

const errorName = (error: unknown)=>{
    if(error instanceof Error){
        return error.name
    }
    return typeof error
}

const errorCode = (error: unknown)=>{
    if(error !== null && typeof error === "object" && typeof (error as {code?: unknown}).code === "string"){
        return (error as {code: string}).code
    }
    return null
}

const errorBody = (message: string, type: string)=>{
    return {error: {message, type, param: null, code: null}}
}

const nativeError = (list: Dialect[], method: string, url: string, status: number, message: string, type: string)=>{
    const dialect = dialectFor(method, url.split("?")[0] ?? "/", list) ?? list[0]
    if(!dialect){
        return {status, headers: {"content-type": "application/json"}, body: Buffer.from(JSON.stringify(errorBody(message, type)))}
    }
    return dialect.errorResponse(status, message, type)
}

export const buildProxy = (options: ProxyOptions)=>{
    const now = options.now ?? Date.now
    const bodyLimit = options.bodyLimit ?? 64 * 1024 * 1024
    const slowMs = options.slowMs ?? 50
    const dialectList = options.dialects ?? defaultDialects
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const dispatcher = options.dispatcher ?? new Agent({headersTimeout: 600_000, bodyTimeout: 600_000})
    const upstream = new URL(options.upstream)
    const basePath = upstream.pathname.replace(/\/+$/, "")
    const stats: ProxyStats = {judged: 0, passthrough: 0, unreadable: 0, refused: 0, failOpen: 0, slowDecisions: 0, upstreamErrors: 0, cutOff: 0}
    const metrics = options.metrics ?? createGateMetrics(options.provider ?? "unknown")
    const tally = (update: ()=>void)=>{
        try{
            update()
        }catch(error){
            log("metrics error=>", {error: errorName(error)})
        }
    }
    const traceOf = new WeakMap<PreCallEvent, {traceId: string, spanId: string}>()
    const viewOf = new WeakMap<PreCallEvent, {dialect: string, body: Buffer}>()
    const collectorOf = new WeakMap<PreCallEvent, ReturnType<typeof summaryCollector>>()
    let judgeWorker: ReturnType<typeof createJudgeWorker> | null = null
    const otlpEvent = (eventName: string, level: keyof typeof severity, body: string, fields: Record<string, unknown>, ts: number, link?: {traceId: string, spanId?: string})=>{
        if(!options.otlp){
            return
        }
        try{
            options.otlp.event({timeUnixNano: nanos(ts), observedTimeUnixNano: nanos(now()), severityNumber: severity[level], severityText: level.toUpperCase(), eventName, body: {stringValue: body}, attributes: attributes({"event.name": eventName, ...fields}), ...(link ? {traceId: link.traceId, ...(link.spanId ? {spanId: link.spanId} : {})} : {})})
        }catch(error){
            log("otlp error=>", {error: errorName(error)})
        }
    }
    const recentFailOpen: number[] = []
    const unmeasuredModels = new Set<string>()
    let lastFailOpenAlert = -Infinity
    let lastSlowAlert = -Infinity

    const send = (alert: Alert)=>{
        try{
            options.notify?.(alert)
        }catch(error){
            log("notify error=>", {error: errorName(error)})
        }
    }

    const events: Record<string, unknown>[] = []
    const firstSeen = new Map<string, number>()

    const remember = (entry: Record<string, unknown>)=>{
        events.push(entry)
        if(events.length > 300){
            events.splice(0, events.length - 300)
        }
    }

    const utc = (ts: unknown)=>typeof ts === "number" && Number.isFinite(ts) ? new Date(ts).toISOString() : null

    const record = (entry: Record<string, unknown>)=>{
        try{
            const time = utc(entry.ts)
            options.record?.(time ? {...entry, time} : entry)
        }catch(error){
            log("record error=>", {error: errorName(error)})
        }
    }

    const failOpen = (stage: string, error: unknown)=>{
        stats.failOpen++
        tally(()=>metrics.failOpen({stage}))
        const at = now()
        recentFailOpen.push(at)
        while(recentFailOpen.length > 0 && ((recentFailOpen[0] as number) < at - 300_000 || recentFailOpen.length > 1000)){
            recentFailOpen.shift()
        }
        log("fail-open=>", {stage, error: errorName(error), code: errorCode(error), recent5m: recentFailOpen.length})
        otlpEvent("agent_gate.fail_open", "error", `Agent Gate forwarded a call unjudged after its own ${stage} error`, {"agent_gate.stage": stage, "error.type": errorName(error)}, at)
        record({type: "fail_open", ts: at, stage, error: errorName(error)})
        if(at - lastFailOpenAlert >= 60_000){
            lastFailOpenAlert = at
            send(failOpenAlert({stage, recent: recentFailOpen.length, total: stats.failOpen, ts: at}))
        }
    }

    const measure = (decision: Decision)=>{
        for(const item of decision.decisions){
            const {verdict} = item
            const labels = {detector: verdict.detector, signal: verdict.signal, level: verdict.level, action: item.action, gen_ai_agent_name: item.agentName}
            metrics.verdicts(labels)
            if(verdict.detector === "exact_loop"){
                metrics.loops(labels)
            }
            if(item.action === "stop"){
                metrics.lastStop.set({detector: verdict.detector}, verdict.ts / 1000)
            }
        }
    }

    let currentTrace: {traceId: string, spanId: string} | undefined

    const act = (decision: Decision)=>{
        try{
            measure(decision)
        }catch(error){
            log("metrics error=>", {error: errorName(error)})
        }
        for(const item of decision.decisions){
            if(!item.notify){
                continue
            }
            const {verdict} = item
            const seenKey = `${verdict.detector}|${verdict.signal}|${verdict.scope}|${verdict.key}`
            if(!firstSeen.has(seenKey)){
                firstSeen.set(seenKey, verdict.ts)
                if(firstSeen.size > 2000){
                    firstSeen.delete(firstSeen.keys().next().value as string)
                }
            }
            if(item.action === "warn" || item.action === "stop"){
                const first = firstSeen.get(seenKey) ?? verdict.ts
                remember({type: "verdict", time: utc(verdict.ts), first_seen: utc(first), seconds_to_this: Math.round((verdict.ts - first) / 100) / 10, detector: verdict.detector, signal: verdict.signal, level: verdict.level, action: item.action, would_stop: Boolean(item.shadowed), scope: verdict.scope, key: verdict.key, run: verdict.runKey, agent: item.agentName, degraded: verdict.degraded, summary: verdict.summary, occurrences: verdict.evidence.occurrences ?? verdict.evidence.consecutive ?? verdict.evidence.window_count ?? null})
            }
            if(item.action === "warn" || item.action === "stop"){
                const eventName = item.action === "stop" ? "agent_gate.run.stopped" : verdict.detector === "exact_loop" ? "agent_gate.loop.detected" : verdict.level === "triggered" ? "agent_gate.limit.exceeded" : "agent_gate.limit.approaching"
                const first = firstSeen.get(seenKey) ?? verdict.ts
                otlpEvent(eventName, item.action === "stop" ? "error" : "warn", verdict.summary, {
                    "agent_gate.detector": verdict.detector,
                    "agent_gate.signal": verdict.signal,
                    "agent_gate.level": verdict.level,
                    "agent_gate.action": item.action,
                    "agent_gate.would_stop": item.shadowed ? true : undefined,
                    "agent_gate.scope": verdict.scope,
                    "agent_gate.key": verdict.key,
                    "agent_gate.run.key": verdict.runKey,
                    "agent_gate.degraded": verdict.degraded,
                    "agent_gate.first_bad_step": verdict.firstBadStep,
                    "agent_gate.loop.occurrences": typeof (verdict.evidence.occurrences ?? verdict.evidence.consecutive) === "number" ? verdict.evidence.occurrences ?? verdict.evidence.consecutive : undefined,
                    "agent_gate.first_seen_unix_nano": nanos(first),
                    "gen_ai.agent.name": item.agentName
                }, verdict.ts, currentTrace && item.action !== "stop" ? currentTrace : currentTrace ? {traceId: currentTrace.traceId} : undefined)
            }
            const entry = {detector: verdict.detector, level: verdict.level, signal: verdict.signal, action: item.action, ...(item.shadowed ? {would_stop: true} : {}), scope: verdict.scope, key: verdict.key, run: verdict.runKey, agent: item.agentName, degraded: verdict.degraded, summary: verdict.summary}
            log("verdict=>", entry)
            record({type: "verdict", ts: verdict.ts, ...entry, step: verdict.stepId, first_bad_step: verdict.firstBadStep, evidence: verdict.evidence})
            if(item.action === "warn" || item.action === "stop"){
                send(alertFromDecision(item))
            }
        }
    }

    const slow = (elapsed: number, bytes: number)=>{
        stats.slowDecisions++
        const at = now()
        log("slow decision=>", {ms: Math.round(elapsed), bytes})
        if(at - lastSlowAlert >= 60_000){
            lastSlowAlert = at
            send(slowAlert({ms: Math.round(elapsed), bytes, total: stats.slowDecisions, budgetMs: slowMs, ts: at}))
        }
    }

    const judge = (dialect: Dialect, body: Buffer, headers: IncomingHttpHeaders, ts: number, pathAgent: string | null)=>{
        const began = performance.now()
        let pre: PreCallEvent
        try{
            pre = dialect.toPreCall({body, headers, ts, stepId: randomBytes(8).toString("hex"), config: options.identity, rules: options.rules, pathAgent})
        }catch(error){
            if(error instanceof UnreadableRequest){
                stats.unreadable++
                tally(()=>metrics.calls({decision: "unjudged", ...metrics.base("unknown", null)}))
                log("unjudged request=>", {reason: error.message, bytes: body.length})
                return {pre: null, refusal: null}
            }
            failOpen("parse", error)
            tally(()=>metrics.calls({decision: "unjudged", ...metrics.base("unknown", null)}))
            return {pre: null, refusal: null}
        }
        let decision: Decision
        try{
            decision = options.core.check(pre)
            pre = decision.event ?? pre
        }catch(error){
            failOpen("decide", error)
            tally(()=>metrics.calls({decision: "unjudged", ...metrics.base(pre.agent, pre.model)}))
            return {pre, refusal: null}
        }
        const elapsed = performance.now() - began
        tally(()=>metrics.decisions({}, elapsed / 1000))
        if(elapsed > slowMs){
            slow(elapsed, body.length)
        }
        stats.judged++
        record({...pre})
        try{
            const parent = parseTraceparent(headerValue(headers, "traceparent"))
            const spanId = newSpanId()
            const link = {traceId: parent?.traceId ?? newTraceId(), spanId, parentSpanId: parent?.spanId}
            traceOf.set(pre, link)
            currentTrace = {traceId: link.traceId, spanId}
        }catch(error){
            currentTrace = undefined
        }
        try{
            act(decision)
            if(decision.hint){
                const note = `the last ${decision.hint.singleCallRuns} calls from agent ${decision.hint.agent} each started a new run, so run caps and loop checks never see more than one call. Its tracer probably starts a new trace on every call. Send x-agent-gate-run-id (or a baggage run id) with one value per task`
                log("identity warning=>", {agent: decision.hint.agent, single_call_runs: decision.hint.singleCallRuns, note})
                record({type: "identity_warning", ts: decision.hint.ts, agent: decision.hint.agent, single_call_runs: decision.hint.singleCallRuns})
                send(identityAlert({agent: decision.hint.agent, singleCallRuns: decision.hint.singleCallRuns, summary: note, ts: decision.hint.ts}))
            }
        }catch(error){
            log("act error=>", {error: errorName(error)})
        }
        if(decision.action !== "stop" || !decision.refusal){
            tally(()=>metrics.calls({decision: decision.action === "warn" ? "warned" : "allowed", ...metrics.base(pre.agent, pre.model)}))
            if(judgeWorker){
                try{
                    const source = {dialect: dialect.name, body}
                    viewOf.set(pre, source)
                    judgeWorker.submitRequest(pre, source)
                }catch(error){
                    log("judge error=>", {error: errorName(error)})
                }
            }
            return {pre, refusal: null}
        }
        try{
            const refusal = dialect.refusal(decision.refusal)
            stats.refused++
            tally(()=>metrics.calls({decision: "refused", ...metrics.base(pre.agent, pre.model)}))
            record({type: "refusal", ts, run: pre.runKey, scope: decision.refusal.scope, key: decision.refusal.key, detector: decision.refusal.detector, step: pre.stepId})
            return {pre, refusal}
        }catch(error){
            failOpen("refuse", error)
            tally(()=>metrics.calls({decision: "unjudged", ...metrics.base(pre.agent, pre.model)}))
            return {pre, refusal: null}
        }
    }

    type Sink = {post: PostCallEvent | null}

    const finishCall = (dialect: Dialect | null, pre: PreCallEvent | null, observer: Observer | null, started: number, result: FinishInput, sink?: Sink)=>{
        if(!pre || !dialect){
            return
        }
        let post: PostCallEvent
        try{
            post = (observer ?? dialect.observe({pre, headers: {}, started})).finish(result)
        }catch(error){
            failOpen("observe", error)
            post = dialect.observe({pre, headers: {}, started}).finish(result)
        }
        settle(pre, post, started, sink)
        const view = viewOf.get(pre)
        const collector = collectorOf.get(pre)
        if(judgeWorker && view && collector && post.ok){
            try{
                judgeWorker.submitResponse(pre, view, collector.summary())
            }catch(error){
                log("judge error=>", {error: errorName(error)})
            }
        }
    }

    const settle = (pre: PreCallEvent, post: PostCallEvent, started: number, sink?: Sink)=>{
        record({...post})
        if(sink){
            sink.post = post
        }
        const link = traceOf.get(pre) as {traceId: string, spanId: string, parentSpanId?: string} | undefined
        if(options.otlp && link){
            try{
                options.otlp.span({
                    traceId: link.traceId,
                    spanId: link.spanId,
                    ...(link.parentSpanId ? {parentSpanId: link.parentSpanId} : {}),
                    name: `chat ${post.model ?? "unknown"}`,
                    kind: 3,
                    startTimeUnixNano: nanos(started),
                    endTimeUnixNano: nanos(post.ts),
                    attributes: attributes({
                        "gen_ai.operation.name": "chat",
                        "gen_ai.provider.name": options.provider ?? "unknown",
                        "gen_ai.request.model": post.model ?? undefined,
                        "gen_ai.agent.name": post.agent,
                        "gen_ai.usage.input_tokens": post.usage?.inputTokens,
                        "gen_ai.usage.output_tokens": post.usage?.outputTokens,
                        "gen_ai.usage.cache_read.input_tokens": post.usage?.cachedInputTokens,
                        "http.response.status_code": post.status > 0 ? post.status : undefined,
                        "error.type": post.ok ? undefined : post.status > 0 ? String(post.status) : "aborted",
                        "agent_gate.run.key": post.runKey,
                        "agent_gate.run.key_source": post.runKeySource,
                        "agent_gate.session.key": post.sessionKey ?? undefined,
                        "agent_gate.dialect": pre.dialect
                    }),
                    status: post.ok ? {} : {code: 2, message: post.status > 0 ? `HTTP ${post.status}` : "aborted"}
                })
            }catch(error){
                log("otlp error=>", {error: errorName(error)})
            }
        }
        try{
            const labels = metrics.base(post.agent, post.model)
            metrics.duration(post.ok ? labels : {...labels, error_type: post.status > 0 ? String(post.status) : "aborted"}, post.durationMs / 1000)
            if(post.usage){
                const cached = Math.min(post.usage.inputTokens, post.usage.cachedInputTokens ?? 0)
                metrics.tokens({...labels, gen_ai_token_type: "input"}, post.usage.inputTokens - cached)
                metrics.tokens({...labels, gen_ai_token_type: "output"}, post.usage.outputTokens)
                if(cached > 0){
                    metrics.tokens({...labels, gen_ai_token_type: "cached_input"}, cached)
                }
            }
        }catch(error){
            log("metrics error=>", {error: errorName(error)})
        }
        try{
            const result = options.core.report(post)
            if(result.costUsd > 0){
                metrics.spend(metrics.base(post.agent, post.model), result.costUsd)
            }
            if(result.unmeasured){
                metrics.unpriced({reason: result.unmeasured, ...metrics.base(post.agent, post.model)})
            }
            const marker = `${post.model ?? "unknown"}|${result.unmeasured}`
            if(result.fallbackPrice && !unmeasuredModels.has(`${post.model ?? "unknown"}|highest`) && unmeasuredModels.size < 1000){
                unmeasuredModels.add(`${post.model ?? "unknown"}|highest`)
                log("priced at the highest known rate=>", {model: post.model, note: "the model is not in the price table, so its calls are priced at the most expensive first-party rate to keep spend caps safe. Add it to the price table, run agent-gate prices update, or start the proxy with --unknown-models zero"})
            }
            if(result.unmeasured && !unmeasuredModels.has(marker) && unmeasuredModels.size < 1000){
                unmeasuredModels.add(marker)
                log("spend not measured=>", {model: post.model, reason: result.unmeasured, note: result.unmeasured === "no_price" ? "the model is not in the price table, so spend caps do not count its calls" : "the response carried no token usage (for streams, the client did not ask for stream_options.include_usage), so spend and token caps do not count its calls"})
            }
        }catch(error){
            failOpen("report", error)
        }
    }

    const safeObserver = (dialect: Dialect, pre: PreCallEvent, headers: Record<string, string | string[] | undefined>, started: number): Observer | null=>{
        try{
            let tap: ((data: unknown)=>void) | undefined
            if(judgeWorker && viewOf.has(pre)){
                const collector = summaryCollector()
                collectorOf.set(pre, collector)
                tap = (data: unknown)=>{
                    try{
                        collector.read(data)
                    }catch(error){
                        return
                    }
                }
            }
            const inner = dialect.observe({pre, headers, started, tap})
            let broken = false
            return {
                push: (chunk: Buffer)=>{
                    if(broken){
                        return
                    }
                    try{
                        inner.push(chunk)
                    }catch(error){
                        broken = true
                        failOpen("observe", error)
                    }
                },
                finish: inner.finish
            }
        }catch(error){
            failOpen("observe", error)
            return null
        }
    }

    const relay = async (req: FastifyRequest, reply: FastifyReply, rawUrl: string, body: Buffer | null, dialect: Dialect | null, pre: PreCallEvent | null, started: number, sink?: Sink)=>{
        const controller = new AbortController()
        const onClose = ()=>{
            if(!reply.raw.writableFinished){
                controller.abort()
            }
        }
        reply.raw.on("close", onClose)
        let cutOff: Decision | null = null
        let limitMs: number | null = null
        if(pre){
            try{
                limitMs = options.core.callLimitMs(pre)
            }catch(error){
                failOpen("call_limit", error)
            }
        }
        const timer = pre && limitMs !== null ? setTimeout(()=>{
            try{
                const decision = options.core.overtime(pre, now())
                currentTrace = traceOf.get(pre)
                act(decision)
                if(decision.action === "stop" && decision.refusal){
                    cutOff = decision
                    stats.cutOff++
                    tally(()=>metrics.cutOff({gen_ai_agent_name: pre.agent}))
                    log("call cut off=>", {run: pre.runKey, agent: pre.agent, limit_s: (limitMs as number) / 1000})
                    record({type: "cut_off", ts: now(), run: pre.runKey, step: pre.stepId, limit_s: (limitMs as number) / 1000})
                    otlpEvent("agent_gate.call.cut_off", "error", `Call cut off after ${(limitMs as number) / 1000}s`, {"agent_gate.run.key": pre.runKey, "gen_ai.agent.name": pre.agent}, now(), traceOf.get(pre))
                    controller.abort()
                }
            }catch(error){
                failOpen("overtime", error)
            }
        }, limitMs) : null
        timer?.unref()
        let response: Dispatcher.ResponseData
        try{
            response = await request(`${upstream.origin}${basePath}${rawUrl}`, {
                method: req.method as Dispatcher.HttpMethod,
                headers: filterHeaders(req.headers, requestOnly),
                body: body && body.length > 0 ? body : undefined,
                signal: controller.signal,
                dispatcher
            })
        }catch(error){
            reply.raw.off("close", onClose)
            if(timer){
                clearTimeout(timer)
            }
            finishCall(dialect, pre, null, started, {status: 0, ok: false, ts: now()}, sink)
            const stopped = cutOff as Decision | null
            if(stopped?.refusal && dialect){
                try{
                    const refusal = dialect.refusal(stopped.refusal)
                    reply.code(refusal.status)
                    reply.headers(refusal.headers)
                    return reply.send(refusal.body)
                }catch(error){
                    failOpen("refuse", error)
                    reply.hijack()
                    reply.raw.destroy()
                    return
                }
            }
            if(controller.signal.aborted){
                reply.hijack()
                reply.raw.destroy()
                return
            }
            stats.upstreamErrors++
            tally(()=>metrics.upstreamErrors())
            log("upstream error=>", {error: errorName(error), code: errorCode(error)})
            const failed = (dialect ?? defaultDialects[0] as Dialect).errorResponse(502, "Agent Gate could not reach the upstream model API", "upstream_error")
            reply.code(failed.status)
            reply.headers(failed.headers)
            return reply.send(failed.body)
        }
        reply.hijack()
        const res = reply.raw
        const headers = response.headers as Record<string, string | string[] | undefined>
        const observer = pre && dialect ? safeObserver(dialect, pre, headers, started) : null
        let complete = false
        try{
            res.writeHead(response.statusCode, filterHeaders(headers, new Set()) as OutgoingHttpHeaders)
            for await (const chunk of response.body){
                observer?.push(chunk as Buffer)
                if(!res.write(chunk)){
                    await once(res, "drain", {signal: controller.signal})
                }
            }
            res.end()
            complete = true
        }catch(error){
            response.body.destroy()
            res.destroy()
            if(!controller.signal.aborted){
                stats.upstreamErrors++
                tally(()=>metrics.upstreamErrors())
                log("upstream stream error=>", {error: errorName(error), code: errorCode(error), status: response.statusCode})
            }
        }finally{
            res.off("close", onClose)
            if(timer){
                clearTimeout(timer)
            }
        }
        const ok = complete && response.statusCode >= 200 && response.statusCode < 300
        finishCall(dialect, pre, observer, started, {status: response.statusCode, ok, ts: now()}, sink)
    }

    if(options.judges){
        judgeWorker = createJudgeWorker({
            settings: options.judges.settings,
            model: options.judges.model,
            decide: (verdict)=>options.core.external(verdict),
            onDecision: (decision, pre)=>{
                try{
                    currentTrace = traceOf.get(pre)
                    act({action: decision.action, refusal: null, decisions: [decision]})
                }catch(error){
                    log("judge act error=>", {error: errorName(error)})
                }
            },
            log,
            now
        })
    }

    const app = Fastify({logger: false, bodyLimit, exposeHeadRoutes: false})
    app.removeAllContentTypeParsers()
    app.addContentTypeParser("*", {parseAs: "buffer", bodyLimit}, (req, body, done)=>{
        done(null, body)
    })
    app.setErrorHandler(async (error: {statusCode?: number, code?: string, name?: string}, req, reply)=>{
        const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
        log("request error=>", {status, error: error.name ?? "Error", code: error.code ?? null})
        const message = status === 413 ? `Agent Gate: the request body is larger than the proxy's limit of ${bodyLimit} bytes` : "Agent Gate could not handle this request"
        const failed = nativeError(dialectList, req.method, req.raw.url ?? "/", status, message, "agent_gate_error")
        reply.code(failed.status)
        reply.headers(failed.headers)
        return reply.send(failed.body)
    })
    app.addHook("onClose", async ()=>{
        if(!options.dispatcher){
            await dispatcher.close()
        }
    })

    const adminCheck = (req: FastifyRequest, reply: FastifyReply)=>{
        if(!options.adminToken){
            reply.code(404)
            return errorBody("Agent Gate: admin endpoints are off. Set AGENT_GATE_ADMIN_TOKEN to turn them on", "agent_gate_admin")
        }
        if(!sameSecret(headerValue(req.headers, "x-agent-gate-admin-token"), options.adminToken)){
            reply.code(401)
            return errorBody("Agent Gate: missing or wrong x-agent-gate-admin-token header", "agent_gate_auth")
        }
        return null
    }

    const refreshGauges = ()=>{
        const at = now()
        const policy = options.core.currentPolicy()
        const view = options.core.overview(at)
        const judges = judgeWorker?.stats
        if(judges){
            metrics.judgeJobs.set({outcome: "judged"}, judges.judged)
            metrics.judgeJobs.set({outcome: "dropped"}, judges.dropped)
            metrics.judgeJobs.set({outcome: "failed"}, judges.failed)
        }
        metrics.runsActive.reset()
        metrics.runSeconds.reset()
        metrics.usageRatio.reset()
        metrics.limitValue.reset()
        for(const [agent, entry] of view.byAgent){
            metrics.runsActive.set({gen_ai_agent_name: agent}, entry.runs)
            metrics.runSeconds.set({gen_ai_agent_name: agent}, entry.longestS)
            for(const [limit, ratio] of Object.entries(entry.ratios)){
                metrics.usageRatio.set({scope: "run", limit, gen_ai_agent_name: agent}, ratio)
            }
        }
        for(const window of view.agentWindows){
            for(const [limit, ratio] of Object.entries(window.ratios)){
                metrics.usageRatio.set({scope: "agent", limit, gen_ai_agent_name: window.agent}, ratio)
            }
        }
        for(const [scope, count] of Object.entries(view.deniedByScope)){
            metrics.runsDenied.set({scope}, count)
        }
        const caps = policy.caps as unknown as Record<string, Record<string, unknown>>
        const setLimits = (agent: string, groups: Record<string, Record<string, unknown> | undefined>)=>{
            for(const [scope, group] of Object.entries(groups)){
                for(const [limit, value] of Object.entries(group ?? {})){
                    if(typeof value === "number"){
                        metrics.limitValue.set({scope, limit, gen_ai_agent_name: agent}, value)
                    }
                }
            }
        }
        setLimits("default", {run: caps.run, call: caps.call, session: caps.session, agent: caps.agent})
        for(const agent of Object.keys(policy.agents).slice(0, 200)){
            const rules = agentPolicy(policy, agent)
            setLimits(agent, {run: rules.runCaps, call: rules.callCaps, agent: rules.agentCaps})
        }
    }

    const fromThisMachine = (req: FastifyRequest)=>{
        const address = req.socket.remoteAddress ?? ""
        const local = address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.")
        const host = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "")
        return local && (host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host))
    }

    app.get("/agent-gate/ui", async (req, reply)=>{
        if(!fromThisMachine(req)){
            reply.code(403)
            return errorBody("Agent Gate: the limits page answers only on this machine. Open it from the host the proxy runs on, or use agent-gate limits", "agent_gate_admin")
        }
        reply.header("content-type", "text/html; charset=utf-8")
        reply.header("content-security-policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        reply.header("x-frame-options", "DENY")
        reply.header("referrer-policy", "no-referrer")
        reply.header("cache-control", "no-store")
        return limitsPage(Boolean(options.adminToken))
    })

    app.get("/agent-gate/events", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        return {events: [...events].reverse()}
    })

    app.get("/agent-gate/metrics", async (req, reply)=>{
        if(options.token){
            const bearer = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")
            const given = headerValue(req.headers, "x-agent-gate-token") ?? (bearer || undefined)
            if(!sameSecret(given, options.token)){
                reply.code(401)
                return errorBody("Agent Gate: metrics need the caller token (x-agent-gate-token or Authorization: Bearer) because AGENT_GATE_TOKEN is set", "agent_gate_auth")
            }
        }
        try{
            refreshGauges()
        }catch(error){
            log("metrics error=>", {error: errorName(error)})
        }
        const openMetrics = String(req.headers.accept ?? "").includes("application/openmetrics-text")
        reply.header("content-type", openMetrics ? openMetricsType : prometheusType)
        return metrics.registry.exposition(openMetrics)
    })

    app.get("/agent-gate/health", async (req, reply)=>{
        return {status: "ok", ...stats, state: options.core.stats()}
    })

    app.get("/agent-gate/denied", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        return {denied: options.core.denied()}
    })

    app.post("/agent-gate/clear", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        let key = ""
        try{
            const parsed = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "{}") as {key?: unknown}
            key = typeof parsed.key === "string" ? parsed.key : ""
        }catch(error){
            key = ""
        }
        if(key === ""){
            reply.code(400)
            return errorBody("Agent Gate: send {\"key\": \"<run, session or agent key>\"}", "agent_gate_admin")
        }
        const cleared = options.core.clear(key)
        const at = now()
        log("deny cleared=>", {key, cleared})
        record({type: "audit", ts: at, action: "clear", key, cleared})
        remember({type: "audit", time: utc(at), action: "clear", key, cleared})
        otlpEvent("agent_gate.run.cleared", "info", `Deny cleared for ${key}`, {"agent_gate.key": key, "agent_gate.cleared": cleared}, at)
        return {cleared}
    })

    app.post("/agent-gate/ack", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        let id = ""
        try{
            const parsed = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "{}") as {id?: unknown}
            id = typeof parsed.id === "string" ? parsed.id : ""
        }catch(error){
            id = ""
        }
        if(!/^[0-9a-f]{6,64}$/.test(id)){
            reply.code(400)
            return errorBody("Agent Gate: send {\"id\": \"<alert id>\"}", "agent_gate_admin")
        }
        const acknowledged = options.ack?.(id) ?? false
        record({type: "audit", ts: now(), action: "ack", id, acknowledged})
        return {acknowledged}
    })

    app.get("/agent-gate/limits", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        if(!options.limits){
            reply.code(404)
            return errorBody("Agent Gate: limits cannot be changed in this proxy", "agent_gate_admin")
        }
        return options.limits.show()
    })

    app.put("/agent-gate/limits", async (req, reply)=>{
        const refused = adminCheck(req, reply)
        if(refused){
            return refused
        }
        if(!options.limits){
            reply.code(404)
            return errorBody("Agent Gate: limits cannot be changed in this proxy", "agent_gate_admin")
        }
        let patch: unknown = null
        try{
            patch = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "null")
        }catch(error){
            patch = null
        }
        const result = options.limits.set(patch)
        const at = now()
        if(!result.ok){
            reply.code(400)
            return errorBody(`Agent Gate: ${result.error}`, "agent_gate_admin")
        }
        log("limits changed=>", {patch})
        record({type: "audit", ts: at, action: "limits", patch})
        remember({type: "audit", time: utc(at), action: "limits", patch})
        otlpEvent("agent_gate.limits.changed", "info", "Limits changed while running", {"agent_gate.patch": JSON.stringify(patch)}, at)
        return result.limits
    })

    const hookCalls = new Map<string, {pre: PreCallEvent, started: number}>()
    const hookDialect = defaultDialects.find((item)=>item.name === "openai-chat") as Dialect

    const callerCheck = (req: FastifyRequest, reply: FastifyReply)=>{
        if(options.token && !sameSecret(headerValue(req.headers, "x-agent-gate-token"), options.token)){
            reply.code(401)
            return errorBody("Agent Gate: missing or wrong x-agent-gate-token header", "agent_gate_auth")
        }
        return null
    }

    const jsonBody = (req: FastifyRequest)=>{
        try{
            return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "{}") as Record<string, unknown>
        }catch(error){
            return null
        }
    }

    app.post("/agent-gate/v1/check", async (req, reply)=>{
        const refused = callerCheck(req, reply)
        if(refused){
            return refused
        }
        const input = jsonBody(req)
        if(!input || input.request === null || typeof input.request !== "object"){
            reply.code(400)
            return errorBody("Agent Gate: send {\"request\": <chat completions body>, \"headers\": {...}}", "agent_gate_hook")
        }
        const headers: Record<string, string> = {}
        if(input.headers && typeof input.headers === "object"){
            for(const [name, value] of Object.entries(input.headers as Record<string, unknown>)){
                if(typeof value === "string" && !secretHeader.test(name)){
                    headers[name.toLowerCase()] = value
                }
            }
        }
        const started = now()
        const judged = judge(hookDialect, Buffer.from(JSON.stringify(input.request)), headers, started, typeof input.agent === "string" ? input.agent : null)
        if(!judged.pre){
            return {action: "allow", judged: false}
        }
        if(judged.refusal){
            const body = JSON.parse(judged.refusal.body.toString("utf8")) as {error: {message: string, agent_gate: unknown}}
            return {action: "stop", step_id: judged.pre.stepId, run_key: judged.pre.runKey, message: body.error.message, agent_gate: body.error.agent_gate}
        }
        hookCalls.set(judged.pre.stepId, {pre: judged.pre, started})
        while(hookCalls.size > 10000){
            hookCalls.delete(hookCalls.keys().next().value as string)
        }
        return {action: "allow", step_id: judged.pre.stepId, run_key: judged.pre.runKey}
    })

    app.post("/agent-gate/v1/report", async (req, reply)=>{
        const refused = callerCheck(req, reply)
        if(refused){
            return refused
        }
        const input = jsonBody(req)
        const stepId = typeof input?.step_id === "string" ? input.step_id : ""
        const call = hookCalls.get(stepId)
        if(!input || !call){
            reply.code(404)
            return errorBody("Agent Gate: unknown step_id; report only steps that /agent-gate/v1/check allowed", "agent_gate_hook")
        }
        hookCalls.delete(stepId)
        const usage = input.usage as {input_tokens?: unknown, output_tokens?: unknown, cached_input_tokens?: unknown} | undefined
        const at = now()
        const status = typeof input.status === "number" ? input.status : input.ok === false ? 0 : 200
        const {pre} = call
        const post: PostCallEvent = {
            kind: "post_call", ts: at, stepId: pre.stepId, runKey: pre.runKey, runKeySource: pre.runKeySource, sessionKey: pre.sessionKey, agent: pre.agent, agentSource: pre.agentSource, model: typeof input.model === "string" ? input.model : pre.model, fingerprint: pre.fingerprint,
            status, ok: input.ok !== false && status >= 200 && status < 300,
            usage: usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number" ? {inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, ...(typeof usage.cached_input_tokens === "number" ? {cachedInputTokens: usage.cached_input_tokens} : {})} : null,
            durationMs: typeof input.duration_ms === "number" ? input.duration_ms : Math.max(0, at - call.started),
            ...(pre.estimatedInputTokens !== undefined ? {estimatedInputTokens: pre.estimatedInputTokens} : {})
        }
        settle(pre, post, call.started)
        return {reported: true}
    })

    app.all("/*", async (req, reply)=>{
        const rawUrl = req.raw.url ?? "/"
        if(!rawUrl.startsWith("/")){
            reply.code(400)
            return errorBody("Agent Gate accepts only origin-form request paths", "agent_gate_error")
        }
        if(options.token && !sameSecret(headerValue(req.headers, "x-agent-gate-token"), options.token)){
            const failed = nativeError(dialectList, req.method, rawUrl, 401, "Agent Gate: missing or wrong x-agent-gate-token header", "agent_gate_auth")
            reply.code(failed.status)
            reply.headers(failed.headers)
            return reply.send(failed.body)
        }
        const body = Buffer.isBuffer(req.body) ? req.body : null
        const split = splitAgentPrefix(rawUrl)
        const url = split.url
        const pathname = url.split("?")[0] ?? "/"
        const started = now()
        let pre: PreCallEvent | null = null
        const dialect = body ? dialectFor(req.method, pathname, dialectList) : null
        if(body && dialect){
            const judged = judge(dialect, body, req.headers, started, split.agent)
            if(judged.refusal){
                reply.code(judged.refusal.status)
                reply.headers(judged.refusal.headers)
                return reply.send(judged.refusal.body)
            }
            pre = judged.pre
        }else{
            stats.passthrough++
        }
        if(!options.inspect){
            return relay(req, reply, url, body, dialect, pre, started)
        }
        const sink: Sink = {post: null}
        const result = await relay(req, reply, url, body, dialect, pre, started, sink)
        try{
            options.inspect({method: req.method, path: pathname, dialect: dialect?.name ?? null, headerNames: Object.keys(req.headers).sort(), headerHashes: safeHeaderHashes(req.headers), pre, post: sink.post})
        }catch(error){
            log("inspect error=>", {error: errorName(error)})
        }
        return result
    })

    return {app, stats, metrics, refreshGauges, judges: ()=>judgeWorker}
}
