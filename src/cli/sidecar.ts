import fs from "node:fs"
import {buildSidecar, type CancelTarget} from "../sidecar/server.ts"
import {createCore} from "../core/core.ts"
import {createAlertSink} from "../notify/index.ts"
import {loadPolicy, openEventLog, resolvePrices} from "./load.ts"
import {withClientDefaults} from "./audiences.ts"

export type SidecarCommand = {
    port: string
    host: string
    policy?: string
    prices?: string
    record?: string
    cancelUrl?: string
    shadow?: boolean
}

export const cancelTargets = (fallback: string | undefined, perAgent: Record<string, string>, token: string | undefined)=>(agent: string): CancelTarget | null=>{
    const url = perAgent[agent] ?? fallback
    return url ? {url, ...(token ? {token} : {})} : null
}

export const runSidecar = async (command: SidecarCommand)=>{
    const loaded = withClientDefaults(loadPolicy(command.policy))
    const policy = command.shadow ? {...loaded, shadow: true} : loaded
    const core = createCore({policy, prices: resolvePrices(command.prices).index})
    const eventLog = command.record ? openEventLog(command.record) : null
    const notifier = createAlertSink({notify: policy.notify, onClear: (key, who)=>{
        const cleared = core.clear(key)
        console.log("deny cleared=>", JSON.stringify({key, cleared, by: who}))
        eventLog?.write({type: "audit", ts: Date.now(), action: "clear", key, cleared, by: who})
        return cleared
    }})
    const fallback = command.cancelUrl || process.env.AGENT_GATE_CANCEL_URL || undefined
    const perAgent = policy.cancel?.agents ?? {}
    const {app} = buildSidecar({
        core,
        notify: (alert)=>{
            void notifier.send(alert)
        },
        record: eventLog ? eventLog.write : undefined,
        cancel: cancelTargets(fallback ?? policy.cancel?.url, perAgent, process.env.AGENT_GATE_CANCEL_TOKEN || undefined),
        token: process.env.AGENT_GATE_TOKEN || undefined
    })
    const stop = async ()=>{
        await app.close()
        await eventLog?.close()
        process.exit(0)
    }
    process.on("SIGINT", ()=>void stop())
    process.on("SIGTERM", ()=>void stop())
    await app.listen({port: Number(command.port), host: command.host})
    for(const url of [fallback ?? policy.cancel?.url, ...Object.values(perAgent)]){
        if(url && url.startsWith("http://") && !/^http:\/\/(127\.|localhost|\[::1\])/.test(url) && process.env.AGENT_GATE_CANCEL_TOKEN){
            console.log("warning=>", `the cancel token is sent over plain HTTP to ${new URL(url).origin}`)
        }
    }
    console.log("agent-gate sidecar listening=>", JSON.stringify({port: Number(command.port), host: command.host, receives: "OTLP/HTTP JSON on /v1/traces", cancel: Boolean(fallback ?? policy.cancel?.url) || Object.keys(perAgent).length > 0, policy: command.policy ?? "defaults", record: command.record ?? null, notifiers: notifier.channels}))
    if(!fs.existsSync(command.policy ?? "") && !(fallback ?? policy.cancel?.url)){
        console.log("note=>", "no cancel endpoint: span mode can warn but cannot stop. Give --cancel-url, AGENT_GATE_CANCEL_URL or cancel.url in the policy")
    }
}
