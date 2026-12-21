import {postJson, type PostResult} from "./post.ts"
import {slackMessage} from "./slack.ts"
import type {Alert, Severity} from "./alert.ts"
import {createRouter, type NotifyConfig, type RouterAction} from "./router.ts"
import {startSlackSocket, startTelegramPoller} from "./interactive.ts"

export type NotifierOptions = {
    slackUrl?: string
    webhookUrl?: string
    minSeverity?: Severity
    timeoutMs?: number
    post?: (url: string, payload: unknown, timeoutMs: number)=>Promise<PostResult>
    log?: (label: string, data: Record<string, unknown>)=>void
}

const rank: Record<Severity, number> = {info: 0, warning: 1, critical: 2}

export const createNotifier = (options: NotifierOptions)=>{
    const post = options.post ?? postJson
    const timeoutMs = options.timeoutMs ?? 5000
    const minimum = rank[options.minSeverity ?? "warning"]
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    const channels: {name: string, url: string, payload: (alert: Alert)=>unknown}[] = []
    if(options.slackUrl){
        channels.push({name: "slack", url: options.slackUrl, payload: slackMessage})
    }
    if(options.webhookUrl){
        channels.push({name: "webhook", url: options.webhookUrl, payload: (alert)=>alert})
    }
    const deliver = async (channel: typeof channels[number], alert: Alert)=>{
        try{
            const result = await post(channel.url, channel.payload(alert), timeoutMs)
            if(!result.ok){
                log("notify failed=>", {channel: channel.name, status: result.status})
            }
            return result.ok
        }catch(error){
            log("notify failed=>", {channel: channel.name, error: error instanceof Error ? error.name : typeof error})
            return false
        }
    }
    const send = (alert: Alert)=>{
        if(rank[alert.severity] < minimum){
            return Promise.resolve([] as boolean[])
        }
        return Promise.all(channels.map((channel)=>deliver(channel, alert)))
    }
    return {channels: channels.map((channel)=>channel.name), send}
}

export type AlertSink = {
    channels: string[]
    send: (alert: Alert)=>Promise<unknown>
    ack: (id: string)=>boolean
    stop: ()=>void
}

export const createAlertSink = (options: {notify?: NotifyConfig, env?: Record<string, string | undefined>, onClear?: (key: string, who: string)=>string[], log?: (label: string, data: Record<string, unknown>)=>void}): AlertSink=>{
    const env = options.env ?? process.env
    const log = options.log ?? ((label: string, data: Record<string, unknown>)=>console.log(label, JSON.stringify(data)))
    if(!options.notify){
        const legacy = createNotifier({slackUrl: env.AGENT_GATE_SLACK_WEBHOOK_URL, webhookUrl: env.AGENT_GATE_WEBHOOK_URL, log})
        return {channels: legacy.channels, send: (alert: Alert)=>legacy.send(alert).catch(()=>[]), ack: ()=>false, stop: ()=>{}}
    }
    const config: NotifyConfig = {...options.notify, channels: [...options.notify.channels]}
    if(env.AGENT_GATE_SLACK_WEBHOOK_URL && !config.channels.some((item)=>item.name === "env-slack")){
        config.channels.push({name: "env-slack", type: "slack", url_env: "AGENT_GATE_SLACK_WEBHOOK_URL", min_severity: "warning"})
    }
    if(env.AGENT_GATE_WEBHOOK_URL && !config.channels.some((item)=>item.name === "env-webhook")){
        config.channels.push({name: "env-webhook", type: "webhook", url_env: "AGENT_GATE_WEBHOOK_URL", min_severity: "warning"})
    }
    const router = createRouter({config, env, log})
    const onAction = (action: RouterAction, who: string)=>{
        try{
            if(action.type === "ack"){
                return router.ack(action.id) ? `Acknowledged by ${who}` : "Already acknowledged or unknown"
            }
            if(!router.wasAlerted(action.key)){
                log("clear refused=>", {key: action.key, by: who, why: "no alert was sent for this key"})
                return "Agent Gate sent no alert for that stop, so it cannot be cleared from chat"
            }
            const cleared = options.onClear?.(action.key, who) ?? []
            return cleared.length > 0 ? `Cleared ${cleared.join(", ")}` : "Nothing was stopped under that key"
        }catch(error){
            log("chat action error=>", {error: error instanceof Error ? error.name : "error"})
            return "Agent Gate could not do that"
        }
    }
    const stops: (()=>void)[] = [router.close]
    for(const entry of config.channels){
        if(!entry.interactive){
            continue
        }
        if(entry.type === "telegram" && entry.token_env && env[entry.token_env] && entry.chat_id){
            stops.push(startTelegramPoller({token: env[entry.token_env] as string, chatIds: [entry.chat_id], allowedUsers: entry.allowed_users, onAction, apiBase: entry.api_base, log}).stop)
        }
        if(entry.type === "slack_app" && entry.app_token_env && env[entry.app_token_env]){
            stops.push(startSlackSocket({appToken: env[entry.app_token_env] as string, allowedUsers: entry.allowed_users, onAction, log}).stop)
        }
    }
    const send = (alert: Alert)=>router.send(alert).catch((error: unknown)=>{
        log("notify error=>", {error: error instanceof Error ? error.name : "error"})
        return []
    })
    return {channels: router.channels, send, ack: router.ack, stop: ()=>stops.forEach((stop)=>stop())}
}
