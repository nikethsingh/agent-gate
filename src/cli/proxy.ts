import {buildProxy} from "../proxy/server.ts"
import {createCore} from "../core/core.ts"
import {createNotifier} from "../notify/index.ts"
import {loadPolicy, openEventLog, resolvePrices} from "./load.ts"
import {clientProfiles, providers, resolveUpstream, withClientDefaults} from "./audiences.ts"
import {buildLabelRules} from "../core/identity.ts"
import type {InspectEntry} from "../proxy/server.ts"
import {createLimits} from "./limits.ts"
import type {Policy} from "../core/policy.ts"
import fs from "node:fs"
import {createOtlpExporter, parseHeaders} from "../telemetry/otlp.ts"
import {createGateMetrics} from "../proxy/metrics.ts"

export type ProxyCommand = {
    upstream: string
    port: string
    host: string
    policy?: string
    prices?: string
    record?: string
    bodyLimit: string
    shadow?: boolean
    unknownModels?: string
    otlpEndpoint?: string
    otlp?: boolean
    otlpMetrics?: boolean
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

export const selfHosted = (hostname: string)=>{
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
    if(loopback(host) || host === "::1" || !host.includes(".") && !host.includes(":")){
        return true
    }
    if(/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)){
        return true
    }
    return host.endsWith(".local") || host.endsWith(".internal") || host.startsWith("fd") && host.includes(":")
}

export const unknownModelRule = (given: string | undefined, upstream: string): "highest" | "zero"=>{
    if(given === "highest" || given === "zero"){
        return given
    }
    if(given !== undefined){
        throw new Error(`--unknown-models must be highest or zero, not ${given}`)
    }
    return selfHosted(new URL(upstream).hostname) ? "zero" : "highest"
}

const restartOnly = (policy: Policy)=>JSON.stringify([policy.identity, policy.clients, policy.providers])

export const runProxy = async (command: ProxyCommand, extra: {inspect?: (entry: InspectEntry)=>void, observeOnly?: boolean, onStop?: ()=>void} = {})=>{
    const prepare = (loaded: Policy): Policy=>{
        const withDefaults = withClientDefaults(loaded)
        const watched = command.shadow ? {...withDefaults, shadow: true} : withDefaults
        return extra.observeOnly ? {...watched, actions: {budget_overrun: {approaching: "observe" as const, triggered: "observe" as const}, exact_loop: {approaching: "observe" as const, triggered: "observe" as const}}, agents: {}} : watched
    }
    const policy = prepare(loadPolicy(command.policy))
    const upstream = resolveUpstream(command.upstream, providers(policy))
    const profiles = clientProfiles(policy)
    for(const warning of transportWarnings(command.host, upstream.url, process.env.AGENT_GATE_TOKEN || undefined)){
        console.log("warning=>", warning)
    }
    const resolved = resolvePrices(command.prices)
    const prices = resolved.index
    if(prices.size === 0){
        console.log("warning=>", "no price table, so spend caps are off: every call counts as $0. Run agent-gate prices update, or pass --prices with LiteLLM's model_prices_and_context_window.json. Call, token, time and loop limits still apply (token caps need the provider to report usage)")
    }
    const unknownModels = unknownModelRule(command.unknownModels, upstream.url)
    if(policy.shadow){
        console.log("shadow mode=>", "Agent Gate only warns and never stops a call. Drop --shadow to turn stopping on")
    }
    const core = createCore({policy, prices, unknownModels})
    const limits = createLimits(core, policy)
    const reload = (reason: string)=>{
        if(!command.policy || extra.observeOnly){
            return
        }
        let fresh: Policy
        try{
            fresh = prepare(loadPolicy(command.policy))
        }catch(error){
            console.log("policy not reloaded=>", JSON.stringify({reason, error: error instanceof Error ? error.message : String(error), note: "the previous policy stays in force"}))
            return
        }
        const result = limits.reload(fresh)
        if(!result.ok){
            console.log("policy not reloaded=>", JSON.stringify({reason, error: result.error, note: "the previous policy stays in force"}))
            return
        }
        console.log("policy reloaded=>", JSON.stringify({reason, file: command.policy, kept_runtime_changes: result.changes}))
        if(restartOnly(fresh) !== restartOnly(policy)){
            console.log("warning=>", "identity, clients and providers in the policy file changed. Those take effect only after a restart")
        }
    }
    if(command.policy && !extra.observeOnly){
        fs.watchFile(command.policy, {interval: 1000}, (current, previous)=>{
            if(current.mtimeMs !== previous.mtimeMs){
                reload("file changed")
            }
        })
        process.on("SIGHUP", ()=>reload("SIGHUP"))
    }
    const notifier = createNotifier({slackUrl: process.env.AGENT_GATE_SLACK_WEBHOOK_URL, webhookUrl: process.env.AGENT_GATE_WEBHOOK_URL})
    const eventLog = command.record ? openEventLog(command.record) : null
    const providerName = upstream.provider ?? new URL(upstream.url).hostname
    const metrics = createGateMetrics(providerName)
    const otlpEndpoint = command.otlpEndpoint || (command.otlp ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "" : "")
    if(command.otlp && !otlpEndpoint){
        throw new Error("--otlp needs OTEL_EXPORTER_OTLP_ENDPOINT, or pass --otlp-endpoint <url>")
    }
    const pushMetrics = (command.otlpMetrics || process.env.OTEL_METRICS_EXPORTER === "otlp") && process.env.OTEL_METRICS_EXPORTER !== "none"
    let refreshGauges = ()=>{}
    const otlp = otlpEndpoint && !extra.observeOnly ? createOtlpExporter({
        prepare: ()=>refreshGauges(),
        endpoint: otlpEndpoint,
        headers: parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
        serviceName: process.env.OTEL_SERVICE_NAME || "agent-gate",
        resource: parseHeaders(process.env.OTEL_RESOURCE_ATTRIBUTES),
        registry: pushMetrics ? metrics.registry : undefined,
        traces: process.env.OTEL_TRACES_EXPORTER !== "none",
        logs: process.env.OTEL_LOGS_EXPORTER !== "none"
    }) : undefined
    if(otlp){
        console.log("otlp=>", JSON.stringify({endpoint: new URL(otlpEndpoint).origin, signals: [process.env.OTEL_TRACES_EXPORTER === "none" ? null : "traces", process.env.OTEL_LOGS_EXPORTER === "none" ? null : "logs", pushMetrics ? "metrics" : null].filter(Boolean), note: "spans, events and metrics carry names, counts and hashes, never prompts or keys"}))
    }
    const built = buildProxy({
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
        bodyLimit: Number(command.bodyLimit),
        limits: extra.observeOnly ? undefined : limits.control,
        provider: providerName,
        metrics,
        otlp
    })
    const app = built.app
    refreshGauges = built.refreshGauges
    const stop = async ()=>{
        extra.onStop?.()
        if(command.policy){
            fs.unwatchFile(command.policy)
        }
        await app.close()
        await otlp?.close()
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
        pricesFrom: resolved.source,
        unknownModels,
        record: command.record ?? null,
        notifiers: notifier.channels,
        callerToken: Boolean(process.env.AGENT_GATE_TOKEN),
        admin: Boolean(process.env.AGENT_GATE_ADMIN_TOKEN)
    }))
}
