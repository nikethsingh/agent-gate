import {postJson, type PostResult} from "./post.ts"
import {slackMessage} from "./slack.ts"
import type {Alert, Severity} from "./alert.ts"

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
