import {createHash} from "node:crypto"
import {z} from "zod"
import {deliver, defaultTransport, type ChannelConfig, type ChannelType, type Transport} from "./channels.ts"
import type {Alert, Severity} from "./alert.ts"

const severity = z.enum(["info", "warning", "critical"])
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const timeZone = z.string().refine((value)=>{
    try{
        new Intl.DateTimeFormat("en-GB", {timeZone: value})
        return true
    }catch(error){
        return false
    }
}, {message: "not a time zone; use an IANA name such as Asia/Kolkata or UTC"})

export const channelSchema = z.object({
    name: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/),
    type: z.enum(["slack", "slack_app", "webhook", "discord", "teams", "telegram", "email", "resend", "whatsapp", "sms"]),
    min_severity: severity.default("warning"),
    url_env: z.string().optional(),
    token_env: z.string().optional(),
    chat_id: z.string().optional(),
    channel: z.string().optional(),
    to: z.array(z.string()).optional(),
    from: z.string().optional(),
    phone_id: z.string().optional(),
    template: z.string().optional(),
    language: z.string().optional(),
    account_sid: z.string().optional(),
    api_base: z.url().optional(),
    smtp: z.object({
        host: z.string(),
        port: z.number().int().positive(),
        secure: z.boolean().optional(),
        start_tls: z.enum(["required", "optional", "off"]).optional(),
        user_env: z.string().optional(),
        password_env: z.string().optional()
    }).strict().optional(),
    interactive: z.boolean().optional(),
    app_token_env: z.string().optional(),
    allowed_users: z.array(z.string()).optional(),
    quiet_hours: z.object({
        start: clock,
        end: clock,
        tz: timeZone.default("UTC"),
        allow: severity.default("critical")
    }).strict().optional()
}).strict()

export const notifySchema = z.object({
    channels: z.array(channelSchema).default([]),
    group: z.object({window_s: z.number().positive().default(60), min_alerts: z.number().int().min(2).default(3)}).strict().optional(),
    digest: z.object({channels: z.array(z.string()).min(1), at: clock.default("09:00"), tz: timeZone.default("UTC")}).strict().optional(),
    escalate: z.object({after_s: z.number().positive().default(900), order: z.array(z.string()).min(2)}).strict().optional()
}).strict()

export type NotifyConfig = z.infer<typeof notifySchema>

export type RouterAction = {type: "clear", key: string} | {type: "ack", id: string}

export type RouterOptions = {
    config: NotifyConfig
    env?: Record<string, string | undefined>
    transport?: Transport
    now?: ()=>number
    log?: (label: string, data: Record<string, unknown>)=>void
    timers?: boolean
}

const rank: Record<Severity, number> = {info: 0, warning: 1, critical: 2}

export const minutesIn = (ts: number, tz: string)=>{
    const parts = new Intl.DateTimeFormat("en-GB", {timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23"}).formatToParts(new Date(ts))
    const hour = Number(parts.find((part)=>part.type === "hour")?.value ?? 0)
    const minute = Number(parts.find((part)=>part.type === "minute")?.value ?? 0)
    return hour * 60 + minute
}

const minutesOf = (text: string)=>Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5))

export const inQuietHours = (ts: number, quiet: {start: string, end: string, tz: string})=>{
    const now = minutesIn(ts, quiet.tz)
    const start = minutesOf(quiet.start)
    const end = minutesOf(quiet.end)
    return start <= end ? now >= start && now < end : now >= start || now < end
}

export const resolveChannel = (entry: z.infer<typeof channelSchema>, env: Record<string, string | undefined>): ChannelConfig=>{
    const read = (name: string | undefined)=>name ? env[name] : undefined
    return {
        name: entry.name,
        type: entry.type as ChannelType,
        url: read(entry.url_env),
        token: read(entry.token_env),
        chatId: entry.chat_id,
        channel: entry.channel,
        to: entry.to,
        from: entry.from,
        phoneId: entry.phone_id,
        template: entry.template,
        language: entry.language,
        accountSid: entry.account_sid,
        apiBase: entry.api_base,
        ...(entry.smtp ? {smtp: {host: entry.smtp.host, port: entry.smtp.port, secure: entry.smtp.secure, startTls: entry.smtp.start_tls, user: read(entry.smtp.user_env), password: read(entry.smtp.password_env)}} : {})
    }
}

