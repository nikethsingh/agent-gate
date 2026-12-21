import {buildProxy} from "../proxy/server.ts"
import {createCore} from "../core/core.ts"
import {createNotifier} from "../notify/index.ts"
import {loadPolicy, loadPrices, openEventLog} from "./load.ts"
import {clientProfiles, providers, resolveUpstream, withClientDefaults} from "./audiences.ts"
import {buildLabelRules} from "../core/identity.ts"
import type {InspectEntry} from "../proxy/server.ts"

export type ProxyCommand = {
    upstream: string
    port: string
    host: string
    policy?: string
    prices?: string
    record?: string
    bodyLimit: string
    shadow?: boolean
}

const loopback = (host: string)=>host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.")

export const transportWarnings = (host: string, upstream: string, token: string | undefined)=>{
    const warnings: string[] = []
    if(!loopback(host) && !token){
        warnings.push(`listening on ${host} without AGENT_GATE_TOKEN: anyone who can reach this port can send calls through it with their own key`)
    }
    const target = new URL(upstream)
    if(target.protocol === "http:" && !loopback(target.hostname)){
        warnings.push(`the upstream ${target.origin} is plain HTTP off this machine: API keys and prompts cross the network unencrypted`)
    }
    return warnings
}

export const runProxy = async (command: ProxyCommand, extra: {inspect?: (entry: InspectEntry)=>void, observeOnly?: boolean, onStop?: ()=>void} = {})=>{
    const loaded = withClientDefaults(loadPolicy(command.policy))
    const watched = command.shadow ? {...loaded, shadow: true} : loaded
    const policy = extra.observeOnly ? {...watched, actions: {budget_overrun: {approaching: "observe" as const, triggered: "observe" as const}, exact_loop: {approaching: "observe" as const, triggered: "observe" as const}}, agents: {}} : watched
    const upstream = resolveUpstream(command.upstream, providers(policy))
    const profiles = clientProfiles(policy)
    for(const warning of transportWarnings(command.host, upstream.url, process.env.AGENT_GATE_TOKEN || undefined)){
        console.log("warning=>", warning)
    }
    const prices = loadPrices(command.prices)
    if(prices.size === 0){
        console.log("warning=>", "no price table, so spend caps are off: every call counts as $0. Pass --prices with LiteLLM's model_prices_and_context_window.json to turn them on. Call, token, time and loop limits still apply (token caps need the provider to report usage)")
    }
    if(policy.shadow){
        console.log("shadow mode=>", "Agent Gate only warns and never stops a call. Drop --shadow to turn stopping on")
    }
    const core = createCore({policy, prices})
    const notifier = createNotifier({slackUrl: process.env.AGENT_GATE_SLACK_WEBHOOK_URL, webhookUrl: process.env.AGENT_GATE_WEBHOOK_URL})
    const eventLog = command.record ? openEventLog(command.record) : null
    const {app} = buildProxy({
        upstream: upstream.url,
        rules: buildLabelRules(profiles),
        inspect: extra.inspect,
        core,
        identity: policy.identity,
        notify: (alert)=>{
            void notifier.send(alert)
        },
        record: eventLog ? eventLog.write : undefined,
        token: process.env.AGENT_GATE_TOKEN || undefined,
        adminToken: process.env.AGENT_GATE_ADMIN_TOKEN || undefined,
        bodyLimit: Number(command.bodyLimit)
    })
    const stop = async ()=>{
        extra.onStop?.()
        await app.close()
        await eventLog?.close()
        process.exit(0)
    }
    process.on("SIGINT", ()=>void stop())
    process.on("SIGTERM", ()=>void stop())
    await app.listen({port: Number(command.port), host: command.host})
    console.log("agent-gate listening=>", JSON.stringify({
        port: Number(command.port),
        host: command.host,
        upstream: new URL(upstream.url).origin,
        provider: upstream.provider,
        clients: profiles.map((profile)=>profile.name),
        policy: command.policy ?? "defaults",
        prices: prices.size,
        record: command.record ?? null,
        notifiers: notifier.channels,
        callerToken: Boolean(process.env.AGENT_GATE_TOKEN),
        admin: Boolean(process.env.AGENT_GATE_ADMIN_TOKEN)
    }))
}
