import {createHash} from "node:crypto"
import {attributes, nanos, severity, type OtlpLog, type OtlpSpan} from "../telemetry/otlp.ts"

export type ExportOptions = {
    since?: number
    serviceName?: string
}

export type ExportBatch = {
    spans: OtlpSpan[]
    logs: OtlpLog[]
    skipped: number
    lines: number
}

const hex = (text: string, length: number)=>createHash("sha256").update(text).digest("hex").slice(0, length)

const traceFor = (runKey: string)=>{
    const match = /^trace:([0-9a-f]{32})$/.exec(runKey)
    return match ? match[1] as string : hex(`run|${runKey}`, 32)
}

const spanFor = (step: string)=>/^[0-9a-f]{16}$/.test(step) ? step : hex(`step|${step}`, 16)

const text = (value: unknown)=>typeof value === "string" ? value : value === undefined || value === null ? undefined : String(value)

export const parseSince = (value: string | undefined, now = Date.now())=>{
    if(!value){
        return undefined
    }
    const relative = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(value.trim())
    if(relative){
        const factor: Record<string, number> = {m: 60000, h: 3600000, d: 86400000}
        return now - Number(relative[1]) * (factor[relative[2] as string] as number)
    }
    const absolute = Date.parse(value)
    if(Number.isNaN(absolute)){
        throw new Error(`--since ${value} is not a time. Use an ISO time such as 2026-12-21T10:00:00Z or a span such as 30m, 6h or 7d`)
    }
    return absolute
}

export const recordToOtlp = (content: string, options: ExportOptions = {}): ExportBatch=>{
    const spans: OtlpSpan[] = []
    const logs: OtlpLog[] = []
    let skipped = 0
    let lines = 0
    const event = (ts: number, eventName: string, level: keyof typeof severity, body: string, fields: Record<string, unknown>, runKey?: string)=>{
        logs.push({timeUnixNano: nanos(ts), observedTimeUnixNano: nanos(ts), severityNumber: severity[level], severityText: level.toUpperCase(), eventName, body: {stringValue: body}, attributes: attributes({"event.name": eventName, ...fields}), ...(runKey ? {traceId: traceFor(runKey)} : {})})
    }
    for(const line of content.split("\n")){
        if(line.trim() === ""){
            continue
        }
        lines++
        let entry: Record<string, unknown>
        try{
            entry = JSON.parse(line) as Record<string, unknown>
        }catch(error){
            skipped++
            continue
        }
        const ts = typeof entry.ts === "number" ? entry.ts : NaN
        if(!Number.isFinite(ts)){
            skipped++
            continue
        }
        if(options.since !== undefined && ts < options.since){
            continue
        }
        if(entry.kind === "post_call"){
            const runKey = text(entry.runKey) ?? "unknown"
            const durationMs = typeof entry.durationMs === "number" ? entry.durationMs : 0
            const usage = (entry.usage ?? null) as {inputTokens?: number, outputTokens?: number, cachedInputTokens?: number} | null
            const status = typeof entry.status === "number" ? entry.status : 0
            const ok = entry.ok === true
            spans.push({
                traceId: traceFor(runKey),
                spanId: spanFor(text(entry.stepId) ?? `${ts}|${lines}`),
                name: `chat ${text(entry.model) ?? "unknown"}`,
                kind: 3,
                startTimeUnixNano: nanos(ts - durationMs),
                endTimeUnixNano: nanos(ts),
                attributes: attributes({
                    "gen_ai.operation.name": "chat",
                    "gen_ai.request.model": text(entry.model),
                    "gen_ai.agent.name": text(entry.agent),
                    "gen_ai.usage.input_tokens": usage?.inputTokens,
                    "gen_ai.usage.output_tokens": usage?.outputTokens,
                    "gen_ai.usage.cache_read.input_tokens": usage?.cachedInputTokens,
                    "http.response.status_code": status > 0 ? status : undefined,
                    "error.type": ok ? undefined : status > 0 ? String(status) : "aborted",
                    "agent_gate.run.key": runKey,
                    "agent_gate.session.key": text(entry.sessionKey),
                    "agent_gate.exported": true
                }),
                status: ok ? {} : {code: 2, message: status > 0 ? `HTTP ${status}` : "aborted"}
            })
            continue
        }
        if(entry.type === "verdict" && (entry.action === "warn" || entry.action === "stop")){
            const detector = text(entry.detector)
            const name = entry.action === "stop" ? "agent_gate.run.stopped" : detector === "exact_loop" ? "agent_gate.loop.detected" : entry.level === "triggered" ? "agent_gate.limit.exceeded" : "agent_gate.limit.approaching"
            event(ts, name, entry.action === "stop" ? "error" : "warn", text(entry.summary) ?? name, {
                "agent_gate.detector": detector,
                "agent_gate.signal": text(entry.signal),
                "agent_gate.level": text(entry.level),
                "agent_gate.action": text(entry.action),
                "agent_gate.would_stop": entry.would_stop === true ? true : undefined,
                "agent_gate.scope": text(entry.scope),
                "agent_gate.key": text(entry.key),
                "agent_gate.run.key": text(entry.run),
                "agent_gate.degraded": typeof entry.degraded === "boolean" ? entry.degraded : undefined,
                "agent_gate.first_bad_step": text(entry.first_bad_step),
                "gen_ai.agent.name": text(entry.agent),
                "agent_gate.exported": true
            }, text(entry.run))
            continue
        }
        if(entry.type === "audit"){
            const action = text(entry.action)
            event(ts, action === "clear" ? "agent_gate.run.cleared" : "agent_gate.limits.changed", "info", action === "clear" ? `Deny cleared for ${text(entry.key) ?? ""}` : "Limits changed while running", {"agent_gate.key": text(entry.key), "agent_gate.patch": entry.patch === undefined ? undefined : JSON.stringify(entry.patch), "agent_gate.exported": true})
            continue
        }
        if(entry.type === "fail_open"){
            event(ts, "agent_gate.fail_open", "error", `Agent Gate forwarded a call unjudged after its own ${text(entry.stage) ?? ""} error`, {"agent_gate.stage": text(entry.stage), "error.type": text(entry.error), "agent_gate.exported": true})
            continue
        }
        if(entry.type === "cut_off"){
            event(ts, "agent_gate.call.cut_off", "error", `Call cut off after ${text(entry.limit_s) ?? "?"}s`, {"agent_gate.run.key": text(entry.run), "agent_gate.exported": true}, text(entry.run))
        }
    }
    return {spans, logs, skipped, lines}
}