export const alertId = (alert: Alert)=>createHash("sha256").update([alert.detector, alert.signal ?? alert.level, alert.scope, alert.key, alert.ts].join("|")).digest("hex").slice(0, 12)

type Pending = {alert: Alert, step: number, dueAt: number}

type Group = {first: Alert, count: number, until: number, runs: Set<string>}

export const createRouter = (options: RouterOptions)=>{
    const now = options.now ?? Date.now
    const env = options.env ?? process.env
    const transport = options.transport ?? defaultTransport
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const config = options.config
    const channels = new Map(config.channels.map((entry)=>[entry.name, {entry, resolved: resolveChannel(entry, env)}]))
    const pending = new Map<string, Pending>()
    const groups = new Map<string, Group>()
    const digest = {verdicts: new Map<string, number>(), fixes: new Map<string, number>(), stops: 0, warnings: 0, lastSentDay: ""}
    const sent: {channel: string, id: string, ok: boolean}[] = []

    const toChannel = async (name: string, alert: Alert)=>{
        const channel = channels.get(name)
        if(!channel){
            log("notify failed=>", {channel: name, error: "unknown channel"})
            return false
        }
        try{
            const result = await deliver(channel.resolved, alert, transport)
            sent.push({channel: name, id: alert.id ?? "", ok: result.ok})
            if(sent.length > 500){
                sent.shift()
            }
            if(!result.ok){
                log("notify failed=>", {channel: name, status: result.status})
            }
            return result.ok
        }catch(error){
            log("notify failed=>", {channel: name, error: error instanceof Error ? error.message.slice(0, 160) : "error"})
            return false
        }
    }

    const eligible = (alert: Alert, at: number)=>[...channels.values()].filter(({entry})=>{
        if(rank[alert.severity] < rank[entry.min_severity]){
            return false
        }
        if(entry.quiet_hours && inQuietHours(at, entry.quiet_hours) && rank[alert.severity] < rank[entry.quiet_hours.allow]){
            return false
        }
        if(config.escalate && alert.severity === "critical" && config.escalate.order.slice(1).includes(entry.name)){
            return false
        }
        return true
    }).map(({entry})=>entry.name)

    const groupKey = (alert: Alert)=>[alert.detector, alert.signal ?? "", String(alert.evidence?.tool ?? ""), alert.action].join("|")

    const remember = (alert: Alert)=>{
        if(alert.detector.startsWith("agent_gate_")){
            return
        }
        const key = `${alert.detector} ${alert.signal ?? alert.level}`
        digest.verdicts.set(key, (digest.verdicts.get(key) ?? 0) + 1)
        digest.fixes.set(alert.suggested_fix, (digest.fixes.get(alert.suggested_fix) ?? 0) + 1)
        if(alert.action === "stop"){
            digest.stops++
        }else{
            digest.warnings++
        }
    }

    const dispatch = async (alert: Alert)=>{
        const at = now()
        const targets = eligible(alert, at)
        const results = await Promise.all(targets.map((name)=>toChannel(name, alert)))
        if(config.escalate && alert.severity === "critical" && alert.id){
            pending.set(alert.id, {alert, step: 0, dueAt: at + config.escalate.after_s * 1000})
            while(pending.size > 1000){
                pending.delete(pending.keys().next().value as string)
            }
        }
        return results
    }

    const alerted = new Set<string>()

    const send = async (input: Alert)=>{
        try{
            return await sendUnsafe(input)
        }catch(error){
            log("notify error=>", {error: error instanceof Error ? error.name : "error"})
            return []
        }
    }

    const sendUnsafe = async (input: Alert)=>{
        const alert = {...input, id: input.id ?? alertId(input)}
        if(alert.clear_command && alert.scope && alert.key){
            alerted.add(`${alert.scope}:${alert.key}`)
            if(alerted.size > 5000){
                alerted.delete(alerted.values().next().value as string)
            }
        }
        remember(alert)
        if(config.group && !alert.detector.startsWith("agent_gate_")){
            const key = groupKey(alert)
            const at = now()
            const group = groups.get(key)
            if(group && group.until > at){
                group.count++
                group.runs.add(alert.run_id)
                return []
            }
            groups.set(key, {first: alert, count: 1, until: at + config.group.window_s * 1000, runs: new Set([alert.run_id])})
        }
        return dispatch(alert)
    }

    const flushGroups = async (at: number)=>{
        if(!config.group){
            return
        }
        for(const [key, group] of groups){
            if(group.until > at){
                continue
            }
            groups.delete(key)
            const extra = group.count - 1
            if(extra < config.group.min_alerts - 1){
                continue
            }
            const summary: Alert = {...group.first, id: undefined, summary: `${extra} more alert(s) like this in the last ${config.group.window_s}s across ${group.runs.size} run(s), which usually means one broken tool or model, not ${group.runs.size} separate bugs. First: ${group.first.summary}`, clear_command: null}
            await dispatch({...summary, id: alertId({...summary, ts: new Date(at).toISOString()})})
        }
    }

    const escalate = async (at: number)=>{
        if(!config.escalate){
            return
        }
        for(const [id, item] of pending){
            if(item.dueAt > at){
                continue
            }
            const next = config.escalate.order[item.step + 1]
            if(!next){
                pending.delete(id)
                continue
            }
            item.step++
            item.dueAt = at + config.escalate.after_s * 1000
            log("escalating=>", {id, to: next})
            await toChannel(next, {...item.alert, summary: `Not acknowledged after ${Math.round(config.escalate.after_s / 60)} min. ${item.alert.summary}`})
        }
    }

    const digestAlert = (at: number): Alert=>{
        const top = [...digest.verdicts.entries()].sort((a, b)=>b[1] - a[1])
        const fixes = [...digest.fixes.entries()].sort((a, b)=>b[1] - a[1]).slice(0, 3).map(([fix])=>fix)
        const summary = top.length === 0 ? "No warnings or stops since the last digest." : `${digest.stops} stop(s) and ${digest.warnings} warning(s). By detector: ${top.map(([name, count])=>`${name} ${count}`).join(", ")}.`
        return {severity: "info", detector: "agent_gate_digest", level: "triggered", action: "observe", agent: "agent-gate", run_id: "", session_id: null, scope: "agent-gate", key: "digest", summary, cost_usd: 0, duration_s: 0, degraded: false, missing: [], evidence: {stops: digest.stops, warnings: digest.warnings}, suggested_fix: fixes.length > 0 ? `Top fixes: ${fixes.map((fix, index)=>`${index + 1}. ${fix}`).join(" ")}` : "Nothing to fix.", clear_command: null, links: {}, ts: new Date(at).toISOString()}
    }

    const sendDigest = async (at: number)=>{
        if(!config.digest){
            return
        }
        const alert = digestAlert(at)
        await Promise.all(config.digest.channels.map((name)=>toChannel(name, alert)))
        digest.verdicts.clear()
        digest.fixes.clear()
        digest.stops = 0
        digest.warnings = 0
    }

    const tick = async ()=>{
        const at = now()
        await flushGroups(at)
        await escalate(at)
        if(config.digest){
            const day = new Intl.DateTimeFormat("en-CA", {timeZone: config.digest.tz}).format(new Date(at))
            if(digest.lastSentDay !== day && minutesIn(at, config.digest.tz) >= minutesOf(config.digest.at)){
                digest.lastSentDay = day
                await sendDigest(at)
            }
        }
    }

    const ack = (id: string)=>{
        const found = pending.delete(id)
        log("acknowledged=>", {id, found})
        return found
    }

    const timer = options.timers === false ? null : setInterval(()=>{
        tick().catch((error: unknown)=>log("notify tick error=>", {error: error instanceof Error ? error.name : "error"}))
    }, 15000)
    timer?.unref()

    return {
        channels: [...channels.keys()],
        send,
        ack,
        tick,
        sendDigest,
        pending: ()=>[...pending.keys()],
        wasAlerted: (key: string)=>alerted.has(key),
        sent: ()=>[...sent],
        close: ()=>{
            if(timer){
                clearInterval(timer)
            }
        }
    }
}

export type Router = ReturnType<typeof createRouter>
